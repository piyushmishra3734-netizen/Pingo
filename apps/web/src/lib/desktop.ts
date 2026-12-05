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

/** The scope Firebase's push worker is registered under (see web-push.ts). */
const PUSH_SCOPE = '/firebase-cloud-messaging-push-scope';

async function pushWorker(): Promise<ServiceWorkerRegistration | undefined> {
  try {
    if (!('serviceWorker' in navigator)) return undefined;
    return (await navigator.serviceWorker.getRegistration(PUSH_SCOPE)) ?? undefined;
  } catch {
    return undefined;
  }
}

/**
 * A system notification for a message - Windows' own toast, under the browser
 * or the PINGO app, like any other app's.
 *
 * ## Why the page does it, and not only the push
 *
 * The server's push reaches the browser's push worker, but Firebase hands it to
 * the page instead whenever a PINGO tab is *visible* - and a tab can be visible
 * while the person is working in another window, or on another screen. Nothing
 * was shown then. The page already receives every message over Realtime, so
 * whenever it is not being looked at it raises the notification itself.
 *
 * ## One notification per message, one per chat
 *
 * Drawn through the push worker's registration when there is one, so it is the
 * same kind of notification the push draws: the same `chat:<id>` tag (a burst
 * from one chat replaces itself, as on WhatsApp), the same click handling, and
 * the push worker can see it - each side skips a message the other already
 * showed. Electron and a browser without the worker get a plain `Notification`.
 */
export function notifyDesktop(
  note: { conversationId: string; messageId?: string; title: string; body: string; icon?: string },
  open: () => void,
): void {
  if (typeof Notification === 'undefined' || Notification.permission !== 'granted') return;
  const tag = `chat:${note.conversationId}`;
  const options: NotificationOptions & { renotify?: boolean } = {
    body: note.body,
    icon: note.icon || '/pingo-icon.png',
    badge: '/pingo-favicon-32.png',
    tag,
    renotify: true,
    data: { subjectId: note.conversationId, messageId: note.messageId ?? '', kind: 'message', fromPage: 1 },
  };
  const plain = () => {
    try {
      const shown = new Notification(note.title, options);
      shown.onclick = () => {
        window.focus();
        open();
        shown.close();
      };
    } catch {
      // Refused or unsupported: the toast, the tab title and the list still have it.
    }
  };
  if (isDesktopApp()) {
    plain();
    return;
  }
  void pushWorker().then(async (registration) => {
    if (!registration) {
      plain();
      return;
    }
    try {
      if (note.messageId) {
        const already = await registration.getNotifications({ tag });
        if (already.some((n) => (n.data as { messageId?: string } | null)?.messageId === note.messageId)) return;
      }
      await registration.showNotification(note.title, options);
    } catch {
      plain();
    }
  });
}

/** Takes a chat's notification down once it has been read here (as WhatsApp does). */
export function clearChatNotifications(conversationId: string): void {
  void pushWorker().then(async (registration) => {
    if (!registration) return;
    try {
      for (const n of await registration.getNotifications({ tag: `chat:${conversationId}` })) n.close();
    } catch {
      /* nothing to take down */
    }
  });
}
