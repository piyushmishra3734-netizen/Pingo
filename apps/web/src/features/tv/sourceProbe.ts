import { ensureMovieBoxProxy, restartMovieBoxProxy } from './native-proxy.js';
import type { MediaType } from './types.js';

/**
 * Asking every source at once instead of one after another.
 *
 * The old behaviour was a queue: try a source, wait, decide it did not work,
 * try the next. On a title whose first four sources are empty that is a minute
 * of black screen before anything happens.
 *
 * This does the opposite. Every source is asked in parallel, on the viewer's own
 * device and connection, and the answers are ranked. The player opens on the
 * best one that answered and the rest are there to switch to. Nothing is tried
 * twice.
 *
 * Two kinds of answer:
 *
 *   - Resolver sources answer with a playlist. That is proof: the source has
 *     this exact episode, and the playlist says what audio it carries.
 *   - Iframe sources cannot be read cross-origin, so the most that can be
 *     learned is whether the host answers at all. They are marked `reachable`,
 *     which is weaker than `ready` and ranked below it.
 */

export type ProbeStatus = 'pending' | 'ready' | 'reachable' | 'empty' | 'down';

export interface SourceProbe {
  id: string;
  status: ProbeStatus;
  /** Playlist, for resolver sources that answered. */
  url?: string;
  /**
   * Every playable playlist this provider offered, best first.
   *
   * A provider is not one stream. Bowler returned seven playable entries for a
   * single film; taking only `sources[0]` threw six working streams away and
   * left the player with nothing when that one host hiccuped.
   */
  urls?: string[];
  /** The same entries as `urls`, with a name, quality and audio each. */
  entries?: StreamEntry[];
  /** Subtitle files the provider offered, one per language. */
  subtitles?: SubtitleOption[];
  quality?: string;
  /** Audio track labels the playlist carries, e.g. ['English', 'Hindi']. */
  audio?: string[];
  /** How long the source took to answer, in ms. Lower is better. */
  ms?: number;
  /**
   * An embed page to show instead of a stream.
   *
   * The Hindi source falls back to EmbedMaster when MovieBox has no dub, and an
   * embed is a page, not a playlist: the player opens a frame for it.
   */
  embedUrl?: string;
  /** What the stream is: a playlist, or a plain file the browser plays itself. */
  format?: 'hls' | 'mp4';
  /** MovieBox: the other languages this title has, each its own files (see `MovieDub`). */
  dubs?: MovieDub[];
}

/**
 * One language MovieBox has a title in. MovieBox does not put several audio
 * tracks in one file: "Hindi dub" and "Original Audio" are separate titles
 * with separate files, so choosing one plays (or downloads) that title.
 */
export interface MovieDub {
  id: string;
  path: string;
  lang: string;
  name: string;
  current: boolean;
}

const FRAMEXTV_API = 'https://edge2.framextv.app';

/**
 * The Cloudflare worker that asks FrameXTV for us (see `workers/tv`).
 *
 * FrameXTV moved its API to edge1/edge2.framextv.app; the embed page
 * (framextv.app/embed/...) calls it and gets direct HLS streams. It refuses the
 * Pingo origin and answers a bumper unless the request carries browser fetch
 * metadata (`sec-fetch-mode: cors`). A browser cannot hide its Origin, so the
 * API, its playlists and its segments go through the worker, which asks with
 * the headers FrameXTV wants.
 */
const FRAMEXTV_PROXY = 'https://pingo-tv.dubesminecraft.workers.dev';

/** Hosts whose answers depend on the Origin; everything else is fetched directly. */
function needsProxy(url: string): boolean {
  return /^https:\/\/(api\.framextv\.(tech|fun|xyz|pro|cc)|edge[12]\.framextv\.(fun|app)|lola\.hybrows\.workers\.dev)\//i.test(url);
}

function framextvProxy(url: string): string {
  return `${FRAMEXTV_PROXY}/fx?u=${encodeURIComponent(url)}`;
}

/**
 * FrameXTV allows `http://localhost` and `http://127.0.0.1` as origins, and the
 * browser sends the fetch metadata itself. Local dev can therefore ask directly;
 * everything else (pingochat.pages.dev, the phone's https://localhost) needs the
 * worker.
 */
function canAskDirectly(): boolean {
  try {
    return location.protocol === 'http:' && (location.hostname === 'localhost' || location.hostname === '127.0.0.1');
  } catch {
    return false;
  }
}

/*
 * Asking a source API from this device's own local server.
 *
 * FrameXTV's API answers only a list of sites: localhost (the phone app's
 * page is https://localhost) and its own, not pingochat.pages.dev, which is
 * what the desktop app and the browser load. The desktop's local server (the
 * one MovieBox uses) has `/source`, which makes the ask from the computer
 * itself; older desktop builds and the phone do not, and ask directly.
 */
type SourceRelay = { base: string; fx: boolean };
let localSourceBase: Promise<SourceRelay | null> | null = null;
function sourceRelay(): Promise<SourceRelay | null> {
  const port =
    typeof window === 'undefined'
      ? undefined
      : (window as unknown as { pingoDesktop?: { movieboxPort?: number } }).pingoDesktop?.movieboxPort;
  if (!port) return Promise.resolve(null);
  if (!localSourceBase) {
    const base = `http://127.0.0.1:${port}`;
    localSourceBase = fetch(`${base}/health`)
      .then(async (r) => {
        if (!r.ok) return null;
        const health = (await r.json()) as { source?: boolean; fx?: boolean };
        return health.source ? { base, fx: health.fx === true } : null;
      })
      .catch(() => {
        localSourceBase = null;
        return null;
      });
  }
  return localSourceBase;
}

