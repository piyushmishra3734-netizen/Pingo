import { getSupabaseClient, isSupabaseConfigured } from '../../lib/supabase/client.js';
import type { MediaType, TmdbMedia, TmdbMediaDetails } from './types.js';
import { adoptShared, onAccountChange, scoped } from './account.js';
import { engage, hasKeywords, knownTitle, rememberKeywords, rememberTitles, unengage } from './feed/store.js';
import { shareWatchingOn } from './watching.js';

/**
 * What this viewer likes, told to the server so "For you" can be built.
 *
 * Every title is a key: `m<id>` for a film, `t<id>` for a series. Events are
 * buffered here and sent in one small call (`tv_log`) every few seconds, when
 * the app goes to the background, or when the player closes, so watching a
 * film costs a handful of requests, not one per second.
 *
 * The catalogue the ranking draws from is the titles this app has shown
 * (`tv_note`): each one once a day at most, a few hundred bytes each.
 *
 * Weights live in the database (`tv_log`), not here, so they can be tuned
 * without an app update.
 */

export type TasteKind = 'watch' | 'finish' | 'history' | 'list' | 'unlist' | 'share' | 'trailer' | 'details' | 'search' | 'abandon' | 'hide' | 'unhide';
interface TasteEvent {
  k: string;
  t: TasteKind;
  v?: number;
  p?: number;
}

export const typeOf = (m: TmdbMedia): MediaType => m.media_type ?? (m.title ? 'movie' : 'tv');
export const keyOf = (m: TmdbMedia, type: MediaType = typeOf(m)): string => `${type === 'tv' ? 't' : 'm'}${m.id}`;

/* ---------- events ---------- */

let events: TasteEvent[] = [];
let privacySent: boolean | null = null;
let timer: number | undefined;
const staleListeners = new Set<() => void>();

/** Events that should change the page the next time it is drawn. */
const RESHAPES: ReadonlySet<TasteKind> = new Set(['finish', 'hide', 'unhide', 'list', 'abandon']);

export function logTaste(key: string, t: TasteKind, v?: number, p?: number): void {
  if (!/^[mt]\d{1,9}$/.test(key)) return;
  // This phone knows first: the page can change before the server hears of it.
  if (t === 'finish' || t === 'hide') markGone(key, true);
  if (t === 'finish') writeJson(LAST_FINISHED_KEY, { k: key, at: Date.now() });
  if (t === 'unhide') markGone(key, false);
  if (t === 'details' || t === 'trailer') opened(key);
  // The feed engine's one value per title (report step 2).
  if (t === 'finish') engage(key, 1);
  else if (t === 'list') engage(key, 0.4);
  else if (t === 'abandon') engage(key, -0.3);
  else if (t === 'hide') engage(key, -1);
  else if (t === 'unhide') unengage(key);
  events.push({ k: key, t, ...(v !== undefined ? { v: Math.round(v) } : {}), ...(p !== undefined ? { p: Math.round(p * 1000) / 1000 } : {}) });
  if (RESHAPES.has(t)) staleListeners.forEach((fn) => fn());
  schedule(events.length >= 40 ? 0 : 8000);
}

export function onTasteChanged(fn: () => void): () => void {
  staleListeners.add(fn);
  return () => staleListeners.delete(fn);
}

function schedule(ms: number) {
  if (timer !== undefined) {
    if (ms > 0) return;
    window.clearTimeout(timer);
  }
  timer = window.setTimeout(() => {
    timer = undefined;
    void flush();
  }, ms);
}

export async function flush(): Promise<void> {
  flushPlaying();
  const priv = !shareWatchingOn();
  if (!events.length && privacySent === priv) return;
  if (!isSupabaseConfigured()) return;
  const batch = events.slice(0, 200);
  events = events.slice(batch.length);
  try {
    const { error } = await getSupabaseClient().rpc('tv_log' as never, { p_events: batch, p_private: priv } as never);
    if (error) throw error;
    privacySent = priv;
  } catch {
    // Offline or signed out: keep the newest events for the next try.
    events = [...batch, ...events].slice(-400);
  }
  if (events.length) schedule(30000);
}

if (typeof window !== 'undefined') {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'hidden') void flush();
  });
  window.addEventListener('pagehide', () => void flush());
}

/* ---------- the film playing now ---------- */

