import { useCallback, useEffect, useState } from 'react';

import { useT } from '../../features/i18n/useT.js';
import { useConfirm } from '../../components/ConfirmProvider.js';
import { Group, InfoRow, SettingsPage } from '../../features/settings/controls.js';
import { packInstalled, PACK_COUNT, PACK_SIZE_LABEL, removePack } from '../../features/chat/animated-emoji/pack.js';

/**
 * Storage.
 *
 * Real numbers, from the browser. `navigator.storage.estimate()` reports what
 * this origin is actually using, and Clear Cache actually deletes the Cache
 * Storage entries - so the figure moves afterwards.
 *
 * The breakdown by kind (media, voice, video) is **not** shown, because the
 * browser does not expose it. Inventing a split would be the kind of made-up
 * detail that looks like data and is not; the total is real, so the total is
 * what appears.
 *
 * Signing-in data is never cleared here. Wiping a session under a button
 * labelled "Clear Cache" would be a surprise ejection from the product.
 */
export function StorageScreen() {
  const t = useT();
  const [usage, setUsage] = useState<{ used: number; quota: number } | undefined>();
  const [clearing, setClearing] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [failed, setFailed] = useState(false);
  const confirm = useConfirm();
  const [emojiPack, setEmojiPack] = useState(packInstalled);

  const removeEmoji = async () => {
    const go = await confirm({
      title: 'Remove animated emoji?',
      description: `Frees ${PACK_SIZE_LABEL} on this device. They still animate when you are online, and you can download them again from the emoji picker.`,
      confirmLabel: 'Remove',
    });
    if (!go) return;
    await removePack();
    setEmojiPack(false);
    await measure();
  };

  const measure = useCallback(async () => {
    if (!navigator.storage?.estimate) return;
    const estimate = await navigator.storage.estimate();
    setUsage({ used: estimate.usage ?? 0, quota: estimate.quota ?? 0 });
  }, []);

  useEffect(() => {
    void measure();
  }, [measure]);

  const clear = async () => {
    const go = await confirm({
      title: 'Clear cached files?',
      description:
        'Removes downloaded media held on this device. You stay signed in, nothing is deleted from your account, and anything you open again is fetched fresh.',
      confirmLabel: 'Clear',
    });
    if (!go) return;

    setClearing(true);
    setFailed(false);
    try {
      const keys = await caches.keys();
      await Promise.all(keys.map((key) => caches.delete(key)));
      // The emoji pack was one of those caches: forget it too, so the picker offers it again.
      await removePack();
      setEmojiPack(false);
      setCleared(true);
      await measure();
    } catch {
      /*
       * `caches.delete` rejects in private windows and wherever storage is
       * blocked. It used to throw straight through this function, which left
       * the row saying "Clearing…" for the rest of the session with no reason
       * given - the spinner became the error message.
       */
      setFailed(true);
    } finally {
      setClearing(false);
    }
  };

  return (
    <SettingsPage title={t('page.storage')}>
      <Group
        title={t('page.storageDevice')}
        note="Reported by your browser for this site. It includes cached files and offline data."
      >
        <InfoRow label={t('page.storageUsed')} value={usage ? formatBytes(usage.used) : '-'} />
        <InfoRow
          label={t('page.storageAvailable')}
          value={usage ? formatBytes(usage.quota) : '-'}
        />
      </Group>

      <Group
        title="Animated emoji"
        note={
          emojiPack
            ? `${PACK_COUNT} animated emoji are saved on this device, so they play without internet.`
            : 'Not downloaded. Get them from the top of the emoji picker to use them offline.'
        }
      >
        {emojiPack ? (
          <InfoRow label="Remove download" value={PACK_SIZE_LABEL} onClick={() => void removeEmoji()} destructive />
        ) : (
          <InfoRow label="Downloaded" value="No" />
        )}
      </Group>

      <Group
        title={t('page.storageCache')}
        note={
          failed
            ? "Couldn't clear the cache. Some browsers block this in private windows - everything else is unaffected."
            : cleared
              ? 'Cleared. Your account and messages are untouched, only cached files were removed.'
              : 'Removes cached files only. You stay signed in and nothing is deleted from your account.'
        }
      >
        <InfoRow
          label={t('page.storageClear')}
          value={clearing ? 'Clearing…' : 'Clear'}
          onClick={() => void clear()}
          destructive
        />
      </Group>

      <p className="px-1 pb-4 text-caption text-text-tertiary">
        A breakdown by media, voice notes and videos is not shown because browsers do not
        report one. The total above is measured, not estimated by us.
      </p>
    </SettingsPage>
  );
}

/** Bytes to something a person can read. */
function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 MB';
  const units = ['B', 'KB', 'MB', 'GB'];
  const index = Math.min(units.length - 1, Math.floor(Math.log(bytes) / Math.log(1024)));
  const value = bytes / 1024 ** index;
  return `${value.toFixed(value >= 100 || index === 0 ? 0 : 1)} ${units[index]}`;
}
