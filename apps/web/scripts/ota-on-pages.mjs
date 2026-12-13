import { spawnSync } from 'node:child_process';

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
  stdio: 'inherit',
  env,
  timeout: 10 * 60 * 1000,
});
if (result.status !== 0) {
  console.log(`[ota] WARNING: live update NOT published (exit ${result.status ?? result.signal}). The website still deploys. Run \`pnpm release:ota\` by hand.`);
}
process.exit(0);
