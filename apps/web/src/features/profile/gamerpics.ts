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
 * Art: DiceBear styles (dicebear.com) on PINGO gradients. Bots by Pablo
 * Stanley (free for commercial use); Crew by Ashley Seo, Heroes by Lisa
 * Wischofsky and Mood by Davis Uche (CC BY 4.0, credited under the picker);
 * Sketch by Zoish (CC0). Files are `<set>-NN.webp` in `apps/web/public/pfp/`.
 * A file never changes under its name, because profiles point at it.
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
export const PIC_CREDIT = 'Art from DiceBear by Pablo Stanley, Ashley Seo, Lisa Wischofsky, Zoish and Davis Uche (CC BY 4.0 where noted).';

/** Whether a profile picture is one of these rather than an uploaded photo. */
export function isPresetPic(url: string | undefined): boolean {
  return !!url && /\/pfp\/[a-z]+(-\d+)?\.webp$/.test(url);
}
