/**
 * The pictures someone can wear instead of a photo, picked at sign-up or from
 * Edit profile.
 *
 * The files ship with the site under `/pfp/`, so choosing one uploads nothing:
 * the profile just stores its address. The address is absolute so it also
 * draws where the app is not the page (a push notification, another client).
 *
 * Someone who chooses nothing is given `DEFAULT_PIC` when setup finishes.
 *
 * The pictures are our own art: square, at least 512 px, saved as
 * `<set>-NN.webp` (and `default.webp`) in `apps/web/public/pfp/`. A file never
 * changes under its name, because people's profiles point at it; a new
 * picture gets a new name.
 */

const ORIGIN = 'https://pingochat.xyz';

export const picUrl = (name: string) => `${ORIGIN}/pfp/${name}.webp`;

export const DEFAULT_PIC = picUrl('default');

export interface PicSet {
  id: string;
  label: string;
  pics: string[];
}

const ten = (set: string) => Array.from({ length: 10 }, (_, i) => picUrl(`${set}-${String(i + 1).padStart(2, '0')}`));

export const PIC_SETS: PicSet[] = [
  { id: 'bots', label: 'Bots', pics: [DEFAULT_PIC, ...ten('bots')] },
  { id: 'crew', label: 'Crew', pics: ten('crew') },
  { id: 'heroes', label: 'Heroes', pics: ten('heroes') },
  { id: 'sketch', label: 'Sketch', pics: ten('sketch') },
  { id: 'mood', label: 'Mood', pics: ten('mood') },
];

/** A credit line under the picker, if the art ever needs one. */
export const PIC_CREDIT = '';

/** Whether a profile picture is one of these rather than an uploaded photo. */
export function isPresetPic(url: string | undefined): boolean {
  return !!url && /\/pfp\/[a-z]+(-\d+)?\.webp$/.test(url);
}
