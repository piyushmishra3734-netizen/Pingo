import { cn } from '@pingo/ui';
import { Check, Download, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';

import { AnimatedEmoji } from './AnimatedEmoji.js';
import { installPack, packInstalled, PACK_COUNT, PACK_SIZE_LABEL, removePack } from './pack.js';

/**
 * The top of the emoji picker: the animated emoji, offered, arriving, and then
 * there to use.
 *
 * ## What was wrong with the first version
 *
 * It was a line of text and a button. Nothing on it moved, so it never showed
 * what "animated emoji" meant; the download was a thin bar that said "0 of 846"
 * and gave no sense of anything arriving; and once it finished the picker was
 * exactly as before - the download had no visible result at all.
 *
 * ## Now
 *
 * - **Offered**: five of them, each playing once as the picker opens, so the
 *   strip shows what it is offering.
 * - **Downloading**: the same five start grey and still, and each comes alive
 *   (one play) as its fifth of the pack arrives, over a percentage and the
 *   megabytes - something visibly happening, not a counter.
 * - **Saved**: an "Animated" row of the favourites, straight out of the
 *   device. Each plays once when it comes into view, then rests; tapping one
 *   puts it in the message like any emoji. Removing the download is a small ✕
 *   at the end of the row, out of the way.
 *
 * Never on a loop: see AnimatedEmoji for what looping cost on a phone.
 */

/** Shown on the offer and while downloading - one per fifth of the download. */
const PREVIEW = ['😂', '❤️', '🔥', '🥳', '😍'];

/** The Animated row once the pack is in: the ones people actually send. */
const FAVOURITES = [
  '😂', '❤️', '😍', '🔥', '🥳', '😭', '🥺', '🙏', '👍', '😘', '🤣', '😎',
  '🥰', '😱', '🤯', '💯', '🎉', '😡', '🤔', '🙈', '👻', '💀', '🤡', '✨',
];

const PACK_MB = 8.7;

export function EmojiPackBar({ onPick }: { onPick?: (emoji: string) => void }) {
  const [state, setState] = useState<'offer' | 'busy' | 'done' | 'saved'>(() => (packInstalled() ? 'saved' : 'offer'));
  const [count, setCount] = useState(0);
  const [error, setError] = useState<string | undefined>();
  const abort = useRef<AbortController | undefined>(undefined);

  // Stop a download in flight when the picker closes; half a pack is thrown away.
  useEffect(() => () => abort.current?.abort(), []);

  // "Done" is a moment, then the row it unlocked.
  useEffect(() => {
    if (state !== 'done') return;
    const timer = window.setTimeout(() => setState('saved'), 1400);
    return () => window.clearTimeout(timer);
  }, [state]);

  const start = () => {
    setError(undefined);
    setCount(0);
    setState('busy');
    abort.current = new AbortController();
    installPack((done) => setCount(done), abort.current.signal)
      .then(() => setState('done'))
      .catch((cause: unknown) => {
        setState('offer');
        void removePack();
        // Cancelled is a choice, not a failure: no message for it.
        if ((cause as { name?: string })?.name === 'AbortError') return;
        setError(cause instanceof Error ? cause.message : 'The download failed. Try again.');
      });
  };

  const fraction = count / PACK_COUNT;
  const percent = Math.round(fraction * 100);

  if (state === 'saved') {
    return (
      <div className="flex shrink-0 items-center gap-1 border-b border-line py-1.5 pl-3">
        <span className="shrink-0 text-[11px] font-semibold tracking-wide text-text-secondary uppercase">Animated</span>
        <div className="flex min-w-0 flex-1 gap-0.5 overflow-x-auto [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
          {FAVOURITES.map((emoji) => (
            <button
              key={emoji}
              type="button"
              aria-label={`Insert ${emoji}`}
              onClick={() => onPick?.(emoji)}
              className="focus-ring grid size-11 shrink-0 place-items-center rounded-xl active:scale-[0.92] active:bg-line"
            >
              <AnimatedEmoji emoji={emoji} size={34} />
            </button>
          ))}
        </div>
        <button
          type="button"
          onClick={() => void removePack().then(() => setState('offer'))}
          aria-label="Remove the downloaded animated emoji from this device"
          title="Remove download"
          className="focus-ring grid size-9 shrink-0 place-items-center text-text-tertiary"
        >
          <X size={15} aria-hidden />
        </button>
      </div>
    );
  }

  return (
    <div className="flex shrink-0 flex-col gap-2 border-b border-line px-3 pt-2.5 pb-2">
      <div className="flex items-center gap-3">
        {/* The five, playing. While downloading, each lights up as its fifth arrives. */}
        <div className="flex shrink-0">
          {PREVIEW.map((emoji, index) => {
            const lit = state !== 'busy' || fraction >= (index + 1) / PREVIEW.length;
            return (
              <span
                key={emoji}
                className={cn(
                  'transition-[filter,opacity] duration-[320ms] ease-standard',
                  !lit && 'opacity-40 grayscale',
                )}
              >
                {/* Grey and still until its share has arrived: a plain glyph costs nothing. */}
                {lit ? (
                  <AnimatedEmoji emoji={emoji} size={26} />
                ) : (
                  <span className="grid size-[26px] place-items-center text-[21px] leading-none">{emoji}</span>
                )}
              </span>
            );
          })}
        </div>

        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold text-ink">
            {state === 'done' ? `${PACK_COUNT} animated emoji saved` : state === 'busy' ? `Downloading ${percent}%` : 'Get animated emoji'}
          </p>
          <p className="truncate text-[11px] text-text-secondary">
            {state === 'done'
              ? 'They play without internet now'
              : state === 'busy'
                ? `${(fraction * PACK_MB).toFixed(1)} of ${PACK_MB} MB · ${count} of ${PACK_COUNT}`
                : `${PACK_SIZE_LABEL} · works offline`}
          </p>
        </div>

        {state === 'offer' && (
          <button
            type="button"
            onClick={start}
            className="focus-ring inline-flex shrink-0 items-center gap-1.5 rounded-full bg-brand px-3.5 py-2 text-[12px] font-semibold text-white active:scale-[0.97]"
          >
            <Download size={14} aria-hidden />
            Get
          </button>
        )}
        {state === 'busy' && (
          <button
            type="button"
            onClick={() => abort.current?.abort()}
            aria-label="Cancel the download"
            className="focus-ring grid size-8 shrink-0 place-items-center rounded-full bg-line text-text-secondary"
          >
            <X size={15} aria-hidden />
          </button>
        )}
        {state === 'done' && (
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-brand text-white" aria-hidden>
            <Check size={16} strokeWidth={2.6} />
          </span>
        )}
      </div>

      {(state === 'busy' || state === 'done') && (
        <div
          className="h-1.5 overflow-hidden rounded-full bg-line"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={state === 'done' ? 100 : percent}
          aria-label="Downloading animated emoji"
        >
          <div
            className="h-full rounded-full bg-[linear-gradient(90deg,var(--color-brand),var(--color-brand-alt))] transition-[width] duration-[160ms] ease-standard"
            style={{ width: `${state === 'done' ? 100 : Math.max(percent, 3)}%` }}
          />
        </div>
      )}
      {error && <p className="text-[11px] text-danger">{error}</p>}
    </div>
  );
}
