import { bigEmoji } from './emoji.js';

/**
 * Which big-emoji messages have already played, on this device.
 *
 * WhatsApp's rule: a big emoji plays the first time you see it, and never
 * again by itself - not when you reopen the chat, not when you scroll back.
 * So the ids of the ones that played are kept, newest last, and capped: only
 * the newest two in a thread are ever candidates, so a few hundred ids is far
 * more history than the rule can ask about.
 */

const KEY = 'pingo:emoji-seen';
const CAP = 400;

let ids: string[] | undefined;

function load(): string[] {
  if (ids) return ids;
  try {
    const raw = localStorage.getItem(KEY);
    ids = raw ? (JSON.parse(raw) as string[]).filter((id) => typeof id === 'string') : [];
  } catch {
    ids = [];
  }
  return ids;
}

export function emojiSeen(messageId: string): boolean {
  return load().includes(messageId);
}

export function markEmojiSeen(messageId: string): void {
  const list = load();
  if (list.includes(messageId)) return;
  list.push(messageId);
  if (list.length > CAP) list.splice(0, list.length - CAP);
  try {
    localStorage.setItem(KEY, JSON.stringify(list));
  } catch {
    // Private mode or full: it will simply play once more next time.
  }
}

/** How many of the newest big emoji in a thread may play. */
export const LIVE_EMOJI = 2;

/**
 * The newest `LIVE_EMOJI` big-emoji messages of a thread, by id - the only ones
 * that may play by themselves. Mirrors the bubble's own test for "big": not
 * deleted, no reply quote, no attachment, and nothing but one to three emoji.
 */
export function newestBigEmoji(
  messages: readonly { id: string; body: string; deleted?: boolean; replyToId?: string; attachments: readonly unknown[] }[],
): Set<string> {
  const ids = new Set<string>();
  for (let i = messages.length - 1; i >= 0 && ids.size < LIVE_EMOJI; i -= 1) {
    const message = messages[i]!;
    if (message.deleted || message.replyToId || message.attachments.length > 0) continue;
    if (bigEmoji(message.body)) ids.add(message.id);
  }
  return ids;
}
