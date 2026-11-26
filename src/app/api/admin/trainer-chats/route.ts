import { NextRequest, NextResponse } from 'next/server';
import { createClient } from '@supabase/supabase-js';
import { validateAdminSession, getAdminTokenFromRequest } from '@/lib/adminAuth';

const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
const supabaseServiceKey = process.env.SUPABASE_SERVICE_ROLE_KEY;
const supabaseAdmin = createClient(supabaseUrl || '', supabaseServiceKey || '', {
  auth: { autoRefreshToken: false, persistSession: false },
});

function formatConversationTime(isoString?: string): string {
  if (!isoString) return '';
  const d = new Date(isoString);
  if (isNaN(d.getTime())) return isoString;
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
  }
  const yesterday = new Date(now);
  yesterday.setDate(yesterday.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) {
    return 'Yesterday';
  }
  return d.toLocaleDateString('en-IN', { day: 'numeric', month: 'short' });
}

export async function GET(request: NextRequest) {
  try {
    const token = getAdminTokenFromRequest(request);
    if (!token) return NextResponse.json({ error: 'Not authenticated' }, { status: 401 });
    const admin = await validateAdminSession(token);
    if (!admin) return NextResponse.json({ error: 'Invalid or expired admin session' }, { status: 401 });

    const { data: messages, error: msgErr } = await supabaseAdmin
      .from('trainer_messages')
      .select('*')
      .order('created_at', { ascending: false });

    if (msgErr) throw msgErr;

    const { data: assignedMemberships } = await supabaseAdmin
      .from('memberships')
      .select('id, user_id, trainer_id, trainer_name, trainer_assigned')
      .or('trainer_assigned.eq.true,trainer_id.not.is.null');

    const pairs = new Map<string, { trainerId: string; memberId: string; latestMsg?: any; fallbackTrainerName?: string }>();

    (messages || []).forEach((m: any) => {
      if (!m.trainer_id || !m.user_id) return;
      const key = `${m.trainer_id}__${m.user_id}`;
      if (!pairs.has(key)) {
        pairs.set(key, {
          trainerId: String(m.trainer_id),
          memberId: String(m.user_id),
          latestMsg: m,
        });
      }
    });

    (assignedMemberships || []).forEach((m: any) => {
      if (!m.trainer_id || !m.user_id) return;
      const key = `${m.trainer_id}__${m.user_id}`;
      if (!pairs.has(key)) {
        pairs.set(key, {
          trainerId: String(m.trainer_id),
          memberId: String(m.user_id),
          fallbackTrainerName: m.trainer_name || undefined,
        });
      }
    });

    if (pairs.size === 0) {
      return NextResponse.json({ conversations: [] });
    }

    const trainerIds = Array.from(new Set(Array.from(pairs.values()).map((p) => p.trainerId)));
    const memberIds = Array.from(new Set(Array.from(pairs.values()).map((p) => p.memberId)));

    const [{ data: trainers }, { data: profiles }] = await Promise.all([
      supabaseAdmin.from('trainers').select('id, name').in('id', trainerIds),
      supabaseAdmin.from('profiles').select('id, full_name').in('id', memberIds),
    ]);

    const trainersMap = new Map((trainers || []).map((t: any) => [String(t.id), t.name]));
    const profilesMap = new Map((profiles || []).map((p: any) => [String(p.id), p.full_name]));

    const conversations = Array.from(pairs.entries()).map(([key, pair]) => ({
      id: key,
      memberId: pair.memberId,
      memberName: profilesMap.get(pair.memberId) || 'Member',
      trainerId: pair.trainerId,
      trainerName: trainersMap.get(pair.trainerId) || pair.fallbackTrainerName || 'Trainer',
      lastMessage: pair.latestMsg?.content || 'No messages yet',
      lastMessageAt: formatConversationTime(pair.latestMsg?.created_at),
      unreadCount: 0,
    }));

    return NextResponse.json({ conversations });
  } catch (err: any) {
    console.error('Admin trainer chats list error:', err);
    return NextResponse.json({ error: err.message || 'Failed to fetch trainer chats' }, { status: 500 });
  }
}
