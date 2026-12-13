/**
 * X and Pinterest links: what is recognised, what the edge will fetch, and that
 * its two deployed copies have not drifted.
 *
 * The allowlist is the guard that stops `/api/social-img` becoming an open
 * proxy, so it is asserted rather than reviewed.
 *
 * Run with `pnpm verify:social`.
 */
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';

import { detectSocialLink, withoutSocialLink } from '../../../packages/core/src/social/index.js';
import { isAllowedProxyVideo } from '../functions/api/social-video.js';
import { videoFiles } from '../src/features/social/useSocialPost.js';
import { biggestPin, isAllowedImage, isAllowedVideo, normalizeTweet, normalizeVx, pinIdFromPath, pinVideo, pinVideos, tweetVideoSources } from '../functions/api/social.js';

// X, in the spellings people paste.
assert.equal(detectSocialLink('https://twitter.com/nasa/status/1790123456789012345?s=20&t=abc')?.canonicalUrl, 'https://x.com/nasa/status/1790123456789012345');
assert.equal(detectSocialLink('https://mobile.twitter.com/nasa/status/1790123456789012345')?.user, 'nasa');
assert.equal(detectSocialLink('https://x.com/i/status/1790123456789012345')?.user, 'i');
assert.equal(detectSocialLink('https://x.com/i/web/status/1790123456789012345')?.user, 'i');
assert.equal(detectSocialLink('https://x.com/nasa')?.platform, undefined, 'a profile is not a post');
assert.equal(detectSocialLink('https://x.com/nasa/status/abc'), undefined);
assert.equal(detectSocialLink('https://evil.com/nasa/status/1790123456789012345'), undefined);
assert.equal(detectSocialLink('https://x.com.evil.com/nasa/status/1790123456789012345'), undefined);

// Pinterest.
assert.equal(detectSocialLink('https://www.pinterest.com/pin/123456789012/')?.id, '123456789012');
assert.equal(detectSocialLink('https://in.pinterest.com/pin/cute-cat--123456789012/')?.id, '123456789012');
assert.equal(detectSocialLink('https://pinterest.co.uk/pin/123456789012')?.platform, 'pinterest');
assert.equal(detectSocialLink('https://pin.it/4Abc9xZ')?.short, true);
assert.equal(detectSocialLink('https://www.pinterest.com/someone/boards/'), undefined);
assert.equal(detectSocialLink('https://pinterest.com.evil.com/pin/123456789012/'), undefined);
assert.equal(detectSocialLink('hello world'), undefined);

// The card replaces the link; the words stay.
const link = detectSocialLink('wow https://x.com/nasa/status/1790123456789012345 so good')!;
assert.equal(withoutSocialLink('wow https://x.com/nasa/status/1790123456789012345 so good', link), 'wow so good');
assert.equal(withoutSocialLink('https://x.com/nasa/status/1790123456789012345', link), '');

// What the edge will fetch or name.
assert.equal(isAllowedImage('https://pbs.twimg.com/media/a.jpg'), true);
assert.equal(isAllowedImage('https://i.pinimg.com/736x/a/b.jpg'), true);
assert.equal(isAllowedImage('http://pbs.twimg.com/media/a.jpg'), false, 'https only');
assert.equal(isAllowedImage('https://pbs.twimg.com.evil.com/a.jpg'), false);
assert.equal(isAllowedImage('https://evil.com/pbs.twimg.com/a.jpg'), false);
assert.equal(isAllowedImage('https://127.0.0.1/a.jpg'), false);
assert.equal(isAllowedImage('javascript:alert(1)'), false);
assert.equal(isAllowedVideo('https://video.twimg.com/ext_tw_video/1/pu/vid/a.mp4'), true);
assert.equal(isAllowedVideo('https://evil.com/a.mp4'), false);
assert.equal(biggestPin('https://i.pinimg.com/236x/ab/cd/ef.jpg'), 'https://i.pinimg.com/736x/ab/cd/ef.jpg');

