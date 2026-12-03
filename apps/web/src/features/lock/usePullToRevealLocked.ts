import { useCallback, useEffect, useRef, useState, type RefObject } from 'react';

import { PullGesture } from './pull-gesture.js';

/**
 * Locked chats stay out of sight until the list is pulled down from its top,
 * the way WhatsApp does it: the row slides open above the chats, following the
 * finger with a rubber-band give, and on letting go it either springs open and
 * stays, or springs shut. Tapping the row then asks for the PIN. Scrolling the
 * list away past it, or leaving the screen, hides it again.
 *
 * On a computer there is no finger: scrolling up with the wheel while already
 * at the top does the same.
 *
 * ## Smooth, not React-smooth
 *
 * Every finger move writes the height and the row's fade straight to the DOM
 * in an animation frame - no React render per touchmove - and only "open" /
 * "shut" is state. The release is a CSS transition with a slight overshoot, so
 * it settles like a spring instead of stopping dead.
 */

/** A spring-like settle: quick out, a hint of overshoot, soft landing. */
const SPRING = 'cubic-bezier(0.2, 0.95, 0.25, 1.12)';
const SETTLE_MS = 460;
/** How far past "enough" the finger can stretch it, as a share of the row. */
const STRETCH = 0.55;
/** Wheel travel (px, upwards, at the top) that counts as a pull on a computer. */
const WHEEL_OPEN = 90;

export function usePullToRevealLocked(
  scroller: RefObject<HTMLElement | null>,
  enabled: boolean,
): {
  /** The collapsible box the row sits in. */
  boxRef: RefObject<HTMLDivElement | null>;
  /** The row inside it, faded and scaled in as it opens. */
  rowRef: RefObject<HTMLDivElement | null>;
  revealed: boolean;
  hide: () => void;
} {
  const boxRef = useRef<HTMLDivElement | null>(null);
  const rowRef = useRef<HTMLDivElement | null>(null);
  const [revealed, setRevealed] = useState(false);
  const openRef = useRef(false);

  /** Draws the box at `height`, the row's fade and lift following how open it is. */
  const paint = useCallback((height: number, animate: boolean) => {
    const box = boxRef.current;
    const row = rowRef.current;
    if (!box || !row) return;
    const full = row.offsetHeight || 72;
    const p = Math.max(0, Math.min(1, height / full));
    const transition = animate
      ? `height ${SETTLE_MS}ms ${SPRING}`
      : 'none';
    const rowTransition = animate
      ? `opacity ${SETTLE_MS * 0.7}ms ease-out, transform ${SETTLE_MS}ms ${SPRING}`
      : 'none';
    box.style.transition = transition;
    row.style.transition = rowTransition;
    box.style.height = `${height}px`;
    row.style.opacity = String(Math.min(1, p * 1.25));
    // Rises out of the gap and grows into place; the lock leads by a touch.
    row.style.transform = `translateY(${(1 - Math.min(1, p)) * -14}px) scale(${0.88 + 0.12 * Math.min(1, p)})`;
  }, []);

  const settle = useCallback(
    (open: boolean) => {
      const full = rowRef.current?.offsetHeight || 72;
      openRef.current = open;
      setRevealed(open);
      paint(open ? full : 0, true);
    },
    [paint],
  );

  const hide = useCallback(() => {
    if (openRef.current) settle(false);
  }, [settle]);

  // Nothing locked any more, or the list went away: closed, without a show.
  useEffect(() => {
    if (enabled) return;
    openRef.current = false;
    setRevealed(false);
    paint(0, false);
  }, [enabled, paint]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || !enabled) return;
    const gesture = new PullGesture();
    let frame = 0;
    let pending = -1;
    let armed = false;
    let base = 0;

    const draw = () => {
      frame = 0;
      if (pending >= 0) paint(pending, false);
    };
    const queue = (height: number) => {
      pending = height;
      if (!frame) frame = requestAnimationFrame(draw);
    };

    /*
     * The rubber band: generous at first, then harder and harder to stretch,
     * never past the row plus `STRETCH` of it. The same curve iOS lists use.
     */
    const band = (down: number, full: number) => {
      const max = full * (1 + STRETCH);
      return max * (1 - Math.exp(-down / (max * 1.15)));
    };

    const start = (event: TouchEvent) => {
      const touch = event.touches[0];
      gesture.start(event.touches.length, touch?.clientX ?? 0, touch?.clientY ?? 0, el.scrollTop);
      base = openRef.current ? rowRef.current?.offsetHeight || 72 : 0;
      pending = -1;
      armed = openRef.current;
    };
    const move = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch) return;
      const step = gesture.move(touch.clientX, touch.clientY, el.scrollTop);
      if (!step.consume) return;
      if (event.cancelable) event.preventDefault();
      const full = rowRef.current?.offsetHeight || 72;
      // Already open: it gives a little more, stiffly, and springs back.
      const height = openRef.current ? base + band(step.down, full) * 0.35 : band(step.down, full);
      queue(height);
      // A small tick as it becomes "enough", once per pull.
      const nowArmed = height >= full * 0.62;
      if (nowArmed && !armed) navigator.vibrate?.(8);
      armed = nowArmed;
    };
    const end = () => {
      const wasPull = pending >= 0;
      gesture.reset();
      if (frame) cancelAnimationFrame(frame);
      frame = 0;
      pending = -1;
      if (wasPull) settle(armed || openRef.current);
    };

    /*
     * Scrolled down past the row: it has done its job. Taken out of the flow
     * and the scroll moved by the same amount in one go, so nothing jumps.
     */
    const onScroll = () => {
      if (!openRef.current) return;
      const full = rowRef.current?.offsetHeight || 72;
      const box = boxRef.current;
      if (!box) return;
      const top = box.offsetTop;
      if (el.scrollTop > top + full + 24) {
        openRef.current = false;
        setRevealed(false);
        paint(0, false);
        el.scrollTop -= full;
      }
    };

    // The wheel, for a computer: upwards at the top opens it.
    let wheel = 0;
    let wheelAt = 0;
    const onWheel = (event: WheelEvent) => {
      if (openRef.current || el.scrollTop > 0 || event.deltaY >= 0) {
        wheel = 0;
        return;
      }
      const now = event.timeStamp;
      if (now - wheelAt > 250) wheel = 0;
      wheelAt = now;
      wheel += -event.deltaY;
      if (wheel >= WHEEL_OPEN) {
        wheel = 0;
        settle(true);
      }
    };

    el.addEventListener('touchstart', start, { passive: true });
    el.addEventListener('touchmove', move, { passive: false });
    el.addEventListener('touchend', end);
    el.addEventListener('touchcancel', end);
    el.addEventListener('scroll', onScroll, { passive: true });
    el.addEventListener('wheel', onWheel, { passive: true });
    return () => {
      if (frame) cancelAnimationFrame(frame);
      el.removeEventListener('touchstart', start);
      el.removeEventListener('touchmove', move);
      el.removeEventListener('touchend', end);
      el.removeEventListener('touchcancel', end);
      el.removeEventListener('scroll', onScroll);
      el.removeEventListener('wheel', onWheel);
    };
  }, [scroller, enabled, paint, settle]);

  return { boxRef, rowRef, revealed, hide };
}
