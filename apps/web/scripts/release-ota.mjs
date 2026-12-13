import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { promisify } from 'node:util';

/**
 * Ships the web half of the Android app as a live update - no APK.
 *
 *   pnpm release:ota            build, upload what changed, publish
 *   pnpm release:ota --dry-run  build and say what would go up, upload nothing
 *
 * ## What reaches a phone
 *
 * Every file of the build is stored in R2 under its SHA-256 (`ota/files/<hash>`),
 * and `ota/manifest.json` lists path -> hash. A phone asks the download Worker
 * (`/ota/updates`) and is handed the manifest; the updater on the phone then
 * downloads only the hashes it does not have - not in its APK, not from an
 * earlier update. Vite names chunks by content, so a release that changed one
 * screen is a few chunks and the HTML, not the whole app.
 *
 * ## What this uploads
 *
 * Only hashes the live manifest does not already list - those are up there
 * already. The very first run uploads everything once.
 *
 * ## When an APK is still needed
 *
 * When native code changes. Then release the APK (`release:android`) and raise
 * `nativeMin` in ota-native.json to its versionCode, so phones on the old APK
 * are not sent JavaScript that calls native code they do not have.
 */

const run = promisify(execFile);
const args = new Set(process.argv.slice(2));
const dry = args.has('--dry-run');
const ORIGIN = 'https://download.pingochat.xyz';
const BUCKET = 'pingo';

const sh = (cmd, list, opts = {}) => run(cmd, list, { shell: true, maxBuffer: 1 << 26, ...opts });

/*
 * On a Cloudflare Pages build there is no wrangler installed and nobody to
 * answer npx's "install it?" prompt, so a pinned one is fetched without asking.
 * On a laptop, whatever wrangler is already there is used, as before.
 */
const WRANGLER = process.env.CF_PAGES ? ['--yes', 'wrangler@4'] : ['wrangler'];

if (!args.has('--no-build')) {
  console.log('▸ building the web bundle');
  await sh('pnpm', ['--filter', '@pingo/web', 'build'], { cwd: '../..' });
}

// The same set of files the APK carries: dist, less what trim-android-assets.mjs removes.
const dist = 'dist';
let carried = [];
try {
  carried = (JSON.parse(readFileSync(join(dist, 'assets-kept.json'), 'utf8')).carried ?? []).map((c) => `assets/${c.file}`);
} catch {
  // No ledger, nothing carried.
}
const skip = new Set(['PINGO.apk', ...carried]);

function walk(dir) {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? walk(path) : [path];
  });
}

const files = walk(dist)
  .map((path) => ({ path, name: relative(dist, path).split(sep).join('/') }))
  .filter(({ name }) => !skip.has(name) && !name.endsWith('.map'))
  .map(({ path, name }) => {
    const bytes = readFileSync(path);
    return { path, name, size: bytes.length, hash: createHash('sha256').update(bytes).digest('hex') };
  })
  .sort((a, b) => a.name.localeCompare(b.name));

const gradle = readFileSync('android/app/build.gradle', 'utf8');
const versionName = /versionName\s+"([^"]+)"/.exec(gradle)?.[1];
const { nativeMin } = JSON.parse(readFileSync('ota-native.json', 'utf8'));
const index = readFileSync(join(dist, 'index.html'), 'utf8');
// Pages names the commit it built; a laptop asks git.
const build = process.env.CF_PAGES_COMMIT_SHA?.slice(0, 7) || (await sh('git', ['rev-parse', '--short=7', 'HEAD'])).stdout.trim();
if (!versionName || !nativeMin || !build) throw new Error('versionName, nativeMin or the commit could not be read');
if (!index.includes('/assets/index-')) throw new Error('dist/index.html does not look like a build');

// "2.26.46.1+abc1234": never below the APK's own version (the updater refuses that), and names the web build.
const manifest = { version: `${versionName}+${build}`, build, nativeMin, files: files.map((f) => [f.name, f.hash]) };

let live = { files: [] };
try {
  const response = await fetch(`${ORIGIN}/ota/manifest.json`, { cache: 'no-store' });
  if (response.ok) live = await response.json();
} catch {
  console.log('  (no live manifest reachable: everything counts as new)');
}
const there = new Set((live.files ?? []).map(([, hash]) => hash));
const fresh = [...new Map(files.filter((f) => !there.has(f.hash)).map((f) => [f.hash, f])).values()];
const mb = (n) => `${(n / 1048576).toFixed(2)} MB`;
const total = files.reduce((n, f) => n + f.size, 0);
const changed = fresh.reduce((n, f) => n + f.size, 0);

console.log(`▸ ${manifest.version}: ${files.length} files, ${mb(total)}`);
console.log(
  there.size === 0
    ? `  first live update: all ${fresh.length} files go up once. Phones still fetch only what their APK does not already hold.`
    : `  new since the live build: ${fresh.length} files, ${mb(changed)} - the most a phone on the live build downloads`,
);
for (const f of fresh.slice(0, 15)) console.log(`    ${f.name}  ${mb(f.size)}`);
if (fresh.length > 15) console.log(`    ... and ${fresh.length - 15} more`);

if (live.version === manifest.version) {
  console.log('✓ already live, nothing to do');
  process.exit(0);
}
if (dry) {
  console.log('(dry run: nothing uploaded)');
  process.exit(0);
}

const TYPES = { js: 'text/javascript', css: 'text/css', html: 'text/html', json: 'application/json', svg: 'image/svg+xml', png: 'image/png', webp: 'image/webp', jpg: 'image/jpeg', woff2: 'font/woff2', wasm: 'application/wasm', mp3: 'audio/mpeg', txt: 'text/plain' };
const typeOf = (name) => TYPES[name.split('.').pop()] ?? 'application/octet-stream';

/*
 * On Pages, wrangler is fetched once before the uploads start, so six uploads
 * running side by side do not each try to install it into the same npx cache.
 * Each upload is tried three times: one dropped connection out of hundreds of
 * uploads should not leave the phones on the old build.
 */
if (process.env.CF_PAGES) await sh('npx', [...WRANGLER, '--version']);
async function put(key, file, type) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await sh('npx', [...WRANGLER, 'r2', 'object', 'put', `${BUCKET}/${key}`, '--file', JSON.stringify(file), '--content-type', type, '--remote']);
    } catch (error) {
      if (attempt >= 3) throw error;
      console.log(`  ${key}: try ${attempt} failed, trying again`);
      await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
    }
  }
}

// Files first, a few at a time; the manifest last, so a phone is never pointed at a file that is not there yet.
let done = 0;
const queue = [...fresh];
await Promise.all(
  Array.from({ length: 6 }, async () => {
    for (let f = queue.shift(); f; f = queue.shift()) {
      await put(`ota/files/${f.hash}`, f.path, typeOf(f.name));
      done += 1;
      if (done % 25 === 0 || done === fresh.length) console.log(`  uploaded ${done}/${fresh.length}`);
    }
  }),
);

mkdirSync('../../.tools/release', { recursive: true });
const out = '../../.tools/release/ota-manifest.json';
writeFileSync(out, JSON.stringify(manifest));
await put('ota/manifest.json', out, 'application/json');
console.log(`✓ live update ${manifest.version} published - Android phones on versionCode ${nativeMin}+ pick it up next time they open PINGO`);
