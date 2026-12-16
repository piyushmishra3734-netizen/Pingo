/**
 * PINGO TV — the MovieBox proxy, as a standalone service.
 *
 * This is `supabase/functions/tv-hindi` moved off Supabase so the stream does
 * not spend Supabase egress. The flow is the same:
 *
 *   1. `tmdb_id` and `type` arrive from the player.
 *   2. TMDB is asked for the title (and the IMDb id, for the fallback).
 *   3. MovieBox is searched by that title, and the best Hindi match is picked.
 *   4. `/subject/play` is asked whether that exact episode has a stream.
 *   5. The stream is handed back as a URL on this service's own `/stream`,
 *      which fetches it with the Referer the CDN demands and streams it back
 *      with Range support.
 *
 * Routes:
 *   GET /health
 *   GET /?tmdb_id=<id>&type=movie|tv&season=<n>&episode=<n>
 *   GET /stream?u=<mp4>&r=<referer>
 *
 * Env:
 *   TMDB_TOKEN (or TMDB_API_KEY)   required
 *   PORT                           Render sets this
 */

import { createServer } from 'node:http';
import http2 from 'node:http2';
import { Readable, pipeline } from 'node:stream';

const PORT = Number(process.env.PORT || 10000);
const TMDB_TOKEN = (process.env.TMDB_TOKEN || process.env.TMDB_API_KEY || '').trim();

/*
 * The title lookup can go through Supabase's `tmdb` function instead of
 * holding the TMDB token here. That function already has the secret, and its
 * answer is a few kilobytes — the film's bytes are what this service exists to
 * move off Supabase, not the metadata.
 */
const SUPABASE_URL = (process.env.SUPABASE_URL || 'https://acuaktbumqtvriqadfcu.supabase.co').replace(/\/+$/, '');
const SUPABASE_ANON_KEY = (
  process.env.SUPABASE_ANON_KEY ||
  'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJpc3MiOiJzdXBhYmFzZSIsInJlZiI6ImFjdWFrdGJ1bXF0dnJpcWFkZmN1Iiwicm9sZSI6ImFub24iLCJpYXQiOjE3OTczNzAwMTYsImV4cCI6MjExMjk0NjAxNn0.K1rVgkunkS9hHEzHXV_qlMm9OdiBKG373DQwxJeSgm8'
).trim();

const TMDB_BASE = 'https://api.themoviedb.org/3';
const MOVIEBOX_API = 'https://h5-api.aoneroom.com/wefeed-h5api-bff';
const MOVIEBOX_HOST = 'moviebox.ph';
const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';
const CLIENT_INFO = '{"timezone":"Asia/Calcutta"}';

const CORS = {
  'Access-Control-Allow-Origin': '*',
  'Access-Control-Allow-Methods': 'GET, OPTIONS',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type, range',
  'Access-Control-Expose-Headers': 'content-length, content-range, accept-ranges',
};

const json = (res, body, status = 200) => {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    ...CORS,
    'Content-Type': 'application/json',
    'Cache-Control': 'public, max-age=600, s-maxage=600',
  });
  res.end(payload);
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

/** The title to search MovieBox by, and the IMDb id the fallback can use. */
async function tmdbDetails(type, id) {
  if (TMDB_TOKEN) {
    const isJwt = TMDB_TOKEN.length > 40;
    const url = new URL(`${TMDB_BASE}/${type}/${id}`);
    url.searchParams.set('append_to_response', 'external_ids');
    url.searchParams.set('language', 'en-US');
    if (!isJwt) url.searchParams.set('api_key', TMDB_TOKEN);

    const response = await withTimeout(
      (signal) =>
        fetch(url.toString(), {
          headers: { accept: 'application/json', ...(isJwt ? { authorization: `Bearer ${TMDB_TOKEN}` } : {}) },
          signal,
        }),
      12000,
    );
    if (!response?.ok) return null;
    return response.json();
  }

  // No token here: ask Supabase's `tmdb` function, which has it.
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
      }),
    12000,
  );
  if (!response?.ok) return null;
  return response.json();
}

/** MovieBox's guest token: issued to anyone who asks, kept for the request. */
async function guestToken() {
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
      }),
    12000,
  );
  if (!response?.ok) return [];

  const body = await response.json();
  return body.data?.items ?? [];
}

/** lowercase, brackets and season markers off, punctuation collapsed. */
function normalize(value) {
  return value
    .toLowerCase()
    .replace(/\[[^\]]*\]/g, ' ')
    .replace(/\bs\d+(\s*-\s*s\d+)?\b/g, ' ')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/** The season range a MovieBox title advertises, e.g. "S1-S5" -> [1, 5]. */
function seasonRange(title) {
  const range = title.match(/\bS(\d+)\s*-\s*S(\d+)\b/i);
  if (range) return [Number(range[1]), Number(range[2])];
  const single = title.match(/\bS(\d+)\b/i);
  if (single) return [Number(single[1]), Number(single[1])];
  return null;
}

