import { useSyncExternalStore } from 'react';
import type { MediaType } from './types.js';
import { ensureMovieBoxProxy } from './native-proxy.js';

/**
 * PINGO TV's downloads: films and episodes kept on the phone, to watch with no
 * internet.
 *
 * The bytes are the phone's proxy's job (`MovieBoxDownloads.java`): it fetches
 * the file from MovieBox's CDN into the app's private storage, where only
 * PINGO can see it, and plays it back with seeking (`/local`). This file keeps
 * what the page needs to show it - title, episode, poster, quality, language -
 * in localStorage, so the Downloads page works with no network at all.
 *
 * A download is one language at one quality: MovieBox keeps each language as
 * its own file, so "Hindi dub, 480p" and "Original Audio, 480p" are two files.
 */

export interface TvDownload {
  /** `movie_123_hi` or `tv_123_1_4_hi`: the file's name on the phone too. */
  key: string;
  id: number;
  type: MediaType;
  title: string;
  /** Series only. */
  season?: number;
  episode?: number;
  year?: string;
  /** The poster as a data: URL, so it shows offline. */
  poster?: string;
  /** "Hindi dub", "Original Audio". */
  language?: string;
  /** "480p". */
  quality?: string;
  /** The size MovieBox gave, until the file says otherwise. */
  bytes: number;
  /** Seconds. */
  duration?: number;
  /** A MovieBox file (mp4), or a playlist source kept piece by piece (hls). */
  format?: 'mp4' | 'hls';
  /** When it was asked for. */
  at: number;
}

/** What the phone says about one download. */
export interface DownloadProgress {
  state: 'downloading' | 'paused' | 'failed' | 'done';
  bytes: number;
  total: number;
}

const STORE_KEY = 'pingo:tv-downloads:v2';
/** Downloads removed from the list whose files the phone has not confirmed gone yet. */
const GONE_KEY = 'pingo:tv-downloads:gone';

export function downloadKey(type: MediaType, id: number, season: number | undefined, episode: number | undefined, lang: string): string {
  const where = type === 'tv' ? `tv_${id}_${season ?? 1}_${episode ?? 1}` : `movie_${id}`;
  return `${where}_${lang.replace(/[^a-z0-9]/gi, '') || 'x'}`;
}

let items: Record<string, TvDownload> = read();
let progress: Record<string, DownloadProgress> = {};
let gone: string[] = readGone();
/** Whether the phone's list has been read at least once this run (orphans are only judged after that). */
let heard = false;

function readGone(): string[] {
  try {
    const raw = JSON.parse(localStorage.getItem(GONE_KEY) ?? '[]') as unknown;
    return Array.isArray(raw) ? raw.filter((k): k is string => typeof k === 'string') : [];
  } catch {
    return [];
  }
}

function writeGone(next: string[]) {
  gone = next;
  try {
    localStorage.setItem(GONE_KEY, JSON.stringify(next));
  } catch {
    // Kept for this run.
  }
}
const listeners = new Set<() => void>();
const emit = () => listeners.forEach((fn) => fn());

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
  emit();
}

export function hasTvDownloads(): boolean {
  return Object.keys(items).length > 0;
}

// ---------------------------------------------------------------------------
// The phone's proxy
// ---------------------------------------------------------------------------

async function base(): Promise<string | null> {
  const port = await Promise.race([ensureMovieBoxProxy(), new Promise<null>((r) => setTimeout(() => r(null), 6000))]);
  return port ? `http://127.0.0.1:${port}` : null;
}

/** Whether this device can download at all (the Android and iOS app, not a browser). */
export function canDownload(): boolean {
  return Boolean((window as unknown as { pingoDesktop?: { movieboxWarm?: boolean } }).pingoDesktop?.movieboxWarm);
}

/** Where a finished download plays from (the proxy, which serves the file with seeking). */
export function localUrl(key: string, format: 'mp4' | 'hls' = 'mp4'): string | null {
  const port = (window as unknown as { pingoDesktop?: { movieboxPort?: number } }).pingoDesktop?.movieboxPort;
  if (!port) return null;
  return format === 'hls' ? `http://127.0.0.1:${port}/hls/${encodeURIComponent(key)}/index.m3u8` : `http://127.0.0.1:${port}/local?k=${encodeURIComponent(key)}`;
}

async function call(path: string): Promise<boolean> {
  const b = await base();
  if (!b) return false;
  try {
    const response = await fetch(`${b}${path}`);
    if (!response.ok) return false;
    apply((await response.json()) as Status);
    heard = true;
    return true;
  } catch {
    // The next status check tells.
    return false;
  }
}

/*
 * Removing a download has to reach the phone, which may not be listening at
 * that moment (the app just opened, the server moving to another port). The
 * list drops it at once; the file is asked to go until the phone's own list
 * no longer has it. Files the list does not know at all (left from an
 * earlier removal that never arrived) are removed the same way.
 */
