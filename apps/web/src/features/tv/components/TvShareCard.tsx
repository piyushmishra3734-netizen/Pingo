import { Film, Play, Tv } from 'lucide-react';
import { useState } from 'react';

import { getTmdbBackdropUrl, getTmdbPosterUrl } from '../api/tmdb.js';
import { openMini } from '../mini-player.js';
import { smallPoster } from '../watching.js';
import { tvShareMedia, type TvShare } from '../tv-share.js';

/**
 * A movie or show shared from PINGO TV, in the thread: just its picture and a
 * play button, like a video. Tapping it starts it in the floating mini player,
 * opened right over the thumbnail - the person stays in the chat, and can drag
 * the player anywhere from there.
 */
export function TvShareCard({ share }: { share: TvShare }) {
  const [broken, setBroken] = useState(false);
  const wide = getTmdbBackdropUrl(share.backdrop, 'w780');
  const src = broken ? '' : wide || getTmdbPosterUrl(share.poster, 'w342');

  const play = (event: React.MouseEvent<HTMLButtonElement>) => {
    const r = event.currentTarget.getBoundingClientRect();
    const media = tvShareMedia(share);
    const poster = smallPoster(share.poster);
    openMini({ media, season: 1, episode: 1, ...(poster ? { poster } : {}), from: { x: r.left, y: r.top } });
  };

  return (
    <button
      type="button"
      onClick={play}
      aria-label={`Play ${share.title}`}
      title={share.title}
      className="group relative block aspect-video w-[16.5rem] max-w-[72vw] overflow-hidden rounded-[16px] bg-[#12141c] shadow-sm ring-1 ring-black/5 transition active:scale-[0.98] focus-ring"
    >
      {src ? (
        <img
          src={src}
          alt=""
          loading="lazy"
          onError={() => setBroken(true)}
          className="h-full w-full object-cover transition duration-300 group-hover:scale-[1.03]"
        />
      ) : (
        <span className="grid h-full w-full place-items-center text-white/40">
          {share.type === 'movie' ? <Film size={28} /> : <Tv size={28} />}
        </span>
      )}
      <span className="absolute inset-0 grid place-items-center bg-black/15 transition group-hover:bg-black/25">
        <span className="grid size-14 place-items-center rounded-full bg-black/45 ring-1 ring-white/30 backdrop-blur-md">
          <Play size={24} className="translate-x-[1px] fill-white text-white" aria-hidden />
        </span>
      </span>
    </button>
  );
}
