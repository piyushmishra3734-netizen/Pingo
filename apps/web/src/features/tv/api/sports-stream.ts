import type { SportsEvent } from '../types.js';

/**
 * The sports stream resolver.
 *
 * Tries MovieBox's live endpoint first, then FanCode, and falls back to an
 * embed. Both upstreams are currently unavailable from here:
 *
 *   - MovieBox's API has no live route — `/live`, `/live/list`, `/sports` all
 *     answer 404, and the home payload's `liveList` is empty.
 *   - FanCode's player is DRM (SHAKA + DRM), so no HLS URL can be extracted.
 *
 * The structure is here so a working upstream is one function away; until then
 * the caller gets `null` and shows the event without a stream.
 */
export async function resolveSportsStream(_event: SportsEvent): Promise<string | null> {
  return null;
}