/** The local proxy's FrameXTV route, when this build has one. */
async function localFxBase(): Promise<string | null> {
  const relay = await sourceRelay();
  return relay?.fx ? relay.base : null;
}

/** A FrameXTV URL on the local proxy when it has `/fx`, else on the worker. */
function fxUrl(localBase: string | null, url: string): string {
  return localBase ? `${localBase}/fx?u=${encodeURIComponent(url)}` : framextvProxy(url);
}

/**
 * A source API's answer.
 *
 * The device's own proxy is the fastest path and keeps the film on the device;
 * the worker is the fallback for the website and for older native builds that
 * do not have `/fx` yet.
 */
async function sourceFetch(url: string, signal: AbortSignal): Promise<Response> {
  const local = await localFxBase();
  if (local) return fetch(`${local}/fx?u=${encodeURIComponent(url)}`, { signal });
  if (needsProxy(url) && !canAskDirectly()) return fetch(framextvProxy(url), { signal });
  return fetch(url, { headers: { accept: 'application/json' }, signal });
}
/**
 * How long one provider gets, start to finish.
 *
 * Some of them answer in 1.5s and some need 11s because their source list has to
 * be walked — and at 9s those slow ones timed out and were reported as empty,
 * which is how a working provider looked dead.
 */
const PROBE_TIMEOUT_MS = 18000;

/** The last-segment sanity check must not be what fails a provider. */
const SEGMENT_TIMEOUT_MS = 6000;

/** A host that cannot be reached at all; used for iframe sources. */
const REACH_TIMEOUT_MS = 5000;

