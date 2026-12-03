import { NOTO_ANIMATED } from './noto-codes.js';

/**
 * Where the animations come from, and "download for offline".
 *
 * ## Ours first, Google as the fallback
 *
 * The animations live in our own R2 bucket behind the `pingo-emoji` Worker
 * (workers/emoji), so a big emoji in a chat does not tell Google who is
 * reading it. If that Worker cannot be reached, the same file is fetched from
 * Google's CDN, where it came from - an emoji that stops moving because one
 * host is down would be a worse failure than the request it saves.
 *
 * ## Download for offline
 *
 * The emoji picker offers the whole set as one download: 846 animations, 8.7MB
 * on the wire. It goes into the device's Cache Storage - on the phone app and
 * in a browser alike - under one cache, `pingo-emoji-pack`, keyed by each
 * animation's own URL. Every lookup checks there first, so once it is in, no
 * big emoji needs the network again. The browser is asked to keep it
 * (`navigator.storage.persist`), so it is not the first thing cleared when
 * space runs low.
 *
 * This is a different cache from the service worker's `pingo-emoji`, which only
 * keeps what was seen recently and lets old entries go. The pack is all or
 * nothing, and only the person removes it.
 */

/** The `pingo-emoji` Worker. Override with VITE_EMOJI_URL. */
export const EMOJI_BASE = (
  ((typeof import.meta.env === 'undefined' ? undefined : import.meta.env.VITE_EMOJI_URL) as string | undefined) ??
  'https://pingo-emoji.dubesminecraft.workers.dev'
).replace(/\/$/, '');

const PACK_CACHE = 'pingo-emoji-pack';
/** Bumped if the pack is ever rebuilt, so an old download is redone rather than trusted. */
const PACK_VERSION = 'noto-2026-12-03';
const MARK = 'pingo:emoji-pack';

/** How many animations the pack holds. */
export const PACK_COUNT = NOTO_ANIMATED.size;
/** What the download costs, said before anyone starts it. */
export const PACK_SIZE_LABEL = '8.7 MB';

export function ourUrl(code: string): string {
  return `${EMOJI_BASE}/noto/${code}.json`;
}

export function googleUrl(code: string): string {
  return `https://fonts.gstatic.com/s/e/notoemoji/latest/${code}/lottie.json`;
}

function cachesAvailable(): boolean {
  return typeof caches !== 'undefined';
}

/** True once the whole pack is on this device. */
export function packInstalled(): boolean {
  try {
    return localStorage.getItem(MARK) === PACK_VERSION;
  } catch {
    return false;
  }
}

/** The animation for one code, from the downloaded pack, or undefined. */
export async function fromPack(code: string): Promise<string | undefined> {
  if (!cachesAvailable() || !packInstalled()) return undefined;
  try {
    const cache = await caches.open(PACK_CACHE);
    const hit = await cache.match(ourUrl(code));
    return hit ? await hit.text() : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Download the pack and keep it on the device.
 *
 * Read as a stream, one line at a time, and each animation written into the
 * cache as it arrives: the unpacked set is 62MB, and holding that as one string
 * on a phone is how the tab gets killed. `onProgress` gets how many are in.
 */
export async function installPack(onProgress: (done: number, total: number) => void, signal?: AbortSignal): Promise<void> {
  if (!cachesAvailable()) throw new Error('This browser cannot keep files for offline use.');

  const response = await fetch(`${EMOJI_BASE}/noto/pack`, { signal, cache: 'no-store' });
  if (!response.ok || !response.body) throw new Error(`The download failed (${response.status}).`);

  const cache = await caches.open(PACK_CACHE);
  const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
  let buffered = '';
  let done = 0;

  const store = async (line: string) => {
    const tab = line.indexOf('\t');
    if (tab <= 0) return;
    const code = line.slice(0, tab);
    if (!NOTO_ANIMATED.has(code)) return;
    await cache.put(
      ourUrl(code),
      new Response(line.slice(tab + 1), { headers: { 'Content-Type': 'application/json' } }),
    );
    done += 1;
    onProgress(done, PACK_COUNT);
  };

  for (;;) {
    const { value, done: finished } = await reader.read();
    if (value) buffered += value;
    let newline = buffered.indexOf('\n');
    while (newline >= 0) {
      await store(buffered.slice(0, newline));
      buffered = buffered.slice(newline + 1);
      newline = buffered.indexOf('\n');
    }
    if (finished) break;
  }
  if (buffered) await store(buffered);

  // A cut-off download is not a download: say so, rather than mark it done.
  if (done < PACK_COUNT) throw new Error(`Only ${done} of ${PACK_COUNT} arrived. Try again.`);

  try {
    localStorage.setItem(MARK, PACK_VERSION);
  } catch {
    // Without the mark the cache is still there; it just is not trusted yet.
  }
  try {
    await navigator.storage?.persist?.();
  } catch {
    // Asking is all that can be done.
  }
}

/** Remove the pack from the device. Animations go back to coming over the network. */
export async function removePack(): Promise<void> {
  try {
    localStorage.removeItem(MARK);
  } catch {
    // Nothing to undo.
  }
  if (cachesAvailable()) await caches.delete(PACK_CACHE);
}
