/**
 * The live overlay vocabulary, shared by host, guest and viewer.
 *
 * Drawn from the three apps that defined it rather than invented:
 *
 * - Comments are borderless white text with a shadow, straight on the video
 *   (Instagram). Bubbles belong to messaging; a live is a broadcast.
 * - Hearts bloom where the finger fell on a double-tap anywhere (TikTok,
 *   Instagram). The heart button is the secondary path, not the only one.
 * - A single tap hides every control for an unobstructed picture (Instagram).
 * - The top-left cluster names the host: face, name, LIVE, eye-count, and a
 *   Follow button for viewers (TikTok).
 */

import { formatFileSize, linkify } from '@pingo/core';
import { Avatar, cn } from '@pingo/ui';
import { ArrowUp, Download, Mic, SignalLow, Eye, FileText, Film, Heart, Image as ImageIcon, LoaderCircle, MicOff, Music, Paperclip, Pin, VolumeX, WifiOff, X } from 'lucide-react';

import { r2Sign } from '../../lib/r2-media.js';
import { useEffect, useRef, useState } from 'react';

import type { LiveComment, LiveFile, LiveHeart, LivePresenceEvent } from './types.js';

/**
 * The motion vocabulary, in one place.
 *
 * Apple's grammar, adapted to the repo's laws (no springs, nothing over
 * 320ms): entries rise a few pixels and fade in fast; docks pop (small,
 * overshoot-free, 220ms); celebrations rain. One style block per screen root
 * renders it; everything below only names keyframes. Reduced motion silences
 * all of it - the information never rides on movement alone.
 */
export function LiveMotion() {
  return (
    <style>{`@keyframes live-rise { from { opacity: 0; transform: translateY(6px); } to { opacity: 1; transform: none; } } @keyframes live-pop { from { opacity: 0; transform: scale(0.97); } to { opacity: 1; transform: none; } } @media (prefers-reduced-motion: reduce) { .live-rise, .live-pop { animation: none !important; } }`}</style>
  );
}


/**
 * One frosted control, everywhere.
 *
 * Apple's glass buttons carry a hairline light-border - without it frosted
 * circles are flat gray blobs. Ring, blur, opacity-highlight, 100ms. Every
 * icon control on every live screen is this component, so the chrome reads
 * as one family instead of assembled parts.
 */
export function LiveIconButton({
  label,
  onClick,
  danger,
  alert,
  children,
  className,
}: {
  label: string;
  onClick: () => void;
  danger?: boolean;
  alert?: boolean;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      onClick={onClick}
      onPointerDown={(event) => event.stopPropagation()}
      className={cn(
        'focus-ring relative grid size-10 shrink-0 place-items-center rounded-full',
        'transition-[opacity,background-color] duration-150 active:opacity-60',
        danger ? 'bg-danger text-white' : 'bg-black/30 text-white hover:bg-black/45',
        className,
      )}
    >
      {children}
      {alert && (
        <span className="absolute top-1.5 right-1.5 size-2 rounded-full bg-danger shadow-[0_0_0_2px_rgba(0,0,0,0.35)]" />
      )}
    </button>
  );
}

/**
 * Haptics for the beats that matter, phones only.
 *
 * Apple pairs every meaningful visual with a tap you feel; the web equivalent
 * is `navigator.vibrate`, guarded because desktops and denials must be silent
 * rather than throwing. Short ticks for taps, a double-beat for wins.
 */
export function buzz(pattern: number | number[]): void {
  try {
    navigator.vibrate?.(pattern);
  } catch {
    // A buzz that cannot happen is simply skipped.
  }
}

/** Face, name, LIVE, eye-count - and Follow for viewers. */
export function LiveHostCluster({
  hostName,
  hostId,
  hostAvatarUrl,
  viewerCount,
  followLabel,
  onFollow,
  onViewers,
  micOff,
  recording,
}: {
  /** The host is recording: said to everyone, as meeting apps do. */
  recording?: boolean;
  /** Tapping the name and count opens who is watching. */
  onViewers?: () => void;
  /** The host muted themselves: said once, quietly, next to the count. */
  micOff?: boolean;
  hostName: string;
  hostId: string;
  hostAvatarUrl?: string;
  viewerCount: number;
  /** Absent means no follow button (the host's own screen). */
  followLabel?: string;
  onFollow?: () => void;
}) {
  return (
    <span className="flex min-w-0 items-center gap-2.5">
      <Avatar name={hostName} id={hostId} {...(hostAvatarUrl ? { src: hostAvatarUrl } : {})} size="sm" />
      <button
        type="button"
        disabled={!onViewers}
        onClick={onViewers}
        onPointerDown={(event) => event.stopPropagation()}
        aria-label={`${hostName}, ${viewerCount} watching`}
        className="focus-ring min-w-0 rounded-lg text-left leading-tight disabled:cursor-default"
      >
        <span className="block truncate text-[15px] font-semibold text-white [text-shadow:0_1px_8px_rgba(0,0,0,0.45)]">{hostName}</span>
        <span className="mt-1 flex items-center gap-1.5 text-[12px] font-medium text-white/80 tabular-nums">
          <LiveTag />
          <Eye size={13} strokeWidth={2} aria-hidden />
          {viewerCount}
          {micOff && <MicOff size={13} strokeWidth={2} className="ml-1 text-white/70" aria-label="Muted" />}
          {recording && (
            <span className="ml-1 flex items-center gap-1 text-white" aria-label="Recording">
              <span className="size-1.5 animate-pulse rounded-full bg-danger" aria-hidden />
              REC
            </span>
          )}
        </span>
      </button>
      {followLabel && (
        <button
          type="button"
          onClick={(event) => {
            event.stopPropagation();
            onFollow?.();
          }}
          className="focus-ring ml-1 h-8 shrink-0 rounded-full bg-white px-3.5 text-[13px] font-semibold text-black transition-opacity duration-150 active:opacity-70 disabled:bg-white/20 disabled:text-white"
          disabled={!onFollow}
        >
          {followLabel}
        </button>
      )}
    </span>
  );
}

