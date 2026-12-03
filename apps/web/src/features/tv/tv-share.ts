import { publicAppUrl } from '../../lib/public-origin.js';
import type { MediaType, TmdbMedia } from './types.js';

/**
 * A PINGO TV title, shared into a chat.
 *
 * ## An ordinary message
 *
 * Like an Arcade invite, it goes out as text with a link in it
 * (`/tv/title/<type>/<id>`), so it rides the message path that already
 * exists - delivery, ticks, the push notification - with nothing new on the
 * server. `MessageBubble` recognises the link and draws a poster card with
 * "Watch on PINGO TV"; an app that does not know the card still shows a link
 * that opens the title, and so does a browser.
 *
 * The title, year and poster ride along in the query, so the card draws at
 * once, without asking TMDB about every movie anybody ever sent.
 */

export interface TvShare {
  type: MediaType;
  id: string;
  title: string;
  year?: string;
  /** TMDB poster path, e.g. "/abc.jpg". */
  poster?: string;
  /** TMDB backdrop path: the wide still the chat card shows. */
  backdrop?: string;
}

const typeOf = (m: TmdbMedia): MediaType => m.media_type || (m.title ? 'movie' : 'tv');

export function tvShareOf(media: TmdbMedia): TvShare {
  const year = (media.release_date || media.first_air_date || '').slice(0, 4);
  return {
    type: typeOf(media),
    id: String(media.id),
    title: (media.title || media.name || 'Untitled').slice(0, 80),
    ...(year ? { year } : {}),
    ...(media.poster_path ? { poster: media.poster_path } : {}),
    ...(media.backdrop_path ? { backdrop: media.backdrop_path } : {}),
  };
}

/** Enough of a TMDB title for the player: it looks the rest up itself. */
export function tvShareMedia(share: TvShare): TmdbMedia {
  return {
    id: Number(share.id),
    ...(share.type === 'movie' ? { title: share.title } : { name: share.title }),
    overview: '',
    poster_path: share.poster ?? null,
    backdrop_path: share.backdrop ?? null,
    vote_average: 0,
    media_type: share.type,
    ...(share.year ? (share.type === 'movie' ? { release_date: `${share.year}-01-01` } : { first_air_date: `${share.year}-01-01` }) : {}),
  };
}

export function tvShareLink(share: TvShare): string {
  const params = new URLSearchParams({ t: share.title });
  if (share.year) params.set('y', share.year);
  if (share.poster) params.set('p', share.poster);
  if (share.backdrop) params.set('b', share.backdrop);
  return publicAppUrl(`/tv/title/${share.type}/${share.id}?${params.toString()}`);
}

export function tvShareBody(share: TvShare, note = ''): string {
  const line = `${share.type === 'movie' ? '🎬' : '📺'} ${share.title}${share.year ? ` (${share.year})` : ''} on PINGO TV`;
  return [note.trim(), line, tvShareLink(share)].filter(Boolean).join('\n');
}

/** In-app path for a shared title. */
export const tvSharePath = (share: TvShare) => `/tv/title/${share.type}/${share.id}`;

const LINK = /https?:\/\/\S+?\/tv\/(?:title|watch)\/(movie|tv)\/(\d{1,10})(\?\S*)?/;
const POSTER = /^\/[A-Za-z0-9_-]{1,64}\.(?:jpg|jpeg|png|webp)$/;

/** The shared title in a message body, if there is one. */
export function parseTvShare(body: string): TvShare | undefined {
  const match = LINK.exec(body);
  if (!match) return undefined;
  const [, type, id, search] = match;
  const params = new URLSearchParams(search ?? '');
  const title = (params.get('t') ?? '').trim().slice(0, 80);
  const year = params.get('y') ?? '';
  const poster = params.get('p') ?? '';
  const backdrop = params.get('b') ?? '';
  return {
    type: type as MediaType,
    id: id!,
    title: title || (type === 'movie' ? 'A movie' : 'A show'),
    ...(/^\d{4}$/.test(year) ? { year } : {}),
    // Only a TMDB path: whatever else somebody puts in a link is not loaded.
    ...(POSTER.test(poster) ? { poster } : {}),
    ...(POSTER.test(backdrop) ? { backdrop } : {}),
  };
}

/** The body without the link and its caption line, for the text under the card. */
export function withoutTvShare(body: string): string {
  return body
    .split('\n')
    .filter((line) => !LINK.test(line) && !/ on PINGO TV$/.test(line.trim()))
    .join('\n')
    .trim();
}