interface Playing {
  key: string;
  seconds: number;
  /** Seconds not yet reported. */
  pending: number;
  fraction: number;
  finished: boolean;
}
let playing: Playing | null = null;

/** The player opened on this title (called with the watch history). */
export function setPlaying(media: TmdbMedia, type: MediaType): void {
  const key = keyOf(media, type);
  if (playing?.key === key) return;
  endPlaying();
  playing = { key, seconds: 0, pending: 0, fraction: 0, finished: false };
  rememberNeighbors(media, type);
}

/** Called by the player as it plays: seconds actually played, and how far in. */
export function reportPlayed(seconds: number, fraction: number): void {
  if (!playing || !(seconds > 0)) return;
  playing.seconds += seconds;
  playing.pending += seconds;
  if (Number.isFinite(fraction)) playing.fraction = Math.max(playing.fraction, Math.min(1, fraction));
  if (!playing.finished && playing.fraction >= 0.85 && playing.seconds >= 600) {
    playing.finished = true;
    flushPlaying();
    logTaste(playing.key, 'finish');
  } else if (playing.pending >= 300) {
    flushPlaying();
  }
}

function flushPlaying() {
  if (!playing || playing.pending < 5) return;
  // How much of it was watched decides its engagement: 70% (or a series 40 minutes) is a full watch.
  const full = playing.fraction >= 0.7 || (playing.key[0] === 't' && playing.seconds >= 2400);
  if (full || playing.fraction >= 0.2) engage(playing.key, full ? 1 : 0.5);
  const v = Math.min(600, playing.pending);
  playing.pending = 0;
  events.push({ k: playing.key, t: 'watch', v: Math.round(v), p: Math.round(playing.fraction * 1000) / 1000 });
  schedule(8000);
}

/** The player closed. Under five minutes and under a tenth in: it did not take. */
export function endPlaying(): void {
  if (!playing) return;
  const was = playing;
  flushPlaying();
  playing = null;
  if (!was.finished && was.seconds > 20 && was.seconds < 300 && was.fraction < 0.1) logTaste(was.key, 'abandon');
  void flush();
}

/* ---------- the catalogue ---------- */

// v2: neighbour lists are ranked and filtered now, so every title is sent again once.
const NOTED_KEY = 'pingo:tv-noted:v2';
let noted: Record<string, number> = {};
try {
  noted = JSON.parse(localStorage.getItem(NOTED_KEY) ?? '{}') as Record<string, number>;
} catch {
  noted = {};
}
let pendingTitles = new Map<string, unknown>();
let pendingNeighbors: Array<{ k: string; n: string[] }> = [];
let noteTimer: number | undefined;

const DAY = 24 * 60 * 60 * 1000;
const PATH = /^\/[A-Za-z0-9._-]{1,80}$/;

/** Titles the app has shown: added to the shared catalogue at most once a day each. */
export function noteTitles(items: TmdbMedia[]): void {
  rememberTitles(items);
  const now = Date.now();
  for (const m of items) {
    if (!m?.id || !(m.title || m.name)) continue;
    const key = keyOf(m);
    if ((noted[key] ?? 0) > now - DAY || pendingTitles.has(key)) continue;
    pendingTitles.set(key, {
      k: key,
      t: (m.title || m.name || '').slice(0, 200),
      ...(m.poster_path && PATH.test(m.poster_path) ? { p: m.poster_path } : {}),
      ...(m.backdrop_path && PATH.test(m.backdrop_path) ? { b: m.backdrop_path } : {}),
      ...(m.original_language && /^[a-z]{2,3}$/.test(m.original_language) ? { l: m.original_language } : {}),
      g: (m.genre_ids ?? []).slice(0, 8),
      r: m.vote_average ?? 0,
      c: m.vote_count ?? 0,
      pop: m.popularity ?? 0,
      ...((m.release_date || m.first_air_date) && /^\d{4}-\d{2}-\d{2}$/.test(m.release_date || m.first_air_date || '') ? { d: m.release_date || m.first_air_date } : {}),
    });
  }
  scheduleNote();
}