/** The one red mark: small, still, no glow. */
export function LiveTag({ className }: { className?: string }) {
  return (
    <span className={cn('rounded-[4px] bg-danger px-1.5 py-[3px] text-[10px] leading-none font-bold tracking-[0.06em] text-white', className)}>
      LIVE
    </span>
  );
}

/** The scrolling comment flow: borderless, newest last, joins as faint lines. */
export function LiveComments({
  comments,
  joins,
  shouts = [],
  onPin,
}: {
  comments: LiveComment[];
  joins: LivePresenceEvent[];
  /** Room-wide moments: gold, centered, gone in seconds. */
  shouts?: { id: string; text: string }[];
  /**
   * Host-only: hold a comment to pin it. Interactive rows opt out of the
   * gesture layer below them so a hold never toggles the chrome.
   */
  onPin?: (comment: LiveComment) => void;
}) {
  const boxRef = useRef<HTMLDivElement | null>(null);

  /*
   * Stays pinned to the bottom while you watch the latest - inside this box
   * only, and instantly. The old version called `scrollIntoView({ smooth })`,
   * which scrolled the whole page on every line and read as the live itself
   * reloading. If you scrolled up to read, it stays where you put it.
   */
  useEffect(() => {
    const box = boxRef.current;
    if (!box) return;
    const nearBottom = box.scrollHeight - box.scrollTop - box.clientHeight < 120;
    if (nearBottom) box.scrollTop = box.scrollHeight;
  }, [comments.length, joins.length, shouts.length]);

  const holdTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (holdTimer.current) window.clearTimeout(holdTimer.current);
    };
  }, []);

  const beginHold = (comment: LiveComment) => {
    if (!onPin) return;
    if (holdTimer.current) window.clearTimeout(holdTimer.current);
    holdTimer.current = window.setTimeout(() => onPin(comment), 500);
  };
  const endHold = () => {
    if (holdTimer.current) window.clearTimeout(holdTimer.current);
    holdTimer.current = undefined;
  };

  type Row =
    | { kind: 'comment'; id: string; at: number; node: React.ReactNode }
    | { kind: 'join'; id: string; at: number; node: React.ReactNode };

  const rows: Row[] = [
    ...shouts.slice(-2).map(
      (shout): Row => ({
        kind: 'join',
        id: shout.id,
        at: Date.now(),
        node: (
          <p className="live-pop mx-auto w-fit rounded-full bg-black/40 px-3 py-1 text-center text-[12px] font-semibold text-white" style={{ animation: 'live-pop 200ms ease-out' }}>
            {shout.text}
          </p>
        ),
      }),
    ),    ...comments.slice(-14).map(
      (comment, index, list): Row => ({
        kind: 'comment',
        id: comment.id,
        at: comment.createdAt,
        /*
         * Depth by age: the newest lines burn full white, older ones sink.
         * A flat stack of equal lines is a log; a fading one is a room.
         */
        node: comment.file ? (
          <div className="live-rise flex max-w-[19rem] flex-col gap-1.5" style={{ animation: 'live-rise 200ms ease-out' }}>
            <span className="text-[12px] text-white/60 [text-shadow:0_1px_6px_rgba(0,0,0,0.55)]">
              <span className="font-semibold text-white/75">{comment.userName}</span> shared a file
            </span>
            <LiveFileCard file={comment.file} />
          </div>
        ) : onPin ? (
          <div
            role="button"
            tabIndex={0}
            aria-label={`Hold to pin comment by ${comment.userName}`}
            onPointerDown={() => beginHold(comment)}
            onPointerUp={endHold}
            onPointerCancel={endHold}
            onPointerLeave={endHold}
            onContextMenu={(event) => event.preventDefault()}
            className={cn(
              'focus-ring block w-fit max-w-full rounded-lg text-left transition-opacity duration-500',
              index < list.length - 4 && 'opacity-60',
            )}
          >
            <span className="live-rise block text-[14px] leading-snug text-white [text-shadow:0_1px_6px_rgba(0,0,0,0.55)]" style={{ animation: 'live-rise 200ms ease-out' }}>
              <span className="mr-1.5 font-semibold text-white/70">{comment.userName}</span>
              <LinkedText text={comment.body} />
            </span>
          </div>
        ) : (
          <p
            className={cn(
              'live-rise w-fit max-w-full text-[14px] leading-snug text-white [text-shadow:0_1px_6px_rgba(0,0,0,0.55)] transition-opacity duration-500',
              index < list.length - 4 && 'opacity-60',
            )}
            style={{ animation: 'live-rise 200ms ease-out' }}
          >
            <span className="mr-1.5 font-semibold text-white/70">{comment.userName}</span>
            <LinkedText text={comment.body} />
          </p>
        ),
      }),
    ),
    ...joins.slice(-6).map(
      (join): Row => ({
        kind: 'join',
        id: join.id,
        at: join.at,
        node: (
          <p className="live-rise w-fit text-[12px] text-white/55 [text-shadow:0_1px_6px_rgba(0,0,0,0.55)]" style={{ animation: 'live-rise 200ms ease-out' }}>
            {join.userName} joined
          </p>
        ),
      }),
    ),
  ].sort((a, b) => a.at - b.at);

  return (
    <div
      ref={boxRef}
      className={cn(
        'scrollbar-none flex max-h-56 min-h-0 flex-col justify-end gap-1.5 overflow-y-auto [mask-image:linear-gradient(to_bottom,transparent,black_28%)]',
        onPin ? 'pointer-events-auto' : 'pointer-events-none',
      )}
      aria-live="polite"
      aria-label="Live comments"
    >
      {rows.map((row) => (
        <div key={row.id}>{row.node}</div>
      ))}
    </div>
  );
}

