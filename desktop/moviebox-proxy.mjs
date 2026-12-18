/**
 * PINGO TV — the MovieBox proxy, inside the desktop app.
 *
 * The CDN behind MovieBox blocks datacenter ranges (Render/AWS answers 426,
 * Cloudflare 429) but allows a residential connection. The desktop app already
 * runs on the viewer's own machine, so the proxy runs here too: the renderer
 * asks `http://127.0.0.1:<port>`, this process fetches MovieBox from the
 * viewer's own IP, and the film never touches Supabase.
 *
 * Same flow as `supabase/functions/tv-hindi`:
 *
 *   1. `tmdb_id` and `type` arrive from the renderer.
 *   2. TMDB is asked for the title (through Supabase's `tmdb` function, so no
 *      token is needed here).
 *   3. MovieBox is searched, the best Hindi match is picked, and `/subject/play`
 *      is asked whether that exact episode has a stream.
 *   4. The stream is handed back as a URL on this server's own `/stream`,
 *      which fetches it with the Referer the CDN demands.
 *
 * Bound to 127.0.0.1 only: nothing on the network can reach it.
 */

import { createServer } from 'node:http';
import { Readable, pipeline } from 'node:stream';
import { Agent } from 'undici';

const TMDB_BASE = 'https://api.themoviedb.org/3';
const MOVIEBOX_API = 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
const MOVIEBOX_HOST = 'moviebox.ph';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const CLIENT_INFO = '{"timezone":"Asia/Calcutta"}';

const SUPABASE_URL = 'https://acuaktbumqtvriqadfcu.supabase.co';
const SUPABASE_ANON_KEY =
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFjdWFrdGJ1bXF0dnJpcWFkZmN1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTczNzAwMTYsImV4cCI6MjExMjk0NjAxNn0.K1rVgkunkS9hHEzHXV_qlMm9OdiBKG373DQwxJeSgm8';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, range',
  'Access-Control-Expose-Headers': 'content-length, content-range, accept-ranges',
};

/*
 * DNS-over-HTTPS, because Jio and Airtel answer the CDN's hostname with a
 * block page.
 *
 * The lookup goes to Cloudflare (1.1.1.1) and Google (8.8.8.8) by literal IP,
 * so it needs no DNS of its own and cannot be blocked by the same resolver
 * that is blocking the CDN. undici keeps the real hostname for the Host header
 * and SNI, so the CDN still sees the name it expects.
 */
async function dohLookup(hostname) {
  const endpoints = [
    `https://1.1.1.1/dns-query?name=${encodeURIComponent(hostname)}&type=A`,
    `https://8.8.8.8/resolve?name=${encodeURIComponent(hostname)}&type=A`,
  ];
  for (const endpoint of endpoints) {
    try {
      const response = await fetch(endpoint, { headers: { accept: 'application/dns-json' } });
      if (!response.ok) continue;
      const body = await response.json();
      const ips = (body.Answer ?? []).filter((answer) => answer.type === 1).map((answer) => answer.data);
      if (ips.length) return ips;
    } catch {
      // Try the next endpoint.
    }
  }
  return [];
}

const dispatcher = new Agent({
  connect: {
    lookup(hostname, _options, callback) {
      dohLookup(hostname)
        .then((ips) => {
          if (!ips.length) return callback(new Error(`no address for ${hostname}`));
          // undici wants the `all: true` shape: an array of { address, family }.
          callback(null, ips.map((address) => ({ address, family: 4 })));
        })
        .catch((error) => callback(error));
    },
  },
});

