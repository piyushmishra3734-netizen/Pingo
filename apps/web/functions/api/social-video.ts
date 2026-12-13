/**
 * A video from a post on X, passed through here when it will not load straight
 * from X.
 *
 *   GET /api/social-video?u=https%3A%2F%2Fvideo.twimg.com%2F...mp4
 *
 * X's video host answers 403 to any request that carries another site's
 * address as its Referer, and a page cannot drop the Referer from a <video>
 * the way it can from an <img>. The player first tries the file directly with
 * the page's referrer policy switched off; this is the fallback for a browser
 * or app view that sends one anyway. A Worker's own fetch sends no Referer.
 *
 * Only an https .mp4 on X's video host is read, only a `video/*` answer is
 * passed on, and a Range request is forwarded so the player can seek and start
 * playing before the whole file is in. The body streams through untouched.
 */

const TIMEOUT_MS = 8000;
const HOSTS = ['video.twimg.com'];

export function isAllowedProxyVideo(url: string): boolean {
  try {
    const parsed = new URL(url);
    return parsed.protocol === 'https:' && HOSTS.includes(parsed.hostname.toLowerCase()) && parsed.pathname.toLowerCase().endsWith('.mp4');
  } catch {
    return false;
  }
}

/** The reason is for whoever opens the address by hand; a player only sees the status. */
const nothing = (status = 404, reason = 'not found') =>
  new Response(reason, {
    status,
    headers: { 'Content-Type': 'text/plain', 'Access-Control-Allow-Origin': '*', 'Cache-Control': 'public, max-age=300' },
  });

const PASSED = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'last-modified', 'etag'];

export const onRequestGet = async (context: { request: Request }): Promise<Response> => {
  const target = new URL(context.request.url).searchParams.get('u') ?? '';
  if (!isAllowedProxyVideo(target)) return nothing(404, 'not an X video');
  const range = context.request.headers.get('range');
  /* The timeout covers the wait for the answer, not the stream after it. */
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(target, {
      signal: controller.signal,
      // `manual`, not `error`, which Workers does not implement. A redirect is not 200/206, so it is refused below.
      redirect: 'manual',
      // A browser-like User-Agent: X's host turns away requests that carry none.
      headers: {
        Accept: 'video/mp4,video/*;q=0.9,*/*;q=0.5',
        'User-Agent': 'Mozilla/5.0 (compatible; PingoBot/1.0; +https://pingochat.xyz)',
        ...(range ? { Range: range } : {}),
      },
    });
    clearTimeout(timer);
    const type = res.headers.get('content-type') ?? '';
    if ((res.status !== 200 && res.status !== 206) || !type.startsWith('video/')) return nothing(res.status === 416 ? 416 : 404, `X answered ${res.status} ${type}`.trim());
    const headers = new Headers({
      'Access-Control-Allow-Origin': '*',
      'Cache-Control': 'public, max-age=86400',
      'X-Content-Type-Options': 'nosniff',
    });
    for (const name of PASSED) {
      const value = res.headers.get(name);
      if (value) headers.set(name, value);
    }
    if (!headers.has('accept-ranges')) headers.set('Accept-Ranges', 'bytes');
    return new Response(res.body, { status: res.status, headers });
  } catch {
    clearTimeout(timer);
    return nothing(502, 'X did not answer');
  }
};
