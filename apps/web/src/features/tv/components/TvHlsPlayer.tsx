import { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { Check, Settings2 } from 'lucide-react';

import { cn } from '@pingo/ui';
import { clearNowPlaying, showNowPlaying } from '../../native/media-controls.js';
import { TvPlayerChrome, type ChromeDownload } from './TvPlayerChrome.js';
import type { StreamEntry, SubtitleOption } from '../sourceProbe.js';
import { addWatchSeconds } from '../../wrapped/wrapped-api.js';
import { reportPlayed } from '../taste.js';
import { usePublishPlayhead, useWatchSync, type SyncTarget } from '../watch-sync.js';

interface TvHlsPlayerProps {
  /** A direct `.m3u8` playlist, or a plain file when `format` says so. */
  src: string;
  /**
   * What `src` is.
   *
   * `hls` (the default) is a playlist and goes through hls.js. `mp4` is a plain
   * file — the Hindi source answers with one — and the element plays it itself.
   */
  format?: 'hls' | 'mp4';
  title: string;
  poster?: string;
  /** Called once when the stream fails in a way it will not recover from. */
  onFail?: () => void;
  /**
   * Called the first time the picture is actually moving.
   *
   * The player uses it to stop shopping for a better source: switching after
   * playback has started restarts the film from the beginning, which is the
   * "it loads, then starts over" loop.
   */
  onPlaying?: () => void;
  /** Subtitle files the provider offered, one per language. */
  subtitles?: SubtitleOption[];
  /** The other streams this provider has for the same film, and which one is on. */
  entries?: StreamEntry[];
  entryIndex?: number;
  onEntryChange?: (index: number) => void;
  /** Hindi picks the Hindi audio track when the stream carries one. */
  preferAudio?: 'hi' | 'en' | 'any';
  /** Where the audio, subtitle and quality button goes. Without one there is no menu (the mini player). */
  slot?: HTMLElement | null;
  /** One quiet line under the title, e.g. "2010 · Hindi". */
  meta?: string | undefined;
  /** What it is about, for the paused screen. */
  about?: string | undefined;
  /** The page shows the title itself. */
  hideTitle?: boolean;
  /** The mouse moved over the film. */
  onActivity?: (() => void) | undefined;
  /** The controls came up (true) or went (false). */
  onUi?: ((visible: boolean) => void) | undefined;
  /** Watching along: the friend to hold this film at the same second as, when their player has a clock. */
  syncWith?: SyncTarget | undefined;
  /** Called once, two minutes before the end: the next episode is got ready then. */
  onNearEnd?: (() => void) | undefined;
  /** The film reached its end (Up next for series). */
  onEnded?: (() => void) | undefined;
  /** The full-screen button in the controls (the page decides what full screen means here). */
  fullscreen?: { on: boolean; toggle: () => void } | undefined;
  /** MovieBox's languages for this title (each its own file), for the Audio menu. */
  dubs?: string[] | undefined;
  dubIndex?: number | undefined;
  onDub?: ((index: number) => void) | undefined;
  /** The download button and its panel. */
  download?: ChromeDownload | undefined;
}

/** Where a stream stopped when it gave up, so the next server picks up there. */
const resumeAt = new Map<string, number>();
const spots = new Map<string, { at: number; when: number }>();
function rememberSpot(title: string, at: number): void {
  if (at > 5) spots.set(title, { at, when: Date.now() });
}
/** A spot left within the last few minutes, for the same title on the next server. */
function spotFor(title: string): number | undefined {
  const spot = spots.get(title);
  if (!spot || Date.now() - spot.when > 5 * 60_000) return undefined;
  spots.delete(title);
  return spot.at;
}

interface Choice {
  id: number;
  label: string;
}

/**
 * How far ahead hls.js may load, by the kind of connection.
 *
 * `maxBufferLength` is the seconds it aims for and `maxMaxBufferLength` how
 * far it may go when pieces are small; `maxBufferSize` is the bytes it may
 * hold, which is what really bounds a high-bitrate film. Wi-Fi gets ten
 * minutes, mobile data three, and "save data" one: buffered is downloaded,
 * and on a metered line a film closed halfway should not have cost the rest.
 */
function bufferAhead(): { maxBufferLength: number; maxMaxBufferLength: number; maxBufferSize: number } {
  const connection = (navigator as Navigator & { connection?: { type?: string; saveData?: boolean } }).connection;
  if (connection?.saveData) return { maxBufferLength: 60, maxMaxBufferLength: 90, maxBufferSize: 60 * 1000 * 1000 };
  if (connection?.type === 'cellular') return { maxBufferLength: 180, maxMaxBufferLength: 240, maxBufferSize: 150 * 1000 * 1000 };
  return { maxBufferLength: 600, maxMaxBufferLength: 900, maxBufferSize: 400 * 1000 * 1000 };
}

/**
 * A plain `<video>`, with hls.js only where the browser needs it.
 *
 * This exists because the other sources are iframes: we hand a third party's
 * page the whole rectangle and hope. A resolver gives a playlist URL instead,
 * which means the page that served it — with its pop-unders, redirects and
 * scripts — is never loaded at all. That is the whole reason this player is
 * worth having.
 *
 * Safari plays HLS natively and gets the `src` directly. Everything else goes
 * through hls.js.
 */
export function TvHlsPlayer({
  src,
  format,
  title,
  poster,
  onFail,
  onPlaying,
  subtitles = [],
  entries = [],
  entryIndex = 0,
  onEntryChange,
  preferAudio,
  slot,
  meta,
  about,
  hideTitle = false,
  onActivity,
  onUi,
  syncWith,
  onNearEnd,
  onEnded,
  fullscreen,
  dubs,
  dubIndex,
  onDub,
  download,
}: TvHlsPlayerProps) {
  const hlsRef = useRef<Hls | null>(null);
  const preferRef = useRef(preferAudio);
  const [audioTracks, setAudioTracks] = useState<Choice[]>([]);
  const [audioId, setAudioId] = useState(0);
  const [levels, setLevels] = useState<Choice[]>([]);
  /** -1 is "Auto": the adaptive picker chooses, following the network. */
  const [levelId, setLevelId] = useState(-1);
  const [subLabel, setSubLabel] = useState<string | null>(null);
  const [subSrc, setSubSrc] = useState<string | null>(null);
  const [subBusy, setSubBusy] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  /** The same element, as state, so the controls re-render once it exists. */
  const [videoEl, setVideoEl] = useState<HTMLVideoElement | null>(null);
  const failRef = useRef(onFail);
  const playingRef = useRef(onPlaying);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    failRef.current = onFail;
    playingRef.current = onPlaying;
    preferRef.current = preferAudio;
  }, [onFail, onPlaying, preferAudio]);

  // A new stream starts from its own defaults, whatever the last one was set to.
  useEffect(() => {
    setAudioTracks([]);
    setLevels([]);
    setLevelId(-1);
    setAudioId(0);
  }, [src]);

  // Subtitle files are fetched as text and played from a local blob, so the
  // track needs no CORS header on the video element (which would break hosts
  // that send none for the video itself).
  useEffect(() => {
    if (!subLabel) {
      setSubSrc(null);
      return;
    }
    const chosen = subtitles.find((s) => s.label === subLabel);
    if (!chosen) {
      setSubSrc(null);
      return;
    }
    let live = true;
    let blobUrl: string | undefined;
    setSubBusy(true);
    void fetch(chosen.url)
      .then((response) => (response.ok ? response.text() : Promise.reject(new Error('subtitle'))))
      .then((text) => {
        if (!live) return;
        blobUrl = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
        setSubSrc(blobUrl);
      })
      .catch(() => {
        if (live) setSubLabel(null);
      })
      .finally(() => live && setSubBusy(false));
    return () => {
      live = false;
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
  }, [subLabel, subtitles]);

  // Show the track as soon as the element exists.
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    const apply = () => {
      for (const track of Array.from(video.textTracks)) track.mode = subSrc ? 'showing' : 'disabled';
    };
    const timer = window.setTimeout(apply, 50);
    return () => window.clearTimeout(timer);
  }, [subSrc]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    let announced = false;
    const announce = () => {
      if (announced) return;
      announced = true;
      playingRef.current?.();
    };

    video.addEventListener('playing', announce);
    return () => video.removeEventListener('playing', announce);
  }, []);

  /*
   * What is on, in the phone's own player.
   *
   * Songs have had this for a while: a card in the notification shade and on
   * the lock screen with the title, the cover and play / pause. A film played
   * from here had nothing, so leaving the app left no way to pause it. This
   * hands the same card the film's name and poster, and the buttons go back to
   * the `<video>` below. Only this player: a provider's iframe is another
   * page, and nothing here can reach inside it to pause it.
   */
  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;

    const push = () => {
      showNowPlaying(
        {
          title,
          artist: 'Pingo TV',
          artwork: poster ?? '',
          playing: !video.paused && !video.ended,
          positionMs: Math.round((video.currentTime || 0) * 1000),
          durationMs: Number.isFinite(video.duration) ? Math.round(video.duration * 1000) : 0,
          speed: video.playbackRate || 1,
          hasNext: false,
          hasPrev: false,
        },
        (action, positionMs) => {
          if (action === 'play') void video.play().catch(() => undefined);
          else if (action === 'pause') video.pause();
          else if (action === 'seek' && positionMs !== undefined) video.currentTime = positionMs / 1000;
          else if (action === 'stop') {
            video.pause();
            clearNowPlaying();
          }
        },
      );
    };

    // The position only needs refreshing now and then; the phone counts on from it.
    let last = 0;
    // Time actually played, for Pingo Wrapped: forward steps only, saved in small batches.
    let pos = video.currentTime;
    let played = 0;
    const tick = () => {
      const step = video.currentTime - pos;
      pos = video.currentTime;
      if (!video.paused && step > 0 && step < 5) {
        played += step;
        // For you: real seconds watched, and how far into the film.
        reportPlayed(step, Number.isFinite(video.duration) && video.duration > 0 ? video.currentTime / video.duration : 0);
      }
      if (played >= 15) {
        addWatchSeconds(played);
        played = 0;
      }
      const now = Date.now();
      if (now - last < 5000) return;
      last = now;
      push();
    };
    const events = ['play', 'pause', 'seeked', 'ended'] as const;
    for (const e of events) video.addEventListener(e, push);
    video.addEventListener('timeupdate', tick);
    return () => {
      for (const e of events) video.removeEventListener(e, push);
      video.removeEventListener('timeupdate', tick);
      addWatchSeconds(played);
      clearNowPlaying();
    };
  }, [title, poster]);

  // Friends watching along: where this player is, and (when following one) held at their second.
  usePublishPlayhead(videoEl);

  // Two minutes from the end, once per film: the next episode is looked up while this one finishes.
  const nearEndRef = useRef(onNearEnd);
  nearEndRef.current = onNearEnd;
  const endedRef = useRef(onEnded);
  endedRef.current = onEnded;
  useEffect(() => {
    const video = videoEl;
    if (!video) return;
    const ended = () => endedRef.current?.();
    video.addEventListener('ended', ended);
    return () => video.removeEventListener('ended', ended);
  }, [videoEl]);
  useEffect(() => {
    const video = videoEl;
    if (!video) return;
    let fired = false;
    const check = () => {
      if (fired || !Number.isFinite(video.duration) || video.duration < 300) return;
      if (video.duration - video.currentTime > 120) return;
      fired = true;
      nearEndRef.current?.();
    };
    video.addEventListener('timeupdate', check);
    return () => video.removeEventListener('timeupdate', check);
  }, [videoEl, src]);
  useWatchSync(videoEl, syncWith);

  /*
   * Where this stream was when its player went, so the player that takes over
   * (the mini window going full page, or back) carries on from that second
   * instead of 0:00. Kept up as it plays too, because the other player can
   * mount a moment before this one goes. Declared before the effect that tears
   * the stream down, so the last word reads the position while it is still there.
   */
  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;
    let last = 0;
    const keep = () => {
      if (video.currentTime > 5 && !video.ended) resumeAt.set(src, video.currentTime);
    };
    const onTime = () => {
      const now = Date.now();
      if (now - last < 2000) return;
      last = now;
      keep();
    };
    video.addEventListener('timeupdate', onTime);
    return () => {
      video.removeEventListener('timeupdate', onTime);
      keep();
      // The same film from another file - another language, or the copy that just finished downloading - picks up here.
      if (!video.ended) rememberSpot(title, video.currentTime);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [src]);

  useEffect(() => {
    const video = videoRef.current;
    if (!video || !src) return;

    setError(null);

    /*
     * Start it with sound.
     *
     * The Android app's WebView allows sound without a gesture, and in a
     * browser the tap that opened the film counts, so an unmuted `play()` goes
     * through nearly always. Only when the browser still refuses does it start
     * muted (a refused `play()` otherwise leaves it paused at 0:00, the "shows
     * the length but never plays" report), and the first tap brings sound back.
     */
    const startPlayback = () => {
      if (!video.paused) return;
      const attempt = video.play();
      if (!attempt) return;
      void attempt.catch(() => {
        // The browser refused sound without a gesture: play muted, and the
        // first tap gives it sound.
        video.muted = true;
        void video.play().catch(() => undefined);
      });
    };

    /*
     * Started once, then the viewer is in charge. "canplay" fires again after
     * every seek; starting playback there undid a pause made while the seek was
     * still loading, and the film carried on by itself.
     */
    let started = false;
    const onStarted = () => {
      started = true;
    };
    video.addEventListener('playing', onStarted, { once: true });
    const onCanPlay = () => {
      if (!started) startPlayback();
    };
    video.addEventListener('canplay', onCanPlay);
    video.addEventListener('loadeddata', onCanPlay);

    const unmute = () => {
      video.muted = false;
    };
    video.muted = false;
    video.addEventListener('pointerdown', unmute, { once: true });
    video.addEventListener('keydown', unmute, { once: true });

    /*
     * A plain file is not a playlist.
     *
     * The Hindi source answers with an MP4 (through the `pingo-tv` worker), and
     * hls.js has nothing to do with one: handing it to `loadSource` fails with a
     * manifest error and the film never starts. The element plays it itself,
     * which is also the path that gets Range requests for free.
     */
    /*
     * Carrying on where this stream was left: the last server stopped there, or
     * the same film was just playing in the other player (the mini window and
     * the full page hand over to each other), or this title was left on a
     * failure. For a playlist and a plain file alike.
     */
    const carryOn = () => {
      const resume = resumeAt.get(src) ?? spotFor(title);
      if (!resume || resume <= 5) return;
      const seek = () => {
        if (video.duration && resume < video.duration - 10) video.currentTime = resume;
      };
      video.addEventListener('loadedmetadata', seek, { once: true });
    };

    if (format === 'mp4' || /\.mp4(\?|$)/i.test(src)) {
      carryOn();
      video.src = src;
      startPlayback();
      return () => {
        video.removeEventListener('canplay', onCanPlay);
        video.removeEventListener('loadeddata', onCanPlay);
        video.removeEventListener('pointerdown', unmute);
        video.removeEventListener('keydown', unmute);
      };
    }

    /*
     * hls.js first, and this order matters more than it looks.
     *
     * `canPlayType('application/vnd.apple.mpegurl')` answers "maybe" in Chrome
     * on Windows — a famously useless answer — so the previous order handed the
     * playlist to the native player, which has no HLS support on this platform.
     * The element then reported MEDIA_ERR_SRC_NOT_SUPPORTED (code 4) and every
     * resolver source looked broken while the API was answering perfectly.
     *
     * Native playback is now only for browsers without MediaSource — Safari —
     * which is who it was ever meant for.
     */
    if (Hls.isSupported()) {
      /*
       * Tuned to start fast and then not stop:
       * - the first piece is fetched while the playlist is still being read;
       * - the first guess at the speed is a decent connection rather than the
       *   library's cautious default, so it does not start at the blurriest level
       *   and climb; it still drops at once if the line cannot keep up;
       * - as much is buffered ahead as the line allows: up to ten minutes on
       *   Wi-Fi, three on mobile data (and one when the phone asks to save
       *   data), so a slow patch on the network is ridden out instead of
       *   turning into the spinner. The film comes from the source or the
       *   phone's own proxy, never through PINGO's servers, so only the viewer's
       *   own data is spent;
       * - what has already played is let go after half a minute, which keeps a
       *   phone's memory free for the part that is coming;
       * - a piece that fails is asked for again a few times before giving up.
       */
      const hls = new Hls({
        enableWorker: true,
        lowLatencyMode: false,
        startFragPrefetch: true,
        abrEwmaDefaultEstimate: 3_000_000,
        ...bufferAhead(),
        backBufferLength: 30,
        fragLoadingMaxRetry: 6,
        manifestLoadingMaxRetry: 4,
        levelLoadingMaxRetry: 4,
      });
      hlsRef.current = hls;

      const readAudio = () => {
        const tracks = (hls.audioTracks ?? []).map((track, index) => ({ id: index, label: track.name || track.lang || `Track ${index + 1}` }));
        setAudioTracks(tracks);
        const wantsHindi = preferRef.current === 'hi';
        const hindi = tracks.find((track) => /hindi|\bhin\b/i.test(track.label));
        if (wantsHindi && hindi && hls.audioTrack !== hindi.id) hls.audioTrack = hindi.id;
        setAudioId(hls.audioTrack);
      };
      hls.on(Hls.Events.AUDIO_TRACKS_UPDATED, readAudio);
      hls.on(Hls.Events.AUDIO_TRACK_SWITCHED, () => setAudioId(hls.audioTrack));

      /*
       * Some of these servers publish the same film twice: a 4K variant in HEVC
       * and lower ones in H.264. Chrome on Windows has no HEVC decoder, and
       * hls.js's adaptive picker will happily choose the HEVC variant on
       * bandwidth, so the level is pinned to the best H.264 variant instead.
       */
      hls.on(Hls.Events.MANIFEST_PARSED, () => {
        const levels = hls.levels ?? [];
        if (levels.length) {
          /*
           * Whether this browser can decode a variant. H.264 always; a playlist
           * that names no codec at all (many plain media playlists) is taken on
           * trust - it used to count as undecodable, so a perfectly good stream
           * was reported failed the moment it loaded and the player jumped to
           * another server. HEVC and the rest only where MediaSource says yes.
           */
          const isH264 = (level: (typeof levels)[number]) => {
            const codec = (level.videoCodec ?? level.codecSet ?? '').trim();
            if (!codec || /avc1|avc3/i.test(codec)) return true;
            if (/hvc1|hev1/i.test(codec) && /Windows/i.test(navigator.userAgent)) return false;
            try {
              return MediaSource.isTypeSupported(`video/mp4; codecs="${codec}"`);
            } catch {
              return false;
            }
          };

          const playable = levels
            .map((level, index) => ({ level, index }))
            .filter(({ level }) => isH264(level))
            .sort((a, b) => b.level.bitrate - a.level.bitrate);

          if (!playable.length) {
            setError('This source streams a format this browser cannot decode.');
            failRef.current?.();
            return;
          }

          /*
           * Auto quality, not a pinned one. The best variant used to be locked
           * in, and on a line that could not carry it the buffer ran dry
           * mid-film - the "it just stops, refresh and skip ahead" bug. Now the
           * variants this browser cannot decode (HEVC on Chrome for Windows) are
           * taken out and hls.js's adaptive picker chooses among the rest, going
           * down a step as soon as the network slows and back up when it can.
           */
          let removed = false;
          try {
            for (let index = levels.length - 1; index >= 0; index--) {
              if (!isH264(levels[index]!) && levels.length > 1) {
                hls.removeLevel(index);
                removed = true;
              }
            }
          } catch {
            removed = false;
          }
          if (!removed && playable.length < levels.length) {
            // Could not take them out: cap the picker below the undecodable ones instead.
            hls.autoLevelCapping = playable[0]!.index;
          }
          hls.currentLevel = -1;

          // The menu, from what is left: one entry per height, the sharpest of each.
          const kept = (hls.levels ?? [])
            .map((level, index) => ({ level, index }))
            .filter(({ level }) => isH264(level));
          const byHeight = new Map<number, { index: number; bitrate: number }>();
          for (const { level, index } of kept) {
            const known = byHeight.get(level.height);
            if (!known || level.bitrate > known.bitrate) byHeight.set(level.height, { index, bitrate: level.bitrate });
          }
          setLevels(
            [...byHeight.entries()]
              .sort((a, b) => b[0] - a[0])
              .map(([height, { index }]) => ({ id: index, label: height ? `${height}p` : `Level ${index + 1}` })),
          );
        }

        startPlayback();
      });

      /*
       * A film that stops halfway, and the reason it used to stay stopped.
       *
       * Any fatal error - a few seconds of no network, one piece that would
       * not download - was treated as "this source is broken": the player gave
       * up and the viewer had to reload and skip back to where they were. Once
       * a film has been playing, a fatal error is almost always the line, not
       * the source. So it is retried where it stopped, waiting a little longer
       * each time (1, 2, 4, 8, 16 s); a media error gets hls.js's own repair;
       * coming back online retries at once. Only a source that never played,
       * or keeps failing for a minute, is handed back as failed - and even
       * then the spot is remembered, so the next server carries on from it.
       */
      let started = false;
      let attempts = 0;
      let mediaFixes = 0;
      let retryTimer = 0;
      const giveUp = (message: string) => {
        if (video.currentTime > 5) resumeAt.set(src, video.currentTime);
        rememberSpot(title, video.currentTime);
        setError(message);
        failRef.current?.();
      };
      const retryLoad = () => {
        window.clearTimeout(retryTimer);
        if (attempts >= 6) {
          giveUp('This source stopped playing.');
          return;
        }
        const wait = Math.min(16000, 1000 * 2 ** attempts);
        attempts++;
        retryTimer = window.setTimeout(() => {
          if (!navigator.onLine) return; // 'online' will call it the moment the line is back
          hls.startLoad(video.currentTime > 0 ? video.currentTime : -1);
        }, wait);
      };
      const onBackOnline = () => {
        if (!hlsRef.current) return;
        window.clearTimeout(retryTimer);
        hls.startLoad(video.currentTime > 0 ? video.currentTime : -1);
      };
      window.addEventListener('online', onBackOnline);
      hls.on(Hls.Events.FRAG_BUFFERED, () => {
        // Pieces are arriving again: the next problem gets the full set of retries.
        attempts = 0;
        mediaFixes = 0;
      });
      video.addEventListener('playing', () => {
        started = true;
      }, { once: true });

      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (!data.fatal) return;
        if (data.type === Hls.ErrorTypes.MEDIA_ERROR && mediaFixes < 3) {
          mediaFixes++;
          if (mediaFixes === 2) hls.swapAudioCodec();
          hls.recoverMediaError();
          return;
        }
        if (data.type === Hls.ErrorTypes.NETWORK_ERROR && (started || attempts < 2)) {
          retryLoad();
          return;
        }
        giveUp(data.type === Hls.ErrorTypes.NETWORK_ERROR ? 'This source did not load.' : 'This source stopped playing.');
      });

      /*
       * The quiet stall: no error at all, the picture just waits. If it has
       * been waiting with nothing arriving for a few seconds, the loader is
       * nudged at that spot; if it is still stuck a while later, it is asked
       * to start over from there. Armed by 'waiting', cleared by progress - no
       * timer runs while the film plays.
       */
      let stallTimer = 0;
      const clearStall = () => window.clearTimeout(stallTimer);
      const onWaiting = () => {
        clearStall();
        if (video.paused) return;
        const at = video.currentTime;
        stallTimer = window.setTimeout(() => {
          if (video.paused || video.currentTime > at + 0.5) return;
          hls.startLoad(at);
          stallTimer = window.setTimeout(() => {
            if (video.paused || video.currentTime > at + 0.5) return;
            // Still nothing: drop down a quality step and reload from here.
            if (hls.autoLevelEnabled && hls.nextAutoLevel > 0) hls.nextAutoLevel = hls.nextAutoLevel - 1;
            hls.stopLoad();
            hls.startLoad(at);
          }, 10000);
        }, 6000);
      };
      video.addEventListener('waiting', onWaiting);
      video.addEventListener('playing', clearStall);
      video.addEventListener('timeupdate', clearStall);

      carryOn();
      hls.loadSource(src);
      hls.attachMedia(video);

      return () => {
        video.removeEventListener('canplay', onCanPlay);
        video.removeEventListener('loadeddata', onCanPlay);
        video.removeEventListener('pointerdown', unmute);
        video.removeEventListener('keydown', unmute);
        video.removeEventListener('waiting', onWaiting);
        video.removeEventListener('playing', clearStall);
        video.removeEventListener('timeupdate', clearStall);
        window.removeEventListener('online', onBackOnline);
        window.clearTimeout(retryTimer);
        clearStall();
        hlsRef.current = null;
        hls.destroy();
      };
    }

    if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src;
      startPlayback();
      return () => {
        video.removeEventListener('canplay', onCanPlay);
        video.removeEventListener('loadeddata', onCanPlay);
        video.removeEventListener('pointerdown', unmute);
        video.removeEventListener('keydown', unmute);
      };
    }

    return () => {
      video.removeEventListener('canplay', onCanPlay);
      video.removeEventListener('loadeddata', onCanPlay);
      video.removeEventListener('pointerdown', unmute);
      video.removeEventListener('keydown', unmute);
    };
  }, [src, format]);

  return (
    <div className="relative h-full w-full bg-black">
      <video
        ref={(el) => {
          videoRef.current = el;
          setVideoEl(el);
        }}
        playsInline
        autoPlay
        preload="metadata"
        poster={poster}
        aria-label={`${title} stream`}
        title={title}
        className="h-full w-full bg-black"
      >
        {subSrc && <track key={subSrc} kind="subtitles" src={subSrc} label={subLabel ?? 'Subtitles'} default />}
      </video>

      {/*
        PINGO TV's own controls instead of the browser's. The full player gets
        everything; the small one over a chat gets play / pause and the line.
      */}
      <TvPlayerChrome
        video={videoEl}
        title={title}
        meta={meta}
        about={about}
        compact={!slot}
        hideTitle={hideTitle}
        onActivity={onActivity}
        onUi={onUi}
        fullscreen={fullscreen}
        download={download}
        settings={{
          audio: audioTracks,
          audioId,
          onAudio: (id) => {
            if (hlsRef.current) hlsRef.current.audioTrack = id;
            setAudioId(id);
          },
          subtitles: subtitles.map((sub) => sub.label),
          subLabel,
          onSubtitle: setSubLabel,
          levels,
          levelId,
          onLevel: (id) => {
            if (hlsRef.current) hlsRef.current.currentLevel = id;
            setLevelId(id);
          },
          versions: entries.map((entry) => (entry.quality && entry.quality !== entry.label ? `${entry.label} · ${entry.quality}` : entry.label)),
          versionIndex: entryIndex,
          onVersion: onEntryChange,
          dubs,
          dubIndex,
          onDub,
        }}
      />

      {error && (
        <div className="pointer-events-none absolute inset-0 grid place-items-center bg-black/80 px-6">
          <p className="max-w-sm text-center text-sm text-white/80">{error}</p>
        </div>
      )}
    </div>
  );
}