/** A title's details came back: its "more like this" lists become its neighbours. */
/*
 * TMDB's two lists are rough: "similar" matches keywords and happily puts The
 * Flintstones next to Jujutsu Kaisen. Each candidate is scored instead of
 * taken in order: on both lists > recommendations > similar, it must share a
 * genre (TV and film genre ids made comparable), cartoons and family titles
 * only follow cartoons and family titles, the same language counts for more,
 * and poorly rated titles are dropped.
 */
const TV_TO_MOVIE: Record<number, number[]> = { 10759: [28, 12], 10765: [878, 14], 10768: [10752], 10762: [10751], 10766: [18], 10764: [99] };
const genreSet = (ids: number[] | undefined) => new Set((ids ?? []).flatMap((g) => TV_TO_MOVIE[g] ?? [g]));
const ANIMATION = 16;
const FAMILY = 10751;

export function rankNeighbors(seed: { genres: number[]; lang?: string | undefined }, recommendations: TmdbMedia[], similar: TmdbMedia[]): TmdbMedia[] {
  const want = genreSet(seed.genres);
  const scored = new Map<string, { m: TmdbMedia; score: number }>();
  const add = (list: TmdbMedia[], weight: number) =>
    list.forEach((m, i) => {
      const k = keyOf(m);
      const cur = scored.get(k);
      const s = weight * (1 - i / 40);
      if (cur) cur.score += s;
      else scored.set(k, { m, score: s });
    });
  add(recommendations, 1);
  add(similar, 0.6);
  const out: Array<{ m: TmdbMedia; score: number }> = [];
  for (const { m, score } of scored.values()) {
    const got = genreSet(m.genre_ids);
    const shared = [...got].filter((g) => want.has(g)).length;
    if (want.size && !shared) continue;
    if (want.has(ANIMATION) !== got.has(ANIMATION)) continue;
    if (got.has(FAMILY) && !want.has(FAMILY)) continue;
    if ((m.vote_count ?? 0) > 50 && (m.vote_average ?? 0) < 5.5) continue;
    const overlap = want.size ? shared / want.size : 0;
    const sameLang = seed.lang && m.original_language === seed.lang ? 0.3 : 0;
    out.push({ m, score: score + overlap + sameLang });
  }
  return out.sort((x, y) => y.score - x.score).map((x) => x.m);
}

export function noteDetails(media: TmdbMedia, type: MediaType, details: TmdbMediaDetails): void {
  // The offline fallback carries no recommendations: never teach from made-up data.
  if (!details.recommendations) return;
  const withType = (list: TmdbMedia[] | undefined) => (list ?? []).map((m) => ({ ...m, media_type: m.media_type ?? type }));
  const all = rankNeighbors(
    { genres: details.genres?.map((g) => g.id) ?? media.genre_ids ?? [], lang: media.original_language },
    withType(details.recommendations.results),
    withType(details.similar?.results),
  );
  const n = all.map((m) => keyOf(m));
  const key = keyOf(media, type);
  const kw = details.keywords?.keywords ?? details.keywords?.results;
  if (kw) noteKeywords(key, kw);
  keepLocalNeighbors(media, type, all);
  const genres = details.genres?.map((g) => g.id) ?? media.genre_ids;
  noteTitles([{ ...media, media_type: type, ...(genres ? { genre_ids: genres } : {}) }, ...all]);
  if (n.length && (noted[`n:${key}`] ?? 0) < Date.now() - 7 * DAY) {
    pendingNeighbors.push({ k: key, n: n.slice(0, 40) });
    noted[`n:${key}`] = Date.now();
  }
  scheduleNote();
}

/** Played straight from a rail (no details page seen): fetch its neighbours too. */
function rememberNeighbors(media: TmdbMedia, type: MediaType) {
  if ((noted[`n:${keyOf(media, type)}`] ?? 0) > Date.now() - 7 * DAY) return;
  void import('./api/tmdb.js').then(({ fetchDetails }) =>
    fetchDetails(type, media.id).then((d) => {
      if (d) noteDetails(media, type, d);
    }),
  );
}

function scheduleNote() {
  if (noteTimer !== undefined) return;
  noteTimer = window.setTimeout(() => {
    noteTimer = undefined;
    void sendNotes();
  }, 4000);
}

/** Send what is waiting now instead of in a few seconds. */
export const flushNotes = () => {
  window.clearTimeout(noteTimer);
  noteTimer = undefined;
  return sendNotes();
};

