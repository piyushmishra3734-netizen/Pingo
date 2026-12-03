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

console.log(`\n${checks} checks passed`);