// FxTwitter's answer, reduced.
const post = normalizeTweet({
  code: 200,
  tweet: {
    url: 'https://x.com/nasa/status/1',
    text: 'Launch day @esa #Artemis',
    created_at: 'Tue Nov 05 14:00:00 +0000 2024',
    likes: 12400,
    retweets: 3100,
    replies: 210,
    views: 981000,
    author: { name: 'NASA', screen_name: 'NASA', avatar_url: 'https://pbs.twimg.com/profile_images/1/a.jpg', verification: { verified: true } },
    media: {
      all: [
        { type: 'photo', url: 'https://pbs.twimg.com/media/a.jpg', width: 1200, height: 800 },
        { type: 'video', url: 'https://video.twimg.com/ext/a.mp4', thumbnail_url: 'https://pbs.twimg.com/amplify/a.jpg', width: 1280, height: 720 },
        { type: 'photo', url: 'https://evil.com/steal.jpg' },
      ],
    },
    quote: { text: 'quoted', author: { name: 'ESA', screen_name: 'esa' } },
  },
});
assert.equal(post?.author?.verified, true);
assert.equal(post?.stats?.likes, 12400);
assert.equal(post?.media.length, 2, 'a picture from an unlisted host is dropped');
assert.ok(post?.media[0]?.src.startsWith('/api/social-img?u='));
assert.equal(post?.media[1]?.kind, 'video');
assert.equal(post?.quote?.author?.handle, 'esa');
assert.equal(normalizeTweet({ code: 404 }), undefined);
assert.equal(normalizeTweet('garbage'), undefined);

// Deployed twice, so the copies must agree.
for (const name of ['social.ts', 'social-img.ts', 'social-video.ts']) {
  const [root, web] = await Promise.all([
    readFile(resolve(process.cwd(), 'functions/api', name), 'utf8'),
    readFile(resolve(process.cwd(), 'apps/web/functions/api', name), 'utf8'),
  ]);
  assert.equal(root, web, `the two copies of ${name} have drifted`);
}

console.log('social links: x and pinterest recognised, edge allowlist holds, copies in step');

// A pin.it link lands on a "sent" page; the pin id must still be found.
assert.equal(pinIdFromPath('/pin/123456789012/sent/'), '123456789012');
assert.equal(pinIdFromPath('/pin/123456789012/'), '123456789012');
assert.equal(pinIdFromPath('/pin/cute-cat--123456789012/'), '123456789012');
assert.equal(pinIdFromPath('/pin/abc/'), undefined);
assert.equal(pinIdFromPath('/'), undefined);

// A pin's video: the mp4 from the page, or the mp4 beside a playlist.
assert.equal(
  pinVideo('"url":"https:\\/\\/v1.pinimg.com\\/videos\\/mc\\/720p\\/ab\\/cd\\/xyz.mp4"'),
  'https://v1.pinimg.com/videos/mc/720p/ab/cd/xyz.mp4',
);
assert.equal(
  pinVideo('https://v1.pinimg.com/videos/mc/hls/ab/cd/xyz.m3u8'),
  'https://v1.pinimg.com/videos/mc/720p/ab/cd/xyz.mp4',
);
assert.equal(pinVideo('https://evil.com/videos/x.mp4'), undefined);

