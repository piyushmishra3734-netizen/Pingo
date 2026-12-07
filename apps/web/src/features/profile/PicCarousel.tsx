import { cn } from '@pingo/ui';
import { ChevronLeft, ChevronRight, Plus } from 'lucide-react';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';

import { PICS } from './gamerpics.js';

/**
 * The picture chooser: one long reel, the picture in the middle is the one you
 * wear. Scroll (or swipe, or the arrows, or the keyboard) and the reel snaps;
 * the middle picture grows and the rest shrink and fade. No sets, no names,
 * no counters, no effects: just the pictures.
 *
 * ## Why the transforms are written by hand
 *
 * Every item's scale follows the scroll position, frame by frame. Doing that
 * through React state would re-render fifty items sixty times a second; this
 * writes `transform` and `opacity` straight onto the nodes in one animation
 * frame per scroll event, which the compositor handles without layout.
 *
 * ## What counts as choosing
 *
 * The reel settling. A tap only brings a picture to the middle, and the
 * settle that follows chooses it, so there is one path, not two.
 */

const ITEM = 78; // px, the box each picture sits in before it is scaled
const GAP = 30; // px between boxes
const STEP = ITEM + GAP;
const BIG = 1.72; // the middle picture's scale

interface Slot {
  key: string;
  kind: 'upload' | 'own' | 'pic';
  url?: string;
}

