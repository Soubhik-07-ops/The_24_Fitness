import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { checkTrainerRenewalEligibility } from '@/lib/trainerRenewalEligibility';
import { addMonths } from '@/lib/membershipUtils';

const supabaseAdmin = createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL || '',
    process.env.SUPABASE_SERVICE_ROLE_KEY || '',
    { auth: { autoRefreshToken: false, persistSession: false } }
);

type RouteContext = { params: Promise<{ id: string }> };

function fail(message: string, status: number) {
    return NextResponse.json({ error: message }, { status });
}

async function authorize(request: NextRequest, context: RouteContext) {
    const membershipId = Number((await context.params).id);
    if (!Number.isSafeInteger(membershipId) || membershipId <= 0) return fail('Invalid membership ID.', 400);
    const token = request.headers.get('authorization')?.match(/^Bearer (.+)$/i)?.[1];
    if (!token) return fail('Sign in to renew trainer access.', 401);
    const { data: { user }, error: authError } = await supabaseAdmin.auth.getUser(token);
    if (authError || !user) return fail('Sign in again to renew trainer access.', 401);
    const { data: membership, error } = await supabaseAdmin.from('memberships')
        .select('id, status, trainer_id, trainer_period_end, membership_end_date, end_date')
        .eq('id', membershipId).eq('user_id', user.id).maybeSingle();
    if (error) throw error;
    if (!membership) return fail('Membership not found.', 404);
    return { membership, user, membershipId };
}

function getRenewalWindow(membership: {status: string; trainer_period_end?: string | null; membership_end_date?: string | null; end_date?: string | null}) {
    const now = new Date();
    const membershipEnd = membership.membership_end_date || membership.end_date || null;
    const eligibility = checkTrainerRenewalEligibility(membership.status, membershipEnd, now);
    if (!eligibility.isEligible || !membershipEnd) {
        return { reason: eligibility.reason || 'Trainer renewal requires an active gym membership.' };
    }

    const currentEnd = Date.parse(membership.trainer_period_end || '');
    const start = new Date(currentEnd > now.getTime() ? currentEnd : now.getTime());
    const end = addMonths(start, 1);
    if (!Number.isFinite(Date.parse(membershipEnd)) || end.getTime() > Date.parse(membershipEnd)) {
        return { reason: 'Your gym membership must cover a full month of coaching. Renew the gym plan first.' };
    }
    return { start: start.toISOString(), end: end.toISOString(), membershipEnd };
}

export async function GET(request: NextRequest, context: RouteContext) {
    try {
        const access = await authorize(request, context);
        if (access instanceof NextResponse) return access;
        const { membershipId, membership } = access;
        const window = getRenewalWindow(membership);
        const { data: pending, error: pendingError } = await supabaseAdmin.from('membership_payments')
            .select('id, payment_purpose').eq('membership_id', membershipId).eq('status', 'pending').limit(1).maybeSingle();
        if (pendingError) throw pendingError;

        if (pending || window.reason) {
            return NextResponse.json({
                canRenew: false,
                pending: Boolean(pending),
                pendingTrainerRenewal: pending?.payment_purpose === 'trainer_renewal',
                reason: pending
                    ? 'A payment is already awaiting gym verification. Check Payment History for its status.'
                    : window.reason,
                trainers: [],
            });
        }

        const { data, error } = await supabaseAdmin.from('trainers')
            .select('id, name, price').eq('is_active', true).gt('price', 0).order('name');
        if (error) throw error;
        const trainers = (data || []).map((trainer) => ({ id: String(trainer.id), name: trainer.name, price: Number(trainer.price) }));
        return NextResponse.json({
            canRenew: trainers.length > 0,
            pending: false,
            pendingTrainerRenewal: false,
            reason: trainers.length ? undefined : 'No trainers are currently available for renewal.',
            trainerId: membership.trainer_id ? String(membership.trainer_id) : undefined,
            ...window,
            trainers,
        });
    } catch (error) {
        console.error('Trainer renewal quote failed:', error);
        return fail('Could not check trainer renewal. Try again shortly.', 500);
    }
}

