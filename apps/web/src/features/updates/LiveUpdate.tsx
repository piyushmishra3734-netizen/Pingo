import { Capacitor } from '@capacitor/core';
import { RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';

import { BUILD_ID } from '../../lib/build-id.js';
import { isDesktopApp } from '../../lib/desktop.js';

/**
 * A running PINGO noticing that a newer one is live, and moving to it.
 *
 * ## Why it was needed
 *
 * PINGO is one page that never navigates, and a service worker only looks for
 * a new version on a navigation - so a tab or the Windows app left open kept
 * running the build it started with, for days. On Windows there was not even a
 * way to reload: the app has no menu, so F5 and Ctrl+R did nothing.
 *
 * ## What it does
 *
 * Every few minutes, and whenever the window comes back, it reads
 * `/version.json` (never cached) and compares it with the build it is. When
 * they differ it asks the service worker to update, and then:
 *
 * - away (minimised, or another tab): reloads straight away,
 *   so coming back is already the new version;
 * - in use: shows a small "New version" pill. A reload while somebody is
 *   typing would lose the message, so it is theirs to tap - and it happens
 *   anyway the next time they step away.
 *
 * Not in the Android app: its files are inside the APK, and a new build there
 * is a new APK (UpdateNotice).
 */

const EVERY_MS = 5 * 60 * 1000;

async function liveBuild(): Promise<string | undefined> {
  try {
    const response = await fetch(`/version.json?t=${Date.now()}`, { cache: 'no-store' });
    if (!response.ok) return undefined;
    const { build } = (await response.json()) as { build?: unknown };
    return typeof build === 'string' ? build : undefined;
  } catch {
    return undefined;
  }
}

async function freshen(): Promise<void> {
  try {
    const registration = await navigator.serviceWorker?.getRegistration();
    await registration?.update();
  } catch {
    // The reload fetches the page from the network either way (navigation is NetworkFirst).
  }
}

function reload(): void {
  window.location.reload();
}

export function LiveUpdate() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (Capacitor.isNativePlatform() || BUILD_ID === 'dev') return;
    let stale = false;
    let busy = false;

    // Hidden only, not merely unfocused: a file picker or a permission prompt takes focus too, and a reload under one loses what was being sent.
    const away = () => document.hidden;
    const check = async () => {
      if (busy) return;
      busy = true;
      const live = stale ? undefined : await liveBuild();
      if (live && live !== BUILD_ID) {
        stale = true;
        await freshen();
        setReady(true);
      }
      busy = false;
      if (stale && away()) reload();
    };

    void check();
    const timer = window.setInterval(() => void check(), EVERY_MS);
    const onBack = () => void check();
    const onAway = () => {
      if (stale && away()) reload();
    };
    document.addEventListener('visibilitychange', onBack);
    window.addEventListener('focus', onBack);
    document.addEventListener('visibilitychange', onAway);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onBack);
      window.removeEventListener('focus', onBack);
      document.removeEventListener('visibilitychange', onAway);
    };
  }, []);

  // The Windows app has no menu, so the keys a browser gives for free are given here.
  useEffect(() => {
    if (!isDesktopApp()) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r')) {
        event.preventDefault();
        void freshen().finally(reload);
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  if (!ready) return null;
  return (
    <div
      className="pointer-events-none fixed inset-x-0 z-[290] flex justify-center px-3"
      style={{ top: 'calc(4.5rem + env(safe-area-inset-top, 0px))' }}
    >
      <button
        type="button"
        onClick={reload}
        className="focus-ring pointer-events-auto inline-flex border border-line bg-surface shadow-lg items-center gap-2 rounded-full px-4 py-2 text-[13px] font-semibold text-ink active:scale-[0.97]"
      >
        <RefreshCw size={15} aria-hidden className="text-brand" />
        New version of PINGO · Update
      </button>
    </div>
  );
}
