/**
 * What the viewer sees while a server is being found: the film itself.
 *
 * Its own backdrop, drifting slowly closer; the title large on the left with
 * one quiet line under it; a thin moving line. No spinner, no explanation of
 * providers. Only if it is taking long does one thing appear: a way to try the
 * next server now.
 *
 * In the small window it is the backdrop and the line only.
 *
 * Pure display: it knows nothing about how sources are probed.
 */
export function TvFindingScreen({
  compact = false,
  slow = false,
  title,
  meta,
  backdrop,
  onNext,
}: {
  compact?: boolean;
  slow?: boolean;
  title?: string | undefined;
  meta?: string | undefined;
  /** The title's own picture; the generic one stands in when it has none. */
  backdrop?: string | undefined;
  /** Tries the next server. Offered only when it is slow. */
  onNext?: (() => void) | undefined;
}) {
  const picture = backdrop || '/tv/loading-bg.webp';
  return (
    <div className="absolute inset-0 z-10 overflow-hidden bg-black text-white" role="status" aria-live="polite" aria-label={title ? `Starting ${title}` : 'Starting'}>
      <img
        src={picture}
        alt=""
        aria-hidden
        draggable={false}
        className="absolute inset-0 h-full w-full object-cover opacity-55 motion-safe:animate-[tv-drift_14s_ease-out_both]"
      />
      <div className="absolute inset-0 bg-[linear-gradient(90deg,rgba(0,0,0,.85),rgba(0,0,0,.35)_60%,rgba(0,0,0,.15))]" />

      {compact ? (
        <div className="absolute inset-x-4 bottom-4">
          <span className="relative block h-[2px] w-16 overflow-hidden rounded-full bg-white/15">
            <span className="absolute inset-y-0 w-2/5 rounded-full bg-white motion-safe:animate-[tv-line_1.3s_cubic-bezier(.4,0,.2,1)_infinite]" />
          </span>
        </div>
      ) : (
        <div className="absolute left-[7%] top-1/2 max-w-[min(520px,80%)] -translate-y-1/2">
          {title && <p className="tvm-page text-[clamp(30px,5vw,46px)] font-bold leading-none tracking-[-0.04em]">{title}</p>}
          {meta && <p className="tvm-page mt-2.5 text-[13px] text-white/55 [animation-delay:120ms]">{meta}</p>}
          <span className="relative mt-6 block h-[2px] w-[140px] overflow-hidden rounded-full bg-white/15">
            <span className="absolute inset-y-0 w-2/5 rounded-full bg-white motion-safe:animate-[tv-line_1.3s_cubic-bezier(.4,0,.2,1)_infinite]" />
          </span>
          {onNext && (
            <button
              type="button"
              onClick={onNext}
              tabIndex={slow ? 0 : -1}
              aria-hidden={!slow}
              className="mt-5 flex items-center gap-1 text-[13px] font-medium text-white/70 transition-opacity duration-500 hover:text-white"
              style={{ opacity: slow ? 1 : 0, pointerEvents: slow ? 'auto' : 'none' }}
            >
              Try another server
              <svg width="14" height="14" viewBox="0 0 24 24" aria-hidden>
                <path d="M9 6l6 6-6 6" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
              </svg>
            </button>
          )}
        </div>
      )}
    </div>
  );
}