async function withTimeout<T>(work: (signal: AbortSignal) => Promise<T>, ms: number): Promise<T | null> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ms);
  try {
    return await work(controller.signal);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * A playlist whose segments are images is not a film.
 *
 * Several of these servers answer with a perfectly valid m3u8 whose segments
 * are `.jpg` files, thousands of them — a slideshow, not video. It looks like a
 * working source to every check that only asks "did the URL answer": the
 * playlist is 200, the content type is right, the segments exist. The player
 * then spins, retries, and restarts from the beginning, which is the load loop
 * that was reported as a player bug.
 *
 * This only reads the names, so it is a hint and never a verdict: some hosts
 * (Giant) name real MPEG-TS video segments `.jpg`. The first segment's own
 * bytes decide, see {@link bytesArePicture}.
 */
export function playlistIsImages(text: string): boolean {
  const segments = [...text.matchAll(/^https?:\/\/\S+$/gim)].map((match) => match[0]);
  if (!segments.length) return false;
  const imagey = segments.filter((url) => /\.(jpe?g|png|webp|gif)(\?|$)/i.test(url)).length;
  return imagey / segments.length > 0.8;
}

/** Total running time of a media playlist, in seconds. A master playlist has none: 0. */
export function playlistSeconds(text: string): number {
  return [...text.matchAll(/#EXTINF:([\d.]+)/g)].reduce((sum, match) => sum + Number(match[1] ?? 0), 0);
}

/** Shorter than this is a trailer or a preview, not a film. */
const MIN_FILM_SECONDS = 25 * 60;

/** JPEG, PNG, GIF or WebP file signature: a picture, whatever the URL says. */
export function bytesArePicture(b: Uint8Array): boolean {
  if (b.length < 4) return false;
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return true;
  if (b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47) return true;
  if (b[0] === 0x47 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x38) return true;
  return b.length >= 12 && b[0] === 0x52 && b[1] === 0x49 && b[2] === 0x46 && b[3] === 0x46 && b[8] === 0x57 && b[9] === 0x45 && b[10] === 0x42 && b[11] === 0x50;
}

const ISO_LANGUAGES: Record<string, string> = {
  hin: 'Hindi', eng: 'English', tam: 'Tamil', tel: 'Telugu', mal: 'Malayalam', kan: 'Kannada',
  ben: 'Bengali', mar: 'Marathi', pan: 'Punjabi', kor: 'Korean', jpn: 'Japanese', spa: 'Spanish',
  fre: 'French', fra: 'French', ger: 'German', deu: 'German', urd: 'Urdu', guj: 'Gujarati',
};

/** The two-letter codes a master playlist's `#EXT-X-MEDIA` uses. */
const LANGUAGE_CODES: Record<string, string> = {
  en: 'English', hi: 'Hindi', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', kn: 'Kannada',
  bn: 'Bengali', mr: 'Marathi', pa: 'Punjabi', ko: 'Korean', ja: 'Japanese', es: 'Spanish',
  fr: 'French', de: 'German', ur: 'Urdu', gu: 'Gujarati',
};

/**
 * The audio languages a master playlist names, e.g. ['English', 'Hindi'].
 *
 * A provider can carry Hindi as a separate audio rendition
 * (`#EXT-X-MEDIA:TYPE=AUDIO,LANGUAGE="hi"`) while the API's `audioTracks` is
 * empty and the first segment's PMT only has the default track. Polaris's
 * Inception is that shape: the API says nothing, the master playlist says en+hi.
 */
export function playlistAudioLanguages(text: string): string[] {
  const languages: string[] = [];
  for (const line of text.split('\n')) {
    if (!/^#EXT-X-MEDIA:/i.test(line) || !/TYPE=AUDIO/i.test(line)) continue;
    const match = line.match(/LANGUAGE="([^"]+)"/i) ?? line.match(/NAME="([^"]+)"/i);
    const code = match?.[1]?.trim();
    if (!code) continue;
    const label = LANGUAGE_CODES[code.toLowerCase()] ?? code;
    if (!languages.includes(label)) languages.push(label);
  }
  return languages;
}

/**
 * The languages of the audio streams in a transport stream, in the order the
 * file lists them, read from its program table (the first packets of a
 * segment). The player can switch to any track the file carries, so this is
 * what the viewer can hear, not only the first stream.
 */
export function tsAudioLanguages(b: Uint8Array): string[] {
  let pmtPid = -1;
  for (let i = 0; i + 188 <= b.length; i += 188) {
    if (b[i] !== 0x47 || !(b[i + 1]! & 0x40)) continue;
    const pid = ((b[i + 1]! & 0x1f) << 8) | b[i + 2]!;
    let p = i + 4;
    if (b[i + 3]! & 0x20) p += 1 + b[i + 4]!;
    p += 1 + b[p]!;
    if (pid === 0) {
      pmtPid = ((b[p + 10]! & 0x1f) << 8) | b[p + 11]!;
      continue;
    }
    if (pid !== pmtPid) continue;
    const end = Math.min(i + 188, p + 3 + (((b[p + 1]! & 0x0f) << 8) | b[p + 2]!) - 4);
    let q = p + 12 + (((b[p + 10]! & 0x0f) << 8) | b[p + 11]!);
    const languages: string[] = [];
    while (q + 5 <= end) {
      const type = b[q]!;
      const infoLength = ((b[q + 3]! & 0x0f) << 8) | b[q + 4]!;
      // AAC, MP3, AC-3, E-AC-3: the audio stream types a player meets here.
      if ([0x03, 0x04, 0x0f, 0x11, 0x81, 0x87].includes(type)) {
        let d = q + 5;
        let code = '';
        while (d + 2 <= q + 5 + infoLength) {
          if (b[d] === 0x0a && d + 5 <= end) code = String.fromCharCode(b[d + 2]!, b[d + 3]!, b[d + 4]!);
          d += 2 + b[d + 1]!;
        }
        languages.push(ISO_LANGUAGES[code.toLowerCase()] ?? code);
      }
      q += 5 + infoLength;
    }
    return languages;
  }
  return [];
}

/**
 * Whether this source carries the viewer's language.
 *
 * The player switches to the matching audio track when the file has one, so a
 * Hindi track second in the list is still heard. Checking only the first track
 * hid every multi-audio source from the Hindi ranking.
 */
export function playsLanguage(probe: Pick<SourceProbe, 'audio'>, preference: 'hi' | 'en'): boolean {
  const wanted = preference === 'hi' ? /hindi|hin\b/i : /english|eng\b|original/i;
  return (probe.audio ?? []).some((label) => wanted.test(label));
}

/**
 * Does this playlist contain a variant the browser can actually decode?
 *
 * A playlist URL that answers 200 is not a stream that plays. Several of these
 * servers publish 4K variants in HEVC (`hvc1`/`hev1`), which Chrome on Windows
 * has no decoder for — the element reports MEDIA_ERR_SRC_NOT_SUPPORTED (code 4)
 * and the viewer gets a black rectangle that looked like a working source in
 * every check before this one.
 *
 * H.264 (`avc1`) is the codec every browser here can play, so a playlist with at
 * least one `avc1` variant is playable; one with only HEVC is not.
 */
export function playlistIsPlayable(text: string): boolean {
  const codecLists = [...text.matchAll(/CODECS="([^"]+)"/gi)].map((match) => (match[1] ?? '').toLowerCase());
  if (!codecLists.length) return true; // a media playlist, not a master: let the player try
  return codecLists.some((list) => list.includes('avc1'));
}

/** The first segment URL in a media playlist, or the first variant in a master. */
function firstMediaUrl(text: string): string | null {
  const lines = text.split('\n').map((line) => line.trim()).filter(Boolean);
  const segment = lines.find((line) => line.startsWith('http') && !line.startsWith('#'));
  return segment ?? null;
}

type ApiSource = {
  url?: string;
  quality?: string;
  audioTracks?: { label?: string; language?: string }[];
  /** The server's own name, e.g. "Bowler XVIII (Citadel)". */
  server?: string;
};

type ApiSubtitle = { url?: string; label?: string; language?: string; lang?: string; format?: string };

/** One subtitle file the viewer can switch on. */
export interface SubtitleOption {
  url: string;
  label: string;
}

/** One playable stream a provider offered, with what the viewer would want to know about it. */
export interface StreamEntry {
  url: string;
  label: string;
  quality?: string;
  audio: string[];
  /** MovieBox: the file's size in bytes, and the CDN address and Referer a download needs. */
  size?: number;
  cdn?: string;
  referer?: string;
}

/**
 * The provider's subtitle files, one per language.
 *
 * Giant alone returned 238 of them for one film, 35 of them English. One per
 * language, English and Hindi first, is a list a person can read.
 */
export function pickSubtitles(raw: ApiSubtitle[] | undefined, localBase?: string | null): SubtitleOption[] {
  const seen = new Map<string, SubtitleOption>();
  for (const sub of raw ?? []) {
    if (!sub.url || (sub.format && sub.format !== 'vtt')) continue;
    const name = (sub.language || sub.label || sub.lang || '').replace(/^Subtitles\s*[•·-]\s*/i, '').replace(/\s*\(\d+\)$/, '').trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.set(name.toLowerCase(), {
      url: needsProxy(sub.url) && !canAskDirectly() ? fxUrl(localBase ?? null, sub.url) : sub.url,
      label: name,
    });
  }
  const rank = (label: string) => (/^english/i.test(label) ? 0 : /^hindi/i.test(label) ? 1 : 2);
  return [...seen.values()].sort((a, b) => rank(a.label) - rank(b.label) || a.label.localeCompare(b.label)).slice(0, 30);
}

/**
 * Ask one resolver provider for this exact episode, and prove the answer.
 *
 * "Success" from the API is not the same as a stream. A provider can return
 * several sources and most of them can be worthless: one points at a JPEG
 * slideshow, another 404s, another is HEVC-only. So every source it offers is
 * walked, and the first one that is a real, decodable, reachable video playlist
 * is the one that counts.
 */
/**
 * A FrameXTV answer, kept for a few minutes (like MovieBox's, see
 * `probeHindiSource`): opening a film's page asks already (`prewarmResolvers`),
 * so the player finds it waiting. A question on its way is shared; only a
 * playable answer is kept.
 */
export function probeResolver(
  apiProvider: string,
  type: MediaType,
  id: number | string,
  season: number,
  episode: number,
): Promise<SourceProbe> {
  const key = `${apiProvider}:${type}:${id}:${type === 'tv' ? `${season}:${episode}` : '0:0'}`;
  const kept = resolverAnswers.get(key);
  if (kept && Date.now() - kept.at < RESOLVER_KEEP_MS) return kept.answer;
  const answer = askResolver(apiProvider, type, id, season, episode).then((probe) => {
    if (probe.status !== 'ready') resolverAnswers.delete(key);
    return probe;
  });
  resolverAnswers.set(key, { answer, at: Date.now() });
  return answer;
}

/** FrameXTV's playlist addresses carry an expiry well past this; it only has to cover "opened the page, then pressed play". */
const RESOLVER_KEEP_MS = 8 * 60_000;
const resolverAnswers = new Map<string, { answer: Promise<SourceProbe>; at: number }>();

/**
 * Gets a film ready on FrameXTV before the play button, the way
 * `prewarmMovieBox` does for MovieBox: each named server is asked now, and
 * with `bytes` the first few pieces of the first one that answers are fetched,
 * about 2-4 MB of the viewer's own data. The CDN lets them be cached
 * (max-age of months), so the player takes them from the browser's cache and
 * starts at once. Nothing goes through PINGO's servers. Never throws.
 */
export function prewarmResolvers(
  providers: readonly string[],
  type: MediaType,
  id: number,
  season = 1,
  episode = 1,
  options: { bytes?: boolean } = {},
): void {
  void (async () => {
    try {
      const answers = providers.map((p) => probeResolver(p, type, id, season, episode));
      if (!options.bytes) return;
      // The first in the list that answers playable is the one the player most likely opens.
      for (const answer of answers) {
        const probe = await answer;
        if (probe.status !== 'ready' || !probe.url) continue;
        const read = (url: string) => withTimeout(async (signal) => (await fetch(url, { signal })).text(), PROBE_TIMEOUT_MS);
        const entries = (text: string) => text.split('\n').map((line) => line.trim()).filter((line) => line && !line.startsWith('#'));
        let playlist = probe.url;
        let text = await read(playlist);
        if (!text) return;
        // A master playlist lists qualities, not pieces: warm the first (the one listed best).
        if (/#EXT-X-STREAM-INF/i.test(text)) {
          const variant = entries(text)[0];
          if (!variant) return;
          playlist = new URL(variant, playlist).href;
          text = await read(playlist);
          if (!text) return;
        }
        for (const piece of entries(text).slice(0, WARM_PIECES)) {
          await fetch(new URL(piece, playlist).href).then((r) => r.arrayBuffer()).catch(() => undefined);
        }
        return;
      }
    } catch {
      // A head start, not a promise: the player asks again if this did not work.
    }
  })();
}

/**
 * The FrameXTV servers worth asking ahead, per kind: the ones the player
 * tries first. Chorus and Polaris are the ones that have carried Hindi; Vega
 * and Cobalt are the next most reliable.
 */
export const WARM_RESOLVERS: Record<MediaType, readonly string[]> = {
  movie: ['chorus', 'vega', 'cobalt'],
  tv: ['chorus', 'vega', 'cobalt'],
};

/** Fetching pieces ahead costs the viewer data: not on mobile data, not when they asked to save it. */
export function canWarmBytes(): boolean {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; type?: string } }).connection;
  return !connection?.saveData && connection?.type !== 'cellular';
}

/** Pieces fetched ahead: Giant's run 3-7 s and ~0.5 MB each, so this is the first ~25 s. */
const WARM_PIECES = 5;

async function askResolver(
  apiProvider: string,
  type: MediaType,
  id: number | string,
  season: number,
  episode: number,
): Promise<SourceProbe> {
  const started = Date.now();
  const query = new URLSearchParams({ type, id: String(id), provider: apiProvider });
  if (type === 'tv') {
    query.set('season', String(season));
    query.set('episode', String(episode));
  }

  const result = await withTimeout(async (signal) => {
    const response = await sourceFetch(`${FRAMEXTV_API}/api/stream?${query}`, signal);
    if (!response.ok) return null;
    return (await response.json()) as { success?: boolean; sources?: ApiSource[]; subtitles?: ApiSubtitle[] };
  }, PROBE_TIMEOUT_MS);

  const candidates = (result?.sources ?? []).filter((source): source is ApiSource & { url: string } =>
    Boolean(source.url),
  );

  if (!result?.success || !candidates.length) {
    return { id: apiProvider, status: 'empty', ms: Date.now() - started };
  }

  /*
   * Walk the entries and keep the playable ones.
   *
   * Capped at three: each entry costs a playlist fetch plus a segment check, and
   * a provider with seven of them would spend the whole probe budget going
   * deeper instead of letting the player start.
   */
  const playableUrls: string[] = [];
  const entries: StreamEntry[] = [];
  let firstQuality: string | undefined;
  let firstAudio: string[] = [];
  const local = await localFxBase();

  for (const candidate of candidates) {
    if (playableUrls.length >= 3) break;
    const playlistUrl = needsProxy(candidate.url) && !canAskDirectly() ? fxUrl(local, candidate.url) : candidate.url;

    const text = await withTimeout(async (signal) => {
      const response = await fetch(playlistUrl, { signal });
      if (!response.ok) return null;
      return await response.text();
    }, PROBE_TIMEOUT_MS);

    // Not a playlist, or a playlist of pictures: the two shapes of "it answers
    // but there is nothing to watch".
    if (!text || !/#EXTM3U/i.test(text)) continue;
    // FrameXTV's bumper is a real 15-second video; it is not the title.
    if (/bumper/i.test(playlistUrl) || /bumper/i.test(text)) continue;
    const looksLikeImages = playlistIsImages(text);
    if (!playlistIsPlayable(text)) continue;

    /*
     * A preview is real video and passes every check above, which is what makes
     * it dangerous: Giant answers some films with a ten minute `index_preview`
     * playlist, the player starts it, and the film ends ten minutes in. Named
     * as a preview, or a "film" that runs under 25 minutes, it is not the film.
     */
    if (/preview/i.test(playlistUrl)) continue;
    const runtime = playlistSeconds(text);
    if (type === 'movie' && runtime > 0 && runtime < MIN_FILM_SECONDS) continue;

    /*
     * The last lie a source can tell: a valid playlist whose segments are gone.
     *
     * Only a definite "no" disqualifies. A slow segment — these hosts serve
     * multi-megabyte parts with the wrong content type and take seconds — is
     * not evidence of a broken source, and treating a timeout as failure is how
     * working providers disappeared from the list.
     */
    const segment = firstMediaUrl(text);
    const segmentUrl = segment && needsProxy(segment) && !canAskDirectly() ? fxUrl(local, segment) : segment;
    const masterAudio = playlistAudioLanguages(text);
    let heardLanguages: string[] = [];
    if (segmentUrl) {
      const verdict = await withTimeout(async (signal) => {
        const response = await fetch(segmentUrl, {
          headers: { range: 'bytes=0-1023' },
          signal,
        });
        if (!(response.ok || response.status === 206)) return 'gone' as const;
        // Read only the first bytes: a host that ignores Range would send it all.
        const reader = response.body?.getReader();
        if (!reader) return 'video' as const;
        const { value } = await reader.read();
        void reader.cancel().catch(() => undefined);
        if (value && bytesArePicture(value)) return 'picture' as const;
        if (value) heardLanguages = tsAudioLanguages(value);
        return 'video' as const;
      }, SEGMENT_TIMEOUT_MS);
      if (verdict === 'gone' || verdict === 'picture') continue;
      // Too slow to tell: names that say pictures are trusted, anything else is not blamed.
      if (verdict === null && looksLikeImages) continue;
    } else if (looksLikeImages) {
      continue;
    }

    // The file's own audio beats the server's list: the API's audioTracks can
    // name a track the file does not carry (chorus's Inception lists Hindi but
    // the stream is English-only). Trust the PMT, then the master playlist's
    // audio renditions, and only then the API.
    const listed = (candidate.audioTracks ?? []).map((track) => track.label || track.language || '').filter(Boolean);
    const audio = heardLanguages.length > 0 ? heardLanguages : masterAudio.length > 0 ? masterAudio : listed;
    if (!playableUrls.length) {
      firstQuality = candidate.quality;
      firstAudio = audio;
    }
    playableUrls.push(playlistUrl);
    /*
     * A server named for one language whose file carries several: the name is
     * wrong about what plays. The tracks say it.
     */
    const tracks = Math.max(audio.length, (candidate.audioTracks ?? []).length);
    const server = candidate.server && tracks > 1 ? candidate.server.replace(/\s*\([^)]*\)\s*$/, '') : candidate.server;
    entries.push({
      url: playlistUrl,
      label: server ?? `Stream ${entries.length + 1}`,
      ...(candidate.quality ? { quality: candidate.quality } : {}),
      audio,
    });
  }

  if (!playableUrls.length) {
    return { id: apiProvider, status: 'empty', quality: candidates[0]?.quality, ms: Date.now() - started };
  }

  return {
    id: apiProvider,
    status: 'ready',
    url: playableUrls[0],
    urls: playableUrls,
    entries,
    subtitles: pickSubtitles(result.subtitles, local),
    quality: firstQuality,
    audio: firstAudio,
    ms: Date.now() - started,
  };
}

/**
 * Which dub a MovieBox title is, from the tag in its name: "Dangal [Hindi]",
 * "Leo [Tamil]", "Inception" (no tag: the film's own language).
 */
const DUBS: Record<string, string> = {
  hindi: 'hi',
  english: 'en',
  tamil: 'ta',
  telugu: 'te',
  malayalam: 'ml',
  kannada: 'kn',
  bengali: 'bn',
  bangla: 'bn',
  marathi: 'mr',
  punjabi: 'pa',
  gujarati: 'gu',
  urdu: 'ur',
  korean: 'ko',
  japanese: 'ja',
  chinese: 'zh',
  spanish: 'es',
  french: 'fr',
  indonesian: 'id',
  arabic: 'ar',
};
const LANGUAGE_NAMES: Record<string, string> = { hi: 'Hindi', en: 'English', ta: 'Tamil', te: 'Telugu', ml: 'Malayalam', kn: 'Kannada', bn: 'Bengali', mr: 'Marathi', pa: 'Punjabi', ko: 'Korean', ja: 'Japanese' };

export function dubOf(subject: string, originalLanguage?: string): string | undefined {
  const tags = [...subject.matchAll(/\[([^\]]+)\]/g)].map((m) => m[1]!.toLowerCase());
  for (const tag of tags) {
    for (const [word, code] of Object.entries(DUBS)) if (tag.includes(word)) return code;
  }
  // No tag: the title in its own language.
  return originalLanguage || undefined;
}

