/**
 * Meetings on Supabase (migration 20261218000000): the door, the list of
 * people, the chat, and the LiveKit pass (`meeting-token`).
 *
 * The tables are not in the generated client types yet, so queries go through
 * a loosely typed handle; every row is mapped into the shapes below.
 */

import { r2Upload } from '../../lib/r2-media.js';
import { getSupabaseClient } from '../../lib/supabase/client.js';
import type { LiveFile } from '../live/types.js';

export type MeetAccess = 'public' | 'private';
export type JoinResult = 'admitted' | 'waiting' | 'not_started' | 'ended' | 'locked' | 'removed' | 'denied' | 'not_found' | 'signed_out';

export interface MeetingDoor {
  id: string;
  code: string;
  title: string;
  hostId: string;
  hostName: string;
  hostAvatarUrl?: string;
  access: MeetAccess;
  scheduledFor?: number;
  status: 'open' | 'ended';
  locked: boolean;
  isHost: boolean;
  myStatus?: string;
}

export interface Meeting {
  id: string;
  code: string;
  title: string;
  hostId: string;
  access: MeetAccess;
  scheduledFor?: number;
  status: 'open' | 'ended';
  locked: boolean;
  recordingSince?: number;
  startedAt?: number;
  createdAt: number;
}

export interface MeetPerson {
  userId: string;
  name: string;
  avatarUrl?: string;
  status: 'waiting' | 'admitted' | 'denied' | 'left' | 'removed';
  handRaisedAt?: number;
}

export interface MeetMessage {
  id: string;
  userId: string;
  name: string;
  body: string;
  file?: LiveFile;
  createdAt: number;
}

type Row = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const db = () => getSupabaseClient() as any;

const time = (value: unknown): number | undefined => (typeof value === 'string' ? Date.parse(value) : undefined);

export function meetingLink(code: string): string {
  return `${window.location.origin}/meet/${code}`;
}

function toMeeting(row: Row): Meeting {
  return {
    id: String(row.id),
    code: String(row.code),
    title: String(row.title ?? ''),
    hostId: String(row.host_id),
    access: row.access === 'private' ? 'private' : 'public',
    ...(time(row.scheduled_for) ? { scheduledFor: time(row.scheduled_for)! } : {}),
    status: row.status === 'ended' ? 'ended' : 'open',
    locked: row.locked === true,
    ...(time(row.recording_since) ? { recordingSince: time(row.recording_since)! } : {}),
    ...(time(row.started_at) ? { startedAt: time(row.started_at)! } : {}),
    createdAt: time(row.created_at) ?? Date.now(),
  };
}

const names = new Map<string, { name: string; avatarUrl?: string }>();

async function profilesFor(ids: string[]): Promise<Map<string, { name: string; avatarUrl?: string }>> {
  const missing = [...new Set(ids)].filter((id) => !names.has(id));
  if (missing.length > 0) {
    const { data } = await db().from('profiles').select('id, display_name, avatar_url').in('id', missing);
    for (const row of (data ?? []) as Row[]) {
      names.set(String(row.id), {
        name: String(row.display_name ?? 'Someone'),
        ...(row.avatar_url ? { avatarUrl: String(row.avatar_url) } : {}),
      });
    }
  }
  return names;
}

export async function me(): Promise<string | undefined> {
  const { data } = await getSupabaseClient().auth.getSession();
  return data.session?.user.id;
}

export async function createMeeting(input: { title: string; access: MeetAccess; scheduledFor?: Date }): Promise<Meeting> {
  const { data, error } = await db().rpc('create_meeting', {
    p_title: input.title,
    p_access: input.access,
    p_scheduled_for: input.scheduledFor ? input.scheduledFor.toISOString() : null,
  });
  if (error || !data) throw new Error("Couldn't create the meeting. Try again.");
  return toMeeting(data as Row);
}

export async function meetingDoor(code: string): Promise<MeetingDoor | undefined> {
  const { data, error } = await db().rpc('meeting_by_code', { p_code: code });
  if (error) throw new Error("Couldn't open this meeting.");
  const row = ((data ?? []) as Row[])[0];
  if (!row) return undefined;
  return {
    id: String(row.id),
    code: String(row.code),
    title: String(row.title ?? ''),
    hostId: String(row.host_id),
    hostName: String(row.host_name ?? 'Someone'),
    ...(row.host_avatar ? { hostAvatarUrl: String(row.host_avatar) } : {}),
    access: row.access === 'private' ? 'private' : 'public',
    ...(time(row.scheduled_for) ? { scheduledFor: time(row.scheduled_for)! } : {}),
    status: row.status === 'ended' ? 'ended' : 'open',
    locked: row.locked === true,
    isHost: row.is_host === true,
    ...(row.my_status ? { myStatus: String(row.my_status) } : {}),
  };
}

export async function joinMeeting(code: string): Promise<JoinResult> {
  const { data, error } = await db().rpc('join_meeting', { p_code: code });
  if (error) throw new Error("Couldn't join. Check your connection.");
  return String(data) as JoinResult;
}

export async function myMeetings(): Promise<Meeting[]> {
  const mine = await me();
  if (!mine) return [];
  const { data } = await db()
    .from('meetings')
    .select('*')
    .eq('host_id', mine)
    .eq('status', 'open')
    .order('scheduled_for', { ascending: true, nullsFirst: false })
    .limit(30);
  const now = Date.now();
  return ((data ?? []) as Row[])
    .map(toMeeting)
    // Upcoming, or started within the last day: an old instant room is not "upcoming".
    .filter((meeting) => (meeting.scheduledFor ?? meeting.createdAt) > now - 24 * 60 * 60 * 1000);
}

