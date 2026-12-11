/**
 * PINGO TV — the NetMirror source.
 *
 * NetMirror is a MovieBox front-end: its search index is MovieBox's catalogue,
 * and its player is a signed page keyed by the title's `subjectid` and `dp`.
 * That is the same shape as the Hindi source, so this function is the same
 * shape too — a TMDB id in, a player URL out — and the player treats it as one
 * more source.
 *
 * The flow, in the order it happens:
 *
 *   1. `tmdb_id` and `type` arrive from the player.
 *   2. TMDB is asked for the title and the year.
 *   3. NetMirror's search is asked for that title. Its results carry a
 *      NetMirror id, not a TMDB id, so the detail endpoint is asked for the
 *      best few and the one whose `tm_id` equals the request wins. A title
 *      that does not match at all is dropped: playing the wrong show is worse
 *      than playing nothing.
 *   4. The detail carries `subjectid` and `dp`, which is what the player page
 *      is keyed by.
 *   5. `external.php` is asked for that exact episode, signed with the HMAC the
 *      site itself uses (`HMAC-SHA256("<tm_id>:<server_time>", "net###@@sss")`).
 *      That page carries NetMirror's own server list — its player, then
 *      VidGold, VidVault, VidRift and VidBolt — and falls back to the next
 *      server when one is empty.
 *
 * The direct MP4 the `watchbox.php` page hands back is not used: it is signed
 * for that page's own request and answers 429 to a fetch from anywhere else,
 * including this function's network. The embed page is the reliable path.
 *
 * Response shape:
 *
 *   { "sources": [{ "name": "NetMirror", "url": "...", "type": "embed" }] }
 *
 * Secrets:
 *   TMDB_TOKEN (or TMDB_API_KEY)  the same one `functions/tmdb` uses
 */

const CORS_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, range',
  'Access-Control-Expose-Headers': 'content-length, content-range, accept-ranges',
  'Cache-Control': 'public, max-age=600, s-maxage=600',
};

const TMDB_BASE = 'https://api.themoviedb.org/3';
const NM_SEARCH = 'https://api2.imdb4.shop/api/search2';
const NM_DETAIL = 'https://api2.imdb3.shop/api';
const NM_SITE = 'https://netmirror.show';
/** The player page that carries NetMirror's own server list for a title. */
const NM_EXTERNAL = 'https://webvp.watch21.shop/play/external.php';
/** The HMAC key the site's own bundle uses. Not a secret of ours. */
const NM_SECRET = 'net###@@sss';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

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
}

