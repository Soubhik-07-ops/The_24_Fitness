import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const serviceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const anonKey = process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
const nativeRedirect = 'the24fitnessapp://reset-password';
const webRedirect = process.env.PASSWORD_RECOVERY_WEB_URL || 'https://www.the24fitness.co.in/reset-password';
const clientOptions = { auth: { autoRefreshToken: false, persistSession: false, detectSessionInUrl: false } };

function accepted() {
    return NextResponse.json({ success: true });
}

function unavailable() {
    return NextResponse.json({ success: false }, { status: 503 });
}

export async function POST(request: NextRequest) {
    const body = await request.json().catch(() => null);
    const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
    const redirectTo = body?.redirectTo;
    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) ||
        (redirectTo !== nativeRedirect && redirectTo !== webRedirect)) {
        return NextResponse.json({ success: false }, { status: 400 });
    }

    // Match the standard recovery response without dispatching to generated addresses.
    if (/^\d+@the24fitness\.in$/i.test(email)) return accepted();
    if (!supabaseUrl || !serviceKey || !anonKey) return unavailable();

    try {
        const adminClient = createClient(supabaseUrl, serviceKey, clientOptions);
        // Escape pattern characters so an address is compared literally, ignoring case.
        const literalEmail = email.replace(/[\\%_]/g, '\\$&');
        const { data: admin, error: lookupError } = await adminClient
            .from('admins')
            .select('id')
            .ilike('email', literalEmail)
            .limit(1)
            .maybeSingle();

        if (lookupError) return unavailable();
        // All admin rows are protected, including inactive and super-admin accounts.
        if (admin) return accepted();

        const recoveryClient = createClient(supabaseUrl, anonKey, clientOptions);
        const { error } = await recoveryClient.auth.resetPasswordForEmail(email, { redirectTo });
        if (error?.status === 429) {
            return NextResponse.json({ success: false }, { status: 429 });
        }
        if (error && error.code !== 'user_not_found') return unavailable();
        return accepted();
    } catch {
        return unavailable();
    }
}
