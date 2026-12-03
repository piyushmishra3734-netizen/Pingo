import { Capacitor } from '@capacitor/core';

import { BUILD_ID } from './build-id.js';

/**
 * The app's half of live updates in the Android app (CapacitorUpdater, see
 * capacitor.config.ts).
 *
 * - `notifyAppReady()`: this bundle started. Without it inside ten seconds the
 *   plugin decides the update is broken and goes back to the previous one -
 *   so it is called as soon as the app has rendered, and nowhere else.
 * - `setCustomId(BUILD_ID)`: which web build this is. The update server
 *   compares it with the newest one, so a phone already on it is told
 *   "up to date" instead of being handed the same files again.
 *
 * In a browser this does nothing; the service worker updates the web.
 */
export function confirmLiveUpdate(): void {
  if (!Capacitor.isNativePlatform()) return;
  void import('@capgo/capacitor-updater')
    .then(async ({ CapacitorUpdater }) => {
      await CapacitorUpdater.notifyAppReady();
      await CapacitorUpdater.setCustomId({ customId: BUILD_ID }).catch(() => undefined);
    })
    .catch(() => {
      // An APK from before the updater: nothing to confirm.
    });
}