/** Whether a dub is what the viewer asked for. "any" takes anything that plays. */
export function dubFits(dub: string | undefined, want: AudioPreference): boolean {
  if (want === 'any') return true;
  return dub === want;
}

/** Where the MovieBox proxy is: the desktop app's, or the phone's (started and waited for). */
async function movieBoxBase(): Promise<string | null> {
  const desktop = (window as unknown as { pingoDesktop?: { movieboxPort?: number } }).pingoDesktop;
  if (desktop?.movieboxPort) return `http://127.0.0.1:${desktop.movieboxPort}`;
  const port = await Promise.race([
    ensureMovieBoxProxy(),
    new Promise<null>((resolve) => setTimeout(() => resolve(null), 6000)),
  ]);
  return port ? `http://127.0.0.1:${port}` : null;
}

/**
 * The Hindi source: a TMDB id in, a dubbed stream out, in the language the
 * viewer chose.
 *
 * It runs only where a proxy runs on the viewer's own machine (the desktop app,
 * the Android and iOS shells), because the CDN behind MovieBox refuses
 * datacenter ranges. In a browser there is no proxy and it reports empty, which
 * keeps a film's bytes off Supabase entirely.
 *
 * The proxy is asked for `lang` (newer builds pick by it), and the answer is
 * checked here as well: MovieBox carries the same film as "[Hindi]", "[Tamil]",
 * "[Telugu]" and so on, and an older proxy could hand back a dub the viewer
 * did not ask for under the name "Hindi Dub". That answer is not used.
 */