/** The host's pinned comment, riding just above the composer. */
export function LivePin({
  comment,
  canUnpin,
  onUnpin,
}: {
  comment: LiveComment;
  canUnpin?: boolean;
  onUnpin?: () => void;
}) {
  return (
    <div className="live-pop flex w-fit max-w-full items-center gap-2 rounded-xl bg-black/40 py-2 pr-2 pl-3" style={{ animation: 'live-pop 200ms ease-out' }}>
      <Pin size={14} strokeWidth={2} className="shrink-0 text-white/70" aria-hidden />
      <p className="min-w-0 truncate text-[13px] text-white">
        <span className="mr-1.5 font-semibold text-white/70">{comment.userName}</span>
        <LinkedText text={comment.body} />
      </p>
      {canUnpin && (
        <button
          type="button"
          aria-label="Unpin comment"
          onClick={onUnpin}
          className="focus-ring grid size-6 shrink-0 place-items-center rounded-full text-white/70"
        >
          <X size={14} strokeWidth={2} />
        </button>
      )}
    </div>
  );
}

/**
 * Hearts blooming where fingers fell.
 *
 * Positioned by fractional tap coords; button-sent hearts arrive without
 * coords and rise along the right edge, where the thumb already is.
 */
export function LiveHearts({ hearts }: { hearts: LiveHeart[] }) {
  return (
    <div className="pointer-events-none absolute inset-0 overflow-hidden" aria-hidden>
      <style>{`@keyframes live-heart-rise { 0% { opacity: 0; transform: translate(-50%, 0) scale(0.5); } 12% { opacity: 1; } 100% { opacity: 0; transform: translate(calc(-50% + var(--drift, 0px)), -140px) scale(1.2); } }`}</style>
      {hearts.slice(-18).map((heart, index) => {
        const left = heart.x !== undefined ? `${heart.x * 100}%` : undefined;
        const top = heart.y !== undefined ? `${heart.y * 100}%` : undefined;
        return (
          <span
            key={heart.id}
            className={cn(
              'absolute text-danger drop-shadow-[0_1px_4px_rgba(0,0,0,0.5)]',
              left === undefined && 'right-4 bottom-32',
            )}
            style={{
              ...(left !== undefined ? { left, top } : {}),
              animation: 'live-heart-rise 2.2s ease-out forwards',
              ['--drift' as string]: `${((hashId(heart.id) + index * 41) % 48) - 24}px`,
            }}
          >
            <Heart size={22 + ((hashId(heart.id) + index) % 10)} fill="currentColor" strokeWidth={0} />
          </span>
        );
      })}
    </div>
  );
}

function hashId(id: string): number {
  let hash = 0;
  for (let i = 0; i < id.length; i += 1) hash = (hash * 31 + id.charCodeAt(i)) >>> 0;
  return hash;
}

/** The comment field with its send arrow, plus the heart button. */
export function LiveComposer({
  onSend,
  onHeart,
  onMilestone,
  placeholder = 'Add a comment…',
  onAttach,
  attaching,
}: {
  /** The host only: pick a file to share in the chat. */
  onAttach?: (file: File) => void;
  /** Upload progress, 0 to 1, while a shared file goes up. */
  attaching?: number | undefined;
  onSend: (body: string) => void;
  onHeart: () => void;
  /** Fires at ×10/25/50 and every ×100: the room should hear about it. */
  onMilestone?: (combo: number) => void;
  placeholder?: string;
}) {
  const [draft, setDraft] = useState('');
  /**
   * The combo: rapid taps chain into x2, x3… TikTok's applause meter.
   *
   * A tap more than a beat after the last one starts a fresh run. Milestones
   * buzz the phone so a streak feels like something even with eyes closed.
   */
  const [combo, setCombo] = useState(0);
  const comboTimer = useRef<number | undefined>(undefined);

  useEffect(() => {
    return () => {
      if (comboTimer.current) window.clearTimeout(comboTimer.current);
    };
  }, []);

  const tapHeart = () => {
    onHeart();
    setCombo((previous) => {
      const next = previous + 1;
      if (next === 10 || next === 25 || next === 50 || next % 100 === 0) buzz([12, 40, 18]);
      else buzz(8);
      return next;
    });
    if (comboTimer.current) window.clearTimeout(comboTimer.current);
    comboTimer.current = window.setTimeout(() => setCombo(0), 1200);
  };

  const submit = () => {
    const text = draft.trim();
    if (!text) return;
    buzz(10);
    onSend(text);
    setDraft('');
  };

  return (
    <div className="relative flex items-center gap-2">
      <div className="flex h-11 min-w-0 flex-1 items-center gap-1 rounded-full bg-black/35 ring-1 ring-white/10 transition-[box-shadow] duration-150 focus-within:ring-white/30">
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value.slice(0, 200))}
          onKeyDown={(event) => {
            if (event.key === 'Enter') submit();
          }}
          onPointerDown={(event) => event.stopPropagation()}
          onTouchEnd={(event) => event.stopPropagation()}
          placeholder={placeholder}
          aria-label="Add a comment"
          className="min-w-0 flex-1 bg-transparent px-4 text-[15px] text-white outline-none placeholder:text-white/50"
        />
        {draft.trim() && (
          <button
            type="button"
            aria-label="Send comment"
            onClick={submit}
            onPointerDown={(event) => event.stopPropagation()}
            className="live-pop focus-ring mr-1 grid size-9 shrink-0 place-items-center rounded-full bg-white text-black transition-opacity duration-150 active:opacity-60"
            style={{ animation: 'live-pop 160ms ease-out' }}
          >
            <ArrowUp size={18} strokeWidth={2.25} />
          </button>
        )}
      </div>
      {onAttach && (
        <label
          aria-label={attaching !== undefined ? `Sharing file, ${Math.round(attaching * 100)}%` : 'Share a file'}
          onPointerDown={(event) => event.stopPropagation()}
          className={cn(
            'focus-ring relative grid size-11 shrink-0 cursor-pointer place-items-center rounded-full text-white transition-opacity duration-150 active:opacity-60',
            attaching !== undefined && 'pointer-events-none',
          )}
        >
          {attaching !== undefined ? (
            <>
              <LoaderCircle size={22} strokeWidth={1.75} className="animate-spin" aria-hidden />
              <span className="absolute -bottom-0.5 text-[10px] font-semibold tabular-nums">{Math.round(attaching * 100)}%</span>
            </>
          ) : (
            <Paperclip size={22} strokeWidth={1.75} aria-hidden />
          )}
          <input
            type="file"
            className="sr-only"
            disabled={attaching !== undefined}
            onChange={(event) => {
              const picked = event.target.files?.[0];
              event.target.value = '';
              if (picked) onAttach(picked);
            }}
          />
        </label>
      )}
      <button
        type="button"
        aria-label="Send a heart"
        onClick={tapHeart}
        onPointerDown={(event) => event.stopPropagation()}
        className={cn(
          'focus-ring grid size-11 shrink-0 place-items-center rounded-full text-white',
          'transition-opacity duration-100 active:opacity-60',
        )}
      >
        <Heart size={24} strokeWidth={1.75} className={cn('transition-transform duration-150', combo > 0 && 'scale-110 fill-danger text-danger')} />
      </button>
    </div>
  );
}

