import { cn } from '@pingo/ui';
import { Check, Download, Sparkles } from 'lucide-react';
import { useRef, useState } from 'react';

import { installPack, packInstalled, PACK_COUNT, PACK_SIZE_LABEL, removePack } from './pack.js';

/**
 * The strip above the emoji picker: download the animated emoji for offline.
 *
 * Three states and nothing else - offered, downloading (with how far), and
 * saved (with a way to take it off the device again). It is a strip, not a
 * dialog, because the picker is open to choose an emoji and that should still
 * be the easiest thing to do.
 */
export function EmojiPackBar() {
  const [state, setState] = useState<'offer' | 'busy' | 'saved'>(() => (packInstalled() ? 'saved' : 'offer'));
  const [done, setDone] = useState(0);
  const [error, setError] = useState<string | undefined>();
  const abort = useRef<AbortController | undefined>(undefined);

  const start = () => {
    setError(undefined);
    setDone(0);
    setState('busy');
    abort.current = new AbortController();
    installPack((count) => setDone(count), abort.current.signal)
      .then(() => setState('saved'))
      .catch((cause: unknown) => {
        setState('offer');
        // Cancelled is a choice, not a failure: no message for it.
        if ((cause as { name?: string })?.name === 'AbortError') return;
        setError(cause instanceof Error ? cause.message : 'The download failed. Try again.');
        // Half a pack is no use and only takes space: clear it.
        void removePack();
      });
  };

  const percent = Math.round((done / PACK_COUNT) * 100);

  return (
    <div className="flex shrink-0 flex-col gap-1 border-b border-line px-3 py-2">
      <div className="flex items-center gap-2.5">
        <Sparkles size={16} className="shrink-0 text-brand" aria-hidden />
        <div className="min-w-0 flex-1">
          <p className="truncate text-[13px] font-semibold text-ink">Animated emoji</p>
          <p className="truncate text-[11px] text-text-secondary">
            {state === 'saved'
              ? 'Saved on this device - they play without internet'
              : state === 'busy'
                ? `Downloading… ${done} of ${PACK_COUNT}`
                : `Download all ${PACK_COUNT} to use them offline (${PACK_SIZE_LABEL})`}
          </p>
        </div>
        {state === 'offer' && (
          <button
            type="button"
            onClick={start}
            className="focus-ring inline-flex shrink-0 items-center gap-1 rounded-full bg-brand px-3 py-1.5 text-[12px] font-semibold text-white active:scale-[0.97]"
          >
            <Download size={14} aria-hidden />
            Download
          </button>
        )}
        {state === 'busy' && (
          <button
            type="button"
            onClick={() => abort.current?.abort()}
            className="focus-ring shrink-0 rounded-full px-3 py-1.5 text-[12px] font-semibold text-text-secondary"
          >
            Cancel
          </button>
        )}
        {state === 'saved' && (
          <button
            type="button"
            onClick={() => {
              void removePack().then(() => setState('offer'));
            }}
            className="focus-ring inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-[12px] font-semibold text-text-secondary"
            aria-label="Remove the downloaded animated emoji"
          >
            <Check size={14} className="text-brand" aria-hidden />
            Remove
          </button>
        )}
      </div>
      {state === 'busy' && (
        <div
          className="h-1 overflow-hidden rounded-full bg-line"
          role="progressbar"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
          aria-label="Downloading animated emoji"
        >
          <div className={cn('h-full rounded-full bg-brand transition-[width] duration-[160ms] ease-standard')} style={{ width: `${percent}%` }} />
        </div>
      )}
      {error && <p className="text-[11px] text-danger">{error}</p>}
    </div>
  );
}
