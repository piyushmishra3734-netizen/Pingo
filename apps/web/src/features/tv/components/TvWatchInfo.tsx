import { PictureInPicture2, Send } from 'lucide-react';
import { useState } from 'react';

/**
 * Under the film: what it is, and nothing that has to be read before watching.
 *
 * The title, one quiet line of facts, and what it is about in two lines that
 * open on a tap. Two small icons beside the title for the only things people
 * do here (send it to a friend, keep watching in the small window). The
 * language and "retry" are in the Source menu over the film, where the source
 * is; full screen is in the player.
 */
export function TvWatchInfo({
  title,
  meta,
  about,
  onShare,
  onMinimize,
}: {
  title: string;
  meta: string;
  about?: string | undefined;
  onShare: () => void;
  onMinimize?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  return (
    <section className="shrink-0 bg-[#090a0f] px-4 pb-4 pt-4 text-white sm:px-5">
      <div className="flex items-start gap-3">
        <div className="min-w-0 flex-1">
          <h1 className="line-clamp-2 text-[21px] font-bold leading-tight tracking-[-0.025em]">{title}</h1>
          {meta && <p className="mt-1 text-[13px] text-white/50">{meta}</p>}
        </div>
        <div className="-mr-1.5 flex shrink-0 items-center">
          <button type="button" aria-label="Share" onClick={onShare} className="grid size-10 place-items-center rounded-full text-white/75 transition hover:text-white active:scale-95">
            <Send className="size-[19px]" strokeWidth={1.75} />
          </button>
          {onMinimize && (
            <button type="button" aria-label="Keep watching in a small window" onClick={onMinimize} className="grid size-10 place-items-center rounded-full text-white/75 transition hover:text-white active:scale-95">
              <PictureInPicture2 className="size-[19px]" strokeWidth={1.75} />
            </button>
          )}
        </div>
      </div>
      {about && (
        <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} className="mt-2.5 block w-full text-left">
          <span className={`text-[13.5px] leading-relaxed text-white/65 ${open ? 'block' : 'line-clamp-2'}`}>{about}</span>
          {!open && <span className="mt-0.5 block text-[12.5px] font-semibold text-white/80">More</span>}
        </button>
      )}
    </section>
  );
}