/**
 * The shared hearts goal: a thin bar with a number chasing it.
 *
 * TikTok's LIVE goals without the coins - the host names a target and what
 * happens at it, and every tap moves the same bar on every screen. Crossing
 * it rains hearts on all of them once, with a buzz, because a win nobody
 * feels is just a number changing.
 */
export function LiveGoal({
  title,
  target,
  current,
}: {
  title: string;
  target: number;
  current: number;
}) {
  const done = current >= target;
  const ratio = target > 0 ? Math.min(1, current / target) : 0;
  const celebrated = useRef(false);

  useEffect(() => {
    if (done && !celebrated.current) {
      celebrated.current = true;
      buzz([15, 50, 15, 50, 30]);
    }
    if (!done) celebrated.current = false;
  }, [done]);

  return (
    <div className="relative">
      {done && (
        <div className="pointer-events-none absolute -top-24 right-0 left-0 h-24 overflow-visible" aria-hidden>
          {Array.from({ length: 12 }, (_, i) => (
            <span
              key={i}
              className="absolute top-full text-danger drop-shadow-[0_1px_3px_rgba(0,0,0,0.5)]"
              style={{
                left: `${8 + ((i * 37) % 84)}%`,
                animation: 'live-heart-rise 1.8s ease-out forwards',
                animationDelay: `${(i % 4) * 120}ms`,
              }}
            >
              <Heart size={16 + ((i * 13) % 10)} fill="currentColor" strokeWidth={0} />
            </span>
          ))}
        </div>
      )}
    <div
      className={cn(
        'rounded-xl bg-black/40 px-3 py-2.5',
      )}
      role="status"
      aria-label={done ? `Goal reached: ${title}` : `Goal: ${title}, ${current} of ${target} hearts`}
    >
      <div className="flex items-baseline justify-between gap-2">
        <p className="min-w-0 truncate text-[13px] font-medium text-white">
          {title || 'Hearts goal'}
        </p>
        <p className="shrink-0 text-[12px] font-semibold text-white/70 tabular-nums">
          {done ? 'Done' : `${current}/${target}`}
        </p>
      </div>
      <div className="mt-2 h-1 overflow-hidden rounded-full bg-white/15">
        <div
          className={cn(
            'h-full rounded-full transition-[width] duration-500 ease-standard',
            done ? 'bg-online' : 'bg-white',
          )}
          style={{ width: `${Math.round(ratio * 100)}%` }}
        />
      </div>
    </div>
    </div>
  );
}

/**
 * Consecutive lives of one host watched, kept on this device.
 *
 * Twitch taught that streaks bring people back tomorrow; this is the
 * no-backend version. Joining a new live of the same host within a week of
 * the last one extends it, anything else restarts it at one.
 */
const STREAK_DAYS = 7;

export function readBumpStreak(hostId: string, liveId: string): number {
  try {
    const key = `pingo:live-streak:${hostId}`;
    const raw = localStorage.getItem(key);
    const now = Date.now();
    if (raw) {
      const saved = JSON.parse(raw) as { count: number; liveId: string; at: number };
      if (saved.liveId === liveId) return saved.count;
      if (now - saved.at < STREAK_DAYS * 24 * 60 * 60 * 1000) {
        const next = { count: saved.count + 1, liveId, at: now };
        localStorage.setItem(key, JSON.stringify(next));
        return next.count;
      }
    }
    localStorage.setItem(key, JSON.stringify({ count: 1, liveId, at: now }));
    return 1;
  } catch {
    return 1;
  }
}

