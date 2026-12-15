import { useEffect, useRef, useState } from 'react';
import { fetchDetails, tmdbGet } from '../api/tmdb.js';
import { checkAccount, scoped } from '../account.js';
import { isGone, noteKeywords, shownInfo } from '../taste.js';
import type { TmdbMedia, TmdbResponse } from '../types.js';
import { buildPage, buildSpace, buildTaste, microSpecs, type MicroSpec, type Page, type Taste, type Title, type Vec } from './engine.js';
import { allTitles, engagedList, keepShares, keyOf, keywordId, mediaOf, previousShares, rememberTitles, titleOf, useFeedVersion } from './store.js';

/*
 * The home page, built by the feed engine (feed/engine.ts) from everything
 * this phone knows, plus what TMDB answers for the viewer's interests:
 * each interest's micro-genres (discover) and its anchor title's "more like
 * this". Rebuilt at most every couple of seconds while titles stream in,
 * and the interest shares are only moved on when the history changes.
 */

export interface FeedRow {
  id: string;
  label: string;
  kind: Page['rows'][number]['kind'];
  items: TmdbMedia[];
  ranked?: boolean;
}
export interface HomeFeed {
  rows: FeedRow[];
  hero: TmdbMedia[];
  /** For a glance at what the engine thinks: "anime 42% · south 31% …". */
  interests: Array<{ anchor: string; share: number; size: number }>;
  /** Keys on the personal page: the editorial rows below leave them out. */
  shown: Set<string>;
}
export interface ExtraRow {
  id: string;
  kind: 'top10' | 'trending' | 'friends' | 'lang';
  label: string;
  items: TmdbMedia[];
  relevance: number;
  keepOrder?: boolean;
}

/** Industries as TMDB discover questions. */
const INDUSTRY_LANGS: Record<string, string> = { anime: 'ja', bollywood: 'hi', south: 'ta|te|ml|kn', kdrama: 'ko', hollywood: 'en' };
const MOVIE_TO_TV: Record<number, number> = { 28: 10759, 12: 10759, 878: 10765, 14: 10765, 10752: 10768 };

/** How to sort a discover ask: the usual popular page, page 2, the best rated, or the newest. */
type Cut = 'pop' | 'pop2' | 'top' | 'new';
const discoverCache = new Map<string, Promise<string[]>>();
function discover(spec: MicroSpec, cut: Cut = 'pop'): Promise<string[]> {
  const kwId = spec.keyword ? keywordId(spec.keyword) : undefined;
  const id = `${spec.keyword ?? ''}|${spec.genre ?? ''}|${spec.genre2 ?? ''}|${spec.industry ?? spec.lang ?? ''}|${cut}`;
  const hit = discoverCache.get(id);
  if (hit) return hit;
  const run = (async () => {
    if (spec.keyword && !kwId) return [];
    const lang = spec.industry ? INDUSTRY_LANGS[spec.industry] : spec.lang;
    const ask = async (type: 'movie' | 'tv') => {
      const g = (x?: number) => (x === undefined ? undefined : type === 'tv' ? MOVIE_TO_TV[x] ?? x : x);
      const genres = [...new Set([g(spec.genre), g(spec.genre2), spec.industry === 'anime' ? 16 : undefined].filter((x) => x !== undefined))];
      const res = await tmdbGet<TmdbResponse>(`/discover/${type}`, {
        sort_by: cut === 'top' ? 'vote_average.desc' : cut === 'new' ? (type === 'tv' ? 'first_air_date.desc' : 'primary_release_date.desc') : 'popularity.desc',
        'vote_count.gte': cut === 'top' ? (lang && lang !== 'en' ? 80 : 400) : cut === 'new' ? 5 : lang && lang !== 'en' ? 15 : 80,
        ...(cut === 'pop2' ? { page: 2 } : {}),
        ...(cut === 'new'
          ? type === 'tv'
            ? { 'first_air_date.gte': `${new Date().getFullYear() - 1}-01-01`, 'first_air_date.lte': new Date().toISOString().slice(0, 10) }
            : { 'primary_release_date.gte': `${new Date().getFullYear() - 1}-01-01`, 'primary_release_date.lte': new Date().toISOString().slice(0, 10) }
          : {}),
        include_adult: 'false',
        ...(genres.length ? { with_genres: genres.join(',') } : {}),
        ...(kwId ? { with_keywords: kwId } : {}),
        ...(lang ? { with_original_language: lang } : {}),
      });
      return (res?.results ?? []).map((m) => ({ ...m, media_type: type }) as TmdbMedia);
    };
    const [a, b] = await Promise.all([ask('movie'), ask('tv')]);
    const all = [...a, ...b];
    // Discover answered "has this keyword": the catalogue learns it.
    rememberTitles(all, spec.keyword);
    return all.map((m) => keyOf(m));
  })();
  discoverCache.set(id, run);
  return run;
}