const json = (res, body, status = 200) => {
  res.writeHead(status, { ...CORS, 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

async function withTimeout(work, ms) {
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

async function tmdbDetails(type, id) {
  const url = new URL(`${SUPABASE_URL}/functions/v1/tmdb`);
  url.searchParams.set('endpoint', `/${type}/${id}`);
  url.searchParams.set('append_to_response', 'external_ids');
  url.searchParams.set('language', 'en-US');

  const response = await withTimeout(
    (signal) =>
      fetch(url.toString(), {
        headers: {
          accept: 'application/json',
          apikey: SUPABASE_ANON_KEY,
          authorization: `Bearer ${SUPABASE_ANON_KEY}`,
        },
        signal,
        dispatcher,
      }),
    12000,
  );
  if (!response?.ok) return null;
  return response.json();
}

/** MovieBox's guest token, kept for a while: asking for it on every film added a round trip to each. */
let keptToken = null;
let keptTokenAt = 0;
async function guestToken() {
  if (keptToken && Date.now() - keptTokenAt < 20 * 60_000) return keptToken;
  const fresh = await fetchGuestToken();
  if (fresh) {
    keptToken = fresh;
    keptTokenAt = Date.now();
  }
  return fresh;
}

async function fetchGuestToken() {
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
        dispatcher,
      }),
    12000,
  );
  if (!response?.ok) return null;
  const raw = response.headers.get('x-user');
  if (!raw) return null;
  try {
    return JSON.parse(raw).token ?? null;
  } catch {
    return null;
  }
}

async function search(keyword, bearer) {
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
        dispatcher,
      }),
    12000,
  );
  if (!response?.ok) return [];
  const body = await response.json();
  return body.data?.items ?? [];
}

function normalize(value) {
  return value
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\bs\d+(\s*-\s*s\d+)?\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

function seasonRange(title) {
  const range = title.match(/\bS(\d+)\s*-\s*S(\d+)\b/i);
  if (range) return [Number(range[1]), Number(range[2])];
  const single = title.match(/\bS(\d+)\b/i);
  if (single) return [Number(single[1]), Number(single[1])];
  return null;
}

function yearOf(value) {
  const match = (value ?? '').match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : 0;
}

const DUBS = [
  ['hindi', 'hi'], ['english', 'en'], ['tamil', 'ta'], ['telugu', 'te'], ['malayalam', 'ml'], ['kannada', 'kn'],
  ['bengali', 'bn'], ['bangla', 'bn'], ['marathi', 'mr'], ['punjabi', 'pa'], ['gujarati', 'gu'], ['urdu', 'ur'],
  ['korean', 'ko'], ['japanese', 'ja'], ['chinese', 'zh'], ['spanish', 'es'], ['french', 'fr'], ['indonesian', 'id'], ['arabic', 'ar'],
];

/** The dub a title is, from the tag in its name ("Leo [Tamil]"); untagged, the film's own language. */
export function dubOf(title, originalLanguage) {
  for (const [, inside] of (title ?? '').matchAll(/\[([^\]]+)\]/g)) {
    const lower = inside.toLowerCase();
    for (const [word, code] of DUBS) if (lower.includes(word)) return code;
  }
  return originalLanguage || null;
}

const languageName = (code) => {
  const hit = DUBS.find(([, c]) => c === code);
  return hit ? hit[0][0].toUpperCase() + hit[0].slice(1) : 'Hindi';
};

function score(item, title, type, season, year, lang = 'hi') {
  const raw = item.title ?? '';
  const wanted = normalize(title);
  const candidate = normalize(raw);
  if (!wanted || !candidate) return -1;

  let value = 0;
  if (candidate === wanted) value += 100;
  else if (candidate.startsWith(wanted) || wanted.startsWith(candidate)) value += 60;
  else if (candidate.includes(wanted) || wanted.includes(candidate)) value += 30;
  else return -1;

  // A title tagged with the asked-for dub is that dub for certain.
  const word = DUBS.find(([, c]) => c === lang)?.[0];
  if (word && raw.toLowerCase().includes(`[${word}`)) value += 40;

  const itemYear = yearOf(item.releaseDate);
  if (year && itemYear) {
    const diff = Math.abs(year - itemYear);
    if (type === 'tv') {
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

async function playCheck(sid, dp, se, ep, bearer) {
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
        dispatcher,
      }),
    10000,
  );

  const domain = domainResponse?.ok
    ? (await domainResponse.json()).data || 'https://mzfi.me'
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
        dispatcher,
      }),
    12000,
  );
  if (!response?.ok) return null;

  const body = await response.json();
  const streams = (body.data?.streams ?? []).filter((s) => Boolean(s.url));
  if (!body.data?.hasResource || !streams.length) return null;

  /*
   * Every quality the API offered, best first — not only the best one.
   *
   * The player's quality menu is built from these, so a film that has 360p,
   * 480p and 1080p shows all three instead of silently pinning the highest.
   */
  return {
    streams: streams
      .map((stream) => ({
        url: stream.url,
        resolution: stream.resolutions ?? null,
        duration: stream.duration ?? null,
      }))
      .sort((a, b) => Number(b.resolution ?? 0) - Number(a.resolution ?? 0)),
    referer,
  };
}