// The second X source.
const vx = normalizeVx({
  tweetID: '1790123456789012345', text: 'hi', user_name: 'NASA', user_screen_name: 'nasa', likes: 5,
  media_extended: [
    { type: 'image', url: 'https://pbs.twimg.com/media/a.jpg', size: { width: 100, height: 50 } },
    { type: 'video', url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/720x1280/a.mp4', thumbnail_url: 'https://pbs.twimg.com/t.jpg' },
    { type: 'image', url: 'https://evil.com/x.jpg' },
  ],
});
assert.equal(vx?.media.length, 2);
assert.equal(vx?.media[1]?.kind, 'video');
assert.equal(normalizeVx({}), undefined);

// An X video: never the 4K file first. 720p and under, then bigger, then the playlist.
assert.deepEqual(
  tweetVideoSources({
    type: 'video',
    url: 'https://video.twimg.com/amplify_video/1/vid/avc1/3840x2160/big.mp4?tag=29',
    width: 3840,
    height: 2160,
    formats: [
      { container: 'm3u8', url: 'https://video.twimg.com/amplify_video/1/pl/list.m3u8' },
      { container: 'mp4', codec: 'h264', url: 'https://video.twimg.com/amplify_video/1/vid/avc1/480x270/a.mp4', width: 480, height: 270 },
      { container: 'mp4', codec: 'h264', url: 'https://video.twimg.com/amplify_video/1/vid/avc1/1280x720/b.mp4', width: 1280, height: 720 },
      { container: 'mp4', codec: 'h264', url: 'https://video.twimg.com/amplify_video/1/vid/avc1/1920x1080/c.mp4', width: 1920, height: 1080 },
      { container: 'mp4', codec: 'h264', url: 'https://evil.com/d.mp4', width: 640, height: 360 },
    ],
  }),
  [
    'https://video.twimg.com/amplify_video/1/vid/avc1/1280x720/b.mp4',
    'https://video.twimg.com/amplify_video/1/vid/avc1/480x270/a.mp4',
    'https://video.twimg.com/amplify_video/1/vid/avc1/1920x1080/c.mp4',
    'https://video.twimg.com/amplify_video/1/vid/avc1/3840x2160/big.mp4?tag=29',
  ],
);
// The older `variants` list, sizes read from the path.
assert.deepEqual(
  tweetVideoSources({
    url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/1920x1080/big.mp4',
    variants: [
      { content_type: 'application/x-mpegURL', url: 'https://video.twimg.com/ext_tw_video/1/pu/pl/list.m3u8' },
      { content_type: 'video/mp4', bitrate: 832000, url: 'https://video.twimg.com/ext_tw_video/1/pu/vid/640x360/s.mp4' },
    ],
  }),
  [
    'https://video.twimg.com/ext_tw_video/1/pu/vid/640x360/s.mp4',
    'https://video.twimg.com/ext_tw_video/1/pu/vid/1920x1080/big.mp4',
    'https://video.twimg.com/ext_tw_video/1/pu/pl/list.m3u8',
  ],
);
assert.deepEqual(tweetVideoSources({ url: 'https://evil.com/a.mp4' }), []);
const withVideo = normalizeTweet({
  tweet: {
    author: { name: 'NASA', screen_name: 'NASA' },
    media: { all: [{ type: 'video', url: 'https://video.twimg.com/a/vid/avc1/3840x2160/x.mp4', width: 3840, height: 2160, formats: [{ container: 'mp4', codec: 'h264', url: 'https://video.twimg.com/a/vid/avc1/1280x720/y.mp4', width: 1280, height: 720 }] }] },
  },
});
assert.equal(withVideo?.media[0]?.src, 'https://video.twimg.com/a/vid/avc1/1280x720/y.mp4', 'the playable file leads');
assert.equal(withVideo?.media[0]?.sources?.length, 2);

// A pin with only a playlist: the mp4 beside it, then the playlist itself.
assert.deepEqual(pinVideos('"url":"https:\\/\\/v1.pinimg.com\\/videos\\/iht\\/hls\\/48\\/c0\\/d2\\/abc.m3u8"'), [
  'https://v1.pinimg.com/videos/iht/720p/48/c0/d2/abc.mp4',
  'https://v1.pinimg.com/videos/iht/hls/48/c0/d2/abc.m3u8',
]);

// Workers throws on `redirect: 'error'` before sending, which once made every picture a 404.
for (const name of ['social.ts', 'social-img.ts', 'social-video.ts', 'unfurl.ts', 'ig-thumb.ts']) {
  const code = await readFile(resolve(process.cwd(), 'functions/api', name), 'utf8');
  assert.ok(!/redirect:\s*['"]error['"]/.test(code), `${name} uses a redirect mode Workers does not have`);
}

console.log('social videos: playable renditions first, pictures fetched with a mode Workers supports');

// X refuses a video to a request whose Referer names another site, so each of
// the first two X files is tried once more through /api/social-video, which
// passes only X's own .mp4 files.
assert.ok(isAllowedProxyVideo('https://video.twimg.com/amplify_video/1/vid/avc1/1280x720/a.mp4?tag=29'));
assert.ok(!isAllowedProxyVideo('http://video.twimg.com/amplify_video/1/vid/avc1/1280x720/a.mp4'));
assert.ok(!isAllowedProxyVideo('https://video.twimg.com/amplify_video/1/pl/a.m3u8'));
assert.ok(!isAllowedProxyVideo('https://video.twimg.com.evil.com/a.mp4'));
assert.ok(!isAllowedProxyVideo('https://evil.com/video.twimg.com/a.mp4'));
assert.ok(!isAllowedProxyVideo('https://v1.pinimg.com/videos/a.mp4'));
{
  const a = 'https://video.twimg.com/amplify_video/1/vid/avc1/1280x720/a.mp4?tag=29';
  const b = 'https://video.twimg.com/amplify_video/1/vid/avc1/640x360/b.mp4?tag=29';
  const c = 'https://video.twimg.com/amplify_video/1/vid/avc1/480x270/c.mp4?tag=29';
  const files = videoFiles({ src: a, sources: [a, b, c] });
  assert.equal(files.length, 5);
  assert.deepEqual([files[0], files[2], files[4]], [a, b, c]);
  assert.ok(files[1]!.endsWith(`/api/social-video?u=${encodeURIComponent(a)}`));
  assert.ok(files[3]!.endsWith(`/api/social-video?u=${encodeURIComponent(b)}`));
  const pin = 'https://v1.pinimg.com/videos/iht/expMp4/a/b/c/abc_720w.mp4';
  assert.deepEqual(videoFiles({ src: pin, sources: [pin] }), [pin]);
}
console.log('x videos: tried without a Referer, then through this app');
