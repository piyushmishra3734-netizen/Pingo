/*
 * PINGO TV home feed engine: pure functions, no browser, no network.
 *
 * Built from the research report "Netflix feed algorithm deep dive"
 * (reports/Netflix feed algorithm deep dive.md, PINGO section, steps 1-10).
 * The goal is a page that blends the viewer's whole history into a stable
 * combined taste instead of jumping to the latest title:
 *
 *   1. every title is a normalized feature vector (genre, industry, language,
 *      keywords), each feature weighted by how rare it is (idf);
 *   2. one engagement value per title (a series counts once);
 *   3. recency weight max(0.10, e^(-0.01·days)): a 69-day half-life
 *      (PinnerSage's tested value) with a floor so old favourites stay;
 *   4. the history is clustered into interests (average linkage, cosine
 *      distance cut 0.65), each with a centroid, a medoid and an importance;
 *   5. interest shares move slowly (0.7 old, 0.3 new), and short-term intent
 *      (last 5 titles) is kept apart: one row and a 25% tilt, no more;
 *   6. personal rows are shared out in proportion to the interests
 *      (7 rows, floor 1 for the top three, cap 3 each);
 *   7. titles are scored by their interest, the blended taste, popularity,
 *      freshness and impression fatigue;
 *   8. micro-genre rows are named with Netflix's slot grammar;
 *   9. the page is assembled greedily with a diversity penalty, quotas and
 *      de-duplication across rows; inside rows, MMR;
 *  10. one exploration row; new viewers start from their languages.
 *
 * Numbers marked (sourced) come from published work; the rest are starting
 * points to tune, as the report says.
 */

export type Vec = Map<string, number>;

/** A title as the engine sees it. */
export interface Title {
  key: string; // m123 or t456
  name?: string | undefined;
  genres: number[];
  lang?: string | undefined;
  keywords: string[];
  year?: number | undefined;
  rating?: number | undefined;
  votes?: number | undefined;
  popularity?: number | undefined;
}

/** One engagement value per title (step 2). */
export interface Engaged {
  key: string;
  e: number;
  at: number; // ms
}

const DAY = 86_400_000;

/* ---------- step 1: vectors ---------- */

/** Series genres made comparable with film genres. */
const TV_TO_MOVIE: Record<number, number[]> = { 10759: [28, 12], 10765: [878, 14], 10768: [10752], 10762: [10751], 10766: [18], 10764: [99] };
export const normGenres = (g: number[]) => [...new Set(g.flatMap((x) => TV_TO_MOVIE[x] ?? [x]))];

export function industryOf(t: Pick<Title, 'lang' | 'genres'>): string | undefined {
  const l = t.lang;
  if (!l) return undefined;
  if (l === 'ja' && normGenres(t.genres).includes(16)) return 'anime';
  if (l === 'hi') return 'bollywood';
  if (['ta', 'te', 'ml', 'kn'].includes(l)) return 'south';
  if (l === 'ko') return 'kdrama';
  if (l === 'en') return 'hollywood';
  return undefined;
}

type Block = 'g' | 'ind' | 'lang' | 'kw' | 'dec';
const BLOCK_SCALE: Record<Block, number> = { g: 1.0, ind: 0.8, lang: 0.6, kw: 0.6, dec: 0.2 };

function rawFeatures(t: Title): Array<[Block, string]> {
  const out: Array<[Block, string]> = normGenres(t.genres).map((g) => ['g', `g:${g}`]);
  const ind = industryOf(t);
  if (ind) out.push(['ind', `ind:${ind}`]);
  if (t.lang) out.push(['lang', `lang:${t.lang}`]);
  for (const k of t.keywords) out.push(['kw', `kw:${k}`]);
  if (t.year) out.push(['dec', `dec:${Math.floor(t.year / 10) * 10}`]);
  return out;
}

export interface Space {
  vec: (t: Title) => Vec;
  /** Average weight of each feature across the catalogue: for "lift" when naming rows. */
  mean: Vec;
  df: Map<string, number>;
  n: number;
}

/** idf(f) = ln((N+1)/(df+1)) + 1; keywords seen on fewer than 3 titles are dropped (step 1). */
export function buildSpace(catalogue: Title[]): Space {
  const df = new Map<string, number>();
  for (const t of catalogue) for (const f of new Set(rawFeatures(t).map(([, f]) => f))) df.set(f, (df.get(f) ?? 0) + 1);
  const n = catalogue.length;
  const idf = (f: string) => Math.log((n + 1) / ((df.get(f) ?? 0) + 1)) + 1;
  const cache = new Map<string, Vec>();
  const vec = (t: Title): Vec => {
    const hit = cache.get(t.key);
    if (hit) return hit;
    const blocks = new Map<Block, Vec>();
    for (const [b, f] of rawFeatures(t)) {
      if (b === 'kw' && (df.get(f) ?? 0) < 3) continue;
      const v = blocks.get(b) ?? new Map<string, number>();
      v.set(f, idf(f));
      blocks.set(b, v);
    }
    const out: Vec = new Map();
    for (const [b, v] of blocks) {
      const norm = Math.sqrt([...v.values()].reduce((s, x) => s + x * x, 0)) || 1;
      for (const [f, x] of v) out.set(f, (x / norm) * BLOCK_SCALE[b]);
    }
    const res = normalize(out);
    cache.set(t.key, res);
    return res;
  };
  const mean: Vec = new Map();
  for (const t of catalogue) for (const [f, x] of vec(t)) mean.set(f, (mean.get(f) ?? 0) + x / Math.max(1, n));
  return { vec, mean, df, n };
}

