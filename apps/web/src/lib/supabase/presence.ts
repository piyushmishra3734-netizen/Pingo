import type { PresenceState, UserId } from '@pingo/core';

import { myListening, parseListening, watchMyListening, type Listening } from '../../features/music/listening.js';
import { myWatching, parseWatching, watchMyWatching, type Watching } from '../../features/tv/watching.js';
import { activityStatusOn } from '../../features/settings/privacy-flags.js';
import type { PingoSupabaseClient } from './client.js';

/**
 * Who is online, and who is typing - both over Realtime, neither in the database.
 *
 * ## Why nothing is stored
 *
 * Presence and typing are true for seconds and wrong forever after. A row saying
 * "online" outlives the tab that wrote it: close the laptop lid and the database
 * still insists you are there, because the write that would correct it never
 * happens. Realtime Presence is tied to the *socket* instead, so hanging up the
 * connection is what marks you away - including the cases nobody writes code
 * for, like a phone losing signal.
 *
 * Typing is the same argument at a shorter timescale. Persisting a flag that is
 * meaningless three seconds later would mean a write, a delete, and a stuck
 * indicator whenever the delete is the message that goes missing.
 *
 * ## Two channels, not one
 *
 * Presence is global - one channel, everyone. Typing is per conversation, and
 * broadcasting every keystroke in the app to every user so each client can
 * discard 99% of it is the kind of thing that works fine until it does not.
 */

/**
 * What someone is doing in a thread right now.
 *
 * One channel carries all of them, because they are the same kind of fact --
 * true for seconds, wrong forever after -- and share an expiry sweeper. A
 * second channel would need its own timeout and could disagree with this one
 * about whether the person is still there.
 *
 * Re-exported from `@pingo/core` rather than declared again. It was declared
 * twice, and the copies had already drifted: adding 'drawing' to the shared one
 * left this file's version behind, and since this is the one the chat service
 * imports, the shared change compiled into nothing. A type with two definitions
 * is a type that is wrong in one of them.
 */
export type { ChatActivity } from '@pingo/core';
import { customLastSeen } from '../../features/presence/status.js';
import type { ChatActivity, LiveDrawLink, LiveDrawPacket } from '@pingo/core';

/**
 * How long a typing signal stands before it is assumed stale.
 *
 * Six seconds against a two-second throttle: a signal can be up to one throttle
 * old when it is sent and the trailing send (`#trailing`) can come a throttle
 * later, so this leaves a pause of a couple of seconds - the kind people make in
 * the middle of a long message - without the dots dropping.
 */
const TYPING_TIMEOUT_MS = 6_000;

/** No tick of the sweeper for this long means the app was suspended, and every socket with it. */
const SUSPENDED_AFTER_MS = 15_000;

/** Re-broadcast no faster than this while someone keeps typing. */
const TYPING_THROTTLE_MS = 2_000;

export interface PresenceHandlers {
  onPresence: (userId: UserId, state: PresenceState) => void;
  /** What someone is playing on PINGO Music; undefined once they stop or go. */
  onListening: (userId: UserId, music: Listening | undefined) => void;
  /** What someone is watching on Pingo TV; undefined once they stop or go. */
  onWatching: (userId: UserId, tv: Watching | undefined) => void;
  onTyping: (conversationId: string, userIds: UserId[], kind: ChatActivity) => void;
  /** Somebody in this thread read it just now - see `sendRead`. */
  onRead?: (conversationId: string, userId: UserId, upTo: number | undefined) => void;
}

export class PresenceHub {
  readonly #client: PingoSupabaseClient;
  readonly #handlers: PresenceHandlers;

  #presence: ReturnType<PingoSupabaseClient['channel']> | undefined;
  #typing = new Map<string, ReturnType<PingoSupabaseClient['channel']>>();

  /** Per conversation: who is doing what, and when their signal expires. */
  #typists = new Map<string, Map<UserId, { until: number; kind: ChatActivity }>>();
  /** One timer, set for the next signal to expire - none at all while nobody is typing. */
  #sweeper: ReturnType<typeof setTimeout> | undefined;
  /** When the app last went to the back (hidden, or the Android app paused); cleared on resume. */
  #awayAt: number | undefined;
  #lastSent = new Map<string, number>();
  /** Per conversation and kind: a "still typing" waiting for the throttle to open. */
  #trailing = new Map<string, ReturnType<typeof setTimeout>>();
  #userId: UserId | undefined;

