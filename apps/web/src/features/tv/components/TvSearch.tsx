import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Film, Play, Search, X } from 'lucide-react';
import { cn } from '@pingo/ui';
import type { MediaType, TmdbMedia } from '../types.js';
import { fetchByGenreIndiaFirst, getTmdbBackdropUrl, getTmdbPosterUrl, searchMedia } from '../api/tmdb.js';
import { fetchTrendingIndia } from '../api/trending-india.js';

interface TvSearchProps {
  /** Open a title's page. */
  onSelect: (media: TmdbMedia) => void;
  /** Start it straight away (the play button on a row). Falls back to `onSelect`. */
  onPlay?: (media: TmdbMedia) => void;
}

const KINDS = [
  ['all', 'All'],
  ['movie', 'Movies'],
  ['tv', 'Series'],
  ['anime', 'Anime'],
] as const;
type Kind = (typeof KINDS)[number][0];

const GENRES = [
  { label: 'Action', id: 28, type: 'movie' },
  { label: 'Comedy', id: 35, type: 'movie' },
  { label: 'Thriller', id: 53, type: 'movie' },
  { label: 'Romance', id: 10749, type: 'movie' },
  { label: 'Horror', id: 27, type: 'movie' },
  { label: 'Crime', id: 80, type: 'tv' },
  { label: 'Drama', id: 18, type: 'tv' },
  { label: 'Sci-Fi', id: 878, type: 'movie' },
  { label: 'Mystery', id: 9648, type: 'tv' },
  { label: 'Animation', id: 16, type: 'tv' },
] as const;

const typeOf = (m: TmdbMedia): MediaType => m.media_type || (m.title ? 'movie' : 'tv');

/**
 * PINGO TV search, the way Netflix does it on a phone.
 *
 * - A plain dark field at the top that wakes up when touched: it brightens,
 *   the icon lights, and Cancel slides in beside it.
 * - Nothing typed: "Top Searches" - wide stills in a list, each with a play
 *   button that starts it, rows easing in one after another.
 * - Typing: posters in a grid of three ("Movies & TV"), fading up as they
 *   arrive; a shimmer in their shape while the answer is on its way, never a
 *   spinner on an empty page.
 */