async function sweep() {
  if (!heard) return;
  const onDisk = Object.keys(progress);
  const orphans = onDisk.filter((key) => !items[key] && !gone.includes(key));
  if (orphans.length) writeGone([...gone, ...orphans]);
  for (const key of gone) {
    if (!progress[key]) continue;
    await call(`/dl/delete?k=${encodeURIComponent(key)}`);
  }
  const still = gone.filter((key) => progress[key]);
  if (still.length !== gone.length) writeGone(still);
}

type Status = { downloads?: { key: string; state: DownloadProgress['state']; bytes: number; total: number }[] };

function apply(status: Status) {
  const next: Record<string, DownloadProgress> = {};
  for (const d of status.downloads ?? []) next[d.key] = { state: d.state, bytes: d.bytes, total: d.total };
  if (JSON.stringify(next) === JSON.stringify(progress)) return;
  progress = next;
  emit();
}

/*
 * Asked every second while something is coming in, every few seconds
 * otherwise, and only while a page is looking (`useDownloads` keeps it going).
 */
let watchers = 0;
let timer: number | undefined;
let resumed = false;
async function tick() {
  await call('/dl/status');
  await sweep();
  // A download the app was closed in the middle of picks up where it stopped, once per run.
  if (!resumed) {
    resumed = true;
    for (const [key, p] of Object.entries(progress)) {
      if (p.state === 'paused' && items[key]) void call(`/dl/resume?k=${encodeURIComponent(key)}`);
    }
  }
  const busy = Object.values(progress).some((p) => p.state === 'downloading');
  if (watchers > 0) timer = window.setTimeout(() => void tick(), busy ? 1000 : 4000);
  else timer = undefined;
}
function watch(): () => void {
  watchers += 1;
  if (timer === undefined) void tick();
  return () => {
    watchers -= 1;
  };
}

// ---------------------------------------------------------------------------
// Start, cancel, delete
// ---------------------------------------------------------------------------

/** The poster as a small data: URL, so the Downloads page shows it offline. */
async function keepPoster(url: string | undefined): Promise<string | undefined> {
  if (!url) return undefined;
  try {
    const blob = await (await fetch(url)).blob();
    return await new Promise((resolve) => {
      const reader = new FileReader();
      reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : undefined);
      reader.onerror = () => resolve(undefined);
      reader.readAsDataURL(blob);
    });
  } catch {
    return undefined;
  }
}

export async function startDownload(
  meta: Omit<TvDownload, 'poster' | 'at'> & { posterUrl?: string },
  file: { cdn: string; referer?: string; hls?: boolean },
): Promise<void> {
  const { posterUrl, ...rest } = meta;
  if (gone.includes(meta.key)) writeGone(gone.filter((k) => k !== meta.key));
  write({ ...items, [meta.key]: { ...rest, at: Date.now() } });
  progress = { ...progress, [meta.key]: { state: 'downloading', bytes: 0, total: meta.bytes } };
  emit();
  const query = new URLSearchParams({ k: meta.key, u: file.cdn, r: file.referer ?? '', ...(file.hls ? { hls: '1' } : {}) });
  await call(`/dl/start?${query}`);
  if (timer === undefined) void tick();
  const poster = await keepPoster(posterUrl);
  if (poster && items[meta.key]) write({ ...items, [meta.key]: { ...items[meta.key]!, poster } });
}

/** Stops a download and removes it, list and file. */
export async function cancelDownload(key: string): Promise<void> {
  await deleteDownload(key);
}

/** Removes a download from the list now, and from the phone's storage as soon as the phone answers. */
export async function deleteDownload(key: string): Promise<void> {
  const next = { ...items };
  delete next[key];
  if (!gone.includes(key)) writeGone([...gone, key]);
  write(next);
  const { [key]: _dropped, ...rest } = progress;
  progress = rest;
  emit();
  if (await call(`/dl/delete?k=${encodeURIComponent(key)}`)) {
    if (!progress[key]) writeGone(gone.filter((k) => k !== key));
  }
  if (timer === undefined) void tick();
}

export async function retryDownload(key: string): Promise<void> {
  await call(`/dl/resume?k=${encodeURIComponent(key)}`);
}

// ---------------------------------------------------------------------------
// Hooks
// ---------------------------------------------------------------------------

function subscribe(fn: () => void) {
  listeners.add(fn);
  const stop = watch();
  return () => {
    listeners.delete(fn);
    stop();
  };
}

export interface DownloadRow extends TvDownload {
  progress: DownloadProgress | undefined;
}

let rows: DownloadRow[] = [];
let rowsFrom: [typeof items, typeof progress] | undefined;
function snapshot(): DownloadRow[] {
  if (!rowsFrom || rowsFrom[0] !== items || rowsFrom[1] !== progress) {
    rowsFrom = [items, progress];
    rows = Object.values(items)
      .map((d) => ({ ...d, progress: progress[d.key] }))
      .sort((a, b) => b.at - a.at);
  }
  return rows;
}

/** Every download, newest first, with what the phone says about each. */
export function useTvDownloads(): DownloadRow[] {
  return useSyncExternalStore(subscribe, snapshot);
}

/** One download, for the player's button. */
export function useDownload(key: string | undefined): DownloadRow | undefined {
  const all = useTvDownloads();
  return key ? all.find((d) => d.key === key) : undefined;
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
