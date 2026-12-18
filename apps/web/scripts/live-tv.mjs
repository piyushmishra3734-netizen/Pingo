#!/usr/bin/env node
/**
 * Builds PINGO TV's Live section: news and sports channels that are on air.
 *
 *   node scripts/live-tv.mjs            writes public/live-tv.json
 *
 * ## Where it comes from
 *
 * - The channel list is famelack's public dataset (MIT, github.com/famelack/
 *   famelack-data), itself drawn from the iptv-org community list. The MIT
 *   grant covers the list, not the broadcasts: PINGO only links to streams the
 *   channels publish themselves, prefers their official YouTube live, and drops
 *   anything on `live-tv-blocklist.json` the moment a rights holder asks.
 * - Logos come from iptv-org's open database (matched by name and country).
 * - "What's on" is the live video's own title, from YouTube's oEmbed (no key).
 *
 * ## What is kept
 *
 * A channel stays only if one of its sources answers now:
 * - YouTube: oEmbed says the video exists and may be embedded, and its title
 *   reads as a live stream (LIVE, a red dot, 24x7…). The page itself cannot be
 *   checked from a server without a captcha, so the title is the signal.
 * - HLS: the playlist loads over https, is a real playlist, and allows other
 *   sites to read it (CORS), which the web player needs.
 *
 * The file is static and served by Cloudflare Pages next to the app, so a
 * million opens cost Supabase nothing. A scheduled job reruns this daily.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const OUT = join(here, '..', 'public', 'live-tv.json');
const BLOCKLIST = join(here, 'live-tv-blocklist.json');

const FAMELACK = 'https://raw.githubusercontent.com/famelack/famelack-data/main/tv/categories';
const IPTV = 'https://iptv-org.github.io/api';

const TIMEOUT_MS = 8000;
const CONCURRENCY = 24;

/**
 * Every channel that answers is kept, grouped by country on the screen: India
 * first, then Pakistan, then the rest by how many channels they have. Inside a
 * country: the big names (top news), Hindi and English, official YouTube.
 */
const HOME_COUNTRY = 'in';
const FAVOURED_LANGUAGES = ['hin', 'eng'];

const LIVE_TITLE = /\blive\b|🔴|24\s*[x×*]\s*7|लाइव|लाइव|LIVE/i;

async function getJson(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(60_000) });
  if (!response.ok) throw new Error(`${url}: ${response.status}`);
  return response.json();
}

async function withTimeout(promise) {
  return Promise.race([promise, new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), TIMEOUT_MS))]);
}

/** Runs `task` over `items`, a few at a time. */
async function pool(items, task) {
  const out = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: CONCURRENCY }, async () => {
      while (next < items.length) {
        const index = next++;
        out[index] = await task(items[index]).catch(() => undefined);
      }
    }),
  );
  return out;
}

const youtubeId = (url) => /(?:embed\/|v=|youtu\.be\/)([\w-]{11})/.exec(url)?.[1];

async function checkYoutube(id) {
  const response = await withTimeout(fetch(`https://www.youtube.com/oembed?url=https://www.youtube.com/watch?v=${id}&format=json`));
  if (!response.ok) return undefined; // 401: embedding off, 404: gone
  const body = await response.json();
  const title = String(body.title ?? '').trim();
  if (!LIVE_TITLE.test(title)) return undefined;
  return { id, title: title.replace(/^🔴\s*/, '').slice(0, 140), author: String(body.author_name ?? '') };
}

async function checkHls(url) {
  if (!url.startsWith('https://')) return undefined;
  const response = await withTimeout(fetch(url, { headers: { Origin: 'https://pingochat.xyz' }, redirect: 'follow' }));
  if (!response.ok) return undefined;
  const cors = response.headers.get('access-control-allow-origin');
  if (cors !== '*' && cors !== 'https://pingochat.xyz') return undefined;
  const text = (await response.text()).slice(0, 2000);
  return text.startsWith('#EXTM3U') ? url : undefined;
}

const normal = (name) =>
  String(name)
    .toLowerCase()
    .replace(/\((?:hd|sd|hevc|\d+p)\)/g, '')
    .replace(/[^a-z0-9]+/g, '');

