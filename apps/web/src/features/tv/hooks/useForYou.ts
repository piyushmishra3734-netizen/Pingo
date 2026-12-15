import { useEffect, useMemo, useState } from 'react';
import { getSupabaseClient, isSupabaseConfigured } from '../../../lib/supabase/client.js';
import { flush, flushNotes, friendSightings, fromCard, isGone, keyOf, lastFinished, localNeighbors, noteShown, onTasteChanged, tagTitles, timesShown } from '../taste.js';
import type { TmdbMedia } from '../types.js';

/**
 * The viewer's own rows, from `tv_feed`.
 *
 * Kept on the phone for six hours and drawn from there at once; asked again
 * after that, or sooner when something that should change the page happened
 * (a film finished, a title hidden, one added to My List). One call is a few
 * KB, so even a busy day is well under a megabyte.
 */

export interface ForYouRow {
  id: string;
  label: string;
  why?: string;
  items: TmdbMedia[];
  /** Friends row: how many friends liked each title. */
  counts?: Record<number, number>;
  top10?: boolean;
}
export interface ForYou {
  /** Titles this viewer clearly liked: 0 means the rows are still the crowd's. */
  liked: number;
  /** When the server made it. */
  at?: number;
  /** The server's taste profile (feature -> weight). */
  profile?: Record<string, number>;
  /** Titles the server has no keywords for yet: the phone fetches them. */
  untagged?: string[];
  rows: ForYouRow[];
}

interface Raw {
  v: number;
  n: number;
  rows: Array<{ id: string; label: string; why?: string; keys: string[]; counts?: Record<string, number>; top10?: boolean; lang?: string; tag?: string; kind?: string }>;
  untagged?: string[];
  profile?: Record<string, number>;
  titles: Record<string, { t: string; p: string | null; b: string | null; r: number; l: string | null; g: number[]; d: string | null }>;
}

const TTL = 6 * 60 * 60 * 1000;
const LANGUAGES: Record<string, string> = {
  hi: 'Hindi', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', kn: 'Kannada', bn: 'Bengali', mr: 'Marathi', pa: 'Punjabi',
  ja: 'Japanese', ko: 'Korean', es: 'Spanish', fr: 'French', zh: 'Chinese', ur: 'Urdu', gu: 'Gujarati',
};

/*
 * Micro-genre rows are named from a TMDB keyword and what the row mostly holds
 * (anime, Hindi, series, films), the way Netflix names "Supernatural Anime".
 */
const TAG_LABELS: Record<string, string> = {
  'based on manga': 'Manga Adaptations', 'based on comic': 'Comic Book Stories', 'based on true story': 'True Stories',
  biography: 'True Stories', superhero: 'Superheroes', supernatural: 'Supernatural', curse: 'Curses', demon: 'Demons',
  'serial killer': 'Serial Killers', revenge: 'Revenge Stories', 'time travel': 'Time Travel', dystopia: 'Dystopian Worlds',
  zombie: 'Zombies', vampire: 'Vampires', 'martial arts': 'Martial Arts', heist: 'Heists', gangster: 'Gangsters',
  'high school': 'High School', 'coming of age': 'Coming of Age', 'psychological thriller': 'Psychological Thrillers',
  murder: 'Murder Mysteries', investigation: 'Investigations', police: 'Cop Stories', magic: 'Magic', isekai: 'Isekai',
  shounen: 'Shounen', seinen: 'Seinen', 'post-apocalyptic future': 'Post-Apocalyptic', 'artificial intelligence (a.i.)': 'AI Stories',
  alien: 'Aliens', monster: 'Monsters', ghost: 'Ghost Stories', 'haunted house': 'Haunted Houses', 'dark fantasy': 'Dark Fantasy',
  survival: 'Survival', sports: 'Sports', friendship: 'Friendship', politics: 'Political', corruption: 'Corruption',
  'small town': 'Small Towns', village: 'Village Life', 'sword and sorcery': 'Sword & Sorcery', sorcerer: 'Sorcerers',
  'love triangle': 'Love Triangles', 'romantic comedy': 'Romantic Comedies', mafia: 'Mafia', 'drug cartel': 'Cartels',
  'spy': 'Spies', 'space': 'Space', 'mecha': 'Mecha', 'samurai': 'Samurai', 'ninja': 'Ninjas',
};
/** Labels that read as a kind of anime or series: "Supernatural Anime", "Dark Fantasy Series". */
const ADJECTIVE = new Set(['Supernatural', 'Dark Fantasy', 'Psychological Thrillers', 'Sports', 'Martial Arts', 'Post-Apocalyptic', 'Survival', 'Political', 'Mecha', 'Samurai', 'Space', 'Magic', 'Time Travel']);
const titleCase = (t: string) => t.replace(/\b[a-z]/g, (c) => c.toUpperCase());
export function tagLabel(tag: string, kind?: string): string {
  const base = TAG_LABELS[tag] ?? titleCase(tag);
  if (kind === 'anime') return /Anime|Manga|Shounen|Seinen|Isekai/.test(base) ? base : ADJECTIVE.has(base) ? `${base.replace(/ Thrillers$/, '')} Anime` : `${base} · Anime`;
  if (kind === 'hindi') return `${base} in Hindi`;
  if (kind === 'series') return ADJECTIVE.has(base) ? `${base.replace(/ Thrillers$/, ' Thriller')} Series` : `${base} · Series`;
  return base;
}

