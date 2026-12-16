import { useState } from 'react';

import { isDesktopApp } from '../../lib/desktop.js';
import { UpdateCard } from './UpdateCard.js';

/**
 * "A new version of PINGO for Windows", for an installed app that is behind.
 *
 * The Windows app is a window onto the live site, so most changes reach it on
 * their own. What does not is the shell itself (`desktop/`): the local MovieBox
 * proxy and the sign-in address live in the installer. When those change, the
 * site raises `DESKTOP_MIN` and every older install is asked, on every launch,
 * to get the new installer. "Not now" puts it off until the next launch.
 *
 * Installs before 1.1.0 publish no version at all (`preload.cjs` did not have
 * one), so a missing version counts as behind.
 */
const DESKTOP_MIN = '1.1.0';
const DOWNLOAD = 'https://download.pingochat.xyz/windows';

function installedVersion(): string | undefined {
  const shell = (window as unknown as { pingoDesktop?: { version?: unknown } }).pingoDesktop;
  return typeof shell?.version === 'string' ? shell.version : undefined;
}

/** True when `a` is an older dotted version than `b`. */
export function olderThan(a: string | undefined, b: string): boolean {
  if (!a) return true;
  const x = a.split('.').map((n) => Number.parseInt(n, 10) || 0);
  const y = b.split('.').map((n) => Number.parseInt(n, 10) || 0);
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const d = (x[i] ?? 0) - (y[i] ?? 0);
    if (d !== 0) return d < 0;
  }
  return false;
}

export function DesktopUpdateNotice() {
  const [closed, setClosed] = useState(false);
  if (closed || !isDesktopApp() || !olderThan(installedVersion(), DESKTOP_MIN)) return null;

  const download = () => {
    // A new window from the app opens in the browser (desktop/main.cjs), which downloads the installer.
    window.open(DOWNLOAD, '_blank', 'noopener');
  };

  return (
    <UpdateCard
      mode="sheet"
      version={DESKTOP_MIN}
      notes={[
        'PINGO has moved to a new server: this update keeps chats, calls and PINGO TV working',
        'Download the installer, run it, and PINGO reopens on the new version',
      ]}
      stage={{ kind: 'ready' }}
      inApp={false}
      onUpdate={download}
      onInstall={download}
      onAllow={download}
      onCancel={() => setClosed(true)}
      onLater={() => setClosed(true)}
      fallbackHref={DOWNLOAD}
    />
  );
}