async function proxyStream(req, res, target, referer) {
  if (!/^https:\/\/[a-z0-9.-]+\.(hakunaymatata\.com|aoneroom\.com|moviebox\.ph|mzfi\.me)\//i.test(target)) {
    return json(res, { error: 'host not allowed' }, 403);
  }

  /*
   * A film stream ends early all the time: the player seeks (it drops this
   * request and asks for a new range), the window closes, or the CDN or the
   * Wi-Fi cuts out. With a bare .pipe() the stream's 'error' had no listener,
   * which is an uncaught exception in Electron's main process - the app showed
   * an error box and the proxy was gone until PINGO was restarted. Now the
   * download is cancelled when the player goes away, and an error ends only
   * this one request.
   */
  const cancel = new AbortController();
  res.on('close', () => cancel.abort());

  const range = req.headers.range;
  let upstream;
  try {
    upstream = await fetch(target, {
      headers: {
        'user-agent': UA,
        ...(referer ? { referer } : {}),
        ...(range ? { range } : {}),
      },
      dispatcher,
      signal: cancel.signal,
    });
  } catch {
    if (!res.headersSent && !res.destroyed) json(res, { error: 'upstream unreachable' }, 502);
    return;
  }
  if (upstream.status >= 400) {
    cancel.abort();
    return json(res, { error: `upstream ${upstream.status}` }, 502);
  }

  const headers = { ...CORS };
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  if (!headers['accept-ranges']) headers['accept-ranges'] = 'bytes';
  if (!headers['content-type']) headers['content-type'] = 'video/mp4';

  res.writeHead(upstream.status, headers);
  if (!upstream.body) return res.end();
  pipeline(Readable.fromWeb(upstream.body), res, () => cancel.abort());
}

/*
 * Source lookups from this computer (/source?u=…).
 *
 * Some source APIs answer only pages on their own list of sites (FrameXTV's
 * /api/stream allows localhost and its own site, not pingochat.pages.dev), so
 * the app's page cannot ask them itself. The ask goes out from here instead,
 * from the viewer's own connection, like MovieBox. Only the small JSON
 * answer passes through; the video is still fetched by the player directly.
 * A new service is one more host here.
 */
const SOURCE_HOSTS = ['api.framextv.tech', 'edge1.framextv.app', 'edge2.framextv.app'];

async function proxySource(res, target) {
  let parsed;
  try {
    parsed = new URL(target);
  } catch {
    return json(res, { error: 'bad url' }, 400);
  }
  if (parsed.protocol !== 'https:' || !SOURCE_HOSTS.includes(parsed.hostname)) {
    return json(res, { error: 'host not allowed' }, 403);
  }
  const upstream = await withTimeout(
    (signal) =>
      fetch(parsed, {
        headers: {
          accept: 'application/json',
          'user-agent': UA,
          // FrameXTV answers a bumper unless the ask carries browser fetch
          // metadata; an Origin of pingochat.pages.dev is refused outright.
          ...(parsed.hostname.endsWith('framextv.tech') || parsed.hostname.endsWith('framextv.fun') || parsed.hostname.endsWith('framextv.xyz') || parsed.hostname.endsWith('framextv.pro') || parsed.hostname.endsWith('framextv.cc') || parsed.hostname.endsWith('framextv.app')
            ? {
                referer: 'https://framextv.app/',
                origin: 'https://framextv.app',
                'sec-fetch-mode': 'cors',
                'sec-fetch-site': 'cross-site',
                'sec-fetch-dest': 'empty',
              }
            : {}),
        },
        signal,
      }),
    20000,
  );
  if (!upstream) return json(res, { error: 'source is not answering' }, 504);
  const body = await upstream.text();
  res.writeHead(upstream.status, { ...CORS, 'Content-Type': upstream.headers.get('content-type') || 'application/json' });
  res.end(body);
}

/*
 * FrameXTV (/fx?u=…).
 *
 * The same route the Cloudflare worker has, but on the viewer's own machine:
 * the API, its playlists and its segments are fetched from here, so the film
 * never leaves the device and the worker is not in the path. The playlist is
 * rewritten so gated segments come back through this server too.
 */
