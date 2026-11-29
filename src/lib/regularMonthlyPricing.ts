import type { SupabaseClient } from '@supabase/supabase-js';

export const MONTHLY_FEE = 800;
export const FIRST_MONTH_TOTAL = MONTHLY_FEE + 400;

export async function isRenewingMembership(db: SupabaseClient, id: string | number, status: string) {
    if (status !== 'rejected') return ['active', 'grace_period', 'expired'].includes(status);

    const { data, error } = await db.from('membership_payments')
        .select('id')
        .eq('membership_id', id)
        .eq('status', 'verified')
        .or('payment_purpose.is.null,payment_purpose.neq.trainer_renewal')
        .limit(1)
        .maybeSingle();
    if (error) throw error;
    return Boolean(data);
}
