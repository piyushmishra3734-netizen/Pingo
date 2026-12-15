import { useSyncExternalStore } from 'react';
import type { MediaType, TmdbMedia } from '../types.js';
import { adoptShared, onAccountChange, scoped } from '../account.js';
import { KEYWORD_LABEL, type Engaged, type PrevShare, type Title } from './engine.js';

/*
 * What the home feed engine reads, kept on this phone:
 *   - the catalogue: every title the app has seen, with genres, language,
 *     keywords (when looked up), year, rating, votes, popularity and art;
 *   - engagement: one value per title (report step 2), with when;
 *   - the interest shares last time (report step 5's smoothing);
 *   - TMDB keyword ids, so a micro-genre row can ask TMDB for its titles.
 */

const CATALOG_KEY = 'pingo:tv-catalog:v1';
const ENGAGED_KEY = 'pingo:tv-engaged:v1';
const SHARES_KEY = 'pingo:tv-shares:v1';
const KWIDS_KEY = 'pingo:tv-kwids:v2';
const MAX_TITLES = 3000;

interface Stored {
  n: string; // name
  y: MediaType;
  g: number[];
  l?: string;
  k?: string[]; // keywords, once looked up
  yr?: number;
  r?: number;
  v?: number;
  p?: number;
  po?: string | null;
  bd?: string | null;
}

function read<T>(key: string, fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw ? (JSON.parse(raw) as T) : fallback;
  } catch {
    return fallback;
  }
}

let catalog = read<Record<string, Stored>>(CATALOG_KEY, {});
// The catalogue and keyword ids are about titles and shared by every account on the phone;
// engagement and interest shares are a viewer's own (account.ts).
adoptShared(ENGAGED_KEY);
adoptShared(SHARES_KEY);
let engaged = read<Record<string, { e: number; at: number }>>(scoped(ENGAGED_KEY), {});
let shares = read<PrevShare[]>(scoped(SHARES_KEY), []);
const kwIds = read<Record<string, number>>(KWIDS_KEY, {});

let version = 0;
const listeners = new Set<() => void>();
const bump = () => {
  version++;
  listeners.forEach((fn) => fn());
};
export const useFeedVersion = () =>
  useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => version,
    () => version,
  );

const typeOf = (m: TmdbMedia): MediaType => m.media_type ?? (m.title ? 'movie' : 'tv');
export const keyOf = (m: TmdbMedia, type: MediaType = typeOf(m)) => `${type === 'tv' ? 't' : 'm'}${m.id}`;

/* ---------- catalogue ---------- */

let saveTimer: number | undefined;
function saveSoon(changed: boolean) {
  if (changed) bump();
  if (saveTimer !== undefined) return;
  saveTimer = window.setTimeout(() => {
    saveTimer = undefined;
    try {
      const keys = Object.keys(catalog);
      if (keys.length > MAX_TITLES) {
        // Keep everything engaged with, and the newest of the rest.
        const keep = new Set([...keys.filter((k) => engaged[k]), ...keys.slice(-MAX_TITLES)]);
        catalog = Object.fromEntries(Object.entries(catalog).filter(([k]) => keep.has(k)));
      }
      localStorage.setItem(CATALOG_KEY, JSON.stringify(catalog));
      localStorage.setItem(scoped(ENGAGED_KEY), JSON.stringify(engaged));
      localStorage.setItem(KWIDS_KEY, JSON.stringify(kwIds));
    } catch {
      /* storage full: memory still has it */
    }
  }, 1500);
}

/** Every list of titles the app shows passes through here. Keywords known for a title are kept. */
export function rememberTitles(items: TmdbMedia[], withKeyword?: string) {
  let changed = false;
  for (const m of items) {
    if (!m?.id || !(m.title || m.name)) continue;
    const type = typeOf(m);
    const key = keyOf(m, type);
    const had = catalog[key];
    const date = m.release_date || m.first_air_date || '';
    const g = m.genre_ids ?? (m as { genres?: Array<{ id: number }> }).genres?.map((x) => x.id) ?? had?.g ?? [];
    const next: Stored = {
      n: (m.title || m.name || '').slice(0, 120),
      y: type,
      g: g.slice(0, 8),
      ...(m.original_language ? { l: m.original_language } : had?.l ? { l: had.l } : {}),
      ...(had?.k || withKeyword ? { k: [...new Set([...(had?.k ?? []), ...(withKeyword ? [withKeyword] : [])])] } : {}),
      ...(/^\d{4}/.test(date) ? { yr: Number(date.slice(0, 4)) } : had?.yr ? { yr: had.yr } : {}),
      r: m.vote_average ?? had?.r ?? 0,
      v: m.vote_count ?? had?.v ?? 0,
      p: m.popularity ?? had?.p ?? 0,
      po: m.poster_path ?? had?.po ?? null,
      bd: m.backdrop_path ?? had?.bd ?? null,
    };
    if (!had || had.g.length !== next.g.length || (withKeyword && !had.k?.includes(withKeyword)) || had.po !== next.po) changed = true;
    catalog[key] = next;
  }
  saveSoon(changed);
}