export function probeHindiSource(
  tmdbId: number | string,
  type: MediaType,
  season: number,
  episode: number,
  want: AudioPreference = 'hi',
  originalLanguage?: string,
  /** A language picked in the player's Audio menu: that exact MovieBox title. */
  pin?: MovieDub,
): Promise<SourceProbe> {
  /*
   * Asked once and kept for a few minutes. Opening a film's page asks already
   * (`prewarmMovieBox`), so the player finds the answer waiting instead of
   * spending two to four seconds on a search, a lookup and a stream check
   * after the play button. A question still on its way is shared, not asked
   * twice. Only a found stream is kept: "nothing" is asked again next time.
   */
  const key = `${type}:${tmdbId}:${type === 'tv' ? `${season}:${episode}` : '0:0'}:${want}:${originalLanguage ?? ''}:${pin?.id ?? ''}`;
  const kept = hindiAnswers.get(key);
  if (kept && Date.now() - kept.at < HINDI_KEEP_MS) return kept.answer;
  const answer = askHindiSource(tmdbId, type, season, episode, want, originalLanguage, pin).then((probe) => {
    if (probe.status === 'empty') hindiAnswers.delete(key);
    return probe;
  });
  hindiAnswers.set(key, { answer, at: Date.now() });
  return answer;
}

