export type MediaType = 'movie' | 'tv';

export interface TmdbMedia {
  id: number;
  title?: string;
  name?: string;
  original_title?: string;
  original_name?: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  vote_average: number;
  vote_count?: number;
  release_date?: string;
  first_air_date?: string;
  genre_ids?: number[];
  media_type?: MediaType;
  popularity?: number;
  origin_country?: string[];
  original_language?: string;
  /**
   * IMDb id, when the details call brought one back.
   *
   * Stremio and the addons around it are keyed by `tt` ids, not TMDB ones, so
   * this is what makes the backup links possible at all.
   */
  imdb_id?: string;
  /** Trending in India only: why the title is on the list ("In cinemas now", "New episodes"). */
  trend_note?: string;
  /** Trending in India only: its place on the list, from 1. */
  trend_rank?: number;
}

export interface TmdbGenre {
  id: number;
  name: string;
}

export interface TmdbCast {
  id: number;
  name: string;
  character: string;
  profile_path: string | null;
  order?: number;
}

export interface TmdbVideo {
  id: string;
  key: string;
  name: string;
  site: string;
  size: number;
  type: string;
  official: boolean;
  published_at?: string;
}

export interface TmdbMediaDetails {
  id: number;
  title?: string;
  name?: string;
  overview: string;
  poster_path: string | null;
  backdrop_path: string | null;
  vote_average: number;
  vote_count?: number;
  release_date?: string;
  first_air_date?: string;
  genres: TmdbGenre[];
  runtime?: number;
  number_of_seasons?: number;
  seasons?: { season_number: number; name: string; episode_count: number }[];
  number_of_episodes?: number;
  tagline?: string;
  status?: string;
  /** Brought back by `append_to_response=external_ids`, for the Stremio backup link. */
  external_ids?: {
    imdb_id?: string | null;
  };
  videos?: {
    results: TmdbVideo[];
  };
  credits?: {
    cast: TmdbCast[];
  };
  similar?: {
    results: TmdbMedia[];
  };
  /** TMDB's own "if you liked this": the neighbours PINGO's For you starts from. */
  recommendations?: {
    results: TmdbMedia[];
  };
  /** TMDB keywords: films carry `keywords`, series `results`. */
  keywords?: {
    keywords?: Array<{ id: number; name: string }>;
    results?: Array<{ id: number; name: string }>;
  };
}

export interface TmdbResponse<T = TmdbMedia> {
  page: number;
  results: T[];
  total_pages: number;
  total_results: number;
}

export interface WatchlistItem {
  id?: string;
  user_id?: string;
  media_id: string;
  media_type: MediaType;
  title: string;
  poster_path: string | null;
  backdrop_path: string | null;
  overview?: string;
  rating?: number;
  release_year?: string;
  created_at?: string;
}

export type TvTab = 'home' | 'movies' | 'shows' | 'anime' | 'kids' | 'news' | 'sports' | 'search' | 'watchlist';

/**
 * A live news channel from iptv-org.
 *
 * `logo` is the channel's own logo, used as the card poster. `stream` is the
 * HLS URL; `referrer` and `userAgent` are the headers the stream needs, which
 * the local proxy forwards.
 */
export interface NewsChannel {
  id: string;
  name: string;
  logo: string | null;
  stream: string;
  referrer: string | null;
  userAgent: string | null;
  categories: string[];
  country: string;
  language: string | null;
  /** The channel's EPG id, when a guide names it. */
  epgId?: string;
}

/**
 * A live or upcoming sports event from TheSportsDB.
 *
 * `start` is the UTC timestamp; the card is active from 15 minutes before it.
 */
export interface SportsEvent {
  id: string;
  title: string;
  sport: string;
  league: string;
  leagueBadge: string | null;
  homeTeam: string;
  awayTeam: string;
  homeBadge: string | null;
  awayBadge: string | null;
  thumb: string | null;
  start: string;
  status: string;
  venue: string | null;
  /** The stream URL, when a resolver found one. */
  stream?: string;
}

export interface TmdbEpisode {
  id: number;
  episode_number: number;
  season_number: number;
  name: string;
  overview: string;
  still_path: string | null;
  runtime?: number | null;
  air_date?: string | null;
}
