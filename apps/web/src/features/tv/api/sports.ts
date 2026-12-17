import type { SportsEvent } from '../types.js';

/**
 * Live and upcoming sports events, from TheSportsDB's free v1 API.
 *
 * The free key is `123` and the tier allows 30 requests a minute, so this asks
 * for a small fixed set — today's football and cricket, plus the next fixtures
 * of the two leagues people here watch most (Premier League, IPL) — and caches
 * the answer for five minutes.
 *
 * A card is active from 15 minutes before `start`; the caller decides that, the
 * data here is just the event.
 */

const BASE = 'https://www.thesportsdb.com/api/v1/json/123';
const CACHE_KEY = 'pingo.tv.sports.v1';
const CACHE_TTL = 5 * 60 * 1000;

interface RawEvent {
  idEvent?: string;
  strEvent?: string;
  strSport?: string;
  strLeague?: string;
  strLeagueBadge?: string | null;
  strHomeTeam?: string;
  strAwayTeam?: string;
  strHomeTeamBadge?: string | null;
  strAwayTeamBadge?: string | null;
  strThumb?: string | null;
  strTimestamp?: string;
  strStatus?: string | null;
  strVenue?: string | null;
}

let memory: { at: number; data: SportsEvent[] } | null = null;

function today(): string {
  const now = new Date();
  const y = now.getFullYear();
  const m = String(now.getMonth() + 1).padStart(2, '0');
  const d = String(now.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function normalize(raw: RawEvent): SportsEvent | null {
  if (!raw.idEvent || !raw.strEvent || !raw.strTimestamp) return null;
  return {
    id: raw.idEvent,
    title: raw.strEvent,
    sport: raw.strSport ?? '',
    league: raw.strLeague ?? '',
    leagueBadge: raw.strLeagueBadge ?? null,
    homeTeam: raw.strHomeTeam ?? '',
    awayTeam: raw.strAwayTeam ?? '',
    homeBadge: raw.strHomeTeamBadge ?? null,
    awayBadge: raw.strAwayTeamBadge ?? null,
    thumb: raw.strThumb ?? null,
    start: raw.strTimestamp,
    status: raw.strStatus ?? '',
    venue: raw.strVenue ?? null,
  };
}

export async function fetchSportsEvents(): Promise<SportsEvent[]> {
  if (memory && Date.now() - memory.at < CACHE_TTL) return memory.data;

  try {
    const raw = localStorage.getItem(CACHE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as { at: number; data: SportsEvent[] };
      if (Date.now() - parsed.at < CACHE_TTL) {
        memory = parsed;
        return parsed.data;
      }
    }
  } catch {
    // No cache, or it is unreadable: fetch.
  }

  const day = today();
  const urls = [
    `${BASE}/eventsday.php?d=${day}&s=Soccer`,
    `${BASE}/eventsday.php?d=${day}&s=Cricket`,
    `${BASE}/eventsnextleague.php?id=4328`,
    `${BASE}/eventsnextleague.php?id=4460`,
  ];

  const answers = await Promise.all(
    urls.map((url) =>
      fetch(url)
        .then((r) => (r.ok ? r.json() : null))
        .catch(() => null),
    ),
  );

  const seen = new Set<string>();
  const data: SportsEvent[] = [];
  for (const answer of answers) {
    for (const raw of ((answer as { events?: RawEvent[] } | null)?.events ?? [])) {
      const event = normalize(raw);
      if (!event || seen.has(event.id)) continue;
      seen.add(event.id);
      data.push(event);
    }
  }
  data.sort((a, b) => a.start.localeCompare(b.start));

  memory = { at: Date.now(), data };
  try {
    localStorage.setItem(CACHE_KEY, JSON.stringify(memory));
  } catch {
    // Storage full: memory is enough.
  }
  return data;
}

/** A card is active from 15 minutes before the match starts. */
export function isEventActive(event: SportsEvent, now = Date.now()): boolean {
  const start = Date.parse(event.start);
  if (Number.isNaN(start)) return false;
  return now >= start - 15 * 60 * 1000;
}