/**
 * Single tap toggles chrome, double-tap blooms a heart at the point.
 *
 * Pointer events cover touch and mouse alike. The single tap waits out the
 * double-tap window (260ms) so the first tap of a double never flashes the
 * chrome - the flicker that gives gesture code away.
 */
export function useTapGestures({
  onSingleTap,
  onDoubleTap,
}: {
  onSingleTap: () => void;
  onDoubleTap: (x: number, y: number) => void;
}): React.RefObject<HTMLDivElement | null> {
  const ref = useRef<HTMLDivElement | null>(null);
  const pending = useRef<{ timer: number; x: number; y: number } | undefined>(undefined);

  useEffect(() => {
    const element = ref.current;
    if (!element) return;

    const point = (event: PointerEvent) => {
      const rect = element.getBoundingClientRect();
      return {
        x: Math.min(0.95, Math.max(0.05, (event.clientX - rect.left) / rect.width)),
        y: Math.min(0.95, Math.max(0.05, (event.clientY - rect.top) / rect.height)),
      };
    };

    const onUp = (event: PointerEvent) => {
      // Controls handle their own taps; only the bare picture gestures.
      if ((event.target as HTMLElement).closest('button, input, textarea, a')) return;
      const { x, y } = point(event);
      const last = pending.current;
      if (last && Math.hypot(x - last.x, y - last.y) < 0.12) {
        window.clearTimeout(last.timer);
        pending.current = undefined;
        onDoubleTap(x, y);
        return;
      }
      if (last) window.clearTimeout(last.timer);
      pending.current = {
        x,
        y,
        timer: window.setTimeout(() => {
          pending.current = undefined;
          onSingleTap();
        }, 260),
      };
    };

    element.addEventListener('pointerup', onUp);
    return () => {
      element.removeEventListener('pointerup', onUp);
      if (pending.current) window.clearTimeout(pending.current.timer);
    };
  }, [onSingleTap, onDoubleTap]);

  return ref;
}

/** One row of the Watching / Top fans sheets. */
export function FanRow({
  name,
  count,
  rank,
  you,
  action,
}: {
  name: string;
  count?: number;
  rank?: number;
  you?: boolean;
  action?: React.ReactNode;
}) {
  return (
    <li className="flex items-center gap-3 rounded-xl px-2 py-2 text-body text-ink">
      {rank !== undefined ? (
        <span
          className={
            rank === 1
              ? 'grid size-9 shrink-0 place-items-center rounded-full bg-brand-gradient text-body font-bold text-on-brand'
              : 'grid size-9 shrink-0 place-items-center rounded-full bg-sunken text-caption font-bold text-text-secondary'
          }
        >
          {rank}
        </span>
      ) : (
        <span className="grid size-9 shrink-0 place-items-center rounded-full bg-brand-soft text-caption font-semibold text-brand">
          {name.slice(0, 1).toUpperCase()}
        </span>
      )}
      <span className="min-w-0 flex-1 truncate">
        {name}
        {you && <span className="ml-1.5 text-caption text-brand">· you</span>}
      </span>
      {count !== undefined && (
        <span className="flex shrink-0 items-center gap-1 text-caption font-semibold text-text-secondary tabular-nums">
          <Heart size={13} fill="currentColor" strokeWidth={0} className="text-danger" aria-hidden />
          {count}
        </span>
      )}
      {action}
    </li>
  );
}

/**
 * Somebody else's picture.
 *
 * Browsers refuse to autoplay a stream WITH sound until the viewer has tapped
 * - and a refused `play()` leaves a black box with no error on screen, which
 * reads as "their camera is broken". So sound is attempted first; when the
 * browser says no, the picture plays muted and one explicit tap brings the
 * sound (a tap always counts as a gesture). Never a black box, either way.
 */
export function RemoteVideo({
  stream,
  className,
  label,
  fit = 'cover',
  compact = false,
}: {
  stream: MediaStream | undefined;
  className?: string;
  label: string;
  /** `contain` for a shared screen: every pixel of a document matters. */
  fit?: 'cover' | 'contain';
  /** A small corner tile: the sound prompt is just the icon. */
  compact?: boolean;
}) {
  const ref = useRef<HTMLVideoElement | null>(null);
  const [needsTap, setNeedsTap] = useState(false);

  useEffect(() => {
    const element = ref.current;
    if (!element || !stream) return;
    element.srcObject = stream;
    element.muted = false;
    setNeedsTap(false);
    void element.play().catch((error: unknown) => {
      // Interrupted by a newer stream, not refused: the next play() decides.
      if (error instanceof DOMException && error.name === 'AbortError') return;
      element.muted = true;
      void element.play().catch(() => undefined);
      setNeedsTap(true);
    });
  }, [stream]);

  const unmute = () => {
    const element = ref.current;
    if (!element) return;
    element.muted = false;
    void element
      .play()
      .then(() => setNeedsTap(false))
      .catch(() => undefined);
  };

  return (
    <span className={cn('relative block size-full', className)}>
      <video ref={ref} playsInline aria-label={label} className={cn('absolute inset-0 size-full', fit === 'contain' ? 'object-contain' : 'object-cover')} />
      {needsTap && (
        <button
          type="button"
          onClick={unmute}
          aria-label="Turn sound on"
          className={cn(
            'focus-ring absolute top-1/2 left-1/2 flex -translate-x-1/2 -translate-y-1/2 items-center gap-2 rounded-full bg-black/55 text-[14px] font-medium whitespace-nowrap text-white transition-opacity duration-150 active:opacity-60',
            compact ? 'size-10 justify-center' : 'px-4 py-2.5',
          )}
        >
          <VolumeX size={17} strokeWidth={1.75} aria-hidden />
          {!compact && 'Tap for sound'}
        </button>
      )}
    </span>
  );
}