  constructor(client: PingoSupabaseClient, handlers: PresenceHandlers) {
    this.#client = client;
    this.#handlers = handlers;
  }

  // -- presence -------------------------------------------------------------

  start(userId: UserId): void {
    if (this.#presence) return;
    this.#userId = userId;

    const channel = this.#client.channel('pingo:presence', {
      config: { presence: { key: userId } },
    });

    /*
     * `sync` rather than join/leave alone.
     *
     * Join and leave are deltas, and a client that reconnects after a dropped
     * socket has missed however many happened while it was away. `sync` carries
     * the whole current state, so a reconnect corrects itself instead of
     * accumulating ghosts.
     */
    channel.on('presence', { event: 'sync' }, () => {
      const state = channel.presenceState();
      const online = new Set(Object.keys(state));

      for (const id of online) {
        this.#handlers.onPresence(id, 'online');
        /*
         * One person on two devices is two entries under one key. Whichever is
         * playing is the answer; the newest if, somehow, both are.
         */
        const metas = (state[id] ?? []) as { at?: number; music?: unknown; tv?: unknown }[];
        const playing = metas.filter((m) => m.music).sort((x, y) => (y.at ?? 0) - (x.at ?? 0))[0];
        this.#handlers.onListening(id, parseListening(playing?.music));
        const watching = metas.filter((m) => m.tv).sort((x, y) => (y.at ?? 0) - (x.at ?? 0))[0];
        this.#handlers.onWatching(id, parseWatching(watching?.tv));
      }

      /*
       * Who was here and is not any more.
       *
       * `#lastOnline` was being written and never read, which made `sync` a
       * one-way signal: it could turn somebody on and never off. `leave` was
       * carrying that alone, and the note above says exactly why it cannot -
       * a client that reconnects has missed every leave that happened while
       * the socket was down, so anyone who went away during a dropped
       * connection stayed lit for the rest of the session.
       *
       * Diffing against the previous set is what makes `sync` authoritative,
       * which is the whole reason it is preferred to the deltas.
       */
      for (const id of this.#lastOnline) {
        if (!online.has(id)) {
          this.#handlers.onPresence(id, 'offline');
          this.#handlers.onListening(id, undefined);
          this.#handlers.onWatching(id, undefined);
        }
      }

      this.#lastOnline = online;
    });

    channel.on('presence', { event: 'leave' }, ({ key, currentPresences }) => {
      /*
       * Saying "here" again is a leave and a join: Realtime retires the old
       * entry for the new one. Every song change, seek and resume does it, and
       * reading that leave as "gone" took a friend's song away for a moment,
       * which paused anyone listening along, and blinked the green dot. Gone
       * is when nothing of theirs is left; `sync` says the rest.
       */
      if (currentPresences.length) return;
      this.#handlers.onPresence(key as UserId, 'offline');
      this.#handlers.onListening(key as UserId, undefined);
      this.#handlers.onWatching(key as UserId, undefined);
    });

    void channel.subscribe((status) => {
      if (status !== 'SUBSCRIBED') return;
      // Tracked only once subscribed; tracking earlier is dropped silently.
      this.#publishPresence();
    });

    this.#presence = channel;

