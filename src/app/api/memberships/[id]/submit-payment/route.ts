import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { calculateTrainerPeriod } from '@/lib/trainerAssignment'
import { logger } from '@/lib/logger'
import { validateUserAuth } from '@/lib/userAuth'

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY

if (!supabaseUrl || !supabaseServiceKey) {
    throw new Error('Missing Supabase environment variables')
}

const supabaseAdmin = createClient(supabaseUrl, supabaseServiceKey, {
    auth: { autoRefreshToken: false, persistSession: false }
})

export async function OPTIONS() {
    return new NextResponse(null, {
        status: 200,
        headers: {
            'Access-Control-Allow-Origin': '*',
            'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
            'Access-Control-Allow-Headers': 'Content-Type, Authorization',
        },
    });
}

function submissionResponse(result: {
    outcome: string;
    payment?: Record<string, unknown>;
    membership?: Record<string, unknown>;
} | null) {
    switch (result?.outcome) {
        case 'committed':
        case 'replay':
            return NextResponse.json({
                success: true,
                isIdempotentReplay: result.outcome === 'replay',
                payment: result.payment,
                membership: result.membership,
            });
        case 'legacy_pending':
            return NextResponse.json(
                { error: 'This payment reference is already recorded, but its submission could not be confirmed. Contact gym management with your reference.' },
                { status: 409 }
            );
        case 'duplicate_pending':
            return NextResponse.json(
                { error: 'A payment is already pending for this membership. Please wait for admin approval before submitting another payment.' },
                { status: 400 }
            );
        case 'reference_conflict':
            return NextResponse.json(
                { error: 'This payment reference is already used. Check your payment history before submitting again.' },
                { status: 409 }
            );
        case 'membership_changed':
            return NextResponse.json(
                { error: 'The membership changed while submitting. Refresh it and try again with the same reference.' },
                { status: 409 }
            );
        default:
            throw new Error('Unexpected payment submission result');
    }
}