const neighborCache = new Map<string, Promise<string[]>>();
function neighbors(key: string): Promise<string[]> {
  const hit = neighborCache.get(key);
  if (hit) return hit;
  const run = (async () => {
    const type = key[0] === 't' ? 'tv' : 'movie';
    const d = await fetchDetails(type, key.slice(1));
    if (!d) return [];
    const kw = d.keywords?.keywords ?? d.keywords?.results;
    if (kw) noteKeywords(key, kw);
    const list = [...(d.recommendations?.results ?? []), ...(d.similar?.results ?? [])].map((m) => ({ ...m, media_type: m.media_type ?? type }) as TmdbMedia);
    rememberTitles(list);
    return list.map((m) => keyOf(m));
  })();
  neighborCache.set(key, run);
  return run;
}

/** New viewers: their languages first (report step 10). Hindi and English for an Indian phone. */
function prior(): Vec {
  const langs = [...new Set([...(navigator.languages ?? []), navigator.language].filter(Boolean).map((t) => t.split('-')[0]!.toLowerCase()))];
  const v: Vec = new Map();
  let india = false;
  try {
    india = /^Asia\/(Kolkata|Calcutta)$/.test(Intl.DateTimeFormat().resolvedOptions().timeZone);
  } catch {
    /* no zone */
  }
  if (india) {
    v.set('lang:hi', 0.4);
    v.set('ind:bollywood', 0.3);
  }
  for (const l of langs.slice(0, 3)) v.set(`lang:${l}`, (v.get(`lang:${l}`) ?? 0) + 0.3);
  return v;
}

function engagedSig() {
  return engagedList()
    .map((x) => `${x.key}:${x.e}`)
    .sort()
    .join(',');
}
const SIG_KEY = 'pingo:tv-shares-sig:v1';

