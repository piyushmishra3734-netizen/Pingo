import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * Wrapped's background music: one quiet loop under the whole story.
 *
 * It starts on "Let's begin" (a tap, so the phone allows sound), rises
 * gently instead of starting at full level, sits low under everything, and
 * fades away on close. It pauses when the app goes to the background. Muting
 * is remembered, so someone who turned it off is not surprised by it again.
 */

const SRC = '/wrapped/music.mp3';
const LEVEL = 0.22;
const MUTED_KEY = 'pingo:wrapped-muted';

function ramp(audio: HTMLAudioElement, to: number, ms: number, done?: () => void): () => void {
  const from = audio.volume;
  const start = performance.now();
  let raf = 0;
  const step = (now: number) => {
    const t = Math.min(1, (now - start) / ms);
    audio.volume = Math.max(0, Math.min(1, from + (to - from) * t));
    if (t < 1) raf = requestAnimationFrame(step);
    else done?.();
  };
  raf = requestAnimationFrame(step);
  return () => cancelAnimationFrame(raf);
}

export function useWrappedMusic(playing: boolean) {
  const audio = useRef<HTMLAudioElement | null>(null);
  const cancel = useRef<() => void>(() => undefined);
  const [muted, setMuted] = useState(() => {
    try {
      return localStorage.getItem(MUTED_KEY) === '1';
    } catch {
      return false;
    }
  });

  const fadeTo = useCallback((level: number, ms: number, then?: () => void) => {
    const a = audio.current;
    if (!a) return;
    cancel.current();
    cancel.current = ramp(a, level, ms, then);
  }, []);

  const start = useCallback(() => {
    if (!audio.current) {
      const a = new Audio(SRC);
      a.loop = true;
      a.preload = 'auto';
      a.volume = 0;
      audio.current = a;
    }
    const a = audio.current;
    a.volume = 0;
    void a.play().then(
      () => fadeTo(LEVEL, 2200),
      () => undefined, // the phone said no; the story goes on in silence
    );
  }, [fadeTo]);

  // Start with the story, unless muted.
  useEffect(() => {
    if (playing && !muted) start();
  }, [playing, muted, start]);

  // Quiet in the background, back on return.
  useEffect(() => {
    const onVisibility = () => {
      const a = audio.current;
      if (!a) return;
      if (document.hidden) a.pause();
      else if (playing && !muted) start();
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [playing, muted, start]);

  // Leaving the screen: stop for good.
  useEffect(
    () => () => {
      cancel.current();
      audio.current?.pause();
      audio.current = null;
    },
    [],
  );

  const toggle = useCallback(() => {
    setMuted((m) => {
      const next = !m;
      try {
        localStorage.setItem(MUTED_KEY, next ? '1' : '0');
      } catch {
        /* fine */
      }
      if (next) fadeTo(0, 500, () => audio.current?.pause());
      return next;
    });
  }, [fadeTo]);

  const fadeOut = useCallback(() => fadeTo(0, 600, () => audio.current?.pause()), [fadeTo]);

  return { muted, toggle, fadeOut };
}
