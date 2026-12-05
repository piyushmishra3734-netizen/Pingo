import { BellOff, ChevronRight, X } from 'lucide-react';
import { useState } from 'react';

import { isNative } from '../native/shell.js';
import { usePushPermission } from './usePushPermission.js';

const LATER_KEY = 'pingo:desktop-notify-later';
const LATER_MS = 3 * 24 * 60 * 60 * 1000;

function snoozed(): boolean {
  try {
    const at = Number(localStorage.getItem(LATER_KEY) ?? 0);
    return Date.now() - at < LATER_MS;
  } catch {
    return false;
  }
}

/**
 * "Get notified of new messages" at the top of the chat list, the way
 * WhatsApp Web asks: in a browser, until notifications are on.
 *
 * A browser only raises its permission dialog from a click, so PINGO cannot
 * simply ask on load - this is the click. Once allowed, messages arrive as
 * Windows' own notifications (pushed while PINGO is closed, raised by the page
 * while it is open in another tab or behind another window).
 *
 * Blocked earlier: the browser will not ask again, so it says where the switch
 * is instead. The cross hides it for three days.
 */
export function DesktopNotifyBanner() {
  const push = usePushPermission();
  const [hidden, setHidden] = useState(snoozed);

  if (isNative() || hidden) return null;
  if (push.state !== 'ask' && push.state !== 'blocked') return null;

  const later = () => {
    try {
      localStorage.setItem(LATER_KEY, String(Date.now()));
    } catch {
      /* hidden for this visit only */
    }
    setHidden(true);
  };

  const blocked = push.state === 'blocked';

  /*
   * Drawn as one more row of the list - same face size, same type, the same
   * hairline under the text - rather than a coloured card, so it reads as part
   * of the app instead of an ad stuck on top of it.
   */
  return (
    <div className="flex w-full items-center gap-3 px-3">
      <span className="grid size-[62px] shrink-0 place-items-center rounded-full bg-ink/[0.06] text-text-secondary">
        <BellOff className="size-6" strokeWidth={1.75} />
      </span>
      <div className="flex min-w-0 flex-1 items-center gap-2 self-stretch border-b border-line py-3">
        <button
          type="button"
          disabled={blocked}
          onClick={() => void push.ask()}
          className="flex min-w-0 flex-1 items-center gap-1 text-left disabled:cursor-default"
        >
          <span className="min-w-0 flex-1">
            <span className="block truncate text-body font-semibold text-ink">Turn on notifications</span>
            <span className="block text-caption leading-snug text-text-secondary">
              {blocked
                ? 'Blocked. Allow from the lock icon in the address bar.'
                : 'Get notified of new messages.'}
            </span>
          </span>
          {!blocked && <ChevronRight className="size-4 shrink-0 text-text-tertiary" />}
        </button>
        <button
          type="button"
          aria-label="Not now"
          onClick={later}
          className="grid size-7 shrink-0 place-items-center rounded-full text-text-tertiary transition-colors hover:bg-surface-sunken hover:text-text-secondary"
        >
          <X className="size-3.5" />
        </button>
      </div>
    </div>
  );
}
