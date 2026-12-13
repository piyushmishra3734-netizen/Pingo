import { spawnSync } from 'node:child_process';
import { writeFileSync } from 'node:fs';

/**
 * Publishes the Android live update from the Cloudflare Pages build of `main`.
 *
 * Runs at the end of `build`. Everywhere else it does nothing:
 *
 * - not on Pages (a laptop, a test run): `pnpm release:ota` is still the way by hand;
 * - on Pages but not `main`: a preview branch must never reach phones;
 * - on `main` without `CLOUDFLARE_API_TOKEN` and `CLOUDFLARE_ACCOUNT_ID`: those
 *   live only as Pages variables (the token encrypted), never in the repository.
 *
 * The token needs one permission, Account > Workers R2 Storage > Edit.
 *
 * A failed upload does not fail the website: the site deploys, the log says the
 * live update was not published, and `pnpm release:ota` can publish it by hand.
 * Phones keep the update they have until a manifest is written, because
 * release-ota.mjs writes the manifest last.
 *
 * Native code changes still need the APK and a raised `nativeMin` in
 * ota-native.json first, exactly as with a release by hand.
 */

const BRANCH = 'main';
const env = process.env;

if (!env.CF_PAGES) process.exit(0);
if (env.CF_PAGES_BRANCH !== BRANCH) {
  console.log(`[ota] ${env.CF_PAGES_BRANCH ?? 'this branch'} is not ${BRANCH}: no live update published`);
  process.exit(0);
}
if (!env.CLOUDFLARE_API_TOKEN || !env.CLOUDFLARE_ACCOUNT_ID) {
  console.log('[ota] CLOUDFLARE_API_TOKEN or CLOUDFLARE_ACCOUNT_ID is not set on this Pages project: no live update published');
  process.exit(0);
}

console.log('[ota] main build: publishing the Android live update');
const result = spawnSync(process.execPath, ['scripts/release-ota.mjs', '--no-build'], {
  encoding: 'utf8',
  env,
  maxBuffer: 1 << 26,
  timeout: 10 * 60 * 1000,
});
const output = `${result.stdout ?? ''}${result.stderr ?? ''}${result.error ? `\n${result.error.message}` : ''}`;
process.stdout.write(output);
const published = result.status === 0;
if (!published) {
  console.log(`[ota] WARNING: live update NOT published (exit ${result.status ?? result.signal}). The website still deploys. Run \`pnpm release:ota\` by hand.`);
}

/*
 * The outcome, served with the site at /ota-status.json, so whoever merged can
 * see whether phones were sent this build without opening the Pages log. Only
 * the last lines of the release log go in, with anything that looks like an
 * account id or a key taken out. It is written after the upload, so it is never
 * part of the update itself.
 */
const secret = [env.CLOUDFLARE_API_TOKEN, env.CLOUDFLARE_ACCOUNT_ID].filter(Boolean);
const clean = (line) => secret.reduce((l, s) => l.split(s).join('[hidden]'), line).replace(/\b[0-9a-f]{32}\b/gi, '[hidden]');
/** The lines that say what went wrong, then how the run ended, without colour codes. */
function summary(text) {
  const lines = text
    .replace(/\x1B\[[0-9;]*m/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean);
  const errors = lines.filter((l) => /error|failed|✘|denied|unauthori[sz]ed|forbidden|\b40[13]\b/i.test(l)).slice(0, 15);
  return [...new Set([...errors, ...lines.slice(-15)])].map(clean);
}
try {
  writeFileSync(
    'dist/ota-status.json',
    JSON.stringify(
      {
        build: env.CF_PAGES_COMMIT_SHA?.slice(0, 7) ?? null,
        at: new Date().toISOString(),
        published,
        exit: result.status ?? result.signal ?? null,
        log: summary(output),
      },
      null,
      2,
    ),
  );
} catch {
  // A status file that cannot be written changes nothing else.
}
process.exit(0);
