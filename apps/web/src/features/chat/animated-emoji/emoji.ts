import { NOTO_ANIMATED } from './noto-codes.js';

/**
 * Big, moving emoji: what a message made of nothing but emoji turns into.
 *
 * ## The rule, as WhatsApp and Telegram draw it
 *
 * One to three emoji and nothing else - no letters, no spaces between words, no
 * link - and the bubble goes away and the emoji are drawn large. Four or more is
 * a sentence written in emoji and stays text, because three big ones already
 * fill a phone's width.
 *
 * Each emoji that Noto animates plays; one that it does not is still drawn at
 * the same size, as the system glyph, so a message never comes out half large.
 */

/** At most this many emoji make a "big emoji" message. */
export const MAX_BIG_EMOJI = 3;

/*
 * A grapheme that is an emoji: it holds a pictograph or a flag letter, and
 * nothing but emoji parts. Plain digits and `#` are emoji components too, which
 * is why one of the first two is required - otherwise "1" would count.
 */
const EMOJI_PARTS = /^(?:\p{Extended_Pictographic}|\p{Emoji_Component}|\p{Emoji_Modifier}|‍|️|⃣)+$/u;
const HAS_PICTURE = /\p{Extended_Pictographic}|\p{Regional_Indicator}/u;

let segmenter: Intl.Segmenter | null | undefined;

/** Grapheme splitting. Missing on old WebViews, where emoji simply stay text. */
function graphemes(text: string): string[] | undefined {
  if (segmenter === undefined) {
    segmenter = typeof Intl !== 'undefined' && 'Segmenter' in Intl ? new Intl.Segmenter(undefined, { granularity: 'grapheme' }) : null;
  }
  if (!segmenter) return undefined;
  return Array.from(segmenter.segment(text), (part) => part.segment);
}

/**
 * The emoji in a message that is only emoji, or `undefined` for anything else.
 *
 * Whitespace between them is allowed ("😂 😂") and dropped.
 */
export function bigEmoji(body: string): string[] | undefined {
  const text = body.trim();
  // Cheap exits first: this runs for every bubble on screen.
  if (!text || text.length > 64 || !HAS_PICTURE.test(text)) return undefined;
  const parts = graphemes(text)?.filter((part) => part.trim() !== '');
  if (!parts || parts.length === 0 || parts.length > MAX_BIG_EMOJI) return undefined;
  for (const part of parts) {
    if (!EMOJI_PARTS.test(part) || !HAS_PICTURE.test(part)) return undefined;
  }
  return parts;
}

/** Noto's file name for an emoji: lowercase hex code points, `_`-joined, without U+FE0F. */
export function notoCode(emoji: string): string {
  return Array.from(emoji)
    .map((char) => char.codePointAt(0)!)
    .filter((point) => point !== 0xfe0f)
    .map((point) => point.toString(16).padStart(4, '0'))
    .join('_');
}

/** Where Noto's animation for this emoji lives, when it has one. */
export function animationUrl(emoji: string): string | undefined {
  const code = notoCode(emoji);
  return NOTO_ANIMATED.has(code) ? `https://fonts.gstatic.com/s/e/notoemoji/latest/${code}/lottie.json` : undefined;
}

/**
 * The emoji that make it rain, as Instagram does it: sent on their own, they
 * fall down the whole conversation once. Kept to the ones that are a feeling
 * worth the screen - love, laughing, a celebration - rather than every emoji,
 * because a chat where every 👍 sets the screen off is a chat people mute.
 */
const RAIN = new Set(
  ['❤️', '😍', '🥰', '😘', '💖', '💕', '😂', '🤣', '🔥', '🎉', '🥳', '🎂', '💯', '✨', '😭', '🌸', '⭐'].map(notoCode),
);

/** The emoji to rain, for a message that is exactly one of the chosen few. */
export function rainEmoji(body: string): string | undefined {
  const parts = bigEmoji(body);
  if (!parts || parts.length !== 1) return undefined;
  const emoji = parts[0]!;
  return RAIN.has(notoCode(emoji)) ? emoji : undefined;
}