export async function POST(request: NextRequest, context: RouteContext) {
    try {
        const access = await authorize(request, context);
        if (access instanceof NextResponse) return access;
        const { membership, membershipId, user } = access;
        const body = await request.json().catch(() => null);
        const reference = typeof body?.transactionId === 'string' ? body.transactionId.trim() : '';
        const amount = Number(body?.amount);
        const date = typeof body?.paymentDate === 'string' ? body.paymentDate : '';
        const parsedDate = new Date(date);
        const screenshot = typeof body?.screenshotPath === 'string' ? body.screenshotPath.split('/') : [];
        const trainerId = body?.trainerId;
        if (!/^\d{12}$/.test(reference) || !Number.isFinite(amount) || amount <= 0 ||
            !/^\d{4}-\d{2}-\d{2}$/.test(date) || !Number.isFinite(parsedDate.getTime()) ||
            parsedDate.toISOString().slice(0, 10) !== date || screenshot.length !== 3 ||
            screenshot[0] !== user.id || screenshot[1] !== String(membershipId) ||
            !/^[\w.-]+\.(png|jpe?g|webp|heic|heif)$/i.test(screenshot[2]) ||
            typeof trainerId !== 'string' || !trainerId || Number(body?.durationMonths) !== 1) {
            return fail('Enter a valid payment reference, date, trainer and screenshot for a one-month renewal.', 400);
        }

        const requestKey = {
            p_membership_id: membershipId,
            p_user_id: user.id,
            p_transaction_id: reference,
            p_request: { amount, trainerId, paymentDate: date },
        };
        const respond = (data: { outcome?: string; payment?: object } | null) => {
            if (data?.outcome === 'committed' || data?.outcome === 'replay') {
                return NextResponse.json({ success: true, isIdempotentReplay: data.outcome === 'replay', payment: data.payment });
            }
            if (data?.outcome === 'duplicate_pending') return fail('A payment is already awaiting gym verification.', 409);
            if (data?.outcome === 'reference_conflict') return fail('This payment reference is already recorded. Check Payment History.', 409);
            if (data?.outcome === 'price_changed' || data?.outcome === 'membership_changed') {
                return fail('The trainer price or membership changed. Refresh the renewal details before submitting.', 409);
            }
            throw new Error('Unexpected trainer renewal result');
        };
        const { data: existing, error: replayError } = await supabaseAdmin.rpc('submit_trainer_renewal_atomic', requestKey);
        const isMissingRpc = (err: any) =>
            Boolean(err && (err.code === 'PGRST202' || err.code === '42883' || String(err.message || '').toLowerCase().includes('submit_trainer_renewal_atomic')));

        if (replayError && !isMissingRpc(replayError)) throw replayError;
        if (!replayError && existing?.outcome !== 'ready') return respond(existing);

        const window = getRenewalWindow(membership);
        if (window.reason) return fail(window.reason, 400);
        const { data: trainer, error: trainerError } = await supabaseAdmin.from('trainers')
            .select('id, name, price, is_active').eq('id', trainerId).maybeSingle();
        if (trainerError) throw trainerError;
        if (!trainer?.is_active || Number(trainer.price) <= 0 || Number(trainer.price) !== amount) {
            return fail('The trainer or their fee changed. Refresh the renewal details before submitting.', 409);
        }

        if (!replayError) {
            const { data, error } = await supabaseAdmin.rpc('submit_trainer_renewal_atomic', {
                ...requestKey,
                p_write: {
                    payment: { payment_date: date, amount, payment_screenshot_url: screenshot.join('/') },
                    assignment: { trainer_id: trainer.id, period_start: window.start, period_end: window.end },
                    notice: `Trainer renewal payment submitted for ${trainer.name} (one month). Please verify payment.`,
                },
            });
            if (!error) return respond(data);
            if (!isMissingRpc(error)) throw error;
        }

        // Fallback when submit_trainer_renewal_atomic RPC is not deployed
        const { data: existingRef } = await supabaseAdmin
            .from('membership_payments')
            .select('*')
            .eq('transaction_id', reference)
            .maybeSingle();
        if (existingRef) {
            if (existingRef.membership_id === membershipId && existingRef.payment_purpose === 'trainer_renewal') {
                return NextResponse.json({ success: true, isIdempotentReplay: true, payment: existingRef });
            }
            return fail('This payment reference is already recorded. Check Payment History.', 409);
        }

        const { data: existingPending } = await supabaseAdmin
            .from('membership_payments')
            .select('id')
            .eq('membership_id', membershipId)
            .eq('status', 'pending')
            .limit(1)
            .maybeSingle();
        if (existingPending) {
            return fail('A payment is already awaiting gym verification.', 409);
        }

        const { data: insertedPayment, error: insertErr } = await supabaseAdmin
            .from('membership_payments')
            .insert({
                membership_id: membershipId,
                user_id: user.id,
                transaction_id: reference,
                payment_date: date,
                amount,
                payment_screenshot_url: screenshot.join('/'),
                status: 'pending',
                payment_purpose: 'trainer_renewal',
            })
            .select('*')
            .single();
        if (insertErr) throw insertErr;

        try {
            await supabaseAdmin.from('notifications').insert({
                recipient_id: null,
                actor_role: 'member',
                type: 'payment',
                content: `Trainer renewal payment submitted for ${trainer.name} (one month). Please verify payment.`,
            });
        } catch {}

        return NextResponse.json({ success: true, isIdempotentReplay: false, payment: insertedPayment });
    } catch (error) {
        console.error('Trainer renewal submission failed:', error);
        return fail('Trainer renewal could not be confirmed. Check Payment History or retry with the same reference.', 500);
    }
}