export function TvSearch({ onSelect, onPlay }: TvSearchProps) {
  const [query, setQuery] = useState('');
  const [genre, setGenre] = useState<number>(0);
  const [kind, setKind] = useState<Kind>('all');
  const [results, setResults] = useState<TmdbMedia[]>([]);
  const [loading, setLoading] = useState(true);
  const [focused, setFocused] = useState(false);
  // Bumped per answer, so a fresh set of results replays its entrance.
  const [round, setRound] = useState(0);
  const input = useRef<HTMLInputElement>(null);

  useEffect(() => {
    let active = true;
    const done = (res: TmdbMedia[]) => {
      if (!active) return;
      setResults(res);
      setLoading(false);
      setRound((r) => r + 1);
    };
    setLoading(true);
    if (query.trim()) {
      const timer = setTimeout(() => void searchMedia(query.trim()).then(done), 300);
      return () => {
        active = false;
        clearTimeout(timer);
      };
    }
    if (genre) {
      const chip = GENRES.find((g) => g.id === genre);
      void fetchByGenreIndiaFirst(chip?.type === 'tv' ? 'tv' : 'movie', genre).then(done);
    } else {
      void fetchTrendingIndia().then(done);
    }
    return () => {
      active = false;
    };
  }, [query, genre]);

  const shown = results.filter((m) => {
    if (kind === 'all') return true;
    if (kind === 'anime') return Boolean(m.genre_ids?.includes(16));
    return typeOf(m) === kind;
  });
  const searching = query.trim().length > 0;
  const browsing = !searching && genre === 0;

  return (
    <div className="flex flex-col pb-10">
      <style>{`
        @keyframes tvs-in { from { opacity: 0; transform: translateY(14px); } to { opacity: 1; transform: none; } }
        @keyframes tvs-bar { from { opacity: 0; transform: translateY(-10px) scale(0.98); } to { opacity: 1; transform: none; } }
        @keyframes tvs-shimmer { from { background-position: -200% 0; } to { background-position: 200% 0; } }
        .tvs-in { animation: tvs-in 460ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
        .tvs-bar { animation: tvs-bar 380ms cubic-bezier(0.2, 0.8, 0.2, 1) both; }
        .tvs-skel { background: linear-gradient(90deg, rgba(255,255,255,0.05) 25%, rgba(255,255,255,0.12) 50%, rgba(255,255,255,0.05) 75%); background-size: 200% 100%; animation: tvs-shimmer 1.4s linear infinite; }
        @media (prefers-reduced-motion: reduce) { .tvs-in, .tvs-bar, .tvs-skel { animation: none; } }
      `}</style>

      {/* The field, and Cancel sliding in beside it while it is in use. */}
      <div className="tvs-bar px-4 pb-3 pt-2 md:px-10">
        <div className="flex items-center gap-3">
          <label
            className={cn(
              'flex h-11 min-w-0 flex-1 items-center gap-2.5 rounded-[10px] px-3.5 transition-[background-color,box-shadow] duration-300',
              focused ? 'bg-[#2a2a30] shadow-[0_0_0_1.5px_rgba(255,255,255,0.18)]' : 'bg-[#1f1f24]',
            )}
          >
            <Search className={cn('size-[18px] shrink-0 transition-colors duration-300', focused ? 'text-white' : 'text-white/50')} aria-hidden />
            <input
              ref={input}
              type="search"
              enterKeyHint="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onFocus={() => setFocused(true)}
              onBlur={() => setFocused(false)}
              placeholder="Search shows, movies, anime…"
              aria-label="Search PINGO TV"
              autoFocus
              className="min-w-0 flex-1 bg-transparent text-[15.5px] font-medium text-white outline-none placeholder:text-white/40 [&::-webkit-search-cancel-button]:hidden"
            />
            <button
              type="button"
              aria-label="Clear search"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => {
                setQuery('');
                input.current?.focus();
              }}
              className={cn(
                'grid size-6 shrink-0 place-items-center rounded-full bg-white/15 text-white transition-all duration-200',
                query ? 'scale-100 opacity-100' : 'pointer-events-none scale-50 opacity-0',
              )}
            >
              <X className="size-3.5" />
            </button>
          </label>
          <button
            type="button"
            onMouseDown={(e) => e.preventDefault()}
            onClick={() => {
              setQuery('');
              input.current?.blur();
            }}
            className={cn(
              'overflow-hidden whitespace-nowrap text-[15px] font-medium text-white transition-all duration-300 ease-out',
              focused || query ? 'max-w-[5rem] opacity-100' : 'max-w-0 opacity-0',
            )}
          >
            Cancel
          </button>
        </div>

        {/* What kind, and a few ways in when nothing is typed. */}
        <div className="mt-3 flex gap-2 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {KINDS.map(([id, label]) => (
            <Pill key={id} on={kind === id} onClick={() => setKind(id)}>
              {label}
            </Pill>
          ))}
          {!searching && <span aria-hidden className="mx-0.5 w-px shrink-0 self-stretch bg-white/15" />}
          {!searching &&
            GENRES.map((g) => (
              <Pill key={g.id} on={genre === g.id} onClick={() => setGenre(genre === g.id ? 0 : g.id)}>
                {g.label}
              </Pill>
            ))}
        </div>
      </div>

      <div className="px-4 md:px-10">
        <h2 key={`${browsing}-${searching}-${genre}`} className="tvs-in mb-3 mt-2 text-[18px] font-bold tracking-tight text-white">
          {searching ? 'Movies & TV' : browsing ? 'Top Searches' : GENRES.find((g) => g.id === genre)?.label}
        </h2>

        {loading ? (
          searching ? <GridSkeleton /> : <ListSkeleton />
        ) : shown.length === 0 ? (
          <div className="tvs-in flex flex-col items-center justify-center gap-2 py-16 text-center">
            <Film className="size-10 text-white/25" />
            <p className="text-[15px] font-semibold text-white">
              {searching ? `Nothing for “${query.trim()}”` : 'Nothing to show right now'}
            </p>
            <p className="max-w-xs text-[13px] text-white/55">
              {searching ? 'Try another title, an actor, or a different spelling.' : 'Check your connection and try again.'}
            </p>
          </div>
        ) : searching ? (
          <ul key={round} className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-7">
            {shown.map((m, i) => {
              const poster = getTmdbPosterUrl(m.poster_path, 'w342');
              return (
                <li key={`${typeOf(m)}-${m.id}`} className="tvs-in" style={{ animationDelay: `${Math.min(i, 18) * 35}ms` }}>
                  <button
                    type="button"
                    onClick={() => onSelect(m)}
                    aria-label={m.title || m.name}
                    className="group relative block aspect-[2/3] w-full overflow-hidden rounded-[6px] bg-white/[0.06] transition-transform duration-200 active:scale-[0.96]"
                  >
                    {poster ? (
                      <img src={poster} alt="" loading="lazy" draggable={false} className="size-full object-cover transition-transform duration-500 group-hover:scale-105" />
                    ) : (
                      <span className="flex size-full items-end p-2 text-left text-[12px] font-semibold leading-tight text-white/85">{m.title || m.name}</span>
                    )}
                  </button>
                </li>
              );
            })}
          </ul>
        ) : (
          <ul key={round} className="flex flex-col gap-1.5">
            {shown.map((m, i) => {
              const still = getTmdbBackdropUrl(m.backdrop_path, 'w780') || getTmdbPosterUrl(m.poster_path, 'w342');
              const title = m.title || m.name;
              return (
                <li key={`${typeOf(m)}-${m.id}`} className="tvs-in" style={{ animationDelay: `${Math.min(i, 12) * 45}ms` }}>
                  <div className="group flex items-center gap-3 rounded-[6px] bg-[#16161b] transition-colors hover:bg-[#1e1e24]">
                    <button type="button" onClick={() => onSelect(m)} className="flex min-w-0 flex-1 items-center gap-3 text-left active:opacity-80">
                      <span className="relative aspect-video w-[9.25rem] shrink-0 overflow-hidden rounded-l-[6px] bg-white/[0.06]">
                        {still && <img src={still} alt="" loading="lazy" draggable={false} className="size-full object-cover transition-transform duration-500 group-hover:scale-105" />}
                      </span>
                      <span className="min-w-0 flex-1">
                        <span className="line-clamp-2 text-[14.5px] font-semibold leading-snug text-white">{title}</span>
                        <span className="mt-0.5 block text-[12px] text-white/50">
                          {typeOf(m) === 'movie' ? 'Movie' : 'Series'}
                          {(m.release_date || m.first_air_date) && ` · ${(m.release_date || m.first_air_date || '').slice(0, 4)}`}
                        </span>
                      </span>
                    </button>
                    <button
                      type="button"
                      aria-label={`Play ${title}`}
                      onClick={() => (onPlay ?? onSelect)(m)}
                      className="mr-3 grid size-10 shrink-0 place-items-center rounded-full ring-[1.5px] ring-white/80 transition hover:bg-white hover:text-black active:scale-90 text-white"
                    >
                      <Play className="size-4 translate-x-[1px] fill-current" aria-hidden />
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </div>
  );
}

function Pill({ on, onClick, children }: { on: boolean; onClick: () => void; children: ReactNode }) {
  return (
    <button
      type="button"
      aria-pressed={on}
      onClick={onClick}
      className={cn(
        'shrink-0 rounded-full px-3.5 py-1.5 text-[13px] font-semibold transition-all duration-200 active:scale-95',
        on ? 'bg-white text-black' : 'bg-white/[0.08] text-white/80 ring-1 ring-white/15 hover:bg-white/15',
      )}
    >
      {children}
    </button>
  );
}

function ListSkeleton() {
  return (
    <ul className="flex flex-col gap-1.5" aria-label="Loading">
      {Array.from({ length: 7 }, (_, i) => (
        <li key={i} className="flex items-center gap-3 rounded-[6px] bg-[#16161b]">
          <span className="tvs-skel aspect-video w-[9.25rem] shrink-0 rounded-l-[6px]" />
          <span className="flex-1 space-y-2">
            <span className="tvs-skel block h-3.5 w-3/4 rounded" />
            <span className="tvs-skel block h-3 w-1/3 rounded" />
          </span>
          <span className="tvs-skel mr-3 size-10 rounded-full" />
        </li>
      ))}
    </ul>
  );
}

function GridSkeleton() {
  return (
    <ul className="grid grid-cols-3 gap-2 sm:grid-cols-4 md:grid-cols-6 lg:grid-cols-7" aria-label="Loading">
      {Array.from({ length: 12 }, (_, i) => (
        <li key={i} className="tvs-skel aspect-[2/3] rounded-[6px]" />
      ))}
    </ul>
  );
}
