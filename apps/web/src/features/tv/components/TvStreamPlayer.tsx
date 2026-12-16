import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertCircle,
  ExternalLink,
  Film,
  ArrowLeft,
  ListVideo,
  Maximize2,
  MessageCircle,
  Minimize2,
  PictureInPicture2,
  Play,
  RefreshCw,
  Send,
  SkipForward,
  Sparkles,
  Tv,
  X,
  Zap,
} from 'lucide-react';
import { cn } from '@pingo/ui';
import type { MediaType, TmdbMedia } from '../types.js';
import { TvEpisodePanel, type PanelTab } from './TvEpisodePanel.js';
import { TvHlsPlayer } from './TvHlsPlayer.js';
import { TvLogo } from './TvLogo.js';
import { setPopupGuard } from '../../native/popup-guard.js';
import { pushBackHandler } from '../../native/back-stack.js';
import { TvFindingScreen } from './TvFindingScreen.js';
import { getTmdbBackdropUrl, getTmdbPosterUrl } from '../api/tmdb.js';
import { TvUpNext, nextEpisodeOf, resetChain } from './TvUpNext.js';
import { canDownload, cancelDownload, deleteDownload, downloadKey, formatBytes, localUrl, retryDownload, startDownload, useDownload } from '../downloads.js';
import type { ChromeDownload } from './TvPlayerChrome.js';
import { TvSourceMenu } from './TvSourceMenu.js';
import { TvShareSheet } from './TvShareSheet.js';
import { enterImmersive, exitImmersive, isHandheld } from '../immersive.js';
import { warmOrigin } from '../warm.js';
import {
  checkServers,
  crowdLikes,
  crowdRejects,
  fetchCrowdScores,
  voteSource,
  type CheckAnswer,
  type CrowdScore,
} from '../source-intel.js';
import {
  prewarmMovieBox,
  prewarmResolvers,
  WARM_RESOLVERS,
  probeHindiSource,
  probeIframe,
  probeNetMirrorSource,
  probeResolver,
  rankProbes,
  type AudioPreference,
  type SourceProbe,
  type StreamEntry,
  playsLanguage,
} from '../sourceProbe.js';

export interface StreamProvider {
  id: string;
  name: string;
  badge?: string;
  isHindi?: boolean;
  /**
   * Starts playing without a click. Only providers observed doing this get the
   * flag: it decides how long the player waits before looking elsewhere.
   */
  autoStarts?: boolean;
  /**
   * Some hosts refuse a request with no `Referer` at all (Videasy answers 403 to
   * one and 200 to the other). Defaults to `no-referrer`, which is what every
   * other source here gets: there is no reason to tell a third-party host which
   * page of Pingo someone is watching.
   */
  referrerPolicy?: 'no-referrer' | 'origin';
  /**
   * `iframe` (the default) hands a third party's page the whole rectangle.
   * `hls` asks a resolver for a playlist and plays it in our own `<video>`, so
   * the page behind it — pop-unders, redirects, scripts — is never loaded.
   */
  kind?: 'iframe' | 'hls';
  /** For `hls` sources: the resolver's provider id. */
  apiProvider?: string;
  /**
   * How an `hls` source is asked for a stream.
   *
   * `framextv` (the default) is the resolver's `/api/stream`. `hindi` is the
   * `tv-hindi` function, which turns a TMDB id into a MovieBox Hindi dub and
   * hands back a URL on the `pingo-tv` worker. `netmirror` is the
   * `tv-netmirror` function, which turns the same TMDB id into a NetMirror
   * stream and hands back a URL on its own proxy.
   */
  probe?: 'framextv' | 'hindi' | 'netmirror';
  buildUrl: (mediaType: MediaType, id: number | string, season: number, episode: number) => string;
}

/**
 * FrameXTV's stream API. It answers with a direct `.m3u8` per provider, plus the
 * audio tracks that stream actually carries — which is the only place in this
 * whole component where Hindi can be *seen* rather than guessed at.
 *
 * CORS is `*`, so the browser calls it directly; there is no proxy in the way.
 */
const FRAMEXTV_SITE = 'https://framextv.xyz';

/**
 * Streaming sources. Every entry below was played end to end in the real
 * player on 20 Oct 2026, from India, before it earned a place here.
 *
 * The list used to hold eight. Six are gone, and not because they merely looked
 * broken from a script - each was opened in the browser and watched:
 *
 *   NHD Embed   403 Forbidden (LiteSpeed) — and its certificate does not match
 *               the hostname, so it can never be embedded
 *   VidLink     page loads, spinner runs forever, stream never resolves
 *   VidSrc.pm   HTTP 200, then a blank black frame for as long as you watch
 *   VidSrc.pk   connection fails outright
 *   ApiPlayer   renders a play button, then never gets a stream
 *   VidSrc.io   host unreachable
 *
 * Keep them out even if a mirror appears: the entire `vidsrc.*` family
 * (`.pm`, `.pk`, `.io`, `.to`, `.xyz`, `.net`, `.in`) is unreachable from this
 * region — connect timeouts, not bad paths — so a new subdomain of the same
 * family will fail the same way. `www.2embed.cc` embeds vidsrc, and it hung on
 * "Connecting to VidSrc Stream" for the same reason.
 *
 * What each one is good at, measured rather than assumed:
 *
 *   vidfast   movies and TV, plays on its own in a few seconds, and its own
 *             server list includes a "Multiple audio" server — the nearest
 *             thing to Hindi audio this lineup has left
 *   autoembed movies and TV, but needs one click on its poster. It is the
 *             fallback because it starts slow, not because it is worse
 *   vidrock   movies only. A TV episode sat on "Loading..." past 20s in
 *             testing, so it is last and the fallback walks past it
 */
/** The only message still shown over the picture. */
const BACK_TO_EXIT = 'Press back again to exit';

export const STREAM_PROVIDERS: StreamProvider[] = [
  /*
   * The Hindi source, and the only one here that is a library rather than an
   * aggregator. MovieBox carries a Hindi dub as its own title — `3 Idiots
   * [Hindi]`, `Dangal [Hindi]`, `Breaking Bad [Hindi] S5`, `Panchayat [Hindi]
   * S1-S5` — which is what the lineup had lost when NHD, VidSrc.pk and
   * ApiPlayer died.
   *
   * It is asked through `tv-hindi` (TMDB id in, Hindi stream out) and played
   * through the `pingo-tv` worker, because the CDN behind it refuses a request
   * without the player's own Referer. `buildUrl` is unused: the URL comes from
   * the probe, not from the id.
   */
  {
    id: 'moviebox-hindi',
    name: 'MovieBox',
    badge: 'Hindi Dub',
    isHindi: true,
    autoStarts: true,
    kind: 'hls',
    probe: 'hindi',
    buildUrl: () => '',
  },
  /*
   * NetMirror. Its search index is MovieBox's, so it carries the same library
   * — including the Hindi dubs — but its player is a signed page that hands
   * back a direct MP4, which is a different path to the same catalogue.
   *
   * It is asked through `tv-netmirror` (TMDB id in, player URL out) and played
   * as an embed: NetMirror's own page refuses a browser whose Referer is not
   * netmirror.show, so the function hands back the VidGold server instead.
   * `buildUrl` is unused: the URL comes from the probe, not from the id.
   */
  {
    id: 'netmirror',
    name: 'NetMirror',
    badge: 'NetMirror',
    autoStarts: true,
    kind: 'hls',
    probe: 'netmirror',
    buildUrl: () => '',
  },
  {
    id: 'vidfast',
    name: 'VidFast',
    badge: 'Multi-Audio',
    isHindi: true,
    autoStarts: true,
    buildUrl: (type, id, s, e) =>
      type === 'movie'
        ? `https://vidfast.vc/movie/${id}?autoPlay=true`
        : `https://vidfast.vc/tv/${id}/${s}/${e}?autoPlay=true`,
  },
  {
    id: 'autoembed',
    name: 'AutoEmbed',
    badge: 'Tap to Play',
    buildUrl: (type, id, s, e) =>
      type === 'movie'
        ? `https://autoembed.co/movie/tmdb/${id}`
        : `https://autoembed.co/tv/tmdb/${id}-${s}-${e}`,
  },
  {
    id: 'vidrock',
    name: 'VidRock',
    badge: 'Movies',
    autoStarts: true,
    buildUrl: (type, id, s, e) =>
      type === 'movie'
        ? `https://vidrock.net/movie/${id}`
        : `https://vidrock.net/tv/${id}/${s}/${e}`,
  },
  {
    id: 'nontongo',
    name: 'NontonGo',
    badge: 'MIX',
    autoStarts: true,
    buildUrl: (type, id, s, e) =>
      type === 'movie'
        ? `https://www.nontongo.win/embed/movie/${id}`
        : `https://www.nontongo.win/embed/tv/${id}/${s}/${e}`,
  },
  {
    id: 'embedmaster',
    name: 'EmbedMaster',
    badge: '10+ servers',
    buildUrl: (type, id, s, e) =>
      type === 'movie'
        ? `https://embedmaster.link/movie/${id}`
        : `https://embedmaster.link/tv/${id}/${s}/${e}`,
  },
  {
    id: 'embedwave',
    name: 'EmbedWave',
    // Its page opens on "Multi HD" unless told otherwise, and that server mostly fails (JAV especially).
    // `?server=` takes a server id; Cinesrc is the one that plays.
    // It has the most titles of any source here and the least Hindi, so it is the last resort (see LAST_RESORT).
    badge: 'No ads',
    buildUrl: (type, id, s, e) =>
      type === 'movie'
        ? `https://embedwave.cc/embed/movie/${id}?server=cinesrc`
        : `https://embedwave.cc/embed/tv/${id}/${s}/${e}?server=cinesrc`,
  },

  /*
   * FrameXTV providers. These are not pages: the resolver returns a playlist,
   * and the player above plays it. `giant` is listed first in the order because
   * it is the one that carried an actual Hindi track (Inception came back as
   * audio=[English, Hindi]); `bowler` advertises multi-language and returned
   * seven mirrors for the same title.
   */
  {
    id: 'fx-giant',
    name: 'Giant',
    badge: 'Hindi audio',
    isHindi: true,
    autoStarts: true,
    kind: 'hls',
    apiProvider: 'giant',
    buildUrl: () => FRAMEXTV_SITE,
  },
  {
    id: 'fx-super',
    name: 'Barbarian',
    badge: '4K',
    autoStarts: true,
    kind: 'hls',
    apiProvider: 'super_barbarian',
    buildUrl: () => FRAMEXTV_SITE,
  },
  {
    id: 'fx-bowler',
    name: 'Bowler',
    badge: 'Multi-lang',
    kind: 'hls',
    apiProvider: 'bowler',
    buildUrl: () => FRAMEXTV_SITE,
  },
  /*
   * Added 2026-12-16 after a check of every provider on three titles (a film,
   * a new film, an episode): Titan, Valkyrie and Hog Rider are unknown to the
   * resolver now, Miner, Headhunter and Lava Hound report "provider down".
   * Root Rider has a Hindi server ("v6:Hindi") on most films; Musketeer was
   * the fastest English source; Executioner starts quickest and is 1080p.
   */
  {
    id: 'fx-rootrider',
    name: 'Root Rider',
    badge: 'Hindi audio',
    isHindi: true,
    autoStarts: true,
    kind: 'hls',
    apiProvider: 'root_rider',
    buildUrl: () => FRAMEXTV_SITE,
  },
  {
    id: 'fx-musketeer',
    name: 'Musketeer',
    badge: 'Fast 720p',
    autoStarts: true,
    kind: 'hls',
    apiProvider: 'musketeer',
    buildUrl: () => FRAMEXTV_SITE,
  },
  {
    id: 'fx-executioner',
    name: 'Executioner',
    badge: '1080p',
    autoStarts: true,
    kind: 'hls',
    apiProvider: 'executioner',
    buildUrl: () => FRAMEXTV_SITE,
  },
];

