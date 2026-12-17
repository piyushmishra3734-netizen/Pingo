import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react';
import { pushBackHandler } from '../../native/back-stack.js';

/**
 * PINGO TV's own controls, over a `<video>` it plays itself (MovieBox and the
 * resolver sources). An iframe source is somebody else's page and keeps its
 * own controls; nothing here reaches into it.
 *
 * ## What is on screen, and why so little
 *
 * The title and year, three glyphs in the middle (back 10, play or pause,
 * forward 10), one thin line with the time either side, and two icons in the
 * corner: episodes (when the page has them) and settings. No labels, no pills,
 * no hints. Everything else (audio, subtitles, quality, speed) is in the one
 * panel behind the settings icon.
 *
 * ## How it behaves
 *
 * - A tap shows or hides it; while the film plays it hides itself after 3 s.
 * - Double tap on the left or right third goes back or forward 10 s, with a
 *   soft light on that side and a short vibration; more taps add 10 s each.
 * - Hold anywhere: 2x until let go.
 * - Swipe up or down: brightness on the left half (the picture's own, not the
 *   phone's), volume on the right. Pinch: fill the screen or fit it.
 * - Touching the line makes it thicker and shows the time above the finger;
 *   the middle glyphs step aside so the eye is on the time.
 * - Paused for a few seconds, the picture dims and the title and what it is
 *   about come up on the left, the way a cinema app does.
 * - The film starts with sound. If a browser refuses that, it plays muted and
 *   the first touch anywhere here gives it sound.
 *
 * Motion is transform and opacity only, 160 to 500 ms, so it costs the
 * compositor and never the layout.
 */

export interface ChromeChoice {
  id: number;
  label: string;
}

export interface ChromeSettings {
  audio: ChromeChoice[];
  audioId: number;
  onAudio: (id: number) => void;
  subtitles: string[];
  subLabel: string | null;
  onSubtitle: (label: string | null) => void;
  levels: ChromeChoice[];
  levelId: number;
  onLevel: (id: number) => void;
  versions: string[];
  versionIndex: number;
  onVersion: ((index: number) => void) | undefined;
  /** MovieBox's languages, each its own file: shown under Audio in place of tracks. */
  dubs?: string[] | undefined;
  dubIndex?: number | undefined;
  onDub?: ((index: number) => void) | undefined;
}

/** The download button and its panel. */
export interface ChromeDownload {
  state: 'none' | 'downloading' | 'paused' | 'failed' | 'done';
  /** 0..1 while downloading. */
  progress: number;
  /** "Hindi dub · 480p · 1.4 GB", once there is a download. */
  summary?: string | undefined;
  /** What can be downloaded: "480p" / "Hindi dub · 1.4 GB". */
  options: { label: string; detail: string; onPick: () => void }[];
  /** Said in place of the options while there are none: still looking, or none to be had. */
  note?: string | undefined;
  onCancel: () => void;
  onDelete: () => void;
  onRetry: () => void;
}

const SPEEDS = [0.75, 1, 1.25, 1.5, 2];
const HIDE_MS = 3000;
const INFO_MS = 4000;

