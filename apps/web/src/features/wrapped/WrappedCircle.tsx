import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useProfile } from '@pingo/core';
import { PixelObject } from './PixelArt.js';
import { wrappedYear } from './wrapped-api.js';

/**
 * The way into Pingo Wrapped: a circle in the stories row, between your own
 * story and The Last Stitch, for as long as Wrapped is in season (December to
 * mid January). Tap it any time to watch again.
 *
 * The very first time PINGO opens in the season, Wrapped opens by itself, once.
 * After that it waits in the row. "New" sits on the circle until it has been
 * watched.
 */

/** Per account: a second account on the same phone gets its own first open. */
export const seenKey = (user: string, year: number) => `pingo:wrapped-seen:${user}:${year}`;
const autoKey = (user: string, year: number) => `pingo:wrapped-auto:${user}:${year}`;

function read(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1';
  } catch {
    return true; // no storage: never auto-open, never nag
  }
}

export function WrappedCircle() {
  const navigate = useNavigate();
  const year = wrappedYear();
  const user = useProfile().profile?.id;
  const [seen, setSeen] = useState(true);
  useEffect(() => {
    setSeen(year == null || !user ? true : read(seenKey(user, year)));
  }, [year, user]);

  // First open of the season: show it once, a moment after the chats appear.
  useEffect(() => {
    if (year == null || !user || read(autoKey(user, year)) || read(seenKey(user, year))) return;
    const timer = window.setTimeout(() => {
      try {
        localStorage.setItem(autoKey(user, year), '1');
      } catch {
        return;
      }
      navigate('/wrapped');
    }, 900);
    return () => window.clearTimeout(timer);
  }, [year, user, navigate]);

  if (year == null) return null;

  return (
    <button
      type="button"
      onClick={() => navigate('/wrapped')}
      aria-label={`Your ${year} on PINGO`}
      className="focus-ring relative flex w-[74px] shrink-0 select-none flex-col items-center gap-[5px] rounded-xl"
    >
      <span className="absolute top-0 left-1/2 z-[1] -translate-x-1/2 -translate-y-1.5 whitespace-nowrap rounded-full bg-surface px-2 py-0.5 text-[10px] font-bold text-ink shadow-md">
        {seen ? year : 'New'}
      </span>
      <span className="grid size-[70px] place-items-center rounded-full bg-[conic-gradient(from_200deg,#fdba8c,#f9a8d4,#c4b5fd,#a5d8ff,#fdba8c)] p-[3px]">
        <span className="grid size-full place-items-center overflow-hidden rounded-full border-[3px] border-page bg-[radial-gradient(120%_120%_at_20%_10%,#ffe0c7,#f8c6e0_45%,#d8ccff)]">
          <PixelObject thing="trophy" size={34} still />
        </span>
      </span>
      <span className="w-full truncate text-center text-[12px] text-ink">Wrapped</span>
    </button>
  );
}