export async function readMeeting(id: string): Promise<Meeting | undefined> {
  const { data } = await db().from('meetings').select('*').eq('id', id).maybeSingle();
  return data ? toMeeting(data as Row) : undefined;
}

export async function people(meetingId: string): Promise<MeetPerson[]> {
  const { data } = await db().from('meeting_participants').select('*').eq('meeting_id', meetingId);
  const rows = (data ?? []) as Row[];
  const profiles = await profilesFor(rows.map((row) => String(row.user_id)));
  return rows.map((row) => {
    const id = String(row.user_id);
    const profile = profiles.get(id);
    return {
      userId: id,
      name: profile?.name ?? 'Someone',
      ...(profile?.avatarUrl ? { avatarUrl: profile.avatarUrl } : {}),
      status: String(row.status) as MeetPerson['status'],
      ...(time(row.hand_raised_at) ? { handRaisedAt: time(row.hand_raised_at)! } : {}),
    };
  });
}

async function toMessage(row: Row): Promise<MeetMessage> {
  const id = String(row.user_id);
  const profile = (await profilesFor([id])).get(id);
  return {
    id: String(row.id),
    userId: id,
    name: profile?.name ?? 'Someone',
    body: String(row.body),
    createdAt: time(row.created_at) ?? Date.now(),
    ...(row.file_path && row.file_name
      ? {
          file: {
            path: String(row.file_path),
            name: String(row.file_name),
            ...(typeof row.file_size === 'number' ? { size: row.file_size } : {}),
            ...(row.file_type ? { type: String(row.file_type) } : {}),
          },
        }
      : {}),
  };
}

export async function messages(meetingId: string): Promise<MeetMessage[]> {
  const { data } = await db().from('meeting_messages').select('*').eq('meeting_id', meetingId).order('created_at', { ascending: true }).limit(200);
  return Promise.all(((data ?? []) as Row[]).map(toMessage));
}

export const messageFromRow = (row: Row) => toMessage(row);
export const meetingFromRow = (row: Row) => toMeeting(row);

export async function sendMessage(meetingId: string, body: string): Promise<MeetMessage> {
  const mine = await me();
  const { data, error } = await db()
    .from('meeting_messages')
    .insert({ meeting_id: meetingId, user_id: mine, body: body.trim().slice(0, 1000) })
    .select('*')
    .single();
  if (error) throw new Error("Couldn't send.");
  return toMessage(data as Row);
}

export async function sendFile(meetingId: string, file: File, onProgress?: (fraction: number) => void): Promise<MeetMessage> {
  const mine = await me();
  const type = file.type || 'application/octet-stream';
  const stored = await r2Upload('doc', file, type, onProgress);
  if (!stored) throw new Error("Couldn't upload the file. Try again.");
  const name = file.name.trim().slice(0, 200) || 'File';
  const { data, error } = await db()
    .from('meeting_messages')
    .insert({ meeting_id: meetingId, user_id: mine, body: name, file_path: stored.path, file_name: name, file_size: file.size, file_type: type })
    .select('*')
    .single();
  if (error) throw new Error("Couldn't share the file.");
  return toMessage(data as Row);
}

export async function setSeat(meetingId: string, userId: string, status: MeetPerson['status']): Promise<void> {
  await db().from('meeting_participants').update({ status }).eq('meeting_id', meetingId).eq('user_id', userId);
}

export async function setHand(meetingId: string, userId: string, raised: boolean): Promise<void> {
  await db()
    .from('meeting_participants')
    .update({ hand_raised_at: raised ? new Date().toISOString() : null })
    .eq('meeting_id', meetingId)
    .eq('user_id', userId);
}

export async function updateMeeting(meetingId: string, patch: { locked?: boolean; status?: 'ended'; recording?: boolean }): Promise<void> {
  await db()
    .from('meetings')
    .update({
      ...(patch.locked !== undefined ? { locked: patch.locked } : {}),
      ...(patch.status ? { status: patch.status, ended_at: new Date().toISOString() } : {}),
      ...(patch.recording !== undefined ? { recording_since: patch.recording ? new Date().toISOString() : null } : {}),
    })
    .eq('id', meetingId);
}

export async function meetingGrant(meetingId: string, screen = false): Promise<{ url: string; token: string }> {
  const { data, error } = await getSupabaseClient().functions.invoke('meeting-token', { body: { meetingId, ...(screen ? { screen: true } : {}) } });
  if (error) throw new Error('Could not join the call.');
  const grant = data as { url?: string; token?: string } | undefined;
  if (!grant?.url || !grant.token) throw new Error('Meetings are not configured yet.');
  return { url: grant.url, token: grant.token };
}

/** A calendar file for a scheduled meeting: one tap and it is in their calendar. */
export function meetingIcs(meeting: { title: string; code: string; scheduledFor: number }): Blob {
  const stamp = (ms: number) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d{3}/, '');
  const lines = [
    'BEGIN:VCALENDAR',
    'VERSION:2.0',
    'PRODID:-//PINGO//Meetings//EN',
    'BEGIN:VEVENT',
    `UID:${meeting.code}@pingochat.xyz`,
    `DTSTAMP:${stamp(Date.now())}`,
    `DTSTART:${stamp(meeting.scheduledFor)}`,
    `DTEND:${stamp(meeting.scheduledFor + 60 * 60 * 1000)}`,
    `SUMMARY:${(meeting.title || 'PINGO meeting').replace(/[\n,;]/g, ' ')}`,
    `URL:${meetingLink(meeting.code)}`,
    `DESCRIPTION:Join on PINGO: ${meetingLink(meeting.code)}`,
    'END:VEVENT',
    'END:VCALENDAR',
  ];
  return new Blob([lines.join('\r\n')], { type: 'text/calendar' });
}
