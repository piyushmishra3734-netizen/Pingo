/**
 * The pictures someone can wear instead of a photo, picked at sign-up or from
 * Edit profile.
 *
 * The files ship with the site under `/pfp/2/`, so choosing one uploads
 * nothing: the profile just stores its address. The address is absolute so it
 * also draws where the app is not the page (a push notification, another
 * client).
 *
 * Nobody is left without a face: someone who chooses nothing, and anyone
 * whose profile has no picture yet, is given one of these at random.
 *
 * The art is PINGO's own. A file never changes under its name, because
 * profiles point at it: a new picture gets a new name, and a new set of them
 * a new folder.
 *
 * `crew-01` and `crew-12` are never used: each was asked for on the live
 * domain before its deploy reached it, and the edge kept the page it got
 * instead (the year-long cache below applies to whatever answers). The
 * picture lives on as `crew-13`. Check a new file on the deploy's preview
 * address, or with a `?v=` on the live one, never the bare live address.
 * The first set (the files straight under `/pfp/`) is no longer
 * offered but stays served, so anyone who chose one keeps it.
 */

const ORIGIN = 'https://pingochat.xyz';

export const picUrl = (name: string) => `${ORIGIN}/pfp/2/${name}.webp`;

const many = (set: string, n: number, from = 1) => Array.from({ length: n }, (_, i) => picUrl(`${set}-${String(i + from).padStart(2, '0')}`));

/**
 * Every picture, as one reel. The files keep their set in their name, but the
 * reel does not show sets: the kinds are dealt in turn so a scroll never runs
 * through ten of one sort.
 */
function deal(...groups: string[][]): string[] {
  const out: string[] = [];
  for (let i = 0; groups.some((g) => i < g.length); i++) for (const g of groups) if (i < g.length) out.push(g[i]!);
  return out;
}

export const PICS: string[] = deal([picUrl('default'), ...many('crew', 10, 2), picUrl('crew-13')], many('vibes', 8), many('animals', 5), many('fantasy', 5));

/** Any one of them, for someone who has not chosen. */
export function randomPic(): string {
  return PICS[Math.floor(Math.random() * PICS.length)]!;
}

/** Whether a profile picture is one of these rather than an uploaded photo. */
export function isPresetPic(url: string | undefined): boolean {
  return !!url && /\/pfp\/(\d+\/)?[a-z]+(-\d+)?\.webp$/.test(url);
}
