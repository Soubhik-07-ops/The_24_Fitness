// src/app/api/trainer/weekly-charts/[id]/route.ts
import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { getTrainerFromRequest } from '@/lib/trainerAuth';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;

const supabaseAdmin = createClient(supabaseUrl || '', supabaseServiceKey || '', {
    auth: { autoRefreshToken: false, persistSession: false }
});

// PUT: Update a weekly chart
export async function PUT(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const trainer = await getTrainerFromRequest(request);
        if (!trainer) {
            return NextResponse.json({ error: 'Not authenticated or session expired' }, { status: 401 });
        }

        const { id } = await context.params;
        const chartId = Number(id);
        if (!Number.isSafeInteger(chartId) || chartId <= 0) {
            return NextResponse.json({ error: 'Invalid chart ID' }, { status: 400 });
        }

        // Verify that this chart belongs to a membership assigned to this trainer
        // AND trainer period is active (allows updating admin-uploaded charts after renewal)
        const { data: chart, error: chartError } = await supabaseAdmin
            .from('weekly_charts')
            .select(`
                *,
                memberships!inner(
                    id,
                    status,
                    trainer_id,
                    trainer_assigned,
                    trainer_period_end
                )
            `)
            .eq('id', chartId)
            .single();

        if (chartError || !chart || !chart.memberships) {
            return NextResponse.json(
                { error: 'Chart not found' },
                { status: 404 }
            );
        }

        const membership = Array.isArray(chart.memberships) ? chart.memberships[0] : chart.memberships;
        
        // Verify trainer is assigned to this membership
        if (membership.trainer_id !== trainer.id || !membership.trainer_assigned) {
            return NextResponse.json(
                { error: 'You are not assigned as trainer for this membership' },
                { status: 403 }
            );
        }

        // Verify trainer period is active (allows managing charts after renewal)
        if (membership.trainer_period_end) {
            const periodEnd = new Date(membership.trainer_period_end);
            const now = new Date();
            if (periodEnd < now) {
                return NextResponse.json(
                    { error: 'Your trainer access period for this membership has expired' },
                    { status: 403 }
                );
            }
        }

        const body = await request.json().catch(() => null);
        if (!body || typeof body !== 'object') {
            return NextResponse.json({ error: 'Invalid chart update' }, { status: 400 });
        }
        const { title, content, file_url, publish, expected_updated_at } = body;
        if ((title !== undefined && typeof title !== 'string') ||
            (content != null && typeof content !== 'string') ||
            (file_url != null && typeof file_url !== 'string') ||
            (publish !== undefined && typeof publish !== 'boolean') ||
            (expected_updated_at !== undefined && typeof expected_updated_at !== 'string')) {
            return NextResponse.json({ error: 'Invalid chart update' }, { status: 400 });
        }

        const changedMessage = 'This chart changed. Close the editor, refresh your charts, and try again.';
        if (expected_updated_at !== undefined && expected_updated_at !== (chart.updated_at || chart.created_at)) {
            return NextResponse.json({ error: changedMessage }, { status: 409 });
        }

        const draftMarker = /^\[DRAFT\]\r?\n?/;
        const status = String(chart.status || '').toUpperCase();
        const isDraft = status === 'DRAFT' || draftMarker.test(chart.content || '');
        if (publish === false && !isDraft) {
            return NextResponse.json({ error: changedMessage }, { status: 409 });
        }

        let updatedContent = content === undefined ? chart.content : content;
        if (publish !== undefined) {
            const text = (updatedContent || '').replace(draftMarker, '');
            updatedContent = publish ? text : `[DRAFT]\n${text}`;
        }
        // Some installations have a status column as well as the content marker.
        const publishedStatus = publish && status === 'DRAFT'
            ? { status: chart.status === 'draft' ? 'published' : 'PUBLISHED' }
            : {};

        const update = supabaseAdmin
            .from('weekly_charts')
            .update({
                title: title !== undefined ? title : chart.title,
                content: updatedContent,
                file_url: file_url !== undefined ? file_url : chart.file_url,
                updated_at: new Date().toISOString(),
                ...publishedStatus
            })
            .eq('id', chartId)
            .eq('membership_id', chart.membership_id);
        const { data: updatedChart, error: updateError } = await (chart.updated_at
            ? update.eq('updated_at', chart.updated_at)
            : update.is('updated_at', null))
            .select()
            .maybeSingle();

        if (updateError) {
            throw updateError;
        }
        if (!updatedChart) {
            return NextResponse.json({ error: changedMessage }, { status: 409 });
        }

        return NextResponse.json({
            success: true,
            chart: updatedChart
        });
    } catch (err) {
        return NextResponse.json(
            { error: err instanceof Error ? err.message : 'Failed to update weekly chart' },
            { status: 500 }
        );
    }
}

// DELETE: Delete a weekly chart
export async function DELETE(
    request: NextRequest,
    context: { params: Promise<{ id: string }> }
) {
    try {
        const trainer = await getTrainerFromRequest(request);
        if (!trainer) {
            return NextResponse.json({ error: 'Not authenticated or session expired' }, { status: 401 });
        }

        const { id } = await context.params;
        const chartId = parseInt(id);
        if (isNaN(chartId)) {
            return NextResponse.json({ error: 'Invalid chart ID' }, { status: 400 });
        }

        // Verify that this chart belongs to a membership assigned to this trainer
        // AND trainer period is active (allows deleting admin-uploaded charts after renewal)
        const { data: chart, error: chartError } = await supabaseAdmin
            .from('weekly_charts')
            .select(`
                id,
                memberships!inner(
                    id,
                    trainer_id,
                    trainer_assigned,
                    trainer_period_end
                )
            `)
            .eq('id', chartId)
            .single();

        if (chartError || !chart || !chart.memberships) {
            return NextResponse.json(
                { error: 'Chart not found' },
                { status: 404 }
            );
        }

        const membership = Array.isArray(chart.memberships) ? chart.memberships[0] : chart.memberships;
        
        // Verify trainer is assigned to this membership
        if (membership.trainer_id !== trainer.id || !membership.trainer_assigned) {
            return NextResponse.json(
                { error: 'You are not assigned as trainer for this membership' },
                { status: 403 }
            );
        }

        // Verify trainer period is active (allows managing charts after renewal)
        if (membership.trainer_period_end) {
            const periodEnd = new Date(membership.trainer_period_end);
            const now = new Date();
            if (periodEnd < now) {
                return NextResponse.json(
                    { error: 'Your trainer access period for this membership has expired' },
                    { status: 403 }
                );
            }
        }

        // Delete the chart
        const { error: deleteError } = await supabaseAdmin
            .from('weekly_charts')
            .delete()
            .eq('id', chartId);

        if (deleteError) {
            throw deleteError;
        }

        return NextResponse.json({
            success: true,
            message: 'Chart deleted successfully'
        });
    } catch (err) {
        return NextResponse.json(
            { error: err instanceof Error ? err.message : 'Failed to delete weekly chart' },
            { status: 500 }
        );
    }
}