/**
 * Which source to try first, per kind of title. This is measurement, not taste.
 *
 *   movie  VidFast plays on its own in seconds and has a multiple-audio server;
 *          NontonGo resolves a real CDN and lets its own player pick between
 *          MIX / HD / VIP; AutoEmbed needs a tap; VidRock resolved a film's
 *          exact runtime.
 *   tv     AutoEmbed opens a real episode player ("Breaking Bad 2008 1-1").
 *          NontonGo opens its player and buffers. VidFast sat on "LOADING, ONE
 *          MOMENT..." for 42s on the same episode, so it is last here.
 *
 * A source left out of a list is not shown for that kind of title, which is the
 * point — offering a source that cannot work is the bug this replaced.
 *
 * NontonGo is the only one of the five that is not a `vidsrc`-style aggregator
 * or a paid embed: it is its own site with its own CDN, and it is the only one
 * that sends `X-Frame-Options: ALLOWALL`, so it is the least likely to break
 * because of a framing change.
 *
 * EmbedMaster is a purpose-built embed API rather than a streaming site: the
 * homepage is "Movie & TV Streaming API for webmasters" with a player builder
 * and 10+ HLS servers behind it. `embedmaster.link/movie/27205` answers with the
 * title "Inception" and `.../tv/1396/1/1` with "Breaking Bad", it accepts a TMDB
 * id or an IMDb id, and it sends no framing headers at all. Its player lives on
 * a second host (`embdmstrplayer.com/v2/<token>`) that the embed redirects to.
 *
 * Videasy was tried and removed. It was the one source that looked fixable: it
 * answered 403 to a request with no `Referer` and 200 with one, so a per-source
 * referrer policy was added (`referrerPolicy` below) to send `origin` for it.
 * The document then loaded — and the frame stayed black, the same way VidSrc.pm
 * did. A chip that opens a black rectangle is worse than five chips that work.
 */
const SOURCE_ORDER: Record<MediaType, readonly string[]> = {
  movie: [
    'moviebox-hindi',
    'netmirror',
    'fx-giant',
    'vidfast',
    'nontongo',
    'embedmaster',
    'autoembed',
    'vidrock',
    'fx-bowler',
    'fx-rootrider',
    'fx-musketeer',
    'fx-executioner',
    // Slow through its proxy on 2026-12-16 (0.09 MB/s, timeouts), so it is tried late.
    'fx-super',
    // Last resort (owner, 2026-11-14): only when nothing above it will play. See LAST_RESORT.
    'embedwave',
  ],
  /*
   * Shows lead with the iframes, which is the opposite of films, and the reason
   * is measured rather than stylistic. Asking the resolver for episodes:
   *
   *   Breaking Bad S5E16 (finale)      4/9 providers
   *   The Simpsons S38E1 (current)     1/9
   *   Grey's Anatomy S23E1 (current)   0/9
   *   Khatron Ke Khiladi S15E1         0/9
   *
   * It indexes finished shows and not running ones — so its nine providers are
   * empty exactly where a viewer is most likely to be, which is the newest
   * episode. The iframes answer all four: EmbedMaster and NontonGo both resolve
   * 'The Simpsons', "Grey's Anatomy" and 'Khatron Ke Khiladi' for the same
   * episodes. Hence the iframes first, and the resolver kept for the older
   * library it does hold.
   */
  tv: [
    'moviebox-hindi',
    'netmirror',
    'embedmaster',
    'nontongo',
    'autoembed',
    'vidfast',
    'fx-giant',
    'fx-bowler',
    'fx-rootrider',
    'fx-musketeer',
    'fx-executioner',
    // Slow through its proxy on 2026-12-16 (0.09 MB/s, timeouts), so it is tried late.
    'fx-super',
    'embedwave',
  ],
};

/**
 * Sources used only when nothing else can play (owner, 2026-11-14: EmbedWave).
 *
 * Being last in SOURCE_ORDER is not enough on its own: the ranking puts status,
 * language, quality and speed before list position, so a last-resort source
 * that answers quickly would still win. Here it does not take part at all while
 * any other source is usable; once every other one has failed, it is the answer.
 */
const LAST_RESORT = new Set(['embedwave']);

/**
 * Auto (Best): the order the player tries sources in.
 *
 * On top of `rankProbes` (status, audio, quality, speed, SOURCE_ORDER), what
 * other viewers found decides (see `source-intel.ts`). Best first:
 *
 *   1. usable at all (a playlist, or a page that answered)
 *   2. not rejected by viewers (two or more left it quickly, nobody stayed)
 *   3. Hindi audio confirmed in the stream, when Hindi is the preference
 *   4. viewers kept watching this title on it
 *   5. confirmed: a playlist in hand, or the server said it has the title
 *
 * Then LAST_RESORT (EmbedWave) only when nothing else is left that could play.
 */
function rankSources(
  probes: SourceProbe[],
  order: readonly string[],
  preference: AudioPreference,
  /** True while some other source has not answered yet: it may still be the one. */
  othersPending = false,
  crowd: Record<string, CrowdScore> = {},
): SourceProbe[] {
  const usable = (p: SourceProbe) => p.status === 'ready' || p.status === 'reachable';
  const hindi = (p: SourceProbe) => playsLanguage(p, 'hi');
  const key = (p: SourceProbe) => [
    usable(p) ? 1 : 0,
    crowdRejects(crowd[p.id]) ? 0 : 1,
    preference === 'hi' && hindi(p) ? 1 : 0,
    crowdLikes(crowd[p.id]) ? 1 : 0,
    p.status === 'ready' ? 1 : 0,
  ];
  // A stable sort, so rankProbes' order decides between equals.
  const ranked = rankProbes(probes, order, preference).sort((a, b) => {
    const ka = key(a);
    const kb = key(b);
    for (let i = 0; i < ka.length; i++) if (kb[i]! !== ka[i]!) return kb[i]! - ka[i]!;
    return 0;
  });
  const othersUsable =
    othersPending || ranked.some((p) => usable(p) && !LAST_RESORT.has(p.id) && !crowdRejects(crowd[p.id]));
  return [
    ...ranked.filter((p) => !LAST_RESORT.has(p.id)),
    // Behind everything, and only offered at all once nothing else can play.
    ...(othersUsable ? [] : ranked.filter((p) => LAST_RESORT.has(p.id))),
  ];
}

const LAST_SOURCE_KEY = 'pingo:lastSource';

/**
 * The last source used, tracked separately for films and for shows.
 *
 * One shared key was a real bug: choosing Giant for a film — the Hindi one —
 * became the starting source for the next episode, and Giant has no episodes at
 * all, so the player opened on a source that could not work and had to walk the
 * whole lineup to say so. What is good for a film is not what is good for an
 * episode, so the memory is kept apart.
 */
const lastSourceKey = (type: MediaType) => `${LAST_SOURCE_KEY}:${type}`;

/** The audio language the viewer wants first: Hindi unless they say otherwise. */
const AUDIO_PREF_KEY = 'pingo:tvAudio';

/** Which source last worked for this exact title, so a return visit opens on it. */
const titleSourceKey = (type: MediaType, id: number | string) => `pingo:tvSource:${type}:${id}`;

/** A host that cannot be reached at all is skipped without waiting for a timer. */
const REACH_TIMEOUT_MS = 4000;

/**
 * How long a freshly mounted frame gets to fire `load` before the next source
 * is tried. Long enough for a slow host on a bad connection, short enough that
 * a dead one is not a full minute of black.
 */
/** How long the first play waits for MovieBox (it says the language) before a faster source opens. */
const MOVIEBOX_WAIT_MS = 7000;

const GRACE_MS = 20000;

/**
 * Can the browser open a connection to this URL at all?
 *
 * `no-cors` on purpose: the answer we want is "did the host answer", not "what
 * did it say". Any HTTP response — 200, 403, 500 — resolves as an opaque
 * response; only a dead host, a bad certificate or a timeout rejects. That is
 * exactly the difference between the six removed sources and the three kept
 * ones, so a dead host is skipped in about a second instead of after a grace
 * period of black screen.
 *
 * It cannot see a host that answers and then shows nothing (VidSrc.pm did
 * that), which is why the timer still exists.
 */
/**
 * The answer a source gave that is playing right now, for the player that
 * takes over from this one.
 *
 * The mini window going full page (and back) is a second player for the same
 * film on the same server. Asked again, the server takes seconds (MovieBox is
 * a search, a lookup and a stream check), and the finding screen stood over a
 * film that had been playing a moment before. The new player takes this answer
 * instead, opens the stream straight away and carries on from the same second
 * (`TvHlsPlayer`'s resume). The other servers are still asked, for the source
 * menu, but none of them can move it.
 *
 * Kept for ten minutes: a stream's signed address outlives that comfortably.
 */
const playingAnswers = new Map<string, { probe: SourceProbe; at: number }>();
const HANDOFF_MS = 10 * 60_000;
const answerKey = (type: MediaType, id: number, season: number, episode: number, source: string) =>
  `${type}:${id}:${type === 'tv' ? `${season}:${episode}` : '0:0'}:${source}`;
function playingAnswer(key: string): SourceProbe | undefined {
  const kept = playingAnswers.get(key);
  if (!kept) return undefined;
  if (Date.now() - kept.at > HANDOFF_MS) {
    playingAnswers.delete(key);
    return undefined;
  }
  return kept.probe;
}

const reachCache = new Map<string, Promise<boolean>>();
function isReachable(url: string): Promise<boolean> {
  const cached = reachCache.get(url);
  if (cached) return cached;

  const probe = (async () => {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), REACH_TIMEOUT_MS);
      try {
        await fetch(url, { mode: 'no-cors', referrerPolicy: 'no-referrer', signal: controller.signal });
      } finally {
        clearTimeout(timer);
      }
      return true;
    } catch {
      return false;
    }
  })();

  reachCache.set(url, probe);
  return probe;
}

interface TvStreamPlayerProps {
  media: TmdbMedia;
  initialSeason?: number;
  initialEpisode?: number;
  onClose: () => void;
  onOpenTrailer?: (media: TmdbMedia) => void;
  /** Told when the episode changes, so friends can see which one this is. */
  onEpisodeChange?: (season: number, episode: number) => void;
  /** A title picked from "More Like This". */
  onOpenMedia?: (media: TmdbMedia) => void;
  /** The friend being watched along with, so the chat tab opens on their conversation. */
  alongId?: string;
  /** Shrinks the film into the floating mini player, at this episode. */
  onMinimize?: (season: number, episode: number) => void;
  /** Open on this server (a friend's, when watching along) and keep it unless it cannot play. */
  initialSource?: string;
  /** Told which server is playing, so friends can open the same one. */
  onSourceChange?: (id: string) => void;
  /**
   * Just the picture, in a box the caller sizes: no header, source list or
   * episode panel. Everything that decides what plays (the probe, the ranking,
   * the fall-back) is the same, so the mini player finds a working source
   * by itself.
   */
  mini?: boolean;
}