/** A stream address MovieBox signs lasts well past this; the window just has to cover "opened the page, then pressed play". */
const HINDI_KEEP_MS = 8 * 60_000;
const hindiAnswers = new Map<string, { answer: Promise<SourceProbe>; at: number }>();

function audioChoice(): AudioPreference {
  try {
    const saved = localStorage.getItem('pingo:tvAudio');
    if (saved === 'hi' || saved === 'en' || saved === 'any') return saved;
  } catch {
    // The default.
  }
  return 'hi';
}

/** The proxies that fetch ahead (the phone's) say so when they start; see `native-proxy.ts`. */
const canWarm = () => Boolean((window as unknown as { pingoDesktop?: { movieboxWarm?: boolean } }).pingoDesktop?.movieboxWarm);

/**
 * Gets a film ready before the play button: its MovieBox stream found, and -
 * when `bytes` is set and the phone's proxy can - its first few megabytes on
 * the phone. Called when a film's page opens, and near the end of an episode
 * for the next one (answer only: fetching its bytes would take the proxy's
 * read-ahead off the episode still playing).
 *
 * Costs the viewer a small answer and, with `bytes`, about 4 MB of their own
 * data; nothing goes through PINGO's servers. Never throws, never waits.
 */
export function prewarmMovieBox(
  tmdbId: number,
  type: MediaType,
  season = 1,
  episode = 1,
  options: { bytes?: boolean; originalLanguage?: string } = {},
): void {
  void (async () => {
    try {
      const probe = await probeHindiSource(tmdbId, type, season, episode, audioChoice(), options.originalLanguage);
      if (!options.bytes || probe.status !== 'ready' || !probe.url || !canWarm()) return;
      const warm = probe.url.replace('/stream?', '/warm?');
      if (warm !== probe.url) await fetch(warm, { method: 'GET' }).catch(() => undefined);
    } catch {
      // A head start, not a promise: the player asks again if this did not work.
    }
  })();
}

