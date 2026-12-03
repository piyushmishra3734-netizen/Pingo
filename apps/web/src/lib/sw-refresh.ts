/**
 * Makes a new build actually reach a tab that never closes.
 *
 * ## What was measured
 *
 * Fifteen hours after a deploy that removed the largest source of egress,
 * production was still running the old code: the query that fix targets was
 * still being called at its unchanged historical rate, while the endpoint
 * replacing it had barely been touched.
 *
 * ## The blocker, found rather than guessed
 *
 * Three candidates were checked and two cleared. `sw.js` is served
 * `max-age=0, must-revalidate`, so an update check genuinely reaches the
 * origin - caching was not it. The worker is built with `skipWaiting` and
 * `clientsClaim`, so a new one takes over the moment it installs - the
 * lifecycle was not it either.
 *
 * What was missing is the last step. A new worker taking over changes which
 * worker answers *future* requests; it does nothing about the JavaScript
 * already parsed and running in the tab. Without a reload the page keeps
 * executing the old bundle for as long as it stays open, which for a chat app
 * is days. Nothing in the codebase listened for `controllerchange`.
 *
 * So: check for a new worker, and when one takes over, reload - once, and at a
 * moment nobody notices.
 *
 * ## Why reloading is safe here
 *
 * Everything that would hurt to lose is already on disk before this runs.
 * Drafts, the outbox, local messages, the media vault and this device's keys
 * are all in IndexedDB; the session is in the Supabase client's own storage.
 * A reload costs in-memory UI state - scroll position, an open sheet - and
 * nothing else. It is deliberately not attempted while the tab is in front of
 * somebody, so even that is not felt.
 */

/**
 * The service worker's own update check, at most this often.
 *
 * Asked when somebody comes back to PINGO or uses it after a while (see
 * `whenSomebodyIsHere`), never on a timer: a tab nobody is looking at has no
 * reason to ask the server anything.
 */
const SW_CHECK_MS = 15 * 60 * 1000;

/**
 * Set for the life of the tab once it has reloaded itself.
 *
 * `sessionStorage` rather than a variable, because the flag has to survive the
 * very reload it is guarding - a variable would be reset by it, and a worker
 * that claims clients again on the next load would reload again, forever.
 */
const RELOADED = 'pingo.sw.reloaded';

/**
 * A newer build is on the server than the one running here.
 *
 * Once it is, the chunks this build would ask for next are gone - a deploy
 * replaces every hashed file - so the next screen opened would fail with
 * "That screen did not open". Instead, the next move to another screen is made
 * as a full page load of that screen, which fetches the new build on the way.
 * To the person it is just the screen opening.
 */
let newBuildLive = false;
const newBuildListeners = new Set<() => void>();

export function newBuildWaiting(): boolean {
  return newBuildLive;
}

/** Called once, the moment a newer build is known. Returns the unsubscribe. */
export function onNewBuild(listener: () => void): () => void {
  if (newBuildLive) {
    listener();
    return () => undefined;
  }
  newBuildListeners.add(listener);
  return () => newBuildListeners.delete(listener);
}

function markNewBuild(): void {
  if (newBuildLive) return;
  newBuildLive = true;
  for (const listener of newBuildListeners) listener();
  newBuildListeners.clear();
}

/**
 * Runs `check` whenever somebody is plainly here: the app comes back to the
 * front, the window gets focus, the network returns, or they touch / type
 * after a while. Events only - nothing runs while nobody is using PINGO -
 * and each check throttles itself, so a burst of taps is one question.
 *
 * Touching counts because the Windows app is often never hidden or
 * unfocused: without it, a PC left open all day would never learn of a fix.
 */
function whenSomebodyIsHere(check: () => void): void {
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') check();
  });
  window.addEventListener('focus', check);
  window.addEventListener('online', check);
  window.addEventListener('pointerdown', check, { capture: true, passive: true });
  window.addEventListener('keydown', check, { capture: true, passive: true });
}

