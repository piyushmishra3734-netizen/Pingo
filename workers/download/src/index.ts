/**
 * PINGO's download endpoint.
 *
 * ## Why a Worker rather than a public bucket
 *
 * An R2 bucket can be exposed directly, and that would hand out a URL nobody
 * would want to type and no control over how the file arrives. This gives a
 * branded address, forces the download rather than letting a browser guess, and
 * keeps the storage private - the bucket is reachable only through this.
 *
 * ## One filename, forever
 *
 * The Worker always serves the object named `PINGO.apk`. Publishing a new
 * version is `wrangler r2 object put` and nothing else: no deploy, no edit to
 * the website, no link to update. A versioned filename would move the URL every
 * release and break whatever was pointing at it - which is exactly how the
 * previous channel broke.
 */

interface Env {
  APKS: R2Bucket;
}

/** The single object this endpoint is about. */
/** Each download the Worker serves: one object per platform, always the latest. */
const FILES: Record<string, { key: string; type: string; inline?: boolean }> = {
  '/': { key: 'PINGO.apk', type: 'application/vnd.android.package-archive' },
  '/android': { key: 'PINGO.apk', type: 'application/vnd.android.package-archive' },
  /*
   * What the newest Android build is: version, size, SHA-256, a few lines on what
   * changed. Written by the release script next to the APK. The app reads it to
   * learn whether it is behind and to update itself (apps/web/src/features/updates/
   * app-update.ts) - from here, so none of it touches the database.
   */
  '/latest.json': { key: 'latest.json', type: 'application/json; charset=utf-8', inline: true },
  // PINGO for Windows: the installer built from `desktop/`.
  '/windows': { key: 'PINGO-Setup.exe', type: 'application/vnd.microsoft.portable-executable' },
};

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url);

    // Live updates of the Android app's web files: see ota() below.
    if (url.pathname.startsWith('/ota/')) return ota(request, url, env);

    // Anything that is not the Android download is not this Worker's business.
    const file = FILES[url.pathname];
    if (!file) {
      return new Response('Not found', { status: 404 });
    }

    /*
     * HEAD is answered without reading the body.
     *
     * Download managers and link previewers ask for the size before committing
     * to the transfer, and streaming twenty-four megabytes to answer a question
     * about its length is waste that shows up as a slow first byte.
     */
    if (request.method === 'HEAD') {
      const head = await env.APKS.head(file.key);
      if (!head) return new Response('Not found', { status: 404 });
      return new Response(null, { status: 200, headers: headersFor(head, file) });
    }

    if (request.method !== 'GET') {
      return new Response('Method not allowed', { status: 405, headers: { Allow: 'GET, HEAD' } });
    }

    /*
     * Range requests are honoured, and only when actually made.
     *
     * A dropped connection on a mobile network is normal, and without range
     * support a resumed download restarts from zero - on 24 MB over a poor
     * signal that can mean it never finishes.
     *
     * Handing R2 the whole header set unconditionally made it answer every
     * plain GET with a 206 and a Content-Range, which is a lie - nobody
     * requested a partial response. Android's download manager is entitled to
     * reject that, and a downloader that refuses the file outright is a worse
     * failure than one that cannot resume.
     */
    const wantsRange = request.headers.has('range');
    const object = await env.APKS.get(file.key, {
      ...(wantsRange ? { range: request.headers } : {}),
      onlyIf: request.headers,
    });

    if (!object) {
      return new Response('No build has been published yet.', { status: 404 });
    }

    // `body` is absent when `onlyIf` matched - the client already has it.
    if (!('body' in object) || !object.body) {
      return new Response(null, { status: 304, headers: headersFor(object, file) });
    }

    return new Response(object.body, {
      // Driven by what the client asked for, not by what R2 reports: R2 sets
      // a range on the object even for a whole-file read, so trusting it made
      // every plain download a 206.
      status: wantsRange ? 206 : 200,
      headers: headersFor(object, file),
    });
  },
};

