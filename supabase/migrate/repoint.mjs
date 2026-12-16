#!/usr/bin/env node
/**
 * Points the code at a new Supabase project after a move.
 *
 *   NEW_REF=<20 letters> NEW_ANON_KEY=<publishable key> node supabase/migrate/repoint.mjs          # show what changes
 *   NEW_REF=<20 letters> NEW_ANON_KEY=<publishable key> node supabase/migrate/repoint.mjs --write  # change it
 *
 * The project ref is written into more places than `.env`: the native MovieBox
 * proxies (Android, iOS, desktop) carry the URL and the public anon key, the
 * Cloudflare Workers carry the URL in their config, and package.json scripts
 * name the ref. A move that changes only `.env` leaves those talking to the old
 * project, and they keep working until the day it is deleted.
 *
 * The anon (publishable) key is public by design (it ships in every build), so
 * it is fine in these files; the service role key is never written anywhere.
 *
 * Not touched: `supabase/migrations` (history), this folder's README (the record
 * of the first move), and `.env` files (yours; set VITE_SUPABASE_URL and
 * VITE_SUPABASE_ANON_KEY there and in the Cloudflare Pages build settings).
 */
import { readFileSync, writeFileSync, existsSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..', '..');
const OLD_REF = process.env.OLD_REF || 'gpijpmepzowwhvgkriqu';
const NEW_REF = process.env.NEW_REF || '';
const NEW_ANON_KEY = (process.env.NEW_ANON_KEY || '').trim();
const write = process.argv.includes('--write');

if (!/^[a-z]{20}$/.test(NEW_REF)) {
  console.error('Set NEW_REF to the new project ref: the 20 letters in https://<ref>.supabase.co');
  process.exit(1);
}
if (NEW_REF === OLD_REF) {
  console.error('NEW_REF is the project being left.');
  process.exit(1);
}

/** Files that name the project. Paths are from the repo root. */
const FILES = [
  'package.json',
  '.mcp.json',
  'desktop/main.cjs',
  'desktop/moviebox-proxy.mjs',
  'services/moviebox-proxy/server.mjs',
  'apps/web/src/lib/supabase/types.ts',
  'apps/web/src/features/tv/README.md',
  'apps/web/android/app/src/main/java/chat/pingo/app/MovieBoxProxyPlugin.java',
  'apps/web/ios/App/App/MovieBoxProxyPlugin.swift',
  'workers/songs/wrangler.toml',
  'workers/media/wrangler.toml',
  'workers/saavn/src/index.ts',
  'workers/saavn/README.md',
  'workers/music/README.md',
  'supabase/functions/.env.template',
  'supabase/functions/turn-credentials/README.md',
];

/** Files that carry the public anon key next to the URL. */
const KEY_FILES = [
  'desktop/moviebox-proxy.mjs',
  'services/moviebox-proxy/server.mjs',
  'apps/web/android/app/src/main/java/chat/pingo/app/MovieBoxProxyPlugin.java',
  'apps/web/ios/App/App/MovieBoxProxyPlugin.swift',
];

// The old anon key, read from where it is declared rather than typed in.
const keyPattern = /(sb_publishable_[A-Za-z0-9_-]{10,}|eyJhbGciOiJIUzI1NiIs[A-Za-z0-9_.-]{40,})/;
let oldKey = '';
for (const file of KEY_FILES) {
  const path = join(ROOT, file);
  if (!existsSync(path)) continue;
  const hit = readFileSync(path, 'utf8').match(keyPattern);
  if (hit) {
    oldKey = hit[1];
    break;
  }
}

let changed = 0;
for (const file of [...new Set([...FILES, ...KEY_FILES])]) {
  const path = join(ROOT, file);
  if (!existsSync(path)) {
    console.log(`skip     ${file} (not in this checkout)`);
    continue;
  }
  const before = readFileSync(path, 'utf8');
  let after = before.split(OLD_REF).join(NEW_REF);
  let keys = 0;
  if (NEW_ANON_KEY && oldKey && KEY_FILES.includes(file)) {
    keys = after.split(oldKey).length - 1;
    after = after.split(oldKey).join(NEW_ANON_KEY);
  }
  const refs = before.split(OLD_REF).length - 1;
  if (after === before) {
    console.log(`same     ${file}`);
    continue;
  }
  changed++;
  console.log(`${write ? 'changed ' : 'would   '} ${file}  (${refs} ref${refs === 1 ? '' : 's'}${keys ? `, ${keys} key${keys === 1 ? '' : 's'}` : ''})`);
  if (write) writeFileSync(path, after);
}

if (!NEW_ANON_KEY) console.log('\nNEW_ANON_KEY not set: the anon key in the native proxies was left as it is.');
console.log(`\n${changed} file(s) ${write ? 'changed' : 'would change'}.${write ? '' : ' Run again with --write to do it.'}`);
console.log('Also: VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY in apps/web/.env AND in Cloudflare Pages build settings, then `supabase link --project-ref ' + NEW_REF + '`.');
