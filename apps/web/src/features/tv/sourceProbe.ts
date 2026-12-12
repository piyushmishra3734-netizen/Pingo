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
}

const FRAMEXTV_API = 'https://api.framextv.tech';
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
}

/**
 * The provider's subtitle files, one per language.
 *
 * Giant alone returned 238 of them for one film, 35 of them English. One per
 * language, English and Hindi first, is a list a person can read.
 */
export function pickSubtitles(raw: ApiSubtitle[] | undefined): SubtitleOption[] {
  const seen = new Map<string, SubtitleOption>();
  for (const sub of raw ?? []) {
    if (!sub.url || (sub.format && sub.format !== 'vtt')) continue;
    const name = (sub.language || sub.label || sub.lang || '').replace(/^Subtitles\s*[•·-]\s*/i, '').replace(/\s*\(\d+\)$/, '').trim();
    if (!name || seen.has(name.toLowerCase())) continue;
    seen.set(name.toLowerCase(), { url: sub.url, label: name });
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
export async function probeResolver(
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
    const response = await fetch(`${FRAMEXTV_API}/api/stream?${query}`, {
      headers: { accept: 'application/json' },
      signal,
    });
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

  for (const candidate of candidates) {
    if (playableUrls.length >= 3) break;
    const playlistUrl = candidate.url;

    const text = await withTimeout(async (signal) => {
      const response = await fetch(playlistUrl, { signal });
      if (!response.ok) return null;
      return await response.text();
    }, PROBE_TIMEOUT_MS);

    // Not a playlist, or a playlist of pictures: the two shapes of "it answers
    // but there is nothing to watch".
    if (!text || !/#EXTM3U/i.test(text)) continue;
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
    if (segment) {
      const verdict = await withTimeout(async (signal) => {
        const response = await fetch(segment, {
          headers: { range: 'bytes=0-1023' },
          signal,
        });
        if (!(response.ok || response.status === 206)) return 'gone' as const;
        // Read only the first bytes: a host that ignores Range would send it all.
        const reader = response.body?.getReader();
        if (!reader) return 'video' as const;
        const { value } = await reader.read();
        void reader.cancel().catch(() => undefined);
        return value && bytesArePicture(value) ? ('picture' as const) : ('video' as const);
      }, SEGMENT_TIMEOUT_MS);
      if (verdict === 'gone' || verdict === 'picture') continue;
      // Too slow to tell: names that say pictures are trusted, anything else is not blamed.
      if (verdict === null && looksLikeImages) continue;
    } else if (looksLikeImages) {
      continue;
    }

    if (!playableUrls.length) {
      firstQuality = candidate.quality;
      firstAudio = (candidate.audioTracks ?? [])
        .map((track) => track.label || track.language || '')
        .filter(Boolean);
    }
    playableUrls.push(playlistUrl);
    entries.push({
      url: playlistUrl,
      label: candidate.server ?? `Stream ${entries.length + 1}`,
      ...(candidate.quality ? { quality: candidate.quality } : {}),
      audio: (candidate.audioTracks ?? []).map((track) => track.label || track.language || '').filter(Boolean),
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
    subtitles: pickSubtitles(result.subtitles),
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
export async function probeHindiSource(
  tmdbId: number | string,
  type: MediaType,
  season: number,
  episode: number,
  want: AudioPreference = 'hi',
  originalLanguage?: string,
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

  type Answer = { sources?: { name?: string; url?: string; type?: string; format?: string; quality?: string; subject?: string }[] };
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
  if (source.subject && !dubFits(dub, want)) return { id: 'moviebox-hindi', status: 'empty', ms: Date.now() - started };
  const language = (dub && LANGUAGE_NAMES[dub]) || (want === 'en' ? 'English' : 'Hindi');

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
  }));

  return {
    id: 'moviebox-hindi',
    status: 'ready',
    url: source.url,
    urls: sources.map((entry) => entry.url!),
    entries,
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
