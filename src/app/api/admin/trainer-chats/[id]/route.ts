import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { validateAdminSession, getAdminTokenFromRequest } from '@/lib/adminAuth';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabaseAdmin = createClient(supabaseUrl || '', supabaseServiceKey || '', {
  auth: { autoRefreshToken: false, persistSession: false },
});

export async function GET(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  try {
    const token = getAdminTokenFromRequest(request);
    if (!token) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    const admin = await validateAdminSession(token);
    if (!admin) return NextResponse.json({ error: 'Invalid or expired admin session' }, { status: 401 });

    const { id } = await context.params;
    const decoded = decodeURIComponent(id || '');
    const parts = decoded.split('__');
    if (parts.length !== 2 || !parts[0] || !parts[1]) {
      return NextResponse.json({ error: 'Invalid conversation id' }, { status: 400 });
    }

    const [trainerId, memberId] = parts;
    const { data: messages, error } = await supabaseAdmin
      .from('trainer_messages')
      .select('*')
      .eq('trainer_id', trainerId)
      .eq('user_id', memberId)
      .order('created_at', { ascending: true });

    if (error) throw error;

    return NextResponse.json({ messages: messages || [] });
  } catch (err: any) {
    console.error('Admin trainer chat thread error:', err);
    return NextResponse.json({ error: err.message || 'Failed to fetch trainer chat messages' }, { status: 500 });
  }
}
