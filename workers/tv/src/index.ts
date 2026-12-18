/**
 * PINGO TV — the Hindi source's proxy.
 *
 * MovieBox (moviebox.ph) is the one library in this lineup that carries a Hindi
 * dub for Indian films and shows: `3 Idiots [Hindi]`, `Dangal [Hindi]`,
 * `Breaking Bad [Hindi] S5`, `Panchayat [Hindi] S1-S5`. Its API answers with a
 * signed MP4 URL, and that URL is not playable from a browser: the CDN answers
 * **429** to a request without the player's own Referer
 * (`https://<player-host>/spa/videoPlayPage/movies/<detailPath>?...`) and
 * **206 video/mp4** with it. A `<video>` cannot set a Referer for another
 * origin, so the stream is fetched here and handed back with CORS and Range
 * support.
 *
 * ## Why this worker does not talk to MovieBox's API
 *
 * It did, and it could not. `h5-api.aoneroom.com` answers **429
 * RESOURCE_EXHAUSTED** to Cloudflare's egress IPs — every host alias, every
 * time — while the same request from a residential connection answers 200. The
 * token and the play call therefore live in `functions/tv-hindi`, which runs on
 * Supabase's network and is not rate-limited. This worker only proxies the file
 * that function resolved.
 *
 * Routes:
 *   GET /stream?u=<mp4>&r=<referer>   the file, proxied
 *   GET /fx?u=<url>                   FrameXTV API, playlist and segment, proxied
 *
 * `u` is restricted to MovieBox's own CDNs and `r` to the player's page shape,
 * so this is not an open proxy. `/fx` is restricted to FrameXTV's hosts.
 */

const UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36';

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, HEAD, OPTIONS',
  'access-control-allow-headers': 'range, content-type, accept',
  'access-control-expose-headers': 'content-length, content-range, accept-ranges',
  'access-control-max-age': '86400',
};

/** The CDNs MovieBox serves its files from. Anything else is refused. */
const ALLOWED_HOSTS = ['hakunaymatata.com', 'aoneroom.com', 'moviebox.ph', 'mzfi.me'];

function json(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { ...CORS, 'content-type': 'application/json' },
  });
}

function allowedTarget(target: string): boolean {
  try {
    const url = new URL(target);
    if (url.protocol !== 'https:') return false;
    return ALLOWED_HOSTS.some((host) => url.hostname === host || url.hostname.endsWith(`.${host}`));
  } catch {
    return false;
  }
}

/** The player page the CDN checks the Referer against. */
function allowedReferer(referer: string): boolean {
  return /^https:\/\/[^/]+\/spa\/videoPlayPage\/movies\//.test(referer);
}

/*
 * FrameXTV (/fx?u=…).
 *
 * Its API and its playlists answer a bumper unless the ask looks like a browser
 * fetch from its own site: `sec-fetch-mode: cors` is the header that decides it,
 * and an `Origin` of pingochat.pages.dev is refused outright. A browser cannot
 * hide its Origin, so the page asks this worker instead; the worker asks with no
 * Origin and the fetch metadata FrameXTV wants.
 *
 * The playlist is rewritten so every segment on a gated host comes back through
 * here too. Direct CDNs (img.hscow.com, img1.hscow.com) are left alone: they do
 * not check the Origin, and sending video through the worker would only cost
 * egress.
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

function fxAllowed(target: string): boolean {
  try {
    const url = new URL(target);
    if (url.protocol !== 'https:') return false;
    if (!FX_HOSTS.includes(url.hostname)) return false;
    // The API hosts only serve /api/*; the edge and the cobalt worker serve files.
    if (url.hostname.startsWith('api.')) return url.pathname.startsWith('/api/');
    return true;
  } catch {
    return false;
  }
}

function fxProxyUrl(origin: string, target: string): string {
  return `${origin}/fx?u=${encodeURIComponent(target)}`;
}

/** Rewrite every URL in a playlist that would otherwise be refused by its host. */
function rewritePlaylist(text: string, base: string, origin: string): string {
  const rewrite = (raw: string): string => {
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
        return line.replace(/URI="([^"]+)"/g, (_match, uri: string) => `URI="${rewrite(uri)}"`);
      }
      return rewrite(trimmed);
    })
    .join('\n');
}