export function normalize(v: Vec): Vec {
  const norm = Math.sqrt([...v.values()].reduce((s, x) => s + x * x, 0));
  if (!norm) return v;
  const out: Vec = new Map();
  for (const [f, x] of v) out.set(f, x / norm);
  return out;
}
export function dot(a: Vec, b: Vec): number {
  const [s, l] = a.size < b.size ? [a, b] : [b, a];
  let r = 0;
  for (const [f, x] of s) {
    const y = l.get(f);
    if (y) r += x * y;
  }
  return r;
}
function addScaled(into: Vec, v: Vec, w: number) {
  for (const [f, x] of v) into.set(f, (into.get(f) ?? 0) + w * x);
}

/* ---------- steps 3-5: interests ---------- */

/** w = e · max(0.10, e^(-0.01·days)) (step 3; 0.01/day sourced from PinnerSage, the floor inferred). */
export const recencyWeight = (e: number, at: number, now: number) => e * Math.max(0.1, Math.exp((-0.01 * (now - at)) / DAY));

export interface Interest {
  id: string;
  members: string[];
  medoid: string;
  centroid: Vec;
  importance: number;
  /** Smoothed share (ŝ): what the page is built from. */
  share: number;
  /** Raw share this time (s). */
  raw: number;
  dormant: boolean;
}

export interface PrevShare {
  members: string[];
  share: number;
}

export interface Taste {
  interests: Interest[];
  long: Vec;
  short: Vec;
  mix: Vec;
  /** Positive titles behind it: 0 means only the prior speaks. */
  n: number;
  lastPositive?: string | undefined;
  lastAt?: number | undefined;
}

/**
 * Average-linkage clustering on cosine distance, merging while the closest
 * pair is within `cut` (step 4; 0.65 is a starting point, PinnerSage's own
 * threshold is unpublished).
 */
export function cluster(keys: string[], vecs: Map<string, Vec>, cut = 0.65): string[][] {
  let groups = keys.map((k) => [k]);
  const sim = new Map<string, number>();
  const s = (a: string, b: string) => {
    const id = a < b ? `${a}|${b}` : `${b}|${a}`;
    let v = sim.get(id);
    if (v === undefined) {
      v = dot(vecs.get(a)!, vecs.get(b)!);
      sim.set(id, v);
    }
    return v;
  };
  const dist = (x: string[], y: string[]) => {
    let t = 0;
    for (const a of x) for (const b of y) t += 1 - s(a, b);
    return t / (x.length * y.length);
  };
  for (;;) {
    let best = Infinity;
    let bi = -1;
    let bj = -1;
    for (let i = 0; i < groups.length; i++)
      for (let j = i + 1; j < groups.length; j++) {
        const d = dist(groups[i]!, groups[j]!);
        if (d < best) [best, bi, bj] = [d, i, j];
      }
    if (bi < 0 || best > cut) break;
    const merged = [...groups[bi]!, ...groups[bj]!];
    groups = groups.filter((_, i) => i !== bi && i !== bj);
    groups.push(merged);
  }
  return groups;
}

/** The viewer's taste from their engaged titles (steps 3-5, and step 10's cold start). */
export function buildTaste(
  engaged: Engaged[],
  titles: Map<string, Title>,
  space: Space,
  prev: PrevShare[],
  prior: Vec,
  now: number,
): Taste {
  const positive = engaged
    .filter((x) => x.e > 0 && titles.has(x.key))
    .sort((a, b) => b.at - a.at)
    .slice(0, 150);
  const vecs = new Map(positive.map((x) => [x.key, space.vec(titles.get(x.key)!)]));
  const w = new Map(positive.map((x) => [x.key, recencyWeight(x.e, x.at, now)]));
  const n = positive.length;

  // The report treats under 6 titles as one interest; with JJK and Oppenheimer that blends two tastes into
  // nonsense ("Hollywood History"), so short histories are clustered too: unlike titles stay apart.
  const groups = n >= 2 ? cluster(positive.map((x) => x.key), vecs) : n ? [positive.map((x) => x.key)] : [];
  const total = groups.reduce((s, g) => s + g.reduce((t, k) => t + w.get(k)!, 0), 0) || 1;
  const at = new Map(positive.map((x) => [x.key, x.at]));
  let interests: Interest[] = groups.map((g) => {
    const c: Vec = new Map();
    for (const k of g) addScaled(c, vecs.get(k)!, w.get(k)!);
    const centroid = normalize(c);
    let medoid = g[0]!;
    let bestD = Infinity;
    for (const m of g) {
      const d = g.reduce((t, j) => t + (1 - dot(vecs.get(m)!, vecs.get(j)!)), 0);
      if (d < bestD) [bestD, medoid] = [d, m];
    }
    const importance = g.reduce((t, k) => t + w.get(k)!, 0);
    const newest = Math.max(...g.map((k) => at.get(k)!));
    return {
      id: medoid,
      members: [...g].sort((a, b) => w.get(b)! - w.get(a)!), // strongest first
      medoid,
      centroid,
      importance,
      raw: importance / total,
      share: 0,
      // A single title watched over 60 days ago stays in the long-term taste but gets no rows (step 4).
      dormant: g.length === 1 && now - newest > 60 * DAY,
    };
  });

  // Step 5: ŝ = 0.7·ŝ(prev) + 0.3·s, where a cluster inherits the previous shares of the clusters it overlaps.
  if (prev.length) {
    for (const it of interests) {
      const mine = new Set(it.members);
      let inherited = 0;
      for (const p of prev) {
        const overlap = p.members.filter((k) => mine.has(k)).length;
        if (overlap) inherited += p.share * (overlap / p.members.length);
      }
      it.share = 0.7 * inherited + 0.3 * it.raw;
    }
    const sum = interests.reduce((s, it) => s + it.share, 0) || 1;
    for (const it of interests) it.share /= sum;
  } else {
    for (const it of interests) it.share = it.raw;
  }
  interests = interests.sort((a, b) => b.share - a.share);

  const longU: Vec = new Map();
  for (const it of interests) addScaled(longU, it.centroid, it.share);
  // Step 10: shrink toward the prior while there is little history: n/(n+5).
  const shrink = n / (n + 5);
  const long = normalize(new Map([...mergeVec(longU, prior, shrink, 1 - shrink)]));

  const recent = positive.slice(0, 5);
  const shortU: Vec = new Map();
  for (const x of recent) addScaled(shortU, vecs.get(x.key)!, Math.exp((-0.1 * (now - x.at)) / DAY));
  const short = normalize(shortU);
  // 0.75 / 0.25 in the report; 0.85 / 0.15 here, since one title can make up the whole short-term vector.
  const mix = normalize(mergeVec(long, short, 0.85, recent.length ? 0.15 : 0));
  return { interests, long, short, mix, n, lastPositive: positive[0]?.key, lastAt: positive[0]?.at };
}

