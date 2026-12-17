/**
 * Watching full screen: the app keeps quiet.
 *
 * A message toast (and its sound) over a film is the interruption people
 * complain about, and on a phone in full screen there was no way to answer it
 * without leaving the film anyway. While the player is full screen this is on:
 * message toasts and their sounds are held back, and the player's chat button
 * shows how many are waiting instead.
 */
let focused = false;
const listeners = new Set<() => void>();

export function setWatchFocus(on: boolean): void {
  if (focused === on) return;
  focused = on;
  for (const l of listeners) l();
}

export function watchFocusOn(): boolean {
  return focused;
}

export function onWatchFocus(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}