/** How often returning to the app may ask the server which build it has. */
const VERSION_CHECK_MS = 2 * 60 * 1000;
let lastVersionCheck = 0;

/**
 * Asks the server which entry script it serves now, and notes a new build.
 *
 * Cheap - one small HTML file, uncached - and independent of the service
 * worker, whose own update check can lag well behind a deploy. Skipped inside
 * the Android app, which runs the bundle it shipped with.
 */
export function checkForNewBuild(): void {
  if (newBuildLive || location.hostname === 'localhost' || location.hostname === '127.0.0.1') return;
  if (Date.now() - lastVersionCheck < VERSION_CHECK_MS) return;
  lastVersionCheck = Date.now();
  const running = document.querySelector<HTMLScriptElement>('script[type="module"][src*="/assets/index-"]')?.src;
  if (!running) return;
  void fetch('/', { cache: 'no-store', headers: { accept: 'text/html' } })
    .then((r) => (r.ok ? r.text() : ''))
    .then((html) => {
      const served = /\/assets\/index-[\w-]+\.js/.exec(html)?.[0];
      if (served && !running.endsWith(served)) markNewBuild();
    })
    .catch(() => undefined);
}

export function keepServiceWorkerFresh(): void {
  whenSomebodyIsHere(checkForNewBuild);
  checkForNewBuild();

  if (typeof navigator === 'undefined' || !('serviceWorker' in navigator)) return;

  /*
   * A worker took over. The bundle in memory is now the previous build.
   *
   * Fires only when the controller actually changes, which after the first
   * install means a genuinely new deploy - not every load.
   */
  navigator.serviceWorker.addEventListener('controllerchange', () => {
    markNewBuild();
    reloadWhenUnwatched();
  });

  void navigator.serviceWorker.ready
    .then((registration) => {
      let lastCheck = 0;
      const check = () => {
        if (Date.now() - lastCheck < SW_CHECK_MS) return;
        lastCheck = Date.now();
        // A failed check is asked again the next time somebody is here.
        void registration.update().catch(() => undefined);
      };

      /*
       * Returning to the app is the moment worth checking - on a phone the tab
       * is backgrounded rather than closed, so that is what "opening PINGO"
       * actually looks like. It used to be an hourly timer as well, which asked
       * from tabs nobody was looking at.
       */
      whenSomebodyIsHere(check);

      check();
    })
    .catch(() => undefined);
}

/**
 * How long the app must have been away before a pending update reloads it.
 *
 * Reloading the instant the tab was hidden was felt: replying from a
 * notification, glancing at another app, pulling down the shade - each hides
 * PINGO for a few seconds, and coming back to a chat that had just refreshed
 * itself under you read as a jolt and a flash. After this long away, a fresh
 * start is what opening the app looks like anyway.
 */
const AWAY_MS = 10 * 60 * 1000;

/**
 * Reloads once the app has been away long enough, and never twice.
 *
 * Checked when it comes back, not when it leaves: a phone freezes the timers
 * of an app in the background, so "away for ten minutes" can only be read on
 * the way back in. A tab that is never away that long keeps running the old
 * build until it is - correctness matters, but not enough to yank a
 * conversation out from under somebody.
 */
function reloadWhenUnwatched(): void {
  try {
    if (sessionStorage.getItem(RELOADED)) return;
  } catch {
    // Private mode with storage disabled: better to skip than to loop.
    return;
  }

  const go = () => {
    try {
      sessionStorage.setItem(RELOADED, '1');
    } catch {
      return;
    }
    window.location.reload();
  };

  let hiddenAt = document.visibilityState === 'hidden' ? Date.now() : undefined;
  const onChange = () => {
    if (document.visibilityState === 'hidden') {
      hiddenAt = Date.now();
      return;
    }
    if (hiddenAt !== undefined && Date.now() - hiddenAt >= AWAY_MS) {
      document.removeEventListener('visibilitychange', onChange);
      go();
      return;
    }
    hiddenAt = undefined;
  };
  document.addEventListener('visibilitychange', onChange);
}
