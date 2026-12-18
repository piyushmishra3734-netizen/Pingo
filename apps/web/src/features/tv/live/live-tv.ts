/**
 * PINGO TV's live channels: news and sports, from `public/live-tv.json`
 * (built by scripts/live-tv.mjs from famelack's dataset and iptv-org, checked
 * daily). The file sits next to the app on Cloudflare Pages, so reading it
 * costs nothing but a cached download.
 *
 * Today's matches come from TheSportsDB's free test key, read by the browser
 * directly (it allows any origin).
 */

export interface LiveChannel {
  id: string;
  name: string;
  /** ISO-ish country code from iptv-org (`uk`, not `gb`). Empty: international. */
  country: string;
  languages: string[];
  logo?: string;
  /** The channel's YouTube live: only its picture and title, never played. */
  youtube?: { id: string; title: string };
  /** A playlist that loads in the browser (https, CORS). */
  hls?: string;
  geoBlocked?: boolean;
}

export interface LiveTvData {
  generatedAt: string;
  news: LiveChannel[];
  sports: LiveChannel[];
}

let cached: Promise<LiveTvData> | undefined;

export function loadLiveTv(): Promise<LiveTvData> {
  cached ??= fetch('/live-tv.json', { cache: 'no-cache' })
    .then((response) => (response.ok ? (response.json() as Promise<LiveTvData>) : Promise.reject(new Error('no live tv'))))
    // Only what the PINGO player can play: the broadcaster's own stream.
    .then((data) => ({ ...data, news: data.news.filter((channel) => channel.hls), sports: data.sports.filter((channel) => channel.hls) }))
    .catch(() => {
      cached = undefined;
      return { generatedAt: '', news: [], sports: [] };
    });
  return cached;
}

/** A frame from the channel right now, where YouTube has one; else nothing (the card shows the logo). */
export function liveThumb(channel: LiveChannel): string | undefined {
  return channel.youtube ? `https://i.ytimg.com/vi/${channel.youtube.id}/hqdefault_live.jpg` : undefined;
}

/** What is on, in a line: the live video's own title, cleaned of the channel's name and hashtags. */
export function nowLine(channel: LiveChannel): string | undefined {
  const raw = channel.youtube?.title;
  if (!raw) return undefined;
  const cleaned = raw
    .replace(/#\S+/g, '')
    .replace(new RegExp(`^${channel.name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\s*(live\\s*(tv)?)?\\s*[:|\\-–]*\\s*`, 'i'), '')
    .replace(/^\s*live\s*(tv)?\s*[:|\-–]+\s*/i, '')
    .replace(/\s{2,}/g, ' ')
    .trim();
  return cleaned || undefined;
}

const names = typeof Intl !== 'undefined' && 'DisplayNames' in Intl ? new Intl.DisplayNames(['en'], { type: 'region' }) : undefined;

export function countryName(code: string): string {
  if (!code) return 'International';
  const region = code.toUpperCase() === 'UK' ? 'GB' : code.toUpperCase();
  try {
    return names?.of(region) ?? region;
  } catch {
    return region;
  }
}

/** India first, then Pakistan, then everyone else by how many channels they have. */
const PINNED = ['in', 'pk'];

export function byCountry(channels: LiveChannel[]): { country: string; channels: LiveChannel[] }[] {
  const groups = new Map<string, LiveChannel[]>();
  for (const channel of channels) {
    const list = groups.get(channel.country) ?? [];
    list.push(channel);
    groups.set(channel.country, list);
  }
  return [...groups]
    .map(([country, list]) => ({ country, channels: list }))
    .sort((a, b) => {
      const pa = PINNED.indexOf(a.country);
      const pb = PINNED.indexOf(b.country);
      if (pa !== -1 || pb !== -1) return (pa === -1 ? 99 : pa) - (pb === -1 ? 99 : pb);
      return b.channels.length - a.channels.length || countryName(a.country).localeCompare(countryName(b.country));
    });
}

// ---- today's matches ---------------------------------------------------------

export interface Fixture {
  id: string;
  sport: 'Cricket' | 'Soccer';
  league: string;
  home: string;
  away: string;
  homeBadge?: string;
  awayBadge?: string;
  /** Kick-off, ms. */
  at: number;
  status: string;
  homeScore?: string;
  awayScore?: string;
  thumb?: string;
}

const SPORTSDB = 'https://www.thesportsdb.com/api/v1/json/123';

let fixtures: Promise<Fixture[]> | undefined;

/** TheSportsDB times are UTC, sometimes without saying so. */
const utc = (stamp: string) => Date.parse(/(Z|[+-]\d\d:?\d\d)$/.test(stamp) ? stamp : `${stamp}Z`);

export function loadFixtures(): Promise<Fixture[]> {
  fixtures ??= (async () => {
    const day = new Date();
    const iso = (date: Date) => date.toISOString().slice(0, 10);
    const days = [iso(day), iso(new Date(day.getTime() + 24 * 60 * 60 * 1000))];
    const requests = (['Cricket', 'Soccer'] as const).flatMap((sport) =>
      days.map(async (d) => {
        const response = await fetch(`${SPORTSDB}/eventsday.php?d=${d}&s=${sport}`);
        if (!response.ok) return [];
        const body = (await response.json()) as { events?: Record<string, string | null>[] | null };
        return (body.events ?? []).map((event): Fixture => ({
          id: String(event.idEvent),
          sport,
          league: String(event.strLeague ?? ''),
          home: String(event.strHomeTeam ?? ''),
          away: String(event.strAwayTeam ?? ''),
          ...(event.strHomeTeamBadge ? { homeBadge: event.strHomeTeamBadge } : {}),
          ...(event.strAwayTeamBadge ? { awayBadge: event.strAwayTeamBadge } : {}),
          at: utc(event.strTimestamp ?? `${event.dateEvent}T${event.strTime ?? '00:00:00'}`),
          status: String(event.strStatus ?? ''),
          ...(event.intHomeScore != null ? { homeScore: String(event.intHomeScore) } : {}),
          ...(event.intAwayScore != null ? { awayScore: String(event.intAwayScore) } : {}),
          ...(event.strThumb ? { thumb: event.strThumb } : {}),
        }));
      }),
    );
    const all = (await Promise.all(requests.map((request) => request.catch(() => [])))).flat();
    const now = Date.now();
    // Cricket first (it is what most of PINGO watches), then by time; finished games from long ago drop off.
    return all
      .filter((fixture) => Number.isFinite(fixture.at) && fixture.at > now - 6 * 60 * 60 * 1000)
      .sort((a, b) => (a.sport === b.sport ? a.at - b.at : a.sport === 'Cricket' ? -1 : 1));
  })().catch(() => {
    fixtures = undefined;
    return [];
  });
  return fixtures;
}
