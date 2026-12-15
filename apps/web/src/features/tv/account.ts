/*
 * One phone, several accounts: what PINGO TV keeps on the phone about a
 * viewer (history, taste, hidden titles, impressions) is kept per account.
 * It was kept under one shared name, so a second account signed in on the
 * same phone inherited the first one's Continue Watching and feed.
 *
 * The account is read from the session as it sits on disk (`client.ts` names
 * it 'pingo.auth.session'); a module that holds a copy in memory registers
 * with `onAccountChange` and reloads when `checkAccount` sees another one.
 */

function readAccount(): string {
  try {
    const raw = localStorage.getItem('pingo.auth.session');
    const id = raw ? (JSON.parse(raw) as { user?: { id?: unknown } }).user?.id : undefined;
    return typeof id === 'string' ? id : '';
  } catch {
    return '';
  }
}

let current = readAccount();
const hooks: Array<() => void> = [];

/** `pingo:tv-history:v1` → `pingo:tv-history:v1:<user id>` (or `:guest` signed out). */
export const scoped = (base: string) => `${base}:${current || 'guest'}`;

/**
 * The old shared copy becomes the first signed-in account's, once, and is
 * removed: that is whose viewing it almost always was, and no later account
 * can inherit it.
 */
export function adoptShared(base: string) {
  if (!current) return;
  try {
    const old = localStorage.getItem(base);
    if (old === null) return;
    if (localStorage.getItem(scoped(base)) === null) localStorage.setItem(scoped(base), old);
    localStorage.removeItem(base);
  } catch {
    /* storage unavailable */
  }
}

export function onAccountChange(fn: () => void) {
  hooks.push(fn);
}

/** Cheap (one storage read): call it where a viewer's data is about to be used or written. */
export function checkAccount(): string {
  const next = readAccount();
  if (next !== current) {
    current = next;
    hooks.forEach((fn) => fn());
  }
  return current;
}
