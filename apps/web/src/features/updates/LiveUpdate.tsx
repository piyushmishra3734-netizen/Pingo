import { Capacitor } from '@capacitor/core';
import { RefreshCw } from 'lucide-react';
import { useEffect, useState } from 'react';

import { isDesktopApp } from '../../lib/desktop.js';
import { checkForNewBuild, newBuildWaiting } from '../../lib/sw-refresh.js';

/**
 * The visible half of `sw-refresh.ts`.
 *
 * That file notices a newer build and reloads into it - but only after the
 * app has been away ten minutes, because a reload under somebody mid-chat was
 * felt. The Windows app, though, is rarely away that long, and had no way to
 * reload at all: it has no menu, so F5 and Ctrl+R did nothing. So:
 *
 * - once a newer build is known, a small "New version" pill offers the reload,
 *   for whoever wants it now rather than at the next long break;
 * - in the Windows app, F5 and Ctrl+R reload, as they would in a browser.
 *
 * Not in the Android app: its web files update through the live updater
 * (`ota.ts`), and a new APK through UpdateNotice.
 */

const LOOK_MS = 60 * 1000;

export function LiveUpdate() {
  const [ready, setReady] = useState(false);

  useEffect(() => {
    if (Capacitor.isNativePlatform()) return;
    const look = () => {
      checkForNewBuild();
      // The check is a fetch; its answer is read on the next look.
      if (newBuildWaiting()) setReady(true);
    };
    const timer = window.setInterval(look, LOOK_MS);
    document.addEventListener('visibilitychange', look);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', look);
    };
  }, []);

  useEffect(() => {
    if (!isDesktopApp()) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'F5' || ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'r')) {
        event.preventDefault();
        window.location.reload();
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
        onClick={() => window.location.reload()}
        className="focus-ring pointer-events-auto inline-flex items-center gap-2 rounded-full border border-line bg-surface px-4 py-2 text-[13px] font-semibold text-ink shadow-lg active:scale-[0.97]"
      >
        <RefreshCw size={15} aria-hidden className="text-brand" />
        New version of PINGO · Update
      </button>
    </div>
  );
}
