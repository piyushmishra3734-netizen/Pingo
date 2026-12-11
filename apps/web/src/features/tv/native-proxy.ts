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
 */
interface MovieBoxProxyPlugin {
  start(): Promise<{ port: number }>;
  stop(): Promise<void>;
}

const MovieBoxProxy = registerPlugin<MovieBoxProxyPlugin>('MovieBoxProxy');

let started = false;

/** Start the proxy once, and tell the probe where it is. */
export async function startNativeMovieBoxProxy(): Promise<void> {
  if (started || !Capacitor.isNativePlatform()) return;
  try {
    const { port } = await MovieBoxProxy.start();
    if (port > 0) {
      const existing = (window as unknown as { pingoDesktop?: { movieboxPort?: number } }).pingoDesktop;
      (window as unknown as { pingoDesktop?: { movieboxPort?: number } }).pingoDesktop = {
        ...existing,
        movieboxPort: port,
      };
      started = true;
    }
  } catch {
    // The plugin is not in this build; the Supabase function is the fallback.
  }
}