async function main() {
  const blocked = new Set(
    (() => {
      try {
        return JSON.parse(readFileSync(BLOCKLIST, 'utf8')).map(normal);
      } catch {
        return [];
      }
    })(),
  );

  console.log('▸ reading famelack and iptv-org');
  const [news, topNews, sports, channels, logos] = await Promise.all([
    getJson(`${FAMELACK}/news.json`),
    getJson(`${FAMELACK}/top-news.json`),
    getJson(`${FAMELACK}/sports.json`),
    getJson(`${IPTV}/channels.json`),
    getJson(`${IPTV}/logos.json`),
  ]);

  // Logos by "name|country", from iptv-org (alt names included).
  const logoOf = new Map();
  const logoById = new Map();
  for (const logo of logos) if (!logoById.has(logo.channel) && !logo.feed) logoById.set(logo.channel, logo.url);
  for (const logo of logos) if (!logoById.has(logo.channel)) logoById.set(logo.channel, logo.url);
  for (const channel of channels) {
    if (channel.is_nsfw || channel.closed) continue;
    const url = logoById.get(channel.id);
    if (!url || !url.startsWith('https://')) continue;
    for (const name of [channel.name, ...(channel.alt_names ?? [])]) {
      const key = `${normal(name)}|${String(channel.country).toLowerCase()}`;
      if (!logoOf.has(key)) logoOf.set(key, url);
    }
  }

  const top = new Set(topNews.map((channel) => channel.nanoid));
  const seen = new Set();
  const prepare = (list, kind) =>
    list
      .filter((channel) => {
        const key = normal(channel.name);
        if (!key || seen.has(channel.nanoid) || blocked.has(key)) return false;
        seen.add(channel.nanoid);
        return true;
      })
      .map((channel) => ({ channel, kind }));

  const candidates = [...prepare(topNews, 'news'), ...prepare(news, 'news'), ...prepare(sports, 'sports')];
  console.log(`▸ checking ${candidates.length} channels`);

  const checked = await pool(candidates, async ({ channel, kind }) => {
    const ids = (channel.sources?.youtube ?? []).map(youtubeId).filter(Boolean);
    let youtube;
    for (const id of ids) {
      youtube = await checkYoutube(id).catch(() => undefined);
      if (youtube) break;
    }
    let hls;
    for (const url of channel.sources?.streams ?? []) {
      hls = await checkHls(url).catch(() => undefined);
      if (hls) break;
    }
    // PINGO plays the broadcaster's own stream; YouTube only lends a picture and a title.
    if (!hls) return undefined;
    const country = String(channel.country ?? '').toLowerCase();
    return {
      id: channel.nanoid,
      kind,
      name: channel.name,
      country,
      languages: channel.languages ?? [],
      ...(logoOf.get(`${normal(channel.name)}|${country}`) ? { logo: logoOf.get(`${normal(channel.name)}|${country}`) } : {}),
      ...(youtube ? { youtube: { id: youtube.id, title: youtube.title } } : {}),
      ...(hls ? { hls } : {}),
      geoBlocked: channel.isGeoBlocked === true,
      top: top.has(channel.nanoid),
    };
  });

  const score = (channel) =>
    (channel.country === HOME_COUNTRY ? 100 : 0) +
    (channel.top ? 60 : 0) +
    (channel.languages.some((language) => FAVOURED_LANGUAGES.includes(language)) ? 30 : 0) +
    (channel.youtube ? 15 : 0) +
    (channel.logo ? 5 : 0) -
    (channel.geoBlocked ? 80 : 0);

  const live = checked.filter(Boolean);
  const pick = (kind) =>
    live
      .filter((channel) => channel.kind === kind)
      .sort((a, b) => score(b) - score(a) || a.name.localeCompare(b.name))
      .map(({ kind: _kind, top: _top, ...rest }) => rest);

  const out = {
    generatedAt: new Date().toISOString(),
    source: 'famelack-data (MIT) and iptv-org; streams belong to their channels',
    news: pick('news'),
    sports: pick('sports'),
  };
  writeFileSync(OUT, `${JSON.stringify(out)}\n`);
  console.log(`✓ ${out.news.length} news, ${out.sports.length} sports → public/live-tv.json (${live.length} answered of ${candidates.length})`);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
