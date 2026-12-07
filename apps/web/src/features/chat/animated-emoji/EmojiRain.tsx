import { useEffect, useMemo, type CSSProperties } from 'react';

/**
 * An emoji falling down the conversation, once - Instagram's emoji rain.
 *
 * Set off by a message that is just one of a few chosen emoji (see
 * `rainEmoji`), sent or received while the thread is open. It covers the
 * thread, never takes a touch (`pointer-events: none`), and removes itself when
 * the last one has left the screen.
 *
 * ## Why this breaks the 320ms rule
 *
 * Every other motion in PINGO explains a state change and is over in 320ms or
 * less. This is not a state change, it is the point of the message - asked for
 * by name - and a rain that is over in a third of a second is a flicker. It is
 * still linear (no bounce), still once, and it is not drawn at all for somebody
 * who has asked for less motion.
 *
 * The drops are the system glyph rather than the animation: twenty Lottie
 * players at once is a dropped frame on a mid-range phone, and nobody can tell
 * a falling emoji is not also waving.
 */

const DROPS = 22;

interface Drop {
  left: number;
  size: number;
  delay: number;
  duration: number;
  drift: number;
  turn: number;
}

function makeDrops(): Drop[] {
  return Array.from({ length: DROPS }, () => ({
    left: Math.random() * 92,
    size: 28 + Math.random() * 26,
    delay: Math.random() * 900,
    duration: 2200 + Math.random() * 1100,
    drift: (Math.random() - 0.5) * 80,
    turn: (Math.random() - 0.5) * 60,
  }));
}

export function EmojiRain({ emoji, onDone }: { emoji: string; onDone: () => void }) {
  const still = typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  const drops = useMemo(makeDrops, []);

  useEffect(() => {
    if (still) {
      onDone();
      return;
    }
    const last = Math.max(...drops.map((drop) => drop.delay + drop.duration));
    const timer = window.setTimeout(onDone, last + 100);
    return () => window.clearTimeout(timer);
  }, [drops, onDone, still]);

  if (still) return null;

  return (
    // Laid out in plain styles, not utilities: a drop that is not positioned is
    // an inline span, and an inline span ignores `transform` - the rain would
    // pile up at the top instead of falling.
    <div aria-hidden style={{ position: 'absolute', inset: 0, zIndex: 70, overflow: 'hidden', pointerEvents: 'none' }}>
      <style>{`
@keyframes pingo-emoji-fall {
  from { transform: translate3d(0, -12vh, 0) rotate(0deg); opacity: 1; }
  85% { opacity: 1; }
  to { transform: translate3d(var(--drift), 112vh, 0) rotate(var(--turn)); opacity: 0; }
}`}</style>
      {drops.map((drop, index) => (
        <span
          key={index}
          style={
            {
              position: 'absolute',
              top: 0,
              display: 'block',
              lineHeight: 1,
              userSelect: 'none',
              willChange: 'transform',
              left: `${drop.left}%`,
              fontSize: drop.size,
              transform: 'translate3d(0, -12vh, 0)',
              animation: `pingo-emoji-fall ${drop.duration}ms linear ${drop.delay}ms both`,
              '--drift': `${drop.drift}px`,
              '--turn': `${drop.turn}deg`,
            } as CSSProperties
          }
        >
          {emoji}
        </span>
      ))}
    </div>
  );
}