const FX_HOSTS = [
  'api.framextv.tech',
  'api.framextv.fun',
  'api.framextv.xyz',
  'api.framextv.pro',
  'api.framextv.cc',
  'edge1.framextv.fun',
  'edge2.framextv.fun',
  'edge1.framextv.app',
  'edge2.framextv.app',
  'lola.hybrows.workers.dev',
];

function fxAllowed(target) {
  try {
    const url = new URL(target);
    if (url.protocol !== 'https:') return false;
    if (!FX_HOSTS.includes(url.hostname)) return false;
    if (url.hostname.startsWith('api.')) return url.pathname.startsWith('/api/');
    return true;
  } catch {
    return false;
  }
}

function fxProxyUrl(origin, target) {
  return `${origin}/fx?u=${encodeURIComponent(target)}`;
}

function rewritePlaylist(text, base, origin) {
  const rewrite = (raw) => {
    try {
      const resolved = new URL(raw, base).href;
      return fxAllowed(resolved) ? fxProxyUrl(origin, resolved) : resolved;
    } catch {
      return raw;
    }
  };
  return text
    .split('\n')
    .map((line) => {
      const trimmed = line.trim();
      if (!trimmed) return line;
      if (trimmed.startsWith('#')) {
        return line.replace(/URI="([^"]+)"/g, (_match, uri) => `URI="${rewrite(uri)}"`);
      }
      return rewrite(trimmed);
    })
    .join('\n');
}

async function proxyFrameXtv(req, res, target) {
  if (!target) return json(res, { error: 'u is required' }, 400);
  if (!fxAllowed(target)) return json(res, { error: 'host not allowed' }, 403);

  const targetUrl = new URL(target);
  const host = targetUrl.hostname;
  const newApi = /^edge[12]\.framextv\.app$/i.test(host);
  const inner = targetUrl.searchParams.get('url') ?? '';
  const isPlaylist = /\.m3u8(\?|$)/i.test(inner) || /\.m3u8(\?|$)/i.test(target);
  const sendOrigin = newApi && isPlaylist;
  const referer = newApi ? 'https://framextv.app/' : 'https://framextv.pro/';
  const range = req.headers.range;

  const upstream = await withTimeout(
    (signal) =>
      fetch(target, {
        headers: {
          'user-agent': UA,
          accept: '*/*',
          referer,
          ...(sendOrigin ? { origin: 'https://framextv.app' } : {}),
          'sec-fetch-mode': 'cors',
          'sec-fetch-site': 'cross-site',
          'sec-fetch-dest': 'empty',
          ...(range ? { range } : {}),
        },
        signal,
      }),
    20000,
  );
  if (!upstream) return json(res, { error: 'source is not answering' }, 504);
  if (upstream.status >= 400) {
    const detail = await upstream.text().catch(() => '');
    return json(res, { error: `upstream ${upstream.status}`, detail: detail.slice(0, 300) }, 502);
  }

  const type = (upstream.headers.get('content-type') ?? '').toLowerCase();
  const textual = /mpegurl|json|text\/plain|text\/vtt/i.test(type);
  if (textual) {
    const text = await upstream.text();
    if (text.trimStart().startsWith('#EXTM3U')) {
      const origin = `http://${req.headers.host ?? '127.0.0.1'}`;
      const rewritten = rewritePlaylist(text, target, origin);
      res.writeHead(upstream.status, { ...CORS, 'Content-Type': 'application/vnd.apple.mpegurl', 'Cache-Control': 'no-store' });
      return res.end(rewritten);
    }
    if (/json/i.test(type)) {
      res.writeHead(upstream.status, { ...CORS, 'Content-Type': 'application/json', 'Cache-Control': 'private, max-age=60' });
      return res.end(text);
    }
    res.writeHead(upstream.status, { ...CORS, 'Content-Type': type || 'text/plain' });
    return res.end(text);
  }

  const headers = { ...CORS };
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) headers[name] = value;
  }
  if (!headers['accept-ranges']) headers['accept-ranges'] = 'bytes';
  res.writeHead(upstream.status, headers);
  if (!upstream.body) return res.end();
  pipeline(Readable.fromWeb(upstream.body), res, () => undefined);
}

