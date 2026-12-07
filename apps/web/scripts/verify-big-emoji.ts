/**
 * Big emoji and emoji rain, the parts with a right answer: which messages are
 * "only emoji", which Noto file an emoji maps to, and which ones make it rain.
 *
 *   pnpm verify:big-emoji   (from the repo root)
 */
import assert from 'node:assert/strict';

const { bigEmoji, notoCode, animatedCode, rainEmoji, MAX_BIG_EMOJI } = await import(
  '../src/features/chat/animated-emoji/emoji.js'
);
const { ourUrl, googleUrl, PACK_COUNT } = await import('../src/features/chat/animated-emoji/pack.js');

let checks = 0;
const check = (name: string, run: () => void) => {
  run();
  checks += 1;
  console.log('PASS ', name);
};

check('one to three emoji, and nothing else, are big', () => {
  assert.deepEqual(bigEmoji('😂'), ['😂']);
  assert.deepEqual(bigEmoji('  😂😂 '), ['😂', '😂']);
  assert.deepEqual(bigEmoji('😂 ❤️ 🔥'), ['😂', '❤️', '🔥']);
  assert.equal(MAX_BIG_EMOJI, 3);
  assert.equal(bigEmoji('😂😂😂😂'), undefined);
});

check('anything that is not an emoji keeps it text', () => {
  assert.equal(bigEmoji('ok 👍'), undefined);
  assert.equal(bigEmoji('haha😂'), undefined);
  assert.equal(bigEmoji('1'), undefined);
  assert.equal(bigEmoji('#'), undefined);
  assert.equal(bigEmoji(''), undefined);
  assert.equal(bigEmoji('   '), undefined);
  assert.equal(bigEmoji('https://x.com'), undefined);
});

check('one emoji is one grapheme: skin tones, ZWJ sequences and flags', () => {
  assert.deepEqual(bigEmoji('👍🏽'), ['👍🏽']);
  assert.deepEqual(bigEmoji('❤️‍🔥'), ['❤️‍🔥']);
  assert.deepEqual(bigEmoji('👨‍👩‍👧'), ['👨‍👩‍👧']);
  assert.deepEqual(bigEmoji('🇮🇳'), ['🇮🇳']);
});

check("Noto's file names: hex, underscores, no U+FE0F", () => {
  assert.equal(notoCode('😂'), '1f602');
  assert.equal(notoCode('❤️'), '2764');
  assert.equal(notoCode('👍🏽'), '1f44d_1f3fd');
  assert.equal(notoCode('❤️‍🔥'), '2764_200d_1f525');
});

check('the common ones are animated; one Noto does not animate is not asked for', () => {
  for (const emoji of ['😂', '❤️', '🔥', '😭', '🥺', '👍', '🙏', '😍', '👍🏽', '❤️‍🔥']) {
    assert.ok(animatedCode(emoji), `${emoji} should be animated`);
  }
  assert.equal(animatedCode('🇮🇳'), undefined);
  assert.equal(PACK_COUNT, 846);
  // The picker's Animated row and its preview: every one has to move, or it is a static emoji on a showcase.
  for (const emoji of '😂 ❤️ 😍 🔥 🥳 😭 🥺 🙏 👍 😘 🤣 😎 🥰 😱 🤯 💯 🎉 😡 🤔 🙈 👻 💀 🤡 ✨'.split(' ')) {
    assert.ok(animatedCode(emoji), `${emoji} is in the Animated row but has no animation`);
  }
});

check('ours first (R2), Google as the fallback, same file name in both', () => {
  assert.equal(ourUrl('1f602'), 'https://pingo-emoji.dubesminecraft.workers.dev/noto/1f602.json');
  assert.equal(googleUrl('1f602'), 'https://fonts.gstatic.com/s/e/notoemoji/latest/1f602/lottie.json');
});

check('a single chosen emoji makes it rain; others, and more than one, do not', () => {
  assert.equal(rainEmoji('❤️'), '❤️');
  assert.equal(rainEmoji(' 🎉 '), '🎉');
  assert.equal(rainEmoji('😂'), '😂');
  assert.equal(rainEmoji('👍'), undefined);
  assert.equal(rainEmoji('❤️❤️'), undefined);
  assert.equal(rainEmoji('love ❤️'), undefined);
});

const { GREETINGS } = await import('../src/features/chat/animated-emoji/Greeting.js');
check('every greeting an empty chat can offer is animated', () => {
  assert.ok(GREETINGS.length >= 10);
  for (const emoji of GREETINGS) assert.ok(animatedCode(emoji), `${emoji} is a greeting but has no animation`);
});

const store = new Map<string, string>();
Object.assign(globalThis, {
  localStorage: { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v) },
});
const { newestBigEmoji, emojiSeen, markEmojiSeen, LIVE_EMOJI } = await import(
  '../src/features/chat/animated-emoji/seen-emoji.js'
);

check("WhatsApp's rule: only the newest two big emoji may play", () => {
  const msg = (id: string, body: string, extra: object = {}) => ({ id, body, attachments: [], ...extra });
  const thread = [
    msg('a', '😂'),
    msg('b', 'hello'),
    msg('c', '🔥'),
    msg('d', '❤️', { deleted: true }),
    msg('e', '😍', { replyToId: 'a' }),
    msg('f', '🥳'),
    msg('g', 'ok 👍'),
  ];
  // Newest first: f, then e - a reply to an emoji is still a big emoji, as on WhatsApp.
  // The deleted one and the text with an emoji in it are skipped; c and a are older than two.
  assert.equal(LIVE_EMOJI, 2);
  assert.deepEqual([...newestBigEmoji(thread)], ['f', 'e']);
  assert.deepEqual([...newestBigEmoji(thread.filter((m) => m.id !== 'e'))], ['f', 'c']);
  assert.deepEqual([...newestBigEmoji([msg('x', 'hi')])], []);
});

check('a big emoji that has played is remembered, so it never plays by itself again', () => {
  assert.equal(emojiSeen('m1'), false);
  markEmojiSeen('m1');
  markEmojiSeen('m1');
  assert.equal(emojiSeen('m1'), true);
  assert.deepEqual(JSON.parse(store.get('pingo:emoji-seen')!), ['m1']);
});

console.log(`\n${checks} checks passed`);
