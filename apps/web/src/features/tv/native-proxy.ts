import { Capacitor, registerPlugin } from '@capacitor/core';

/**
 * The native MovieBox proxy, on Android and iOS.
 *
 * The CDN behind MovieBox blocks datacenter ranges (Render/AWS 426, Cloudflare
 * 429) but allows a phone's own connection. The native plugin starts a
 * loopback server on the device, so the film is fetched from the phone's IP and
 * never touches Supabase.
 *
 * The port is dynamic, so it is published on `window.pingoDesktop` — the same
 * field the Electron preload uses — and `probeHindiSource` reads it from there.
 *
 * ## Why it is a promise, and why the probe waits for it
 *
 * It used to be started by PINGO TV's home and read by the player as a plain
 * value. A film opened before that start had answered (a link straight to a
 * title, the small player from a chat, a quick tap) found no port, so
 * MovieBox reported "no source"; going back and trying again worked, because by
 * then the server was up. Now the start is one shared promise, begun as early
 * as PINGO TV opens, and the probe waits for it.
 */
interface MovieBoxProxyPlugin {
  /** `warm`: this build fetches a film ahead and has `/warm` (older builds answer without it). */
  start(): Promise<{ port: number; warm?: boolean }>;
  stop(): Promise<void>;
}

const MovieBoxProxy = registerPlugin<MovieBoxProxyPlugin>('MovieBoxProxy');

type Shell = { pingoDesktop?: { movieboxPort?: number; movieboxWarm?: boolean } };

let starting: Promise<number | null> | null = null;

function publish(port: number, warm: boolean) {
  const w = window as unknown as Shell;
  w.pingoDesktop = { ...w.pingoDesktop, movieboxPort: port, movieboxWarm: warm };
}

/**
 * The proxy's port, starting it if it is not running. `null` where there is no
 * proxy at all (a browser). Shared: every caller waits on the same start.
 */
export function ensureMovieBoxProxy(): Promise<number | null> {
  const ready = (window as unknown as Shell).pingoDesktop?.movieboxPort;
  if (ready) return Promise.resolve(ready);
  if (!Capacitor.isNativePlatform()) return Promise.resolve(null);
  if (!starting) {
    starting = MovieBoxProxy.start()
      .then(({ port, warm }) => {
        if (port > 0) {
          publish(port, warm === true);
          return port;
        }
        starting = null;
        return null;
      })
      .catch(() => {
        // The plugin is not in this build, or it could not bind: try again next time.
        starting = null;
        return null;
      });
  }
  return starting;
}

/**
 * The server stopped answering (the system closed it while the app slept):
 * forget the port and start it again. The plugin hands back the running port
 * if it was in fact fine.
 */
export function restartMovieBoxProxy(): Promise<number | null> {
  if (!Capacitor.isNativePlatform()) return Promise.resolve(null);
  const w = window as unknown as Shell;
  if (w.pingoDesktop) delete w.pingoDesktop.movieboxPort;
  starting = null;
  return ensureMovieBoxProxy();
}

/** Start the proxy as PINGO TV opens, so the first film does not wait for it. */
export async function startNativeMovieBoxProxy(): Promise<void> {
  await ensureMovieBoxProxy();
}
