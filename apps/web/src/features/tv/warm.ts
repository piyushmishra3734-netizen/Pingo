/**
 * Getting there first: a TLS connection takes a few round trips, and on a
 * phone network each one is 100-300 ms. Opening the connection to a host
 * while the person is still looking at a title means the poster, the TMDB
 * answer and the film's first request do not each pay for it again.
 *
 * `<link rel="preconnect">` once per origin - the browser keeps it warm for a
 * while and drops it if nothing comes; it costs one idle socket at most.
 */

const warmed = new Set<string>();

export function warmOrigin(url: string | null | undefined): void {
  if (!url || typeof document === 'undefined') return;
  let origin: string;
  try {
    origin = new URL(url, location.href).origin;
  } catch {
    return;
  }
  if (!origin.startsWith('http') || origin === location.origin || warmed.has(origin)) return;
  warmed.add(origin);
  const link = document.createElement('link');
  link.rel = 'preconnect';
  link.href = origin;
  link.crossOrigin = 'anonymous';
  document.head.appendChild(link);
  // An older browser without preconnect still gets the name looked up.
  const dns = document.createElement('link');
  dns.rel = 'dns-prefetch';
  dns.href = origin;
  document.head.appendChild(dns);
}

/** The hosts every PINGO TV screen talks to: posters and the TMDB proxy. */
export function warmTvBasics(): void {
  warmOrigin('https://image.tmdb.org');
  warmOrigin(import.meta.env.VITE_SUPABASE_URL as string | undefined);
}