/** TMDB keywords for a title (ids kept for the ones worth a row). */
export function rememberKeywords(key: string, list: Array<{ id?: number; name: string }>) {
  const names = list.map((x) => x.name.toLowerCase().trim()).filter((n) => n.length >= 2 && n.length <= 40).slice(0, 30);
  for (const x of list) {
    const n = x.name.toLowerCase().trim();
    if (x.id && KEYWORD_LABEL[n]) kwIds[n] = x.id;
  }
  // Keywords may arrive before the title itself: keep them on a stub the title fills in later.
  const had = catalog[key] ?? (/^[mt]\d+$/.test(key) ? { n: '', y: key[0] === 't' ? 'tv' : 'movie', g: [] } : undefined);
  if (had) {
    catalog[key] = { ...had, k: [...new Set([...(had.k ?? []), ...names])] };
    // An empty list is still an answer: mark it so the title is not asked again.
    if (!names.length) catalog[key]!.k = had.k ?? [];
  }
  saveSoon(true);
}
export const hasKeywords = (key: string) => Array.isArray(catalog[key]?.k);
export const keywordId = (name: string) => kwIds[name];
export const knownTitle = (key: string) => !!catalog[key];

export function titleOf(key: string): Title | undefined {
  const s = catalog[key];
  if (!s) return undefined;
  return { key, name: s.n, genres: s.g, lang: s.l, keywords: s.k ?? [], year: s.yr, rating: s.r, votes: s.v, popularity: s.p };
}
export function mediaOf(key: string): TmdbMedia | undefined {
  const s = catalog[key];
  if (!s) return undefined;
  const isTv = s.y === 'tv';
  return {
    id: Number(key.slice(1)),
    media_type: s.y,
    ...(isTv ? { name: s.n, first_air_date: s.yr ? `${s.yr}-01-01` : '' } : { title: s.n, release_date: s.yr ? `${s.yr}-01-01` : '' }),
    overview: '',
    poster_path: s.po ?? null,
    backdrop_path: s.bd ?? null,
    vote_average: s.r ?? 0,
    genre_ids: s.g,
    ...(s.l ? { original_language: s.l } : {}),
  };
}
export const allTitles = (): Title[] => Object.keys(catalog).map((k) => titleOf(k)!);

/* ---------- engagement (report step 2) ---------- */

/**
 * One value per title, the strongest signal wins; a negative replaces a
 * positive only when it is a firm "no".
 *   watched ≥ 70% (or a series 40+ minutes) 1.0 · 20-70% 0.5 · My List 0.4 ·
 *   left under 10% -0.3 · Not for me -1 (and never shown again)
 */
export function engage(key: string, e: number, at = Date.now()) {
  const had = engaged[key];
  let next: number;
  if (e <= -1) next = -1;
  else if (e < 0) next = had && had.e > 0 ? had.e : Math.min(had?.e ?? 0, e);
  else next = Math.max(had?.e && had.e > 0 ? had.e : 0, e);
  if (had && had.e === next) {
    if (e > 0 && at > had.at) engaged[key] = { e: next, at };
    saveSoon(false);
    return;
  }
  engaged[key] = { e: next, at: e > 0 || !had ? at : had.at };
  saveSoon(true);
}
export function unengage(key: string) {
  if (!engaged[key]) return;
  delete engaged[key];
  saveSoon(true);
}
export const engagedList = (): Engaged[] => Object.entries(engaged).map(([key, v]) => ({ key, e: v.e, at: v.at }));
export const isRejected = (key: string) => (engaged[key]?.e ?? 0) <= -1;

/* ---------- interest shares (report step 5) ---------- */

export const previousShares = () => shares;
export function keepShares(next: PrevShare[]) {
  shares = next;
  try {
    localStorage.setItem(scoped(SHARES_KEY), JSON.stringify(next));
  } catch {
    /* fine */
  }
}

// Another account signed in: drop a save still waiting (it would land under the new account) and load its own.
onAccountChange(() => {
  if (saveTimer !== undefined) {
    window.clearTimeout(saveTimer);
    saveTimer = undefined;
    try {
      localStorage.setItem(CATALOG_KEY, JSON.stringify(catalog));
    } catch {
      /* fine */
    }
  }
  adoptShared(ENGAGED_KEY);
  adoptShared(SHARES_KEY);
  engaged = read(scoped(ENGAGED_KEY), {});
  shares = read(scoped(SHARES_KEY), []);
  bump();
});
