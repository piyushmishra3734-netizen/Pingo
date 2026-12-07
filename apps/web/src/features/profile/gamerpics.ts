/**
 * The pictures someone can wear instead of a photo, picked at sign-up or from
 * Edit profile.
 *
 * The files ship with the site under `/pfp/2/`, so choosing one uploads
 * nothing: the profile just stores its address. The address is absolute so it
 * also draws where the app is not the page (a push notification, another
 * client).
 *
 * Someone who chooses nothing is given `DEFAULT_PIC` when setup finishes.
 *
 * The art is PINGO's own. A file never changes under its name, because
 * profiles point at it: a new picture gets a new name, and a new set of them
 * a new folder. The first set (the files straight under `/pfp/`) is no longer
 * offered but stays served, so anyone who chose one keeps it.
 */

const ORIGIN = 'https://pingochat.xyz';

export const picUrl = (name: string) => `${ORIGIN}/pfp/2/${name}.webp`;

export const DEFAULT_PIC = picUrl('default');

export interface PicSet {
  id: string;
  label: string;
  pics: string[];
}

const many = (set: string, n: number) => Array.from({ length: n }, (_, i) => picUrl(`${set}-${String(i + 1).padStart(2, '0')}`));

export const PIC_SETS: PicSet[] = [
  { id: 'crew', label: 'Crew', pics: [DEFAULT_PIC, ...many('crew', 11)] },
  { id: 'vibes', label: 'Vibes', pics: many('vibes', 8) },
  { id: 'animals', label: 'Animals', pics: many('animals', 5) },
  { id: 'fantasy', label: 'Fantasy', pics: many('fantasy', 5) },
];

/** A credit line under the picker, if the art ever needs one. */
export const PIC_CREDIT = '';

/** Whether a profile picture is one of these rather than an uploaded photo. */
export function isPresetPic(url: string | undefined): boolean {
  return !!url && /\/pfp\/(\d+\/)?[a-z]+(-\d+)?\.webp$/.test(url);
}