function mergeVec(a: Vec, b: Vec, wa: number, wb: number): Vec {
  const out: Vec = new Map();
  addScaled(out, a, wa);
  addScaled(out, b, wb);
  return out;
}

/* ---------- step 6: row quotas ---------- */

/** Largest-remainder shares of R rows; floor 1 for the top three with ŝ ≥ 0.08; cap 3 (step 6). */
export function quotas(interests: Interest[], R = 7, maxEach = 3): Map<string, number> {
  const live = interests.filter((i) => !i.dormant);
  const out = new Map<string, number>();
  if (!live.length) return out;
  const sum = live.reduce((s, i) => s + i.share, 0) || 1;
  const exact = live.map((i) => ({ id: i.id, q: (R * i.share) / sum }));
  // A taste resting on one or two titles has too little behind it for three rows.
  const cap = new Map(live.map((i) => [i.id, maxEach === 3 ? Math.min(3, 1 + Math.ceil(i.members.length / 2)) : maxEach]));
  for (const x of exact) out.set(x.id, Math.min(cap.get(x.id)!, Math.floor(x.q)));
  live.slice(0, 3).forEach((i) => {
    if (i.share >= 0.08 && (out.get(i.id) ?? 0) < 1) out.set(i.id, 1);
  });
  let left = R - [...out.values()].reduce((s, x) => s + x, 0);
  const byRemainder = [...exact].sort((a, b) => (b.q % 1) - (a.q % 1));
  for (const x of [...byRemainder, ...exact]) {
    if (left <= 0) break;
    if ((out.get(x.id) ?? 0) < cap.get(x.id)! && (out.get(x.id) ?? 0) < Math.ceil(x.q)) {
      out.set(x.id, (out.get(x.id) ?? 0) + 1);
      left--;
    }
  }
  return out;
}

/* ---------- step 7: scoring ---------- */

export interface ScoreInput {
  vec: Vec;
  title: Title;
  /** Impressions without a play, and when last shown. */
  shown?: { n: number; at: number } | undefined;
}

export function popularity(t: Title): number {
  const v = t.votes ?? 0;
  const bayes = (v / (v + 200)) * (t.rating ?? 0) + (200 / (v + 200)) * 6.5;
  return 0.7 * (bayes / 10) + 0.3 * Math.min(1, Math.log(1 + (t.popularity ?? 0)) / Math.log(1000));
}
export const freshness = (t: Title, now: number) => (t.year ? Math.exp(-Math.max(0, new Date(now).getFullYear() - t.year) / 1) : 0);
/** 0.85^(n·e^(-days/14)) (step 7; the exponential family from Lee et al., numbers to fit). */
export const fatigue = (shown: { n: number; at: number } | undefined, now: number) =>
  shown ? Math.pow(0.85, shown.n * Math.exp(-(now - shown.at) / DAY / 14)) : 1;

export function scoreFor(x: ScoreInput, interest: Vec | null, taste: Taste, now: number, longOnly = false): number {
  const t = longOnly ? taste.long : taste.mix;
  const base =
    (interest ? 0.55 * dot(interest, x.vec) + 0.2 * dot(t, x.vec) : 0.75 * dot(t, x.vec)) +
    0.2 * popularity(x.title) +
    0.05 * freshness(x.title, now);
  // Children's titles stay out of a grown-up's page unless the history has them.
  const kids = normGenres(x.title.genres).includes(10751) && (taste.long.get('g:10751') ?? 0) < 0.05 ? 0.7 : 1;
  return base * kids * fatigue(x.shown, now);
}

