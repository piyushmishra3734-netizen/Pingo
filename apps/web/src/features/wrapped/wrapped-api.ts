/**
 * Pingo Wrapped: the numbers.
 *
 * Most of it is one call to `pingo_wrapped` (supabase/migrations/
 * 20261213000001_wrapped_snapshots.sql), which hands back the year as it was
 * worked out once and kept, for the signed-in person only. Two things live on the phone
 * instead and are added here: what was watched on PINGO TV (its history never
 * leaves the device) and, from this version on, how long PINGO TV played.
 */
import { getSupabaseClient } from '../../lib/supabase/client.js';
import { checkAccount, scoped } from '../tv/account.js';

export interface WrappedFriend {
  id: string;
  name: string;
  username: string | null;
  avatar: string | null;
  messages: number;
}

export interface WrappedSong {
  name: string;
  artists: unknown;
  image: unknown;
  plays: number;
}

export interface WrappedStats {
  year: number;
  joined_at: string | null;
  name: string | null;
  messages: number;
  photos: number;
  stickers: number;
  snaps: number;
  drawings: number;
  voice_notes: number;
  voice_minutes: number;
  ai_messages: number;
  active_days: number;
  longest_streak: number;
  busiest_day: { date: string; messages: number } | null;
  busiest_hour: number | null;
  calls: number;
  call_minutes: number;
  video_calls: number;
  top_friends: WrappedFriend[];
  songs_played: number;
  music_minutes: number;
  top_songs: WrappedSong[];
  playlists: number;
  stories: number;
  posts: number;
  reactions: number;
  lives: number;
  tv_votes: number;
  /** Share of this year's senders this person sent more than (0.97 = top 3%). */
  ahead_of: number | null;
  people_on_pingo: number;
  /** Added on the phone. */
  tv_titles: number;
  tv_minutes: number;
}

/** Wrapped is offered from 1 December to 15 January, for the year that is ending. */
export function wrappedYear(now = new Date()): number | null {
  const m = now.getMonth();
  if (m === 11) return now.getFullYear();
  if (m === 0 && now.getDate() <= 15) return now.getFullYear() - 1;
  return null;
}

const WATCH_KEY = 'pingo:tv-watch-seconds:v1';

/** Seconds PINGO TV actually played, per year. Called by the player while it plays. */
export function addWatchSeconds(seconds: number): void {
  if (!(seconds > 0) || seconds > 60) return;
  try {
    const year = String(new Date().getFullYear());
    const all = JSON.parse(localStorage.getItem(WATCH_KEY) ?? '{}') as Record<string, number>;
    all[year] = (all[year] ?? 0) + seconds;
    localStorage.setItem(WATCH_KEY, JSON.stringify(all));
  } catch {
    /* storage full or blocked: the count is a nicety */
  }
}

function localTv(year: number): { titles: number; minutes: number } {
  try {
    const history = JSON.parse((checkAccount(), localStorage.getItem(scoped('pingo:tv-history:v1'))) ?? '[]') as Array<{ at?: number }>;
    const from = new Date(year, 0, 1).getTime();
    const to = new Date(year + 1, 0, 1).getTime();
    const titles = history.filter((h) => typeof h.at === 'number' && h.at >= from && h.at < to).length;
    const seconds = (JSON.parse(localStorage.getItem(WATCH_KEY) ?? '{}') as Record<string, number>)[String(year)] ?? 0;
    return { titles, minutes: Math.round(seconds / 60) };
  } catch {
    return { titles: 0, minutes: 0 };
  }
}

/*
 * The year is worked out once on the server (wrapped_snapshots) and once more
 * kept here, so a replay, a second open or a slow network never asks again.
 * The phone's own TV numbers are added fresh each time; they cost nothing.
 *
 * Kept per account: one phone can sign in to more than one, and each must only
 * ever see its own year.
 */