async function askHindiSource(
  tmdbId: number | string,
  type: MediaType,
  season: number,
  episode: number,
  want: AudioPreference,
  originalLanguage?: string,
  pin?: MovieDub,
): Promise<SourceProbe> {
  const started = Date.now();
  let localBase = await movieBoxBase();
  if (!localBase) return { id: 'moviebox-hindi', status: 'empty', ms: Date.now() - started };

  const query = new URLSearchParams({
    tmdb_id: String(tmdbId),
    type,
    season: String(season),
    episode: String(episode),
    lang: want,
  });
  if (pin) {
    query.set('dub', pin.id);
    query.set('path', pin.path);
    query.set('dublang', pin.lang);
  }

  type Answer = {
    sources?: { name?: string; url?: string; type?: string; format?: string; quality?: string; subject?: string; size?: number; cdn?: string; referer?: string }[];
    dubs?: MovieDub[];
    captions?: { label?: string; url?: string }[];
  };
  let networkFailed = false;
  const ask = (base: string) =>
    withTimeout(async (signal) => {
      try {
        const response = await fetch(`${base}/?${query}`, { headers: { accept: 'application/json' }, signal });
        if (!response.ok) return null;
        return (await response.json()) as Answer;
      } catch (failed) {
        // The server is not there at all (closed while the app slept), not merely slow.
        if (!signal.aborted) networkFailed = true;
        throw failed;
      }
    }, PROBE_TIMEOUT_MS);

  let result = await ask(localBase);
  if (!result && networkFailed) {
    const port = await restartMovieBoxProxy();
    if (port) {
      localBase = `http://127.0.0.1:${port}`;
      result = await ask(localBase);
    }
  }

  const sources = (result?.sources ?? []).filter((entry) => Boolean(entry.url));
  const source = sources[0];
  if (!source?.url) return { id: 'moviebox-hindi', status: 'empty', ms: Date.now() - started };

  if (source.type === 'embed') {
    return { id: 'moviebox-hindi', status: 'reachable', embedUrl: source.url, ms: Date.now() - started };
  }

  // The dub it really is, by its name, and whether that is the one asked for.
  const dub = source.subject ? dubOf(source.subject, originalLanguage) : want === 'any' ? undefined : want;
  if (!pin && source.subject && !dubFits(dub, want)) return { id: 'moviebox-hindi', status: 'empty', ms: Date.now() - started };
  const language = pin?.name || (dub && LANGUAGE_NAMES[dub]) || (want === 'en' ? 'English' : 'Hindi');

  /*
   * Every quality the proxy offered, best first. The player's quality menu is
   * built from `entries`, so a film with 360p, 480p and 1080p shows all three
   * instead of silently pinning the highest.
   */
  const entries = sources.map((entry) => ({
    url: entry.url!,
    // The quality is the label: every entry is the same dub, and "480p" is
    // what the viewer is choosing between.
    label: entry.quality ?? (language === 'Hindi' ? 'Hindi Dub' : language),
    audio: [language],
    ...(entry.quality ? { quality: entry.quality } : {}),
    ...(entry.size ? { size: entry.size } : {}),
    ...(entry.cdn ? { cdn: entry.cdn } : {}),
    ...(entry.referer !== undefined ? { referer: entry.referer } : {}),
  }));
  const subtitles = (result?.captions ?? [])
    .filter((c): c is { label: string; url: string } => Boolean(c.url && c.label))
    .map((c) => ({ url: c.url, label: c.label }));
  const dubs = (result?.dubs ?? []).filter((d) => d && d.id && d.path);

  return {
    id: 'moviebox-hindi',
    status: 'ready',
    url: source.url,
    urls: sources.map((entry) => entry.url!),
    entries,
    ...(subtitles.length ? { subtitles } : {}),
    ...(dubs.length > 1 ? { dubs } : {}),
    audio: [language],
    ...(source.quality ? { quality: source.quality } : {}),
    format: source.format === 'mp4' ? 'mp4' : 'hls',
    ms: Date.now() - started,
  };
}