/** Ticks `mm:ss` (or `h:mm:ss`) from a start instant. */
export function useLiveTimer(startedAt: number | undefined): string {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  if (!startedAt) return '0:00';
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  const hours = Math.floor(seconds / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  const two = (n: number) => String(n).padStart(2, '0');
  return hours > 0 ? `${hours}:${two(minutes)}:${two(rest)}` : `${minutes}:${two(rest)}`;
}

/**
 * The on-air clock as its own component.
 *
 * The tick re-renders only this line. When the hook lived in the screen, the
 * whole broadcast tree re-rendered every second - cheap for React, but it is
 * exactly the kind of churn that reads as flicker next to video.
 */
export function LiveTimer({ startedAt, className }: { startedAt: number | undefined; className?: string }) {
  const text = useLiveTimer(startedAt);
  return (
    <span className={className} role="timer">
      {text}
    </span>
  );
}

/**
 * The picture, for every seat.
 *
 * - Camera only: the face fills the screen.
 * - A shared screen: it fills the screen whole (`contain`, nothing cropped off
 *   a document), and the face rides small in the corner.
 * - No picture at all (mic only, or camera off): the face as a still, and the
 *   voice keeps playing from a hidden element.
 */
export function LiveStage({
  camera,
  cameraNode,
  cameraHasVideo,
  screen,
  name,
  id,
  avatarUrl,
  waiting,
  chrome,
  note,
  cameraOff = false,
  swapped = false,
  onSwap,
}: {
  /** The camera is switched off: show the still face, keep the voice. */
  cameraOff?: boolean;
  /** Face big, screen in the corner (a tap on the corner swaps them back). */
  swapped?: boolean;
  onSwap?: () => void;
  /** A remote camera + mic. */
  camera?: MediaStream | undefined;
  /** The host's own preview element, in place of `camera`. */
  cameraNode?: React.ReactNode;
  /** Whether `cameraNode` shows anything. Remote streams answer for themselves. */
  cameraHasVideo?: boolean;
  screen?: MediaStream | undefined;
  name: string;
  id: string | undefined;
  avatarUrl?: string;
  /** Still joining the room. */
  waiting?: boolean;
  /** Controls showing: the corner face steps down below the top bar. */
  chrome?: boolean;
  /** One quiet line under the still face. */
  note?: string;
}) {
  const hasVideo = !cameraOff && (cameraNode ? Boolean(cameraHasVideo) : Boolean(camera && camera.getVideoTracks().length > 0));
  const face = cameraNode ?? (camera ? <RemoteVideo stream={camera} label={`${name}'s camera`} compact={Boolean(screen)} /> : null);

  const still = (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-8 text-center">
      <Avatar name={name} id={id} {...(avatarUrl ? { src: avatarUrl } : {})} size="lg" />
      <p className="text-[15px] font-semibold text-white">{name}</p>
      {waiting ? (
        <p className="flex items-center gap-2 text-[13px] text-white/55">
          <span className="size-1.5 animate-pulse rounded-full bg-white/60" aria-hidden />
          Joining
        </p>
      ) : (
        note && <p className="text-[13px] text-white/55">{note}</p>
      )}
    </div>
  );

  return (
    <div className="absolute inset-0 bg-black">
      {screen ? (
        <>
          {/* The big picture: the screen, unless the viewer swapped to the face. */}
          <div className="absolute inset-0">
            {swapped ? (
              <>
                {face && <div className={cn('absolute inset-0', !hasVideo && 'invisible')}>{face}</div>}
                {!hasVideo && still}
              </>
            ) : (
              <RemoteVideo stream={screen} label={`${name}'s screen`} fit="contain" />
            )}
          </div>
          <button
            type="button"
            aria-label={swapped ? 'Show the screen big' : `Show ${name} big`}
            onClick={onSwap}
            onPointerDown={(event) => event.stopPropagation()}
            disabled={!onSwap}
            className={cn(
              'absolute right-4 z-[5] aspect-[3/4] w-[96px] overflow-hidden rounded-2xl bg-neutral-900 shadow-[0_8px_24px_rgba(0,0,0,0.45)] ring-1 ring-white/10 transition-[top] duration-300 sm:w-[132px]',
              swapped && 'aspect-video w-[150px] sm:w-[220px]',
              chrome ? 'top-[calc(max(0.875rem,env(safe-area-inset-top))+3.75rem)]' : 'top-[max(0.875rem,env(safe-area-inset-top))]',
              !swapped && !hasVideo && !face && 'invisible',
            )}
          >
            {swapped ? (
              <RemoteVideo stream={screen} label={`${name}'s screen`} fit="contain" compact />
            ) : (
              <>
                {face && <div className={cn('absolute inset-0', !hasVideo && 'invisible')}>{face}</div>}
                {!hasVideo && (
                  <span className="absolute inset-0 grid place-items-center">
                    <Avatar name={name} id={id} {...(avatarUrl ? { src: avatarUrl } : {})} size="md" />
                  </span>
                )}
              </>
            )}
          </button>
        </>
      ) : (
        <>
          {face && <div className={cn('absolute inset-0', !hasVideo && 'invisible')}>{face}</div>}
          {(!hasVideo || waiting) && still}
        </>
      )}
      <div className="pointer-events-none absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-black/55 to-transparent" />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-80 bg-gradient-to-t from-black/70 via-black/25 to-transparent" />
    </div>
  );
}

/**
 * Your own camera, always muted.
 *
 * Takes the stream rather than a shared ref: the picture moves between full
 * screen and the corner when a screen share starts, and a ref filled once by
 * the preview hook left the moved element black.
 */
export function LocalVideo({ stream, mirror, className }: { stream: MediaStream | undefined; mirror?: boolean; className?: string }) {
  const ref = useRef<HTMLVideoElement | null>(null);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    element.srcObject = stream ?? null;
    if (stream) void element.play().catch(() => undefined);
  }, [stream]);
  return (
    <video
      ref={ref}
      playsInline
      muted
      autoPlay
      className={cn('absolute inset-0 size-full object-cover', mirror && '-scale-x-100', className)}
    />
  );
}