/* ---------- step 8: naming micro-genres ---------- */

const GENRE_NOUN: Record<number, [adj: string, noun: string]> = {
  28: ['Action', 'Action'], 12: ['Adventure', 'Adventures'], 16: ['Animated', 'Animation'], 35: ['Comedy', 'Comedies'],
  80: ['Crime', 'Crime Stories'], 99: ['Documentary', 'Documentaries'], 18: ['Dramatic', 'Dramas'], 14: ['Fantasy', 'Fantasy'],
  36: ['Historical', 'History'], 27: ['Horror', 'Horror'], 10402: ['Musical', 'Musicals'], 9648: ['Mystery', 'Mysteries'],
  10749: ['Romantic', 'Romances'], 878: ['Sci-Fi', 'Sci-Fi'], 53: ['Thriller', 'Thrillers'], 10752: ['War', 'War Stories'],
  37: ['Western', 'Westerns'], 10751: ['Family', 'Family Films'],
};
const INDUSTRY: Record<string, string> = { anime: 'Anime', bollywood: 'Bollywood', south: 'South Indian', kdrama: 'Korean', hollywood: 'Hollywood' };
const LANG_NAME: Record<string, string> = {
  hi: 'Hindi', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', kn: 'Kannada', ja: 'Japanese', ko: 'Korean', en: 'English',
  bn: 'Bengali', mr: 'Marathi', zh: 'Chinese', es: 'Spanish', fr: 'French',
};
/** Keywords worth a shelf, and how they read in a name (Netflix's grammar: adjective first, "about…" last). */
export const KEYWORD_LABEL: Record<string, { adj?: string; about?: string }> = {
  supernatural: { adj: 'Supernatural' }, curse: { about: 'about Curses' }, demon: { about: 'about Demons' },
  exorcism: { about: 'about Exorcists' }, ghost: { adj: 'Ghostly' }, paranormal: { adj: 'Paranormal' },
  'haunted house': { about: 'about Haunted Houses' }, possession: { about: 'about Possession' },
  'based on manga': { adj: 'Manga-based' }, shounen: { adj: 'Shounen' }, seinen: { adj: 'Seinen' }, isekai: { adj: 'Isekai' },
  mecha: { adj: 'Mecha' }, samurai: { about: 'about Samurai' }, ninja: { about: 'about Ninjas' },
  'superhuman abilities': { about: 'about Superpowers' }, magic: { adj: 'Magical' }, 'dark fantasy': { adj: 'Dark Fantasy' },
  mythology: { adj: 'Mythological' }, 'hindu mythology': { adj: 'Mythological' }, superhero: { adj: 'Superhero' },
  'based on comic': { adj: 'Comic-based' }, 'serial killer': { about: 'about Serial Killers' },
  'psychological thriller': { adj: 'Psychological' }, murder: { adj: 'Murder' }, investigation: { adj: 'Investigative' },
  detective: { about: 'about Detectives' }, police: { adj: 'Cop' }, heist: { adj: 'Heist' }, gangster: { adj: 'Gangster' },
  mafia: { adj: 'Mafia' }, 'drug cartel': { about: 'about Cartels' }, spy: { adj: 'Spy' }, revenge: { adj: 'Revenge' },
  corruption: { about: 'about Corruption' }, politics: { adj: 'Political' }, 'time travel': { about: 'about Time Travel' },
  'time loop': { about: 'about Time Loops' }, dystopia: { adj: 'Dystopian' }, 'post-apocalyptic future': { adj: 'Post-apocalyptic' },
  'artificial intelligence (a.i.)': { about: 'about AI' }, alien: { about: 'about Aliens' }, space: { adj: 'Space' },
  monster: { adj: 'Monster' }, kaiju: { adj: 'Kaiju' }, zombie: { adj: 'Zombie' }, vampire: { adj: 'Vampire' },
  slasher: { adj: 'Slasher' }, survival: { adj: 'Survival' }, 'martial arts': { adj: 'Martial Arts' }, sports: { adj: 'Sports' },
  cricket: { about: 'about Cricket' }, 'high school': { adj: 'High School' }, 'coming of age': { adj: 'Coming-of-age' },
  'love triangle': { about: 'about Love Triangles' }, romcom: { adj: 'Rom-com' }, 'small town': { adj: 'Small-town' },
  village: { adj: 'Village' }, 'based on true story': { adj: 'True-story' }, biography: { adj: 'Biographical' },
  war: { adj: 'War' }, 'world war ii': { about: 'set in WWII' }, military: { adj: 'Military' },
  'comedy horror': { adj: 'Horror-comedy' }, 'supernatural horror': { adj: 'Supernatural' }, 'found footage': { adj: 'Found-footage' },
};

export interface MicroSpec {
  id: string;
  label: string;
  keyword?: string | undefined;
  genre?: number | undefined;
  genre2?: number | undefined;
  lang?: string | undefined;
  industry?: string | undefined;
}

/**
 * Micro-genres for one interest (step 8): features whose lift over the
 * catalogue mean is above 2 and that appear in at least 30% of the interest's
 * titles, put in Netflix's order [keyword adjective] [industry/language]
 * [genre noun] [about keyword]. At most 50 characters.
 */
