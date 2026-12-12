import { useSyncExternalStore } from 'react';
import type { MediaType } from './types.js';

/**
 * PINGO TV's downloads: films and episodes kept on the phone, to watch with no
 * internet.
 *
 * This is the list and its page (`OfflineTv.tsx`); the downloading itself is
 * not built yet, so the list starts empty. It lives in localStorage, the same
 * way music's downloads do (`music/saavn/downloads.ts`), so the page can show
 * it with no network at all: the title, the episode, the size, and where the
 * file is.
 */

export interface TvDownload {
  /** `movie:123` or `tv:123:1:4`. */
  key: string;
  id: number;
  type: MediaType;
  title: string;
  /** Series only. */
  season?: number;
  episode?: number;
  year?: string;
  /** The poster, as kept on the phone (a data: or file URL), so it shows offline. */
  poster?: string;
  bytes: number;
  /** Seconds. */
  duration?: number;
  /** Where the video file is on the phone. */
  file: string;
  /** When it finished downloading. */
  at: number;
}

const STORE_KEY = 'pingo:tv-downloads:v1';

export function downloadKey(type: MediaType, id: number, season?: number, episode?: number): string {
  return type === 'tv' ? `tv:${id}:${season ?? 1}:${episode ?? 1}` : `movie:${id}`;
}

let items: Record<string, TvDownload> = read();
const listeners = new Set<() => void>();

function read(): Record<string, TvDownload> {
  try {
    const raw = JSON.parse(localStorage.getItem(STORE_KEY) ?? '{}') as Record<string, TvDownload>;
    return raw && typeof raw === 'object' ? raw : {};
  } catch {
    return {};
  }
}

function write(next: Record<string, TvDownload>) {
  items = next;
  try {
    localStorage.setItem(STORE_KEY, JSON.stringify(next));
  } catch {
    // Storage full or blocked: the list still holds for this run.
  }
  listeners.forEach((fn) => fn());
}

export function hasTvDownloads(): boolean {
  return Object.keys(items).length > 0;
}

export function addTvDownload(item: TvDownload): void {
  write({ ...items, [item.key]: item });
}

export function removeTvDownload(key: string): void {
  if (!items[key]) return;
  const next = { ...items };
  delete next[key];
  write(next);
}

/** Newest first. */
export function useTvDownloads(): TvDownload[] {
  const all = useSyncExternalStore(
    (fn) => {
      listeners.add(fn);
      return () => listeners.delete(fn);
    },
    () => items,
  );
  return Object.values(all).sort((a, b) => b.at - a.at);
}

export function formatBytes(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.max(0, Math.round(bytes / 1024))} KB`;
}

/** Whether the phone has no connection right now. */
export function useOffline(): boolean {
  return useSyncExternalStore(
    (fn) => {
      window.addEventListener('online', fn);
      window.addEventListener('offline', fn);
      return () => {
        window.removeEventListener('online', fn);
        window.removeEventListener('offline', fn);
      };
    },
    () => typeof navigator !== 'undefined' && navigator.onLine === false,
  );
}
