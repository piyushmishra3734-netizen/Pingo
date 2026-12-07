import { cn } from '@pingo/ui';
import { Check } from 'lucide-react';
import { useState } from 'react';

import { PIC_CREDIT, PIC_SETS } from './gamerpics.js';

/**
 * The preset pictures, a row of set tabs over a grid of circles. The chosen
 * one carries a ring and a tick. Used inline on the setup photo step and in a
 * sheet from Edit profile.
 */
export function PicPicker({
  value,
  onPick,
  className,
}: {
  value: string | undefined;
  onPick: (url: string) => void;
  className?: string;
}) {
  const [setId, setSetId] = useState(() => PIC_SETS.find((s) => value && s.pics.includes(value))?.id ?? PIC_SETS[0]!.id);
  const set = PIC_SETS.find((s) => s.id === setId) ?? PIC_SETS[0]!;

  return (
    <div className={cn('flex w-full flex-col gap-3', className)}>
      <div role="tablist" aria-label="Picture sets" className="-mx-1 flex gap-1.5 overflow-x-auto px-1 pb-0.5 [scrollbar-width:none]">
        {PIC_SETS.map((s) => {
          const on = s.id === set.id;
          return (
            <button
              key={s.id}
              type="button"
              role="tab"
              aria-selected={on}
              onClick={() => setSetId(s.id)}
              className={cn(
                'focus-ring h-9 shrink-0 rounded-full px-4 text-[14px] font-semibold transition-colors duration-150',
                on ? 'bg-brand text-on-brand' : 'bg-sunken text-text-secondary',
              )}
            >
              {s.label}
            </button>
          );
        })}
      </div>

      <div role="tabpanel" className="grid grid-cols-4 gap-3 sm:grid-cols-5">
        {set.pics.map((url) => {
          const on = url === value;
          return (
            <button
              key={url}
              type="button"
              onClick={() => onPick(url)}
              aria-label={on ? 'Chosen picture' : 'Use this picture'}
              aria-pressed={on}
              className={cn(
                'focus-ring relative aspect-square w-full rounded-full transition-transform duration-150 active:scale-95',
                on && 'ring-[3px] ring-brand ring-offset-2 ring-offset-surface',
              )}
            >
              <img src={url} alt="" loading="lazy" decoding="async" draggable={false} className="size-full rounded-full bg-sunken object-cover" />
              {on && (
                <span aria-hidden className="absolute -bottom-0.5 -right-0.5 grid size-6 place-items-center rounded-full border-2 border-surface bg-brand text-on-brand">
                  <Check size={13} strokeWidth={3} />
                </span>
              )}
            </button>
          );
        })}
      </div>

      {PIC_CREDIT && <p className="text-center text-[11px] leading-snug text-text-tertiary">{PIC_CREDIT}</p>}
    </div>
  );
}