async function sendNotes() {
  if (!isSupabaseConfigured()) return;
  const titles = [...pendingTitles.values()].slice(0, 300);
  const neighbors = pendingNeighbors.slice(0, 20);
  if (!titles.length && !neighbors.length) return;
  try {
    const { error } = await getSupabaseClient().rpc('tv_note' as never, { p_titles: titles, p_neighbors: neighbors } as never);
    if (error) throw error;
    const now = Date.now();
    // Map keys: the title key, or kw:<key> for its keywords.
    for (const id of [...pendingTitles.keys()].slice(0, titles.length)) noted[id] = now;
    pendingTitles = new Map([...pendingTitles].slice(titles.length));
    pendingNeighbors = pendingNeighbors.slice(neighbors.length);
    // Forget week-old marks so the list never grows without end.
    for (const [k, at] of Object.entries(noted)) if (at < now - 8 * DAY) delete noted[k];
    localStorage.setItem(NOTED_KEY, JSON.stringify(noted));
  } catch {
    // Next time.
  }
  if (pendingTitles.size || pendingNeighbors.length) scheduleNote();
}

/* ---------- the taste profile's first fill ---------- */

/**
 * Once per phone: what was watched before the profile existed becomes its
 * starting point (newest counts most). Titles not seen in a rail yet are
 * looked up on TMDB (genres, language, keywords), at most 30.
 */
const SEEDED_KEY = 'pingo:tv-feed-seeded:v1';
export async function seedProfile(history: Array<{ id: number; type: MediaType; at: number; s?: number; e?: number }>) {
  adoptShared(SEEDED_KEY);
  if (!history.length || localStorage.getItem(scoped(SEEDED_KEY))) return;
  localStorage.setItem(scoped(SEEDED_KEY), String(Date.now()));
  const { tmdbGet } = await import('./api/tmdb.js');
  const recent = [...history].sort((a, b) => b.at - a.at).slice(0, 30);
  for (let i = 0; i < recent.length; i += 4) {
    await Promise.all(
      recent.slice(i, i + 4).map(async (h) => {
        const key = `${h.type === 'tv' ? 't' : 'm'}${h.id}`;
        if (!knownTitle(key) || !hasKeywords(key)) {
          const d = await tmdbGet<TmdbMediaDetails & { keywords?: { keywords?: Array<{ name: string }>; results?: Array<{ name: string }> } }>(
            `/${h.type}/${h.id}`,
            { append_to_response: 'keywords' },
          );
          if (!d) return;
          rememberTitles([{ ...d, media_type: h.type, genre_ids: d.genres?.map((g) => g.id) ?? [] }]);
          const kw = d.keywords?.keywords ?? d.keywords?.results;
          if (kw) noteKeywords(key, kw);
        }
        // In Continue Watching: started at least. A series past its first episode counts as watched.
        engage(key, (h.s ?? 1) > 1 || (h.e ?? 1) > 1 ? 1 : 0.7, h.at);
      }),
    );
  }
}

/* ---------- keywords for what is on the page ---------- */

/**
 * The micro-genres need keywords, and rails only carry genres. The titles on
 * the page that best match the viewer get theirs looked up (four at a time,
 * at most 80 a visit, each title once per phone); the page re-forms as they
 * arrive. They also go to the server, so other viewers' feeds know them too.
 */
let enriching = false;
export async function enrichPage(items: TmdbMedia[]) {
  if (enriching) return;
  enriching = true;
  try {
    const { tmdbGet } = await import('./api/tmdb.js');
    const todo = [...new Map(items.filter((m) => m?.id).map((m) => [keyOf(m), m])).values()]
      .filter((m) => !hasKeywords(keyOf(m)))
      .slice(0, 80);
    for (let i = 0; i < todo.length; i += 4) {
      await Promise.all(
        todo.slice(i, i + 4).map(async (m) => {
          const type = typeOf(m);
          const d = await tmdbGet<{ keywords?: { keywords?: Array<{ name: string }>; results?: Array<{ name: string }> } }>(`/${type}/${m.id}`, {
            append_to_response: 'keywords',
          });
          const kw = d?.keywords?.keywords ?? d?.keywords?.results;
          if (kw) noteKeywords(keyOf(m, type), kw);
        }),
      );
    }
  } finally {
    enriching = false;
  }
}

