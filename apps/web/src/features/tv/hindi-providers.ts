/**
 * Hindi sources, ranked by how much Hindi they actually carry.
 *
 * Measured on 16 Dec 2026 against four titles: 3 Idiots (20453), Dangal
 * (360814), Inception (27205) and Breaking Bad S5E16 (1396). "Hindi" means the
 * stream's own `audioTracks` named Hindi — not a guess from the title.
 *
 * The short version: FrameXTV is not the best Hindi source. MovieBox is, and it
 * is already wired through the local proxy. FrameXTV's `giant` is the only one
 * of its 24 providers that carried a Hindi track at all.
 */

export type HindiProviderKind = 'library' | 'resolver' | 'embed';

export interface HindiProvider {
  id: string;
  name: string;
  kind: HindiProviderKind;
  /** How many of the four test titles carried a Hindi audio track. */
  hindi: string;
  /** What it is, and what it is good at. */
  note: string;
}

export const HINDI_PROVIDERS: HindiProvider[] = [
  {
    id: 'moviebox',
    name: 'MovieBox',
    kind: 'library',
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
    hindi: '4/4 — same library',
    note:
      'A MovieBox front-end: same catalogue, same Hindi dubs, different player. Already wired. ' +
      'Useful as a second path when MovieBox\'s own player is empty for a title.',
  },
  {
    id: 'fx-giant',
    name: 'Giant (FrameXTV)',
    kind: 'resolver',
    hindi: '3/4',
    note:
      'The only one of FrameXTV\'s 24 providers that carried a Hindi audio track — 3 Idiots, ' +
      'Dangal and Inception did; Breaking Bad S5E16 did not. Already in the lineup as "Giant".',
  },
  {
    id: 'fx-bowler',
    name: 'Bowler (FrameXTV)',
    kind: 'resolver',
    hindi: '0/4',
    note: '12 streams across the four titles, none with a Hindi track. Multi-language, not Hindi.',
  },
  {
    id: 'fx-musketeer',
    name: 'Musketeer (FrameXTV)',
    kind: 'resolver',
    hindi: '0/4',
    note: '12 streams, no Hindi track.',
  },
  {
    id: 'fx-executioner',
    name: 'Executioner (FrameXTV)',
    kind: 'resolver',
    hindi: '0/4',
    note: '30 streams — the most of any provider — but none with a Hindi track.',
  },
  {
    id: 'fx-root-rider',
    name: 'Root Rider (FrameXTV)',
    kind: 'resolver',
    hindi: '0/4',
    note: '17 streams, no Hindi track.',
  },
  {
    id: 'fx-super-barbarian',
    name: 'Super Barbarian (FrameXTV)',
    kind: 'resolver',
    hindi: '0/4',
    note: '4 streams, no Hindi track.',
  },
  {
    id: 'fx-electro-dragon',
    name: 'Electro Dragon (FrameXTV)',
    kind: 'resolver',
    hindi: '0/4',
    note: '8 streams, no Hindi track.',
  },
  {
    id: 'fx-vidly',
    name: 'Vidly (FrameXTV)',
    kind: 'resolver',
    hindi: '0/4',
    note: '8 streams, no Hindi track.',
  },
  {
    id: 'fx-archer-queen',
    name: 'Archer Queen (FrameXTV)',
    kind: 'resolver',
    hindi: '0/3',
    note: '8 streams, no Hindi track.',
  },
  {
    id: 'fx-royal-champion',
    name: 'Royal Champion (FrameXTV)',
    kind: 'resolver',
    hindi: '0/3',
    note: '3 streams, no Hindi track.',
  },
  {
    id: 'fx-headhunter',
    name: 'Headhunter (FrameXTV)',
    kind: 'resolver',
    hindi: '0/2',
    note: '3 streams, no Hindi track; the provider itself reports "down".',
  },
];

/**
 * The rest of FrameXTV's lineup, for the record: every one of these answered
 * with no stream at all for the four test titles.
 */
export const HINDI_PROVIDERS_EMPTY = [
  'balloon',
  'sparky',
  'healer',
  'druid',
  'dragon_rider',
  'grand_warden',
  'monk',
  'skeleton_king',
  'vidnest',
  'inferno_dragon',
  'bandit',
  'bigdaddy',
  'velarium',
  'lavahound',
  'miner',
] as const;
