import React, { useEffect, useRef, useState } from 'react';
import { Check, ChevronLeft, ChevronRight, Info, Play, Plus, Volume2, VolumeX } from 'lucide-react';
import { cn } from '@pingo/ui';
import type { TmdbMedia } from '../types.js';
import { fetchVideos, getTmdbBackdropUrl, getTmdbPosterUrl } from '../api/tmdb.js';
import { useWatchlist } from '../hooks/useWatchlist.js';

interface TvHeroBannerProps {
  items: TmdbMedia[];
  onPlayStream: (media: TmdbMedia) => void;
  onPlayTrailer: (media: TmdbMedia) => void;
  onOpenDetails: (media: TmdbMedia) => void;
  /** Held while a title, player or trailer page is open over the hero: no picture and, above all, no sound under it. */
  paused?: boolean;
}

const SLIDES = 5;

/** The trailer for a title, found once: official trailer, then any trailer, then a teaser. */
const trailerKeys = new Map<string, string | null>();
function useTrailerKey(media: TmdbMedia | undefined): string | null {
  const type = media ? media.media_type || (media.title ? 'movie' : 'tv') : null;
  const cacheKey = media && type ? `${type}-${media.id}` : '';
  const [key, setKey] = useState<string | null>(() => (cacheKey ? (trailerKeys.get(cacheKey) ?? null) : null));
  useEffect(() => {
    if (!media || !type) return setKey(null);
    const known = trailerKeys.get(cacheKey);
    if (known !== undefined) return setKey(known);
    setKey(null);
    let live = true;
    void fetchVideos(type, media.id).then((videos) => {
      const pick =
        videos.find((v) => v.type === 'Trailer' && v.official) ?? videos.find((v) => v.type === 'Trailer') ?? videos.find((v) => v.type === 'Teaser');
      const found = pick?.key ?? null;
      trailerKeys.set(cacheKey, found);
      if (live) setKey(found);
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [cacheKey]);
  return key;
}

/** Autoplaying video is skipped for people who asked for less motion or less data. */
function motionAllowed(): boolean {
  try {
    if (window.matchMedia('(prefers-reduced-motion: reduce)').matches) return false;
    const conn = (navigator as { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
    return !(conn?.saveData || /(^|-)2g$/.test(conn?.effectiveType ?? ''));
  } catch {
    return true;
  }
}

/** TMDB genre ids, as the words Netflix puts under a title. */
const GENRES: Record<number, string> = {
  28: 'Action', 12: 'Adventure', 16: 'Animation', 35: 'Comedy', 80: 'Crime', 99: 'Documentary', 18: 'Drama', 10751: 'Family',
  14: 'Fantasy', 36: 'History', 27: 'Horror', 10402: 'Music', 9648: 'Mystery', 10749: 'Romance', 878: 'Sci-Fi', 53: 'Thriller',
  10752: 'War', 37: 'Western', 10759: 'Action', 10765: 'Sci-Fi', 10768: 'War', 10762: 'Kids', 10764: 'Reality', 10766: 'Soap',
};
const AUTO_MS = 7000;

/**
 * The feature at the top: full width, edge to edge, running up under the bar.
 * Tall and poster-led on a phone, wide and backdrop-led on a desktop, always
 * fading into the page so the first rail starts from the same black.
 */
export function TvHeroBanner({ items, onPlayStream, onOpenDetails, paused = false }: TvHeroBannerProps) {
  const [active, setActive] = useState(0);
  const { isSaved, toggleWatchlist } = useWatchlist();
  const slides = items.slice(0, SLIDES);
  const touch = useRef<number | null>(null);
  const root = useRef<HTMLElement>(null);
  const frame = useRef<HTMLIFrameElement>(null);
  const [onScreen, setOnScreen] = useState(true);
  const [rolling, setRolling] = useState(false);
  const [muted, setMuted] = useState(true);
  const [allowed] = useState(motionAllowed);

  useEffect(() => {
    setActive(0);
  }, [items]);

  const current = slides[active] ?? slides[0];
  const trailer = useTrailerKey(current);
  const playTrailer = Boolean(trailer) && allowed && onScreen && !paused;

  // The picture comes in once the trailer is actually playing, never as a black box first.
  useEffect(() => setRolling(false), [trailer, active]);

  // With a trailer the slide stays until the person moves it; without one it turns by itself.
  useEffect(() => {
    if (slides.length <= 1 || trailer) return;
    const timer = setTimeout(() => setActive((i) => (i + 1) % slides.length), AUTO_MS);
    return () => clearTimeout(timer);
  }, [active, slides.length, trailer]);

  useEffect(() => {
    const el = root.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const watch = new IntersectionObserver(([entry]) => setOnScreen(Boolean(entry?.isIntersecting && entry.intersectionRatio > 0.3)), { threshold: [0, 0.3, 0.6] });
    watch.observe(el);
    return () => watch.disconnect();
  }, [current?.id]);

  const toggleSound = () => {
    const next = !muted;
    setMuted(next);
    frame.current?.contentWindow?.postMessage(JSON.stringify({ event: 'command', func: next ? 'mute' : 'unMute', args: [] }), '*');
  };

  if (!current) return null;

  const title = current.title || current.name || 'Featured';
  const type = current.media_type || (current.title ? 'movie' : 'tv');
  const year = (current.release_date || current.first_air_date || '').slice(0, 4);
  const genres = [...new Set((current.genre_ids ?? []).map((id) => GENRES[id]).filter((g): g is string => !!g))].slice(0, 3);
  const saved = isSaved(current.id, type);
  // A phone's screen never needs the 1280-wide still: the 780 one is a third of the bytes.
  const backdrop = getTmdbBackdropUrl(
    current.backdrop_path,
    typeof window !== 'undefined' && window.innerWidth * (window.devicePixelRatio || 1) <= 1600 && window.innerWidth < 900 ? 'w780' : 'w1280',
  );
  const poster = getTmdbPosterUrl(current.poster_path, 'w500');

  const go = (delta: number) => setActive((i) => (i + delta + slides.length) % slides.length);

  return (
    <section
      aria-roledescription="carousel"
      aria-label="Featured"
      ref={root}
      className="relative isolate h-[min(78svh,640px)] min-h-[460px] w-full overflow-hidden bg-[#0d0e14] md:h-[min(72svh,720px)]"
      onTouchStart={(e) => { touch.current = e.touches[0]?.clientX ?? null; }}
      onTouchEnd={(e) => {
        const start = touch.current;
        touch.current = null;
        const end = e.changedTouches[0]?.clientX;
        if (start == null || end == null || Math.abs(end - start) < 48) return;
        go(end < start ? 1 : -1);
      }}
    >
      {/* Phone: the poster, filling the width. Desktop: the backdrop. */}
      <div key={current.id} className="tvm-crossfade absolute inset-0 -z-10 overflow-hidden">
        {poster && <img src={poster} alt="" draggable={false} className="tvm-drift h-full w-full object-cover object-top md:hidden" />}
        {backdrop && <img src={backdrop} alt="" draggable={false} className={cn('tvm-drift h-full w-full object-cover object-[50%_20%]', poster ? 'hidden md:block' : '')} />}
      </div>

      {/*
        The trailer, covering the hero like a background video: sized from the
        hero's own box so it fills it at any shape, with the controls and the
        YouTube chrome pushed out of frame. Muted, because sound nobody asked for
        is the one thing worse than a still image.
      */}
      {playTrailer && trailer && (
        <div aria-hidden className={cn('pointer-events-none absolute inset-0 -z-10 overflow-hidden transition-opacity duration-700 [container-type:size]', rolling ? 'opacity-100' : 'opacity-0')}>
          <iframe
            key={trailer}
            ref={frame}
            title=""
            tabIndex={-1}
            allow="autoplay; encrypted-media"
            referrerPolicy="strict-origin-when-cross-origin"
            src={`https://www.youtube-nocookie.com/embed/${trailer}?autoplay=1&mute=1&controls=0&loop=1&playlist=${trailer}&modestbranding=1&playsinline=1&rel=0&iv_load_policy=3&cc_load_policy=0&disablekb=1&fs=0&enablejsapi=1`}
            onLoad={() => window.setTimeout(() => setRolling(true), 1400)}
            className="absolute top-1/2 left-1/2 -translate-x-1/2 -translate-y-1/2 border-0"
            style={{ width: 'max(100cqw, 177.78cqh)', height: 'max(100cqh, 56.25cqw)' }}
          />
        </div>
      )}

      {/* Down into the page, and in from the left so text always has a dark ground. */}
      <div aria-hidden className="absolute inset-0 -z-10 bg-gradient-to-t from-page via-page/70 via-35% to-transparent to-65%" />
      <div aria-hidden className="absolute inset-0 -z-10 hidden bg-gradient-to-r from-page/90 via-page/40 via-45% to-transparent md:block" />
      <div aria-hidden className="absolute inset-x-0 top-0 -z-10 h-32 bg-gradient-to-b from-black/60 to-transparent" />

      {slides.length > 1 && (
        <>
          <button type="button" aria-label="Previous" onClick={() => go(-1)} className="absolute left-3 top-1/2 hidden size-10 -translate-y-1/2 place-items-center rounded-full border border-white/20 bg-black/40 text-white backdrop-blur-sm transition hover:bg-black/60 lg:grid">
            <ChevronLeft className="size-5" />
          </button>
          <button type="button" aria-label="Next" onClick={() => go(1)} className="absolute right-3 top-1/2 hidden size-10 -translate-y-1/2 place-items-center rounded-full border border-white/20 bg-black/40 text-white backdrop-blur-sm transition hover:bg-black/60 lg:grid">
            <ChevronRight className="size-5" />
          </button>
        </>
      )}

      {playTrailer && rolling && (
        <button
          type="button"
          aria-label={muted ? 'Turn sound on' : 'Mute'}
          onClick={toggleSound}
          className="absolute right-4 top-[132px] grid size-10 place-items-center rounded-full border border-white/40 bg-black/40 text-white backdrop-blur-md transition hover:bg-black/60 active:scale-95 md:top-auto md:right-10 md:bottom-16"
        >
          {muted ? <VolumeX className="size-5" /> : <Volume2 className="size-5" />}
        </button>
      )}

      <div key={current.id} className="tvm-stagger absolute inset-x-0 bottom-0 flex flex-col items-center gap-3 px-5 pb-9 text-center md:max-w-[640px] md:items-start md:px-10 md:pb-14 md:text-left lg:pl-[76px]">
        <h1 className="line-clamp-2 text-balance text-[34px] font-extrabold leading-[1.02] tracking-[-0.03em] text-white [text-shadow:0_2px_24px_rgb(0_0_0/0.45)] md:text-[56px]">{title}</h1>

        <div className="flex flex-wrap items-center justify-center gap-2 text-[12px] font-semibold md:justify-start">
          {year && <span className="rounded border border-white/35 bg-black/30 px-2 py-0.5 text-white">{year}</span>}
          <span className="rounded border border-white/35 bg-black/30 px-2 py-0.5 text-white">{type === 'movie' ? 'Movie' : 'Series'}</span>
          {current.vote_average > 0 && <span className="rounded border border-white/35 bg-black/30 px-2 py-0.5 text-white">&#9733; {current.vote_average.toFixed(1)}</span>}
          {current.original_language === 'hi' && <span className="rounded border border-white/35 bg-black/30 px-2 py-0.5 text-white">Hindi</span>}
        </div>

        {genres.length > 0 && (
          <div className="flex flex-wrap items-center justify-center gap-2 md:justify-start">
            {genres.map((g) => (
              <span key={g} className="rounded border border-white/20 bg-white/[0.07] px-2 py-0.5 text-[11.5px] font-medium text-white/85">
                {g}
              </span>
            ))}
          </div>
        )}

        <p className="hidden max-w-lg text-base leading-snug text-white/90 md:line-clamp-3 md:block">{current.overview}</p>

        <div className="mt-1 flex w-full items-stretch justify-center gap-2 md:w-auto md:justify-start md:gap-3">
          <button
            type="button"
            onClick={() => onPlayStream(current)}
            className="tvm-sheen tvm-press flex h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-md bg-brand px-6 text-[15px] font-bold text-white shadow-[0_10px_30px_-10px_var(--color-brand)] hover:brightness-110 md:h-12 md:flex-none md:px-8"
          >
            <Play className="size-5 fill-white" /> Watch Now
          </button>
          <button
            type="button"
            onClick={() => toggleWatchlist(current)}
            className="tvm-press flex h-11 min-w-0 flex-1 items-center justify-center gap-2 rounded-md border border-white/25 bg-white/[0.08] px-5 text-[15px] font-semibold text-white backdrop-blur-md hover:bg-white/[0.16] md:h-12 md:flex-none md:px-7"
          >
            {saved ? <Check key="on" className="tvm-tick size-5" strokeWidth={2.6} /> : <Plus className="size-5" strokeWidth={2.4} />}
            <span className="truncate">{saved ? 'In Watchlist' : 'Add to Watchlist'}</span>
          </button>
          <button
            type="button"
            aria-label="More info"
            onClick={() => onOpenDetails(current)}
            className="hidden size-12 items-center justify-center rounded-md border border-white/25 bg-black/45 text-white backdrop-blur-sm transition hover:bg-black/65 active:scale-95 md:flex"
          >
            <Info className="size-5" />
          </button>
        </div>

        {slides.length > 1 && (
          <div role="tablist" aria-label="Featured titles" className="mt-2 flex items-center gap-1.5">
            {slides.map((s, i) => (
              <button
                key={s.id}
                type="button"
                role="tab"
                aria-selected={i === active}
                aria-label={`Show ${s.title || s.name}`}
                onClick={() => setActive(i)}
                className={cn('relative h-1 overflow-hidden rounded-full transition-all duration-500 ease-out', i === active ? 'w-7 bg-white/30' : 'w-1.5 bg-white/35 hover:bg-white/60')}
              >
                {/* The live slide's dot fills over the time it stays up. */}
                {i === active && <span key={active} className={cn('absolute inset-0 rounded-full bg-white', !trailer && 'tvm-fill')} style={!trailer ? { animationDuration: `${AUTO_MS}ms` } : undefined} />}
              </button>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}