export function microSpecs(it: Interest, titles: Map<string, Title>, space: Space): MicroSpec[] {
  const members = it.members.map((k) => titles.get(k)!).filter(Boolean);
  const share = (pred: (t: Title) => boolean) => members.filter(pred).length / Math.max(1, members.length);
  const lift = (f: string) => (it.centroid.get(f) ?? 0) / Math.max(1e-6, space.mean.get(f) ?? 0);
  const feats = [...it.centroid.keys()];
  const kws = feats
    .filter((f) => f.startsWith('kw:') && KEYWORD_LABEL[f.slice(3)] && lift(f) > 2 && share((t) => t.keywords.includes(f.slice(3))) >= 0.3)
    .sort((a, b) => (it.centroid.get(b) ?? 0) - (it.centroid.get(a) ?? 0))
    .map((f) => f.slice(3));
  const inds = feats.filter((f) => f.startsWith('ind:')).sort((a, b) => (it.centroid.get(b) ?? 0) - (it.centroid.get(a) ?? 0));
  const industry = inds[0] && share((t) => `ind:${industryOf(t)}` === inds[0]) >= 0.5 ? inds[0].slice(4) : undefined;
  const langF = feats.filter((f) => f.startsWith('lang:')).sort((a, b) => (it.centroid.get(b) ?? 0) - (it.centroid.get(a) ?? 0))[0];
  const lang = langF && share((t) => `lang:${t.lang}` === langF) >= 0.5 ? langF.slice(5) : undefined;
  const genres = feats
    .filter((f) => f.startsWith('g:') && share((t) => normGenres(t.genres).includes(Number(f.slice(2)))) >= 0.3)
    .sort((a, b) => (it.centroid.get(b) ?? 0) - (it.centroid.get(a) ?? 0))
    .map((f) => Number(f.slice(2)))
    .filter((g) => !(industry === 'anime' && g === 16) && GENRE_NOUN[g]);
  const where = industry ? INDUSTRY[industry]! : lang && lang !== 'en' ? LANG_NAME[lang] ?? '' : '';
  const name = (kw: string | undefined, g: number | undefined, g2?: number) => {
    const k = kw ? KEYWORD_LABEL[kw] : undefined;
    const noun = industry === 'anime' ? 'Anime' : g !== undefined ? GENRE_NOUN[g]![1] : 'Picks';
    const adj2 = g2 !== undefined && g2 !== g ? GENRE_NOUN[g2]![0] : '';
    const parts = [k?.adj ?? '', industry === 'anime' ? (g !== undefined ? GENRE_NOUN[g]![0] : '') : where, adj2, noun, k?.about ?? ''];
    if (industry === 'anime' && adj2) parts.splice(2, 1);
    return parts.filter(Boolean).join(' ').replace(/\s+/g, ' ').slice(0, 50);
  };
  const base = { lang, industry };
  const out: MicroSpec[] = [];
  for (const kw of kws.slice(0, 3)) out.push({ id: `${it.id}:kw:${kw}`, label: name(kw, genres[0]), keyword: kw, genre: industry === 'anime' ? 16 : genres[0], ...base });
  if (genres.length >= 2) out.push({ id: `${it.id}:g:${genres[0]}+${genres[1]}`, label: name(undefined, genres[0], genres[1]), genre: genres[0], genre2: genres[1], ...base });
  if (genres.length) out.push({ id: `${it.id}:g:${genres[0]}`, label: name(undefined, genres[0]), genre: genres[0], ...base });
  if (industry === 'anime') for (const o of out) o.genre2 = o.genre === 16 ? genres[0] : o.genre2;
  const seen = new Set<string>();
  return out.filter((s) => s.label && !seen.has(s.label) && (seen.add(s.label), true));
}

/* ---------- step 9: page assembly ---------- */

export interface CandidateRow {
  id: string;
  kind: 'because' | 'micro' | 'quality' | 'just' | 'top10' | 'trending' | 'friends' | 'lang' | 'explore' | 'foryou' | 'editorial';
  label: string;
  interest?: string | undefined;
  /** Already scored and ordered. */
  items: Array<{ key: string; score: number; vec: Vec }>;
  relevance: number;
  /** Times shown in the last week without a play from it. */
  idleShows?: number;
}

export interface PlacedRow {
  row: CandidateRow;
  items: Array<{ key: string; score: number; vec: Vec }>;
}

const jaccard = (a: string[], b: string[]) => {
  const A = new Set(a);
  const inter = b.filter((x) => A.has(x)).length;
  return inter / (A.size + b.length - inter || 1);
};

/** MMR inside a row: 0.8·score − 0.2·max cos to the cards already placed (step 9). */
export function mmr(items: Array<{ key: string; score: number; vec: Vec }>, k = 20) {
  const left = [...items];
  const out: typeof items = [];
  while (left.length && out.length < k) {
    let bi = 0;
    let best = -Infinity;
    left.forEach((x, i) => {
      const red = out.length ? Math.max(...out.map((o) => dot(o.vec, x.vec))) : 0;
      const v = 0.8 * x.score - 0.2 * red;
      if (v > best) [best, bi] = [v, i];
    });
    out.push(left.splice(bi, 1)[0]!);
  }
  return out;
}

