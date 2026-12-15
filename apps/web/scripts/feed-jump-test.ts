/*
 * The "jump test" from the research report: build a page, add one watch from
 * an unrelated taste, rebuild, and measure how much of the first 4 rows × 6
 * cards stayed. Target: ≥ 0.6 overlap, and the new taste in at most one row.
 * Run: node apps/web/scripts/feed-jump-test.ts
 */
import { buildPage, buildSpace, buildTaste, type Engaged, type Title } from '../src/features/tv/feed/engine.ts';

const DAY = 86_400_000;
const now = Date.UTC(2026, 11, 15);
let seed = 7;
const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const pick = <T,>(a: T[]) => a[Math.floor(rnd() * a.length)]!;

const titles: Title[] = [];
const make = (prefix: string, n: number, lang: string, genres: number[][], kws: string[][]) => {
  for (let i = 0; i < n; i++)
    titles.push({
      key: `m${prefix}${i}`,
      name: `${prefix} ${i}`,
      lang,
      genres: pick(genres),
      keywords: [...new Set([pick(kws), pick(kws), pick(kws)].flat())],
      year: 2000 + Math.floor(rnd() * 26),
      rating: 6 + rnd() * 2.5,
      votes: Math.floor(rnd() * 5000),
      popularity: rnd() * 300,
    });
};
make('south', 80, 'te', [[28, 18], [28, 53], [28, 80]], [['revenge', 'gangster'], ['police', 'corruption'], ['village', 'revenge'], ['mafia']]);
make('anime', 80, 'ja', [[16, 28, 14], [16, 14], [16, 28]], [['supernatural', 'demon'], ['based on manga', 'shounen'], ['curse', 'exorcism'], ['isekai', 'magic']]);
make('holly', 80, 'en', [[53, 80], [53, 9648], [28, 53]], [['serial killer', 'detective'], ['psychological thriller'], ['heist'], ['spy', 'investigation']]);
make('kdrama', 40, 'ko', [[10749, 18], [10749, 35]], [['love triangle'], ['romcom'], ['high school']]);
make('bolly', 80, 'hi', [[35, 10749], [18], [28]], [['small town', 'village'], ['based on true story', 'biography'], ['cricket', 'sports']]);
const map = new Map(titles.map((t) => [t.key, t]));
const space = buildSpace(titles);

const hist = (prefix: string, n: number, days: number): Engaged[] =>
  Array.from({ length: n }, (_, i) => ({ key: `m${prefix}${i}`, e: 1, at: now - (days + (i % 7)) * DAY }));
const base = [...hist('south', 20, 60), ...hist('anime', 12, 30), ...hist('holly', 8, 120)];
const prior = new Map<string, number>([['lang:hi', 0.6], ['lang:en', 0.4]]);

function page(engaged: Engaged[], prev: { members: string[]; share: number }[]) {
  const taste = buildTaste(engaged, map, space, prev, prior, now);
  const exclude = new Set(engaged.map((x) => x.key));
  const p = buildPage({ taste, titles: map, space, pool: titles.map((t) => t.key), neighbors: new Map(), exclude, shown: new Map(), extras: [], now });
  return { taste, p };
}

const a = page(base, []);
const prev = a.taste.interests.map((i) => ({ members: i.members, share: i.share }));
const b = page([...base, { key: 'mkdrama0', e: 1, at: now }], prev);

const grid = (p: typeof a.p) => p.rows.slice(0, 4).flatMap((r) => r.keys.slice(0, 6));
const A = new Set(grid(a.p));
const B = grid(b.p);
const overlap = B.filter((k) => A.has(k)).length / new Set([...A, ...B]).size;
const korean = b.p.rows.filter((r) => r.keys.slice(0, 6).filter((k) => k.includes('kdrama')).length >= 3).length;

const show = (label: string, x: typeof a) => {
  console.log(`\n${label}: interests ${x.taste.interests.map((i) => `${i.medoid}(${(i.share * 100).toFixed(0)}%,${i.members.length})`).join(' ')}`);
  console.log('  quota', [...x.p.quota].map(([k, v]) => `${k}:${v}`).join(' '));
  x.p.rows.forEach((r, i) => console.log(`  ${i + 1}. ${r.label}  [${r.keys.slice(0, 5).join(', ')}]`));
};
show('BEFORE', a);
show('AFTER one Korean romance', b);
console.log(`\nJump test: overlap of first 4×6 = ${overlap.toFixed(2)} (target ≥ 0.60); rows led by the new taste = ${korean} (target ≤ 1)`);
process.exit(overlap >= 0.6 && korean <= 1 ? 0 : 1);
