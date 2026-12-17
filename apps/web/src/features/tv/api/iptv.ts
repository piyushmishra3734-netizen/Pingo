import type { NewsChannel } from '../types.js';

/**
 * Live news channels, from iptv-org's public API.
 *
 * The API is four static JSON files on GitHub Pages: channels, feeds (which
 * carry the language), streams (the HLS URL plus the referrer / user-agent the
 * stream needs) and logos. They are large — channels is 8 MB, feeds 8 MB — so
 * the filtered answer is cached for six hours and the raw files are never kept.
 *
 * Filter: country=IN, category=news, language=hin.
 */

const API = 'https://iptv-org.github.io/api';
const CACHE_KEY = 'pingo.tv.news.v1';
const CACHE_TTL = 6 * 60 * 60 * 1000;

interface RawChannel {
  id: string;
  name: string;
  country: string;
  categories?: string[];
}

interface RawFeed {
  channel: string | null;
  languages?: string[];
}

interface RawStream {
  channel: string | null;
  url: string;
  referrer?: string | null;
  user_agent?: string | null;
}

interface RawLogo {
  channel: string | null;
  url: string;
  in_use?: boolean;
}

let memory: { at: number; data: NewsChannel[] } | null = null;

export async function fetchNewsChannels(): Promise<NewsChannel[]> {
  if (memory && Date.now() - memory.at < CACHE_TTL) return memory.data;

  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { at: number; data: NewsChannel[] };
      if (Date.now() - parsed.at < CACHE_TTL) {
        memory = parsed;
        return parsed.data;
      }
    }
  } catch {
    // No cache, or it is unreadable: fetch.
  }

  const [channels, feeds, streams, logos] = await Promise.all([
    fetch(`${API}/channels.json`).then((r) => r.json()) as Promise<RawChannel[]>,
    fetch(`${API}/feeds.json`).then((r) => r.json()) as Promise<RawFeed[]>,
    fetch(`${API}/streams.json`).then((r) => r.json()) as Promise<RawStream[]>,
    fetch(`${API}/logos.json`).then((r) => r.json()) as Promise<RawLogo[]>,
  ]);

  const hindi = new Set(feeds.filter((f) => (f.languages ?? []).includes('hin')).map((f) => f.channel));
  const news = channels.filter(
    (c) => c.country === 'IN' && (c.categories ?? []).includes('news') && hindi.has(c.id),
  );
  const ids = new Set(news.map((c) => c.id));

  const streamByChannel = new Map<string, RawStream>();
  for (const s of streams) {
    if (s.channel && ids.has(s.channel) && !streamByChannel.has(s.channel)) streamByChannel.set(s.channel, s);
  }
  const logoByChannel = new Map<string, string>();
  for (const l of logos) {
    if (l.channel && ids.has(l.channel) && !logoByChannel.has(l.channel)) logoByChannel.set(l.channel, l.url);
  }

  const data: NewsChannel[] = [];
  for (const c of news) {
    const s = streamByChannel.get(c.id);
    if (!s) continue;
    data.push({
      id: c.id,
      name: c.name,
      logo: logoByChannel.get(c.id) ?? null,
      stream: s.url,
      referrer: s.referrer ?? null,
      userAgent: s.user_agent ?? null,
      categories: c.categories ?? [],
      country: c.country,
      language: 'hin',
    });
  }
  data.sort((a, b) => a.name.localeCompare(b.name));

  memory = { at: Date.now(), data };
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(memory));
  } catch {
    // Storage full: memory is enough.
  }
  return data;
}

/**
 * The channel's stream, through the local proxy.
 *
 * The proxy forwards the channel's own referrer and user-agent, which many
 * broadcasters demand. Without a local proxy (a plain browser) there is no
 * stream to hand back.
 */
export function liveProxyUrl(channel: NewsChannel): string | null {
  const port = (window as unknown as { pingoDesktop?: { movieboxPort?: number } }).pingoDesktop?.movieboxPort;
  if (!port) return null;
  const query = new URLSearchParams({ u: channel.stream });
  if (channel.referrer) query.set('r', channel.referrer);
  if (channel.userAgent) query.set('ua', channel.userAgent);
  return `http://127.0.0.1:${port}/live?${query}`;
}