export async function POST(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const { id } = await context.params
        const body = await request.json()
        const {
            transactionId: rawTransactionId,
            paymentDate,
            amount,
            screenshotPath,
            addons,
            newPlan
        } = body

        // Get user from session token
        const authHeader = request.headers.get('authorization')
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return NextResponse.json(
                { error: 'Not authenticated' },
                { status: 401 }
            )
        }

        const token = authHeader.replace('Bearer ', '')

        // Verify token and get user - also verify user still exists
        const user = await validateUserAuth(token);
        if (!user) {
            return NextResponse.json(
                { error: 'Invalid authentication token or user account has been deleted' },
                { status: 401 }
            )
        }

        const membershipId = Number(id);
        const transactionId = typeof rawTransactionId === 'string' ? rawTransactionId.trim() : '';
        const submittedAmount = Number(amount);
        if (!Number.isSafeInteger(membershipId) || membershipId <= 0 ||
            !transactionId || !Number.isFinite(submittedAmount) || submittedAmount <= 0) {
            return NextResponse.json({ error: 'Invalid membership, payment reference, or amount.' }, { status: 400 });
        }
        if (addons?.personalTrainer && !addons.selectedTrainer) {
            return NextResponse.json({ error: 'Select a personal trainer before submitting payment.' }, { status: 400 });
        }

        // Verify membership exists and belongs to user
        const { data: membership, error: membershipError } = await supabaseAdmin
            .from('memberships')
            .select('id, user_id, status, plan_name, plan_type, duration_months, end_date, membership_end_date, price, updated_at')
            .eq('id', membershipId)
            .single()

        if (membershipError || !membership) {
            return NextResponse.json(
                { error: 'Membership not found' },
                { status: 404 }
            )
        }

        if (membership.user_id !== user.id) {
            return NextResponse.json(
                { error: 'Unauthorized - membership does not belong to user' },
                { status: 403 }
            )
        }

        // Compare the requested plan and add-ons on retry. A new upload can have a new path.
        const submission = {
            p_membership_id: membershipId,
            p_user_id: user.id,
            p_transaction_id: transactionId,
            p_request: {
                amount: submittedAmount,
                planCode: newPlan?.code || newPlan?.planCode || body.planCode || null,
                planName: newPlan?.planName || newPlan?.name || newPlan?.title ||
                    (typeof newPlan === 'string' ? newPlan : null) || body.planName || body.plan || null,
                planType: newPlan?.planType || body.planType || null,
                durationMonths: Number(newPlan?.durationMonths || body.durationMonths) || null,
                gender: body.gender || newPlan?.gender || null,
                inGym: Boolean(addons?.inGym),
                trainerId: addons?.personalTrainer ? addons.selectedTrainer : null,
            },
        };
        const { data: existing, error: replayError } = await supabaseAdmin.rpc(
            'submit_membership_payment_atomic', submission
        );
        if (replayError) throw replayError;
        if (existing?.outcome !== 'ready') return submissionResponse(existing);

        // Get current date
        const now = new Date();

        // Check if membership has expired or is nearing expiration (within 15-day renewal window)
        const endDate = membership.membership_end_date || membership.end_date;
        const hasExpired = endDate ? new Date(endDate) <= now : false;
        const diffMs = endDate ? new Date(endDate).getTime() - now.getTime() : 0;
        const daysUntilExpiry = Math.ceil(diffMs / (1000 * 60 * 60 * 24));

        // Validate membership status - allow payment submission for:
        // 1. 'awaiting_payment' (new purchase)
        // 2. 'grace_period' (renewal)
        // 3. 'expired' (reactivation beyond grace period)
        // 4. 'active' if expired OR within 15 days of expiration (renewal window)
        // 5. 'rejected' (allowing safe retry of payment)
        const isEligibleForRenewal = membership.status === 'grace_period' ||
            membership.status === 'expired' ||
            membership.status === 'rejected' ||
            (membership.status === 'active' && (hasExpired || daysUntilExpiry <= 15));

        if (membership.status !== 'awaiting_payment' && !isEligibleForRenewal) {
            return NextResponse.json(
                { error: `Cannot submit payment. Membership is in '${membership.status}' status. Payment can only be submitted when membership status is 'awaiting_payment' (new purchase), 'grace_period' (renewal), 'expired' (reactivation), or within 15 days of expiration for active memberships.` },
                { status: 400 }
            )
        }

        const isRenewal = isEligibleForRenewal;
        const paymentPurpose = isRenewal ? 'membership_renewal' : 'initial_purchase';

        // Authoritative Server-Side Price Validation
        // 1. Determine user gender from profile
        const { data: userProfile } = await supabaseAdmin
            .from('profiles')
            .select('gender')
            .eq('id', user.id)
            .maybeSingle();

        const genderStr = (body.gender || newPlan?.gender || userProfile?.gender || '').toLowerCase();
        const isFemale = genderStr === 'female' || genderStr === 'girls' || genderStr === 'girl' || genderStr === 'f';

        // 2. Fetch authoritative fee settings from admin_settings
        const { data: feeSettings } = await supabaseAdmin
            .from('admin_settings')
            .select('setting_key, setting_value')
            .in('setting_key', ['in_gym_admission_fee', 'in_gym_monthly_fee', 'in_gym_female_fee', 'admission_fee', 'monthly_fee']);

        const settingsMap: Record<string, number> = {};
        feeSettings?.forEach((row) => {
            if (row.setting_key) {
                settingsMap[row.setting_key] = parseFloat(row.setting_value) || 0;
            }
        });

        const authoritativeAdmissionFee = settingsMap['in_gym_admission_fee'] || settingsMap['admission_fee'] || 1200;
        const rawMonthly = settingsMap['in_gym_monthly_fee'] || settingsMap['monthly_fee'] || 0;
        const authoritativeMonthlyFee = rawMonthly >= 800 ? rawMonthly : 800;
        const rawFemale = settingsMap['in_gym_female_fee'] || 0;
        const authoritativeFemaleFee = rawFemale >= 800 ? rawFemale : 800;

        // 3. Determine target plan and duration dynamically from newPlan or body
        const targetPlanCode = (newPlan?.code || newPlan?.planCode || body.planCode || '').toUpperCase();
        const targetPlanName = (
            newPlan?.planName ||
            newPlan?.name ||
            newPlan?.title ||
            (typeof newPlan === 'string' ? newPlan : '') ||
            body.planName ||
            body.plan ||
            membership.plan_name ||
            ''
        ).toLowerCase();
        const targetPlanType = (newPlan?.planType || body.planType || membership.plan_type || 'in_gym').toLowerCase();

        let targetDuration = Number(newPlan?.durationMonths) || Number(body.durationMonths) || Number(membership.duration_months) || 1;
        if (targetPlanCode === 'ELITE' || targetPlanName.includes('elite')) targetDuration = 12;
        else if (targetPlanCode === 'PREMIUM' || targetPlanName.includes('premium')) targetDuration = 6;
        else if (targetPlanCode === 'BASIC' || targetPlanName.includes('basic')) targetDuration = 3;
        else if (targetPlanCode === 'REGULAR_MONTHLY' || targetPlanName.includes('regular') || targetPlanName.includes('monthly')) targetDuration = 1;

        // 4. Calculate authoritative base plan price
        let authoritativeBasePrice = 0;

        if (targetPlanCode === 'ELITE' || targetPlanName.includes('elite')) {
            authoritativeBasePrice = 8800;
        } else if (targetPlanCode === 'PREMIUM' || targetPlanName.includes('premium')) {
            authoritativeBasePrice = 4500;
        } else if (targetPlanCode === 'BASIC' || targetPlanName.includes('basic')) {
            authoritativeBasePrice = 2500;
        } else if (targetPlanCode === 'REGULAR_MONTHLY' || targetPlanName.includes('regular') || targetPlanName.includes('monthly') || targetPlanType === 'in_gym') {
            if (isRenewal) {
                // Renewal of Regular Monthly: admission fee waived (₹800 for both boys & girls)
                authoritativeBasePrice = isFemale ? authoritativeFemaleFee : authoritativeMonthlyFee;
            } else {
                // Initial purchase of Regular Monthly: admission fee + 1st month
                authoritativeBasePrice = authoritativeAdmissionFee || 1200;
            }
        } else {
            // Fallback for custom tiers to existing recorded price
            authoritativeBasePrice = Number(membership.price) || 0;
        }

        // 5. Calculate authoritative add-on pricing
        // In-gym offline add-on price removed per specification
        const authoritativeInGymPrice = 0;

        let authoritativeTrainerPrice = 0;
        let verifiedTrainerData: { id: string; name: string } | null = null;
        if (addons?.personalTrainer && addons?.selectedTrainer) {
            const { data: trainerData, error: trainerError } = await supabaseAdmin
                .from('trainers')
                .select('id, name, price, is_active')
                .eq('id', addons.selectedTrainer)
                .single();

            if (trainerError || !trainerData || !trainerData.is_active) {
                return NextResponse.json(
                    { error: 'Selected personal trainer is invalid or inactive' },
                    { status: 400 }
                );
            }

            verifiedTrainerData = trainerData;
            authoritativeTrainerPrice = Number(trainerData.price) || 0;
        }

        // 6. Validate client-supplied amount against authoritative total
        const expectedTotal = authoritativeBasePrice + authoritativeInGymPrice + authoritativeTrainerPrice;

        if (Math.abs(submittedAmount - expectedTotal) > 0.01) {
            return NextResponse.json(
                {
                    error: `Invalid payment amount. Authoritative total is ₹${expectedTotal.toFixed(2)} (Base plan: ₹${authoritativeBasePrice}, In-Gym: ₹${authoritativeInGymPrice}, Trainer: ₹${authoritativeTrainerPrice}), but received ₹${amount}. Price tampering rejected.`,
                    expectedTotal,
                    receivedAmount: amount
                },
                { status: 400 }
            );
        }

        const planMode = membership.plan_type === 'in_gym' || addons?.inGym ? 'InGym' : 'Online';
        const formData = (newPlan || isRenewal) ? {
            renewal_pending_plan: {
                planName: targetPlanName,
                planType: targetPlanType,
                durationMonths: targetDuration,
                price: authoritativeBasePrice,
                submittedAt: now.toISOString(),
            },
        } : {};

        const period = verifiedTrainerData ? calculateTrainerPeriod(now, {
            planName: membership.plan_name,
            planMode,
            hasTrainerAddon: true,
            selectedTrainerId: verifiedTrainerData.id,
            durationMonths: membership.duration_months,
        }) : null;

        const { data: profile } = await supabaseAdmin
            .from('profiles')
            .select('full_name')
            .eq('id', user.id)
            .single();

        const userName = profile?.full_name || 'A user';
        const includesTrainer = ['premium', 'elite'].includes(membership.plan_name.toLowerCase());
        const notificationContent = verifiedTrainerData
            ? `${userName} has requested Trainer ${verifiedTrainerData.name} for ${membership.plan_name} membership. Assign trainer.`
            : `${userName} has submitted payment for ${membership.plan_name} membership${includesTrainer ? ' (includes trainer access)' : ''}. Please verify${includesTrainer ? ' and assign trainer' : ''}.`;

        const { data: result, error: commitError } = await supabaseAdmin.rpc('submit_membership_payment_atomic', {
            ...submission,
            p_write: {
                payment: {
                    payment_date: paymentDate,
                    amount: expectedTotal,
                    payment_screenshot_url: screenshotPath,
                    payment_purpose: paymentPurpose,
                },
                membership: {
                    status: membership.status,
                    updated_at: membership.updated_at,
                    plan_mode: planMode,
                    form_data: formData,
                },
                inGym: Boolean(addons?.inGym),
                trainerAddon: verifiedTrainerData ? {
                    trainer_id: verifiedTrainerData.id,
                    price: authoritativeTrainerPrice,
                } : null,
                trainerAssignment: verifiedTrainerData && period ? {
                    trainer_id: verifiedTrainerData.id,
                    assignment_type: period.isIncluded ? 'included' : 'addon',
                    period_start: period.periodStart.toISOString(),
                    period_end: period.periodEnd.toISOString(),
                } : null,
                notification: {
                    notification_type: verifiedTrainerData ? 'trainer_assignment_request' : 'new_membership_payment',
                    content: notificationContent,
                },
            },
        });
        if (commitError) throw commitError;
        return submissionResponse(result);
    } catch (error) {
        logger.error('Error in submit-payment route:', error)
        return NextResponse.json(
            { error: 'Payment submission could not be confirmed. Check your payment history or retry with the same UPI reference.' },
            { status: 500 }
        )
    }
}