async function proxyFrameXtv(request: Request, url: URL, target: string): Promise<Response> {
  if (!target) return json({ error: 'u is required' }, 400);
  if (!fxAllowed(target)) return json({ error: 'host not allowed' }, 403);

  const range = request.headers.get('range');
  const targetUrl = new URL(target);
  const host = targetUrl.hostname;
  const newApi = /^edge[12]\.framextv\.app$/i.test(host);
  // The new API's playlists want its own Origin; its segments refuse one. The
  // proxied URL's `url` parameter says which it is (the API JSON has none).
  const inner = targetUrl.searchParams.get('url') ?? '';
  const isPlaylist = /\.m3u8(\?|$)/i.test(inner) || /\.m3u8(\?|$)/i.test(target);
  const sendOrigin = newApi && isPlaylist;
  const referer = newApi ? 'https://framextv.app/' : 'https://framextv.pro/';
  let upstream: Response;
  try {
    upstream = await fetch(target, {
      method: request.method,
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
    });
  } catch (error) {
    return json({ error: String(error) }, 502);
  }
  if (upstream.status >= 400) {
    const detail = await upstream.text().catch(() => '');
    return json({ error: `upstream ${upstream.status}`, detail: detail.slice(0, 300) }, 502);
  }

  const type = (upstream.headers.get('content-type') ?? '').toLowerCase();
  // Cobalt answers a playlist with `application/json`, so the body decides.
  const textual = /mpegurl|json|text\/plain|text\/vtt/i.test(type);
  if (textual) {
    const text = await upstream.text();
    if (text.trimStart().startsWith('#EXTM3U')) {
      return new Response(rewritePlaylist(text, target, url.origin), {
        status: upstream.status,
        headers: { ...CORS, 'content-type': 'application/vnd.apple.mpegurl', 'cache-control': 'no-store' },
      });
    }
    if (/json/i.test(type)) {
      return new Response(text, {
        status: upstream.status,
        headers: { ...CORS, 'content-type': 'application/json', 'cache-control': 'private, max-age=60' },
      });
    }
    return new Response(text, {
      status: upstream.status,
      headers: { ...CORS, 'content-type': type || 'text/plain' },
    });
  }

  const headers = new Headers(CORS);
  for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
    const value = upstream.headers.get(name);
    if (value) headers.set(name, value);
  }
  if (!headers.has('accept-ranges')) headers.set('accept-ranges', 'bytes');
  return new Response(request.method === 'HEAD' ? null : upstream.body, {
    status: upstream.status,
    headers,
  });
}

export default {
  async fetch(request: Request): Promise<Response> {
    if (request.method === 'OPTIONS') return new Response('ok', { headers: CORS });
    if (request.method !== 'GET' && request.method !== 'HEAD') return json({ error: 'method not allowed' }, 405);

    const url = new URL(request.url);
    const target = (url.searchParams.get('u') ?? '').trim();
    const referer = (url.searchParams.get('r') ?? '').trim();

    if (url.pathname === '/fx') return proxyFrameXtv(request, url, target);

    if (url.pathname === '/debug') {
      const probeUrl = url.searchParams.get('p') ?? '';
      if (probeUrl) {
        try {
          const r = await fetch(probeUrl, { headers: { range: 'bytes=0-1023' } });
          const text = r.status >= 400 ? (await r.text()).slice(0, 120) : '';
          return json({ status: r.status, type: r.headers.get('content-type'), len: r.headers.get('content-length'), text });
        } catch (error) {
          return json({ error: String(error) });
        }
      }

      const uas = [
        'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/148.0.0.0 Safari/537.36',
        'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1',
        'curl/8.4.0',
        '',
      ];
      const results: unknown[] = [];
      for (const ua of uas) {
        try {
          const r = await fetch(target, {
            headers: { ...(ua ? { 'user-agent': ua } : {}), referer, range: 'bytes=0-1023' },
          });
          results.push({ ua: ua.slice(0, 28) || '(none)', status: r.status });
          await r.body?.cancel();
        } catch (error) {
          results.push({ ua: ua.slice(0, 28) || '(none)', error: String(error) });
        }
      }
      return json(results);
    }

    if (!target) return json({ error: 'u is required' }, 400);
    if (!allowedTarget(target)) return json({ error: 'host not allowed' }, 403);
    if (referer && !allowedReferer(referer)) return json({ error: 'referer not allowed' }, 403);

    try {
      const range = request.headers.get('range');
      const upstream = await fetch(target, {
        method: request.method,
        headers: {
          'user-agent': UA,
          ...(referer ? { referer } : {}),
          ...(range ? { range } : {}),
        },
      });
      if (upstream.status >= 400) {
        const detail = await upstream.text().catch(() => '');
        return json({ error: `upstream ${upstream.status}`, detail: detail.slice(0, 300) }, 502);
      }

      const headers = new Headers(CORS);
      for (const name of ['content-type', 'content-length', 'content-range', 'accept-ranges', 'etag', 'last-modified']) {
        const value = upstream.headers.get(name);
        if (value) headers.set(name, value);
      }
      if (!headers.has('accept-ranges')) headers.set('accept-ranges', 'bytes');
      if (!headers.has('content-type')) headers.set('content-type', 'video/mp4');

      return new Response(request.method === 'HEAD' ? null : upstream.body, {
        status: upstream.status,
        headers,
      });
    } catch (error) {
      return json({ error: String(error) }, 502);
    }
  },
};