function toMedia(key: string, t: Raw['titles'][string]): TmdbMedia {
  const id = Number(key.slice(1));
  const isTv = key[0] === 't';
  return {
    id,
    media_type: isTv ? 'tv' : 'movie',
    ...(isTv ? { name: t.t, first_air_date: t.d ?? '' } : { title: t.t, release_date: t.d ?? '' }),
    overview: '',
    poster_path: t.p,
    backdrop_path: t.b,
    vote_average: t.r,
    genre_ids: t.g,
    ...(t.l ? { original_language: t.l } : {}),
  };
}

function shape(raw: Raw): ForYou {
  const rows = raw.rows
    .map((r) => ({
      id: r.id,
      label: r.tag ? tagLabel(r.tag, r.kind) : r.lang ? `More in ${LANGUAGES[r.lang] ?? r.lang.toUpperCase()}` : r.label,
      ...(r.tag ? { why: `Because you like ${(TAG_LABELS[r.tag] ?? titleCase(r.tag)).toLowerCase()}` } : r.why ? { why: r.why } : {}),
      items: r.keys.filter((k) => raw.titles[k]).map((k) => toMedia(k, raw.titles[k]!)),
      ...(r.counts ? { counts: Object.fromEntries(Object.entries(r.counts).map(([k, c]) => [Number(k.slice(1)), c])) } : {}),
      ...(r.top10 ? { top10: true } : {}),
    }))
    .filter((r) => r.items.length >= 3);
  return { liked: raw.n, at: Date.now(), rows, ...(raw.untagged?.length ? { untagged: raw.untagged } : {}), ...(raw.profile ? { profile: raw.profile } : {}) };
}

/*
 * What this phone knows that the server page does not yet: finished and
 * hidden titles leave at once, a film finished since the page was made gets
 * its "Because you watched" row now, friends seen watching live join the
 * friends row, and titles shown four days or more without being opened move
 * to the back so the first cards keep changing.
 */
function onThisPhone(feed: ForYou): ForYou {
  const fresh = (items: TmdbMedia[]) => {
    const left = items.filter((m) => !isGone(keyOf(m)));
    return [...left.filter((m) => timesShown(keyOf(m)) < 4), ...left.filter((m) => timesShown(keyOf(m)) >= 4)];
  };
  let rows = feed.rows.map((r) => ({ ...r, items: fresh(r.items) }));

  const done = lastFinished();
  const nb = done && done.at > (feed.at ?? 0) ? localNeighbors(done.k) : undefined;
  if (done && nb && !rows.some((r) => r.id === `because:${done.k}`)) {
    rows = [{ id: `because:${done.k}`, label: `Because you watched ${nb.t}`, why: `Similar to ${nb.t}`, items: fresh(nb.items.map(fromCard)) }, ...rows];
  }

  const sightings = Object.entries(friendSightings()).filter(([k]) => !isGone(k));
  if (sightings.length) {
    const at = rows.findIndex((r) => r.id === 'friends');
    const row: ForYouRow = at >= 0 ? { ...rows[at]!, counts: { ...rows[at]!.counts } } : { id: 'friends', label: 'Your friends are watching', why: 'Watched by friends', items: [], counts: {} };
    for (const [, v] of sightings.sort((a, b) => b[1].at - a[1].at)) {
      const m = fromCard(v.c);
      row.counts![m.id] = Math.max(row.counts![m.id] ?? 0, v.u.length);
      if (!row.items.some((x) => x.id === m.id && keyOf(x) === v.c.k)) row.items.push(m);
    }
    row.items = row.items.slice(0, 20);
    if (at >= 0) rows[at] = row;
    else if (row.items.length >= 2) rows.push(row);
  }
  return { ...feed, rows: rows.filter((r) => r.items.length >= 3 || (r.id === 'friends' && r.items.length >= 2)) };
}