export function useHomeFeed(active: boolean, rails: TmdbMedia[][], extras: ExtraRow[], exclude: Set<string>): HomeFeed | null {
  const version = useFeedVersion();
  const [feed, setFeed] = useState<HomeFeed | null>(null);
  const [fetched, setFetched] = useState<{ micro: Map<string, string[]>; nb: Map<string, string[]> }>({ micro: new Map(), nb: new Map() });
  const latest = useRef({ rails, extras, exclude });
  latest.current = { rails, extras, exclude };
  const tasteRef = useRef<Taste | null>(null);

  // Rails' titles join the catalogue.
  useEffect(() => {
    if (active) rememberTitles(rails.flat());
  }, [rails, active]);

  // Build (throttled: titles arrive in bursts while the page loads).
  useEffect(() => {
    if (!active) return;
    const t = window.setTimeout(() => {
      checkAccount();
      const { rails, extras, exclude } = latest.current;
      const titles = new Map<string, Title>(allTitles().filter((x) => x.name).map((x) => [x.key, x]));
      if (titles.size < 30) return;
      const space = buildSpace([...titles.values()]);
      const now = Date.now();
      const engaged = engagedList();
      const taste = buildTaste(engaged, titles, space, previousShares(), prior(), now);
      tasteRef.current = taste;
      // Shares move on only when the history does (a title finished, added, hidden), or once a day.
      const sig = engagedSig();
      const last = Number(localStorage.getItem(scoped(`${SIG_KEY}:at`)) ?? 0);
      if (localStorage.getItem(scoped(SIG_KEY)) !== sig || now - last > 86_400_000) {
        keepShares(taste.interests.map((i) => ({ members: i.members, share: i.share })));
        localStorage.setItem(scoped(SIG_KEY), sig);
        localStorage.setItem(scoped(`${SIG_KEY}:at`), String(now));
      }
      const skip = new Set([...exclude, ...engaged.map((x) => x.key)].filter((k) => k));
      for (const k of titles.keys()) if (isGone(k)) skip.add(k);
      const pool = [
        ...rails.flat().map((m) => keyOf(m)),
        ...[...fetched.micro.values()].flat(),
        ...[...fetched.nb.values()].flat(),
        ...extras.flatMap((x) => x.items.map((m) => keyOf(m))),
      ];
      const shown = new Map<string, { n: number; at: number }>();
      for (const k of new Set(pool)) {
        const s = shownInfo(k);
        if (s) shown.set(k, s);
      }
      const page = buildPage({
        taste,
        titles,
        space,
        pool,
        neighbors: fetched.nb,
        exclude: skip,
        shown,
        extras: extras.map((x) => ({ id: x.id, kind: x.kind, label: x.label, keys: x.items.map((m) => keyOf(m)), relevance: x.relevance, keepOrder: !!x.keepOrder })),
        now,
      });
      if (import.meta.env.DEV) (window as unknown as { __pingoFeed?: unknown }).__pingoFeed = { page, interests: taste.interests.map((i) => ({ medoid: i.medoid, share: i.share, members: i.members })), pool: new Set(pool).size };
      const media = (keys: string[]) => keys.map((k) => mediaOf(k)).filter((m): m is TmdbMedia => !!m && !!m.poster_path);
      const rows = page.rows
        .map((r) => ({ id: r.id, label: r.label, kind: r.kind, items: media(r.keys), ranked: r.kind === 'top10' }))
        .filter((r) => r.items.length >= 6);
      setFeed({
        rows,
        hero: media(page.hero).filter((m) => m.backdrop_path),
        interests: taste.interests.map((i) => ({ anchor: titleOf(i.medoid)?.name ?? i.medoid, share: i.share, size: i.members.length })),
        shown: new Set(rows.flatMap((r) => r.items.map((m) => keyOf(m)))),
      });
    }, feed ? 1500 : 300);
    return () => window.clearTimeout(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, version, fetched, rails, extras.length]);

  // Ask TMDB for each interest's micro-genres and its anchor's neighbours (cached; once per change of interests).
  const interestSig = tasteRef.current?.interests.map((i) => `${i.medoid}:${i.members.length}`).join('|') ?? '';
  useEffect(() => {
    const taste = tasteRef.current;
    if (!active || !taste) return;
    let live = true;
    const titles = new Map<string, Title>(allTitles().filter((x) => x.name).map((x) => [x.key, x]));
    const space = buildSpace([...titles.values()]);
    const live_ = taste.interests.filter((i) => !i.dormant).slice(0, 5);
    const perInterest = live_.map((i) => microSpecs(i, titles, space).slice(0, 6));
    // Each interest's broadest shelf is also asked for its next page, its best rated and its newest titles.
    const asks: Array<[MicroSpec, Cut]> = perInterest.flatMap((specs) => {
      const broad = [...specs].reverse().find((sp) => !sp.keyword);
      return [...specs.map((sp) => [sp, 'pop'] as [MicroSpec, Cut]), ...(broad ? (['pop2', 'top', 'new'] as Cut[]).map((c) => [broad, c] as [MicroSpec, Cut]) : [])];
    });
    const anchors = [...new Set([...live_.flatMap((i) => [i.medoid, ...i.members.slice(0, 3)]), ...(taste.lastPositive ? [taste.lastPositive] : [])])];
    void Promise.all([
      Promise.all(asks.map(async ([s, c]) => [`${s.id}:${c}`, await discover(s, c)] as const)),
      Promise.all(anchors.map(async (k) => [k, await neighbors(k)] as const)),
    ]).then(([m, n]) => {
      if (live) setFetched({ micro: new Map(m), nb: new Map(n) });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active, interestSig]);

  return feed;
}
