import { storedUserId } from './stored-session.js';

/**
 * The joke setting: somebody who switched on `ghost_look` appears as a deleted
 * account to everyone else, wherever they are drawn - the chat list, a chat's
 * header, group members, stories, lives, search and the profile page.
 *
 * Nothing is deleted. Only what is drawn changes, and only for other people:
 * the person themselves always sees their real name and face.
 */
export const DELETED_NAME = 'Recently deleted';

/** A plain grey person on a lighter grey disc, as an image address. */
export const DELETED_FACE =
  'data:image/svg+xml;utf8,' +
  encodeURIComponent(
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96"><rect width="96" height="96" fill="#d9d9de"/><circle cx="48" cy="37" r="16" fill="#a5a5ac"/><path d="M14 96c0-20 15-31 34-31s34 11 34 31z" fill="#a5a5ac"/></svg>',
  );

/** Whether this row should look deleted to whoever is looking. */
export function looksDeleted(row: { id: string; ghost_look?: boolean | null }): boolean {
  return Boolean(row.ghost_look) && row.id !== storedUserId();
}

/** The row, as it should be drawn: a deleted account's name and face swapped in. */
export function ghostRow<T extends { id: string; display_name: string; avatar_url: string | null; ghost_look?: boolean | null }>(
  row: T,
): T {
  return looksDeleted(row) ? { ...row, display_name: DELETED_NAME, avatar_url: DELETED_FACE } : row;
}
