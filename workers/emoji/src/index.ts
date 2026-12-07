/**
 * PINGO's animated emoji: Noto's Lottie animations, out of R2.
 *
 * ## Routes
 *
 *   GET /noto/<code>.json   one animation, e.g. /noto/1f602.json for 😂
 *   GET /noto/pack          all of them at once, for "download for offline"
 *
 * `<code>` is Noto's own file name: the code points in lowercase hex, joined
 * by `_`, without U+FE0F (`2764_200d_1f525` is ❤️‍🔥). The app knows which
 * codes exist, so a request for one that does not is a mistake, and a 404.
 *
 * ## The pack
 *
 * One line per emoji, `<code>\t<animation JSON>`, the whole file gzipped once
 * at upload: 846 animations, 62MB as JSON, 8.7MB on the wire. It is stored
 * gzipped and handed over as `Content-Encoding: gzip` untouched (`encodeBody:
 * 'manual'`), so the browser unpacks it and the app reads it line by line into
 * the device's cache - never the whole 62MB in memory at once.
 *
 * ## Layout in the bucket
 *
 *   emoji/noto/<code>.json
 *   emoji/noto/pack.ndjson.gz
 *
 * Read-only and public: these are Google's published files and anybody can
 * fetch them from Google anyway. Cached for a year - an animation for a given
 * code never changes; a new Noto release would go under a new folder.
 */

interface Env {
  EMOJI: R2Bucket;
}

const CODE = /^[0-9a-f]{2,6}(?:_[0-9a-f]{2,6}){0,9}$/;

const BASE_HEADERS = {
  'Access-Control-Allow-Origin': '*',
  'Cross-Origin-Resource-Policy': 'cross-origin',
  'X-Content-Type-Options': 'nosniff',
};

function plain(status: number, text: string): Response {
  return new Response(text, { status, headers: { ...BASE_HEADERS, 'Content-Type': 'text/plain; charset=utf-8' } });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method === 'OPTIONS') {
      return new Response(null, {
        status: 204,
        headers: { ...BASE_HEADERS, 'Access-Control-Allow-Methods': 'GET, HEAD, OPTIONS', 'Access-Control-Max-Age': '86400' },
      });
    }
    if (request.method !== 'GET' && request.method !== 'HEAD') return plain(405, 'Method not allowed');

    const path = new URL(request.url).pathname;

    if (path === '/noto/pack') {
      const object = await env.EMOJI.get('emoji/noto/pack.ndjson.gz');
      if (!object) return plain(404, 'Not found');
      return new Response(request.method === 'HEAD' ? null : object.body, {
        headers: {
          ...BASE_HEADERS,
          'Content-Type': 'application/x-ndjson; charset=utf-8',
          'Content-Encoding': 'gzip',
          'Content-Length': String(object.size),
          // A day, not a year: the pack is one name and could be replaced.
          'Cache-Control': 'public, max-age=86400',
          ETag: object.httpEtag,
        },
        // Already gzipped in the bucket: pass it through, do not compress again.
        encodeBody: 'manual',
      });
    }

    const match = /^\/noto\/([0-9a-f_]+)\.json$/.exec(path);
    if (!match || !CODE.test(match[1]!)) return plain(404, 'Not found');

    const object = await env.EMOJI.get(`emoji/noto/${match[1]}.json`);
    if (!object) return plain(404, 'Not found');
    return new Response(request.method === 'HEAD' ? null : object.body, {
      headers: {
        ...BASE_HEADERS,
        'Content-Type': 'application/json; charset=utf-8',
        'Cache-Control': 'public, max-age=31536000, immutable',
        ETag: object.httpEtag,
      },
    });
  },
} satisfies ExportedHandler<Env>;