/* ---------- keywords: the micro-genre tags ---------- */

/** A title's TMDB keywords, sent with the next note. An empty list counts too: it is not asked again. */
export function noteKeywords(key: string, list: Array<{ id?: number; name: string }>) {
  if (!/^[mt]\d{1,9}$/.test(key)) return;
  const names = list.map((x) => x.name);
  rememberKeywords(key, list);
  const id = `kw:${key}`;
  if ((noted[id] ?? 0) > Date.now() - 30 * DAY) return;
  pendingTitles.set(id, { k: key, kw: names.map((n) => n.slice(0, 40)).slice(0, 30) });
  scheduleNote();
}

/**
 * The feed names titles it has no keywords for yet: fetch them from TMDB,
 * four at a time, and send them back. Each title is done once for everyone.
 */
let tagging = false;
export async function tagTitles(keys: string[]) {
  if (tagging || !keys.length) return;
  tagging = true;
  try {
    const { tmdbGet } = await import('./api/tmdb.js');
    const todo = keys.filter((k) => /^[mt]\d{1,9}$/.test(k) && (noted[`kw:${k}`] ?? 0) < Date.now() - 30 * DAY).slice(0, 40);
    for (let i = 0; i < todo.length; i += 4) {
      await Promise.all(
        todo.slice(i, i + 4).map(async (k) => {
          // The TMDB proxy allows details, not /keywords: ask for them appended.
          const res = await tmdbGet<{ keywords?: { keywords?: Array<{ name: string }>; results?: Array<{ name: string }> } }>(
            `/${k[0] === 't' ? 'tv' : 'movie'}/${k.slice(1)}`,
            { append_to_response: 'keywords' },
          );
          const kw = res?.keywords?.keywords ?? res?.keywords?.results;
          if (kw) noteKeywords(k, kw);
        }),
      );
    }
  } finally {
    tagging = false;
  }
}

/* ---------- the first time ---------- */

const BACKFILL_KEY = 'pingo:tv-taste-backfill:v1';

/** Once per phone: what the old on-phone history knew becomes the first taste. */
export function backfillHistory(history: Array<{ id: number; type: MediaType }>): void {
  try {
    adoptShared(BACKFILL_KEY);
    if (localStorage.getItem(scoped(BACKFILL_KEY))) return;
    localStorage.setItem(scoped(BACKFILL_KEY), '1');
  } catch {
    return;
  }
  for (const h of history.slice(0, 40)) logTaste(`${h.type === 'tv' ? 't' : 'm'}${h.id}`, 'history');
}

/* ---------- on this phone, at once ---------- */

/*
 * The server page is a few hours old at best. These keep it honest the moment
 * something happens: a title finished or hidden leaves every row at once, a
 * finished film gets its "Because you watched" row straight away (from the
 * neighbours this phone already fetched), titles shown again and again but
 * never opened sink, and live sightings of friends watching are kept for the
 * friends row. All small, all in localStorage.
 */

const GONE_KEY = 'pingo:tv-gone:v1';
const LOCAL_NBRS_KEY = 'pingo:tv-local-nbrs:v1';
const SEEN_KEY = 'pingo:tv-impressions:v1';
const FRIEND_SEEN_KEY = 'pingo:tv-friend-seen:v1';
const LAST_FINISHED_KEY = 'pingo:tv-last-finished:v1';
/** The title finished most recently on this phone. */
export const lastFinished = () => readJson<{ k: string; at: number } | null>(LAST_FINISHED_KEY, null);