    /*
     * The switch can be thrown while this is running.
     *
     * `cachePrivacyRules` announces it, so turning activity status off stops
     * the broadcast within the same tap rather than at the next launch - and
     * turning it back on starts it again without reconnecting the channel.
     */
    window.addEventListener('pingo:privacy-changed', this.#onPrivacyChanged);
    /*
     * Gone the moment the app is put away, not when the socket finally dies.
     *
     * A phone keeps its socket open for minutes after the app goes to the
     * background, and Realtime only reports a leave once that socket times out
     * - so a friend who closed PINGO stayed green, and "offline" turned up only
     * after a refresh. Untracking on the way out is the leave, said at once;
     * coming back is `resume`, which says "here" again.
     */
    document.addEventListener('visibilitychange', this.#onVisibility);
    window.addEventListener('pagehide', this.#onAway);
    void import('@capacitor/app')
      .then(({ App }) => App.addListener('appStateChange', ({ isActive }) => { if (!isActive) this.#onAway(); }))
      .then((handle) => { this.#stopAppState = () => void handle.remove(); })
      .catch(() => undefined);
    // A new song, a pause, the Music settings switch: said again, with or without it.
    this.#stopListening = watchMyListening(() => this.#publishPresence());
    // The player opened, moved to the next episode, closed, or the Pingo TV switch was thrown.
    this.#stopWatching = watchMyWatching(() => this.#publishPresence());
  }

  #stopListening: (() => void) | undefined;
  #stopWatching: (() => void) | undefined;
  #stopAppState: (() => void) | undefined;

  #onVisibility = (): void => {
    if (document.visibilityState === 'hidden') this.#onAway();
  };

  #onAway = (): void => {
    this.#awayAt ??= Date.now();
    void this.#presence?.untrack();
  };

  #onPrivacyChanged = (): void => {
    this.#publishPresence();
  };

  /**
   * Says "here" on the channel, or stops saying it.
   *
   * This broadcast is what the green dot actually reads - the `last_seen_at`
   * heartbeat only answers "when were they last around" once somebody has gone.
   * So activity status has to be enforced here as well, and mainly here: an
   * account that has switched it off must not be tracked at all, rather than
   * tracked and hidden by everybody else's client.
   */
  #publishPresence(): void {
    const channel = this.#presence;
    if (!channel) return;

    if (!activityStatusOn()) {
      void channel.untrack();
      return;
    }
    // A custom last seen hides being here at all, so it hides what is playing too.
    const music = customLastSeen() ? undefined : myListening();
    const tv = customLastSeen() ? undefined : myWatching();
    void channel.track({ at: Date.now(), ...(music ? { music } : {}), ...(tv ? { tv } : {}) });
  }

  #lastOnline = new Set<UserId>();
  #rebuilding = false;

  // -- typing ---------------------------------------------------------------

  /** Subscribes to typing for one conversation. Safe to call repeatedly. */
  watchTyping(conversationId: string): void {
    if (this.#typing.has(conversationId)) return;

    const channel = this.#client
      .channel(`typing:${conversationId}`, {
        /*
         * `self: true` is load-bearing, and the reason typing did not work.
         *
         * A keystroke usually arrives before the channel has finished joining,
         * so `send()` falls back to Realtime's HTTP broadcast endpoint - and
         * with `self` at its default the client discards what arrives that way.
         * The call signalling channel hit exactly this; the fix is the same.
         * Echoing our own typing back is harmless, because the handler below
         * ignores anything from this user.
         */
        config: { broadcast: { self: true } },
      })
      .on('broadcast', { event: 'typing' }, ({ payload }) => {
        const { userId, typing, kind } = payload as {
          userId: UserId;
          typing: boolean;
          kind?: ChatActivity;
        };
        if (userId === this.#userId) return;

        const map = this.#typists.get(conversationId) ?? new Map<UserId, { until: number; kind: ChatActivity }>();
        // A sender on an older build sends no kind, and meant typing.
        const stopping = kind ?? 'typing';

        if (typing) {
          map.set(userId, { until: Date.now() + TYPING_TIMEOUT_MS, kind: stopping });
        } else if (map.get(userId)?.kind === stopping) {
          /*
           * A stop only clears the kind it names.
           *
           * This used to delete the person outright, so "stopped recording"
           * also cancelled "is typing" - two different facts sharing one
           * entry. Combined with the composer broadcasting `recording: false`
           * on every render, that meant a constant stream of stops erasing an
           * indicator nobody had asked to remove. Typing flashed and died.
           *
           * A stop for a kind they are not doing is now simply ignored, which
           * is what it always meant.
           */
          map.delete(userId);
        }
        this.#typists.set(conversationId, map);
        this.#publish(conversationId);
        this.#scheduleSweep();
      })
      .on('broadcast', { event: 'draw' }, ({ payload }) => {
        const packet = payload as LiveDrawPacket | undefined;
        if (!packet || packet.u === this.#userId) return;
        for (const listener of this.#drawListeners.get(conversationId) ?? []) listener(packet);
      })
      .on('broadcast', { event: 'read' }, ({ payload }) => {
        const { userId, upTo } = payload as { userId: UserId; upTo?: number };
        if (!userId || userId === this.#userId) return;
        this.#handlers.onRead?.(conversationId, userId, typeof upTo === 'number' ? upTo : undefined);
      });

    void channel.subscribe();
    this.#typing.set(conversationId, channel);
  }

  /**
   * Announces that this user is typing.
   *
   * Throttled, because a keypress handler fires per character and a socket
   * message per character is a lot of traffic to say one thing. Stopping is
   * always sent immediately - a late "still typing" is harmless, a late "stopped"
   * leaves the indicator up.
   */
  async setTyping(
    conversationId: string,
    typing: boolean,
    kind: ChatActivity = 'typing',
  ): Promise<void> {
    this.watchTyping(conversationId);
    const channel = this.#typing.get(conversationId);
    if (!channel || !this.#userId) return;
    // A custom last seen means nobody sees this account being here at all.
    if (typing && customLastSeen()) return;

    /*
     * Throttled per kind, not per conversation.
     *
     * Sharing one timestamp would let a keystroke swallow the "started
     * recording" that came right after it, and the receiver would keep seeing
     * "typing" while the sender held the microphone.
     */
    const throttleKey = `${conversationId}|${kind}`;
    const now = Date.now();
    const pending = this.#trailing.get(throttleKey);
    if (!typing && pending) {
      clearTimeout(pending);
      this.#trailing.delete(throttleKey);
    }
    const wait = TYPING_THROTTLE_MS - (now - (this.#lastSent.get(throttleKey) ?? 0));
    if (typing && wait > 0) {
      /*
       * Throttled, but not dropped. A keystroke inside the window used to be
       * thrown away, so the receiver's expiry ran from the last *sent* signal
       * while the person kept writing: a two-second pause in a long message
       * and the dots were gone. One trailing send at the end of the window
       * carries the keystrokes that were held back.
       */
      if (!pending) {
        this.#trailing.set(
          throttleKey,
          setTimeout(() => {
            this.#trailing.delete(throttleKey);
            void this.setTyping(conversationId, true, kind);
          }, wait),
        );
      }
      return;
    }
    this.#lastSent.set(throttleKey, typing ? now : 0);

    await channel.send({
      type: 'broadcast',
      event: 'typing',
      payload: { userId: this.#userId, typing, kind },
    });
  }

  #drawListeners = new Map<string, Set<(packet: LiveDrawPacket) => void>>();

  /**
   * Live drawing rides the thread's existing channel: a second socket is the
   * most expensive thing to open on a slow connection.
   */
  liveDraw(conversationId: string): LiveDrawLink {
    this.watchTyping(conversationId);
    const hub = this;
    return {
      // Read when asked: the link can be made before sign-in has finished.
      get me() {
        return hub.#userId ?? '';
      },
      send: async (packet) => {
        const channel = this.#typing.get(conversationId);
        if (!channel || !this.#userId) return;
        try {
          await channel.send({ type: 'broadcast', event: 'draw', payload: { ...packet, u: this.#userId } });
        } catch {
          // A lost packet is a gap in a preview; the picture sent on Done is what counts.
        }
      },
      listen: (handler) => {
        const set = this.#drawListeners.get(conversationId) ?? new Set();
        set.add(handler);
        this.#drawListeners.set(conversationId, set);
        return () => set.delete(handler);
      },
    };
  }

  /**
   * "I have read this thread", to whoever has it open, at once.
   *
   * The read cursor in the database is written at most every few seconds and
   * reaches the sender through `postgres_changes` after that - two, three
   * seconds of a single tick under a message the person was already answering.
   * Both people in a live conversation already share this thread's channel, so
   * the seen goes over it the moment it happens; the database write still
   * follows, and is what anyone not watching right now catches up from.
   */
  sendRead(conversationId: string, upTo: number | undefined): void {
    this.watchTyping(conversationId);
    const channel = this.#typing.get(conversationId);
    if (!channel || !this.#userId) return;
    void channel.send({ type: 'broadcast', event: 'read', payload: { userId: this.#userId, ...(upTo ? { upTo } : {}) } }).catch(() => undefined);
  }

  /**
   * Expires stale typists.
   *
   * A client that closes mid-sentence never sends the stopping signal, so the
   * indicator would stay up forever. Every signal carries an expiry and this
   * sweeps past them - the timeout is the correctness mechanism, not a fallback.
   *
   * A single timer for the soonest expiry, re-aimed whenever a signal arrives,
   * rather than a check every second for the life of the app: with nobody
   * typing anywhere, nothing runs.
   */
  #scheduleSweep(): void {
    if (this.#sweeper) clearTimeout(this.#sweeper);
    this.#sweeper = undefined;
    let soonest = Infinity;
    for (const map of this.#typists.values()) {
      for (const entry of map.values()) soonest = Math.min(soonest, entry.until);
    }
    if (!Number.isFinite(soonest)) return;
    this.#sweeper = setTimeout(() => {
      this.#sweeper = undefined;
      const now = Date.now();
      for (const [conversationId, map] of this.#typists) {
        let changed = false;
        for (const [userId, entry] of map) {
          if (entry.until <= now) {
            map.delete(userId);
            changed = true;
          }
        }
        if (map.size === 0) this.#typists.delete(conversationId);
        if (changed) this.#publish(conversationId);
      }
      this.#scheduleSweep();
    }, Math.max(50, soonest - Date.now() + 50));
  }

  #publish(conversationId: string): void {
    const map = this.#typists.get(conversationId);
    this.#handlers.onTyping(
      conversationId,
      [...(map?.keys() ?? [])],
      /*
       * One kind for the line, not one per person. The indicator is a single
       * sentence, and "recording" is the more specific thing to say when both
       * are happening — somebody holding a microphone is further along than
       * somebody who has touched a key.
       */
      (() => {
        const kinds = [...(map?.values() ?? [])].map((entry) => entry.kind);
        // The most specific thing wins: a pad open is further along than a microphone, which is further along than a key.
        return kinds.includes('sketching') ? 'sketching' : kinds.includes('recording') ? 'recording' : 'typing';
      })(),
    );
  }

  /**
   * Coming back to the app, or the network coming back.
   *
   * This used to be `stop()` then `start()`, and that was two bugs. `stop()`
   * forgets who was online, so the first `sync` after it had nothing to compare
   * with: anybody who went away while this app was in the background was never
   * turned off, and stayed green until a refresh. And it dropped every typing
   * channel and only made one again when that thread's messages were read - so
   * typing in the chat that was open simply stopped arriving. Each of those is
   * "sometimes", which is why they looked like a flaky connection.
   *
   * Now: if the channels are alive, nothing is torn down - say "here" again and
   * that is all, so nobody sees this account blink offline for switching tabs.
   * If the app was suspended or a channel is dead, rebuild it, keeping what was
   * known (`#lastOnline`) and putting every watched thread's typing channel
   * back.
   */
  resume(userId: UserId): void {
    this.#userId = userId;
    // A second wake-up (focus, then the network) while the first is still rebuilding changes nothing.
    if (this.#rebuilding) return;
    if (!this.#presence) {
      this.start(userId);
      return;
    }

    // Away long enough that the OS may have frozen the socket while it still says "joined".
    const suspended = this.#awayAt !== undefined && Date.now() - this.#awayAt > SUSPENDED_AFTER_MS;
    const alive = (channel: { state: string }): boolean =>
      !suspended && this.#client.realtime.isConnected() && channel.state === 'joined';

    /*
     * A new channel is made only once the old one with the same name is gone:
     * `removeChannel` is not instant, and asking for a channel by a name that is
     * still being torn down can hand back the dying one.
     */
    if (alive(this.#presence)) {
      this.#publishPresence();
    } else {
      this.#rebuilding = true;
      void this.#dropPresence().then(() => {
        this.#rebuilding = false;
        this.start(userId);
      });
    }

    for (const [conversationId, channel] of [...this.#typing]) {
      if (alive(channel)) continue;
      this.#typing.delete(conversationId);
      // Whatever it said is no longer being kept up to date; the sweeper expires it.
      void this.#client.removeChannel(channel).then(
        () => this.watchTyping(conversationId),
        () => this.watchTyping(conversationId),
      );
    }
    this.#awayAt = undefined;
  }

  /** The presence half of `stop()`, which leaves what was known about who is online. */
  #dropPresence(): Promise<unknown> {
    this.#stopListening?.();
    this.#stopListening = undefined;
    this.#stopWatching?.();
    this.#stopWatching = undefined;
    window.removeEventListener('pingo:privacy-changed', this.#onPrivacyChanged);
    document.removeEventListener('visibilitychange', this.#onVisibility);
    window.removeEventListener('pagehide', this.#onAway);
    this.#stopAppState?.();
    this.#stopAppState = undefined;
    const gone = this.#presence ? this.#client.removeChannel(this.#presence) : Promise.resolve();
    this.#presence = undefined;
    return gone.catch(() => undefined);
  }

  stop(): void {
    void this.#dropPresence();

    for (const channel of this.#typing.values()) void this.#client.removeChannel(channel);
    this.#typing.clear();
    this.#typists.clear();
    this.#lastOnline.clear();

    if (this.#sweeper) clearTimeout(this.#sweeper);
    this.#sweeper = undefined;
    this.#userId = undefined;
  }
}
