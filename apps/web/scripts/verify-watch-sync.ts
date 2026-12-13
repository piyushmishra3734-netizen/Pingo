/**
 * Watching along at the same second.
 *
 * A friend's presence says where in the film they are (`x` at `t`, `z` while
 * paused). This checks what decides whether that works: the payload survives
 * the trip (and a bad one is dropped), and the player here follows their play,
 * pause and seek but not the second or two two phones' clocks disagree by.
 *
 * Run with `pnpm verify:watch-sync`.
 */
import { syncStep } from '../src/features/tv/watch-sync.js';
import { myWatching, parseWatching, setMyPlayhead, setMyWatching, type Watching } from '../src/features/tv/watching.js';

let failures = 0;
function check(what: string, got: unknown, want: unknown): void {
  // Positions are compared to a tenth of a second: the clock runs on by a millisecond or two while this runs.
  const tenths = (_: string, v: unknown) => (typeof v === 'number' && v < 1e9 ? Math.round(v * 10) / 10 : v);
  const a = JSON.stringify(got, tenths);
  const b = JSON.stringify(want, tenths);
  if (a === b) return;
  console.error(`✗ ${what}: expected ${b}, got ${a}`);
  failures += 1;
}

const now = Date.now();
const film: Watching = { n: '3 Idiots', y: 'movie', id: 20453 };

/* ---- the payload ---- */

check('a playhead survives', parseWatching({ ...film, x: 600.5, t: now }), { ...film, x: 600.5, t: now });
check('paused survives', parseWatching({ ...film, x: 10, t: now, z: 1 })?.z, 1);
check('a position without a time is dropped', parseWatching({ ...film, x: 10 })?.x, undefined);
check('a negative position is dropped', parseWatching({ ...film, x: -5, t: now })?.x, undefined);
check('a string position is dropped', parseWatching({ ...film, x: '10', t: now })?.x, undefined);
check('z other than 1 is not paused', parseWatching({ ...film, x: 10, t: now, z: true })?.z, undefined);
check('an older client (no playhead) still parses', parseWatching(film), film);

/* ---- following ---- */

const here = (at: number, paused = false, duration = 10_000) => ({ at, paused, duration });
const at = (x: number, ago = 0, z?: 1): Watching => ({ ...film, x, t: now - ago, ...(z ? { z } : {}) });

// First word from them: go to where they are, and play.
check('joins them at their second', syncStep(here(0, true), at(600), undefined, false), { seek: 600, play: true });
// Their clock runs on: 10 s after they said 600, they are at 610.
const step = syncStep(here(0), at(600, 10_000), undefined, false);
check('counts on from when they said it', Math.round(step.seek ?? 0), 610);
// Playing on, a second or two apart: left alone (the clock disagreement).
check('a small drift is left alone', syncStep(here(611), at(610), at(600, 10_000), false), {});
// Playing on but far adrift (buffering here): pulled back.
check('far adrift is corrected', syncStep(here(590), at(610), at(600, 10_000), false), { seek: 610 });
// They seeked: followed, even by a few seconds.
check('their seek is followed', syncStep(here(611), at(700), at(610, 1_000), false), { seek: 700 });
// They paused: so does this, at their second.
check('their pause is followed', syncStep(here(612), at(610, 0, 1), at(600, 10_000), false), { pause: true, seek: 610 });
check('paused, already there', syncStep(here(610, true), at(610, 5_000, 1), at(610, 6_000, 1), false), {});
// Paused for a while: the paused spot does not count on.
check('a pause does not count on', syncStep(here(0, true), at(610, 60_000, 1), undefined, false).seek, 610);
// They resumed: this plays.
check('their resume is followed', syncStep(here(610, true), at(610), at(610, 3_000, 1), false), { play: true });
// Never past the end of this copy.
check('never past the end', syncStep(here(0), at(9_000), undefined, false, ).seek, 9_000);
check('clamped to this film', syncStep(here(0, false, 5_000), at(9_000), undefined, false).seek, 4_999);

/* ---- mine ---- */

setMyWatching({ ...film });
const player = {};
setMyPlayhead(player, { x: 42, t: now });
const mine = myWatching();
check('my playhead is published', mine?.x, 42);
// Another player clearing must not clear the one that replaced it.
setMyPlayhead({}, undefined);
check('a closing player does not clear the new one', myWatching()?.x, 42);
setMyPlayhead(player, undefined);
check('the owner clears it', myWatching()?.x, undefined);
setMyWatching(undefined);

if (failures) {
  console.error(`\n${failures} check(s) failed.`);
  process.exit(1);
}
console.log('✓ watch along: payload and following');
