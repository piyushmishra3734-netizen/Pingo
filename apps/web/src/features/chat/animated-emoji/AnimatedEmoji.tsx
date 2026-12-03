import { useEffect, useRef, useState } from 'react';

import { animationUrl } from './emoji.js';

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
 * As WhatsApp does: a few times when it comes on screen, then it rests, and a
 * tap plays it again. An emoji looping forever in the corner of a conversation
 * is a distraction the reader cannot turn off. Somebody who has asked for less
 * motion gets the still glyph and no player at all.
 *
 * The system glyph is drawn first and stays until the animation's first frame
 * is ready, so there is never an empty square - and if anything fails (offline,
 * Google's CDN unreachable), the glyph is simply what stays.
 */

/** How many times it plays each time it comes into view. */
const PLAYS = 2;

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
 * it is handed, so every instance parses its own copy. A failed fetch is
 * forgotten, so the next bubble tries again rather than inheriting the failure.
 */
const animations = new Map<string, Promise<string>>();
function loadAnimation(url: string): Promise<string> {
  let pending = animations.get(url);
  if (!pending) {
    pending = fetch(url).then((response) => {
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      return response.text();
    });
    pending.catch(() => animations.delete(url));
    animations.set(url, pending);
  }
  return pending;
}

function prefersLessMotion(): boolean {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function AnimatedEmoji({ emoji, size }: { emoji: string; size: number }) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const playerRef = useRef<Player | undefined>(undefined);
  const playsLeft = useRef(0);
  const [ready, setReady] = useState(false);
  const url = animationUrl(emoji);

  useEffect(() => {
    const box = boxRef.current;
    if (!url || !box || prefersLessMotion()) return;

    let cancelled = false;
    let seen: IntersectionObserver | undefined;

    const start = () => {
      const player = playerRef.current;
      if (!player) return;
      playsLeft.current = PLAYS;
      player.goToAndStop(0, true);
      player.play();
    };

    void Promise.all([loadLottie(), loadAnimation(url)])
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
        // One play is one pass through the clip; after the last, rest on frame 0.
        player.addEventListener('complete', () => {
          playsLeft.current -= 1;
          if (playsLeft.current > 0) {
            player.goToAndStop(0, true);
            player.play();
          } else {
            player.goToAndStop(0, true);
          }
        });

        seen = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              if (entry.isIntersecting && !document.hidden) start();
              else player.stop();
            }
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
    };
  }, [url]);

  return (
    <span
      style={{ position: 'relative', display: 'inline-grid', placeItems: 'center', flexShrink: 0, width: size, height: size }}
      onClick={() => {
        // Tap to play again - and only that; the long press still opens the menu.
        const player = playerRef.current;
        if (!player) return;
        playsLeft.current = 1;
        player.goToAndStop(0, true);
        player.play();
      }}
    >
      {/* The animation draws into this box; the glyph sits over it until the first frame is in. */}
      <span ref={boxRef} aria-hidden style={{ position: 'absolute', inset: 0 }} />
      {!ready && (
        <span aria-hidden style={{ lineHeight: 1, userSelect: 'none', fontSize: Math.round(size * 0.82) }}>
          {emoji}
        </span>
      )}
    </span>
  );
}