/** The four-digit year in a date, or 0. */
function yearOf(value) {
  const match = (value ?? '').match(/\b(19|20)\d{2}\b/);
  return match ? Number(match[0]) : 0;
}

/**
 * How well a MovieBox title answers the one TMDB named.
 *
 * A title that does not match at all scores -1 and is dropped: playing the
 * wrong show is worse than playing nothing. The Hindi marker is worth more
 * than a loose title match, because the whole point of this source is the dub.
 */
function score(item, title, type, season, year) {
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
      // show's first one, so a gap of a few years is normal.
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

/** Does this exact episode have a stream? A title that exists is not a source. */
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
      }),
    12000,
  );
  if (!response?.ok) return null;

  const body = await response.json();
  const streams = (body.data?.streams ?? []).filter((s) => Boolean(s.url));
  if (!body.data?.hasResource || !streams.length) return null;

  // Every quality the API offered, best first — the player's menu is built
  // from these.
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

/** The stream itself, proxied with Range support. */
async function proxyStream(req, res, target, referer) {
  if (!/^https:\/\/[a-z0-9.-]+\.(hakunaymatata\.com|aoneroom\.com|moviebox\.ph|mzfi\.me)\//i.test(target)) {
    return json(res, { error: 'host not allowed' }, 403);
  }

  // A seek, a closed tab or a dropped CDN ends a stream early: cancel the
  // download and end only this request, never the whole server.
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

/** The same request over HTTP/2, which some CDNs demand from datacenter IPs. */
function http2Status(target, referer) {
  return new Promise((resolve) => {
    let client;
    try {
      const parsed = new URL(target);
      client = http2.connect(parsed.origin);
      const req = client.request({
        ':path': parsed.pathname + parsed.search,
        ':method': 'GET',
        'user-agent': UA,
        ...(referer ? { referer } : {}),
        range: 'bytes=0-1023',
      });
      let status = null;
      req.on('response', (headers) => {
        status = headers[':status'] ?? null;
      });
      req.on('data', () => {});
      req.on('end', () => {
        client.close();
        resolve(status);
      });
      req.on('error', () => {
        client.close();
        resolve(null);
      });
      req.end();
    } catch {
      client?.close();
      resolve(null);
    }
  });
}

async function handle(req, res) {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, CORS);
    return res.end();
  }
  if (req.method !== 'GET') return json(res, { error: 'Method not allowed' }, 405);

  const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

  if (url.pathname === '/health') return json(res, { ok: true });

  /*
   * A one-request diagnosis: what IP this service egresses from, and what the
   * CDN answers that IP. The CDN blocks some ranges with 426, and this is how
   * that is told apart from a bad URL.
   */
  if (url.pathname === '/debug') {
    const ip = await withTimeout(
      (signal) => fetch('https://api.ipify.org?format=json', { signal }).then((r) => r.json()),
      8000,
    );
    const probe = (url.searchParams.get('u') ?? '').trim();
    let cdn = null;
    let cdn2 = null;
    if (probe) {
      const referer = url.searchParams.get('r') ?? '';
      const response = await withTimeout(
        (signal) =>
          fetch(probe, {
            headers: { 'user-agent': UA, referer },
            signal,
          }),
        12000,
      );
      cdn = response ? { status: response.status, type: response.headers.get('content-type') } : null;
      cdn2 = await http2Status(probe, referer);
    }
    return json(res, { ip, cdn, cdn2 });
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

  if (!/^\d+$/.test(tmdbId)) return json(res, { error: 'tmdb_id is required' }, 400);

  const details = await tmdbDetails(type, tmdbId);
  const title = details?.title || details?.name || details?.original_title || details?.original_name || '';
  if (!title) return json(res, { error: 'title not found' }, 404);

  const bearer = await guestToken();
  if (!bearer) return json(res, { error: 'MovieBox is not answering' }, 502);

  const year = yearOf(details?.release_date || details?.first_air_date);
  const wanted = type === 'tv' ? 2 : 1;
  const ranked = (await search(title, bearer))
    .filter((item) => item.subjectType === wanted && item.subjectId && item.detailPath)
    .map((item) => ({ item, score: score(item, title, type, season, year) }))
    .filter((entry) => entry.score >= 50)
    .sort((a, b) => b.score - a.score);

  const se = type === 'tv' ? season : 0;
  const ep = type === 'tv' ? episode : 0;

  for (const { item } of ranked.slice(0, 4)) {
    const check = await playCheck(item.subjectId, item.detailPath, se, ep, bearer);
    if (!check) continue;

    const base = `${req.headers['x-forwarded-proto'] || 'https'}://${req.headers.host}`;
    const sources = check.streams.map((stream) => ({
      name: 'Hindi Dub',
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

const server = createServer((req, res) => {
  handle(req, res).catch(() => {
    if (res.headersSent || res.destroyed) res.destroy();
    else json(res, { error: 'proxy failed' }, 502);
  });
});

server.listen(PORT, () => {
  console.log(`pingo-moviebox listening on ${PORT}`);
});
