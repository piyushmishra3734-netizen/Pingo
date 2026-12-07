/**
 * Fill the `pingo` bucket with the animated emoji the `pingo-emoji` Worker serves.
 *
 *   node workers/emoji/upload.mjs <work dir>            build only
 *   node workers/emoji/upload.mjs <work dir> --upload   build, then upload to R2
 *
 * For every code in the app's list (apps/web/.../noto-codes.ts) it fetches
 * Google's Lottie file, writes it minified as `emoji/noto/<code>.json`, and
 * writes all of them as one gzipped `emoji/noto/pack.ndjson.gz` (one line per
 * emoji, `<code>\t<json>`) for the app's "download for offline".
 *
 * Uploading goes through `wrangler r2 object put --remote`, so it needs
 * wrangler signed in, or CLOUDFLARE_API_TOKEN set. Run once; re-running only
 * replaces the same files with the same files.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';

const [dir, flag] = process.argv.slice(2);
if (!dir) {
  console.error('usage: node workers/emoji/upload.mjs <work dir> [--upload]');
  process.exit(1);
}

const source = readFileSync(new URL('../../apps/web/src/features/chat/animated-emoji/noto-codes.ts', import.meta.url), 'utf8');
const codes = [...source.slice(source.indexOf('const CODES')).matchAll(/'([^']*)'/g)].flatMap((m) => m[1].trim().split(/\s+/)).filter(Boolean);
console.log(`${codes.length} codes`);

mkdirSync(join(dir, 'noto'), { recursive: true });
const lines = [];
for (let i = 0; i < codes.length; i += 24) {
  const batch = codes.slice(i, i + 24);
  const texts = await Promise.all(
    batch.map(async (code) => {
      const response = await fetch(`https://fonts.gstatic.com/s/e/notoemoji/latest/${code}/lottie.json`);
      if (!response.ok) throw new Error(`${code}: HTTP ${response.status}`);
      return JSON.stringify(await response.json());
    }),
  );
  batch.forEach((code, j) => {
    writeFileSync(join(dir, 'noto', `${code}.json`), texts[j]);
    lines.push(`${code}\t${texts[j]}`);
  });
  process.stdout.write(`\rfetched ${Math.min(i + 24, codes.length)}/${codes.length}`);
}
const pack = gzipSync(lines.join('\n') + '\n', { level: 9 });
writeFileSync(join(dir, 'noto', 'pack.ndjson.gz'), pack);
console.log(`\npack: ${(pack.length / 1048576).toFixed(2)} MB gzipped`);

if (flag !== '--upload') process.exit(0);

const put = (key, file, type) =>
  execFileSync('npx', ['wrangler', 'r2', 'object', 'put', `pingo/${key}`, '--file', file, '--content-type', type, '--remote'], {
    stdio: ['ignore', 'ignore', 'inherit'],
  });
for (const [i, code] of codes.entries()) {
  put(`emoji/noto/${code}.json`, join(dir, 'noto', `${code}.json`), 'application/json');
  process.stdout.write(`\ruploaded ${i + 1}/${codes.length}`);
}
put('emoji/noto/pack.ndjson.gz', join(dir, 'noto', 'pack.ndjson.gz'), 'application/gzip');
console.log('\nuploaded the pack');
