import { useEffect, useRef } from 'react';

import { setMyPlayhead, useWatching, type Watching } from './watching.js';

/**
 * Watching along at the same second, in PINGO's own player.
 *
 * The music way (`music/listen-along.ts`), for a film: a friend's presence says
 * where in the film they were at what moment (`x` at `t`, `z` while paused), and
 * this holds the `<video>` here at the same spot - their play, pause and seek
 * followed, give or take the second it takes to arrive. Nothing new on the
 * server.
 *
 * Only for PINGO's own `<video>` (MovieBox, the resolver sources). On a
 * third-party embed there is no clock, the friend's payload carries no `x`,
 * and watch along stays title and episode only.
 */

/** What this player is: the friend to follow and what is on screen here, so a friend on another film is not followed into it. */
export interface SyncTarget {
  userId: string;
  mediaId: number;
  type: 'movie' | 'tv';
  season: number;
  episode: number;
}

/** Where they are now: where they were, plus the time since (unless paused). */
function positionOf(w: Watching): number {
  if (w.x === undefined || w.t === undefined) return 0;
  return w.z ? w.x : w.x + Math.max(0, Date.now() - w.t) / 1000;
}

/** Whether `next` is where `last` would have got to by playing on: no seek, no pause, no resume. */
function continues(last: Watching, next: Watching): boolean {
  if (last.x === undefined || last.t === undefined || next.x === undefined || next.t === undefined) return false;
  if (Boolean(last.z) !== Boolean(next.z)) return false;
  const expected = last.z ? last.x : last.x + (next.t - last.t) / 1000;
  return Math.abs(next.x - expected) < 2.5;
}

/** What the player here should do to be with the friend: seek to a second, pause, play - or nothing. */
export interface SyncStep {
  seek?: number;
  pause?: true;
  play?: true;
}

/**
 * The decision, apart from the `<video>`, so it can be checked on its own.
 *
 * `here` is the player on this phone; `friend` their latest word; `before` the
 * word before it; `again` a second look after a seek has had time to buffer.
 *
 * Moved only when they moved, or when this is far adrift. Two phones' clocks
 * disagree by a second or two, and correcting by that on every word from them
 * would stall the film to rebuffer each time.
 */
export function syncStep(
  here: { at: number; paused: boolean; duration: number },
  friend: Watching,
  before: Watching | undefined,
  again: boolean,
): SyncStep {
  const end = Number.isFinite(here.duration) && here.duration > 0 ? here.duration - 1 : Infinity;
  const want = Math.min(positionOf(friend), end);
  const off = Math.abs(here.at - want);
  const theyMoved = again || !before || !continues(before, friend);
  if (friend.z) {
    return {
      ...(here.paused ? {} : { pause: true as const }),
      ...(theyMoved && off > 1.5 ? { seek: want } : {}),
    };
  }
  return {
    ...((theyMoved && off > 2.5) || off > 10 ? { seek: want } : {}),
    ...(here.paused ? { play: true as const } : {}),
  };
}

const sameFilm = (w: Watching, t: SyncTarget) =>
  w.id === t.mediaId && w.y === t.type && (w.y === 'movie' || ((w.s ?? 1) === t.season && (w.e ?? 1) === t.episode));

/**
 * Holds `video` with the friend in `target`. Does nothing without a target, a
 * video, or a friend whose player has a clock.
 */
export function useWatchSync(video: HTMLVideoElement | null, target: SyncTarget | undefined) {
  const friend = useWatching(target?.userId);
  /** Their word before this one, to tell a seek or pause of theirs from the film simply playing on. */
  const previous = useRef<Watching | undefined>(undefined);
  const key = target ? `${target.userId}|${target.type}|${target.mediaId}|${target.season}|${target.episode}` : '';

  useEffect(() => {
    previous.current = undefined;
  }, [key, video]);

  useEffect(() => {
    if (!video || !target || !friend || friend.x === undefined || friend.t === undefined) return;
    if (!sameFilm(friend, target)) return;
    const before = previous.current;
    previous.current = friend;

    let timer = 0;
    const apply = (again: boolean) => {
      // Not loaded yet: the spot is taken once it is (below).
      if (video.readyState < 1) return;
      const step = syncStep({ at: video.currentTime, paused: video.paused, duration: video.duration }, friend, before, again);
      if (step.pause) video.pause();
      if (step.seek !== undefined) video.currentTime = step.seek;
      if (step.play) void video.play().catch(() => undefined);
    };

    if (video.readyState >= 1) {
      apply(false);
      // Looked at again once the seek has buffered: buffering costs seconds they kept playing through.
      timer = window.setTimeout(() => apply(true), 3000);
    }
    const onReady = () => {
      apply(true);
      window.clearTimeout(timer);
      timer = window.setTimeout(() => apply(true), 3000);
    };
    video.addEventListener('loadedmetadata', onReady, { once: true });
    return () => {
      window.clearTimeout(timer);
      video.removeEventListener('loadedmetadata', onReady);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [video, friend, key]);
}

/**
 * Says where this player is, for friends watching along: on play, pause, seek
 * and a change of speed, settled for half a second so dragging along the seek
 * line is one word, not twenty. Cleared when the player goes.
 */
export function usePublishPlayhead(video: HTMLVideoElement | null) {
  useEffect(() => {
    if (!video) return;
    const me = {};
    let timer = 0;
    const say = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (video.readyState < 1) return;
        setMyPlayhead(me, { x: Math.round(video.currentTime * 10) / 10, t: Date.now(), ...(video.paused ? { z: 1 as const } : {}) });
      }, 500);
    };
    const events = ['loadedmetadata', 'play', 'playing', 'pause', 'seeked', 'ratechange'] as const;
    for (const e of events) video.addEventListener(e, say);
    return () => {
      window.clearTimeout(timer);
      for (const e of events) video.removeEventListener(e, say);
      setMyPlayhead(me, undefined);
    };
  }, [video]);
}
