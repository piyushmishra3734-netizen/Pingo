import { useProfile } from '@pingo/core';
import { useEffect, useRef } from 'react';

import { randomPic } from './gamerpics.js';

/**
 * Gives a random picture to a signed-in person whose profile has none.
 *
 * Setup already does this for new accounts; this covers everyone who made
 * theirs before pictures existed, the first time they open the app. Once per
 * session at most: a failed save is tried again next time, not in a loop.
 */
export function useGivePicture(signedInAs: string | undefined): void {
  const { service, profile, update } = useProfile();
  const tried = useRef(false);
  const needs = Boolean(signedInAs && profile && profile.id === signedInAs && !profile.avatarUrl);

  useEffect(() => {
    if (!needs || tried.current) return;
    tried.current = true;
    void (async () => {
      // The profile on screen can be this device's kept copy; a photo set on another device must not be overwritten.
      const fresh = await service.getMine();
      if (!fresh || fresh.id !== signedInAs || fresh.avatarUrl) return;
      await update({ avatarUrl: randomPic() });
    })().catch(() => undefined);
  }, [needs, service, update, signedInAs]);
}
