/**
 * PINGO TV — the Hindi source.
 *
 * The lineup had no working Hindi source left: NHD, VidSrc.pk and ApiPlayer
 * were all dead, and the resolver's `giant` carries a Hindi track only on some
 * films. MovieBox is the replacement, and it is the one library here that
 * carries a Hindi dub as its own title — `3 Idiots [Hindi]`, `Dangal [Hindi]`,
 * `Breaking Bad [Hindi] S5`, `Panchayat [Hindi] S1-S5`.
 *
 * The flow, in the order it happens:
 *
 *   1. `tmdb_id` and `type` arrive from the player.
 *   2. TMDB is asked for the title (and the IMDb id, for the fallback).
 *   3. MovieBox is searched by that title, and the best Hindi match is picked —
 *      title first, then the Hindi marker, then the season range for a show.
 *   4. `/subject/play` is asked whether that exact episode has a stream. Only a
 *      real answer is returned; a title that merely exists is not a source.
 *   5. The stream is handed back as a URL on the `pingo-tv` worker, which is
 *      where the Referer the CDN demands can be set. See `workers/tv`.
 *
 * If MovieBox has nothing in Hindi, the answer is the embed the lineup already
 * trusts (EmbedMaster), marked `type: "embed"` so the player opens a frame
 * instead of a `<video>`.
 *
 * Response shape:
 *
 *   { "sources": [{ "name": "Hindi Dub", "url": "...", "type": "hls",
 *                   "format": "mp4", "quality": "480p" }] }
 *   { "sources": [{ "name": "EmbedMaster", "url": "...", "type": "embed" }] }
 *
 * Secrets:
 *   TMDB_TOKEN (or TMDB_API_KEY)  the same one `functions/tmdb` uses
 *   TV_PROXY_URL                  optional; the worker's origin
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, range',
  'Access-Control-Expose-Headers': 'content-length, content-range, accept-ranges',
  'Cache-Control': 'public, max-age=600, s-maxage=600',
};

const TMDB_BASE = 'https://api.themoviedb.org/3';
const MOVIEBOX_API = 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
const MOVIEBOX_HOST = 'moviebox.ph';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const CLIENT_INFO = '{"timezone":"Asia/Calcutta"}';

/**
 * Where the stream is proxied.
 *
 * It used to be the `pingo-tv` worker, and that could not work: MovieBox's CDN
 * answers **427 Forbidden** to Cloudflare's egress IPs, exactly as its API
 * answers 429. Supabase's network is not blocked, so the function proxies the
 * file itself. `TV_PROXY_URL` can still point somewhere else.
 *
 * When neither is set, the base is the request's own origin and path — which
 * is what makes the same file deployable to Deno Deploy, where the function is
 * served at `/` rather than under `/functions/v1/tv-hindi`.
 */
const PROXY_BASE = (Deno.env.get('TV_PROXY_URL') || '').replace(/\/+$/, '');

const json = (body: unknown, status = 200) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS_HEADERS, 'Content-Type': 'application/json' },
  });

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

interface TmdbDetails {
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  release_date?: string;
  first_air_date?: string;
  external_ids?: { imdb_id?: string | null };
}

/** The title to search MovieBox by, and the IMDb id the fallback can use. */
async function tmdbDetails(type: string, id: string, token: string): Promise<TmdbDetails | null> {
  const isJwt = token.length > 40;
  const url = new URL(`${TMDB_BASE}/${type}/${id}`);
  url.searchParams.set('append_to_response', 'external_ids');
  url.searchParams.set('language', 'en-US');
  if (!isJwt) url.searchParams.set('api_key', token);

  const response = await withTimeout(
    (signal) =>
      fetch(url.toString(), {
        headers: { accept: 'application/json', ...(isJwt ? { authorization: `Bearer ${token}` } : {}) },
        signal,
      }),
    12000,
  );
  if (!response?.ok) return null;
  return (await response.json()) as TmdbDetails;
}

/** MovieBox's guest token: issued to anyone who asks, kept for the request. */
async function guestToken(): Promise<string | null> {
  const response = await withTimeout(
    (signal) =>
      fetch(`${MOVIEBOX_API}/home?host=${MOVIEBOX_HOST}`, {
        headers: {
          'user-agent': UA,
          referer: `https://${MOVIEBOX_HOST}/`,
          origin: `https://${MOVIEBOX_HOST}`,
          'x-client-info': CLIENT_INFO,
          'x-request-lang': 'en',
          accept: 'application/json',
        },
        signal,
      }),
    12000,
  );
  if (!response?.ok) return null;

  const raw = response.headers.get('x-user');
  if (!raw) return null;
  try {
    return (JSON.parse(raw) as { token?: string }).token ?? null;
  } catch {
    return null;
  }
}

interface MovieBoxItem {
  subjectId?: string;
  subjectType?: number;
  title?: string;
  detailPath?: string;
  releaseDate?: string;
}