async function handle(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }
  if (req.method !== 'GET') return json(res, { error: 'Method not allowed' }, 405);

  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? '127.0.0.1'}`);

  // `source`: this build can ask source APIs for the page (see proxySource).
  if (url.pathname === '/health') return json(res, { ok: true, source: true, fx: true });

  if (url.pathname === '/fx') {
    const target = (url.searchParams.get('u') ?? '').trim();
    return proxyFrameXtv(req, res, target);
  }

  if (url.pathname === '/source') {
    const target = (url.searchParams.get('u') ?? '').trim();
    if (!target) return json(res, { error: 'u is required' }, 400);
    return proxySource(res, target);
  }

  if (url.pathname === '/stream') {
    const target = (url.searchParams.get('u') ?? '').trim();
    const referer = (url.searchParams.get('r') ?? '').trim();
    if (!target) return json(res, { error: 'u is required' }, 400);
    return proxyStream(req, res, target, referer);
  }

  const tmdbId = (url.searchParams.get('tmdb_id') ?? '').trim();
  const type = (url.searchParams.get('type') ?? 'movie').trim() === 'tv' ? 'tv' : 'movie';
  const season = Math.max(1, Number(url.searchParams.get('season') ?? 1) || 1);
  const episode = Math.max(1, Number(url.searchParams.get('episode') ?? 1) || 1);
  // The viewer's language: "hi", "en" or "any". Older apps send nothing, and wanted Hindi.
  const langAsked = (url.searchParams.get('lang') ?? '').trim();
  const lang = /^([a-z]{2}|any)$/.test(langAsked) ? langAsked : 'hi';

  if (!/^\d+$/.test(tmdbId)) return json(res, { error: 'tmdb_id is required' }, 400);

  const details = await tmdbDetails(type, tmdbId);
  const title = details?.title || details?.name || details?.original_title || details?.original_name || '';
  if (!title) return json(res, { error: 'title not found' }, 404);

  const bearer = await guestToken();
  if (!bearer) return json(res, { error: 'MovieBox is not answering' }, 502);

  const year = yearOf(details?.release_date || details?.first_air_date);
  const wanted = type === 'tv' ? 2 : 1;
  const original = details?.original_language || '';
  const ranked = (await search(title, bearer))
    .filter((item) => item.subjectType === wanted && item.subjectId && item.detailPath)
    // MovieBox keeps every dub as its own title: only the asked-for one counts.
    .filter((item) => lang === 'any' || dubOf(item.title, original) === lang)
    .map((item) => ({ item, score: score(item, title, type, season, year, lang) }))
    .filter((entry) => entry.score >= 50)
    .sort((a, b) => b.score - a.score);

  const se = type === 'tv' ? season : 0;
  const ep = type === 'tv' ? episode : 0;

  for (const { item } of ranked.slice(0, 4)) {
    const check = await playCheck(item.subjectId, item.detailPath, se, ep, bearer);
    if (!check) continue;

    const base = `http://127.0.0.1:${res.socket?.localPort ?? 0}`;
    const dub = dubOf(item.title, original) ?? lang;
    const name = languageName(dub);
    const sources = check.streams.map((stream) => ({
      name: name === 'Hindi' ? 'Hindi Dub' : name,
      language: dub,
      url: `${base}/stream?u=${encodeURIComponent(stream.url)}&r=${encodeURIComponent(check.referer)}`,
      type: 'hls',
      format: 'mp4',
      ...(stream.resolution ? { quality: `${stream.resolution}p` } : {}),
      ...(stream.duration ? { duration: stream.duration } : {}),
      subject: item.title,
    }));
    return json(res, { sources });
  }

  const embed =
    type === 'movie'
      ? `https://embedmaster.link/movie/${tmdbId}`
      : `https://embedmaster.link/tv/${tmdbId}/${season}/${episode}`;

  return json(res, { sources: [{ name: 'EmbedMaster', url: embed, type: 'embed' }] });
}

/** Start on a free port, bound to loopback. Resolves with the port. */
export function startMovieBoxProxy() {
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      handle(req, res).catch(() => {
        // Halfway through a reply there is nothing left to say: just end it.
        if (res.headersSent || res.destroyed) res.destroy();
        else json(res, { error: 'proxy failed' }, 502);
      });
    });
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      // Warm it: the guest token is fetched now, so the first film does not wait for it.
      void guestToken().catch(() => undefined);
      resolve({ server, port: server.address().port });
    });
  });
}
