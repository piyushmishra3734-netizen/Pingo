import { useState } from 'react';

import { AnimatedEmoji } from './AnimatedEmoji.js';

/**
 * An empty direct chat, as Telegram does it: nothing said yet, so one big
 * animated emoji - a different one each time - and a tap sends it. Saying hi
 * becomes one tap, and the first message is a moving one.
 */

/**
 * Hellos only - a wave most of the time, as Telegram's greeting is, and now
 * and then another way of saying hi. Every one animated in Noto (checked by
 * verify:big-emoji). A face (😇, 😎) read as a reaction, not as "hi".
 */
export const GREETINGS = ['👋', '👋', '👋', '👋🏻', '👋🏽', '👋🏾', '🤗', '🤝', '🫶', '🙌', '✋', '🫂'];

export function Greeting({ name, onSend }: { name?: string; onSend: (emoji: string) => void }) {
  const [emoji] = useState(() => GREETINGS[Math.floor(Math.random() * GREETINGS.length)]!);
  return (
    <div className="mx-auto my-auto flex max-w-[260px] flex-col items-center gap-1 rounded-[28px] px-5 py-4 text-center lq-glass-water">
      <p className="text-[15px] font-semibold text-ink">No messages here yet</p>
      <p className="text-caption text-text-secondary">
        {name ? `Say hi to ${name}` : 'Say hi'}, or tap the greeting below.
      </p>
      <button
        type="button"
        onClick={() => onSend(emoji)}
        aria-label={`Send ${emoji}`}
        className="focus-ring mt-1 grid place-items-center rounded-3xl p-1 active:scale-[0.94]"
      >
        <AnimatedEmoji emoji={emoji} size={120} />
      </button>
    </div>
  );
}