export function TvStreamPlayer({
  media,
  initialSeason = 1,
  initialEpisode = 1,
  onClose,
  onOpenTrailer,
  onEpisodeChange,
  onOpenMedia,
  alongId,
  onMinimize,
  initialSource,
  onSourceChange,
  mini = false,
}: TvStreamPlayerProps) {
  const title = media.title || media.name || 'Untitled';
  const mediaType: MediaType = media.media_type || (media.title ? 'movie' : 'tv');
  const isTv = mediaType === 'tv';
  const rememberedKey = titleSourceKey(mediaType, media.id);

  // Only the sources that are known to work for this kind of title, in the
  // order in SOURCE_ORDER. That order is where Hindi priority lives: VidFast
  // carries the multi-audio server, so it is first for films. It is last for
  // shows, deliberately — its episode path stalls, and a Hindi source that
  // never starts is not a Hindi source. Lifting it above the working ones to
  // satisfy a sort would trade a real Hindi option for a black screen.
  //
  // Memoised on purpose: it is read by an effect, and a fresh array each render
  // would make that effect re-run on every render.
  const available = useMemo(() => {
    const byId = new Map(STREAM_PROVIDERS.map((p) => [p.id, p]));
    return (SOURCE_ORDER[mediaType] ?? SOURCE_ORDER.movie)
      .map((id) => byId.get(id))
      .filter((p): p is StreamProvider => Boolean(p));
  }, [mediaType]);

  // A title that worked on a source last time opens on that source; then the
  // last source used anywhere, if it is still shipped. A saved id that is no
  // longer in the lineup (anyone who had `nhd` stored) falls through to the
  // default rather than selecting a provider that does not exist.
  const requestedSource = useRef<string | null>(null);
  const [selectedProviderId, setSelectedProviderId] = useState<string>(() => {
    if (initialSource && available.some((p) => p.id === initialSource)) {
      requestedSource.current = initialSource;
      return initialSource;
    }
    try {
      const forTitle = localStorage.getItem(rememberedKey);
      if (forTitle && available.some((p) => p.id === forTitle)) return forTitle;
      const saved = localStorage.getItem(lastSourceKey(mediaType));
      if (saved && available.some((p) => p.id === saved)) return saved;
    } catch {
      // Ignore localStorage errors
    }
    return available[0]!.id;
  });

  const [season, setSeason] = useState<number>(initialSeason);
  const [sharing, setSharing] = useState(false);
  const [episode, setEpisode] = useState<number>(initialEpisode);
  // Up next: the episode offered when this one ends.
  const [upNext, setUpNext] = useState<{ season: number; episode: number } | null>(null);
  useEffect(() => setUpNext(null), [season, episode]);
  useEffect(() => {
    onEpisodeChange?.(season, episode);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [season, episode]);

  const [isTheater, setIsTheater] = useState<boolean>(false);
  const theaterRef = useRef<boolean>(false);
  useEffect(() => {
    theaterRef.current = isTheater;
  }, [isTheater]);
  /** "Not playing? Pick another server": shown every time a title starts, until it is used or times out. */
  const [hintOpen, setHintOpen] = useState<boolean>(!mini);
  /** Where the own player's audio, subtitle and quality button is drawn. */
  const [trackSlot, setTrackSlot] = useState<HTMLElement | null>(null);
  const [autoFallback, setAutoFallback] = useState<boolean>(true);
  /** Set when no source would play here, so the viewer is offered the real site. */
  const [showExternal, setShowExternal] = useState<boolean>(false);
  /** False until the picture is actually moving — the "finding" screen lasts that long. */
  const [hasStarted, setHasStarted] = useState<boolean>(false);
  /** By default only sources that answered are listed; this reveals the rest. */
  const [showAllSources, setShowAllSources] = useState<boolean>(false);
  /** UI only: true while the viewer has not picked a source by hand. */
  const [autoMode, setAutoMode] = useState<boolean>(() => !requestedSource.current);
  /** UI only: an embedded frame has rendered something, so the finding screen can go. */
  const [frameLoaded, setFrameLoaded] = useState<boolean>(false);
  /**
   * Every source's answer for this title, keyed by provider id — the result of
   * asking all of them at once on mount.
   */
  const [probes, setProbes] = useState<Record<string, SourceProbe>>({});
  const [probing, setProbing] = useState<boolean>(false);
  const [audioPref, setAudioPref] = useState<AudioPreference>(() => {
    try {
      const saved = localStorage.getItem(AUDIO_PREF_KEY);
      if (saved === 'hi' || saved === 'en' || saved === 'any') return saved;
    } catch {
      // Ignore
    }
    return 'hi';
  });
  /**
   * Whether the tab is actually being looked at.
   *
   * A background tab does not run an iframe's `load` promptly — Chrome throttles
   * it — so the grace timer would report "never loaded" for a frame that is
   * perfectly fine and walk the whole lineup to the end. That is a bug in the
   * fallback, not in the sources, and the guard is here rather than in a comment
   * because it was seen: thirteen sources were exhausted on a tab that was simply
   * not in front.
   */
  const [tabVisible, setTabVisible] = useState<boolean>(
    () => typeof document === 'undefined' || document.visibilityState === 'visible',
  );

  useEffect(() => {
    if (typeof document === 'undefined') return;
    const onChange = () => setTabVisible(document.visibilityState === 'visible');
    document.addEventListener('visibilitychange', onChange);
    return () => document.removeEventListener('visibilitychange', onChange);
  }, []);
  const [reloadKey, setReloadKey] = useState<number>(0);
  const [notification, setNotification] = useState<string | null>(null);

  const toastRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** Sources the fallback already moved to on its own, so it can never loop. */
  const autoVisitedRef = useRef<Set<string>>(new Set());
  /** True once the viewer has touched anything: the player stops second-guessing. */
  const claimedRef = useRef<boolean>(false);
  /** True once the frame fired `load` — something answered and rendered. */
  const loadedRef = useRef<boolean>(false);
  /** Read inside the batch probe, so changing the preference does not re-run it. */
  const audioPrefValue = useRef<AudioPreference>(audioPref);
  /** The source currently on screen, read from inside the same callback. */
  const selectedIdRef = useRef<string>(selectedProviderId);
  /** Once the picture is moving, nothing may switch sources under it. */
  const playingRef = useRef<boolean>(false);
  /** Only a real tap on a source chip stops the automatic choice. */
  const manualPickRef = useRef<boolean>(false);
  /** What other viewers found for this title, per source (see source-intel.ts). */
  const crowdRef = useRef<Record<string, CrowdScore>>({});
  const [crowdVersion, setCrowdVersion] = useState<number>(0);
  /** When the source now on screen was put there, for the viewer's verdict on it. */
  const shownAtRef = useRef<number>(Date.now());

  useEffect(() => {
    audioPrefValue.current = audioPref;
  }, [audioPref]);

  useEffect(() => {
    selectedIdRef.current = selectedProviderId;
  }, [selectedProviderId]);

  const notify = useCallback((message: string, holdMs = 2500) => {
    setNotification(message);
    if (toastRef.current) clearTimeout(toastRef.current);
    toastRef.current = setTimeout(() => setNotification(null), holdMs);
  }, []);

  useEffect(
    () => () => {
      if (toastRef.current) clearTimeout(toastRef.current);
    },
    [],
  );

  const activeId = available.some((p) => p.id === selectedProviderId)
    ? selectedProviderId
    : available[0]!.id;
  const providerIndex = Math.max(
    0,
    available.findIndex((p) => p.id === activeId),
  );
  const provider = available[providerIndex]!;
  const nextProvider = available[providerIndex + 1] ?? null;

  /*
   * The first few servers' connections are opened as the player appears, so
   * whichever one plays - or the one it falls back to - skips the handshake.
   */
  useEffect(() => {
    for (const p of available.slice(0, 5)) {
      try {
        warmOrigin(p.buildUrl(mediaType, media.id, 1, 1));
      } catch {
        /* a builder that cannot answer without more context: no matter */
      }
    }
  }, [available, mediaType, media.id]);
  const streamUrl = provider.buildUrl(mediaType, media.id, season, episode);

  /*
   * What this source answered, read early because it decides whether the frame
   * is held: the Hindi source can answer with an embed page instead of a
   * stream, and an embed is shown immediately rather than behind the finding
   * screen.
   */
  const activeProbe = probes[provider.id];
  const activeEmbed = activeProbe?.embedUrl ?? null;

  /*
   * While auto mode is still choosing, no embedded page is opened behind the
   * finding screen. Each of those is somebody's whole player: it starts its own
   * video (with sound), then gets swapped for the next candidate, which is the
   * stutter people saw. After 12s without a proven playlist the best answered
   * page is opened anyway, so a title that only has embeds still plays.
   */
  const [holdExpired, setHoldExpired] = useState<boolean>(false);
  useEffect(() => {
    setHoldExpired(false);
    const t = window.setTimeout(() => setHoldExpired(true), 12000);
    return () => window.clearTimeout(t);
  }, [media.id, season, episode, reloadKey]);
  const holdFrame = autoMode && probing && !holdExpired && provider.kind !== 'hls' && !activeEmbed;

  // An embedded page is on screen: in the Android app it may not open windows.
  const embedShown = (provider.kind !== 'hls' || Boolean(activeEmbed)) && !holdFrame;
  useEffect(() => {
    if (!embedShown) return;
    setPopupGuard(true);
    return () => setPopupGuard(false);
  }, [embedShown]);


  const rememberChoice = useCallback(
    (id: string) => {
      try {
        localStorage.setItem(lastSourceKey(mediaType), id);
        localStorage.setItem(rememberedKey, id);
      } catch {
        // Ignore
      }
    },
    [mediaType, rememberedKey],
  );

  const selectSource = useCallback(
    (id: string, remember: boolean) => {
      setSelectedProviderId(id);
      if (remember) rememberChoice(id);
    },
    [rememberChoice],
  );

  /*
   * Leaving a source by hand within a minute and a half of it appearing (but not
   * in the first few seconds, which is a misclick or impatience) says it did not
   * play for this person. That is their vote against it for this title.
   */
  const judgeLeaving = () => {
    const onScreen = Date.now() - shownAtRef.current;
    if (onScreen >= 8000 && onScreen < 90000) voteSource(mediaType, media.id, season, episode, selectedIdRef.current, false);
  };

  // Manual pick: the viewer knows better than the heuristic, so stop guessing.
  const handleSelectProvider = (id: string) => {
    if (id !== selectedIdRef.current) judgeLeaving();
    setHintOpen(false);
    setAutoMode(false);
    requestedSource.current = null;
    manualPickRef.current = true;
    claimedRef.current = true;
    selectSource(id, true);
    const target = available.find((p) => p.id === id);
    if (target) notify(`Switched to ${target.name}`);
  };

  const handleReload = () => {
    setReloadKey((k) => k + 1);
    notify('Reloading stream...', 2000);
  };

  /* -- 0. Ask every source at once ----------------------------------------- */
  useEffect(() => {
    let live = true;
    claimedRef.current = false;
    playingRef.current = false;
    manualPickRef.current = false;
    // Asked to open on a particular server: stay on it, and do not let the ranking move us off it.
    if (requestedSource.current) {
      manualPickRef.current = true;
      setSelectedProviderId(requestedSource.current);
    }
    setHasStarted(false);
    autoVisitedRef.current = new Set();
    setProbes({});
    setProbing(true);
    setShowExternal(false);

    const resolverSources = available.filter(
      (p) => p.kind === 'hls' && (p.apiProvider || p.probe === 'hindi' || p.probe === 'netmirror'),
    );
    const iframeSources = available.filter((p) => p.kind !== 'hls');

    // What other viewers found. Usually here before the first source answers; if
    // it is later, the effect "0d" below re-picks with it.
    crowdRef.current = {};
    void fetchCrowdScores(mediaType, media.id, season, episode).then((scores) => {
      if (!live) return;
      crowdRef.current = scores;
      if (Object.keys(scores).length) setCrowdVersion((v) => v + 1);
    });
    // And the servers that can say for themselves whether they have it.
    const checked: Promise<Record<string, CheckAnswer>> = checkServers(mediaType, media.id, season, episode);

    // Every source is asked in the same tick, and the answers are applied as
    // they arrive rather than all at once — a batch that waits for the slowest
    // provider is a batch that sits on "checking" for ten seconds while a
    // perfectly good playlist was already in hand.
    const collected: Record<string, SourceProbe> = {};
    let arrived = 0;
    const total = available.length;
    /** Set once a ready playlist has been opened, so later ones only upgrade. */
    let openedReady = false;
    const askedAt = Date.now();
    let waitTimer = 0;

    const settle = (probe: SourceProbe) => {
      if (!live) return;
      collected[probe.id] = probe;
      arrived += 1;

      setProbes((current) => ({ ...current, [probe.id]: probe }));

      // The server a friend is on does not work for this person: stay with the
      // friend's title but let the best working server take over.
      if (requestedSource.current && probe.id === requestedSource.current && probe.status !== 'ready' && probe.status !== 'reachable') {
        requestedSource.current = null;
        manualPickRef.current = false;
        setAutoMode(true);
        notify('That server is not available here, using the best one', 3000);
      }
      decide();
    };

    /*
     * MovieBox is the one source that says which language a film is in, and it
     * answers a second or three after the fastest ones. Opening whichever was
     * first meant a film started on Giant in the wrong language, and could not
     * be moved once playing; the second try, with MovieBox's answer kept, was
     * right. So until MovieBox has answered (at most MOVIEBOX_WAIT_MS), only a
     * source that has confirmed the wanted language opens.
     */
    const decide = () => {
      if (!live) return;


      const answers = Object.values(collected);
      const othersPending = available.some((p) => !LAST_RESORT.has(p.id) && !collected[p.id]);
      const ranked = rankSources(answers, SOURCE_ORDER[mediaType] ?? [], audioPrefValue.current, othersPending, crowdRef.current);
      const best = ranked[0];

      // The viewer may have picked a source while the answers were arriving.
      const movieBoxPending = available.some((p) => p.id === 'moviebox-hindi') && !collected['moviebox-hindi'];
      const waited = Date.now() - askedAt;
      const wantsLang = audioPrefValue.current !== 'any';
      const langConfirmed = (p: SourceProbe) =>
        audioPrefValue.current !== 'any' && playsLanguage(p, audioPrefValue.current);
      const holdForMovieBox =
        !openedReady && !manualPickRef.current && !requestedSource.current && movieBoxPending && wantsLang && waited < MOVIEBOX_WAIT_MS && !!best && best.id !== 'moviebox-hindi' && !langConfirmed(best);
      if (holdForMovieBox) {
        if (!waitTimer) waitTimer = window.setTimeout(decide, MOVIEBOX_WAIT_MS - waited + 50);
        return;
      }

      if (best && !manualPickRef.current) {
        if (!openedReady && best.status === 'ready') {
          openedReady = true;
          setProbing(false);
          setSelectedProviderId(best.id);
          const wantsHindi = audioPrefValue.current === 'hi';
          const hasHindi = playsLanguage(best, 'hi');
          const label = available.find((p) => p.id === best.id)?.name ?? best.id.replace(/^fx-/, '');
          notify(
            wantsHindi && best.audio?.length && !hasHindi
              ? `${label} · Hindi audio is not available here`
              : `${label} · ${best.quality ?? 'ready'}`,
            2600,
          );
        } else if (
          openedReady &&
          best.status === 'ready' &&
          best.id !== selectedIdRef.current &&
          // Never swap a film that is already running: the new playlist starts
          // at 0:00, which is the restart loop people notice. A page that has
          // loaded (a confirmed server can now be a page) is left alone too.
          !playingRef.current &&
          !loadedRef.current
        ) {
          setSelectedProviderId(best.id);
        } else if (!openedReady && !loadedRef.current) {
          // Still looking, and nothing on screen has answered yet. A frame that
          // has loaded is left alone: swapping it is a second video starting.
          setSelectedProviderId(best.id);
        }
      }

      if (arrived === total) {
        setProbing(false);
        if (!openedReady && !manualPickRef.current) {
          const top = ranked[0];
          if (top) setSelectedProviderId(top.id);
          else setShowExternal(true);
        }
      }
    };

    /*
     * Taking over a film that was playing a moment ago (the mini window and the
     * full page): that server's answer is already known, so it is on screen at
     * once and not asked again. See `playingAnswers`.
     */
    const handedOver = requestedSource.current
      ? playingAnswer(answerKey(mediaType, media.id, season, episode, requestedSource.current))
      : undefined;
    if (handedOver) {
      // Through the same path as a fresh answer; queued, so the state set above lands first.
      queueMicrotask(() => settle({ ...handedOver }));
    }

    for (const p of resolverSources) {
      if (handedOver && p.id === handedOver.id) continue;
      // Re-keyed to the app's id ('fx-giant'); everything downstream looks the
      // answer up by the id the lineup uses, not by the resolver's name.
      const answer =
        p.probe === 'hindi'
          ? probeHindiSource(media.id, mediaType, season, episode, audioPrefValue.current, media.original_language)
          : p.probe === 'netmirror'
            ? probeNetMirrorSource(media.id, mediaType, season, episode)
            : probeResolver(p.apiProvider!, mediaType, media.id, season, episode);
      void answer.then((result) => settle({ ...result, id: p.id }));
    }
    for (const p of iframeSources) {
      if (handedOver && p.id === handedOver.id) continue;
      const started = Date.now();
      void Promise.all([probeIframe(p.buildUrl(mediaType, media.id, season, episode)), checked]).then(([status, answers]) => {
        // "has" turns "the site answered" into "the film is there"; "missing" takes it out.
        const said = answers[p.id];
        const final = said === 'has' ? 'ready' : said === 'missing' ? 'empty' : status;
        settle({ id: p.id, status: final, ms: Date.now() - started });
      });
    }

    return () => {
      live = false;
      window.clearTimeout(waitTimer);
    };
  }, [available, mediaType, media.id, season, episode, notify]);

  /* -- 0a. A new audio preference re-ranks the answers we already have ------ */
  useEffect(() => {
    if (probing || requestedSource.current) return;
    const answers = Object.values(probes);
    if (!answers.length) return;

    // Changing the language preference is a request to re-pick, so it overrides
    // an earlier manual choice — unlike the batch probe, which never does.
    const ranked = rankSources(answers, SOURCE_ORDER[mediaType] ?? [], audioPref, false, crowdRef.current);
    const best = ranked[0];
    if (best) setSelectedProviderId(best.id);
  }, [audioPref, probing, probes, mediaType]);

  /* -- 0c. Never sit on a source that cannot play while one that can exists - */
  useEffect(() => {
    if (manualPickRef.current || playingRef.current) return;
    if (provider.kind !== 'hls') return;
    if (probes[provider.id]?.status === 'ready') return;

    const ready = rankSources(
      Object.values(probes).filter((probe) => probe.status === 'ready'),
      SOURCE_ORDER[mediaType] ?? [],
      audioPref,
      false,
      crowdRef.current,
    )[0];
    if (ready) setSelectedProviderId(ready.id);
  }, [provider.id, provider.kind, probes, mediaType, audioPref]);

  /* -- 0d. Viewers' verdicts arrived after the picking: pick again, if nothing has started -- */
  useEffect(() => {
    if (!crowdVersion || manualPickRef.current || playingRef.current || loadedRef.current) return;
    const answers = Object.values(probes);
    if (!answers.length) return;
    const pending = available.some((p) => !LAST_RESORT.has(p.id) && !probes[p.id]);
    const best = rankSources(answers, SOURCE_ORDER[mediaType] ?? [], audioPrefValue.current, pending, crowdRef.current)[0];
    if (best && best.id !== selectedIdRef.current && (best.status === 'ready' || best.status === 'reachable')) setSelectedProviderId(best.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [crowdVersion]);

  /*
   * -- 0e. "It worked": two minutes on one source with the picture up ---------
   *
   * For our own player that is two minutes after it started playing; for a page,
   * two minutes after it loaded with the tab in front. That is this viewer's
   * vote for the source on this title, and the next viewer starts there.
   */
  useEffect(() => {
    shownAtRef.current = Date.now();
  }, [provider.id, season, episode, reloadKey]);
  useEffect(() => {
    const up = provider.kind === 'hls' ? hasStarted : frameLoaded && loadedRef.current;
    if (mini || !up || !tabVisible) return;
    const id = provider.id;
    const t = window.setTimeout(() => {
      if (selectedIdRef.current === id) voteSource(mediaType, media.id, season, episode, id, true);
    }, 120000);
    return () => window.clearTimeout(t);
  }, [mini, provider.id, provider.kind, hasStarted, frameLoaded, tabVisible, mediaType, media.id, season, episode]);

  /* -- 0b. A resolver source picked by hand may not have been asked yet ----- */
  useEffect(() => {
    if (provider.kind !== 'hls') return;
    if (provider.probe !== 'hindi' && provider.probe !== 'netmirror' && !provider.apiProvider) return;
    if (probes[provider.id]) return; // already answered in the batch above
    if (probing) return;

    let live = true;
    loadedRef.current = false;

    const answer =
      provider.probe === 'hindi'
        ? probeHindiSource(media.id, mediaType, season, episode, audioPrefValue.current, media.original_language)
        : provider.probe === 'netmirror'
          ? probeNetMirrorSource(media.id, mediaType, season, episode)
          : probeResolver(provider.apiProvider!, mediaType, media.id, season, episode);

    void answer.then((result) => {
      if (!live) return;
      // Keyed by the lineup's id, not the resolver's.
      setProbes((current) => ({ ...current, [provider.id]: { ...result, id: provider.id } }));
    });

    return () => {
      live = false;
    };
  }, [provider.id, provider.kind, provider.probe, provider.apiProvider, probes, probing, mediaType, media.id, season, episode]);

  /* -- 1. A host that does not answer is skipped immediately -------------- */
  useEffect(() => {
    let live = true;
    loadedRef.current = false;
    setShowExternal(false);

    // An `hls` source has no page to probe; the resolver already answered.
    if (provider.kind === 'hls') return;
    // Nothing is mounted yet while auto mode is still choosing.
    if (holdFrame) return;

    void isReachable(streamUrl).then((reachable) => {
      if (!live || reachable) return;

      const next = available[providerIndex + 1];
      if (!next || autoVisitedRef.current.has(next.id)) {
        notify(`${provider.name} is not responding`, 3000);
        return;
      }

      autoVisitedRef.current.add(next.id);
      selectSource(next.id, false);
      notify(`${provider.name} is unreachable, switched to ${next.name}`, 3000);
    });
    return () => {
      live = false;
    };
  }, [streamUrl, provider.name, providerIndex, available, selectSource, notify, holdFrame]);

  const confirmedPage = provider.kind !== 'hls' && probes[provider.id]?.status === 'ready';

  /* -- 2. A frame that never loads is left after the grace period ---------- */
  useEffect(() => {
    if (!autoFallback || claimedRef.current || holdFrame) return;
    if (nextProvider && autoVisitedRef.current.has(nextProvider.id)) return;

    /*
     * An `hls` source is not guessed at. The resolver either handed us a
     * playlist or it did not, and hls.js reports a fatal error if it dies — so
     * this timer has nothing to add, and arming it would take a film that is
     * about to play and hand it to the next source for no reason. That is
     * exactly what it did on 3 Idiots: the Giant playlist had arrived and the
     * banner was still counting down to VidFast.
     */
    if (provider.kind === 'hls') return;

    // A page the server itself said has this title is not second-guessed either:
    // "Not starting? Trying ..." over a film that is there is the wrong message.
    if (confirmedPage) return;

    // Nobody is watching a hidden tab, and Chrome will not run an iframe's
    // `load` promptly in one. Judging sources from there is how a working
    // lineup walks itself to the end and shows the "won't play here" card.
    if (!tabVisible) return;

    // A title that already worked here does not get second-guessed.
    let alreadyKnown = false;
    try {
      alreadyKnown = localStorage.getItem(rememberedKey) === provider.id;
    } catch {
      // Ignore
    }
    if (alreadyKnown) return;

    const claim = () => {
      claimedRef.current = true;
    };

    window.addEventListener('blur', claim);
    window.addEventListener('pointerdown', claim, true);
    window.addEventListener('keydown', claim, true);

    const jump = setTimeout(() => {
      if (claimedRef.current) return;

      /*
       * The frame firing `load` means something answered and rendered. That is
       * not proof the film is playing — nothing cross-origin can give us that —
       * but taking a working player away from somebody is a worse bug than
       * waiting, so the fallback only moves on from a frame that never loaded
       * at all. A source that renders and then shows nothing is left to the
       * viewer, who has the Next Source button.
       */
      if (loadedRef.current) return;

      if (nextProvider) {
        autoVisitedRef.current.add(nextProvider.id);
        selectSource(nextProvider.id, false);
        notify(`${provider.name} did not load, trying ${nextProvider.name}`, 3000);
        return;
      }

      /*
       * Nothing left to try inside Pingo. Every provider is its own website, so
       * the honest last resort is to hand the viewer that page instead of a
       * black rectangle — same title, same episode, one tab away.
       */
      setShowExternal(true);
    }, GRACE_MS);

    return () => {
      clearTimeout(jump);
      window.removeEventListener('blur', claim);
      window.removeEventListener('pointerdown', claim, true);
      window.removeEventListener('keydown', claim, true);
    };
  }, [
    autoFallback,
    tabVisible,
    provider.id,
    nextProvider,
    reloadKey,
    season,
    episode,
    selectSource,
    notify,
    rememberedKey,
    holdFrame,
    confirmedPage,
  ]);

  // A resolved playlist that dies is the same situation as a resolver that
  // A playlist that answered but will not play is the same as one that did not
  // answer: mark it and go to the next source that is already confirmed.
  const handleStreamFailure = () => {
    playingRef.current = false;
    setHasStarted(false);

    /*
     * First, try the next stream this same provider offered.
     *
     * A provider is not one host: Bowler answered with seven playable entries
     * for a single film. Marking the whole provider dead because entry one
     * failed threw away six working streams, so the entry is advanced before
     * anything else is decided.
     */
    const urls = activeProbe?.urls ?? [];
    if (urls.length > entryIndex + 1) {
      setEntryIndex(entryIndex + 1);
      notify(`${provider.name}: trying its next server`, 2200);
      return;
    }

    // Every stream it offered died: it did not play here.
    voteSource(mediaType, media.id, season, episode, provider.id, false);
    setProbes((current) => ({
      ...current,
      [provider.id]: { ...(current[provider.id] ?? { id: provider.id }), status: 'empty', url: undefined },
    }));

    const nextReady = rankSources(
      Object.values(probes).filter((probe) => probe.status === 'ready' && probe.id !== provider.id),
      SOURCE_ORDER[mediaType] ?? [],
      audioPrefValue.current,
      false,
      crowdRef.current,
    )[0];

    if (nextReady) {
      selectSource(nextReady.id, false);
      notify(`Switched to ${nextReady.id.replace(/^fx-/, '')}`, 2500);
      return;
    }

    const next = available[providerIndex + 1];
    if (next && !autoVisitedRef.current.has(next.id)) {
      autoVisitedRef.current.add(next.id);
      selectSource(next.id, false);
      notify(`${provider.name} failed, trying ${next.name}`, 3000);
      return;
    }
    setShowExternal(true);
  };

  // A playlist is only playable if this exact source answered with one during
  // the batch probe; everything else about it is a guess.

  /*
   * Which of that provider's playable entries is on screen.
   *
   * One provider can hold several working streams — Bowler answered with seven
   * for a single film — so a host that dies is not the end of the provider, it
   * is the next entry.
   */
  const [entryIndex, setEntryIndex] = useState<number>(0);
  useEffect(() => {
    setEntryIndex(0);
  }, [provider.id, media.id, season, episode]);

  // Watching along: held at the friend's second, when both play in PINGO's own player.
  const syncWith = useMemo(
    () => (alongId ? { userId: alongId, mediaId: media.id, type: mediaType, season, episode } : undefined),
    [alongId, media.id, mediaType, season, episode],
  );

  const remoteStream =
    provider.kind === 'hls' && activeProbe?.status === 'ready'
      ? (activeProbe.urls?.[entryIndex] ?? activeProbe.url)
      : null;

  /*
   * -- MovieBox: languages and downloads ---------------------------------------
   *
   * MovieBox keeps each language as its own title with its own files, so the
   * Audio menu's choice asks the proxy for that title and plays it from the
   * same second (TvHlsPlayer carries the spot across files).
   */
  const movieBox = provider.id === 'moviebox-hindi' && activeProbe?.status === 'ready';
  const dubs = movieBox ? (activeProbe?.dubs ?? []) : [];
  const dubIndex = Math.max(0, dubs.findIndex((d) => d.current));
  const pickDub = useCallback(
    (index: number) => {
      const chosen = dubs[index];
      if (!chosen || chosen.current) return;
      void probeHindiSource(media.id, mediaType, season, episode, audioPrefValue.current, media.original_language, chosen).then((probe) => {
        if (probe.status !== 'ready') {
          notify(`${chosen.name} didn’t load. Staying on this one.`, 2600);
          return;
        }
        setEntryIndex(0);
        setProbes((current) => ({ ...current, [provider.id]: { ...probe, id: provider.id } }));
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [dubs, media.id, mediaType, season, episode, provider.id],
  );

  /*
   * The download: the language playing now, at a quality the viewer picks.
   * Once it is on the phone, the film plays from the phone - straight away,
   * from the same second, if it finished while being watched.
   */
  /*
   * Another source playing: the download still comes from MovieBox, in the
   * viewer's own language setting. Its answer is usually here already (every
   * source is asked at once); if not, it is asked quietly in the background.
   */
  const mbAsked = probes['moviebox-hindi'];
  const [mbQuiet, setMbQuiet] = useState<{ key: string; probe: SourceProbe | null } | null>(null);
  const mbKey = `${mediaType}:${media.id}:${isTv ? `${season}:${episode}` : ''}`;
  useEffect(() => {
    if (movieBox || !remoteStream || !canDownload() || mbAsked?.status === 'ready') return;
    if (mbQuiet?.key === mbKey) return;
    let live = true;
    void probeHindiSource(media.id, mediaType, season, episode, audioPrefValue.current, media.original_language).then((probe) => {
      if (live) setMbQuiet({ key: mbKey, probe: probe.status === 'ready' ? probe : null });
    });
    return () => {
      live = false;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [movieBox, remoteStream, mbAsked?.status, mbKey]);
  const dlProbe: SourceProbe | undefined = movieBox
    ? activeProbe
    : mbAsked?.status === 'ready'
      ? mbAsked
      : mbQuiet?.key === mbKey
        ? (mbQuiet.probe ?? undefined)
        : undefined;
  // Asked and not found (MovieBox has no copy): the panel says so instead of "looking".
  const dlMissing = !dlProbe && (mbAsked ? mbAsked.status !== 'ready' && mbAsked.status !== 'pending' : mbQuiet?.key === mbKey);
  const dlDubs = dlProbe?.dubs ?? [];

  /*
   * The Audio menu: MovieBox's languages on any source. On MovieBox, choosing
   * one swaps the file in place; on another source it moves the film to
   * MovieBox in that language, from the same second.
   */
  const menuDubs = movieBox ? dubs : dlDubs;
  const menuDubIndex = movieBox ? dubIndex : -1;
  const pickMenuDub = useCallback(
    (index: number) => {
      if (movieBox) {
        pickDub(index);
        return;
      }
      const chosen = dlDubs[index];
      if (!chosen) return;
      void probeHindiSource(media.id, mediaType, season, episode, audioPrefValue.current, media.original_language, chosen).then((probe) => {
        if (probe.status !== 'ready') {
          notify(`${chosen.name} didn’t load. Staying on this one.`, 2600);
          return;
        }
        setEntryIndex(0);
        setProbes((current) => ({ ...current, 'moviebox-hindi': { ...probe, id: 'moviebox-hindi' } }));
        selectSource('moviebox-hindi', false);
      });
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [movieBox, pickDub, dlDubs, media.id, mediaType, season, episode, selectSource],
  );
  const dubNow = movieBox ? dubs[dubIndex] : dlDubs.find((d) => d.current);
  const dubLang = dubNow ? `${dubNow.lang}${dubNow.id.slice(-6)}` : audioPrefValue.current;
  // The button shows on every source; only MovieBox's files can be kept, and the panel says so on the others.
  const dlKey = remoteStream && canDownload() ? downloadKey(mediaType, media.id, isTv ? season : undefined, isTv ? episode : undefined, dubLang) : undefined;
  const dlRow = useDownload(dlKey);
  const localSrc = dlKey && dlRow?.progress?.state === 'done' ? localUrl(dlKey, dlRow.format) : null;
  const localFormat: 'mp4' | 'hls' | undefined = localSrc ? (dlRow?.format ?? 'mp4') : undefined;
  const activeStream = remoteStream ? (localSrc ?? remoteStream) : null;
  const languageName = dubNow?.name ?? dlProbe?.audio?.[0] ?? 'Hindi';

  /*
   * MovieBox does not have it: the source playing now is kept instead, piece
   * by piece (MovieBoxDownloads.runHls). Only a playlist source in PINGO's own
   * player can be; a page from another site cannot.
   */
  const fallbackEntries: StreamEntry[] =
    dlMissing && !movieBox && provider.kind === 'hls' && activeProbe?.status === 'ready'
      ? (activeProbe.entries?.length
          ? activeProbe.entries
          : (activeProbe.urls ?? (activeProbe.url ? [activeProbe.url] : [])).map((url) => ({ url, label: activeProbe.quality ?? 'Auto', audio: activeProbe.audio ?? [] })))
      : [];
  // Every language the file carries, the viewer's own first ("Hindi + English").
  const fallbackLanguage = [...(activeProbe?.audio ?? [])]
    .sort((a, b) => Number(/hindi/i.test(b) && audioPrefValue.current === 'hi') - Number(/hindi/i.test(a) && audioPrefValue.current === 'hi'))
    .join(' + ');
  type DlChoice = { label: string; detail: string; cdn: string; referer?: string | undefined; size?: number | undefined; quality?: string | undefined; hls: boolean; language: string };
  const dlChoices: DlChoice[] = [
    ...(dlProbe?.entries ?? [])
      .filter((entry) => entry.cdn)
      .map((entry) => ({
        label: entry.quality ?? entry.label,
        detail: [languageName, entry.size ? formatBytes(entry.size) : ''].filter(Boolean).join(' · '),
        cdn: entry.cdn!,
        referer: entry.referer,
        size: entry.size,
        quality: entry.quality,
        hls: false,
        language: languageName,
      })),
    ...fallbackEntries.map((entry) => ({
      label: entry.quality ?? entry.label,
      detail: [provider.name, fallbackLanguage].filter(Boolean).join(' · '),
      cdn: entry.url,
      quality: entry.quality,
      hls: activeProbe?.format !== 'mp4',
      language: fallbackLanguage,
    })),
  ];
  const download: ChromeDownload | undefined = dlKey
    ? {
        state: dlRow?.progress?.state ?? (dlRow ? 'downloading' : 'none'),
        progress: dlRow?.progress && dlRow.progress.total > 0 ? dlRow.progress.bytes / dlRow.progress.total : 0,
        summary: dlRow ? [dlRow.language, dlRow.quality, formatBytes(dlRow.progress?.total || dlRow.bytes)].filter(Boolean).join(' · ') : undefined,
        ...(dlChoices.length ? {} : dlMissing ? { note: 'This one isn’t available to download.' } : { note: 'Looking for a copy to download…' }),
        options: dlChoices.map((entry) => ({
            label: entry.label,
            detail: entry.detail,
            onPick: () => {
              void startDownload(
                {
                  key: dlKey,
                  id: media.id,
                  type: mediaType,
                  title,
                  ...(isTv ? { season, episode } : {}),
                  year: (media.release_date || media.first_air_date || '').slice(0, 4),
                  language: entry.language,
                  ...(entry.quality ? { quality: entry.quality } : {}),
                  bytes: entry.size ?? 0,
                  format: entry.hls ? 'hls' : 'mp4',
                  ...(media.poster_path ? { posterUrl: getTmdbPosterUrl(media.poster_path, 'w185') ?? undefined } : {}),
                },
                { cdn: entry.cdn, hls: entry.hls, ...(entry.referer !== undefined ? { referer: entry.referer } : {}) },
              );
              notify(`Downloading ${entry.quality ?? ''}`.trim(), 2000);
            },
          })),
        onCancel: () => void cancelDownload(dlKey),
        onDelete: () => void deleteDownload(dlKey),
        onRetry: () => void retryDownload(dlKey),
      }
    : undefined;

  /*
   * Only sources that answered belong on screen.
   *
   * The point of asking everyone at once is that the viewer should see the
   * shortlist, not the dossier. A source that came back empty is not an option,
   * so it is hidden behind a count instead — and the active one is always shown
   * even if it is empty, because hiding the thing that is on screen is worse.
   */
  const workingChips = available.filter((p) => {
    const probe = probes[p.id];
    return !probe || probe.status === 'ready' || probe.status === 'reachable' || p.id === activeId;
  });
  const hiddenCount = available.length - workingChips.length;
  const visibleChips = showAllSources ? available : workingChips;

  // Back to automatic: the same ranking the batch probe used, over what it found.
  const handleAutoSource = () => {
    setHintOpen(false);
    setAutoMode(true);
    requestedSource.current = null;
    manualPickRef.current = false;
    const best = rankSources(
      Object.values(probes).filter((p) => p.status === 'ready' || p.status === 'reachable'),
      SOURCE_ORDER[mediaType] ?? [],
      audioPrefValue.current,
      false,
      crowdRef.current,
    )[0];
    if (best && best.id !== activeId) selectSource(best.id, false);
  };

  /*
   * The finding screen only goes once something has been on screen for a
   * moment. Auto mode may try a source, drop it and try the next; letting the
   * screen follow each of those would flash it on and off. Once settled it
   * stays gone until the episode changes or the stream is reloaded.
   */
  const playing = provider.kind === 'hls' && !activeEmbed ? hasStarted : frameLoaded;
  /*
   * A film taken over from the other player (mini window and full page) was
   * already found: no finding screen for it, just the film picking up.
   */
  const handoff = useRef<boolean>(
    Boolean(initialSource && playingAnswer(answerKey(mediaType, media.id, initialSeason, initialEpisode, initialSource))),
  );
  const [settled, setSettled] = useState<boolean>(handoff.current);
  useEffect(() => {
    if (handoff.current) {
      handoff.current = false;
      return;
    }
    setSettled(false);
  }, [media.id, season, episode, reloadKey]);

  // The answer that is playing, kept for the player that may take over (see `playingAnswers`).
  const playingProbe = probes[provider.id];
  useEffect(() => {
    if (!playing || !playingProbe || (playingProbe.status !== 'ready' && playingProbe.status !== 'reachable')) return;
    const key = answerKey(mediaType, media.id, season, episode, provider.id);
    playingAnswers.set(key, { probe: playingProbe, at: Date.now() });
    // Stamped again as this player goes: that is when the next one would take over.
    return () => {
      playingAnswers.set(key, { probe: playingProbe, at: Date.now() });
    };
  }, [playing, playingProbe, provider.id, mediaType, media.id, season, episode]);
  useEffect(() => {
    if (settled || !playing) return;
    const t = window.setTimeout(() => setSettled(true), provider.kind === 'hls' ? 1200 : 2500);
    return () => window.clearTimeout(t);
  }, [settled, playing, provider.id, provider.kind]);
  /*
   * The finding screen must not be a place somebody can be left: after a
   * while it says so and points at the Source menu, which stays on top of it.
   * It does not drop to the raw frame, which on a phone is a black box.
   */
  const [slow, setSlow] = useState<boolean>(false);
  useEffect(() => {
    setSlow(false);
    if (settled) return;
    const t = window.setTimeout(() => setSlow(true), 15000);
    return () => window.clearTimeout(t);
  }, [settled, media.id, season, episode, reloadKey]);

  /*
   * Friends are told which server this is only once it has settled. Auto mode
   * tries several in its first seconds, and each of those, said aloud, made a
   * friend who is watching along jump to it and back: the sync flicker.
   */
  useEffect(() => {
    if (settled) onSourceChange?.(provider.id);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [provider.id, settled]);

  /*
   * And when the answers are already in and none of them is playable, there is
   * nothing left to wait for.
   */
  useEffect(() => {
    if (settled || playing || probing) return;
    const answers = Object.values(probes);
    if (!answers.length) return;
    if (answers.some((probe) => probe.status === 'ready')) return;
    setSettled(true);
  }, [settled, playing, probing, probes]);
  // A stream that died after settling leaves a blank frame: bring the screen back.
  useEffect(() => {
    if (!settled || provider.kind !== 'hls' || hasStarted) return;
    const t = window.setTimeout(() => setSettled(false), 4000);
    return () => window.clearTimeout(t);
  }, [settled, provider.kind, hasStarted]);

  /*
   * -- Sideways is full screen, on a phone --------------------------------------
   *
   * Turned sideways, the player is only the film: its bar, the panels under it and the
   * phone's own status and back / home bars all go (immersive.ts). Back, or
   * turning upright again, brings them back.
   *
   * Listened for, never polled: `(orientation: landscape)` changes once per turn.
   */
  const rootRef = useRef<HTMLDivElement>(null);
  const handheld = useMemo(() => isHandheld(), []);
  const [landscape, setLandscape] = useState<boolean>(
    () => typeof window !== 'undefined' && (window.matchMedia?.('(orientation: landscape)').matches ?? false),
  );
  useEffect(() => {
    const query = window.matchMedia?.('(orientation: landscape)');
    if (!query) return;
    const onTurn = () => setLandscape(query.matches);
    query.addEventListener('change', onTurn);
    return () => query.removeEventListener('change', onTurn);
  }, []);
  // Back while sideways: the bars come back without the phone having to be turned. Reset by turning upright.
  const [stepOut, setStepOut] = useState<boolean>(false);
  useEffect(() => {
    if (!landscape) setStepOut(false);
  }, [landscape]);
  const immersive = !mini && handheld && landscape && !stepOut;
  const immersiveRef = useRef<boolean>(false);
  immersiveRef.current = immersive;
  useEffect(() => {
    if (immersive) void enterImmersive(rootRef.current, false);
    else void exitImmersive();
  }, [immersive]);
  // Leaving the player always gives the phone its bars and rotation back.
  useEffect(() => () => void exitImmersive(), []);


  /*
   * -- Full screen, on a computer ---------------------------------------------
   *
   * Play goes straight to full screen (PingoTv asks for it inside the click),
   * because a source's own full-screen button often does nothing inside its
   * frame. Full screen is the whole page, not the frame, so PINGO's own bar can
   * sit over the film: back, the title, and the side panel - episodes, chat,
   * details - as a drawer. The bar slips away while the film plays and comes
   * back when the mouse goes near the top.
   */
  const [docFull, setDocFull] = useState<boolean>(
    () => typeof document !== 'undefined' && Boolean(document.fullscreenElement),
  );
  useEffect(() => {
    const onChange = () => setDocFull(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);
  const cinema = !mini && !handheld && (docFull || isTheater);
  const [panel, setPanel] = useState<PanelTab | null>(null);
  useEffect(() => {
    if (!cinema) setPanel(null);
  }, [cinema]);
  const togglePanel = useCallback((tab: PanelTab) => setPanel((open) => (open === tab ? null : tab)), []);
  const toggleFull = useCallback(() => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
      setIsTheater(false);
      return;
    }
    if (document.fullscreenEnabled) {
      void document.documentElement
        .requestFullscreen({ navigationUI: 'hide' } as FullscreenOptions)
        .catch(() => setIsTheater(true));
    } else setIsTheater((on) => !on);
  }, []);
  /*
   * The full-screen button in PINGO's own controls. On a phone it is the
   * sideways mode (the screen turns and the bars go, as if the phone had been
   * turned); out of it, the bars come back and the phone may turn upright.
   * On a computer it is the same full screen as the bar's button.
   */
  const fullscreenControl = useMemo(
    () =>
      handheld
        ? {
            on: immersive,
            toggle: () => {
              if (immersiveRef.current) {
                setStepOut(true);
                return;
              }
              setStepOut(false);
              void enterImmersive(rootRef.current, true);
            },
          }
        : { on: cinema, toggle: toggleFull },
    [handheld, immersive, cinema, toggleFull],
  );

  /*
   * Leaving the film leaves full screen too (the phone's sideways mode handles
   * its own). A beat later, and only if the player really went: React's dev
   * double-mount unmounts and remounts at once, and must not drop full screen.
   */
  const aliveRef = useRef<boolean>(false);
  useEffect(() => {
    aliveRef.current = true;
    return () => {
      aliveRef.current = false;
      if (mini) return;
      window.setTimeout(() => {
        if (!aliveRef.current && document.fullscreenElement === document.documentElement) {
          void document.exitFullscreen().catch(() => undefined);
        }
      }, 0);
    };
  }, [mini]);

  /*
   * The bar over a full-screen film, the way every player does it: the mouse
   * moves, the bar (and the cursor) appear; the mouse rests, they go.
   *
   * The catch is that the film is another site's frame, and a frame keeps the
   * mouse to itself - the page never hears it move. So while the bar is away
   * a clear sheet lies over the film to hear the first move; it lifts the
   * moment the bar is up, so clicks reach the film's own controls. When the
   * bar's time is up the sheet comes back for a breath first: any movement in
   * that moment keeps the bar, so it never blinks under a moving mouse.
   */
  const [bar, setBar] = useState<boolean>(true);
  const [listening, setListening] = useState<boolean>(false);
  const barTimer = useRef<number>(0);
  const quietTimer = useRef<number>(0);
  const wakeBar = useCallback(() => {
    setBar(true);
    setListening(false);
    window.clearTimeout(barTimer.current);
    window.clearTimeout(quietTimer.current);
    barTimer.current = window.setTimeout(() => {
      setListening(true);
      quietTimer.current = window.setTimeout(() => setBar(false), 350);
    }, 2600);
  }, []);
  useEffect(() => {
    if (!cinema) return;
    wakeBar();
    return () => {
      window.clearTimeout(barTimer.current);
      window.clearTimeout(quietTimer.current);
    };
  }, [cinema, wakeBar]);
  const barShown = bar || panel !== null;
  /*
   * PINGO's own player (a <video> it plays) hears the mouse itself and has its
   * own controls. The clear sheet that listens for a frame's mouse would lie
   * over them and eat the first click on the seek line, so it stays away.
   */
  const ownPlayer = provider.kind === 'hls' && Boolean(activeStream);

  // Full screen is the film only: the page under it must not scroll, or Windows draws its scroll arrows over the film.
  useEffect(() => {
    if (!cinema) return;
    const html = document.documentElement;
    const body = document.body;
    const before = [html.style.overflow, body.style.overflow];
    html.style.overflow = 'hidden';
    body.style.overflow = 'hidden';
    return () => {
      html.style.overflow = before[0] ?? '';
      body.style.overflow = before[1] ?? '';
    };
  }, [cinema]);

  /*
   * -- Back, the way a streaming app does it ----------------------------------
   *
   * Back used to close the film at once: one press of the Android back button,
   * or the browser's, and the whole thing was gone, full screen included. Now,
   * as on Netflix, JioHotstar and the rest:
   *
   *   full screen   back leaves full screen, the film keeps playing
   *   theater mode  back leaves theater mode
   *   otherwise     the first back says "Press back again to exit"; a second
   *                 one within 2.5 s closes the player
   *
   * In the Android app the back button is taken before it ever reaches history
   * (native/back-stack.ts). That matters: the film is often another site's page
   * in a frame, its own navigations join the tab's history, and `history.back()`
   * would go back inside the frame instead.
   *
   * In a browser, one extra history entry (same URL, marked `pingoPlayer`) sits
   * on top while the player is open, and its `popstate` runs the same rule.
   * Buttons that leave on purpose (close, mini player, trailer, another title)
   * take the extra entry off first, through `leave`.
   */
  const leavingRef = useRef<boolean>(false);
  const onCloseRef = useRef(onClose);
  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  /** `history.length` before the extra entry went on: everything above it is the guard and the frame's own steps. */
  const baseLengthRef = useRef<number>(0);

  /**
   * Leave on purpose: step back to the player's own entry, then do `then`.
   *
   * One `history.back()` is not enough: a framed site's navigations sit on top
   * of the guard, and back would only move inside the frame. So it steps over
   * all of them at once. If no `popstate` comes (nothing to step over), it goes
   * on after a moment anyway; if the step somehow left the film already, `then`
   * is not needed and is skipped.
   */
  const leave = useCallback((then: () => void) => {
    leavingRef.current = true;
    const steps = baseLengthRef.current > 0 ? window.history.length - baseLengthRef.current : 0;
    if (steps <= 0) {
      then();
      return;
    }
    let finished = false;
    const finish = () => {
      if (finished) return;
      finished = true;
      window.removeEventListener('popstate', finish);
      if (window.location.pathname.startsWith('/tv/watch')) then();
    };
    window.addEventListener('popstate', finish);
    window.history.go(-steps);
    window.setTimeout(finish, 600);
  }, []);

  useEffect(() => {
    if (mini) return;
    const onGuard = () => (window.history.state as { pingoPlayer?: boolean } | null)?.pingoPlayer === true;
    if (!onGuard()) baseLengthRef.current = window.history.length;
    const push = () => {
      if (!onGuard()) window.history.pushState({ ...((window.history.state as object | null) ?? {}), pingoPlayer: true }, '');
    };
    push();
    let armedUntil = 0;
    /** One back press. True: the player stays (and the guard goes back on top). */
    const stay = (): boolean => {
      // Sideways full screen: back gives the bars back first, the film keeps playing.
      if (immersiveRef.current) {
        setStepOut(true);
        return true;
      }
      if (document.fullscreenElement) {
        void document.exitFullscreen().catch(() => undefined);
        return true;
      }
      if (theaterRef.current) {
        setIsTheater(false);
        return true;
      }
      if (Date.now() < armedUntil) return false;
      armedUntil = Date.now() + 2500;
      notify(BACK_TO_EXIT, 2500);
      return true;
    };
    const onPop = () => {
      if (leavingRef.current || onGuard()) return;
      if (stay()) push();
      else {
        leavingRef.current = true;
        onCloseRef.current();
      }
    };
    window.addEventListener('popstate', onPop);
    // The Android back button: handled here, before it becomes history.back().
    const offNative = pushBackHandler(() => {
      if (leavingRef.current) return false;
      if (!stay()) leave(onCloseRef.current);
      return true;
    });
    return () => {
      window.removeEventListener('popstate', onPop);
      offNative();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [mini, notify]);

  /* Full screen on a phone turns sideways, and back again on the way out. */
  useEffect(() => {
    if (mini) return;
    const orientation = (typeof screen !== 'undefined' ? screen.orientation : undefined) as
      | (ScreenOrientation & { lock?: (o: string) => Promise<void> })
      | undefined;
    const onChange = () => {
      if (!orientation?.lock || !window.matchMedia('(pointer: coarse)').matches) return;
      if (document.fullscreenElement) void orientation.lock('landscape').catch(() => undefined);
      else orientation.unlock?.();
    };
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, [mini]);

  /* The source hint stays 9 s after the picture shows (or 20 s at most), then goes. */
  useEffect(() => {
    if (!hintOpen) return;
    const t = window.setTimeout(() => setHintOpen(false), settled ? 9000 : 20000);
    return () => window.clearTimeout(t);
  }, [hintOpen, settled]);

  useEffect(() => {
    setFrameLoaded(false);
    // A frame that never fires `load` must not hide the picture forever.
    const t = window.setTimeout(() => setFrameLoaded(true), 25000);
    return () => window.clearTimeout(t);
  }, [provider.id, season, episode, reloadKey]);

  /* The starting screen: the film's own picture and name, and a way on if it is slow. */
  const playerMeta = [
    (media.release_date || media.first_air_date || '').slice(0, 4),
    isTv ? `S${season} · E${episode}` : '',
    provider.isHindi ? 'Hindi' : '',
  ]
    .filter(Boolean)
    .join(' · ');
  const finding = (
    <TvFindingScreen
      compact={mini}
      slow={slow}
      title={title}
      meta={playerMeta}
      backdrop={media.backdrop_path ? getTmdbBackdropUrl(media.backdrop_path, 'w1280') : undefined}
      onNext={
        nextProvider
          ? () => {
              autoVisitedRef.current.add(nextProvider.id);
              selectSource(nextProvider.id, true);
            }
          : undefined
      }
    />
  );

  return (
    <div ref={rootRef} className={cn(mini ? 'relative h-full w-full bg-black' : 'fixed inset-0 z-[230] flex bg-black animate-fadeIn')}>
      {/* Main Player Box */}
      <div
        className={cn(
          'relative z-10 flex h-full w-full flex-col overflow-hidden bg-[#090a0f]',
        )}
      >
        {/* Player Header Bar */}
        <div className={cn('flex-wrap items-center gap-x-2 gap-y-2 border-b border-white/10 bg-[#12141c] px-3 py-2.5 sm:px-4', mini || immersive || cinema ? 'hidden' : 'flex')}>
          <div className="order-1 flex min-w-0 flex-1 items-center gap-2">
            <TvLogo markOnly className="shrink-0 [&_img]:h-7" />
            <div className="flex items-baseline gap-2 truncate">
              <h3 className="truncate text-sm font-bold text-white sm:text-base">{title}</h3>
              {isTv && (
                <span className="shrink-0 rounded bg-brand/20 border border-brand/40 px-2 py-0.5 text-xs font-semibold text-brand">
                  S{season} : E{episode}
                </span>
              )}
            </div>
          </div>

          <button
            type="button"
            aria-label="Close player"
            onClick={() => leave(onClose)}
            className="order-2 grid size-8 shrink-0 place-items-center rounded-full text-text-secondary hover:bg-white/10 hover:text-white transition-colors active:scale-95 sm:order-3"
          >
            <X className="size-5" />
          </button>

          {/* Right Action Tools */}
          <div className="order-3 flex w-full items-center justify-between gap-2 sm:order-2 sm:w-auto sm:justify-start">
            {/* Audio preference: decides which source wins the ranking */}
            <div className="flex items-center rounded-lg bg-white/5 p-0.5 ring-1 ring-white/10" role="group" aria-label="Preferred audio">
              {(['hi', 'en', 'any'] as const).map((pref) => (
                <button
                  key={pref}
                  type="button"
                  aria-pressed={audioPref === pref}
                  onClick={() => {
                    { requestedSource.current = null; setAudioPref(pref); };
                    try {
                      localStorage.setItem(AUDIO_PREF_KEY, pref);
                    } catch {
                      // Ignore
                    }
                  }}
                  className={cn(
                    'rounded-md px-2 py-0.5 text-[10px] font-bold uppercase transition-colors',
                    audioPref === pref ? 'bg-brand text-on-brand' : 'text-text-secondary hover:text-white',
                  )}
                  title={
                    pref === 'hi'
                      ? 'Prefer a source whose stream carries Hindi audio'
                      : pref === 'en'
                        ? 'Prefer English audio'
                        : 'Whatever answers fastest'
                  }
                >
                  {pref === 'hi' ? 'HI' : pref === 'en' ? 'EN' : 'ANY'}
                </button>
              ))}
            </div>

            {/* Auto-fallback toggle */}
            <button
              type="button"
              onClick={() => {
                const next = !autoFallback;
                setAutoFallback(next);
                if (!next) claimedRef.current = true;
              }}
              className={cn(
                'flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-semibold transition-all active:scale-95',
                autoFallback
                  ? 'bg-emerald-500/15 text-emerald-400 border border-emerald-500/30'
                  : 'bg-white/5 text-text-secondary border border-white/10',
              )}
              title={
                autoFallback
                  ? 'Tries the next source on its own when this one does not start'
                  : 'Stays on the source you picked'
              }
            >
              <Zap className="size-3.5 fill-current" />
              <span className="hidden sm:inline">Auto-Fallback: {autoFallback ? 'ON' : 'OFF'}</span>
            </button>

            {/* Next Source Button */}
            <button
              type="button"
              onClick={() => {
                const next = available[(providerIndex + 1) % available.length]!;
                judgeLeaving();
                claimedRef.current = true;
                selectSource(next.id, true);
                notify(`Switched to ${next.name}`);
              }}
              className="flex items-center gap-1.5 rounded-lg bg-brand/20 border border-brand/40 px-2.5 py-1 text-xs font-bold text-brand hover:bg-brand/30 transition-all active:scale-95 shadow-sm"
              title="Switch to next streaming source"
            >
              <SkipForward className="size-3.5" />
              <span><span className="sm:hidden">Next</span><span className="hidden sm:inline">Next Source ▸</span></span>
            </button>

            {/* Reload Stream */}
            <button
              type="button"
              onClick={handleReload}
              className="grid size-8 place-items-center rounded-full text-text-secondary hover:bg-white/10 hover:text-white transition-colors active:scale-95"
              title="Reload current stream"
            >
              <RefreshCw className="size-3.5" />
            </button>

            {/* Open Direct External Stream */}
            <a
              href={streamUrl}
              target="_blank"
              rel="noopener noreferrer"
              className="hidden size-8 place-items-center rounded-full sm:grid text-text-secondary hover:bg-white/10 hover:text-white transition-colors active:scale-95"
              title="Open stream in a new tab"
            >
              <ExternalLink className="size-3.5" />
            </a>

            {onOpenTrailer && (
              <button
                type="button"
                onClick={() => leave(() => onOpenTrailer(media))}
                className="hidden sm:flex items-center gap-1.5 rounded-lg bg-white/10 border border-white/20 px-2.5 py-1 text-xs font-medium text-white transition-colors hover:bg-white/20"
              >
                <Play className="size-3.5 fill-current text-brand" />
                <span>Trailer</span>
              </button>
            )}

            <button
              type="button"
              aria-label="Share"
              title="Share with a friend"
              onClick={() => setSharing(true)}
              className="grid size-8 place-items-center rounded-full text-text-secondary hover:bg-white/10 hover:text-white transition-colors active:scale-95"
            >
              <Send className="size-4" />
            </button>

            {onMinimize && (
              <button
                type="button"
                aria-label="Mini player"
                title="Keep watching in a small window"
                onClick={() => leave(() => onMinimize(season, episode))}
                className="grid size-8 place-items-center rounded-full text-text-secondary hover:bg-white/10 hover:text-white transition-colors active:scale-95"
              >
                <PictureInPicture2 className="size-4" />
              </button>
            )}

            <button
              type="button"
              aria-label="Full screen"
              title="Full screen"
              onClick={toggleFull}
              className="hidden size-8 place-items-center sm:grid rounded-full text-text-secondary hover:bg-white/10 hover:text-white transition-colors active:scale-95"
            >
              <Maximize2 className="size-4" />
            </button>

          </div>
        </div>

        <div className="flex min-h-0 flex-1 flex-col lg:flex-row">
          {/*
            * On a phone the player is exactly 16:9 and the panel takes whatever is left, scrolling inside
            * itself. Both used to be allowed to grow, so a tall episode list squeezed this column to
            * nothing and the frame, which has a height of its own, was painted over the list.
            */}
          <div className={cn('flex min-h-0 min-w-0 flex-col', mini || isTheater || immersive || cinema ? 'flex-1' : 'flex-none lg:flex-1')}>
            {/* Video Frame */}
            <div
              className={cn(
                'relative w-full bg-black',
                immersive || cinema ? 'h-full flex-1' : mini ? 'aspect-video flex-1 lg:aspect-auto' : 'aspect-video flex-none lg:aspect-auto lg:flex-1',
              )}
            >
              {/*
                No pop-ups over the picture. Source switches happen quietly; the
                one line still shown is the answer to a press of Back.
              */}
              {notification === BACK_TO_EXIT && !mini && (
                <div className="pointer-events-none absolute inset-x-0 bottom-6 z-30 flex justify-center animate-fadeIn">
                  <span className="rounded-full bg-black/70 px-4 py-2 text-[13px] font-medium text-white">{notification}</span>
                </div>
              )}

              {/* The fallback still moves on from a frame that never loads; it just does not announce it. */}

              {/* No source would play here: hand over the provider's own page */}
              {mini && showExternal && (
                <div className="absolute inset-0 z-40 grid place-items-center bg-black/90 px-4 text-center">
                  <p className="text-[12px] font-medium text-white/75">Won&apos;t play here. Open it full screen.</p>
                </div>
              )}
              {!mini && showExternal && (
                <div className="absolute inset-0 z-40 grid place-items-center bg-[#090a0f]/95 px-6">
                  <div className="max-w-md rounded-2xl border border-white/10 bg-[#12141c] p-6 text-center shadow-2xl">
                    <AlertCircle className="mx-auto size-6 text-amber-400" />
                    <h4 className="mt-3 text-base font-bold text-white">
                      {provider.name} won&apos;t play inside Pingo
                    </h4>
                    <p className="mt-1.5 text-xs leading-relaxed text-text-secondary">
                      This server refuses to be embedded, so the film cannot start here. It still
                      exists on {provider.name}. Open it there, in a new tab.
                    </p>
                    <div className="mt-4 flex flex-col gap-2">
                      <a
                        href={streamUrl}
                        target="_blank"
                        rel="noopener noreferrer"
                        className="flex items-center justify-center gap-2 rounded-lg bg-brand px-4 py-2 text-sm font-bold text-on-brand shadow-sm transition-transform active:scale-95"
                      >
                        <ExternalLink className="size-4" />
                        Open {provider.name}
                      </a>

                      {/*
                        The last resort, and a different kind of source.
                        Stremio's addons carry a much larger catalogue than any
                        of the embeds here, Torrentio alone answers for this
                        exact title, but their streams are torrents, which an
                        iframe cannot play. So the backup is a link out, keyed by
                        the IMDb id the details call now brings back.
                      */}
                      {media.imdb_id && (
                        <div className="flex gap-2">
                          <a
                            href={`https://web.stremio.com/#/detail/${mediaType}/${media.imdb_id}`}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-indigo-500/20 px-3 py-2 text-xs font-semibold text-indigo-200 ring-1 ring-indigo-400/30 transition-colors hover:bg-indigo-500/30"
                          >
                            <ExternalLink className="size-3.5" />
                            Open in Stremio
                          </a>
                          <a
                            href="https://nuvio.tv/"
                            target="_blank"
                            rel="noopener noreferrer"
                            className="flex flex-1 items-center justify-center gap-1.5 rounded-lg bg-white/5 px-3 py-2 text-xs font-semibold text-text-secondary ring-1 ring-white/10 transition-colors hover:text-white"
                          >
                            <ExternalLink className="size-3.5" />
                            Nuvio
                          </a>
                        </div>
                      )}
                      <div className="flex gap-2">
                        {nextProvider && (
                          <button
                            type="button"
                            onClick={() => {
                              autoVisitedRef.current.add(nextProvider.id);
                              selectSource(nextProvider.id, true);
                              setShowExternal(false);
                              notify(`Switched to ${nextProvider.name}`);
                            }}
                            className="flex-1 rounded-lg bg-white/10 px-3 py-1.5 text-xs font-semibold text-white transition-colors hover:bg-white/20"
                          >
                            Try {nextProvider.name}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setShowExternal(false)}
                          className="flex-1 rounded-lg bg-white/5 px-3 py-1.5 text-xs text-text-secondary transition-colors hover:text-white"
                        >
                          Dismiss
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              )}

              {provider.kind === 'hls' && !activeEmbed ? (
                <>
                  {activeStream ? (
                    <TvHlsPlayer
                      key={`${activeStream}-${reloadKey}`}
                      src={activeStream}
                      {...(menuDubs.length > 0 ? { dubs: menuDubs.map((d) => d.name), dubIndex: menuDubIndex, onDub: pickMenuDub } : {})}
                      {...(download ? { download } : {})}
                      {...(!mini ? { fullscreen: fullscreenControl } : {})}
                      {...(isTv
                        ? {
                            // The next episode's answer, ready before it is asked for: MovieBox when that is
                            // what is playing, and FrameXTV's servers either way (answers only, no pieces).
                            onNearEnd: () => {
                              if (provider.isHindi)
                                prewarmMovieBox(media.id, mediaType, season, episode + 1, {
                                  ...(media.original_language ? { originalLanguage: media.original_language } : {}),
                                });
                              prewarmResolvers(WARM_RESOLVERS.tv, mediaType, media.id, season, episode + 1);
                            },
                          }
                        : {})}
                      {...(isTv && !mini
                        ? {
                            onEnded: () => {
                              void nextEpisodeOf(media.id, season, episode).then((n) => n && setUpNext(n));
                            },
                          }
                        : {})}
                      format={localFormat ?? activeProbe?.format}
                      title={title}
                      subtitles={activeProbe?.subtitles ?? []}
                      entries={activeProbe?.entries ?? []}
                      entryIndex={entryIndex}
                      onEntryChange={setEntryIndex}
                      preferAudio={audioPref}
                      slot={mini ? null : trackSlot}
                      meta={playerMeta}
                      hideTitle={cinema}
                      {...(cinema ? { onActivity: wakeBar } : {})}
                      about={media.overview || undefined}
                      onFail={handleStreamFailure}
                      syncWith={syncWith}
                      onPlaying={() => {
                        playingRef.current = true;
                        setHasStarted(true);
                      }}
                    />
                  ) : null}
                  {upNext && !mini && (
                    <TvUpNext
                      next={upNext}
                      onPlay={() => {
                        const n = upNext;
                        setUpNext(null);
                        setSeason(n.season);
                        setEpisode(n.episode);
                      }}
                      onDismiss={() => {
                        resetChain();
                        setUpNext(null);
                      }}
                    />
                  )}

                  {/* The finding screen lasts until the film is actually moving. */}
                  {!settled && finding}
                </>
              ) : holdFrame ? (
                finding
              ) : (
                <>
                <iframe
                  key={`${provider.id}-${mediaType}-${media.id}-${season}-${episode}-${reloadKey}`}
                  src={activeEmbed ?? streamUrl}
                  title={`${title} Live Stream`}
                  allow="autoplay; encrypted-media; fullscreen; picture-in-picture; accelerometer; gyroscope"
                  allowFullScreen
                  referrerPolicy={provider.referrerPolicy ?? 'no-referrer'}
                  className="h-full w-full border-0"
                  onLoad={() => {
                    // Something answered and rendered. See the note in the grace
                    // timer: this is as close to "it works" as a cross-origin
                    // frame can get, and the fallback never overrides it.
                    loadedRef.current = true;
                    setFrameLoaded(true);
                  }}
                  onError={() => {
                    if (autoFallback && nextProvider && !autoVisitedRef.current.has(nextProvider.id)) {
                      autoVisitedRef.current.add(nextProvider.id);
                      selectSource(nextProvider.id, false);
                      notify(`${provider.name} failed, trying ${nextProvider.name}`, 3000);
                    }
                  }}
                />
                {!settled && finding}
                </>
              )}

              {cinema && (
                <CinemaBar
                  shown={barShown}
                  title={title}
                  {...(isTv ? { episodeLabel: `S${season} : E${episode}` } : {})}
                  panel={panel}
                  isTv={isTv}
                  onWake={wakeBar}
                  listening={(listening || !bar) && !panel && !ownPlayer}
                  onBack={() => leave(onClose)}
                  onPanel={togglePanel}
                  onShare={() => setSharing(true)}
                  {...(onMinimize ? { onMinimize: () => leave(() => onMinimize(season, episode)) } : {})}
                  onExitFull={toggleFull}
                />
              )}

              {/* The side panel, as a drawer over the full-screen film. */}
              {cinema && (
                <div
                  className={cn(
                    'absolute inset-y-0 right-0 z-40 flex w-[min(390px,100%)] flex-col border-l border-white/10 shadow-[-12px_0_40px_rgba(0,0,0,0.5)]',
                    'transition-transform duration-300 ease-[cubic-bezier(0.22,1,0.36,1)]',
                    panel ? 'translate-x-0' : 'pointer-events-none translate-x-full',
                  )}
                  aria-hidden={!panel}
                  {...(!panel ? { inert: true } : {})}
                >
                  <div className="flex h-[3.75rem] shrink-0 items-center justify-between border-b border-white/10 bg-[#0d0e14] px-4">
                    <span className="text-[15px] font-bold text-white">{title}</span>
                    <button
                      type="button"
                      aria-label="Close panel"
                      onClick={() => setPanel(null)}
                      className="grid size-8 place-items-center rounded-full text-white/70 transition hover:bg-white/10 hover:text-white"
                    >
                      <X className="size-4" />
                    </button>
                  </div>
                  {panel && (
                    <TvEpisodePanel
                      key={panel}
                      drawer
                      initialTab={panel}
                      media={media}
                      isTv={isTv}
                      season={season}
                      episode={episode}
                      onPick={(s, e) => {
                        resetChain();
                        setSeason(s);
                        setEpisode(e);
                      }}
                      onOpenMedia={(m) => leave(() => onOpenMedia?.(m))}
                      {...(alongId ? { alongId } : {})}
                    />
                  )}
                </div>
              )}

              {/* The small window has no source switch: it picks on its own, and full screen has the menu. */}


              {/* The corner of the picture: chat (full screen only), audio and subtitles (own player only), then the source. */}
              {!mini && (
                <div
                  className={cn(
                    'absolute z-30 flex items-start gap-2 transition-[opacity,right] duration-300',
                    cinema ? 'top-[4.5rem]' : 'top-3',
                    cinema && panel ? 'right-[calc(min(390px,100%)+0.75rem)]' : 'right-3',
                    cinema && !barShown && 'pointer-events-none opacity-0',
                  )}
                >
                  <div ref={setTrackSlot} className="contents" />
                <TvSourceMenu
                  items={visibleChips.map((p) => ({
                    id: p.id,
                    name: p.name,
                    status: probes[p.id]?.status,
                    badge: p.badge,
                  }))}
                  activeId={activeId}
                  autoMode={autoMode}
                  onAuto={handleAutoSource}
                  onPick={handleSelectProvider}
                  hiddenCount={hiddenCount}
                  showAll={showAllSources}
                  onToggleAll={() => setShowAllSources((current) => !current)}
                  openUrl={activeStream ?? activeEmbed ?? streamUrl}
                  openName={provider.name}
                />
                </div>
              )}
            </div>
          </div>

          {!isTheater && !mini && !immersive && !cinema && (
            <TvEpisodePanel
              media={media}
              isTv={isTv}
              season={season}
              episode={episode}
              onPick={(s, e) => {
                resetChain();
                setSeason(s);
                setEpisode(e);
              }}
              onOpenMedia={(m) => leave(() => onOpenMedia?.(m))}
              {...(alongId ? { alongId } : {})}
            />
          )}
        </div>
      </div>
      {sharing && <TvShareSheet media={media} onClose={() => setSharing(false)} />}
    </div>
  );
}

/**
 * PINGO's own bar over a full-screen film, Netflix-style: back and the title on
 * the left; episodes, chat, share, the small window and "leave full screen" on
 * the right. It fades away while the film plays. The frame swallows the mouse,
 * so a thin strip along the top stays ours to wake it.
 */
function CinemaBar({
  shown,
  title,
  episodeLabel,
  panel,
  isTv,
  onWake,
  listening,
  onBack,
  onPanel,
  onShare,
  onMinimize,
  onExitFull,
}: {
  shown: boolean;
  title: string;
  episodeLabel?: string;
  panel: PanelTab | null;
  isTv: boolean;
  onWake: () => void;
  /** The clear sheet over the film is down, hearing the mouse. */
  listening: boolean;
  onBack: () => void;
  onPanel: (tab: PanelTab) => void;
  onShare: () => void;
  onMinimize?: () => void;
  onExitFull: () => void;
}) {
  const key = (on: boolean) =>
    cn(
      'flex h-9 items-center gap-2 rounded-full px-3.5 text-[13px] font-semibold transition active:scale-95',
      on ? 'bg-white text-black' : 'bg-white/10 text-white hover:bg-white/20',
    );
  const icon = 'grid size-9 place-items-center rounded-full bg-white/10 text-white transition hover:bg-white/20 active:scale-95';
  return (
    <>
      {/*
        The clear sheet: hears the mouse the frame would keep to itself, and
        hides the cursor while the film plays undisturbed.
      */}
      {listening && (
        <div
          aria-hidden
          className={cn('absolute inset-0 z-20', !shown && 'cursor-none')}
          onMouseMove={onWake}
          onMouseDown={onWake}
          onWheel={onWake}
        />
      )}
      <div
        onMouseMove={onWake}
        className={cn(
          'absolute left-0 top-0 z-30 flex h-[3.75rem] items-center gap-3 bg-gradient-to-b from-black/85 via-black/55 to-transparent px-4',
          'transition-[opacity,transform,right] duration-300 ease-out',
          // Beside the drawer when it is open, so none of its buttons end up under it.
          panel ? 'right-[min(390px,100%)]' : 'right-0',
          shown ? 'translate-y-0 opacity-100' : 'pointer-events-none -translate-y-2 opacity-0',
        )}
      >
        <button type="button" aria-label="Back" title="Back" onClick={onBack} className={icon}>
          <ArrowLeft className="size-[18px]" />
        </button>
        <div className="flex min-w-0 flex-1 items-baseline gap-2">
          <h3 className="truncate text-[15px] font-bold text-white">{title}</h3>
          {episodeLabel && <span className="shrink-0 text-[13px] font-medium text-white/60">{episodeLabel}</span>}
        </div>
        <div className="flex shrink-0 items-center gap-2">
          <button type="button" onClick={() => onPanel(isTv ? 'episodes' : 'details')} className={key(panel === 'episodes' || panel === 'details' || panel === 'more')}>
            <ListVideo className="size-4" />
            <span className="hidden sm:inline">{isTv ? 'Episodes' : 'Details'}</span>
          </button>
          <button type="button" onClick={() => onPanel('chat')} className={key(panel === 'chat')}>
            <MessageCircle className="size-4" />
            <span className="hidden sm:inline">Chat</span>
          </button>
          <button type="button" aria-label="Share" title="Share with a friend" onClick={onShare} className={icon}>
            <Send className="size-4" />
          </button>
          {onMinimize && (
            <button type="button" aria-label="Mini player" title="Keep watching in a small window" onClick={onMinimize} className={icon}>
              <PictureInPicture2 className="size-4" />
            </button>
          )}
          <button type="button" aria-label="Leave full screen" title="Leave full screen" onClick={onExitFull} className={icon}>
            <Minimize2 className="size-4" />
          </button>
        </div>
      </div>
    </>
  );
}

export default TvStreamPlayer;