function headersFor(object: R2Object, file: { key: string; type: string; inline?: boolean }): Headers {
  const headers = new Headers();
  object.writeHttpMetadata(headers);

  headers.set('etag', object.httpEtag);
  headers.set('content-type', file.type);

  /*
   * `attachment` is what makes the phone download instead of trying to render
   * it, and the filename is what it lands in the downloads folder as.
   */
  if (!file.inline) headers.set('content-disposition', `attachment; filename="${file.key}"`);

  // Resumable downloads need the server to say it supports them.
  headers.set('accept-ranges', 'bytes');

  /*
   * Five minutes, not a year.
   *
   * The URL is stable and the file behind it changes, which is the opposite of
   * what long caching assumes. Short enough that a new release reaches people
   * quickly; long enough that a retry does not re-fetch from origin.
   */
  // A description of the latest build is read at every launch, so it is allowed to be a minute old, not five.
  headers.set('cache-control', file.inline ? 'public, max-age=60' : 'public, max-age=300');

  /*
   * The download page asks for the size with a cross-origin HEAD, so the
   * browser needs permission to read the response at all -- and Content-Length
   * is not exposed by default even when it is present on the wire.
   */
  headers.set('access-control-allow-origin', '*');
  headers.set('access-control-expose-headers', 'content-length, content-disposition');

  return headers;
}

/*
 * ## Live updates (`/ota/...`)
 *
 * The Android app's web half updates without a new APK (CapacitorUpdater, see
 * apps/web/capacitor.config.ts). `scripts/release-ota.mjs` uploads each file of
 * a web build under its SHA-256 - `ota/files/<sha256>` - and then
 * `ota/manifest.json`, the list of path -> hash for that build.
 *
 * - `POST /ota/updates`: the app asks, with its native versionCode and the web
 *   build it runs. The answer is "up to date", or the newest build's manifest.
 *   The plugin downloads only the hashes it does not already have - in the APK
 *   or from an earlier update - so a release that changed three chunks costs a
 *   phone three chunks, not the whole app.
 * - `GET /ota/files/<sha256>`: one file. Named by its content, so it never
 *   changes and is cached for a year.
 */

interface OtaManifest {
  /** "2.26.46.1+2ff8c5a": the native version it was built beside, + the web build. */
  version: string;
  /** The web build (commit), as the running app reports it. */
  build: string;
  /** Lowest Android versionCode whose native code this web build works with. */
  nativeMin: number;
  /** [path inside the bundle, sha256] */
  files: [string, string][];
}

const OTA_ORIGIN = 'https://download.pingochat.xyz';

async function ota(request: Request, url: URL, env: Env): Promise<Response> {
  const file = /^\/ota\/files\/([0-9a-f]{64})$/.exec(url.pathname);
  if (file && (request.method === 'GET' || request.method === 'HEAD')) {
    const object = await env.APKS.get(`ota/files/${file[1]}`);
    if (!object) return new Response('Not found', { status: 404 });
    return new Response(request.method === 'HEAD' ? null : object.body, {
      headers: {
        'content-type': object.httpMetadata?.contentType ?? 'application/octet-stream',
        'cache-control': 'public, max-age=31536000, immutable',
        etag: object.httpEtag,
      },
    });
  }

  // The live manifest, for the release script to see which files are already up.
  if (url.pathname === '/ota/manifest.json' && request.method === 'GET') {
    const stored = await env.APKS.get('ota/manifest.json');
    if (!stored) return new Response('{}', { status: 404, headers: { 'content-type': 'application/json' } });
    return new Response(stored.body, { headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });
  }

  if (url.pathname !== '/ota/updates' || request.method !== 'POST') {
    return new Response('Not found', { status: 404 });
  }

  const ask = (await request.json().catch(() => ({}))) as Record<string, unknown>;
  const running = String(ask['version_name'] ?? '');
  const upToDate = (message: string) =>
    Response.json({ kind: 'up_to_date', error: 'no_new_version_available', message, version: running });

  const stored = await env.APKS.get('ota/manifest.json');
  if (!stored) return upToDate('No live update has been published.');
  const manifest = (await stored.json()) as OtaManifest;

  // Native code this build relies on may not be in an older APK: those phones need the APK update instead.
  const versionCode = Number.parseInt(String(ask['version_code'] ?? '0'), 10) || 0;
  if (versionCode < manifest.nativeMin) return upToDate('This build needs a newer app.');

  // Already on it: the bundle it runs, or the web build inside the APK it was installed with.
  if (running === manifest.version || String(ask['custom_id'] ?? '') === manifest.build) {
    return upToDate('Up to date.');
  }

  return Response.json({
    version: manifest.version,
    url: '',
    manifest: manifest.files.map(([name, hash]) => ({
      file_name: name,
      file_hash: hash,
      download_url: `${OTA_ORIGIN}/ota/files/${hash}`,
    })),
  });
}