/**
 * Greedy page: each slot takes argmax 0.7·rowScore − 0.3·max Jaccard with the
 * rows above, within the interests' quotas; at most 2 rows sharing a primary
 * genre is left to the quotas and the Jaccard term; at most 3 "Because you
 * watched"; "just watched" no lower than 4th; exactly one exploration row in
 * slots 6-8. Titles placed in a row leave every row below; rows under 6
 * titles drop out.
 */
const words = (label: string) => new Set(label.toLowerCase().split(/[^a-z]+/).filter((x) => x.length > 2 && x !== 'about'));

export function assemble(cands: CandidateRow[], quota: Map<string, number>, maxRows = 10, more?: Map<string, number>, firstTier = 10): PlacedRow[] {
  const used = new Set<string>();
  const perInterest = new Map<string, number>();
  const placed: PlacedRow[] = [];
  let because = 0;
  // Set when the first screen's quotas run out before its rows do.
  let firstDone = false;
  const pool = [...cands];
  const fresh = (r: CandidateRow) => r.items.filter((x) => !used.has(x.key));
  const rowScore = (r: CandidateRow, items: PlacedRow['items']) => {
    const top = items.slice(0, 8);
    const quality = top.reduce((s, x) => s + x.score, 0) / Math.max(1, top.length);
    return r.relevance * quality * Math.pow(0.9, r.idleShows ?? 0);
  };
  const allowed = (r: CandidateRow) => {
    // Past the first screenful the page keeps going (a deeper share per interest), like an endless feed.
    const deep = more && (placed.length >= firstTier || firstDone);
    const q = deep ? more : quota;
    if (r.interest && (perInterest.get(r.interest) ?? 0) >= (q.get(r.interest) ?? 0)) return false;
    if (r.kind === 'because' && because >= (deep ? 6 : 3)) return false;
    // "Hollywood History" after "Hollywood War History" says nothing new: one name may not contain another's words.
    if (r.kind === 'micro') {
      const w = words(r.label);
      for (const p of placed) {
        if (p.row.kind !== 'micro' || p.row.interest !== r.interest) continue;
        const v = words(p.row.label);
        if ([...w].every((x) => v.has(x)) || [...v].every((x) => w.has(x))) return false;
      }
    }
    return true;
  };
  const take = (r: CandidateRow) => {
    const items = mmr(fresh(r), 15);
    items.forEach((x) => used.add(x.key));
    placed.push({ row: r, items });
    pool.splice(pool.indexOf(r), 1);
    if (r.interest) perInterest.set(r.interest, (perInterest.get(r.interest) ?? 0) + 1);
    if (r.kind === 'because') because++;
  };
  while (placed.length < maxRows && pool.length) {
    const slot = placed.length + 1;
    // Fixed places keep the page steady: Top picks 2nd, "just watched" by 4th, exploration 7th.
    const forced =
      (slot === 1 ? pool.find((r) => r.kind === 'foryou' && fresh(r).length >= 6) : undefined) ??
      (slot >= 4 && !placed.some((p) => p.row.kind === 'just') ? pool.find((r) => r.kind === 'just' && fresh(r).length >= 6) : undefined) ??
      (slot >= 7 && !placed.some((p) => p.row.kind === 'explore') ? pool.find((r) => r.kind === 'explore' && fresh(r).length >= 6) : undefined);
    if (forced) {
      take(forced);
      continue;
    }
    let best: CandidateRow | undefined;
    let bestV = -Infinity;
    for (const r of pool) {
      if (r.kind === 'explore' || !allowed(r)) continue;
      const items = fresh(r);
      if (items.length < 6) continue;
      const top = items.slice(0, 10).map((x) => x.key);
      const red = placed.length ? Math.max(...placed.map((p) => jaccard(top, p.items.slice(0, 10).map((x) => x.key)))) : 0;
      const v = 0.7 * rowScore(r, items) - 0.3 * red;
      if (v > bestV) [bestV, best] = [v, r];
    }
    if (!best) {
      if (more && !firstDone) {
        firstDone = true;
        continue;
      }
      break;
    }
    take(best);
  }
  return placed;
}

/* ---------- step 9: Steck calibration for the mixed "For you" row ---------- */

/**
 * Greedy calibrated re-rank: target mix p over industries (from the interest
 * shares), list mix q weighted 1/log2(r+1), smoothed q̃ = 0.99q + 0.01p
 * (α = 0.01, sourced), λ ramped 0.2 → 0.6 over 15 slots.
 */
export function calibrate(items: Array<{ key: string; score: number; group: string }>, p: Map<string, number>, k = 15) {
  const left = [...items];
  const out: typeof items = [];
  const q = new Map<string, number>();
  while (left.length && out.length < k) {
    const lambda = 0.2 + (0.4 * out.length) / Math.max(1, k - 1);
    const w = 1 / Math.log2(out.length + 2);
    let bi = 0;
    let best = -Infinity;
    left.forEach((x, i) => {
      const q2 = new Map(q);
      q2.set(x.group, (q2.get(x.group) ?? 0) + w);
      const sum = [...q2.values()].reduce((s, v) => s + v, 0);
      let kl = 0;
      for (const [g, pg] of p) {
        const qg = 0.99 * ((q2.get(g) ?? 0) / sum) + 0.01 * pg;
        if (pg > 0) kl += pg * Math.log(pg / qg);
      }
      const v = (1 - lambda) * x.score - lambda * kl;
      if (v > best) [best, bi] = [v, i];
    });
    const x = left.splice(bi, 1)[0]!;
    q.set(x.group, (q.get(x.group) ?? 0) + w);
    out.push(x);
  }
  return out;
}