/**
 * The NetMirror source: a TMDB id in, a stream (or nothing) out.
 *
 * Same shape as the Hindi source — the work happens in a Supabase function,
 * which is where the TMDB secret and the signed player page live. NetMirror's
 * search index is MovieBox's, so a title has several rows; the function picks
 * the one whose `tm_id` equals the request, and only a real answer is returned.
 *
 * The URL it hands back is the function's own `kind=stream` proxy, because the
 * CDN behind NetMirror refuses a request without the player page's Referer.
 */
export async function probeNetMirrorSource(
  tmdbId: number | string,
  type: MediaType,
  season: number,
  episode: number,
): Promise<SourceProbe> {
  const started = Date.now();
  const env = (import.meta as unknown as { env?: Record<string, string | undefined> }).env ?? {};
  const base = env.VITE_SUPABASE_URL?.trim();
  if (!base) return { id: 'netmirror', status: 'empty', ms: 0 };

  const query = new URLSearchParams({
    tmdb_id: String(tmdbId),
    type,
    season: String(season),
    episode: String(episode),
  });

  const headers: Record<string, string> = { accept: 'application/json' };
  const anon = env.VITE_SUPABASE_ANON_KEY?.trim();
  if (anon) {
    headers.apikey = anon;
    headers.authorization = `Bearer ${anon}`;
  }

  const result = await withTimeout(async (signal) => {
    const response = await fetch(`${base.replace(/\/+$/, '')}/functions/v1/tv-netmirror?${query}`, { headers, signal });
    if (!response.ok) return null;
    return (await response.json()) as {
      sources?: { name?: string; url?: string; type?: string; format?: string; quality?: string }[];
    };
  }, PROBE_TIMEOUT_MS);

  const source = result?.sources?.[0];
  if (!source?.url) return { id: 'netmirror', status: 'empty', ms: Date.now() - started };

  if (source.type === 'embed') {
    return { id: 'netmirror', status: 'reachable', embedUrl: source.url, ms: Date.now() - started };
  }

  return {
    id: 'netmirror',
    status: 'ready',
    url: source.url,
    urls: [source.url],
    entries: [
      {
        url: source.url,
        label: source.name ?? 'NetMirror',
        audio: [],
        ...(source.quality ? { quality: source.quality } : {}),
      },
    ],
    ...(source.quality ? { quality: source.quality } : {}),
    format: source.format === 'mp4' ? 'mp4' : 'hls',
    ms: Date.now() - started,
  };
}

/**
 * Can the browser open a connection to this host at all?
 *
 * `no-cors` on purpose: any HTTP response resolves as an opaque one, so this
 * asks "did the host answer", not "what did it say". An iframe's contents stay
 * unreadable either way.
 */
export async function probeIframe(url: string): Promise<SourceProbe['status']> {
  const answered = await withTimeout(async (signal) => {
    await fetch(url, { mode: 'no-cors', referrerPolicy: 'no-referrer', signal });
    return true;
  }, REACH_TIMEOUT_MS);
  return answered ? 'reachable' : 'down';
}

/** Quality strings the resolver uses, turned into a number that can be compared. */
function qualityScore(quality?: string): number {
  if (!quality) return 0;
  const text = quality.toLowerCase();
  if (text.includes('4k') || text.includes('2160')) return 2160;
  const match = text.match(/(\d{3,4})p/);
  return match ? Number(match[1]) : 0;
}

export type AudioPreference = 'hi' | 'en' | 'any';

function languageScore(probe: SourceProbe, preference: AudioPreference): number {
  if (preference === 'any' || !probe.audio?.length) return 0;
  const wanted = preference === 'hi' ? /hindi|hin\b/i : /english|eng\b/i;
  // The player can switch to any track the file carries, not only the first.
  return probe.audio.some((label) => wanted.test(label)) ? 1000 : 0;
}

/**
 * Best first.
 *
 * A playlist that carries the viewer's language beats a playlist that does not;
 * a playlist beats a host that merely answers; a faster answer beats a slower
 * one; and quality breaks the remaining ties. The input order is the last
 * resort, so the hand-tuned `SOURCE_ORDER` still decides between equals.
 */
export function rankProbes(
  probes: SourceProbe[],
  order: readonly string[],
  preference: AudioPreference,
): SourceProbe[] {
  const position = new Map(order.map((id, index) => [id, index]));

  return [...probes].sort((a, b) => {
    const statusRank = (probe: SourceProbe) =>
      probe.status === 'ready' ? 3 : probe.status === 'reachable' ? 2 : probe.status === 'empty' ? 0 : -1;

    const byStatus = statusRank(b) - statusRank(a);
    if (byStatus !== 0) return byStatus;

    const byLanguage = languageScore(b, preference) - languageScore(a, preference);
    if (byLanguage !== 0) return byLanguage;

    const byQuality = qualityScore(b.quality) - qualityScore(a.quality);
    if (byQuality !== 0) return byQuality;

    const bySpeed = (a.ms ?? Number.MAX_SAFE_INTEGER) - (b.ms ?? Number.MAX_SAFE_INTEGER);
    if (bySpeed !== 0) return bySpeed;

    return (position.get(a.id) ?? 999) - (position.get(b.id) ?? 999);
  });
}