/** The title to search NetMirror by, and the year that stops a sequel matching. */
async function tmdbDetails(type: string, id: string, token: string): Promise<TmdbDetails | null> {
  const isJwt = token.length > 40;
  const url = new URL(`${TMDB_BASE}/${type}/${id}`);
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

interface NmResult {
  id?: string;
  title?: string;
  release_date?: string;
  media_type?: string;
}

interface NmSeason {
  se?: number;
  ep?: number;
  allEp?: string;
}

interface NmDetail {
  id?: string;
  title?: string;
  tm_id?: string | null;
  subjectid?: string;
  dp?: string;
  release_date?: string;
  season?: NmSeason[];
}

async function search(title: string): Promise<NmResult[]> {
  const query = encodeURIComponent(title.trim()).replace(/%20/g, '+');
  const response = await withTimeout(
    (signal) =>
      fetch(`${NM_SEARCH}/${query}?page=0`, {
        headers: { 'user-agent': UA, accept: 'application/json' },
        signal,
      }),
    12000,
  );
  if (!response?.ok) return [];
  const body = (await response.json()) as { results?: NmResult[] };
  return body.results ?? [];
}

async function detail(type: string, id: string): Promise<NmDetail | null> {
  const response = await withTimeout(
    (signal) =>
      fetch(`${NM_DETAIL}/${type}/${id}`, {
        headers: { 'user-agent': UA, accept: 'application/json' },
        signal,
      }),
    12000,
  );
  if (!response?.ok) return null;
  const body = (await response.json()) as { results?: NmDetail[] };
  return body.results?.[0] ?? null;
}

/**
 * The site's own clock.
 *
 * The signature is over `<id>:<timestamp>`, and the player page rejects a
 * timestamp that is not the server's — a local clock a minute off is enough to
 * turn every request into "Not Found. or Unauthorised".
 */
async function serverTime(): Promise<number> {
  const response = await withTimeout(
    (signal) => fetch(`${NM_SITE}/`, { headers: { 'user-agent': UA }, signal }),
    10000,
  );
  if (response?.ok) {
    const html = await response.text();
    const match = html.match(/window\.SERVER_TIME\s*=\s*(\d+)/);
    if (match) return Number(match[1]);
  }
  return Math.floor(Date.now() / 1000);
}

/** HMAC-SHA256(`<id>:<ts>`, "net###@@sss"), hex — the site's own signature. */
async function sign(id: string, timestamp: number): Promise<string> {
  const key = await crypto.subtle.importKey(
    'raw',
    new TextEncoder().encode(NM_SECRET),
    { name: 'HMAC', hash: 'SHA-256' },
    false,
    ['sign'],
  );
  const mac = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(`${id}:${timestamp}`));
  return [...new Uint8Array(mac)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

/** UTF-8 bytes as a binary string, then base64 — what the site's `na` param is. */
function base64Utf8(value: string): string {
  return btoa(String.fromCharCode(...new TextEncoder().encode(value)));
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

/** The four-digit year in a date, or 0. */
function yearOf(value?: string): number {
  const match = (value ?? '').match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : 0;
}

/**
 * How well a NetMirror result answers the title TMDB named.
 *
 * An exact `tm_id` is proof and wins outright. Without it the title has to
 * match, and the year has to be close, or the answer is dropped — the same
 * rule the Hindi source uses, for the same reason.
 */
function score(result: NmResult, item: NmDetail | null, title: string, type: string, year: number): number {
  const raw = item?.title ?? result.title ?? '';
  const wanted = normalize(title);
  const candidate = normalize(raw);
  if (!wanted || !candidate) return -1;

  let value = 0;
  if (candidate === wanted) value += 100;
  else if (candidate.startsWith(wanted) || wanted.startsWith(candidate)) value += 60;
  else if (candidate.includes(wanted) || wanted.includes(candidate)) value += 30;
  else return -1;

  const itemYear = yearOf(item?.release_date ?? result.release_date);
  if (year && itemYear) {
    const diff = Math.abs(year - itemYear);
    if (type === 'tv') {
      // A season-specific subject carries that season's air date, not the
      // show's first one, so a gap of a few years is normal and must not
      // disqualify it — `Breaking Bad S1-S5` is dated 2013, not 2008.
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

  return value;
}

/** Does this detail carry the exact season and episode asked for? */
function hasEpisode(item: NmDetail, type: string, season: number, episode: number): boolean {
  if (type !== 'tv') return true;
  const seasons = item.season ?? [];
  const match = seasons.find((entry) => Number(entry.se) === season);
  if (!match) return false;
  const all = (match.allEp ?? '').trim();
  if (!all) return true;
  return all.split(',').map((value) => Number(value.trim())).includes(episode);
}

/**
 * The NetMirror player page for this exact title.
 *
 * `external.php` is the page the site itself opens: it carries the signed
 * server list (its own player, then VidGold, VidVault, VidRift and VidBolt)
 * and falls back to the next server when one is empty. That is the reliable
 * path — the direct MP4 the `watchbox.php` page hands back is signed for the
 * page's own request and answers 429 to a fetch from anywhere else.
 */
async function external(item: NmDetail, season: number, episode: number): Promise<string | null> {
  const timestamp = await serverTime();
  const signatureId = item.tm_id || item.id || '';
  const signature = await sign(signatureId, timestamp);

  const query = new URLSearchParams({
    id: item.subjectid ?? '',
    se: String(season),
    ep: String(episode),
    dp: item.dp ?? '',
    na: base64Utf8((item.title ?? '').trim()),
    year: String(yearOf(item.release_date) || ''),
    tm_id: item.tm_id ?? '',
    ts: String(timestamp),
    sig: signature,
    nid: item.id ?? '',
    exten: '0',
    tv: '',
    token: '',
    warp: 'false',
  });

  return `${NM_EXTERNAL}?${query}`;
}

Deno.serve(async (request: Request) => {
  if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS_HEADERS });
  if (request.method !== 'GET') return json({ error: 'Method not allowed' }, 405);

  const url = new URL(request.url);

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

  const year = yearOf(details?.release_date || details?.first_air_date);
  const results = await search(title);
  if (!results.length) return json({ sources: [] });

  /*
   * The search index is MovieBox's, so a title has several rows — a Hindi dub,
   * an Indonesian dub, a plain one. The detail is what carries `tm_id`, so the
   * best few are asked in parallel and the one whose `tm_id` equals the
   * request wins.
   */
  const candidates = results.slice(0, 6);
  const items = await Promise.all(
    candidates.map((result) => (result.id ? detail(type, result.id) : Promise.resolve(null))),
  );

  const ranked: { item: NmDetail; score: number }[] = [];
  for (let index = 0; index < candidates.length; index += 1) {
    const result = candidates[index]!;
    const item = items[index];
    if (!item?.subjectid || !item.dp) continue;
    if (!hasEpisode(item, type, season, episode)) continue;

    const exact = item.tm_id && String(item.tm_id) === tmdbId;
    let value = exact ? 1000 : score(result, item, title, type, year);

    /*
     * A title has several rows — a Hindi dub, a Tamil dub, the original. The
     * Hindi dub is what this lineup is for, so it wins among equals; the
     * original (no bracketed marker) is next.
     */
    const raw = item.title ?? '';
    if (/\[[^\]]*hindi[^\]]*\]/i.test(raw)) value += 30;
    else if (!/\[[^\]]+\]/.test(raw)) value += 20;

    if (value < 50) continue;
    ranked.push({ item, score: value });
  }

  ranked.sort((a, b) => b.score - a.score);

  const se = type === 'tv' ? season : 0;
  const ep = type === 'tv' ? episode : 0;

  for (const { item } of ranked.slice(0, 3)) {
    const embed = await external(item, se, ep);
    if (!embed) continue;

    return json({
      sources: [
        {
          name: 'NetMirror',
          url: embed,
          type: 'embed',
          subject: (item.title ?? '').trim(),
        },
      ],
    });
  }

  return json({ sources: [] });
});
