import { cn } from '@pingo/ui';
import { Film, Maximize2, PictureInPicture2, RefreshCw, Send, SkipForward } from 'lucide-react';
import type { ReactNode } from 'react';

import type { AudioPreference } from '../sourceProbe.js';

/**
 * Under the film, the way a streaming app lays it out: the title large, one
 * quiet line of facts, the language, and a row of actions as icons with a
 * word under each. Nothing is a badge, nothing glows; the film is the colour
 * on the page.
 *
 * This replaces the bar that used to sit over the film (language pills,
 * auto-fallback, next source, reload, share, small window, all in one row).
 * Switching servers lives in the Source button over the film, which comes up
 * when the film is touched; the automatic fallback is always on.
 */
export function TvWatchInfo({
  title,
  meta,
  audioPref,
  onAudio,
  onNextEpisode,
  onShare,
  onMinimize,
  onRetry,
  onTrailer,
  onFull,
}: {
  title: string;
  meta: string;
  audioPref: AudioPreference;
  onAudio: (pref: AudioPreference) => void;
  onNextEpisode?: () => void;
  onShare: () => void;
  onMinimize?: () => void;
  onRetry: () => void;
  onTrailer?: () => void;
  onFull: () => void;
}) {
  return (
    <section className="shrink-0 bg-[#090a0f] px-4 pb-2 pt-4 text-white sm:px-5">
      <h1 className="line-clamp-2 text-[22px] font-bold leading-tight tracking-[-0.025em]">{title}</h1>
      {meta && <p className="mt-1 text-[13px] text-white/55">{meta}</p>}

      <div className="mt-3.5 flex items-center gap-3">
        <span className="text-[12px] font-medium text-white/45">Audio</span>
        <div role="radiogroup" aria-label="Preferred audio" className="flex rounded-full bg-white/[0.06] p-0.5">
          {(
            [
              ['hi', 'Hindi'],
              ['en', 'English'],
              ['any', 'Any'],
            ] as const
          ).map(([pref, label]) => {
            const on = audioPref === pref;
            return (
              <button
                key={pref}
                type="button"
                role="radio"
                aria-checked={on}
                onClick={() => onAudio(pref)}
                className={cn(
                  'h-7 rounded-full px-3 text-[12.5px] font-semibold transition-colors duration-200',
                  on ? 'bg-white text-black' : 'text-white/60 hover:text-white',
                )}
              >
                {label}
              </button>
            );
          })}
        </div>
      </div>

      <div className="mt-4 flex justify-between gap-1 sm:justify-start sm:gap-6">
        {onNextEpisode && <Action icon={<SkipForward />} label="Next episode" onClick={onNextEpisode} />}
        <Action icon={<Send />} label="Share" onClick={onShare} />
        {onMinimize && <Action icon={<PictureInPicture2 />} label="Small window" onClick={onMinimize} />}
        <Action icon={<RefreshCw />} label="Retry" onClick={onRetry} />
        {onTrailer && <Action icon={<Film />} label="Trailer" onClick={onTrailer} />}
        <Action icon={<Maximize2 />} label="Full screen" onClick={onFull} className="hidden sm:flex" />
      </div>
    </section>
  );
}

function Action({ icon, label, onClick, className }: { icon: ReactNode; label: string; onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'flex min-w-[64px] flex-col items-center gap-1.5 rounded-xl px-1.5 py-1.5 text-white/85 transition active:scale-95 hover:text-white [&_svg]:size-[21px] [&_svg]:stroke-[1.75]',
        className,
      )}
    >
      {icon}
      <span className="text-[11px] font-medium text-white/55">{label}</span>
    </button>
  );
}
