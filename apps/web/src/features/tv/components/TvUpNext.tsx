import { useEffect, useState, useSyncExternalStore } from 'react';
import { Play, X } from 'lucide-react';
import { fetchDetails, fetchSeason } from '../api/tmdb.js';

/**
 * Up next, when an episode ends.
 *
 * A ten-second countdown, then the next episode plays. It has brakes, because
 * the research is clear that autoplay mostly makes nights longer, not the app
 * better: after three episodes in a row, or between midnight and 5 am, it asks
 * "Still watching?" and waits instead. Cancel, or turn it off for good in
 * settings ("Play next episode automatically").
 */

const AUTO_KEY = 'pingo:tv-autonext:v1';
const listeners = new Set<() => void>();
export function autoNextOn(): boolean {
  try {
    return localStorage.getItem(AUTO_KEY) !== 'off';
  } catch {
    return true;
  }
}
export function setAutoNext(on: boolean) {
  try {
    if (on) localStorage.removeItem(AUTO_KEY);
    else localStorage.setItem(AUTO_KEY, 'off');
  } catch {
    /* holds for this visit */
  }
  listeners.forEach((fn) => fn());
}
export function useAutoNext(): boolean {
  return useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    autoNextOn,
    autoNextOn,
  );
}

/** Episodes that started by themselves, one after another. A pick by hand starts over. */
let chain = 0;
export function resetChain() {
  chain = 0;
}

/** The episode after this one: the next in the season, else the first of the next season. */
export async function nextEpisodeOf(id: number, season: number, episode: number): Promise<{ season: number; episode: number } | null> {
  const episodes = await fetchSeason(id, season);
  if (episodes.some((e) => e.episode_number === episode + 1)) return { season, episode: episode + 1 };
  const details = await fetchDetails('tv', id);
  if (details?.number_of_seasons && season < details.number_of_seasons) return { season: season + 1, episode: 1 };
  return null;
}

const COUNTDOWN = 10;

export function TvUpNext({
  next,
  onPlay,
  onDismiss,
}: {
  next: { season: number; episode: number };
  onPlay: () => void;
  onDismiss: () => void;
}) {
  const hour = new Date().getHours();
  const ask = !autoNextOn() || chain >= 3 || hour < 5;
  const [left, setLeft] = useState(COUNTDOWN);

  useEffect(() => {
    if (ask) return;
    if (left <= 0) {
      chain += 1;
      onPlay();
      return;
    }
    const t = window.setTimeout(() => setLeft((s) => s - 1), 1000);
    return () => window.clearTimeout(t);
  }, [ask, left, onPlay]);

  const label = `S${next.season} E${next.episode}`;
  return (
    <div className="pointer-events-auto absolute bottom-20 right-4 z-40 w-[min(320px,calc(100%-2rem))] rounded-xl bg-black/85 p-4 text-white shadow-2xl ring-1 ring-white/10 md:bottom-24 md:right-8">
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <p className="text-[12px] font-medium uppercase tracking-wide text-white/60">{ask ? 'Still watching?' : 'Up next'}</p>
          <p className="mt-0.5 text-[15px] font-semibold">{ask ? `Play ${label}?` : `${label} in ${left}s`}</p>
        </div>
        <button type="button" onClick={onDismiss} aria-label="Cancel" className="tvm-press -mr-1 -mt-1 grid size-8 place-items-center rounded-full text-white/70 hover:bg-white/10 hover:text-white">
          <X className="size-4" />
        </button>
      </div>
      {!ask && (
        <div className="mt-3 h-1 overflow-hidden rounded-full bg-white/15">
          <div className="h-full bg-white transition-[width] duration-1000 ease-linear" style={{ width: `${((COUNTDOWN - left) / COUNTDOWN) * 100}%` }} />
        </div>
      )}
      <div className="mt-3 flex gap-2">
        <button
          type="button"
          onClick={() => {
            resetChain();
            onPlay();
          }}
          className="tvm-press flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-white px-3 py-2 text-sm font-semibold text-black"
        >
          <Play className="size-4 fill-current" /> {ask ? 'Keep watching' : 'Play now'}
        </button>
        <button type="button" onClick={onDismiss} className="tvm-press flex-1 rounded-lg bg-white/15 px-3 py-2 text-sm font-semibold hover:bg-white/25">
          {ask ? "I'm done" : 'Cancel'}
        </button>
      </div>
    </div>
  );
}
