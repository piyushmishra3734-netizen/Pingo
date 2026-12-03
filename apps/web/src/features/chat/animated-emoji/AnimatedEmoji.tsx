import { useEffect, useRef, useState } from 'react';

import { animatedCode } from './emoji.js';
import { fromPack, googleUrl, ourUrl } from './pack.js';

/**
 * One emoji, large, and moving if Noto has an animation for it.
 *
 * ## Lottie, not the WebP
 *
 * Noto ships each animation as a 512px animated WebP too, and an <img> would be
 * the simplest thing here. It is also 620KB for 😂, against 59KB for the same
 * animation as Lottie JSON, which is vector and stays sharp at any size. A
 * thread with a handful of these would otherwise download more than the app.
 *
 * The player is `lottie_light` (SVG only, no expressions, so no `eval`), and it
 * is imported the first time an animated emoji is drawn - nobody who never
 * receives one downloads it.
 *
 * ## When it plays
 *
 * As WhatsApp does: once, the first time it comes on screen, and then it is
 * the normal emoji again; a tap plays it again. In a thread only the newest two big
 * emoji that have not been seen yet get that one play (see `seen-emoji.ts`) -
 * scrolling up through old ones is a wall of still faces, not a wall of motion.
 *
 * Measured, which is why it is this strict: seven Noto emoji looping together
 * kept a mid-range phone's main thread 99% busy, against 3% without them, and
 * even taking turns with pauses it was 64%. One play each costs a moment and
 * then nothing. Somebody who has asked for less motion gets the still glyph and
 * no player at all.
 *
 * The system glyph is drawn first and stays until the animation's first frame
 * is ready, so there is never an empty square - and if anything fails (offline
 * without the pack, both hosts unreachable), the glyph is simply what stays.
 *
 * ## Where the animation comes from
 *
 * The pack on this device if it was downloaded, then our R2 (`pingo-emoji`),
 * then Google's CDN - see `pack.ts`.
 */

type Player = {
  play: () => void;
  stop: () => void;
  goToAndStop: (frame: number, isFrame?: boolean) => void;
  addEventListener: (name: string, cb: () => void) => void;
  destroy: () => void;
  isLoaded: boolean;
};
type Lottie = { loadAnimation: (options: Record<string, unknown>) => Player };

let lottie: Promise<Lottie> | undefined;
function loadLottie(): Promise<Lottie> {
  lottie ??= import('lottie-web/build/player/lottie_light').then(
    (mod) => ((mod as unknown as { default?: Lottie }).default ?? mod) as unknown as Lottie,
  );
  return lottie;
}

/*
 * The JSON, fetched once per emoji and kept as text: Lottie mutates the object
 * it is handed, so every instance parses its own copy. A failure is forgotten,
 * so the next bubble tries again rather than inheriting it.
 */
const animations = new Map<string, Promise<string>>();

async function fetchText(url: string): Promise<string> {
  const response = await fetch(url);
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  return response.text();
}

function loadAnimation(code: string): Promise<string> {
  let pending = animations.get(code);
  if (!pending) {
    pending = (async () => {
      const offline = await fromPack(code);
      if (offline) return offline;
      try {
        return await fetchText(ourUrl(code));
      } catch {
        return fetchText(googleUrl(code));
      }
    })();
    pending.catch(() => animations.delete(code));
    animations.set(code, pending);
  }
  return pending;
}

function prefersLessMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export interface AnimatedEmojiProps {
  emoji: string;
  size: number;
  /**
   * Play once when it first comes on screen. Off, it stays still until tapped.
   * The thread turns it on only for the newest two big emoji that have not
   * been seen yet - WhatsApp's rule.
   */
  autoplay?: boolean;
  /** Called the first time it actually plays on screen, so the caller can remember it was seen. */
  onPlayed?: () => void;
}

export function AnimatedEmoji({ emoji, size, autoplay = true, onPlayed }: AnimatedEmojiProps) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const playerRef = useRef<Player | undefined>(undefined);
  const [ready, setReady] = useState(false);
  // Only while a play is running is the animation shown; before and after, the normal emoji is.
  const [playing, setPlaying] = useState(false);
  const code = animatedCode(emoji);
  // Read through refs: neither should rebuild the player when it changes.
  const autoplayRef = useRef(autoplay);
  autoplayRef.current = autoplay;
  const playedRef = useRef(onPlayed);
  playedRef.current = onPlayed;

  useEffect(() => {
    const box = boxRef.current;
    if (!code || !box || prefersLessMotion()) return;

    let cancelled = false;
    let seen: IntersectionObserver | undefined;

    void Promise.all([loadLottie(), loadAnimation(code)])
      .then(([lib, json]) => {
        if (cancelled) return;
        const player = lib.loadAnimation({
          container: box,
          renderer: 'svg',
          loop: false,
          autoplay: false,
          animationData: JSON.parse(json) as unknown,
          rendererSettings: { preserveAspectRatio: 'xMidYMid meet' },
        });
        playerRef.current = player;
        // With the data handed over inline the first frame can be built before
        // this line runs, and the event will not come again - so ask as well.
        if (player.isLoaded) setReady(true);
        else
          player.addEventListener('DOMLoaded', () => {
            if (!cancelled) setReady(true);
          });
        /*
         * One pass, then back to the normal emoji. Not a rest on frame 0: for
         * some (😭) the first frame is a different face from the emoji itself.
         */
        player.addEventListener('complete', () => {
          player.goToAndStop(0, true);
          if (!cancelled) setPlaying(false);
        });

        if (!autoplayRef.current) return;
        /*
         * Once, the first time it is properly on screen - not on mount, which
         * for a message far up the thread would be a play nobody saw. After
         * that the observer is gone: scrolling back to it does not replay it.
         */
        seen = new IntersectionObserver(
          (entries) => {
            if (!entries.some((entry) => entry.isIntersecting) || document.hidden) return;
            seen?.disconnect();
            seen = undefined;
            player.goToAndStop(0, true);
            setPlaying(true);
            player.play();
            playedRef.current?.();
          },
          { threshold: 0.6 },
        );
        seen.observe(box);
      })
      .catch(() => {
        // Offline or blocked: the glyph that is already there is the answer.
      });

    return () => {
      cancelled = true;
      seen?.disconnect();
      playerRef.current?.destroy();
      playerRef.current = undefined;
      setReady(false);
      setPlaying(false);
    };
  }, [code]);

  return (
    <span
      style={{ position: 'relative', display: 'inline-grid', placeItems: 'center', flexShrink: 0, width: size, height: size }}
      onClick={() => {
        // Tap to play it again - the only way an emoji plays twice. The long press still opens the menu.
        const player = playerRef.current;
        if (!player) return;
        player.goToAndStop(0, true);
        setPlaying(true);
        player.play();
      }}
    >
      {/* The animation draws into this box, shown only while it plays; the rest of the time the glyph is what you see. */}
      <span
        ref={boxRef}
        aria-hidden
        style={{ position: 'absolute', inset: 0, visibility: ready && playing ? 'visible' : 'hidden' }}
      />
      {!(ready && playing) && (
        <span aria-hidden style={{ lineHeight: 1, userSelect: 'none', fontSize: Math.round(size * 0.82) }}>
          {emoji}
        </span>
      )}
    </span>
  );
}