export function TrackMenu({
  audio,
  audioId,
  onAudio,
  subtitles,
  subLabel,
  subBusy,
  onSubtitle,
  levels,
  levelId,
  onLevel,
  entries,
  entryIndex,
  onEntry,
}: {
  audio: Choice[];
  audioId: number;
  onAudio: (id: number) => void;
  subtitles: SubtitleOption[];
  subLabel: string | null;
  subBusy: boolean;
  onSubtitle: (label: string | null) => void;
  levels: Choice[];
  levelId: number;
  onLevel: (id: number) => void;
  entries: StreamEntry[];
  entryIndex: number;
  onEntry: ((index: number) => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    const away = (e: PointerEvent) => {
      if (!rootRef.current?.contains(e.target as Node)) setOpen(false);
    };
    const esc = (e: KeyboardEvent) => {
      if (e.key !== 'Escape') return;
      e.stopPropagation();
      setOpen(false);
    };
    document.addEventListener('pointerdown', away);
    window.addEventListener('keydown', esc, true);
    return () => {
      document.removeEventListener('pointerdown', away);
      window.removeEventListener('keydown', esc, true);
    };
  }, [open]);

  const hasAudio = audio.length > 1;
  const hasSubs = subtitles.length > 0;
  const hasQuality = levels.length > 1;
  const hasEntries = entries.length > 1;
  if (!hasAudio && !hasSubs && !hasQuality && !hasEntries) return null;

  return (
    <div ref={rootRef} className="relative">
      <button
        type="button"
        aria-haspopup="menu"
        aria-expanded={open}
        aria-label="Audio, subtitles and quality"
        title="Audio, subtitles and quality"
        onClick={() => setOpen((o) => !o)}
        className="grid size-8 place-items-center rounded-lg bg-black/60 text-white shadow-lg ring-1 ring-white/15 backdrop-blur-md transition hover:bg-black/75 active:scale-95"
      >
        <Settings2 className="size-4" />
      </button>

      {open && (
        <div role="menu" className="absolute right-0 mt-2 max-h-[min(60dvh,420px)] w-60 max-w-[80vw] space-y-1 overflow-y-auto rounded-xl bg-[#14161d]/95 p-1.5 shadow-2xl ring-1 ring-white/10 backdrop-blur-xl [scrollbar-width:thin] animate-fadeIn">
          {hasAudio && (
            <Section title="Audio">
              {audio.map((track) => (
                <Row key={track.id} on={track.id === audioId} label={track.label} onClick={() => onAudio(track.id)} />
              ))}
            </Section>
          )}
          {hasSubs && (
            <Section title="Subtitles">
              <Row on={subLabel === null} label="Off" onClick={() => onSubtitle(null)} />
              {subtitles.map((sub) => (
                <Row key={sub.label} on={subLabel === sub.label} label={sub.label} hint={subLabel === sub.label && subBusy ? 'Loading' : undefined} onClick={() => onSubtitle(sub.label)} />
              ))}
            </Section>
          )}
          {hasQuality && (
            <Section title="Quality">
              <Row on={levelId === -1} label="Auto" onClick={() => onLevel(-1)} />
              {levels.map((level) => (
                <Row key={level.id} on={levelId === level.id} label={level.label} onClick={() => onLevel(level.id)} />
              ))}
            </Section>
          )}
          {hasEntries && onEntry && (
            <Section title={entries.every((entry) => entry.quality) ? 'Quality' : 'Version'}>
              {entries.map((entry, index) => (
                <Row
                  key={entry.url}
                  on={index === entryIndex}
                  label={entry.label}
                  hint={[entry.quality, ...entry.audio.slice(0, 2)].filter(Boolean).join(' · ')}
                  onClick={() => onEntry(index)}
                />
              ))}
            </Section>
          )}
        </div>
      )}
    </div>
  );
}

function Section({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div>
      <p className="px-3 pb-1 pt-2 text-[10.5px] font-bold uppercase tracking-wider text-white/45">{title}</p>
      {children}
    </div>
  );
}

function Row({ on, label, hint, onClick }: { on: boolean; label: string; hint?: string | undefined; onClick: () => void }) {
  return (
    <button
      type="button"
      role="menuitemradio"
      aria-checked={on}
      onClick={onClick}
      className={cn('flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-[13px] transition hover:bg-white/10', on ? 'font-semibold text-white' : 'text-white/80')}
    >
      <span className="min-w-0 flex-1 truncate">{label}</span>
      {hint && <span className="shrink-0 text-[11px] text-white/45">{hint}</span>}
      {on && <Check className="size-4 shrink-0" />}
    </button>
  );
}

export default TvHlsPlayer;
