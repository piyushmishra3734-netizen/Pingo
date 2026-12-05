import { BellRing, X } from 'lucide-react';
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

  return (
    <div className="mx-3 mt-2 flex items-center gap-3 rounded-2xl bg-brand/10 px-3.5 py-3 ring-1 ring-brand/20 animate-fade-in">
      <span className="grid size-10 shrink-0 place-items-center rounded-full bg-brand text-white">
        <BellRing className="size-5" />
      </span>
      <div className="min-w-0 flex-1">
        <p className="text-[14px] font-semibold text-ink">Get notified of new messages</p>
        {blocked ? (
          <p className="text-[12.5px] leading-snug text-text-secondary">
            Notifications are blocked. Click the lock icon next to the address, then allow Notifications.
          </p>
        ) : (
          <button
            type="button"
            onClick={() => void push.ask()}
            className="mt-0.5 text-[13px] font-semibold text-brand underline-offset-2 hover:underline"
          >
            Turn on notifications ›
          </button>
        )}
      </div>
      <button
        type="button"
        aria-label="Not now"
        onClick={later}
        className="grid size-8 shrink-0 place-items-center rounded-full text-text-tertiary transition hover:bg-black/5 hover:text-ink"
      >
        <X className="size-4" />
      </button>
    </div>
  );
}
