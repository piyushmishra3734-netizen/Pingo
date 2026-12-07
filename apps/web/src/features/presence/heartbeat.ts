import { deviceIdentity } from '../../lib/crypto/keys.js';
import { BUILD_ID, DEVICE_CAPS } from '../../lib/build-id.js';
import { getSupabaseClient } from '../../lib/supabase/client.js';
import { activityStatusOn } from '../settings/privacy-flags.js';

/**
 * Keeps "last seen" true while somebody is actually here.
 *
 * ## What it was reporting instead
 *
 * `last_seen_at` on `device_keys` was written by `publishDeviceKey`, which is
 * memoised and therefore runs exactly once per page load. So the column held
 * the moment the app was *launched*, not the moment the person was last using
 * it - and a session left open for three hours reported "last seen 3 hours ago"
 * the instant it closed. The number was never a guess; it was answering a
 * different question from the one the header asks.
 *
 * ## On events, not on a clock
 *
 * This used to write once a minute for as long as the app was in front - one
 * database write per open phone per minute, mostly saying nothing new. Who is
 * online right now comes from the presence socket, not from this column; the
 * column only answers "last seen" once somebody has gone, and the moment they
 * went is the write on the way out (hidden / pagehide). So it is written:
 *
 * - when the app comes to the front (they are here),
 * - when it goes to the back or the page is left (the moment they left), and
 * - while they are actually using it (a tap or a key), at most every
 *   `ACTIVE_MS` - so even a crash or a killed WebView, which never says
 *   goodbye, leaves "last seen" at most that far behind.
 *
 * Nothing at all while the app sits open and untouched.
 */

/** While somebody is tapping and typing, at most one write this often. */
const ACTIVE_MS = 5 * 60_000;

let lastBeat = 0;
let running = false;

async function beat(): Promise<void> {
  lastBeat = Date.now();
  /*
   * Activity status off means the clock stops here.
   *
   * This write is the *only* thing that says somebody is present, so not doing
   * it is the whole of hiding it - there is nothing left for another client to
   * be asked not to display. The last value written stays where it is and ages
   * into "offline" on its own, which is what somebody turning this off is
   * asking for: not a lie about where they were, just no news from now on.
   *
   * Checked per beat rather than at start, so the switch takes effect at the
   * next write instead of at the next launch.
   */
  // Hiding activity stops the clock, not the report of what this build can do.
  const present = activityStatusOn();

  try {
    const identity = await deviceIdentity();
    // `caps` is newer than the generated types, so the table is addressed loosely.
    const table = getSupabaseClient().from('device_keys') as unknown as {
      update(values: Record<string, unknown>): { eq(column: string, value: string): PromiseLike<unknown> };
    };
    await table
      .update(present ? { last_seen_at: new Date().toISOString(), build: BUILD_ID, caps: DEVICE_CAPS } : { build: BUILD_ID, caps: DEVICE_CAPS })
      .eq('device_id', identity.deviceId);
  } catch {
    /*
     * Silent, deliberately. A missed beat costs a little accuracy on somebody
     * else's screen, and there is nothing the person holding this phone could
     * do about it.
     */
  }
}

/** A tap or a key: they are using it. Throttled, so this is a write every few minutes at most. */
function onActivity(): void {
  if (document.visibilityState !== 'visible') return;
  if (Date.now() - lastBeat < ACTIVE_MS) return;
  void beat();
}

/**
 * Starts the heartbeat, and ties it to whether the app is in front.
 *
 * Returns the teardown. Writing once more on the way out is what makes leaving
 * precise rather than accurate to the last beat - closing a tab is the single
 * moment we most want the timestamp to be right.
 */
export function startHeartbeat(): () => void {
  if (running) return () => undefined;
  running = true;

  // In front: here now. Behind: this is the moment they left.
  const onVisibility = () => void beat();

  if (document.visibilityState === 'visible') void beat();
  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('pointerdown', onActivity, { capture: true, passive: true });
  window.addEventListener('keydown', onActivity, { capture: true, passive: true });

  /*
   * `pagehide`, not `beforeunload`. Mobile browsers frequently never fire
   * `beforeunload` - the tab is discarded rather than closed - and `pagehide`
   * is the one that fires on the way into the background/forward cache too.
   */
  const onLeave = () => void beat();
  window.addEventListener('pagehide', onLeave);

  return () => {
    running = false;
    document.removeEventListener('visibilitychange', onVisibility);
    window.removeEventListener('pointerdown', onActivity, true);
    window.removeEventListener('keydown', onActivity, true);
    window.removeEventListener('pagehide', onLeave);
  };
}