export function PicCarousel({
  value,
  onPick,
  ownPhoto,
  onUpload,
  busy,
  className,
}: {
  /** The picture worn now. */
  value: string | undefined;
  onPick: (url: string) => void;
  /** An uploaded photo, offered first so going back to it is a swipe away. */
  ownPhoto?: string | undefined;
  /** Shows an "Add photo" tile at the start of the reel. */
  onUpload?: () => void;
  busy?: boolean;
  className?: string;
}) {
  const slots = useMemo<Slot[]>(() => {
    const out: Slot[] = [];
    if (onUpload) out.push({ key: 'upload', kind: 'upload' });
    if (ownPhoto) out.push({ key: 'own', kind: 'own', url: ownPhoto });
    for (const url of PICS) out.push({ key: url, kind: 'pic', url });
    return out;
  }, [onUpload, ownPhoto]);

  const startAt = () => {
    const i = slots.findIndex((s) => s.url && s.url === value);
    return i >= 0 ? i : Math.max(0, slots.findIndex((s) => s.kind === 'pic'));
  };

  const reel = useRef<HTMLDivElement>(null);
  const nodes = useRef<(HTMLButtonElement | null)[]>([]);
  const [center, setCenter] = useState(startAt);
  const centerRef = useRef(center);
  const frame = useRef(0);
  const settleTimer = useRef<number>(undefined);
  const placed = useRef(false);

  const paint = useCallback(() => {
    frame.current = 0;
    const el = reel.current;
    if (!el) return;
    const at = el.scrollLeft / STEP;
    nodes.current.forEach((node, i) => {
      if (!node) return;
      const d = Math.abs(i - at);
      if (d > 4) {
        node.style.opacity = '0';
        return;
      }
      const near = Math.min(d, 1);
      const far = Math.max(0, d - 1);
      const scale = BIG - (BIG - 0.94) * near - 0.14 * far;
      node.style.transform = `scale(${scale})`;
      node.style.opacity = String(Math.max(0, 1 - 0.38 * near - 0.22 * far));
      node.style.zIndex = String(100 - Math.round(d * 10));
    });
    const nearest = Math.min(slots.length - 1, Math.max(0, Math.round(at)));
    if (nearest !== centerRef.current) {
      centerRef.current = nearest;
      setCenter(nearest);
    }
  }, [slots.length]);

  const settle = useCallback(() => {
    const slot = slots[centerRef.current];
    if (!slot?.url || slot.url === value) return;
    try {
      navigator.vibrate?.(6);
    } catch {
      /* no vibration here */
    }
    onPick(slot.url);
  }, [slots, value, onPick]);

  const onScroll = () => {
    if (!frame.current) frame.current = requestAnimationFrame(paint);
    window.clearTimeout(settleTimer.current);
    settleTimer.current = window.setTimeout(settle, 140);
  };

  const goTo = useCallback((i: number, smooth = true) => {
    const el = reel.current;
    if (!el) return;
    const clamped = Math.min(slots.length - 1, Math.max(0, i));
    el.scrollTo({ left: clamped * STEP, behavior: smooth ? 'smooth' : 'instant' });
  }, [slots.length]);

  // First placement: straight to the worn picture, with no animation.
  useLayoutEffect(() => {
    if (placed.current) return;
    placed.current = true;
    goTo(startAt(), false);
    paint();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // A new photo appears at the front of the reel: bring it to the middle.
  useEffect(() => {
    if (!ownPhoto || ownPhoto !== value) return;
    const i = slots.findIndex((s) => s.kind === 'own');
    if (i >= 0 && i !== centerRef.current) goTo(i);
  }, [ownPhoto, value, slots, goTo]);

  useEffect(() => () => {
    cancelAnimationFrame(frame.current);
    window.clearTimeout(settleTimer.current);
  }, []);

  const current = slots[center];

  return (
    <div className={cn('relative flex w-full flex-col items-center', className)}>
      <div className="relative w-full">
        <div
          ref={reel}
          role="listbox"
          aria-label="Profile pictures"
          aria-activedescendant={current ? `pic-${center}` : undefined}
          tabIndex={0}
          onScroll={onScroll}
          onKeyDown={(e) => {
            if (e.key === 'ArrowRight') {
              e.preventDefault();
              goTo(centerRef.current + 1);
            } else if (e.key === 'ArrowLeft') {
              e.preventDefault();
              goTo(centerRef.current - 1);
            }
          }}
          className="flex h-[170px] snap-x outline-none snap-mandatory items-center overflow-x-auto overscroll-x-contain rounded-[28px] [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
          style={{ gap: GAP, paddingInline: `calc(50% - ${ITEM / 2}px)` }}
        >
          {slots.map((slot, i) => {
            const on = i === center;
            return (
              <button
                key={slot.key}
                id={`pic-${i}`}
                ref={(n) => {
                  nodes.current[i] = n;
                }}
                type="button"
                role="option"
                aria-selected={on}
                aria-label={slot.kind === 'upload' ? 'Add your own photo' : slot.kind === 'own' ? 'Your photo' : `Picture ${i + 1}`}
                onClick={() => {
                  if (slot.kind === 'upload' && on) onUpload?.();
                  else if (!on) goTo(i);
                }}
                className="relative shrink-0 snap-center rounded-full outline-none will-change-transform"
                style={{ width: ITEM, height: ITEM }}
              >
                {slot.kind === 'upload' ? (
                  <span className="grid size-full place-items-center rounded-full bg-sunken text-text-secondary">
                    <Plus size={28} strokeWidth={2} aria-hidden />
                  </span>
                ) : (
                  <img
                    src={slot.url}
                    alt=""
                    draggable={false}
                    loading={Math.abs(i - center) < 6 ? 'eager' : 'lazy'}
                    decoding="async"
                    className="size-full rounded-full bg-sunken object-cover"
                  />
                )}
                {busy && on && slot.kind === 'own' && (
                  <span className="absolute inset-0 grid place-items-center rounded-full bg-black/35">
                    <span className="size-6 animate-spin rounded-full border-[2.5px] border-white/80 border-t-transparent" />
                  </span>
                )}
              </button>
            );
          })}
        </div>

        <button
          type="button"
          aria-label="Previous picture"
          onClick={() => goTo(centerRef.current - 1)}
          disabled={center === 0}
          className="focus-ring absolute left-1 top-1/2 [@media(pointer:coarse)]:hidden grid size-10 -translate-y-1/2 place-items-center rounded-full bg-sunken text-ink transition-opacity active:scale-95 disabled:opacity-0"
        >
          <ChevronLeft size={20} aria-hidden />
        </button>
        <button
          type="button"
          aria-label="Next picture"
          onClick={() => goTo(centerRef.current + 1)}
          disabled={center === slots.length - 1}
          className="focus-ring absolute right-1 top-1/2 [@media(pointer:coarse)]:hidden grid size-10 -translate-y-1/2 place-items-center rounded-full bg-sunken text-ink transition-opacity active:scale-95 disabled:opacity-0"
        >
          <ChevronRight size={20} aria-hidden />
        </button>
      </div>

    </div>
  );
}