function fmt(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) seconds = 0;
  const s = Math.floor(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const x = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(x).padStart(2, '0')}` : `${m}:${String(x).padStart(2, '0')}`;
}

const buzz = () => {
  try {
    navigator.vibrate?.(8);
  } catch {
    /* no vibration here */
  }
};

/* ---- glyphs, drawn for this player: one weight, rounded ends ---- */

const shadow = { filter: 'drop-shadow(0 2px 14px rgba(0,0,0,.35))' };

function PauseGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" style={shadow} aria-hidden>
      <rect x="12" y="8" width="8" height="32" rx="2.5" fill="#fff" />
      <rect x="28" y="8" width="8" height="32" rx="2.5" fill="#fff" />
    </svg>
  );
}

function PlayGlyph({ size }: { size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 48 48" style={shadow} aria-hidden>
      <path d="M15 9.5c0-1.6 1.7-2.5 3-1.7l21 13.6c1.2.8 1.2 2.6 0 3.4L18 38.2c-1.3.8-3-.1-3-1.7z" fill="#fff" />
    </svg>
  );
}

function SkipGlyph({ back = false, size }: { back?: boolean; size: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 44 44" style={shadow} aria-hidden>
      <g style={back ? { transform: 'scaleX(-1)', transformOrigin: '22px 22px' } : undefined}>
        <path d="M35 22a13 13 0 1 1-4.6-9.9" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" />
        <path d="M31.4 6.4l-.9 6.2-6.2-.9" fill="none" stroke="#fff" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" />
      </g>
      <text x="22" y="26.6" textAnchor="middle" fontSize="12" fontWeight="650" fill="#fff" fontFamily="Inter, sans-serif">
        10
      </text>
    </svg>
  );
}

function TuneGlyph() {
  return (
    <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
      <path d="M4 8h9M17 8h3M4 16h3M11 16h9" />
      <circle cx="15" cy="8" r="2" />
      <circle cx="9" cy="16" r="2" />
    </svg>
  );
}

/** Full screen: four corners out; leaving it: four corners in. */
function FullGlyph({ on }: { on: boolean }) {
  return (
    <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      {on ? (
        <path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5" />
      ) : (
        <path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5" />
      )}
    </svg>
  );
}

/**
 * The download button: an arrow; while downloading, a ring that fills as the
 * bytes come in; a tick once the film is on the phone.
 */
function DownloadGlyph({ state, progress }: { state: ChromeDownload['state']; progress: number }) {
  const r = 9;
  const c = 2 * Math.PI * r;
  if (state === 'done') {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden className="tvm-tick">
        <circle cx="12" cy="12" r={r} fill="#fff" />
        <path d="M8 12.2l2.6 2.6L16 9.4" stroke="#000" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
    );
  }
  if (state === 'downloading' || state === 'paused' || state === 'failed') {
    return (
      <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden>
        <circle cx="12" cy="12" r={r} stroke="rgba(255,255,255,.25)" strokeWidth="2" />
        <circle
          cx="12"
          cy="12"
          r={r}
          stroke={state === 'failed' ? '#ff6b6b' : '#fff'}
          strokeWidth="2"
          strokeLinecap="round"
          strokeDasharray={c}
          strokeDashoffset={c * (1 - Math.max(0.02, Math.min(1, progress)))}
          transform="rotate(-90 12 12)"
          style={{ transition: 'stroke-dashoffset 600ms linear' }}
        />
        {state === 'downloading' ? (
          <rect x="9.5" y="9.5" width="5" height="5" rx="1" fill="#fff" />
        ) : (
          <path d="M12 8.5v6M9.5 12.5L12 15l2.5-2.5" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" />
        )}
      </svg>
    );
  }
  return (
    <svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M12 4v11M7.5 10.5L12 15l4.5-4.5M5 19.5h14" />
    </svg>
  );
}

function SunGlyph() {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" aria-hidden>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5.3 5.3l1.4 1.4M17.3 17.3l1.4 1.4M5.3 18.7l1.4-1.4M17.3 6.7l1.4-1.4" />
    </svg>
  );
}

function VolumeGlyph({ muted }: { muted: boolean }) {
  return (
    <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M4 9.5h3.5L12 5.5v13l-4.5-4H4z" fill="#fff" stroke="none" />
      {muted ? <path d="M16 9.5l5 5M21 9.5l-5 5" /> : <path d="M16 8.5a5 5 0 0 1 0 7M18.5 6a8.5 8.5 0 0 1 0 12" />}
    </svg>
  );
}

function CheckGlyph() {
  return (
    <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round" aria-hidden>
      <path d="M5 12.5l4.5 4.5L19 7" />
    </svg>
  );
}

/* ---- the chrome ---- */

export function TvPlayerChrome({
  video,
  title,
  meta,
  about,
  compact = false,
  settings,
  hideTitle = false,
  onActivity,
  onUi,
  fullscreen,
  download,
}: {
  video: HTMLVideoElement | null;
  title: string;
  /** One quiet line under the title, e.g. "2010 · Hindi". */
  meta?: string | undefined;
  /** What it is about, for the paused screen. */
  about?: string | undefined;
  /** The small player over a chat: play / pause and the line, nothing else. */
  compact?: boolean;
  settings?: ChromeSettings | undefined;
  /** The page shows the title itself (full screen on a computer has its own bar). */
  hideTitle?: boolean;
  /** The mouse moved over the film: the page's own bar wakes with these controls. */
  onActivity?: (() => void) | undefined;
  /** The controls came up or went away: the page's own buttons follow them, so the two never disagree. */
  onUi?: ((visible: boolean) => void) | undefined;
  /** Full screen, in the corner where every player keeps it. Left out in the small player. */
  fullscreen?: { on: boolean; toggle: () => void } | undefined;
  /** The download button, left of settings. Left out where downloading is not possible. */
  download?: ChromeDownload | undefined;
}) {
  const [playing, setPlaying] = useState(false);
  const [at, setAt] = useState(0);
  const [duration, setDuration] = useState(0);
  const [buffered, setBuffered] = useState(0);
  const [waiting, setWaiting] = useState(false);
  const [shown, setShown] = useState(true);
  /** The panel open over the film: settings, or the download one. */
  const [sheet, setSheet] = useState<false | 'settings' | 'download'>(false);
  const [scrub, setScrub] = useState<number | null>(null);
  /** The side a double tap jumped, and how far all the taps in that run have gone. */
  const [jump, setJump] = useState<{ side: 'back' | 'fwd'; total: number } | null>(null);
  /** Held down: playing at 2x until let go. */
  const [fast, setFast] = useState(false);
  /** A swipe on the left (brightness) or right (volume), and where it is. */
  const [level, setLevel] = useState<{ kind: 'bright' | 'vol'; v: number } | null>(null);
  /** A pinch: the film fills the screen, or fits it. */
  const [fit, setFit] = useState<'contain' | 'cover'>('contain');
  const [fitNote, setFitNote] = useState(false);
  const [info, setInfo] = useState(false);
  const [speed, setSpeed] = useState(1);
  /** The player at the top of an upright phone: smaller glyphs, and the paused screen without the summary. */
  const [small, setSmall] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = rootRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const ro = new ResizeObserver(([entry]) => setSmall((entry?.contentRect.height ?? 999) < 300));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const hideTimer = useRef<number | undefined>(undefined);
  const tapTimer = useRef<number | undefined>(undefined);
  const jumpTimer = useRef<number | undefined>(undefined);
  const lastTap = useRef<{ t: number; x: number } | null>(null);
  const seekRun = useRef<{ side: 'back' | 'fwd'; until: number; total: number } | null>(null);
  const pointers = useRef(new Map<number, { x: number; y: number }>());
  const gesture = useRef<{ sx: number; sy: number; mode: 'none' | 'hold' | 'swipe' | 'pinch'; base: number; dist: number; side: 'bright' | 'vol' }>({
    sx: 0,
    sy: 0,
    mode: 'none',
    base: 0,
    dist: 0,
    side: 'vol',
  });
  const holdTimer = useRef<number | undefined>(undefined);
  const levelTimer = useRef<number | undefined>(undefined);
  const fitTimer = useRef<number | undefined>(undefined);
  const bright = useRef(1);
  const rateBeforeFast = useRef(1);
  const trackRef = useRef<HTMLDivElement>(null);

  /* What the element is doing. */
  useEffect(() => {
    if (!video) return;
    const sync = () => {
      setPlaying(!video.paused && !video.ended);
      setAt(video.currentTime || 0);
      setDuration(Number.isFinite(video.duration) ? video.duration : 0);
      const b = video.buffered;
      setBuffered(b.length ? b.end(b.length - 1) : 0);
    };
    const onWait = () => setWaiting(true);
    const onGo = () => setWaiting(false);
    const events = ['play', 'pause', 'timeupdate', 'durationchange', 'loadedmetadata', 'progress', 'seeked', 'ended', 'ratechange'] as const;
    for (const e of events) video.addEventListener(e, sync);
    video.addEventListener('waiting', onWait);
    for (const e of ['playing', 'canplay', 'seeked'] as const) video.addEventListener(e, onGo);
    sync();
    return () => {
      for (const e of events) video.removeEventListener(e, sync);
      video.removeEventListener('waiting', onWait);
      for (const e of ['playing', 'canplay', 'seeked'] as const) video.removeEventListener(e, onGo);
    };
  }, [video]);

  /* Hides itself while the film plays and nothing is being touched. */
  /** The mouse is over a control: nothing hides under it. */
  const overControls = useRef(false);
  const hideLater = useCallback(() => {
    window.clearTimeout(hideTimer.current);
    hideTimer.current = window.setTimeout(function check() {
      if (overControls.current) hideTimer.current = window.setTimeout(check, 800);
      else setShown(false);
    }, HIDE_MS);
  }, []);
  const poke = useCallback(() => {
    setShown(true);
    hideLater();
  }, [hideLater]);
  useEffect(() => {
    window.clearTimeout(hideTimer.current);
    if (playing && !sheet && scrub === null) hideLater();
    else setShown(true);
    return () => window.clearTimeout(hideTimer.current);
  }, [playing, sheet, scrub, hideLater]);

  /* Paused a while: the title comes up. */
  useEffect(() => {
    setInfo(false);
    if (compact || playing || sheet || scrub !== null || !duration || video?.ended) return;
    const t = window.setTimeout(() => setInfo(true), INFO_MS);
    return () => window.clearTimeout(t);
  }, [compact, playing, sheet, scrub, duration, video]);

  useEffect(
    () => () => {
      window.clearTimeout(tapTimer.current);
      window.clearTimeout(jumpTimer.current);
      window.clearTimeout(holdTimer.current);
      window.clearTimeout(levelTimer.current);
      window.clearTimeout(fitTimer.current);
    },
    [],
  );

  /* Brightness is the picture's own, so it goes with this player and never touches the phone's setting. */
  useEffect(() => {
    if (!video) return;
    video.style.objectFit = fit;
    video.style.transition = 'filter 120ms linear';
  }, [video, fit]);

  const wake = () => {
    if (video && video.muted) video.muted = false;
  };

  const toggle = useCallback(() => {
    if (!video) return;
    wake();
    if (video.paused || video.ended) void video.play().catch(() => undefined);
    else video.pause();
    buzz();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video]);

  const seekBy = useCallback(
    (delta: number) => {
      if (!video) return;
      const end = Number.isFinite(video.duration) ? video.duration : Infinity;
      const to = Math.max(0, Math.min(end - 0.5, video.currentTime + delta));
      video.currentTime = to;
      // The element answers with the new time only after it has seeked; the line should not jump back meanwhile.
      setAt(to);
    },
    [video],
  );

  const flash = (side: 'back' | 'fwd', total = 10) => {
    setJump({ side, total });
    window.clearTimeout(jumpTimer.current);
    jumpTimer.current = window.setTimeout(() => setJump(null), 700);
  };

  /* Keyboard, for a computer. */
  useEffect(() => {
    if (compact) return;
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
      if (e.key === ' ' || e.key === 'k') {
        e.preventDefault();
        // A focused button would also take the Space (on key up) and undo this toggle.
        const focused = document.activeElement as HTMLElement | null;
        if (focused && focused !== document.body && rootRef.current?.contains(focused)) focused.blur();
        toggle();
        poke();
      } else if (e.key === 'ArrowRight' || e.key === 'l') {
        e.preventDefault();
        seekBy(10);
        flash('fwd');
      } else if (e.key === 'ArrowLeft' || e.key === 'j') {
        e.preventDefault();
        seekBy(-10);
        flash('back');
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [compact, toggle, seekBy, poke]);

  /*
   * The surface: what a finger does on the picture.
   *
   * - tap: show or hide the controls
   * - two quick taps on a side: 10 s that way; every further tap on the same
   *   side while the light is up adds another 10 s
   * - hold: 2x until let go
   * - swipe up or down: brightness on the left half, volume on the right
   * - pinch: fill the screen, or fit it
   */
  const onDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // The "up" must come back here wherever the finger or mouse ends up, or a hold never ends.
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* not capturable: the window listeners below still end a hold */
    }
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (pointers.current.size === 2) {
      window.clearTimeout(holdTimer.current);
      const [p1, p2] = [...pointers.current.values()];
      g.mode = 'pinch';
      g.dist = Math.hypot(p1!.x - p2!.x, p1!.y - p2!.y);
      return;
    }
    g.sx = e.clientX;
    g.sy = e.clientY;
    g.mode = 'none';
    window.clearTimeout(holdTimer.current);
    // Hold for 2x is a phone gesture. With a mouse, a slow click is not a request to go faster.
    if (compact || !video || video.paused || sheet || info || e.pointerType === 'mouse') return;
    holdTimer.current = window.setTimeout(() => {
      if (gesture.current.mode !== 'none' || !video) return;
      gesture.current.mode = 'hold';
      rateBeforeFast.current = video.playbackRate;
      video.playbackRate = 2;
      setFast(true);
      setShown(false);
      buzz();
    }, 450);
  };

  const onMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    const g = gesture.current;
    if (g.mode === 'pinch' && pointers.current.size === 2) {
      const [p1, p2] = [...pointers.current.values()];
      const ratio = Math.hypot(p1!.x - p2!.x, p1!.y - p2!.y) / (g.dist || 1);
      const next = ratio > 1.15 ? 'cover' : ratio < 0.87 ? 'contain' : null;
      if (next && next !== fit) {
        setFit(next);
        setFitNote(true);
        window.clearTimeout(fitTimer.current);
        fitTimer.current = window.setTimeout(() => setFitNote(false), 900);
        buzz();
      }
      return;
    }
    if (compact || !video) return;
    const dx = e.clientX - g.sx;
    const dy = e.clientY - g.sy;
    if (g.mode === 'none') {
      if (Math.hypot(dx, dy) > 10) window.clearTimeout(holdTimer.current);
      if (e.pointerType === 'mouse' || Math.abs(dy) < 14 || Math.abs(dy) < Math.abs(dx) * 1.4) return;
      const rect = e.currentTarget.getBoundingClientRect();
      g.mode = 'swipe';
      g.side = g.sx - rect.left < rect.width / 2 ? 'bright' : 'vol';
      g.base = g.side === 'bright' ? bright.current : video.muted ? 0 : video.volume;
    }
    if (g.mode !== 'swipe') return;
    const rect = e.currentTarget.getBoundingClientRect();
    const v = Math.max(g.side === 'bright' ? 0.2 : 0, Math.min(1, g.base - dy / (rect.height * 0.8)));
    if (g.side === 'bright') {
      bright.current = v;
      video.style.filter = v < 0.999 ? `brightness(${v.toFixed(3)})` : '';
    } else {
      video.volume = v;
      video.muted = v === 0;
    }
    setLevel({ kind: g.side, v });
    window.clearTimeout(levelTimer.current);
  };

  /** Ends a hold for 2x, however it ended: the finger lifted, the window lost focus, or the speed was set. */
  const endFast = useCallback(
    (restore = true) => {
      window.clearTimeout(holdTimer.current);
      if (gesture.current.mode === 'hold') {
        gesture.current.mode = 'none';
        if (restore && video) video.playbackRate = rateBeforeFast.current;
      }
      setFast(false);
    },
    [video],
  );

  // A hold whose "up" never reached the surface still ends: anywhere the pointer lifts, or the window goes away.
  useEffect(() => {
    if (!fast) return;
    const stop = () => endFast();
    const hidden = () => {
      if (document.visibilityState === 'hidden') endFast();
    };
    window.addEventListener('pointerup', stop);
    window.addEventListener('pointercancel', stop);
    window.addEventListener('blur', stop);
    document.addEventListener('visibilitychange', hidden);
    return () => {
      window.removeEventListener('pointerup', stop);
      window.removeEventListener('pointercancel', stop);
      window.removeEventListener('blur', stop);
      document.removeEventListener('visibilitychange', hidden);
    };
  }, [fast, endFast]);

  // The speed the panel ticks is the element's own; if anything else changes it during a hold, the 2x tag goes.
  useEffect(() => {
    if (!video) return;
    const onRate = () => {
      if (gesture.current.mode === 'hold') {
        if (video.playbackRate !== 2) endFast(false);
        return;
      }
      setSpeed(video.playbackRate);
    };
    video.addEventListener('ratechange', onRate);
    return () => video.removeEventListener('ratechange', onRate);
  }, [video, endFast]);

  const onUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!pointers.current.has(e.pointerId)) return;
    pointers.current.delete(e.pointerId);
    window.clearTimeout(holdTimer.current);
    const g = gesture.current;
    if (g.mode === 'pinch') {
      if (pointers.current.size === 0) g.mode = 'none';
      return;
    }
    if (g.mode === 'hold') {
      endFast();
      return;
    }
    if (g.mode === 'swipe') {
      levelTimer.current = window.setTimeout(() => setLevel(null), 700);
      g.mode = 'none';
      return;
    }
    tap(e);
  };

  const onCancel = (e: React.PointerEvent<HTMLDivElement>) => {
    pointers.current.delete(e.pointerId);
    endFast();
    gesture.current.mode = 'none';
  };

  const tap = (e: React.PointerEvent<HTMLDivElement>) => {
    wake();
    if (sheet) {
      setSheet(false);
      return;
    }
    if (info) {
      setInfo(false);
      setShown(true);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const x = (e.clientX - rect.left) / rect.width;
    const side: 'back' | 'fwd' = x > 0.5 ? 'fwd' : 'back';
    const edge = x < 0.38 || x > 0.62;
    const now = performance.now();

    // Still inside a run of jumps on this side: every tap is another 10 s.
    const run = seekRun.current;
    if (!compact && run && now < run.until && edge && run.side === side) {
      window.clearTimeout(tapTimer.current);
      run.total += 10;
      run.until = now + 700;
      seekBy(side === 'fwd' ? 10 : -10);
      flash(side, run.total);
      buzz();
      return;
    }

    const prev = lastTap.current;
    lastTap.current = { t: now, x };
    if (!compact && prev && now - prev.t < 280 && edge && Math.abs(prev.x - x) < 0.2) {
      window.clearTimeout(tapTimer.current);
      seekBy(side === 'fwd' ? 10 : -10);
      seekRun.current = { side, until: now + 700, total: 10 };
      flash(side, 10);
      buzz();
      lastTap.current = null;
      return;
    }
    window.clearTimeout(tapTimer.current);
    tapTimer.current = window.setTimeout(() => {
      if (shown) setShown(false);
      else poke();
    }, compact ? 0 : 240);
  };

  /* The line. */
  const fractionAt = (clientX: number) => {
    const rect = trackRef.current?.getBoundingClientRect();
    if (!rect || !duration) return 0;
    return Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
  };
  // A ref as well as state: a quick click's "up" can arrive before React has re-rendered with the "down".
  const scrubbing = useRef(false);
  const [hover, setHover] = useState<number | null>(null);
  const onTrackDown = (e: React.PointerEvent<HTMLDivElement>) => {
    e.stopPropagation();
    if (e.button !== 0) return;
    wake();
    if (!duration) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* the window still gets the up */
    }
    scrubbing.current = true;
    setScrub(fractionAt(e.clientX) * duration);
  };
  const onTrackMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (scrubbing.current) {
      setScrub(fractionAt(e.clientX) * duration);
      return;
    }
    if (e.pointerType === 'mouse' && duration) setHover(fractionAt(e.clientX));
  };
  const onTrackUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!scrubbing.current || !video) return;
    scrubbing.current = false;
    const to = fractionAt(e.clientX) * duration;
    video.currentTime = to;
    setAt(to);
    setScrub(null);
    poke();
  };
  const onTrackCancel = () => {
    scrubbing.current = false;
    setScrub(null);
  };

  const shownAt = scrub ?? at;
  const p = duration ? (shownAt / duration) * 100 : 0;
  const b = duration ? Math.min(100, (buffered / duration) * 100) : 0;
  const ui = (shown || !playing) && !info;
  const thick = scrub !== null;
  // The page's own buttons (back, chat, source) come and go with these.
  const onUiRef = useRef(onUi);
  onUiRef.current = onUi;
  useEffect(() => {
    onUiRef.current?.(ui);
  }, [ui]);
  const hovering = hover !== null && !thick;
  const ease = 'cubic-bezier(.2,.8,.2,1)';

  // Speed is always there, so the panel always has something in it.
  const hasSettings = !!settings;

  return (
    <div
      ref={rootRef}
      className="absolute inset-0 z-[5] select-none overflow-hidden text-white"
      style={{ fontFamily: 'Inter, system-ui, sans-serif', cursor: ui ? 'default' : 'none' }}
      onPointerMove={(e) => {
        if (e.pointerType !== 'mouse') return;
        poke();
        onActivity?.();
      }}
    >
      {/* The surface: taps and double taps. */}
      <div
        className="absolute inset-0 touch-none"
        onPointerDown={onDown}
        onPointerMove={onMove}
        onPointerUp={onUp}
        onPointerCancel={onCancel}
        onContextMenu={(e) => e.preventDefault()}
      />

      {/* Paused: the picture dims and the title comes up. */}
      <div
        aria-hidden={!info}
        className="pointer-events-none absolute inset-0 bg-black/45 transition-opacity duration-500"
        style={{ opacity: info ? 1 : 0 }}
      />
      {!compact && (
        <div
          className="pointer-events-none absolute left-[7%] top-1/2 max-w-[440px] -translate-y-1/2 pr-6 transition-opacity duration-500"
          style={{ opacity: info ? 1 : 0 }}
        >
          <p className="text-[13px] font-medium text-white/55">You&apos;re watching</p>
          <p className={`mt-2 font-bold leading-none tracking-[-0.035em] ${small ? 'text-[24px]' : 'text-[clamp(26px,4.2vw,38px)]'}`}>{title}</p>
          {meta && <p className="mt-2.5 text-[13px] text-white/55">{meta}</p>}
          {about && !small && <p className="mt-3.5 line-clamp-3 text-[14px] leading-relaxed text-white/78">{about}</p>}
        </div>
      )}

      {/* Double tap: a soft light on that side. */}
      {!compact &&
        (['back', 'fwd'] as const).map((side) => (
          <div
            key={side}
            aria-hidden
            className="pointer-events-none absolute inset-y-0 flex w-[42%] items-center justify-center transition-opacity duration-300"
            style={{
              [side === 'back' ? 'left' : 'right']: 0,
              opacity: jump?.side === side ? 1 : 0,
              background: `radial-gradient(ellipse 90% 100% at ${side === 'back' ? '0%' : '100%'} 50%, rgba(255,255,255,.2), rgba(255,255,255,0) 72%)`,
            }}
          >
            <span className="flex flex-col items-center gap-2 text-[15px] font-semibold tracking-[-0.01em] [text-shadow:0_1px_10px_rgba(0,0,0,.4)]">
              <SkipGlyph back={side === 'back'} size={40} />
              <span key={jump?.side === side ? jump.total : 0} className="tabular-nums">
                {jump?.side === side ? jump.total : 10} seconds
              </span>
            </span>
          </div>
        ))}

      {/* Held: 2x, said once at the top. */}
      <div
        aria-hidden={!fast}
        className="pointer-events-none absolute left-1/2 top-[clamp(14px,2.4vw,22px)] flex -translate-x-1/2 items-center gap-1.5 rounded-full bg-black/55 px-3.5 py-1.5 text-[13px] font-semibold tracking-[-0.01em] transition-[opacity,transform] duration-200"
        style={{ opacity: fast ? 1 : 0, transform: `translate(-50%, ${fast ? 0 : -6}px)` }}
      >
        2x
        <svg width="16" height="12" viewBox="0 0 16 12" aria-hidden>
          <path d="M1 1.5v9l6-4.5zM8.5 1.5v9l6-4.5z" fill="#fff" />
        </svg>
      </div>

      {/* A swipe: one thin line on that side, filling as it goes. */}
      {!compact && (
        <div
          aria-hidden
          className="pointer-events-none absolute top-1/2 flex -translate-y-1/2 flex-col items-center gap-2.5 transition-opacity duration-200"
          style={{ [level?.kind === 'bright' ? 'left' : 'right']: '7%', opacity: level ? 1 : 0 }}
        >
          <span className="relative h-[120px] w-1 overflow-hidden rounded-full bg-white/25">
            <span className="absolute inset-x-0 bottom-0 rounded-full bg-white" style={{ height: `${Math.round((level?.v ?? 0) * 100)}%` }} />
          </span>
          {level?.kind === 'bright' ? <SunGlyph /> : <VolumeGlyph muted={(level?.v ?? 1) === 0} />}
        </div>
      )}

      {/* A pinch: said quietly in the middle. */}
      <p
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-[14px] font-semibold tracking-[-0.01em] transition-opacity duration-200 [text-shadow:0_1px_10px_rgba(0,0,0,.5)]"
        style={{ opacity: fitNote ? 1 : 0 }}
      >
        {fit === 'cover' ? 'Filled to screen' : 'Fit to screen'}
      </p>

      {/* Waiting for bytes: a quiet ring, only when nothing else is in the middle. */}
      {waiting && playing && !ui && (
        <span className="pointer-events-none absolute left-1/2 top-1/2 size-9 -translate-x-1/2 -translate-y-1/2 animate-spin rounded-full border-[2.5px] border-white/25 border-t-white motion-reduce:animate-none" />
      )}

      {/* The controls. */}
      <div className="pointer-events-none absolute inset-0 transition-opacity duration-200" style={{ opacity: ui ? 1 : 0, transitionTimingFunction: ease }}>
        <div className="absolute inset-x-0 top-0 h-[130px] bg-[linear-gradient(180deg,rgba(0,0,0,.6),rgba(0,0,0,0))]" />
        <div className="absolute inset-x-0 bottom-0 h-[170px] bg-[linear-gradient(0deg,rgba(0,0,0,.72),rgba(0,0,0,0))]" />

        {!compact && !hideTitle && (
          <div
            className="absolute left-[clamp(16px,3vw,28px)] top-[clamp(14px,2.4vw,22px)] max-w-[60%] transition-transform duration-300"
            style={{ transform: `translateY(${ui ? 0 : -6}px)`, transitionTimingFunction: ease }}
          >
            <p className="truncate text-[16px] font-semibold leading-tight tracking-[-0.01em]">{title}</p>
            {meta && <p className="mt-[3px] truncate text-[12.5px] text-white/55">{meta}</p>}
          </div>
        )}

        <div
          className="absolute inset-0 flex items-center justify-center transition-[opacity,transform] duration-300"
          style={{ gap: compact ? 0 : 'clamp(48px, 10vw, 92px)', opacity: thick ? 0 : 1, transform: `scale(${ui ? 1 : 0.94})`, transitionTimingFunction: ease }}
          onPointerOver={(e) => {
            if (e.pointerType === 'mouse' && (e.target as HTMLElement).closest('button')) overControls.current = true;
          }}
          onPointerOut={() => {
            overControls.current = false;
          }}
        >
          {!compact && (
            <button type="button" aria-label="Back 10 seconds" className={cn(ui)} onClick={() => { seekBy(-10); poke(); buzz(); }}>
              <SkipGlyph back size={small ? 36 : 44} />
            </button>
          )}
          <button type="button" aria-label={playing ? 'Pause' : 'Play'} className={cn(ui)} onClick={() => { toggle(); poke(); }}>
            <span className="relative grid place-items-center">
              {/* Both drawn, one shown: the swap is a short scale and fade, not a jump. */}
              <span className="col-start-1 row-start-1 transition-[opacity,transform] duration-200" style={{ opacity: playing ? 1 : 0, transform: `scale(${playing ? 1 : 0.7})`, transitionTimingFunction: ease }}>
                <PauseGlyph size={compact || small ? 40 : 48} />
              </span>
              <span className="col-start-1 row-start-1 transition-[opacity,transform] duration-200" style={{ opacity: playing ? 0 : 1, transform: `scale(${playing ? 0.7 : 1})`, transitionTimingFunction: ease }}>
                <PlayGlyph size={compact || small ? 40 : 48} />
              </span>
            </span>
          </button>
          {!compact && (
            <button type="button" aria-label="Forward 10 seconds" className={cn(ui)} onClick={() => { seekBy(10); poke(); buzz(); }}>
              <SkipGlyph size={small ? 36 : 44} />
            </button>
          )}
        </div>

        <div
          className="absolute inset-x-[clamp(16px,3vw,28px)] bottom-[clamp(10px,2vw,20px)] flex items-center gap-4 transition-transform duration-300"
          style={{ transform: `translateY(${ui ? 0 : 6}px)`, transitionTimingFunction: ease }}
          onPointerEnter={(e) => {
            if (e.pointerType === 'mouse') overControls.current = true;
          }}
          onPointerLeave={() => {
            overControls.current = false;
          }}
        >
          {!compact && <span className="min-w-[52px] text-[13px] font-medium tabular-nums text-white/90">{fmt(shownAt)}</span>}
          <div
            ref={trackRef}
            role="slider"
            aria-label="Seek"
            aria-valuemin={0}
            aria-valuemax={Math.round(duration)}
            aria-valuenow={Math.round(shownAt)}
            aria-valuetext={fmt(shownAt)}
            tabIndex={-1}
            onPointerDown={onTrackDown}
            onPointerMove={onTrackMove}
            onPointerUp={onTrackUp}
            onPointerCancel={onTrackCancel}
            onPointerLeave={() => setHover(null)}
            className={cn(ui, 'relative h-7 flex-1 cursor-pointer touch-none')}
          >
            {[
              { w: 100, c: 'rgba(255,255,255,.18)' },
              { w: b, c: 'rgba(255,255,255,.32)' },
              { w: p, c: '#fff' },
            ].map((r, i) => (
              <span
                key={i}
                className="absolute left-0 top-1/2 -translate-y-1/2 rounded-full transition-[height] duration-150"
                style={{ width: `${r.w}%`, height: thick ? 6 : hovering ? 5 : 3, background: r.c, transitionTimingFunction: ease }}
              />
            ))}
            <span
              className="absolute top-1/2 -ml-[6.5px] -mt-[6.5px] size-[13px] rounded-full bg-white shadow-[0_1px_6px_rgba(0,0,0,.4)] transition-transform duration-150"
              style={{ left: `${p}%`, transform: `scale(${thick ? 1.25 : hovering ? 1 : 0})`, transitionTimingFunction: ease }}
            />
            {/* A computer: where the mouse is on the line, and the time there. */}
            {hovering && (
              <>
                <span className="pointer-events-none absolute top-1/2 h-[5px] -translate-y-1/2 rounded-full bg-white/25" style={{ left: `${Math.min(p, hover * 100)}%`, width: `${Math.abs(hover * 100 - p)}%` }} />
                <span
                  className="pointer-events-none absolute bottom-[26px] -translate-x-1/2 rounded-md bg-black/70 px-2 py-1 text-[12.5px] font-semibold tabular-nums"
                  style={{ left: `${hover * 100}%` }}
                >
                  {fmt(hover * duration)}
                </span>
              </>
            )}
            {thick && (
              <span
                className="absolute bottom-[30px] -translate-x-1/2 text-[15px] font-semibold tabular-nums tracking-[-0.01em] [text-shadow:0_1px_10px_rgba(0,0,0,.5)]"
                style={{ left: `${p}%` }}
              >
                {fmt(shownAt)}
              </span>
            )}
          </div>
          {!compact && <span className="min-w-[52px] text-right text-[13px] font-medium tabular-nums text-white/50">{fmt(duration)}</span>}
          {!compact && download && (
            <button
              type="button"
              aria-label={download.state === 'done' ? 'Downloaded' : download.state === 'downloading' ? `Downloading, ${Math.round(download.progress * 100)}%` : 'Download'}
              title={download.state === 'done' ? 'Downloaded' : 'Download'}
              className={cn(ui, 'ml-1.5 grid size-8 place-items-center')}
              onClick={() => setSheet('download')}
            >
              <DownloadGlyph state={download.state} progress={download.progress} />
            </button>
          )}
          {!compact && hasSettings && settings && (
            <button type="button" aria-label="Audio, subtitles and speed" className={cn(ui, 'ml-1.5 grid size-8 place-items-center')} onClick={() => setSheet('settings')}>
              <TuneGlyph />
            </button>
          )}
          {!compact && fullscreen && (
            <button
              type="button"
              aria-label={fullscreen.on ? 'Exit full screen' : 'Full screen'}
              title={fullscreen.on ? 'Exit full screen' : 'Full screen'}
              className={cn(ui, 'ml-1 grid size-8 place-items-center')}
              onClick={() => { fullscreen.toggle(); poke(); }}
            >
              <FullGlyph on={fullscreen.on} />
            </button>
          )}
        </div>
      </div>

      {/* Settings: one panel, text and a tick. */}
      {!compact && settings && (
        <SettingsPanel open={sheet === 'settings'} onClose={() => setSheet(false)} settings={settings} speed={speed} onSpeed={(v) => {
            rateBeforeFast.current = v;
            endFast(false);
            if (video) video.playbackRate = v;
            setSpeed(v);
          }} />
      )}
      {!compact && download && <DownloadPanel open={sheet === 'download'} onClose={() => setSheet(false)} download={download} />}
    </div>
  );
}

/** Buttons take taps only while the controls are showing. */
function cn(ui: boolean, extra = ''): string {
  return `${ui ? 'pointer-events-auto cursor-pointer' : 'pointer-events-none'} outline-none hover:opacity-90 active:scale-[0.94] transition-[transform,opacity] duration-150 ${extra}`;
}

/** The panel both menus share: over the film, sliding in from the right. */
function Panel({ open, onClose, label, children }: { open: boolean; onClose: () => void; label: string; children: ReactNode }) {
  useEffect(() => {
    if (!open) return;
    const esc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', esc, true);
    // The phone's back button closes the menu, not the film.
    const dropBack = pushBackHandler(() => {
      onClose();
      return true;
    });
    return () => {
      window.removeEventListener('keydown', esc, true);
      dropBack();
    };
  }, [open, onClose]);
  return (
    <>
      <div aria-hidden className="absolute inset-0 transition-opacity duration-300" style={{ opacity: open ? 1 : 0, pointerEvents: open ? 'auto' : 'none', background: 'rgba(0,0,0,.45)' }} onPointerUp={onClose} />
      <div
        role="dialog"
        aria-label={label}
        aria-hidden={!open}
        inert={!open}
        className="absolute bottom-3 right-3 max-h-[calc(100%-24px)] w-[min(300px,calc(100%-24px))] origin-bottom-right overflow-y-auto rounded-[18px] bg-[rgba(16,17,20,.97)] px-2 py-2 shadow-[0_24px_60px_-12px_rgb(0_0_0/0.8)] ring-1 ring-white/10 [scrollbar-width:none]"
        style={{
          transform: open ? 'none' : 'translateY(16px) scale(0.94)',
          opacity: open ? 1 : 0,
          pointerEvents: open ? 'auto' : 'none',
          transition: open ? 'transform 380ms cubic-bezier(.22,1,.36,1), opacity 200ms' : 'transform 220ms ease-in, opacity 160ms',
        }}
      >
        {children}
      </div>
    </>
  );
}

/** A choice in a list: its name, and a tick on the one that is on. */
function Choice({ label, on, hint, onClick }: { label: string; on?: boolean; hint?: string | undefined; onClick: () => void }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`flex w-full cursor-pointer items-center justify-between gap-3 rounded-[10px] px-3.5 py-[11px] text-left text-[14.5px] font-medium transition-colors ${on ? 'bg-white/[0.07]' : 'hover:bg-white/[0.05] active:bg-white/[0.05]'}`}
    >
      <span className="truncate">{label}</span>
      {on ? <CheckGlyph /> : hint ? <span className="shrink-0 text-[13px] text-white/45">{hint}</span> : null}
    </button>
  );
}

type SettingsPage = 'quality' | 'audio' | 'subtitles' | 'speed';

/**
 * Settings, the way YouTube lays them out: one short list - Quality, Audio,
 * Subtitles, Speed - each with what it is set to, and each opening its own
 * page with a way back. It used to be every option of every kind in one
 * column, and a film with twenty subtitle languages filled the screen.
 */
function SettingsPanel({
  open,
  onClose,
  settings,
  speed,
  onSpeed,
}: {
  open: boolean;
  onClose: () => void;
  settings: ChromeSettings;
  speed: number;
  onSpeed: (v: number) => void;
}) {
  const [page, setPage] = useState<SettingsPage | null>(null);
  useEffect(() => {
    if (!open) setPage(null);
  }, [open]);
  const s = settings;

  // Quality: the stream's own levels where it has them (HLS), else the files the source offered (MovieBox's 360p, 480p...).
  const levelMode = s.levels.length > 1;
  const qualityNames = levelMode ? ['Auto', ...s.levels.map((l) => l.label)] : s.versions;
  const qualityOn = levelMode ? (s.levelId === -1 ? 0 : s.levels.findIndex((l) => l.id === s.levelId) + 1) : s.versionIndex;
  const pickQuality = (i: number) => {
    if (i === qualityOn) return;
    if (levelMode) s.onLevel(i === 0 ? -1 : s.levels[i - 1]!.id);
    else s.onVersion?.(i);
  };
  // Always shown, even with one quality: the viewer sees what is playing.
  const hasQuality = qualityNames.length > 0;

  // Audio: MovieBox's languages (each its own file) where there are some, else the stream's tracks.
  const dubMode = (s.dubs?.length ?? 0) > 0 && !!s.onDub;
  const audioNames = dubMode ? s.dubs! : s.audio.map((a) => a.label);
  const audioOn = dubMode ? (s.dubIndex ?? 0) : Math.max(0, s.audio.findIndex((a) => a.id === s.audioId));
  const pickAudio = (i: number) => {
    if (i === audioOn) return;
    if (dubMode) s.onDub?.(i);
    else s.onAudio(s.audio[i]!.id);
  };
  const hasAudio = true;
  const hasSubs = s.subtitles.length > 0;
  const speedName = (v: number) => (v === 1 ? 'Normal' : `${v}x`);

  const Row = ({ label, value, to }: { label: string; value: string; to: SettingsPage }) => (
    <button
      type="button"
      onClick={() => setPage(to)}
      className="flex w-full cursor-pointer items-center gap-3 rounded-[10px] px-3.5 py-[12px] text-left text-[14.5px] font-medium hover:bg-white/[0.05] active:bg-white/[0.05]"
    >
      <span className="flex-1">{label}</span>
      <span className="max-w-[45%] truncate text-[13px] text-white/50">{value}</span>
      <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="rgba(255,255,255,.5)" strokeWidth="2" strokeLinecap="round" aria-hidden>
        <path d="M9 6l6 6-6 6" />
      </svg>
    </button>
  );
  const Back = ({ title }: { title: string }) => (
    <button type="button" onClick={() => setPage(null)} className="mb-1 flex w-full items-center gap-2 border-b border-white/10 px-2.5 pb-2.5 pt-1.5 text-left text-[14.5px] font-semibold">
      <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#fff" strokeWidth="2" strokeLinecap="round" aria-hidden>
        <path d="M15 6l-6 6 6 6" />
      </svg>
      {title}
    </button>
  );

  return (
    <Panel open={open} onClose={onClose} label="Settings">
      {/* Each page slides in from the side it was reached from, like a phone menu. */}
      <div key={page ?? 'main'} className={page ? 'tvm-slide-in' : 'tvm-slide-back'}>
      {page === null && (
        <>
          {hasQuality && <Row label="Quality" value={qualityNames[qualityOn] ?? ''} to="quality" />}
          {hasAudio && <Row label="Audio" value={audioNames[audioOn] ?? 'Default'} to="audio" />}
          {hasSubs && <Row label="Subtitles" value={s.subLabel ?? 'Off'} to="subtitles" />}
          <Row label="Speed" value={speedName(speed)} to="speed" />
        </>
      )}
      {page === 'quality' && (
        <>
          <Back title="Quality" />
          {qualityNames.map((name, i) => <Choice key={`${name}-${i}`} label={name} on={i === qualityOn} onClick={() => { pickQuality(i); setPage(null); }} />)}
        </>
      )}
      {page === 'audio' && (
        <>
          <Back title="Audio" />
          {audioNames.length === 0 && <Choice label="Default" on onClick={() => setPage(null)} />}
          {audioNames.map((name, i) => <Choice key={`${name}-${i}`} label={name} on={i === audioOn} onClick={() => { pickAudio(i); setPage(null); }} />)}
        </>
      )}
      {page === 'subtitles' && (
        <>
          <Back title="Subtitles" />
          <Choice label="Off" on={s.subLabel === null} onClick={() => { s.onSubtitle(null); setPage(null); }} />
          {s.subtitles.map((l) => <Choice key={l} label={l} on={s.subLabel === l} onClick={() => { s.onSubtitle(l); setPage(null); }} />)}
        </>
      )}
      {page === 'speed' && (
        <>
          <Back title="Speed" />
          {SPEEDS.map((v) => <Choice key={v} label={speedName(v)} on={speed === v} onClick={() => { onSpeed(v); setPage(null); }} />)}
        </>
      )}
      </div>
    </Panel>
  );
}

/**
 * The download panel. Nothing downloaded: which file to keep - the language
 * playing now, at each quality MovieBox has, with its size. Coming in: how
 * far, and a way to stop. On the phone: what it is, and a way to delete it.
 */
function DownloadPanel({ open, onClose, download }: { open: boolean; onClose: () => void; download: ChromeDownload }) {
  const d = download;
  const pct = Math.round(d.progress * 100);
  return (
    <Panel open={open} onClose={onClose} label="Download">
      <p className="px-3.5 pb-1.5 pt-2 text-[14.5px] font-semibold">
        {d.state === 'done' ? 'Downloaded' : d.state === 'downloading' ? `Downloading · ${pct}%` : d.state === 'paused' ? `Paused · ${pct}%` : d.state === 'failed' ? 'Download stopped' : 'Download'}
      </p>
      <p className="px-3.5 pb-2.5 text-[12.5px] leading-snug text-white/50">
        {d.state === 'none'
          ? 'Kept inside PINGO to watch without internet. It uses your phone’s storage.'
          : (d.summary ?? '')}
      </p>
      {d.state === 'none' &&
        d.options.map((o, i) => <Choice key={`${o.label}-${i}`} label={o.label} hint={o.detail} onClick={() => { o.onPick(); onClose(); }} />)}
      {d.state === 'none' && d.options.length === 0 && <p className="px-3.5 pb-3 text-[13.5px] text-white/60">{d.note ?? 'Looking for a copy to download…'}</p>}
      {(d.state === 'downloading' || d.state === 'paused') && (
        <>
          <div className="mx-3.5 mb-2 h-1 overflow-hidden rounded-full bg-white/15">
            <div className="h-full rounded-full bg-white transition-[width] duration-500" style={{ width: `${Math.max(2, pct)}%` }} />
          </div>
          <Choice label="Cancel download" onClick={() => { d.onCancel(); onClose(); }} />
        </>
      )}
      {d.state === 'failed' && (
        <>
          <Choice label="Try again" onClick={() => { d.onRetry(); onClose(); }} />
          <Choice label="Cancel download" onClick={() => { d.onCancel(); onClose(); }} />
        </>
      )}
      {d.state === 'done' && <Choice label="Delete download" onClick={() => { d.onDelete(); onClose(); }} />}
    </Panel>
  );
}