const memory = new Map<string, { at: number; data: ForYou }>();
let stale = false;
onTasteChanged(() => {
  stale = true;
});

async function load(force: boolean): Promise<ForYou | null> {
  if (!isSupabaseConfigured()) return null;
  const client = getSupabaseClient();
  const user = (await client.auth.getSession()).data.session?.user.id;
  if (!user) return null;
  const cacheKey = `pingo:tv-foryou:v1:${user}`;
  if (!force && !stale) {
    const hit = memory.get(cacheKey) ?? readStored(cacheKey);
    if (hit && Date.now() - hit.at < TTL) return hit.data;
  }
  await flush(); // the page should already know what just happened
  // New viewers start from where they are: their languages and country.
  let { data, error } = await client.rpc('tv_feed' as never, whereAmI() as never);
  // The database may still have the older tv_feed() without them.
  if (error && /tv_feed|function/i.test(error.message)) ({ data, error } = await client.rpc('tv_feed' as never));
  if (error || !data) return memory.get(cacheKey)?.data ?? readStored(cacheKey)?.data ?? null;
  const shaped = shape(data as unknown as Raw);
  // Nothing yet (the catalogue fills as rails are shown): ask again next time, never keep an empty page.
  if (!shaped.rows.length) return shaped;
  const entry = { at: Date.now(), data: shaped };
  memory.set(cacheKey, entry);
  stale = false;
  try {
    localStorage.setItem(cacheKey, JSON.stringify(entry));
  } catch {
    /* storage full: memory still holds it */
  }
  return shaped;
}

function readStored(key: string): { at: number; data: ForYou } | null {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as { at: number; data: ForYou }) : null;
  } catch {
    return null;
  }
}

/** For you, drawn from the cache first, then refreshed when it is old or something changed. */
/** The phone's languages (device settings) and country (time zone first, then locale). Nothing leaves but codes. */
function whereAmI(): { p_langs: string[]; p_country: string | null } {
  const tags = [...(navigator.languages ?? []), navigator.language].filter(Boolean);
  const langs = [...new Set(tags.map((t) => t.split('-')[0]!.toLowerCase()).filter((l) => /^[a-z]{2,3}$/.test(l)))].slice(0, 4);
  let country: string | null = null;
  try {
    const zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (/^Asia\/(Kolkata|Calcutta)$/.test(zone)) country = 'IN';
  } catch {
    /* no time zone: fall back to the locale */
  }
  country ??= tags.map((t) => t.split('-')[1]).find((r) => r && /^[A-Za-z]{2}$/.test(r))?.toUpperCase() ?? null;
  return { p_langs: langs, p_country: country };
}

let taggingRounds = 0;

export function useForYou(active: boolean): ForYou | null {
  const [feed, setFeed] = useState<ForYou | null>(null);
  const [tick, setTick] = useState(0);
  useEffect(() => onTasteChanged(() => setTick((n) => n + 1)), []);
  useEffect(() => {
    if (!active) return;
    let live = true;
    void load(false).then((f) => {
      if (!live || !f) return;
      setFeed(f);
      // Titles without keywords: fetch them, send them, and look again (a few rounds a session at most).
      if (f.untagged?.length && taggingRounds < 4) {
        taggingRounds++;
        void tagTitles(f.untagged)
          .then(() => flushNotes())
          .then(() => load(true))
          .then((g) => live && g && setFeed(g));
      }
      // A first visit: the rails just told the server what exists. One more look in a few seconds.
      if (!f.rows.length) retry = window.setTimeout(() => void load(true).then((g) => live && g && setFeed(g)), 7000);
    });
    let retry: number | undefined;
    return () => {
      live = false;
      window.clearTimeout(retry);
    };
  }, [active]);
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const shown = useMemo(() => (feed ? onThisPhone(feed) : null), [feed, tick, active]);
  // What was on screen today: the first cards of each row.
  useEffect(() => {
    if (shown && active) noteShown(shown.rows.flatMap((r) => r.items.slice(0, 6).map((m) => keyOf(m))));
  }, [shown, active]);
  return shown;
}