/** The network dropped: one quiet line, gone when LiveKit gets back. */
export function LiveReconnecting() {
  return (
    <div role="status" className="pointer-events-none absolute inset-x-0 top-[calc(max(0.875rem,env(safe-area-inset-top))+3.5rem)] z-20 flex justify-center">
      <span className="live-pop flex items-center gap-2 rounded-full bg-black/60 px-3.5 py-1.5 text-[13px] font-medium text-white" style={{ animation: 'live-pop 200ms ease-out' }}>
        <WifiOff size={14} strokeWidth={2} aria-hidden />
        Reconnecting
      </span>
    </div>
  );
}

/**
 * A file somebody shared in a live, as a card you can tap.
 *
 * The link is signed on demand by the media Worker, which asks the database
 * whether this person may read the comment it came in, so a forwarded link
 * outlives nothing it should not.
 */
export function LiveFileCard({ file, tone = 'dark' }: { file: LiveFile; tone?: 'dark' | 'light' }) {
  const [href, setHref] = useState<string>();
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let live = true;
    void r2Sign([file.path])
      .then((urls) => {
        if (!live) return;
        const url = urls.get(file.path);
        if (url) setHref(url);
        else setFailed(true);
      })
      .catch(() => {
        if (live) setFailed(true);
      });
    return () => {
      live = false;
    };
  }, [file.path]);

  const type = file.type ?? '';
  const Icon = type.startsWith('image/') ? ImageIcon : type.startsWith('video/') ? Film : type.startsWith('audio/') ? Music : FileText;
  const meta = [file.name.includes('.') ? file.name.split('.').pop()!.toUpperCase() : undefined, file.size !== undefined ? formatFileSize(file.size) : undefined]
    .filter(Boolean)
    .join(' · ');
  const dark = tone === 'dark';

  return (
    <a
      href={href}
      download={file.name}
      target="_blank"
      rel="noopener noreferrer"
      aria-disabled={!href}
      onPointerDown={(event) => event.stopPropagation()}
      onClick={(event) => {
        event.stopPropagation();
        if (!href) event.preventDefault();
      }}
      className={cn(
        'focus-ring pointer-events-auto flex w-full min-w-0 items-center gap-3 rounded-xl p-2.5 pr-3 transition-opacity duration-150 active:opacity-70',
        dark ? 'bg-black/50 text-white ring-1 ring-white/10' : 'text-ink hover:bg-hover',
        !href && 'cursor-default',
      )}
    >
      <span className={cn('grid size-10 shrink-0 place-items-center rounded-lg', dark ? 'bg-white/10' : 'bg-sunken text-text-secondary')}>
        <Icon size={19} strokeWidth={1.75} aria-hidden />
      </span>
      <span className="min-w-0 flex-1 leading-tight">
        <span className="block truncate text-[14px] font-medium">{file.name}</span>
        <span className={cn('mt-0.5 block truncate text-[12px] tabular-nums', dark ? 'text-white/55' : 'text-text-secondary')}>
          {failed ? 'Not available' : meta || 'File'}
        </span>
      </span>
      {href ? (
        <Download size={18} strokeWidth={1.75} className={dark ? 'shrink-0 text-white/80' : 'shrink-0 text-text-secondary'} aria-label="Download" />
      ) : !failed ? (
        <LoaderCircle size={16} strokeWidth={1.75} className="shrink-0 animate-spin opacity-60" aria-hidden />
      ) : null}
    </a>
  );
}

/** "Files" above the chat once anything is shared: everything in one list. */
export function LiveFilesButton({ count, onOpen }: { count: number; onOpen: () => void }) {
  if (count === 0) return null;
  return (
    <button
      type="button"
      onClick={onOpen}
      onPointerDown={(event) => event.stopPropagation()}
      className="focus-ring flex h-8 w-fit items-center gap-1.5 rounded-full bg-black/40 px-3 text-[13px] font-medium text-white tabular-nums transition-opacity duration-150 active:opacity-70"
    >
      <Paperclip size={14} strokeWidth={2} aria-hidden />
      Files · {count}
    </button>
  );
}

/**
 * Comment text with its links live.
 *
 * `linkify` (packages/core) is the chat's own: it only ever produces http(s)
 * hrefs, and leaves emails and lookalikes as text. Links open in a new tab and
 * take taps even where the comment flow ignores them.
 */
export function LinkedText({ text }: { text: string }) {
  const parts = linkify(text);
  if (!parts.some((part) => part.kind === 'link')) return <>{text}</>;
  return (
    <>
      {parts.map((part, index) =>
        part.kind === 'link' ? (
          <a
            key={index}
            href={part.href}
            target="_blank"
            rel="noopener noreferrer"
            onPointerDown={(event) => event.stopPropagation()}
            onClick={(event) => event.stopPropagation()}
            className="pointer-events-auto [overflow-wrap:anywhere] text-sky-300 underline decoration-sky-300/40 underline-offset-2"
          >
            {part.value}
          </a>
        ) : (
          <span key={index}>{part.value}</span>
        ),
      )}
    </>
  );
}

/**
 * How loud the microphone is right now, 0 to 1.
 *
 * Measured from a copy of the track, so it still hears you while you are
 * muted: that is exactly when "you're muted" has to be said.
 */
