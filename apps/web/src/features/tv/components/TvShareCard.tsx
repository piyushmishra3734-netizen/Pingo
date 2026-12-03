import { cn } from '@pingo/ui';
import { Film, Play, Tv } from 'lucide-react';
import { useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { getTmdbPosterUrl } from '../api/tmdb.js';
import { tvSharePath, type TvShare } from '../tv-share.js';

/**
 * A movie or show shared from PINGO TV, drawn in the thread: the poster, what
 * it is, and "Watch on PINGO TV", which opens its page in the app.
 */
export function TvShareCard({ share, mine, spaced }: { share: TvShare; mine: boolean; spaced?: boolean }) {
  const navigate = useNavigate();
  const [broken, setBroken] = useState(false);
  const poster = broken ? '' : getTmdbPosterUrl(share.poster, 'w185');
  const open = () => navigate(tvSharePath(share));

  return (
    <button
      type="button"
      onClick={open}
      aria-label={`Open ${share.title} on PINGO TV`}
      className={cn(
        'flex w-[16.5rem] max-w-full items-stretch gap-3 overflow-hidden rounded-[14px] p-2 text-left transition active:scale-[0.98] focus-ring',
        mine ? 'bg-white/15 hover:bg-white/20' : 'bg-sunken hover:bg-hover',
        spaced && 'mb-1.5',
      )}
    >
      <div className="relative aspect-[2/3] w-[4.5rem] shrink-0 overflow-hidden rounded-[10px] bg-black/30">
        {poster ? (
          <img src={poster} alt="" loading="lazy" onError={() => setBroken(true)} className="h-full w-full object-cover" />
        ) : (
          <div className="grid h-full w-full place-items-center">
            {share.type === 'movie' ? <Film size={22} className="opacity-60" /> : <Tv size={22} className="opacity-60" />}
          </div>
        )}
      </div>
      <div className="flex min-w-0 flex-1 flex-col justify-between py-0.5">
        <div className="min-w-0">
          <p className={cn('text-[11px] font-semibold uppercase tracking-wide', mine ? 'text-white/75' : 'text-text-secondary')}>
            PINGO TV · {share.type === 'movie' ? 'Movie' : 'Series'}
            {share.year ? ` · ${share.year}` : ''}
          </p>
          <p className="mt-0.5 line-clamp-2 text-[15px] font-semibold leading-snug">{share.title}</p>
        </div>
        <span
          className={cn(
            'mt-2 inline-flex w-fit items-center gap-1.5 rounded-full px-3 py-1 text-[12.5px] font-semibold',
            mine ? 'bg-white text-black' : 'bg-brand text-white',
          )}
        >
          <Play size={12} className="fill-current" aria-hidden />
          Watch on PINGO TV
        </span>
      </div>
    </button>
  );
}