function readJson<T>(key: string, fallback: T): T {
  try {
    // Every key read here is a viewer's own: kept per account (see account.ts).
    adoptShared(key);
    const raw = localStorage.getItem(scoped(key));
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}
function writeJson(key: string, value: unknown) {
  try {
    localStorage.setItem(scoped(key), JSON.stringify(value));
  } catch {
    /* storage full: it is a nicety */
  }
}

/** Finished or hidden here, and when. Kept 30 days, which is longer than any server lag. */
let gone = readJson<Record<string, number>>(GONE_KEY, {});
export function markGone(key: string, on: boolean) {
  if (on) gone[key] = Date.now();
  else delete gone[key];
  const cut = Date.now() - 30 * DAY;
  for (const [k, at] of Object.entries(gone)) if (at < cut) delete gone[k];
  writeJson(GONE_KEY, gone);
}
export const isGone = (key: string) => key in gone;

/** Compact titles, enough to draw a card. */
export interface CardTitle {
  k: string;
  t: string;
  p: string | null;
  b: string | null;
  r: number;
  d?: string;
}
export const toCard = (m: TmdbMedia, type: MediaType = typeOf(m)): CardTitle => ({
  k: keyOf(m, type),
  t: (m.title || m.name || '').slice(0, 200),
  p: m.poster_path,
  b: m.backdrop_path,
  r: m.vote_average ?? 0,
  ...((m.release_date || m.first_air_date) ? { d: m.release_date || m.first_air_date } : {}),
});
export const fromCard = (c: CardTitle): TmdbMedia => {
  const isTv = c.k[0] === 't';
  return {
    id: Number(c.k.slice(1)),
    media_type: isTv ? 'tv' : 'movie',
    ...(isTv ? { name: c.t, first_air_date: c.d ?? '' } : { title: c.t, release_date: c.d ?? '' }),
    overview: '',
    poster_path: c.p,
    backdrop_path: c.b,
    vote_average: c.r,
  };
};

/** The last few titles' neighbours, as cards: a "Because you watched" row without asking anyone. */
let localNbrs = readJson<Record<string, { t: string; at: number; items: CardTitle[] }>>(LOCAL_NBRS_KEY, {});
export function keepLocalNeighbors(media: TmdbMedia, type: MediaType, items: TmdbMedia[]) {
  if (items.length < 4) return;
  localNbrs[keyOf(media, type)] = { t: (media.title || media.name || '').slice(0, 200), at: Date.now(), items: items.slice(0, 15).map((m) => toCard(m)) };
  const keep = Object.entries(localNbrs).sort((a, b) => b[1].at - a[1].at).slice(0, 15);
  localNbrs = Object.fromEntries(keep);
  writeJson(LOCAL_NBRS_KEY, localNbrs);
}
export const localNeighbors = (key: string) => localNbrs[key];

/** Times a title was on screen in a row, at most once a day each. Opening it starts over. */
let seen = readJson<Record<string, [number, number]>>(SEEN_KEY, {});
export function noteShown(keys: string[]) {
  const today = Math.floor(Date.now() / DAY);
  let changed = false;
  for (const k of keys) {
    const [count, day] = seen[k] ?? [0, 0];
    if (day === today) continue;
    seen[k] = [count + 1, today];
    changed = true;
  }
  if (!changed) return;
  for (const [k, [, day]] of Object.entries(seen)) if (day < today - 30) delete seen[k];
  writeJson(SEEN_KEY, seen);
}
export const timesShown = (key: string) => seen[key]?.[0] ?? 0;
/** Impressions without a play (days it was on screen) and when last shown: for the feed's fatigue. */
export const shownInfo = (key: string) => (seen[key] ? { n: seen[key]![0], at: seen[key]![1] * DAY } : undefined);
function opened(key: string) {
  if (!seen[key]) return;
  delete seen[key];
  writeJson(SEEN_KEY, seen);
}

/** Live sightings of friends watching (from watch along's presence), kept 30 days. */
let friendSeen = readJson<Record<string, { u: string[]; at: number; c: CardTitle }>>(FRIEND_SEEN_KEY, {});
// Another account signed in on this phone: its own hidden titles, impressions and sightings.
onAccountChange(() => {
  gone = readJson(GONE_KEY, {});
  localNbrs = readJson(LOCAL_NBRS_KEY, {});
  seen = readJson(SEEN_KEY, {});
  friendSeen = readJson(FRIEND_SEEN_KEY, {});
});
export function noteFriendWatching(userId: string, card: CardTitle) {
  const cur = friendSeen[card.k];
  const u = cur ? (cur.u.includes(userId) ? cur.u : [...cur.u, userId].slice(-20)) : [userId];
  friendSeen[card.k] = { u, at: Date.now(), c: cur?.c.p ? cur.c : card };
  const cut = Date.now() - 30 * DAY;
  for (const [k, v] of Object.entries(friendSeen)) if (v.at < cut) delete friendSeen[k];
  writeJson(FRIEND_SEEN_KEY, friendSeen);
}
export const friendSightings = () => friendSeen;