export function useMicLevel(stream: MediaStream | undefined): number {
  const [level, setLevel] = useState(0);
  useEffect(() => {
    const source = stream?.getAudioTracks()[0];
    if (!source || typeof AudioContext === 'undefined') return;
    const copy = source.clone();
    copy.enabled = true;
    const context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 512;
    context.createMediaStreamSource(new MediaStream([copy])).connect(analyser);
    const samples = new Uint8Array(analyser.fftSize);
    // A suspended context (no tap yet on some phones) wakes on the next touch.
    const wake = () => void context.resume().catch(() => undefined);
    wake();
    window.addEventListener('pointerdown', wake);
    let smooth = 0;
    const tick = window.setInterval(() => {
      analyser.getByteTimeDomainData(samples);
      let sum = 0;
      for (const sample of samples) sum += ((sample - 128) / 128) ** 2;
      const rms = Math.sqrt(sum / samples.length);
      smooth = Math.max(Math.min(1, rms * 5), smooth * 0.75);
      setLevel(Math.round(smooth * 20) / 20);
    }, 90);
    return () => {
      window.clearInterval(tick);
      window.removeEventListener('pointerdown', wake);
      copy.stop();
      void context.close().catch(() => undefined);
    };
  }, [stream]);
  return level;
}

/**
 * The mic button that answers "can they hear me?".
 *
 * A ring fills with your voice while it is on. Muted and talking for a beat,
 * a line says so, with the way out right on it.
 */
export function LiveMicButton({ stream, on, onToggle }: { stream: MediaStream | undefined; on: boolean; onToggle: (on: boolean) => void }) {
  const level = useMicLevel(stream);
  const [nudge, setNudge] = useState(false);
  const levelRef = useRef(level);
  levelRef.current = level;

  // Muted and still talking: about two thirds of a second of voice says so.
  useEffect(() => {
    if (on) {
      setNudge(false);
      return;
    }
    let voiced = 0;
    const timer = window.setInterval(() => {
      voiced = levelRef.current > 0.25 ? voiced + 150 : Math.max(0, voiced - 150);
      if (voiced >= 600) {
        voiced = 0;
        setNudge(true);
      }
    }, 150);
    return () => window.clearInterval(timer);
  }, [on]);

  useEffect(() => {
    if (!nudge) return;
    const timer = window.setTimeout(() => setNudge(false), 4000);
    return () => window.clearTimeout(timer);
  }, [nudge]);

  return (
    <>
      <LiveIconButton
        label={on ? 'Mute microphone' : 'Unmute microphone'}
        onClick={() => onToggle(!on)}
        className={cn(!on && 'bg-white text-black hover:bg-white')}
      >
        {on && (
          <span
            aria-hidden
            className="pointer-events-none absolute inset-0 rounded-full ring-2 ring-online transition-opacity duration-100"
            style={{ opacity: Math.min(1, level * 1.6) }}
          />
        )}
        {on ? <Mic size={19} strokeWidth={1.75} /> : <MicOff size={19} strokeWidth={1.75} />}
      </LiveIconButton>
      {nudge && (
        <div className="pointer-events-none fixed inset-x-0 top-[calc(max(0.875rem,env(safe-area-inset-top))+3.5rem)] z-30 flex justify-center px-4">
          <button
            type="button"
            onClick={() => onToggle(true)}
            onPointerDown={(event) => event.stopPropagation()}
            className="live-pop pointer-events-auto flex items-center gap-2 rounded-full bg-white py-2 pr-2 pl-4 text-[14px] font-medium text-black shadow-[0_8px_24px_rgba(0,0,0,0.35)]"
            style={{ animation: 'live-pop 200ms ease-out' }}
          >
            <MicOff size={16} strokeWidth={2} aria-hidden />
            You're muted
            <span className="rounded-full bg-black px-3 py-1 text-[13px] font-semibold text-white">Unmute</span>
          </button>
        </div>
      )}
    </>
  );
}

/** This device's own link is poor: why the picture may stutter, said once. */
export function LiveWeakConnection({ host }: { host?: boolean }) {
  return (
    <div role="status" className="pointer-events-none absolute inset-x-0 top-[calc(max(0.875rem,env(safe-area-inset-top))+3.5rem)] z-20 flex justify-center px-4">
      <span className="live-pop flex items-center gap-2 rounded-full bg-black/60 px-3.5 py-1.5 text-[13px] font-medium text-white" style={{ animation: 'live-pop 200ms ease-out' }}>
        <SignalLow size={15} strokeWidth={2} aria-hidden />
        {host ? 'Weak connection. Viewers may see you stutter.' : 'Weak connection'}
      </span>
    </div>
  );
}

/** Before going live: five bars that move with your voice. "Can they hear me?" answered first. */
export function LiveMicMeter({ stream }: { stream: MediaStream | undefined }) {
  const level = useMicLevel(stream);
  if (!stream?.getAudioTracks().length) return null;
  return (
    <span className="inline-flex items-center gap-2 text-[13px] text-white/60" aria-label={level > 0.1 ? 'Microphone is picking you up' : 'Microphone is on'}>
      <Mic size={14} strokeWidth={2} aria-hidden />
      <span className="flex h-3.5 items-end gap-[3px]" aria-hidden>
        {[0.08, 0.2, 0.35, 0.5, 0.7].map((step) => (
          <span key={step} className={cn('w-[3px] rounded-full transition-colors duration-100', level >= step ? 'bg-online' : 'bg-white/25')} style={{ height: `${30 + step * 100}%` }} />
        ))}
      </span>
    </span>
  );
}
