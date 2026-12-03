/**
 * PINGO for Windows (`desktop/main.cjs`) is an Electron window onto the live
 * site. Two things a browser tab gets for free are missing there, and this is
 * where the web app makes up for them.
 */

/** The Windows app, as opposed to a browser tab or the Android shell. */
export function isDesktopApp(): boolean {
  return typeof navigator !== 'undefined' && /\bElectron\//.test(navigator.userAgent);
}

/** Not being looked at: minimised, behind another window, or on another tab. */
export function windowAway(): boolean {
  return typeof document !== 'undefined' && (document.hidden || !document.hasFocus());
}

/**
 * A Windows notification for a message.
 *
 * In a browser the server's FCM push does this, through the service worker.
 * Electron has no push service - `getToken` never gets a token there - so on
 * the desktop app nothing arrived at all. While it is running (open, behind
 * other windows or minimised) the app already receives every message over
 * Realtime, so it raises the notification itself. Electron hands `Notification`
 * to Windows, which shows it as a normal toast under "PINGO".
 *
 * One per conversation (`tag`): a burst replaces itself instead of stacking.
 */
export function notifyDesktop(note: { conversationId: string; title: string; body: string; icon?: string }, open: () => void): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  try {
    const shown = new Notification(note.title, {
      body: note.body,
      icon: note.icon || '/pingo-icon.png',
      tag: `pingo-${note.conversationId}`,
    });
    shown.onclick = () => {
      window.focus();
      open();
      shown.close();
    };
  } catch {
    // A refused or unsupported notification is no reason to lose the message: the toast and the list still have it.
  }
}