async function search(keyword: string, bearer: string): Promise<MovieBoxItem[]> {
  const response = await withTimeout(
    (signal) =>
      fetch(`${MOVIEBOX_API}/subject/search?host=${MOVIEBOX_HOST}`, {
        method: 'POST',
        headers: {
          'user-agent': UA,
          referer: `https://${MOVIEBOX_HOST}/`,
          origin: `https://${MOVIEBOX_HOST}`,
          'x-client-info': CLIENT_INFO,
          'x-request-lang': 'en',
          accept: 'application/json',
          'content-type': 'application/json',
          authorization: `Bearer ${bearer}`,
        },
        body: JSON.stringify({ keyword, page: 1, perPage: 20, subjectType: 0 }),
        signal,
      }),
    12000,
  );
  if (!response?.ok) return [];

  const body = (await response.json()) as { data?: { items?: MovieBoxItem[] } };
  return body.data?.items ?? [];
}

/** lowercase, brackets and season markers off, punctuation collapsed. */
function normalize(value: string): string {
  return value
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\bs\d+(\s*-\s*s\d+)?\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The season range a MovieBox title advertises, e.g. "S1-S5" -> [1, 5]. */
function seasonRange(title: string): [number, number] | null {
  const range = title.match(/\bS(\d+)\s*-\s*S(\d+)\b/i);
  if (range) return [Number(range[1]), Number(range[2])];
  const single = title.match(/\bS(\d+)\b/i);
  if (single) return [Number(single[1]), Number(single[1])];
  return null;
}

/** The four-digit year in a date, or 0. */
function yearOf(value?: string): number {
  const match = (value ?? '').match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : 0;
}

/**
 * How well a MovieBox title answers the one TMDB named.
 *
 * A title that does not match at all scores -1 and is dropped: playing the
 * wrong show is worse than playing nothing. The Hindi marker is worth more
 * than a loose title match, because the whole point of this source is the dub.
 *
 * The year is what stops a sequel from standing in for the film: `The Matrix`
 * (1999) is a prefix of `The Matrix Resurrections` (2021), and without this the
 * prefix match won and the wrong film played.
 */
function score(item: MovieBoxItem, title: string, type: string, season: number, year: number): number {
  const raw = item.title ?? '';
  const wanted = normalize(title);
  const candidate = normalize(raw);
  if (!wanted || !candidate) return -1;

  let value = 0;
  if (candidate === wanted) value += 100;
  else if (candidate.startsWith(wanted) || wanted.startsWith(candidate)) value += 60;
  else if (candidate.includes(wanted) || wanted.includes(candidate)) value += 30;
  else return -1;

  if (/hindi/i.test(raw)) value += 40;

  const itemYear = yearOf(item.releaseDate);
  if (year && itemYear) {
    const diff = Math.abs(year - itemYear);
    if (type === 'tv') {
      // A season-specific subject carries that season's air date, not the
      // show's first one, so a gap of a few years is normal and must not
      // disqualify it — `Breaking Bad [Hindi] S5` is dated 2012, not 2008.
      if (diff <= 1) value += 20;
      else if (diff <= 10) value += 5;
      else value -= 20;
    } else if (diff <= 1) {
      value += 20;
    } else if (diff <= 3) {
      value += 5;
    } else {
      value -= 60;
    }
  }

  if (type === 'tv') {
    const range = seasonRange(raw);
    if (range && season >= range[0] && season <= range[1]) value += 30;
    else if (range) value -= 20;
  }

  return value;
}

interface PlayCheck {
  resolution: string | null;
  duration: number | null;
  /** The signed MP4 the CDN serves, and the Referer it wants with it. */
  url: string;
  referer: string;
}

/** Does this exact episode have a stream? A title that exists is not a source. */
async function playCheck(sid: string, dp: string, se: number, ep: number, bearer: string): Promise<PlayCheck | null> {
  const domainResponse = await withTimeout(
    (signal) =>
      fetch(`${MOVIEBOX_API}/media-player/get-domain?host=${MOVIEBOX_HOST}`, {
        headers: {
          'user-agent': UA,
          referer: `https://${MOVIEBOX_HOST}/`,
          origin: `https://${MOVIEBOX_HOST}`,
          'x-client-info': CLIENT_INFO,
          'x-request-lang': 'en',
          accept: 'application/json',
          authorization: `Bearer ${bearer}`,
        },
        signal,
      }),
    10000,
  );

  const domain = domainResponse?.ok
    ? ((await domainResponse.json()) as { data?: string }).data || 'https://mzfi.me'
    : 'https://mzfi.me';
  const referer = `${domain.replace(/\/+$/, '')}/spa/videoPlayPage/movies/${dp}?id=${sid}&type=/movie/detail&detailSe=${se}&detailEp=${ep}&lang=en`;

  const response = await withTimeout(
    (signal) =>
      fetch(`${MOVIEBOX_API}/subject/play?subjectId=${sid}&se=${se}&ep=${ep}&detailPath=${dp}&host=${MOVIEBOX_HOST}`, {
        headers: {
          'user-agent': UA,
          accept: 'application/json',
          'x-client-info': CLIENT_INFO,
          referer,
          authorization: `Bearer ${bearer}`,
        },
        signal,
      }),
    12000,
  );
  if (!response?.ok) return null;

  const body = (await response.json()) as {
    data?: { hasResource?: boolean; streams?: { url?: string; resolutions?: string; duration?: number }[] };
  };
  const streams = (body.data?.streams ?? []).filter((s): s is { url: string; resolutions?: string; duration?: number } =>
    Boolean(s.url),
  );
  if (!body.data?.hasResource || !streams.length) return null;

  const best = [...streams].sort((a, b) => Number(b.resolutions ?? 0) - Number(a.resolutions ?? 0))[0]!;
  return {
    resolution: best.resolutions ?? null,
    duration: best.duration ?? null,
    url: best.url,
    referer,
  };
}

Deno.serve(async (request: Request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);

  const url = new URL(request.url);

  /*
   * The stream itself, proxied.
   *
   * This is the one job a Cloudflare Worker could not do: MovieBox's CDN
   * answers 427 Forbidden to Cloudflare's egress IPs, the same way its API
   * answers 429. Supabase's network is not blocked, so the file is fetched here
   * and streamed back with Range support — which is what a `<video>` needs to
   * seek.
   */
  if (url.searchParams.get('kind') === 'stream') {
    const target = (url.searchParams.get('u') ?? '').trim();
    const referer = (url.searchParams.get('r') ?? '').trim();
    if (!target) return json({ error: 'u is required' }, 400);
    if (!/^https:\/\/[a-z0-9.-]+\.(hakunaymatata\.com|aoneroom\.com|moviebox\.ph|mzfi\.me)\//i.test(target)) {
      return json({ error: 'host not allowed' }, 403);
    }

    const range = request.headers.get('range');
    const upstream = await fetch(target, {
      headers: {
        'user-agent': UA,
        ...(referer ? { referer } : {}),
        ...(range ? { range } : {}),
      },
    });
    if (upstream.status >= 400) return json({ error: `upstream ${upstream.status}` }, 502);

    const headers = new Headers(CORS_HEADERS);
    for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
      const value = upstream.headers.get(name);
      if (value) headers.set(name, value);
    }
    if (!headers.has('accept-ranges')) headers.set('accept-ranges', 'bytes');
    if (!headers.has('content-type')) headers.set('content-type', 'video/mp4');

    return new Response(upstream.body, { status: upstream.status, headers });
  }

  const tmdbId = (url.searchParams.get('tmdb_id') ?? '').trim();
  const type = (url.searchParams.get('type') ?? 'movie').trim() === 'tv' ? 'tv' : 'movie';
  const season = Math.max(1, Number(url.searchParams.get('season') ?? 1) || 1);
  const episode = Math.max(1, Number(url.searchParams.get('episode') ?? 1) || 1);

  if (!/^\d+$/.test(tmdbId)) return json({ error: 'tmdb_id is required' }, 400);

  const tmdbToken = Deno.env.get('TMDB_TOKEN') || Deno.env.get('TMDB_API_KEY');
  if (!tmdbToken) return json({ error: 'TMDB_TOKEN is not set' }, 503);

  const details = await tmdbDetails(type, tmdbId, tmdbToken);
  const title = details?.title || details?.name || details?.original_title || details?.original_name || '';
  if (!title) return json({ error: 'title not found' }, 404);

  const bearer = await guestToken();
  if (!bearer) return json({ error: 'MovieBox is not answering' }, 502);

  const year = yearOf(details?.release_date || details?.first_air_date);
  const wanted = type === 'tv' ? 2 : 1;
  const ranked = (await search(title, bearer))
    .filter((item) => item.subjectType === wanted && item.subjectId && item.detailPath)
    .map((item) => ({ item, score: score(item, title, type, season, year) }))
    .filter((entry) => entry.score >= 50)
    .sort((a, b) => b.score - a.score);

  const se = type === 'tv' ? season : 0;
  const ep = type === 'tv' ? episode : 0;

  // The best few, not only the best one: a Hindi entry with no resource is
  // common enough that stopping at the first match would report "no Hindi"
  // while a working one sat one row below it.
  for (const { item } of ranked.slice(0, 4)) {
    const check = await playCheck(item.subjectId!, item.detailPath!, se, ep, bearer);
    if (!check) continue;

    const proxyBase = PROXY_BASE || `${url.origin}${url.pathname}`;
    const proxy = `${proxyBase}?kind=stream&u=${encodeURIComponent(check.url)}&r=${encodeURIComponent(check.referer)}`;
    return json({
      sources: [
        {
          name: 'Hindi Dub',
          url: proxy,
          type: 'hls',
          format: 'mp4',
          ...(check.resolution ? { quality: `${check.resolution}p` } : {}),
          ...(check.duration ? { duration: check.duration } : {}),
          subject: item.title,
        },
      ],
    });
  }

  // Nothing in Hindi: hand back the embed the lineup already trusts.
  const embed =
    type === 'movie'
      ? `https://embedmaster.link/movie/${tmdbId}`
      : `https://embedmaster.link/tv/${tmdbId}/${season}/${episode}`;

  return json({ sources: [{ name: 'EmbedMaster', url: embed, type: 'embed' }] });
});