/* ---------- the whole page ---------- */

export interface PageInput {
  taste: Taste;
  titles: Map<string, Title>;
  space: Space;
  /** Every title the page may show (rails, TMDB discover answers, neighbours). */
  pool: string[];
  /** TMDB's "more like this" for a title, when known. */
  neighbors: Map<string, string[]>;
  /** Titles to leave out: watched, finished, hidden. */
  exclude: Set<string>;
  shown: Map<string, { n: number; at: number }>;
  /** Rows that are not about one interest: Top 10, Trending, friends, language. */
  extras: Array<{ id: string; kind: CandidateRow['kind']; label: string; keys: string[]; relevance: number; keepOrder?: boolean }>;
  now: number;
  maxRows?: number;
}

export interface Page {
  rows: Array<{ id: string; kind: CandidateRow['kind']; label: string; keys: string[]; interest?: string | undefined }>;
  hero: string[];
  quota: Map<string, number>;
  /** Every row that was considered, for tuning. */
  candidates: Array<{ id: string; label: string; n: number; relevance: number }>;
}

export function buildPage(inp: PageInput): Page {
  const { taste, titles, space, now } = inp;
  const live = taste.interests.filter((i) => !i.dormant);
  const quota = quotas(taste.interests);
  // Quality floor: nothing rated badly by many people, nothing nobody has seen.
  const good = (t: Title) => !((t.votes ?? 0) >= 30 && (t.rating ?? 0) < 5.5) && !((t.votes ?? 0) < 5 && (t.popularity ?? 0) < 5);
  const ok = (k: string) => titles.has(k) && !inp.exclude.has(k) && good(titles.get(k)!);
  const pool = [...new Set(inp.pool)].filter(ok);
  // Hide a title after 6 impressions without a play (step 7).
  const tired = (k: string) => (inp.shown.get(k)?.n ?? 0) >= 6 && now - (inp.shown.get(k)?.at ?? 0) < 21 * DAY;
  const item = (k: string, interest: Vec | null, longOnly = false) => {
    const t = titles.get(k)!;
    const vec = space.vec(t);
    return { key: k, vec, score: scoreFor({ vec, title: t, shown: inp.shown.get(k) }, interest, taste, now, longOnly) };
  };
  const ranked = (keys: string[], interest: Vec | null, longOnly = false) =>
    [...new Set(keys)].filter((k) => ok(k) && !tired(k)).map((k) => item(k, interest, longOnly)).sort((a, b) => b.score - a.score);
  const nearest = (anchor: Vec, n = 30) =>
    pool.map((k) => ({ k, s: dot(anchor, space.vec(titles.get(k)!)) })).sort((a, b) => b.s - a.s).slice(0, n).map((x) => x.k);
  const nameOf = (k: string) => titles.get(k)?.name ?? 'this';

  const cands: CandidateRow[] = [];
  for (const it of live) {
    // "Because you watched" is anchored on the interest's medoid, never on its latest title (step 8).
    const nb = (inp.neighbors.get(it.medoid) ?? []).filter(ok);
    const anchorKeys = nb.length >= 6 ? nb : nearest(space.vec(titles.get(it.medoid)!));
    cands.push({ id: `because:${it.medoid}`, kind: 'because', label: `Because you watched ${nameOf(it.medoid)}`, interest: it.id, items: ranked(anchorKeys, it.centroid), relevance: it.share });
    // More anchors further down: the interest's other strong titles (Netflix shows several "Because you watched").
    for (const m of it.members.filter((k) => k !== it.medoid).slice(0, 2)) {
      const nb2 = (inp.neighbors.get(m) ?? []).filter(ok);
      if (nb2.length < 6) continue;
      cands.push({ id: `because:${m}`, kind: 'because', label: `Because you watched ${nameOf(m)}`, interest: it.id, items: ranked(nb2, it.centroid), relevance: it.share * 0.8 });
    }
    const specs = microSpecs(it, titles, space);
    for (const spec of specs) {
      const keys = pool.filter((k) => matches(titles.get(k)!, spec));
      // Critical mass: at least 8 titles carrying every feature in the name.
      if (keys.length < 8) continue;
      // A named niche ("…about Demons") beats the broad shelf it sits on.
      cands.push({ id: `micro:${spec.id}`, kind: 'micro', label: spec.label, interest: it.id, items: ranked(keys, it.centroid), relevance: it.share * (spec.keyword ? 1 : spec.genre2 !== undefined ? 0.92 : 0.82) });
    }
    // The interest's broadest shelf, cut three ways: the acclaimed, the new, the overlooked.
    const broad = [...specs].reverse().find((sp) => !sp.keyword);
    if (broad) {
      const keys = pool.filter((k) => matches(titles.get(k)!, broad));
      const thisYear = new Date(now).getFullYear();
      const pops = keys.map((k) => titles.get(k)!.popularity ?? 0).sort((a, b) => a - b);
      const median = pops[Math.floor(pops.length / 2)] ?? 0;
      const cuts: Array<[string, string, (t: Title) => boolean, number]> = [
        ['acclaimed', `Critically Acclaimed ${broad.label}`, (t) => (t.rating ?? 0) >= 7.5 && (t.votes ?? 0) >= 300, 0.9],
        ['new', `New ${broad.label}`, (t) => (t.year ?? 0) >= thisYear - 1, 0.85],
        ['gems', `Hidden Gems: ${broad.label}`, (t) => (t.rating ?? 0) >= 7 && (t.votes ?? 0) >= 50 && (t.popularity ?? 0) <= median, 0.75],
      ];
      for (const [id, label, pred, w] of cuts) {
        const sub = keys.filter((k) => pred(titles.get(k)!));
        if (sub.length < 8) continue;
        cands.push({ id: `quality:${it.id}:${id}`, kind: 'quality', label: label.slice(0, 50), interest: it.id, items: ranked(sub, it.centroid), relevance: it.share * w });
      }
    }
  }
  // One row for the latest title, only when it is not already an interest's anchor.
  // "Just" means the last three days; a title that already anchors a row-holding interest needs no second row.
  const last = taste.lastPositive;
  const lastAt = taste.lastAt ?? 0;
  if (last && now - lastAt <= 3 * DAY && !live.some((i) => i.medoid === last && (quota.get(i.id) ?? 0) > 0) && titles.has(last)) {
    const nb = (inp.neighbors.get(last) ?? []).filter(ok);
    cands.push({ id: `just:${last}`, kind: 'just', label: `Because you just watched ${nameOf(last)}`, items: ranked(nb.length >= 6 ? nb : nearest(space.vec(titles.get(last)!)), taste.short), relevance: 0.3 });
  }
  // A mixed "Top picks", calibrated to the interests' industry mix (Steck).
  const p = new Map<string, number>();
  for (const it of live) {
    const ind = industryOf(titles.get(it.medoid)!) ?? 'other';
    p.set(ind, (p.get(ind) ?? 0) + it.share);
  }
  if (p.size) {
    // The whole history only: the newest title has its own row and must not reorder this one.
    const top = ranked(pool, null, true).slice(0, 100);
    const cal = calibrate(top.map((x) => ({ key: x.key, score: x.score, group: industryOf(titles.get(x.key)!) ?? 'other' })), p, 20);
    const byKey = new Map(top.map((x) => [x.key, x]));
    cands.push({ id: 'foryou', kind: 'foryou', label: 'Top picks for you', items: cal.map((x) => byKey.get(x.key)!), relevance: 0.55 });
  }
  // Exploration: the best-rated industry × genre cell this viewer has not tried (step 10, greedy stand-in for Thompson sampling).
  const mine = new Set(live.flatMap((i) => i.members.map((k) => `${industryOf(titles.get(k)!)}`)));
  const cells = new Map<string, string[]>();
  for (const k of pool) {
    const t = titles.get(k)!;
    const ind = industryOf(t);
    const g = normGenres(t.genres).find((x) => GENRE_NOUN[x] && x !== 16);
    if (!ind || mine.has(ind) || g === undefined) continue;
    const id = `${ind}:${g}`;
    cells.set(id, [...(cells.get(id) ?? []), k]);
  }
  const cell = [...cells.entries()].filter(([, ks]) => ks.length >= 6).sort((a, b) => avgPop(b[1], titles) - avgPop(a[1], titles))[0];
  if (cell) {
    const [ind, g] = cell[0].split(':');
    cands.push({ id: `explore:${cell[0]}`, kind: 'explore', label: `Something different: ${INDUSTRY[ind!] ?? ''} ${GENRE_NOUN[Number(g)]![1]}`.trim(), items: ranked(cell[1], null), relevance: 0.2 });
  }
  for (const x of inp.extras) {
    const items = x.keepOrder ? x.keys.filter(ok).map((k) => item(k, null)) : ranked(x.keys, null);
    cands.push({ id: x.id, kind: x.kind, label: x.label, items, relevance: x.relevance });
  }

  const placed = assemble(cands, quota, inp.maxRows ?? 22, quotas(taste.interests, 16, 7), 10);
  // Hero: the best recent titles of the largest interest, not of the latest watch (step 9).
  const lead = live[0];
  const hero = lead
    ? ranked(pool, lead.centroid)
        .map((x) => ({ ...x, s: x.score + 0.2 * freshness(titles.get(x.key)!, now) }))
        .sort((a, b) => b.s - a.s)
        .slice(0, 6)
        .map((x) => x.key)
    : [];
  return {
    rows: placed.map((p) => ({ id: p.row.id, kind: p.row.kind, label: p.row.label, keys: p.items.map((x) => x.key), interest: p.row.interest })),
    hero,
    quota,
    candidates: cands.map((c) => ({ id: c.id, label: c.label, n: c.items.length, relevance: c.relevance })),
  };
}

function avgPop(keys: string[], titles: Map<string, Title>) {
  return keys.reduce((s, k) => s + popularity(titles.get(k)!), 0) / Math.max(1, keys.length);
}

/** Does a title carry every feature a micro-genre names? */
export function matches(t: Title, s: MicroSpec): boolean {
  const g = normGenres(t.genres);
  if (s.keyword && !t.keywords.includes(s.keyword)) return false;
  if (s.genre !== undefined && !g.includes(s.genre)) return false;
  if (s.genre2 !== undefined && !g.includes(s.genre2)) return false;
  if (s.industry && industryOf(t) !== s.industry) return false;
  if (!s.industry && s.lang && t.lang !== s.lang) return false;
  return true;
}