const keptKey = (user: string, year: number) => `pingo:wrapped:${user}:${year}`;

export async function fetchWrapped(year: number): Promise<WrappedStats> {
  const { data: session } = await getSupabaseClient().auth.getSession();
  const user = session.session?.user.id;
  if (!user) throw new Error('Sign in to see your Wrapped.');
  let server: Omit<WrappedStats, 'tv_titles' | 'tv_minutes'> | null = null;
  try {
    // The first build kept it under the year alone, shared by every account.
    localStorage.removeItem(`pingo:wrapped:${year}`);
    const kept = localStorage.getItem(keptKey(user, year));
    if (kept) server = JSON.parse(kept);
  } catch {
    /* read it from the server instead */
  }
  if (!server) {
    const { data, error } = await getSupabaseClient().rpc('pingo_wrapped' as never, { p_year: year } as never);
    if (error) throw new Error(error.message);
    server = data as unknown as Omit<WrappedStats, 'tv_titles' | 'tv_minutes'>;
    try {
      localStorage.setItem(keptKey(user, year), JSON.stringify(server));
    } catch {
      /* storage full: it is asked again next time, which is still one small row */
    }
  }
  const tv = localTv(year);
  return { ...server, tv_titles: tv.titles, tv_minutes: tv.minutes };
}

/** The features PINGO has, and whether this person found each one this year. */
export function explored(s: WrappedStats): Array<{ name: string; used: boolean }> {
  return [
    { name: 'Chats', used: s.messages > 0 },
    { name: 'Calls', used: s.calls > 0 },
    { name: 'Video calls', used: s.video_calls > 0 },
    { name: 'Voice notes', used: s.voice_notes > 0 },
    { name: 'Photos', used: s.photos > 0 },
    { name: 'Snaps', used: s.snaps > 0 },
    { name: 'Stickers', used: s.stickers > 0 },
    { name: 'Drawing', used: s.drawings > 0 },
    { name: 'Stories', used: s.stories > 0 },
    { name: 'Live', used: s.lives > 0 },
    { name: 'Music', used: s.songs_played > 0 },
    { name: 'Playlists', used: s.playlists > 0 },
    { name: 'PINGO TV', used: s.tv_titles > 0 || s.tv_votes > 0 },
    { name: 'PINGO AI', used: s.ai_messages > 0 },
    { name: 'Reactions', used: s.reactions > 0 },
  ];
}

/** Minutes PINGO was the thing on: calls, voice notes, music and TV. */
export function minutesTogether(s: WrappedStats): number {
  return s.call_minutes + s.voice_minutes + s.music_minutes + s.tv_minutes;
}

/** "Top 3%" from the share of people this person sent more than. */
export function topPercent(s: WrappedStats): number | null {
  if (s.ahead_of == null || s.people_on_pingo < 5) return null;
  return Math.max(1, Math.ceil((1 - s.ahead_of) * 100));
}

/** A one-line character for the year, from when and how they talked. */
export function persona(s: WrappedStats): { title: string; line: string } {
  const h = s.busiest_hour;
  if (h != null && (h >= 23 || h < 4)) return { title: 'The Night Owl', line: 'Your best conversations happened after midnight.' };
  if (s.call_minutes > 600) return { title: 'The Voice', line: 'Why type when you can talk? You lived on calls.' };
  if (s.songs_played > 500) return { title: 'The DJ', line: 'There was always a song playing somewhere near you.' };
  if (s.stickers + s.snaps > 200) return { title: 'The Vibe', line: 'Stickers, snaps, and zero boring replies.' };
  if (s.longest_streak >= 30) return { title: 'The Loyal One', line: 'You showed up, day after day. Your people noticed.' };
  if (h != null && h >= 5 && h < 10) return { title: 'The Early Bird', line: 'Good mornings were your thing.' };
  return { title: 'The Heart of the Group', line: 'Every chat was a little better with you in it.' };
}
