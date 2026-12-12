import { getSupabaseClient, isSupabaseConfigured } from '../../lib/supabase/client.js';

/**
 * Who the story "Mention" sheet offers.
 *
 * The server decides, through `mention_suggestions`: with nothing typed it
 * returns only the caller's friends (mutual, accepted follows); with two or more
 * characters it searches everyone the caller is allowed to see. The sheet used
 * to filter the chat's whole user list in the browser, which put every Pingo
 * user in front of anyone opening it.
 */
export interface MentionPerson {
  id: string;
  name: string;
  handle?: string;
  avatarUrl?: string;
  isFriend: boolean;
}

/** Typed text shorter than this searches friends only. */
export const MENTION_SEARCH_MIN = 2;

/**
 * `null` when this build has no Supabase (the demo and the dev lab), where the
 * sheet keeps its old local list. `undefined` when the call failed, so the sheet
 * can say so instead of falling back to everyone.
 */
export async function fetchMentionSuggestions(q: string | null): Promise<MentionPerson[] | null | undefined> {
  if (!isSupabaseConfigured()) return null;
  const term = q?.trim() || null;
  const { data, error } = await getSupabaseClient().rpc('mention_suggestions', { q: term, max_rows: 40 });
  if (error || !Array.isArray(data)) return undefined;
  return data.map((r) => ({
    id: r.id,
    name: r.display_name || r.username || 'Pingo user',
    ...(r.username ? { handle: r.username } : {}),
    ...(r.avatar_url ? { avatarUrl: r.avatar_url } : {}),
    isFriend: r.is_friend,
  }));
}
