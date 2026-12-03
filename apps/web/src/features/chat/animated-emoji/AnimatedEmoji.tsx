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
 * As WhatsApp does: a few times when it comes on screen, then it rests, and a
 * tap plays it again. An emoji looping forever in the corner of a conversation
 * is a distraction the reader cannot turn off. Somebody who has asked for less
 * motion gets the still glyph and no player at all.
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
   * Keep playing while on screen, rather than twice and rest. For showcases -
   * the picker's Animated row - never for a message in a thread.
   */
  loop?: boolean;
}

export function AnimatedEmoji({ emoji, size, loop = false }: AnimatedEmojiProps) {
  const boxRef = useRef<HTMLSpanElement>(null);
  const playerRef = useRef<Player | undefined>(undefined);
  const playsLeft = useRef(0);
  const [ready, setReady] = useState(false);
  const code = animatedCode(emoji);

  useEffect(() => {
    const box = boxRef.current;
    if (!code || !box || prefersLessMotion()) return;

    let cancelled = false;
    let seen: IntersectionObserver | undefined;

    const start = () => {
      const player = playerRef.current;
      if (!player) return;
      playsLeft.current = loop ? Infinity : PLAYS;
      player.goToAndStop(0, true);
      player.play();
    };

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
  }, [code, loop]);

  return (
    <span
      style={{ position: 'relative', display: 'inline-grid', placeItems: 'center', flexShrink: 0, width: size, height: size }}
      onClick={() => {
        // Tap to play again - and only that; the long press still opens the menu.
        const player = playerRef.current;
        if (!player || loop) return;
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
