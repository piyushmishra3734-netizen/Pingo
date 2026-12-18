/**
 * Resolver APIs like FrameXTV, and how much Hindi they actually carry.
 *
 * Measured on 16 Dec 2026. "Hindi" means the stream's own audio tracks named
 * Hindi — not a guess from the title, and not the API's `audioTracks` alone:
 * chorus's Inception lists Hindi there while the stream is English-only. The
 * test titles were 3 Idiots (20453), Dangal (360814), Inception (27205) and
 * Breaking Bad S5E16 (1396).
 *
 * The short version: FrameXTV is the only public resolver of this shape that
 * still answers. Its provider list changed in Dec 2026; of the new providers
 * only `chorus` carried a Hindi track (Breaking Bad S5E16). The better Hindi
 * sources are libraries, not resolvers: MovieBox and NetMirror, both already
 * wired.
 */

export type HindiSourceKind = 'library' | 'resolver' | 'embed';
export type HindiSourceStatus = 'live' | 'dead' | 'blocked';

export interface HindiSource {
  id: string;
  name: string;
  kind: HindiSourceKind;
  status: HindiSourceStatus;
  /** How many of the four test titles carried a Hindi audio track. */
  hindi: string;
  /** What it is, and what it is good at. */
  note: string;
}

export const HINDI_SOURCES: HindiSource[] = [
  {
    id: 'moviebox',
    name: 'MovieBox',
    kind: 'library',
    status: 'live',
    hindi: '4/4 — official dubs',
    note:
      'The best Hindi source here. It carries the dub as its own title — "3 Idiots [Hindi]", ' +
      '"Dangal [Hindi]", "Breaking Bad [Hindi] S5", "Panchayat [Hindi] S1-S5" — so the audio is ' +
      'the dub, not a track that may or may not exist. Already wired through the local proxy ' +
      '(Electron, Android, iOS).',
  },
  {
    id: 'netmirror',
    name: 'NetMirror',
    kind: 'library',
    status: 'live',
    hindi: '4/4 — same library',
    note:
      'A MovieBox front-end: same catalogue, same Hindi dubs, different player. Already wired. ' +
      'Useful as a second path when MovieBox\'s own player is empty for a title.',
  },
  {
    id: 'framextv',
    name: 'FrameXTV',
    kind: 'resolver',
    status: 'live',
    hindi: '2/7 — chorus, polaris (some titles)',
    note:
      'The only public resolver of this shape that still answers. Its provider list changed in ' +
      'Dec 2026: the old giant/bowler are gone; the new ones are vega, cobalt, echo, polaris, ' +
      'sirius, aether and chorus. Only chorus and polaris carried Hindi: chorus on Breaking Bad ' +
      'S5E16 (hin+eng), polaris on Inception and Dangal (a separate Hindi audio rendition). ' +
      'Inception\'s chorus stream is English-only even though the API lists Hindi. The API\'s ' +
      'audioTracks is not reliable — the stream\'s PMT and the master playlist\'s audio ' +
      'renditions are. The API moved to edge1/edge2.framextv.app; the embed page ' +
      '(framextv.app/embed/...) calls it and gets direct HLS streams. The API and its playlists ' +
      'are origin-gated, so they go through the pingo-tv worker (/fx).',
  },
  {
    id: 'vidsrc',
    name: 'VidSrc family',
    kind: 'resolver',
    status: 'dead',
    hindi: '—',
    note:
      'vidsrc.xyz / .to / .me / .in / .pro / .cc / .net / .pm / .io / .buzz / .live / .ru / .su ' +
      'and 2embed.cc: the whole family is unreachable from this region (connect timeouts, not ' +
      'bad paths). Do not re-add.',
  },
  {
    id: 'superembed',
    name: 'SuperEmbed',
    kind: 'embed',
    status: 'blocked',
    hindi: '—',
    note: 'Embed page, not a resolver; the API host does not answer from here.',
  },
  {
    id: 'videasy',
    name: 'Videasy',
    kind: 'embed',
    status: 'blocked',
    hindi: '—',
    note: '403 without a Referer, 200 with one, then a black frame. Tried and removed.',
  },
  {
    id: 'vidlink',
    name: 'VidLink',
    kind: 'embed',
    status: 'dead',
    hindi: '—',
    note: 'Page loads, spinner runs forever, stream never resolves.',
  },
  {
    id: 'vidfast',
    name: 'VidFast',
    kind: 'embed',
    status: 'live',
    hindi: 'multi-audio server, not a Hindi track',
    note:
      'Plays on its own in seconds and has a "Multiple audio" server — the nearest thing to ' +
      'Hindi audio among the embeds. Already in the lineup.',
  },
  {
    id: 'autoembed',
    name: 'AutoEmbed',
    kind: 'embed',
    status: 'live',
    hindi: '—',
    note: 'Movies and TV, but needs one click on its poster. Already in the lineup.',
  },
  {
    id: 'nontongo',
    name: 'NontonGo',
    kind: 'embed',
    status: 'live',
    hindi: '—',
    note: 'Its own CDN, sends X-Frame-Options: ALLOWALL. Already in the lineup.',
  },
  {
    id: 'vidrock',
    name: 'VidRock',
    kind: 'embed',
    status: 'live',
    hindi: '—',
    note: 'Movies only; a TV episode sat on "Loading..." past 20s. Already in the lineup.',
  },
  {
    id: 'embedmaster',
    name: 'EmbedMaster',
    kind: 'embed',
    status: 'live',
    hindi: '—',
    note: '10+ HLS servers behind one embed, accepts a TMDB id. Already in the lineup.',
  },
  {
    id: 'embedwave',
    name: 'EmbedWave',
    kind: 'embed',
    status: 'live',
    hindi: '—',
    note: 'No ads. Already in the lineup.',
  },
];
