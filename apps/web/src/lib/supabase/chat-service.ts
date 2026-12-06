/**
 * `ChatService`, implemented on Supabase.
 *
 * Reads and writes `conversations`, `conversation_members` and `messages` from
 * `supabase/migrations/20260725200000_messaging.sql`, and receives new messages
 * over Realtime. Like the other two services, this is the only file that knows
 * Supabase is behind the boundary.
 *
 * ## What is real, and what is not yet
 *
 * `ChatService` was designed against the whole product, so it has methods for
 * surfaces that have no schema behind them. Rather than pretend, each of those
 * returns empty and says so at its definition:
 *
 * | Area | State |
 * | --- | --- |
 * | Conversations, messages, sending, unread, realtime | **Real** |
 * | Contacts, user lookup, search | **Real**, from `profiles` |
 * | Presence | Not built - everyone reads as offline |
 * | Reactions, typing | Not persisted - no-ops, see below |
 * | Calls, gallery, moments, notifications | Empty - no tables yet |
 * | Settings | In memory for the session only |
 *
 * A no-op that silently claims success is the kind of thing that gets
 * discovered a month later, so each one is marked and none of them lie about
 * having stored anything.
 */

import type {
  AiChatSummary,
  AiCommand,
  AiGoal,
  AiLibraryItem,
  AiMood,
  AiSource,
  AppNotification,
  Attachment,
  CallOutcome,
  CallRecord,
  ChatEvent,
  ChatList,
  ChatService,
  ConnectionState,
  Conversation,
  ConversationFlags,
  ConversationId,
  CurrentUser,
  GalleryItem,
  Message,
  MessageId,
  MessageReceipt,
  StartupSnapshot,
  Moment,
  OutgoingMessage,
  Reaction,
  ReadReceipt,
  SearchResult,
  PingView,
  Unsubscribe,
  User,
  UserId,
  UserSettings,
  Presence,
  PresenceState,
  LiveDrawLink,
} from '@pingo/core';

import {
  adoptAccountKey,
  openRecord,
  openRow,
  openRows,
  UNREADABLE,
  publishDeviceKey,
  purgeUnsealedCache,
  readMessageRowsBefore,
  takeUnhealedAll,
  takeUnhealedFor,
  verifyRowStore,
  writeMessageRows,
  type RowStoreIntegrity,
  sealRecord,
} from '../crypto/session.js';
import { deviceIdentity } from '../crypto/keys.js';
import { shouldTrustCache } from '../egress-rules.js';
import { callRecordFrom } from '../../features/calls/call-log-rules.js';
import {
  STORE,
  extendRun,
  localDelete,
  localGet,
  localKeys,
  localSet,
  messageRowKey,
  messageRowRange,
  type RowRun,
} from '../local/db.js';
import { enqueue, flush, pending } from '../local/outbox.js';
import { recordMetric } from '../net-metrics.js';
import { hasHeldRead, heldRead, holdRead, releaseRead } from '../../features/chat/read-cursor.js';
import { startMediaReaper, uploadClaims } from '../../features/chat/media-reaper.js';
import { toChatQuality, toStandardQuality } from '../../features/chat/media-quality.js';
import { putMedia } from '../../features/chat/video-vault.js';
import { isR2Path, r2PathFromSignedUrl, r2Sign, r2SignShort, r2Upload, type R2Kind } from '../r2-media.js';
import { mediaTooLarge, type DrawingAnchor, type MediaKind } from '@pingo/core';
import { cachePrivacyRules, readReceiptsOn } from '../../features/settings/privacy-flags.js';
import { refreshPresenceStatus } from '../../features/presence/status.js';
import { getSupabaseClient, type PingoSupabaseClient } from './client.js';
import { getRealtimeHub } from './realtime-hub.js';
import { startHeartbeat } from '../../features/presence/heartbeat.js';
import { PresenceHub, type ChatActivity } from './presence.js';
import { clearFriendsListening, setFriendListening } from '../../features/music/listening.js';
import { clearFriendsWatching, setFriendWatching } from '../../features/tv/watching.js';
/*
 * The same file the Edge Function matches with, imported rather than copied.
 *
 * Both sides have to agree on what counts as a request for a picture: the
 * server decides whether to draw one, the client decides what to say it is
 * doing while that happens, and a second regex here would drift into promising
 * a picture that never comes. It is pure - no Deno, no network - which is why
 * it can live in a function directory and still be read from here, exactly as
 * `verify:image-intent` reads it.
 */
import { appendAiDraft, clearAiDraft, registerAiStop, setAiDraftSources, setAiMood } from '../../features/ai/ai-draft.js';
import { aiSnippet, toAiGoal } from '../../features/ai/ai-recents.js';
import { imagePrompt } from '../../../../../supabase/functions/ai-chat/image-intent.js';

import type { ConversationRow, Database, MessageRow, ProfileRow } from './types.js';
import { hiddenByBlock } from '../../features/safety/blocks.js';
import { storedUserId } from './stored-session.js';
import { ghostRow } from './ghost.js';

/**
 * Whether this draft carries bytes rather than only words.
 *
 * The outbox cannot hold media: a `File` or a `Blob` is a handle into the page
 * that is gone the moment the tab reloads, so queueing one would promise a
 * delivery it could not keep. Both places that decide whether to queue ask this,
 * and they used to ask it in two different ways.
 */
function hasMediaDraft(draft: OutgoingMessage): boolean {
  return Boolean(draft.photo ?? draft.ping ?? draft.voice ?? draft.document ?? draft.sticker);
}

/**
 * One preview row, plus the emptiness answer the server reports alongside it.
 *
 * `has_messages` is whether any message row has *ever* existed in the thread -
 * over the whole table, not the visible window, so a cleared chat still reads
 * as real. Optional here so an older server that does not send it reads as
 * "unknown" rather than "empty": unknown keeps every chat visible, which is
 * what every build before this rule did.
 */
type ConversationPreviewRow = Database['public']['Functions']['conversation_previews']['Returns'][number] & {
  has_messages?: boolean;
};

/** Until a settings table exists, these are what every session starts from. */
const DEFAULT_SETTINGS: UserSettings = {
  appearance: 'system',
  notifications: {
    messages: true,
    calls: true,
    mentions: true,
    quietHours: false,
    quietHoursStart: '22:00',
    quietHoursEnd: '07:00',
  },
  privacy: {
    presenceVisibility: 'everyone',
    readReceipts: true,
    typingIndicators: true,
    lastSeen: true,
  },
  reducedMotion: false,
};

/**
 * The columns `toUser` actually reads.
 *
 * Measured on a live session: `select('*')` on this table was 126 kB of a
 * 199 kB total - 63% of everything the app fetched - because `listContacts`
 * asks for a hundred rows and the row carries a bio, a cover and the rest of a
 * profile screen that a name and an avatar do not need. Five columns instead
 * of the table.
 *
 * Anything rendering a full profile reads it separately and by id, which is
 * one row rather than a hundred.
 */
/** A direct chat that could not be named: its people were not read, so it fell back to a placeholder. */
const hasUnnamed = (list: Conversation[]): boolean => list.some((c) => c.kind === 'direct' && c.title === 'Conversation');

const USER_COLUMNS = 'id,display_name,username,avatar_url,created_at,ghost_look';

/**
 * Exactly what `toUser` reads, so a caller cannot be asked for more.
 *
 * Written as a `Pick` rather than the whole row because the whole row is what
 * the cost was: the type said "a profile" and every call site obliged by
 * fetching one. A full `ProfileRow` still satisfies this, so the screens that
 * genuinely have one pass it unchanged.
 */
type UserRow = Pick<ProfileRow, 'id' | 'display_name' | 'username' | 'avatar_url' | 'created_at'> & { ghost_look?: boolean | null };

/**
 * The status somebody shows everyone, if it is one of the two that are not
 * "here".
 *
 * `online_status` decides whether there is one at all, and `presence_status`
 * only which. Every build of the app writes the first; only current builds
 * write the second - so a person who went back to online from an older build
 * has a stale `dnd` sitting beside `online_status = true`, and reading the
 * status first would put a bar on somebody who is right there. With activity
 * off and no usable status, it reads as invisible, which is what it meant.
 */
function shownStatus(row: {
  online_status?: boolean | null;
  presence_status?: string | null;
}): 'invisible' | 'dnd' | undefined {
  if (row.online_status !== false) return undefined;
  return row.presence_status === 'dnd' ? 'dnd' : 'invisible';
}

/**
 * The operator's chosen last seen, as presence.
 *
 * A date (what the picker writes) becomes an ordinary offline presence at that
 * moment, so it reads exactly like a real one - "yesterday at 10:30 PM" today,
 * a weekday next week. Anything else is shown as written.
 */
function customPresence(custom: string): Presence {
  const at = Date.parse(custom);
  return Number.isFinite(at) ? { state: 'offline', lastSeenAt: at } : { state: 'offline', lastSeenAt: 0, label: custom };
}

function toUser(shown: UserRow, lastSeenAt?: number, status?: 'invisible' | 'dnd', custom?: string): User {
  const row = ghostRow(shown);
  return {
    id: row.id,
    name: row.display_name,
    handle: row.username,
    avatarUrl: row.avatar_url ?? undefined,
    /*
     * Offline until Realtime says otherwise - a green dot that means nothing is
     * worse than no dot at all.
     *
     * `lastSeenAt` is when one of this person's devices last opened PINGO, read
     * from `device_keys`. It used to be the profile's `created_at`, which meant
     * the header confidently reported "last seen" as the day the account was
     * made and never changed again. Falling back to `created_at` when the
     * person has no device row is deliberate: it is the only timestamp we hold
     * for someone who has not signed in since devices were recorded, and it is
     * at least a real moment they existed.
     */
    /*
     * A chosen status wins over any timestamp, and carries none: the account's
     * creation date was being shown as "last seen" for everybody who had turned
     * activity off, which is the one thing hiding it was supposed to prevent.
     */
    presence: custom
      ? customPresence(custom)
      : status
        ? { state: status, lastSeenAt: 0 }
        : presenceFrom(lastSeenAt ?? Date.parse(row.created_at)),
  };
}

/**
 * How long after somebody's last heartbeat they are still called online.
 *
 * The heartbeat runs once a minute while the app is in front, so two minutes is
 * one missed beat plus room for a slow write - long enough that a tunnel or a
 * lock screen does not blink somebody offline and back, short enough that
 * "online" still means they are there. A person who quits is grey within two
 * minutes, which is the promise this makes.
 */
const PRESENCE_WINDOW_MS = 120_000;

/**
 * How long a last-seen read stands before it is asked again.
 *
 * The heartbeat behind the column writes once a minute, so a fresher answer
 * than this does not exist to be fetched. See `#lastSeenFor`.
 */
const LAST_SEEN_TTL_MS = 60_000;

/**
 * How long the contacts list stands before it is read again.
 *
 * It answers "who else exists", which changes when somebody signs up. Five
 * minutes of that being stale is invisible; a hundred rows on every resume is
 * not. See `listContacts`.
 */
const CONTACTS_TTL_MS = 5 * 60_000;

/**
 * Presence from a timestamp, for everyone Realtime has not spoken about.
 *
 * This used to be a flat `offline`, on the reasoning that a green dot which
 * means nothing is worse than no dot at all. That was right when the column
 * behind it was the moment a session *started* - it could be hours stale and
 * said nothing about now. With a heartbeat keeping it to within a minute the
 * same column answers the question honestly, and a socket is no longer the only
 * evidence that somebody is here: presence is missed entirely for anyone whose
 * roster row loads before their presence event, and for anyone connected to a
 * different realtime node.
 *
 * A live socket still overrides this wherever there is one - it is instant and
 * this is not.
 */
function presenceFrom(lastSeenAt: number): { state: PresenceState; lastSeenAt: number } {
  const fresh = Number.isFinite(lastSeenAt) && Date.now() - lastSeenAt < PRESENCE_WINDOW_MS;
  return { state: fresh ? 'online' : 'offline', lastSeenAt };
}

/**
 * Postgres timestamps, including the two that are not dates.
 *
 * `infinity` is how "muted forever" is stored, and `Date.parse` returns NaN for
 * it - which would silently become "muted until an invalid date" and compare
 * false against every clock, quietly unmuting the chat.
 */
function parseTimestamp(value: string): number {
  if (value === 'infinity') return Number.POSITIVE_INFINITY;
  if (value === '-infinity') return Number.NEGATIVE_INFINITY;
  return Date.parse(value);
}

/** Postgres real[] sometimes arrives as a number[], sometimes as a stringy list. */
function normalizeWaveform(raw: unknown): number[] {
  if (Array.isArray(raw)) {
    return raw
      .map((v) => Number(v))
      .filter((v) => Number.isFinite(v))
      .map((v) => Math.max(0, Math.min(1, v)));
  }
  if (typeof raw === 'string' && raw.length > 2) {
    try {
      const parsed = JSON.parse(raw.replace(/^\{/, '[').replace(/\}$/, ']')) as unknown;
      return normalizeWaveform(parsed);
    } catch {
      return [];
    }
  }
  return [];
}

/**
 * The attachment a row carries, if any.
 *
 * Voice notes and documents both become attachments, because the bubble already
 * renders those. Both leave the URL empty for the signing pass to fill in - a
 * page signs one bucket per request rather than one row at a time.
 */
function toAttachments(row: MessageRow): Attachment[] {
  // A purged row still becomes an attachment, for the reason set out on the
  // photo branch below: no attachment means no bubble, and no bubble means the
  // copy on this device is never asked for.
  if (row.kind === 'voice' && (row.voice_path || row.media_purged_at)) {
    return [
      {
        id: row.id,
        kind: 'audio',
        url: '',
        duration: row.voice_duration ?? 0,
        waveform: normalizeWaveform(row.voice_waveform),
        // Path survives even when the signed URL is empty or expires. It is
        // gone only once the object itself is.
        ...(row.voice_path ? { storagePath: row.voice_path } : {}),
      },
    ];
  }

  if (row.kind === 'document' && (row.file_path || row.media_purged_at)) {
    return [
      {
        id: row.id,
        kind: 'file',
        url: '',
        fileName: row.file_name ?? 'Document',
        // The generic type is what a server falls back to when it cannot tell,
        // so it is the honest value here rather than an empty string.
        mimeType: row.file_mime ?? 'application/octet-stream',
        ...(row.file_path ? { storagePath: row.file_path } : {}),
        ...(row.file_size !== null ? { size: row.file_size } : {}),
      },
    ];
  }

  return [];
}

/**
 * The group rules, in the words a person should read.
 *
 * The functions raise custom SQLSTATEs rather than messages, so the rule lives
 * in one place and every client says the same thing about it. Mapping them here
 * rather than showing `error.message` also stops a Postgres string - schema
 * names, function names, a hint about granting privileges - from reaching a
 * screen.
 */
const GROUP_ERRORS: Record<string, string> = {
  GR001: 'That group name will not work. Try something between 1 and 60 characters.',
  GR002: 'You can only add friends to a group. Send them the invite link instead.',
  GR003: 'Only an admin can do that.',
  GR004: 'Use Leave group to leave.',
  GR005: 'Make someone else an admin before you step down.',
  GR006: 'That invite link is no longer valid.',
};

function groupError(error: { code?: string; message?: string }): Error {
  return new Error(
    (error.code ? GROUP_ERRORS[error.code] : undefined) ?? 'That did not work. Try again.',
  );
}

/** How many changed rows one delta will accept before giving up on itself. */
const DELTA_LIMIT = 200;

/**
 * How long one conversation read answers for the next.
 *
 * A blink. Long enough to fold the burst of realtime events a single send
 * produces, short enough that nobody could observe a row being stale.
 */
const CONVERSATION_COALESCE_MS = 300;

/**
 * How long a patched chat list may go without a whole read.
 *
 * `#patchList` only re-reads conversations whose messages or read cursors
 * moved. Streaks lapse at midnight and names and faces change without either,
 * so the cached rows of quiet chats are refreshed in full at most this often.
 */
const LIST_FULL_READ_MS = 6 * 60 * 60 * 1000;

/** First and longest wait between outbox resends on a line that keeps dropping. */
/** Pauses between the quiet inline retries of an insert that hit a flaky moment. */
const SEND_RETRY_MS = [250, 900];

/**
 * Whether a failed insert is worth trying again.
 *
 * A refusal (permission, constraint, rule) will be refused again. Everything else
 * is the line or the load: no error code at all, a statement timeout (57014), a
 * lock or serialisation clash, too many connections, a restarting server, a
 * dropped connection class, an expired token.
 */
function isTransientSendError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  const code = error.code ?? '';
  if (!code) return true;
  if (code === 'PGRST301' || code === 'PGRST302') return true;
  if (/^(57014|57P0[1-3]|53300|53400|40001|40P01|55P03|08.{3}|PGRST00[0-3]|XX000)$/.test(code)) return true;   // PGRST000-003: the API could not reach or read the database for a moment
  return /jwt expired|timeout|timed out|network|fetch/i.test(error.message ?? '');
}

/** How long a file already on R2 may be reused by the retry of the send it was uploaded for. The reaper waits two hours. */
const UPLOAD_REUSE_MS = 30 * 60_000;
/** And for how long after its first message exists, for the other chats of the same share. */
const SHARED_REUSE_MS = 2 * 60_000;

const RETRY_FIRST_MS = 2000;
const RETRY_MAX_MS = 30_000;

/**
 * Minimum gap between read-mark writes for one conversation.
 *
 * Eight seconds: an active thread's per-message marks fold into one trailing
 * write, while "Seen" still lands promptly by chat standards. The badge is
 * local and immediate regardless - this only paces the server write and its
 * Realtime echo to every member.
 */
const READ_MARK_MIN_GAP_MS = 8_000;

/**
 * How many messages the cached page keeps as live ones are appended.
 *
 * Matches the page `useMessages` asks for, so a thread opened from cache shows
 * the same window it would have fetched. Larger would make every open slower
 * for history the screen does not show; smaller would drop messages that were
 * on screen a moment ago.
 */
const MESSAGE_PAGE_CACHE = 50;

/**
 * How many of the list's top chats get their newest page read ahead of the
 * tap - see `#prefetchNewest`. The top of the list is where the tap lands.
 */
const PREFETCH_THREADS = 5;

/**
 * How long a finished newest-page read answers later callers - see
 * `listMessages`. Only ever with the socket up, and any event for the thread
 * retires it sooner; this is the ceiling, not the rule.
 */
const NEWEST_PAGE_REUSE_MS = 30_000;

/** Before any message. A cursor that has never advanced. */
const EPOCH = '1970-01-01T00:00:00Z';

/**
 * Folds changed messages into a cached page.
 *
 * Replace by id, append what is new, and keep the page in creation order  - 
 * changes arrive ordered by `updated_at`, which for an edited message says
 * nothing about where it belongs on screen.
 *
 * The page is not trimmed back to fifty. A conversation that gained ten
 * messages should show sixty rather than silently dropping the ten oldest,
 * which would look like history disappearing while somebody was reading it.
 */
function mergeMessages(cached: Message[], changed: Message[]): Message[] {
  const byId = new Map(cached.map((m) => [m.id, m]));
  for (const message of changed) byId.set(message.id, message);
  return [...byId.values()].sort((a, b) => a.createdAt - b.createdAt);
}

/**
 * The stretch of storage keys a page occupies.
 *
 * A page from the server is gapless within itself, which is the only reason
 * any of this can be tracked cheaply: the run bookkeeping never has to inspect
 * a page, only its two ends.
 */
function runOf(conversationId: ConversationId, page: Message[]): RowRun {
  const oldest = page[0]!;
  const newest = page[page.length - 1]!;
  return {
    from: messageRowKey(conversationId, oldest.createdAt, oldest.id),
    to: messageRowKey(conversationId, newest.createdAt, newest.id),
  };
}

/** The furthest of the others' delivered cursors (reading counts as delivered), or undefined. */
function furthestDelivered(others: { last_read_at: string; last_delivered_at?: string | null }[]): number | undefined {
  let furthest: number | undefined;
  for (const m of others) {
    const at = Math.max(Date.parse(m.last_read_at) || 0, m.last_delivered_at ? Date.parse(m.last_delivered_at) : 0);
    if (at > 0 && (furthest === undefined || at > furthest)) furthest = at;
  }
  return furthest;
}

/** The high-water mark to store, never moving backwards. */
function newestUpdatedAt(rows: MessageRow[], fallback: string): string {
  let newest = fallback;
  for (const row of rows) {
    const at = row.updated_at ?? row.created_at;
    if (at > newest) newest = at;
  }
  return newest;
}

export function toMessage(row: MessageRow, readAt: number | undefined, deliveredAt?: number): Message {
  const at = Date.parse(row.created_at);
  return {
    id: row.id,
    conversationId: row.conversation_id,
    authorId: row.sender_id,
    body: row.body,
    createdAt: Date.parse(row.created_at),
    /*
     * From the other side's two cursors: read once their read cursor has
     * passed it, delivered once their delivered cursor has (it reached one of
     * their devices - 20261203000000_delivered_receipts), sent before that.
     */
    status:
      readAt !== undefined && at <= readAt ? 'read'
      : deliveredAt !== undefined && at <= deliveredAt ? 'delivered'
      : 'sent',
    /*
     * A voice note arrives as an audio attachment rather than as a field of its
     * own, because the bubble already renders one - a parallel `voice` shape
     * would be a second thing meaning the same thing. The URL is empty until
     * `#signMedia` fills it in, one pass per page rather than one per row.
     */
    attachments: toAttachments(row),
    reactions: [],
    // Group membership lines ("Ali added Baani") — plaintext, centred captions.
    ...(row.kind === 'system' ? { system: true as const } : {}),
    ...(row.edited_at ? { editedAt: Date.parse(row.edited_at) } : {}),
    // The conversation's timer, stamped onto this message when it was sent. The
    // client hides it the moment this passes rather than waiting for the sweep.
    ...(row.expires_at ? { expiresAt: Date.parse(row.expires_at) } : {}),
    ...(row.reply_to_id ? { replyToId: row.reply_to_id } : {}),
    // The row survives deletion so replies quoting it keep an anchor. The
    // server already emptied the body; this is what draws the tombstone, and
    // the timestamp is the deletion's own - see `Message.deletedAt`.
    ...(row.deleted_at
      ? { deleted: true, deletedAt: Date.parse(row.deleted_at) }
      : {}),
    // `media_url` is the sticker's image; `body` stays its emoji, so a client
    // that cannot render one still shows something meaningful.
    ...(row.kind === 'sticker' && row.media_url
      ? { sticker: { id: row.id, url: row.media_url } }
      : {}),
    /*
     * A Ping carries no URL - see `PingRef`. `gone` folds together exhausted,
     * saved and expired, because the thread should not tell you which.
     */
    ...(row.kind === 'snap'
      ? {
          ping: {
            // One or two. Older rows predate the choice and were sent as two.
            views: row.view_limit ?? 2,
            expiresAt: row.snap_expires_at ? Date.parse(row.snap_expires_at) : 0,
            gone:
              row.snap_path === null ||
              row.snap_consumed_at !== null ||
              (row.snap_expires_at !== null && Date.parse(row.snap_expires_at) < Date.now()),
          },
        }
      : {}),
    /*
     * A photo's URL is filled in afterwards by `#signPhotos`, which signs a
     * whole page in one pass. Signing here would mean an await per row and a
     * request per row for a thread that renders fifty of them.
     */
    /*
     * `media_purged_at` and not just the path, because the server's copy is
     * meant to go and this device's is meant to stay.
     *
     * Keying on `photo_path` alone meant a purged row produced no `photo` at
     * all, so `PhotoBubble` never mounted, so the vault was never asked - and
     * the picture vanished from the thread of the very recipient who had
     * downloaded it. The local-first lifecycle deleted the copy it was built to
     * protect. The bubble is mounted with no path instead, which is exactly the
     * "ask the device" case `useOfflineMedia` already handles.
     */
    ...(row.kind === 'photo' && (row.photo_path || row.media_purged_at)
      ? {
          photo: {
            ...(row.view_limit ? { viewLimit: row.view_limit } : {}),
            ...((d) => (d && typeof d.messageId === 'string' ? { drawing: d } : {}))(
              (row.meta as { drawing?: DrawingAnchor } | null)?.drawing,
            ),
            // Kept even though the URL is not: this is what a cached page
            // re-signs from once the hour is up. Absent once the object is
            // gone, which is how the bubble tells "deleted" from "not signed
            // yet".
            ...(row.photo_path ? { storagePath: row.photo_path } : {}),
          },
        }
      : {}),
    // The structured kinds are read straight off `meta`, which is the shape the
    // client wrote and the only thing that reads it.
    ...(row.kind === 'location' && row.meta
      ? { location: row.meta as unknown as Message['location'] }
      : {}),
    ...(row.kind === 'contact' && row.meta
      ? { contact: row.meta as unknown as Message['contact'] }
      : {}),
    ...(row.kind === 'event' && row.meta
      ? { event: row.meta as unknown as Message['event'] }
      : {}),
    ...(row.kind === 'call' && row.meta
      ? { call: row.meta as unknown as Message['call'] }
      : {}),
    /*
     * Not keyed on `kind`, unlike everything above it.
     *
     * A story reply is a text message that happens to carry a tag, so there is
     * no kind to match on - the presence of `storyId` in `meta` is the whole
     * signal.
     */
    ...((row.meta as { storyId?: string } | null)?.storyId
      ? { storyReply: { storyId: (row.meta as { storyId: string }).storyId } }
      : {}),
    // Same shape of thing as a story reply: a note on an ordinary message
    // rather than a kind of its own, so it is keyed on presence, not on `kind`.
    ...((row.meta as { videoEdit?: Message['videoEdit'] } | null)?.videoEdit
      ? { videoEdit: (row.meta as { videoEdit: Message['videoEdit'] }).videoEdit }
      : {}),
    // The assistant's own note on its reply (sources, a drawn picture's prompt), from `meta.ai`.
    ...((ai) => (ai ? { aiMeta: ai } : {}))(row.sender_id === PINGO_AI_USER_ID ? aiMetaOf(row.meta) : undefined),
    ...((row.meta as { viaAi?: boolean } | null)?.viaAi === true ? { viaAi: true } : {}),
  };
}

/**
 * The cards under an AI reply, checked one by one. Written by the server from the
 * catalogues, read as untrusted: pictures only from https, text clipped, and
 * anything malformed simply left out.
 */
function aiCardsOf(raw: unknown): NonNullable<NonNullable<Message['aiMeta']>['cards']> {
  if (!Array.isArray(raw)) return [];
  const text = (v: unknown, n: number) => (typeof v === 'string' ? v.slice(0, n) : '');
  const https = (v: unknown) => (typeof v === 'string' && /^https:\/\//.test(v) ? v.slice(0, 300) : '');
  const tmdbPath = (v: unknown) => (typeof v === 'string' && /^\/[\w.-]+\.(jpg|png|webp)$/i.test(v) ? v : '');
  const out: NonNullable<NonNullable<Message['aiMeta']>['cards']> = [];
  for (const c of raw.slice(0, 12) as Record<string, unknown>[]) {
    if (!c || typeof c !== 'object') continue;
    if (c.t === 'song' && typeof c.id === 'string' && /^[\w-]{1,32}$/.test(c.id) && text(c.n, 100)) {
      out.push({ t: 'song', id: c.id, n: text(c.n, 100), a: text(c.a, 80), i: https(c.i), s: Math.max(0, Math.round(Number(c.s) || 0)) });
    } else if (c.t === 'title' && typeof c.id === 'number' && (c.y === 'movie' || c.y === 'tv') && text(c.n, 100)) {
      out.push({ t: 'title', id: c.id, y: c.y, n: text(c.n, 100), yr: Number(c.yr) || 0, b: tmdbPath(c.b), p: tmdbPath(c.p), r: Math.round((Number(c.r) || 0) * 10) / 10, o: text(c.o, 140) });
    }
  }
  return out;
}

/**
 * `meta.ai`, checked. Written by the server, but read as untrusted: only
 * http(s) links become sources, so a bad row can never put a `javascript:` URL
 * under a reply.
 */
export function aiMetaOf(meta: unknown): Message['aiMeta'] {
  const ai = (meta as { ai?: unknown } | null)?.ai as
    | { sources?: unknown; actions?: unknown; cards?: unknown; image?: { revisedPrompt?: unknown; model?: unknown } }
    | undefined;
  if (!ai || typeof ai !== 'object') return undefined;
  const sources = Array.isArray(ai.sources)
    ? ai.sources
        .filter(
          (s): s is { title?: unknown; url: string } =>
            !!s && typeof (s as { url?: unknown }).url === 'string' && /^https?:\/\//i.test((s as { url: string }).url),
        )
        .slice(0, 12)
        .map((s) => ({ title: typeof s.title === 'string' && s.title.trim() ? s.title.trim() : hostOf(s.url), url: s.url }))
    : [];
  const image =
    ai.image && typeof ai.image === 'object'
      ? {
          ...(typeof ai.image.revisedPrompt === 'string' ? { revisedPrompt: ai.image.revisedPrompt } : {}),
          ...(typeof ai.image.model === 'string' ? { model: ai.image.model } : {}),
        }
      : undefined;
  const mood = typeof (ai as { mood?: unknown }).mood === 'string' && AI_MOODS.has((ai as { mood: string }).mood)
    ? ((ai as { mood: string }).mood as AiMood)
    : undefined;
  // Task ids only, and only ones shaped like ids: the card looks each one up itself.
  const actions = Array.isArray(ai.actions)
    ? ai.actions.filter((id): id is string => typeof id === 'string' && /^[0-9a-f-]{36}$/i.test(id)).slice(0, 4)
    : [];
  const cards = aiCardsOf(ai.cards);
  if (!sources.length && !image && !mood && !actions.length && !cards.length) return undefined;
  return {
    ...(sources.length ? { sources } : {}),
    ...(image ? { image } : {}),
    ...(mood ? { mood } : {}),
    ...(actions.length ? { actions } : {}),
    ...(cards.length ? { cards } : {}),
  };
}

const AI_MOODS = new Set<string>(['default', 'happy', 'excited', 'thinking', 'surprised', 'sleepy', 'confused', 'sad', 'angry', 'listening', 'talking']);

function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, '');
  } catch {
    return url;
  }
}

/**
 * How many times one `listMessages` call may read to fill its page.
 *
 * A ceiling rather than a target: the loop exists to absorb messages hidden
 * after the database limit, and hiding a whole page of them is not a case worth
 * an unbounded read. Reaching this returns a short page, which the caller reads
 * as the end of history - wrong, but bounded, and better than a loop that can
 * run forever against a thread somebody has emptied for themselves.
 */
const MAX_PAGE_READS = 5;

/** Snaps live in a private bucket; the `snaps` migration explains why. */
/**
 * Where each kind of chat media goes on R2. The bucket names below are
 * Supabase's, kept for the files that are still there and as the fallback when
 * the Worker cannot take an upload; a stored path starting `r2:` is on R2.
 */
const R2_KIND: Record<string, R2Kind> = { photos: 'photo', voice: 'voice', documents: 'doc', snaps: 'snap' };

const SNAP_BUCKET = 'snaps';

/** Photos live in their own private bucket. See the `photo_messages` migration. */
const PHOTO_BUCKET = 'photos';

/** Voice notes, same arrangement and for the same reasons. */
const VOICE_BUCKET = 'voice';

/** Documents, likewise. */
const DOCUMENT_BUCKET = 'documents';

/**
 * A photo's signed URL: longer than a snap's minute, because a photo is meant
 * to be scrolled back to. Still finite - a URL that never expires is a copy
 * that outlives the message.
 *
 * Six hours, and remembered across launches (see `persistentUrlCache`).
 * An hour, held in memory, meant every launch minted a fresh token for every
 * photo on screen - a new URL, so the browser fetched the same picture again
 * although it was uploaded as immutable. Measured 2026-09-29: 62 photos pulled
 * 693 times in a day, 105 MB of egress. Reusing a URL is what lets the HTTP
 * cache answer.
 */
const PHOTO_URL_TTL_SECONDS = 6 * 60 * 60;

/**
 * A picture's file extension, from what it actually is.
 *
 * Anything unrecognised becomes `jpg`, which is what the upload's content type
 * falls back to as well - the name and the type saying the same wrong thing is
 * better than them disagreeing.
 */
function imageExtension(mime: string | undefined): string {
  const subtype = (mime ?? '').toLowerCase().split('/')[1]?.split(';')[0]?.trim();
  if (!subtype) return 'jpg';
  if (subtype === 'jpeg') return 'jpg';
  return /^[a-z0-9]+$/.test(subtype) ? subtype : 'jpg';
}

/**
 * The bucket key hiding inside a signed storage URL.
 *
 * For threads cached before the path was kept alongside the URL. Their entries
 * carry an expired URL and nothing to re-sign from, so without this they stay
 * broken until something else in the conversation changes - which on a quiet
 * chat may be never. The path is right there in the URL; taking it back is
 * exact, and it makes every already-cached thread heal on its next read.
 */
function pathFromSignedUrl(url: string | undefined, bucket: string): string | undefined {
  if (!url) return undefined;
  // A link to a file on R2 carries its stored path in the same shape.
  const onR2 = r2PathFromSignedUrl(url);
  if (onR2) return onR2;
  try {
    const { pathname } = new URL(url);
    const marker = `/object/sign/${bucket}/`;
    const at = pathname.indexOf(marker);
    if (at === -1) return undefined;
    return decodeURIComponent(pathname.slice(at + marker.length)) || undefined;
  } catch {
    // Not a URL we minted. Nothing to recover, and nothing to report either.
    return undefined;
  }
}

/**
 * A minute. The URL only has to outlive the fetch that immediately follows it;
 * anything longer is a window where a shared link outlives the snap.
 */
const SNAP_URL_TTL_SECONDS = 60;

/**
 * How long an unopened snap survives on the server.
 *
 * 24 hours, matching how long a story lasts. The server enforces this in
 * `open_snap` regardless of whether the cleanup job has run, so an expired snap
 * is unreadable the moment it expires even if its bytes linger a few minutes.
 */
const SNAP_EXPIRY_MS = 24 * 60 * 60 * 1000;

/** What each kind says. Titles come from the actor's live name, not the row. */
const NOTIFICATION_COPY: Record<string, { body: string }> = {
  follow_request: { body: 'wants to follow you' },
  follow_accepted: { body: 'accepted your follow request' },
  message: { body: 'sent you a message' },
  ping: { body: 'sent you a Ping' },
  // The sender's two. Never "photo received" - a Ping is not a photo, and the
  // word is the whole point of the feature having a name.
  ping_opened: { body: 'opened your Ping' },
  ping_replayed: { body: 'replayed your Ping' },
  story: { body: 'posted a story' },
  mention: { body: 'mentioned you' },
  voice: { body: 'sent a voice note' },
  call: { body: 'missed call' },
  // No actor, so this one is the whole sentence rather than a predicate hung
  // off somebody's name - see how the feed composes the others.
  new_device: { body: 'A new device signed in to your account' },
};

/*
 * Both live in `features/ai/ai-mentions` now.
 *
 * `mentionsPingoAi` is the test that decides whether a group message is
 * encrypted at all, and it could not be asserted from here - importing this
 * module pulls in the Supabase client, which needs a browser. A rule that
 * important should be checkable without one.
 */
import { mentionsPingoAi, PINGO_AI_USER_ID } from '../../features/ai/ai-mentions.js';
import { PINGO_FEEDBACK_USER_ID } from '../../features/feedback/feedback-bot.js';

export { mentionsPingoAi, PINGO_AI_USER_ID };

/**
 * Handles from a message body (`@anaya`, `@pingoai`).
 *
 * Used client-side for mention notifications: encrypted group bodies are not
 * readable on the server, so the sender resolves ids while plaintext is local
 * and ships them in `meta.mentionedUserIds`.
 */
export function extractMentionHandles(text: string): string[] {
  const found = new Set<string>();
  const re = /@([a-zA-Z0-9_]{2,32})\b/g;
  let match: RegExpExecArray | null;
  while ((match = re.exec(text))) {
    const handle = match[1]!.toLowerCase();
    // Both product forms of the bot — never a person to notify.
    if (handle === 'pingoai' || handle === 'pingo_ai') continue;
    found.add(handle);
  }
  return [...found];
}

export class SupabaseChatService implements ChatService {
  readonly #client: PingoSupabaseClient;

  #listeners = new Set<(event: ChatEvent) => void>();
  #connection: ConnectionState = 'connecting';
  #settings: UserSettings = { ...DEFAULT_SETTINGS };
  #channel: ReturnType<PingoSupabaseClient['channel']> | undefined;

  /** Cached so message mapping and conversation titles do not refetch people. */
  #people = new Map<UserId, User>();

  /**
   * Who the socket says is here, kept apart from the roster.
   *
   * Separate because the two are refreshed on different clocks: the roster is
   * re-read from the database and would otherwise overwrite live state every
   * time it loaded.
   */
  #livePresence = new Map<UserId, { state: PresenceState; lastSeenAt: number }>();

  /** Who is typing or recording, per conversation. Same argument as presence. */
  #liveTyping = new Map<ConversationId, { userIds: UserId[]; activity: ChatActivity }>();

  /**
   * AI conversation ids known to this session.
   *
   * Kind is also re-checked on the server row, but the set is the fast path and
   * a belt for cases where a re-select races membership. AI threads must never
   * go through E2EE - the model cannot read ciphertext.
   */
  #aiConversationIds = new Set<ConversationId>();
  /** The other answer, cached for the same reason. See `#isAiConversation`. */
  #nonAiConversationIds = new Set<ConversationId>();

  /**
   * The backing store for `Message.reactions`. docs/13 § 8.1.
   *
   * Not a second model - every `Message.reactions` handed to the UI is derived
   * from here, so there is one authoritative client state rather than two that
   * can disagree.
   */
  #reactions = new Map<MessageId, Reaction[]>();
  /**
   * Last-seen times already read, and when they were read.
   *
   * `seen` is absent for somebody with no device row or with activity hidden -
   * recorded all the same, so that "there is nothing here" is not re-asked on
   * every roster load.
   */
  #lastSeenAt = new Map<UserId, { at: number; seen?: number }>();
  /** The contacts read in flight or just finished. See `listContacts`. */
  #contacts: { at: number; work: Promise<User[]> } | undefined;

  /**
   * Optimistic toggles awaiting their echo. docs/13 § 8.2.
   *
   * Keyed by message, holding the newest intent and its revision. Without this
   * a stale confirmation overwrites newer intent: tap ❤️ then 👍, and the ❤️
   * echo arrives last and wins.
   */
  #pending = new Map<MessageId, { revision: number; emoji: string | undefined }>();
  #revision = 0;

  /** Messages this user deleted for themselves. Filtered out of every read. */
  #hidden = new Set<MessageId>();

  /**
   * Did every message in the page just fetched decrypt?
   *
   * Set by the fetch and read by the caller that decides whether to cache. A
   * page with an undecryptable message in it is not written to disk, because a
   * cached placeholder is served before the network and turns a passing
   * failure into a permanent one.
   */
  #pageFullyDecrypted = true;

  /** Newest updated_at seen in the last full page. Seeds the delta cursor. */
  #pageNewestUpdatedAt = EPOCH;

  /**
   * How often the delta path answered, and how much it moved.
   *
   * Counted rather than logged so milestone 3 can be measured on a real device
   * instead of argued about. A hit that fetched zero rows is the shape this
   * whole milestone is aiming for.
   */
  #deltaStats = { hits: 0, misses: 0, rowsFetched: 0 };

  /**
   * The newest message of each conversation, as the list last drew it.
   *
   * Decrypted once and held, because a preview only changes when a new message
   * arrives or that one is edited - and both arrive by realtime, which is what
   * evicts from here. Without it every hydrate refetched the same twenty rows.
   */
  #previewRows = new Map<string, MessageRow>();

  /** Drops a preview whose message changed, so the next hydrate refetches it. */
  #forgetPreview(messageId: string): void {
    this.#previewRows.delete(messageId);
  }

  /**
   * The list rows as this session last built them.
   *
   * What lets an arriving message patch a conversation instead of rebuilding
   * it from fourteen queries. See `#bumpConversation`.
   */
  #known = new Map<ConversationId, Conversation>();
  /** The last `conversations` row seen per id - see `#onlyActivityMoved`. */
  #conversationRows = new Map<string, ConversationRow>();

  /**
   * Read-mark coalescing, per conversation. See `markConversationRead`: the
   * caller fires per incoming message, and each write echoes to every member.
   */
  /** When the last read-mark RPC went out. */
  #lastMarkAt = new Map<ConversationId, number>();
  /** A trailing mark waiting out the window. */
  #markPending = new Map<ConversationId, ReturnType<typeof setTimeout>>();

  /**
   * Direct conversations that exist but have never carried a message.
   *
   * The list does not show them - until somebody sends something, a thread is
   * a fact about the database, not about anybody's chat list. This set is what
   * keeps the *live* path honest: realtime announces a conversation the moment
   * `start_direct_conversation` makes it (a referral signup is enough), and
   * without this check the announcement would put a stranger's name straight
   * into the list no rule had filtered.
   *
   * Refreshed by every hydrate, which reads the same preview the server just
   * computed - so an announce that goes through `getConversation` decides on
   * this moment's truth, not last load's.
   */
  #silentDirect = new Set<ConversationId>();

  /** The whole-list read in flight or just finished. See `listConversations`. */
  #conversationListRead: { at: number; work: Promise<Conversation[]> } | undefined;

  /** Conversation reads in flight or just finished. See `getConversation`. */
  #conversationReads = new Map<
    ConversationId,
    { at: number; work: Promise<Conversation | undefined> }
  >();

  /** Delta sync effectiveness, for inspection. */
  deltaReport(): { hits: number; misses: number; rowsFetched: number } {
    return { ...this.#deltaStats };
  }

  /**
   * What the row store looked like against the blob, per conversation.
   *
   * Held in memory and exposed rather than logged, so the migration can be
   * inspected on a real device with real data before legacy writes are
   * removed. Milestone 2 finishes when this reports agreement across a
   * meaningful sample; until then the blob remains authoritative.
   */
  #rowStoreIntegrity = new Map<ConversationId, RowStoreIntegrity & { written: number }>();

  /** Migration progress, for inspection. Reads nothing and changes nothing. */
  rowStoreReport(): Array<RowStoreIntegrity & { written: number }> {
    return [...this.#rowStoreIntegrity.values()];
  }

  #authWatcher: { unsubscribe: () => void } | undefined;

  /**
   * Presence and typing, both over Realtime rather than the database.
   *
   * A row saying "online" outlives the tab that wrote it; a socket does not.
   * See `presence.ts` for why neither is persisted.
   */
  #presenceHub: PresenceHub;

  constructor(client: PingoSupabaseClient = getSupabaseClient()) {
    this.#client = client;

    this.#presenceHub = new PresenceHub(client, {
      onPresence: (userId, state) => {
        /*
         * A person who has hidden their activity is never lit by this stream.
         *
         * Their own app does not track any more, so this only fires for a
         * client that has not been updated - and the reader is the one place
         * that can refuse an old build's broadcast. Silence, not "offline":
         * writing offline here would fight the roster's own answer for
         * everybody else who genuinely is away.
         */
        if (this.#statusById.has(userId)) return;

        const presence = { state, lastSeenAt: Date.now() };

        /*
         * Recorded whether or not the person is in the roster yet.
         *
         * This used to be `if (cached)`, and presence that arrived before the
         * contact list finished loading was simply dropped - then the roster
         * landed, wrote `offline` for everybody from the database, and the
         * online state was gone. Which of the two won came down to which
         * request returned first, so somebody was online "sometimes".
         *
         * The live map is the authority now: the socket knows who is here and
         * a table read never does.
         */
        this.#livePresence.set(userId, presence);

        const cached = this.#people.get(userId);
        if (cached) this.#people.set(userId, { ...cached, presence });
        this.#emit({ type: 'presence:changed', userId, presence });
      },
      onListening: (userId, music) => {
        // Hidden activity hides the song with it; and nobody needs their own shown back.
        if (userId === this.#me) return;
        setFriendListening(userId, this.#statusById.has(userId) ? undefined : music);
      },
      onWatching: (userId, tv) => {
        // Same rule as the song: hidden activity hides it, and nobody needs their own shown back.
        if (userId === this.#me) return;
        setFriendWatching(userId, this.#statusById.has(userId) ? undefined : tv);
      },
      onTyping: (conversationId, userIds, activity) => {
        this.#emit({ type: 'typing:changed', conversationId, userIds, activity });
      },
      onRead: (conversationId, userId, upTo) => this.#readArrived(conversationId, userId, upTo),
    });

    /*
     * The channel is (re)opened when a session exists, never in the constructor.
     *
     * Realtime enforces RLS on its own stream, which means the socket has to
     * carry the user's JWT. This service is constructed at app mount - before
     * auth has resolved - so a channel opened here would subscribe as the
     * anonymous role and silently receive nothing at all. Not an error, not a
     * failed subscription: just permanent silence, which is the hardest kind of
     * bug to notice.
     */
    const { data } = this.#client.auth.onAuthStateChange((_event, session) => {
      /*
       * The remembered id follows the session, or it becomes the way this
       * device serves one account's cache to the next person to sign in. Two
       * accounts on one phone is ordinary here, not exotic - `cachedStartup`
       * exists in the shape it does because of it.
       */
      this.#me = session?.user.id;

      if (session) {
        /*
         * The socket needs the user's token, and needs it again on every
         * refresh.
         *
         * This was never called. A Realtime connection opened without it
         * carries the anon key, so anything the socket does on the user's
         * behalf - presence `track`, a broadcast into a channel with policies
         * on `realtime.messages` - is done by nobody in particular. Worse, the
         * access token expires every hour (`jwt_expiry` in config.toml) and the
         * socket keeps the stale one: the channel stays "joined" and silently
         * stops carrying anything.
         *
         * That is the shape of the bug it caused. Presence appeared on one side
         * and not the other, depending on which socket happened to be
         * authorised when it tracked; typing arrived once and then never again.
         * Both look like intermittent bugs in two separate features and are one
         * missing line.
         *
         * `onAuthStateChange` fires on TOKEN_REFRESHED as well as sign-in,
         * which is exactly when this has to run.
         */
        this.#client.realtime.setAuth(session.access_token);

        this.#openChannel();
        this.#presenceHub.start(session.user.id);
      } else {
        this.#closeChannel();
        this.#presenceHub.stop();
        clearFriendsListening();
        clearFriendsWatching();
      }
    });
    this.#authWatcher = data.subscription;

    /*
     * Coming back to the app has to rejoin everything.
     *
     * Android suspends a backgrounded WebView - timers stop, the websocket goes
     * with it - and nothing on the other side notices, so on resume the app
     * looks connected while carrying nothing. That is why messages, presence
     * and typing all appeared only after force-closing and reopening: a cold
     * start was the sole thing that ever rebuilt the socket.
     *
     * The browser has the same problem in a milder form when a tab sleeps, so
     * this is not gated on being native. `visibilitychange` covers the web and
     * Capacitor's `appStateChange` covers the app, because a WebView does not
     * reliably fire the former when the whole process is paused.
     *
     * `setAuth` first: the token may well have expired while away, and a
     * reconnect carrying a dead one rejoins into the same silence.
     */
    const resume = () => {
      void this.#client.auth.getSession().then(({ data: current }) => {
        if (!current.session) return;
        this.#client.realtime.setAuth(current.session.access_token);
        this.reconnect();
        // Not stop-then-start: that forgets who was online and drops the typing channels.
        this.#presenceHub.resume(current.session.user.id);
      });
    };

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible') {
        resume();
        // Whatever arrived while away (a browser tab asleep, a socket down) reached this device now.
        this.#deliver(null);
      }
    });

    /*
     * And the third way back: the network returning while the app is open.
     *
     * The other two triggers are both "the app came forward", which covers
     * closing and reopening but not the case somebody actually tests - sitting
     * on the chat list and turning airplane mode off. Nothing was listening for
     * that. The socket stayed closed, and because draining the outbox is keyed
     * on the socket reconnecting, a message queued offline stayed queued while
     * the person watched a working connection do nothing with it.
     *
     * `online` is not proof of reachability - it fires for a captive portal
     * too - but `resume` is idempotent and a subscribe that fails leaves the
     * state exactly where it was.
     */
    window.addEventListener('online', resume);

    void import('@capacitor/app')
      .then(({ App }) => {
        void App.addListener('appStateChange', ({ isActive }) => {
          if (isActive) resume();
        });
      })
      .catch(() => undefined);

    // Covers the already-signed-in case, where the listener above fires late.
    void this.#client.auth.getSession().then(({ data: current }) => {
      if (current.session) {
        // Same reason as the listener above: an already-signed-in tab reaches
        // here instead, and a socket without the token is the same dead socket.
        this.#client.realtime.setAuth(current.session.access_token);
        this.#openChannel();
        this.#presenceHub.start(current.session.user.id);
        /*
         * Reclaims storage for snaps nobody opened. The migration documents
         * this as the client's job when pg_cron is not scheduled - and until
         * now nothing did it, so expired images stayed on the server forever.
         * Fire and forget: it is housekeeping, not part of signing in.
         */
        void this.#client.rpc('purge_expired_snaps');
      }
    });
  }

  // -- internals -----------------------------------------------------------

  #emit(event: ChatEvent): void {
    /*
     * PINGO AI's real reply has landed: the bubble being written and the
     * "typing" line go at once. They used to wait for the turn's clean-up
     * (two reads after the stream), and in that gap the writing animation
     * kept looping under a reply that was already on screen.
     */
    if (event.type === 'message:new' && event.message.authorId === PINGO_AI_USER_ID) {
      clearAiDraft(event.message.conversationId);
      if (this.#liveTyping.get(event.message.conversationId)?.userIds.includes(PINGO_AI_USER_ID)) {
        this.#liveTyping.delete(event.message.conversationId);
        this.#listeners.forEach((l) => l({ type: 'typing:changed', conversationId: event.message.conversationId, userIds: [], activity: 'typing' }));
      }
    }
    /*
     * Anything that changes a thread retires its shared newest page first, so
     * no caller is handed an answer from before the change - see
     * `#newestPages`. Before the listeners, because the thread's reconnect
     * handler asks for a fresh page from inside its listener.
     */
    switch (event.type) {
      case 'message:new':
      case 'message:updated':
        this.#newestPages.delete(event.message.conversationId);
        break;
      case 'conversation:removed':
        this.#newestPages.delete(event.conversationId);
        break;
      // Neither names a thread, so every shared page goes.
      case 'message:removed':
      case 'connection:changed':
        this.#newestPages.clear();
        break;
      default:
        break;
    }
    for (const listener of this.#listeners) listener(event);
  }

  /**
   * Who is signed in - answerable on a plane, and answerable without asking.
   *
   * ## What this used to be
   *
   * `auth.getUser()`, and nothing else. That call is documented as validating
   * the token *with the server*, which means it is a network round trip, and
   * this method is on the path of thirty-five others - including
   * `cachedStartup`, whose entire purpose is to paint the app from disk without
   * waiting for the network. It was measured against 2311.8ms of network calls
   * and then made to wait for one of its own.
   *
   * With the connection off it does not merely wait, it fails: `getUser`
   * returns a null user for a fetch error exactly as it does for a signed-out
   * session, and this threw `Not signed in.` on both. That single line is what
   * a cold launch in airplane mode actually hit, and it took three things down
   * with it - the conversation list never painted, because the throw landed in
   * an unhandled rejection; the notification feed could not reach its own
   * cache; and a message typed offline was queued to the outbox and *then*
   * reported as a failed send, which is the worst of both answers.
   *
   * ## Why the stored session is the right source
   *
   * The distinction `getUser` buys is whether the server agrees the token is
   * still valid. In a browser that is not a security boundary: every query this
   * id is used for is authorised again by RLS, against the token, on the
   * server. Someone editing their own session in devtools can mislead their own
   * interface and nothing else. So the id is read from the session that is
   * already on disk - and remembered, because it does not change while the app
   * is running, and thirty-five calls should not be thirty-five reads.
   *
   * The last resort is the id this device recorded for itself. A token expires
   * after an hour and refreshing one needs the network, so a cold launch the
   * next morning with no signal has a stored session that `getSession` will
   * decline to return. That is precisely the moment somebody opens the app on a
   * flight, and "who am I" is not a question that should need a server.
   */
  #me: string | undefined;

  async #resolveUserId(): Promise<string | undefined> {
    /*
     * The session already on disk answers first.
     *
     * `auth.getSession()` below waits for an expired token to be refreshed,
     * and that is a network round trip online and the whole retry window
     * offline. It sat in front of `cachedStartup`, so the chat list that was
     * already on disk waited for it. The id does not change while the app
     * runs, and every request is still authorised by the token on the server.
     */
    const stored = storedUserId();
    if (stored) return stored;
    try {
      const { data } = await this.#client.auth.getSession();
      if (data.session?.user.id) return data.session.user.id;
    } catch {
      // A refresh it could not make. The disk still knows.
    }
    return openRecord<string>(await localGet<unknown>(STORE.meta, 'user-id'));
  }

  async #userId(): Promise<string> {
    const id = this.#me ?? (await this.#resolveUserId());
    if (!id) throw new Error('Not signed in.');

    if (this.#me !== id) {
      this.#me = id;
      // Sealed, like every other record. Cleared with the rest on sign-out,
      // which is what stops it answering for the previous account.
      void sealRecord(id).then((sealed) => localSet(STORE.meta, 'user-id', sealed));
    }

    if (this.#startedFor !== id) {
      this.#startedFor = id;
      this.#startSession(id);
    }

    return id;
  }

  /**
   * Everything a signed-in session starts - once per account per page load.
   *
   * All of this used to ride along on every `#userId()` call, about 35 methods,
   * on the assumption that each step was one-and-done. Three stopped being so
   * the moment they failed: the key publish retried three times per call, key
   * adoption re-read `recovery_packages` per call, and the account-wrap
   * backfill re-ran a query that times out. Measured on one phone: 104 failed
   * publishes and 132 nine-second timeouts in half an hour, and on a slow
   * connection that queue is what every tap waited behind.
   */
  #startedFor: string | undefined;

  #startSession(id: string): void {
    /*
     * Publishing rides along with the first thing that needs an identity,
     * rather than being a step sign-in has to remember. It never blocks: a
     * device that has not published yet can still read and send, it just
     * cannot be encrypted *to* until it has.
     */
    void publishDeviceKey(this.#client, id);

    /*
     * And the key that outlives this device.
     *
     * Same shape as the line above and for the same reason: it rides along with
     * the first thing that needs an identity rather than being a step sign-in
     * has to remember, and it never blocks. Until it resolves, this device
     * reads everything wrapped for itself; once it has, it reads the history
     * from before this phone existed too.
     *
     * Adopting can heal: a claimed account key opens history no device wrap
     * covers, so every noted failure gets one retry the moment the key lands.
     */
    void adoptAccountKey(this.#client, id).then(() => this.#healNoted().catch(() => undefined));

    /*
     * No automatic account-wrap backfill here any more. It ran on every call
     * of this method, `account_wrap_candidates` scans every sealed message the
     * reader can see and hit the statement timeout every time (9 s, 500), and
     * a failed pass never stamped its day - so it retried on every call and
     * held the database up for everybody. New messages are not sealed since
     * the normal/private split; Settings > Restore history still runs it by
     * hand.
     */

    /*
     * And then keep that row's timestamp honest.
     *
     * `publishDeviceKey` is memoised, so it writes `last_seen_at` once per page
     * load - which is what made "last seen" report the moment the app was
     * opened rather than the moment the person left. The heartbeat is what
     * turns that column into an answer to the question the header actually
     * asks. Idempotent, so calling it on every session resolve is safe.
     */
    startHeartbeat();
    void refreshPresenceStatus();

    /*
     * And the collector, which is the other half of storage being a buffer.
     *
     * The database parks objects that have been delivered or have expired; only
     * their uploader can remove them, so the sweep runs here, quietly, a while
     * after launch. See `media-reaper.ts`.
     */
    startMediaReaper(this.#client);

    // Plaintext left on disk by a build that predates sealing. Runs once, and
    // costs one refetch for any conversation it clears.
    void purgeUnsealedCache();
  }

  /**
   * One realtime channel for every conversation the user is in.
   *
   * Realtime enforces RLS on its own stream, so this subscribes to *all*
   * message inserts and the server filters to the ones this user may see. A
   * per-conversation channel would mean subscribing and unsubscribing on every
   * navigation, and would miss messages in threads not currently open - which
   * is exactly when the list badge needs to move.
   */
  #closeChannel(): void {
    this.#notificationsDetach?.();
    this.#notificationsDetach = undefined;
    if (!this.#channel) return;
    void this.#client.removeChannel(this.#channel);
    this.#channel = undefined;
  }

  /**
   * Notifications, live.
   *
   * From the realtime hub's private `notifications:{userId}` topic rather than
   * this channel: the table left `postgres_changes`, and only the owner can read
   * the topic, so there is still no client-side filter to get wrong. Without it
   * the badge only ever showed what was true when the app loaded.
   */
  #notificationsDetach: (() => void) | undefined;

  #listenForNotifications(): void {
    this.#notificationsDetach ??= getRealtimeHub().on('notifications', ({ row }) => {
      const notification = row as {
        id: string;
        kind: string;
        actor_id: string | null;
        subject_id: string | null;
        created_at: string;
      };
      const actor = notification.actor_id ? this.#people.get(notification.actor_id) : undefined;
      this.#emit({
        type: 'notification:new',
        notification: {
          id: notification.id,
          kind: notification.kind as AppNotification['kind'],
          title: actor?.name ?? 'Someone',
          body: NOTIFICATION_COPY[notification.kind]?.body ?? 'Something happened.',
          createdAt: Date.parse(notification.created_at),
          read: false,
          ...(notification.subject_id ? { conversationId: notification.subject_id } : {}),
          ...(notification.actor_id ? { actorId: notification.actor_id } : {}),
        },
      });
    });
  }

  /**
   * Tear the channel down and build it again.
   *
   * `#openChannel` is deliberately idempotent - it returns early when a channel
   * exists - which is right for token refreshes and wrong for this: after the
   * OS has killed the socket the channel object is still there, still claiming
   * to be subscribed, and asking to open one is a no-op. Closing first is what
   * makes the reopen mean anything.
   */
  reconnect(): void {
    this.#closeChannel();
    /*
     * And say so. The state stayed `connected` across the swap, so the new
     * channel's SUBSCRIBED was no transition: the open thread did not ask what
     * it missed while the app was away, and the outbox did not drain - which is
     * the "new messages show only after backing out and opening the chat again"
     * report, and messages that needed sending twice. Marked `connecting` here,
     * the next SUBSCRIBED is a recovery like any other.
     */
    if (this.#connection === 'connected') {
      this.#connection = 'connecting';
      this.#emit({ type: 'connection:changed', state: 'connecting' });
    }
    this.#openChannel();
  }

  #openChannel(): void {
    // Idempotent: `onAuthStateChange` fires on token refresh too, and tearing
    // the socket down every hour would drop messages during the gap.
    if (this.#channel) return;

    this.#listenForNotifications();
    this.#channel = this.#client
      .channel('pingo:messages')
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'messages' },
        (payload) => {
          const row = payload.new as MessageRow;
          // Somebody this account has blocked: their message never arrives here.
          if (hiddenByBlock(row.sender_id, parseTimestamp(row.created_at))) return;
          /*
           * A message landing is the thread becoming real. Whatever the list
           * rule thought of it before, there is something in it now - clear
           * the mark first, so the announcements below are allowed through.
           */
          this.#silentDirect.delete(row.conversation_id);
          /*
           * A new message is the conversation's new preview, so the one this
           * session is holding for that thread is no longer the newest.
           * Evicting by id is enough: the next hydrate asks for whatever the
           * preview row now names, and only that one is missing.
           */
          this.#forgetPreview(row.id);
          /*
           * Signed before it is announced.
           *
           * A photo arriving over the socket has a storage path and no URL, and
           * this echo races the signed copy that `sendMessage` returns - the
           * hook de-duplicates by id, so whichever lands first wins. When the
           * socket won, the sender's own photo rendered as an unopened cover.
           */
          /*
           * Decrypted once, then shared by both consumers below.
           *
           * `openRow` decrypts in place: it overwrites `row.body` with the
           * plaintext (or the placeholder). Two concurrent `openRow(row)`
           * calls on the same object therefore race - the second decrypts
           * the first one's output as if it were ciphertext, fails, and
           * stamps the placeholder over a message that had just opened
           * fine. Which consumer finishes last wins, so incoming messages
           * flickered between text and "Sent before you added this device"
           * depending on timing. One decrypt, one signing pass, then fan
           * out to the thread and the list.
           */
          void (async () => {
            await openRow(row).catch(() => undefined);
            const [message] = await this.#signPhotos([row], [toMessage(row, undefined)]).catch(
              () => [],
            );
            if (!message) return;
            void this.#appendToCachedPage(message);
            /*
             * And as a row, so history stays complete without a fetch to
             * rebuild it.
             *
             * Deliberately without extending the contiguous run - see
             * `#extendRowRun`. A socket message is adjacent to the newest
             * end only if the socket never dropped, and a dropped socket is
             * exactly how a hole gets into the store. Writing the row is
             * free; claiming it joins the run is not.
             */
            void writeMessageRows(row.conversation_id, [message]);
            this.#emit({ type: 'message:new', message });

            /*
             * The list needs the new preview and a bumped position - and that is
             * all it needs, so it is patched rather than rebuilt.
             *
             * This used to refetch, on every device, for every message. See
             * `#bumpConversation` for what that cost. The refetch is still here
             * for the only case that needs it: a conversation this device has
             * never loaded, where there is nothing to patch.
             */
            const mine = message.authorId === (await this.#userId().catch(() => undefined));
            // It reached this device: the sender's grey double tick.
            if (!mine) this.#deliver(row.conversation_id);
            const patched = this.#bumpConversation(row.conversation_id, message, mine);
            if (patched) {
              this.#emit({ type: 'conversation:updated', conversation: patched });
              return;
            }
            const rebuilt = await this.getConversation(row.conversation_id);
            if (rebuilt) this.#emit({ type: 'conversation:updated', conversation: rebuilt });
          })();
        },
      )
      /*
       * Edits and deletions, live.
       *
       * Both are `update`s on an existing row rather than inserts, so without
       * this the other side of the conversation keeps reading the old text
       * until it reloads - which is precisely the case an "Edited" marker
       * exists to prevent. The row carries no reactions, so they come from the
       * cache rather than being wiped by the update.
       */
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'messages' },
        (payload) => {
          const row = payload.new as MessageRow;
          // An edit or a deletion changes what the list should say under this
          // conversation's name, so the held copy has to go.
          this.#forgetPreview(row.id);
          // Signed for the same reason as the insert above.
          void openRow(row)
            .then(() => this.#signPhotos([row], [toMessage(row, undefined)]))
            .then(([signed]) => {
              if (!signed) return;
              /*
               * Over the stored row as well as onto the screen.
               *
               * The key is conversation, time and id - none of which an edit
               * changes - so this overwrites in place. Without it, an edit or a
               * "delete for everyone" would be corrected in the thread and then
               * undone the next time that message was paged back to from disk,
               * which is the one way local history could show text the sender
               * had retracted.
               */
              void writeMessageRows(row.conversation_id, [signed]);
              this.#emit({
                type: 'message:updated',
                message: { ...signed, reactions: this.#reactions.get(row.id) ?? [] },
              });

              /*
               * The list only shows this message while it is the newest one, so
               * that is the only case where an edit changes the preview - and
               * it is one field, not a rebuild.
               *
               * This used to be a nine-query `getConversation` on *every* row
               * update in the conversation, and the assistant streams its
               * answer as a series of updates to a single row: one spoken reply
               * rebuilt the whole list once per sentence, re-reading a roster
               * that had not moved. The unread count is deliberately untouched
               * - editing a message is not receiving one.
               */
              const known = this.#known.get(row.conversation_id);
              if (known?.lastMessage?.id === row.id) {
                const next = { ...known, lastMessage: signed };
                this.#known.set(row.conversation_id, next);
                this.#emit({ type: 'conversation:updated', conversation: next });
              }
            });

          /*
           * A conversation this device has never listed. Only then is the full
           * read the right answer - the preview for a known one is patched
           * above, beside the message it came from.
           */
          if (!this.#known.has(row.conversation_id)) {
            void this.getConversation(row.conversation_id).then((conversation) => {
              if (conversation) this.#emit({ type: 'conversation:updated', conversation });
            });
          }
        },
      )
      /*
       * Reactions, live. A reaction is immediate enough that seeing it only
       * after a reload reads as the tap not having worked. RLS filters this to
       * conversations the user is in, so no client-side check is needed.
       */
      /*
       * Reactions, live - applied as a delta rather than triggering a re-read.
       * docs/13 § 8.3: the payload carries the row, not the operation, so a
       * confirmation of our own change is matched on the user id and compared
       * against the newest pending intent.
       */
      /*
       * A conversation itself changing, live.
       *
       * The first migration deliberately left `conversations` unpublished,
       * because the list updated from the same message events and publishing
       * both would deliver everything twice. That reasoning held exactly as
       * long as a conversation only ever changed *because* of a message.
       *
       * Groups broke it. A rename, a new group picture and a member joining are
       * all changes with no message attached, so the list had no way to hear
       * about any of them - which is why a group appeared only after a reload.
       */
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'conversations' },
        (payload) => {
          const row = (payload.new ?? payload.old) as { id?: string } | null;
          if (!row?.id) return;
          if (
            payload.eventType === 'UPDATE' &&
            this.#onlyActivityMoved(payload.new as ConversationRow)
          ) {
            return;
          }
          void this.#announce(row.id);
        },
      )
      /*
       * The roster, live.
       *
       * An INSERT naming me is the moment I am *in* a group - there is no other
       * signal for it, because nothing is sent to the conversation when
       * somebody is added. A DELETE naming me is being removed, and has to take
       * the row out of my list rather than re-reading a conversation I can no
       * longer see.
       *
       * For anybody else, both mean the roster moved, which the group info
       * sheet and the header's avatar stack both draw from.
       */
      .on(
        'postgres_changes',
        { event: 'INSERT', schema: 'public', table: 'conversation_members' },
        (payload) => {
          const row = payload.new as { conversation_id?: string; user_id?: string };
          if (!row.conversation_id) return;
          void this.#announce(row.conversation_id);
        },
      )
      .on(
        'postgres_changes',
        { event: 'DELETE', schema: 'public', table: 'conversation_members' },
        (payload) => {
          /*
           * `old` carries only the primary key under the default replica
           * identity - which is exactly the two columns needed here, because
           * the key is (conversation_id, user_id).
           */
          const row = payload.old as { conversation_id?: string; user_id?: string };
          if (!row.conversation_id || !row.user_id) return;

          void this.#userId().then((me) => {
            if (row.user_id === me) {
              // Removed, or left from another device. Re-reading would return
              // nothing and leave the old row on screen.
              this.#emit({
                type: 'conversation:removed',
                conversationId: row.conversation_id!,
              });
              return;
            }
            void this.#announce(row.conversation_id!);
          });
        },
      )
      /*
       * Read receipts, live.
       *
       * The stream that was missing. `last_read_at` was fetched once, when the
       * thread opened, so the second tick could only ever appear on a *later*
       * visit - you had to leave the conversation and come back to find out
       * that the person you were talking to had read you.
       *
       * RLS on `conversation_members` is already "members of that
       * conversation", and realtime applies it to its own stream, so this
       * carries nothing a member could not have read directly.
       */
      .on(
        'postgres_changes',
        { event: 'UPDATE', schema: 'public', table: 'conversation_members' },
        (payload) => {
          const row = payload.new as {
            conversation_id?: string;
            user_id?: string;
            last_read_at?: string;
            last_delivered_at?: string | null;
            cleared_at?: string | null;
            deleted_at?: string | null;
          };
          /*
           * My own history being cleared from elsewhere - another device of mine,
           * or the other person deleting the chat for everyone. Only a clear that
           * has just happened: every read of a chat carries the old value too.
           */
          const clearedAt = row.cleared_at ? Date.parse(row.cleared_at) : 0;
          if (
            row.conversation_id &&
            row.user_id &&
            clearedAt > (this.#clearedSeen.get(row.conversation_id) ?? 0) &&
            Date.now() - clearedAt < 60_000
          ) {
            // Noted at once, so the reads that follow (they carry the same value) are not mistaken for a new clear.
            this.#clearedSeen.set(row.conversation_id, clearedAt);
            void this.#userId().then(async (me) => {
              if (row.user_id !== me) return;
              await this.#forgetThread(row.conversation_id!);
              await localSet(STORE.meta, `cleared:${row.conversation_id}`, await sealRecord(Date.parse(row.cleared_at!)));
              if (row.deleted_at) this.#emit({ type: 'conversation:removed', conversationId: row.conversation_id! });
              else void this.#refresh([row.conversation_id!]);
            });
            return;
          }
          if (!row.conversation_id || !row.user_id || !row.last_read_at) return;

          void this.#userId().then((me) => {
            // My own cursor moving is not news to me, and echoing it would
            // redraw the thread every time I opened it.
            if (row.user_id === me) return;

            const deliveredAt = row.last_delivered_at ? Date.parse(row.last_delivered_at) : undefined;
            this.#emit({
              type: 'receipts:changed',
              conversationId: row.conversation_id!,
              readers: [
                {
                  userId: row.user_id!,
                  readAt: Date.parse(row.last_read_at!),
                  ...(deliveredAt !== undefined ? { deliveredAt } : {}),
                },
              ],
            });

            /*
             * The list draws its ticks from the conversation's own preview, so
             * it needs the same news in the shape it already understands - but
             * a tick is one field, not a rebuild. See `#markPreviewRead` for
             * what this used to cost.
             */
            const patched = this.#markPreviewRead(
              row.conversation_id!,
              row.user_id!,
              Date.parse(row.last_read_at!),
              deliveredAt,
            );
            if (patched) {
              this.#emit({ type: 'conversation:updated', conversation: patched });
            } else {
              // Never seen this conversation on this device - the one case
              // that genuinely needs the full read.
              void this.getConversation(row.conversation_id!).then((conversation) => {
                if (conversation) this.#emit({ type: 'conversation:updated', conversation });
              });
            }
          });
        },
      )
      /*
       * The privacy rules, live.
       *
       * These are per account and the app caches them locally so the heartbeat
       * and the presence channel can read them without a query. A cache is only
       * as good as its news: switching activity status off on a phone left this
       * laptop broadcasting until something happened to re-read the row, which
       * is the "sometimes it does not update" - so the row itself is watched,
       * and `cachePrivacyRules` announces the change to whoever is listening.
       */
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'privacy_settings' },
        (payload) => {
          const row = (payload.new ?? payload.old) as
            | { user_id?: string; online_status?: boolean; presence_status?: string; custom_last_seen?: string | null }
            | null;
          if (!row?.user_id) return;
          if (row.custom_last_seen) this.#customSeenById.set(row.user_id, row.custom_last_seen);
          else this.#customSeenById.delete(row.user_id);

          void this.#userId().then((me) => {
            if (row.user_id === me) {
              cachePrivacyRules({ onlineStatus: row.online_status !== false });
              // Which of invisible and do not disturb it is lives on a table
              // only this account can read, so the change is news to go and
              // ask about. Every status save touches this row for that reason.
              void refreshPresenceStatus();
            }
          });


          /*
           * Somebody else's rule changed: forget what was drawn for them.
           *
           * Turning it off has to take their dot away from everybody watching,
           * not only from their own screen - and turning it back on has to
           * bring it back without waiting for a reload.
           */
          const status = shownStatus(row);
          const had = this.#statusById.has(row.user_id);
          if (status) {
            this.#statusById.set(row.user_id, status);
            // Their socket's last word is not theirs to show any more.
            this.#livePresence.delete(row.user_id);
            setFriendListening(row.user_id, undefined);
            setFriendWatching(row.user_id, undefined);
          } else {
            this.#statusById.delete(row.user_id);
          }

          const cached = this.#people.get(row.user_id);
          if (cached && (status || had)) {
            /*
             * Chosen: the mark, no date. Unchosen: whatever the socket says,
             * or "just now" until it says it - they changed a setting a moment
             * ago, so they were here. A row update that changes neither leaves
             * the drawn presence alone.
             */
            const custom = this.#customSeenById.get(row.user_id);
            const presence: Presence = custom
              ? customPresence(custom)
              : status
              ? { state: status, lastSeenAt: 0 }
              : (this.#livePresence.get(row.user_id) ?? {
                  state: 'offline' as const,
                  lastSeenAt: Date.now(),
                });
            this.#people.set(row.user_id, { ...cached, presence });
            this.#emit({ type: 'presence:changed', userId: row.user_id, presence });
          }
        },
      )
      .on(
        'postgres_changes',
        { event: '*', schema: 'public', table: 'message_reactions' },
        (payload) => {
          const row = (payload.new ?? payload.old) as
            | { message_id?: string; user_id?: string; emoji?: string }
            | null;
          if (!row?.message_id || !row.user_id) return;

          // DELETE arrives as `old`, and means this person now has nothing.
          const emoji = payload.eventType === 'DELETE' ? undefined : row.emoji;
          void this.#onReactionChange(row.message_id, row.user_id, emoji);
        },
      )
      .subscribe((status) => {
        const next: ConnectionState =
          status === 'SUBSCRIBED' ? 'connected' : status === 'CLOSED' ? 'offline' : 'connecting';

        if (next !== this.#connection) {
          const wasOffline = this.#connection !== 'connected';
          this.#connection = next;
          this.#emit({ type: 'connection:changed', state: next });

          /*
           * Coming back is what drains the outbox.
           *
           * Keyed on the transition rather than on a timer or a retry loop:
           * there is exactly one moment when a queued message becomes sendable,
           * and polling for it would either be slow or waste battery being
           * early. A reconnect after a reconnect flushes nothing, because the
           * queue is already empty.
           */
          if (next === 'connected' && wasOffline) void this.#flushOutbox();
        }
      });
  }

  async #fetchProfileRows(ids: UserId[]): Promise<Array<Parameters<typeof toUser>[0]> | null> {
    const { data, error } = await this.#client.from('profiles').select(USER_COLUMNS).in('id', ids);
    if (error) {
      console.warn('[pingo] profiles read failed:', error.message);
      return null;
    }
    return data;
  }

  /**
   * The title and face each conversation last had a real answer for.
   *
   * Used only when the people behind a direct chat could not be read this time,
   * so an outage on one request leaves the names that were already on screen
   * instead of "Conversation" everywhere. Seeded from the startup snapshot.
   */
  #titleMemo = new Map<string, { title: string; avatarUrl?: string }>();

  async #loadPeople(ids: UserId[]): Promise<void> {
    const missing = ids.filter((id) => !this.#people.has(id));
    if (missing.length === 0) return;

    /*
     * A failed read is retried, not shrugged off.
     *
     * This used to read `{ data }` and ignore `error`, so one hiccup on the
     * profiles request meant nobody's name or photo loaded: every direct chat
     * was titled "Conversation" with a letter for a face, and that list was then
     * written to disk as the startup snapshot. A request that fails twice in a
     * row is a real outage, and the titles already known (`#titleMemo`) cover
     * it; one that fails once is just a phone on a bad connection.
     */
    const lastSeenPromise = this.#lastSeenFor(missing);
    let data: Array<Parameters<typeof toUser>[0]> | null = null;
    for (const wait of [0, 700, 2000]) {
      if (wait) await new Promise((resolve) => setTimeout(resolve, wait));
      data = await this.#fetchProfileRows(missing);
      if (data) break;
    }
    const lastSeen = await lastSeenPromise;
    for (const row of data ?? []) {
      const user = toUser(row, lastSeen.get(row.id), this.#statusById.get(row.id), this.#customSeenById.get(row.id));
      /*
       * Whatever the socket already told us wins over the row.
       *
       * `toUser` fills in `offline` from a `last_seen_at` column, which is the
       * best a table can do and is wrong the moment somebody is actually
       * connected. Without this overlay, loading the roster turned every online
       * person grey until their next presence event - which for somebody just
       * sitting in a chat could be minutes.
       */
      const live = this.#statusById.has(row.id) ? undefined : this.#livePresence.get(row.id);
      this.#people.set(row.id, live ? { ...user, presence: live } : user);
    }
  }

  /**
   * When each of these people last had PINGO open.
   *
   * `device_keys.last_seen_at` is written every time a session starts, one row
   * per device, so the answer for a person is the newest across their devices  - 
   * a phone left closed for a week must not drag down a laptop used an hour
   * ago. The table is world-readable by design (it holds public halves only),
   * so this needs no policy of its own.
   *
   * A failure here is not worth failing a roster load over: the caller falls
   * back to the profile timestamp and the header reads a little stale rather
   * than not rendering.
   */
  async #lastSeenFor(ids: UserId[]): Promise<Map<UserId, number>> {
    const newest = new Map<UserId, number>();
    if (ids.length === 0) return newest;

    /*
     * Answered from what this session already knows, for as long as the answer
     * cannot have changed.
     *
     * `last_seen_at` is written by the presence heartbeat, which runs once a
     * minute. Asking again inside that minute cannot learn anything the last
     * answer did not already contain - and this read is the second largest
     * thing the app fetches: 50 kB of a 199 kB session, up to a hundred ids at
     * a time, once per `listContacts` and once per roster load.
     *
     * A live socket still overrides all of this the instant somebody appears
     * or leaves, so the cache delays nothing anybody watches.
     */
    const now = Date.now();
    const stale = ids.filter((id) => (this.#lastSeenAt.get(id)?.at ?? 0) < now - LAST_SEEN_TTL_MS);

    if (stale.length === 0) {
      for (const id of ids) {
        const held = this.#lastSeenAt.get(id);
        if (held?.seen !== undefined) newest.set(id, held.seen);
      }
      return newest;
    }

    const [keys, hidden] = await Promise.all([
      this.#client.from('device_keys').select('user_id,last_seen_at').in('user_id', stale),
      this.#hiddenActivity(stale),
    ]);

    // A failed read leaves what was already held rather than forgetting it.
    if (keys.error || !keys.data) {
      for (const id of ids) {
        const held = this.#lastSeenAt.get(id);
        if (held?.seen !== undefined) newest.set(id, held.seen);
      }
      return newest;
    }

    // Recorded as asked-about, so a user with no device row is not re-queried
    // every time either.
    for (const id of stale) this.#lastSeenAt.set(id, { at: now });

    for (const row of keys.data) {
      /*
       * Somebody who has hidden their activity has no last-seen at all here.
       *
       * The switch is enforced three times in the publisher's app and once in
       * the database, and it is enforced again on this side because none of
       * those reach a client that has not been updated. A reader that refuses
       * to draw it closes the last hole: even if some old build is still
       * writing, nobody with a current app is shown the result.
       */
      if (hidden.has(row.user_id)) continue;
      const at = Date.parse(row.last_seen_at);
      if (!Number.isFinite(at)) continue;
      const seen = newest.get(row.user_id);
      if (seen === undefined || at > seen) newest.set(row.user_id, at);
    }

    // The freshly read ones, and then everything held from before for the ids
    // this call did not have to ask about.
    for (const [id, seen] of newest) this.#lastSeenAt.set(id, { at: now, seen });
    for (const id of ids) {
      if (newest.has(id)) continue;
      const held = this.#lastSeenAt.get(id);
      if (held?.seen !== undefined) newest.set(id, held.seen);
    }

    return newest;
  }

  /**
   * Everyone in this list who has switched activity status off.
   *
   * `privacy_settings` is world-readable by policy, which is what makes this
   * possible: a rule about what may be shown has to be knowable by whoever is
   * doing the showing. Absent rows mean the default, which is on.
   */
  async #hiddenActivity(ids: UserId[]): Promise<Map<UserId, 'invisible' | 'dnd'>> {
    const found = new Map<UserId, 'invisible' | 'dnd'>();
    if (ids.length === 0) return found;

    const { data, error } = await this.#client
      .from('privacy_settings')
      .select('user_id,online_status,presence_status,custom_last_seen')
      .in('user_id', ids);

    if (error || !data) return found;

    for (const row of data) {
      const status = shownStatus(row);
      if (status) found.set(row.user_id, status);
      if (row.custom_last_seen) this.#customSeenById.set(row.user_id, row.custom_last_seen);
      else this.#customSeenById.delete(row.user_id);
    }
    // Merged, not replaced: this is asked about a few people at a time, and
    // replacing the map forgot everybody else's status until they were asked
    // about again.
    for (const id of ids) {
      const status = found.get(id);
      if (status) this.#statusById.set(id, status);
      else this.#statusById.delete(id);
    }
    return found;
  }

  /**
   * The last answer, for the presence stream and the roster to consult.
   *
   * The channel fires per person and cannot wait on a query each time; the
   * roster load that already asked is close enough, and a stale entry only
   * costs one refresh.
   */
  #statusById = new Map<UserId, 'invisible' | 'dnd'>();
  /** A last-seen line somebody wrote themselves (the operator only, by rule). */
  #customSeenById = new Map<UserId, string>();

  /**
   * A per-chat RPC, answered for the chats being hydrated rather than all of them.
   *
   * Both functions answered for the whole account - 10.8 kB of previews to
   * refresh one chat of fifty. The `only_ids` overload
   * (20261117000001_previews_and_streaks_for_named_chats.sql) scopes them; a
   * database without it answers the old way, so this falls back rather than
   * leaving the list without previews.
   */
  async #forNamedChats<Name extends 'conversation_previews' | 'my_streaks'>(name: Name, ids: string[]) {
    const scoped = await this.#client.rpc(name, { only_ids: ids });
    return scoped.error ? this.#client.rpc(name) : scoped;
  }

  /** Builds the view-model conversations for a set of rows the user belongs to. */
  async #hydrate(
    rows: ConversationRow[],
    me: UserId,
    options?: { allowSilent?: boolean },
  ): Promise<Conversation[]> {
    if (rows.length === 0) return [];
    for (const row of rows) this.#conversationRows.set(row.id, row);
    const ids = rows.map((row) => row.id);

    /*
     * Everything that needs only the ids, in one round trip.
     *
     * The list filing below used to be its own `await` after this, and the
     * preview rows, the roster's profiles and the AI face after that - five
     * sequential round trips inside one hydrate, none of which needs another's
     * answer. Measured on the live launch the database answered each in well
     * under 100 ms and the list still took one to two seconds to replace the
     * cached one: the time was the queue of round trips, not the queries. So
     * the filing joins this batch, and the three after it run side by side.
     */
    const [{ data: members, error: membersError }, { data: previews }, { data: streaks }, { data: listRows }] = await Promise.all([
      this.#client.from('conversation_members').select('*').in('conversation_id', ids),
      /*
       * One preview and one unread count per conversation, from the database.
       *
       * This used to be "the newest 200 messages across everything", filtered
       * per conversation in JavaScript - which holds only while the total stays
       * under two hundred. Past that the 200 all belong to the busiest one or
       * two threads, every other conversation matches nothing, and the list
       * says "No messages yet" about a conversation full of messages. The
       * unread count came from the same truncated set and went to zero with it.
       */
      this.#forNamedChats('conversation_previews', ids),
      /*
       * One call for every conversation's streak, not one per row. The function
       * computes them from `messages`, so the number can never drift from the
       * conversation it describes.
       */
      this.#forNamedChats('my_streaks', ids),
      /*
       * Which lists each conversation is filed under.
       *
       * RLS scopes `chat_list_members` to lists this user owns, so this needs no
       * filter of its own - and could not see anyone else's filing if it tried.
       */
      this.#client
        .from('chat_list_members')
        .select('list_id,conversation_id')
        .in('conversation_id', ids),
    ]);

    const streakByConversation = new Map(
      (streaks ?? []).map((row) => [row.conversation_id, row.streak]),
    );

    const previewByConversation = new Map(
      ((previews ?? []) as ConversationPreviewRow[]).map((row) => [row.conversation_id, row]),
    );

    const listsByConversation = new Map<string, string[]>();
    for (const row of listRows ?? []) {
      const existing = listsByConversation.get(row.conversation_id);
      if (existing) existing.push(row.list_id);
      else listsByConversation.set(row.conversation_id, [row.list_id]);
    }

    /*
     * The preview rows name the newest message; this fetches those rows. One
     * query for the whole list, and bounded by the number of conversations
     * rather than by how much anyone has been talking.
     */
    /*
     * The previews of the conversations actually being hydrated, not of every
     * conversation this account has.
     *
     * `conversation_previews` is an RPC with no arguments, so it answers for
     * the whole account however few rows the caller asked about - and
     * `getConversation` asks about exactly one. Deriving the ids from its full
     * answer meant a single conversation refreshing considered all 78, and the
     * `messages_page` fetch below was sized by the account rather than by the
     * work.
     *
     * `ids` is what this call is for. `previewByConversation` still holds the
     * whole answer because a Map lookup costs nothing; what is scoped here is
     * the fetch.
     */
    /*
     * Without the roster no direct chat can be named, and a list built anyway
     * titled every one of them "Conversation". Throwing sends the caller to the
     * copy it already holds, which has the real names.
     */
    if (membersError) throw new Error(`conversation_members read failed: ${membersError.message}`);

    const wantedConversations = new Set(ids);
    const lastMessageIds = (previews ?? [])
      .filter((row) => wantedConversations.has(row.conversation_id))
      .map((row) => row.last_message_id)
      .filter((id): id is string => Boolean(id));

    const lastById = new Map<string, MessageRow>();
    const hasAi = rows.some((r) => r.kind === 'ai');

    /*
     * The preview rows, the roster's faces and the AI face, side by side.
     *
     * None of the four needs another's answer - they were sequential only
     * because they were written one under the other - and each was a full
     * round trip on the path between the splash and a current chat list.
     */
    const [, , { data: aiProfiles }, { data: aiPublicRows }] = await Promise.all([
      (async () => {
        if (lastMessageIds.length === 0) return;
        /*
         * Through the trim, like every other read - and only for the ones this
         * session has not already seen.
         *
         * This was the last `select('*')` on messages. Trimming it took a page of
         * twenty previews from 54 kB to 20.5 kB, and then measurement showed the
         * far larger problem: it ran **seventeen times** in a six-navigation
         * session, because every hydrate re-fetched the same twenty rows. 348 kB
         * to learn nothing new.
         *
         * A preview is the newest message of a conversation. It changes when a
         * new one arrives or that one is edited, and both of those already come
         * through realtime - which is what `#forgetPreview` hangs off. So holding
         * them by id for the life of the session is not a guess about staleness;
         * it is the same event that would have changed the answer.
         */
        const wanted = lastMessageIds.filter((id) => !this.#previewRows.has(id));
        if (wanted.length > 0) {
          const fetched = await this.#fetchMessagesById(wanted);
          // The list's previews are ciphertext too. Without this the home screen
          // would show base64 under every name.
          await openRows(fetched);
          for (const row of fetched) {
            /*
             * A row that would not open is not cached, and that is the whole of
             * why "Sent before you added this device" used to sit under a
             * conversation name and then correct itself.
             *
             * `openRow` writes the placeholder into `row.body` when a decrypt
             * fails, and this cache is held for the life of the session - so one
             * transient failure (keys still loading on a cold start, a device
             * that has not finished publishing) was promoted to the preview text
             * and stayed. The thread already refuses to cache a page that did not
             * fully decrypt, for exactly this reason and in almost these words;
             * previews were the one path that did not.
             *
             * Skipping the write costs a re-fetch on the next hydrate, which is
             * when it will open.
             */
            if (row.body !== UNREADABLE) this.#previewRows.set(row.id, row);
          }
        }
        for (const id of lastMessageIds) {
          const row = this.#previewRows.get(id);
          if (row) lastById.set(id, row);
        }
      })(),
      this.#loadPeople((members ?? []).map((m) => m.user_id)),
      // AI face: global public identity (same for everyone) + optional personal prefs.
      hasAi
        ? this.#client.from('ai_profiles').select('*').eq('user_id', me)
        : { data: [] as { user_id: string; display_name: string; avatar_url: string | null }[] },
      hasAi ? this.#client.rpc('get_ai_public_identity') : { data: null as null },
    ]);
    const aiByUser = new Map((aiProfiles ?? []).map((p) => [p.user_id, p]));

    const aiPublic = Array.isArray(aiPublicRows)
      ? (aiPublicRows[0] as
          | {
              display_name: string;
              avatar_url: string | null;
              bio: string | null;
            }
          | undefined)
      : (aiPublicRows as
          | {
              display_name: string;
              avatar_url: string | null;
              bio: string | null;
            }
          | null);

    return rows
      /*
       * A chat the member deleted is not in their list at all - not archived,
       * not empty, absent. It returns on its own when something newer arrives,
       * which is what `deleted` in the preview already accounts for.
       *
       * And a direct chat that has never carried a message is not in anybody's
       * list either. The row exists - the referral opened it, or somebody
       * tapped Message on a profile and backed out - but a list of threads
       * nobody has talked in claims a contact that was never made. One message
       * from either side makes it real; clearing does not unmake it, because
       * `has_messages` reads the whole table rather than the visible window.
       * Groups are exempt: they announce themselves the moment you are added,
       * which has always been their behaviour. The silent ones are remembered
       * so the live path can refuse to announce them back into the list.
       */
      .filter((row) => {
        const preview = previewByConversation.get(row.id);
        const silent =
          row.kind === 'direct' && preview?.has_messages === false;
        if (silent) this.#silentDirect.add(row.id);
        else this.#silentDirect.delete(row.id);
        /*
         * `allowSilent` is the point-read escape hatch. Opening the thread is
         * how a silent one stops being silent - somebody is about to write
         * into it - so resolving one by id must not refuse. The *list* keeps
         * it hidden, which is what the default does.
         */
        return (!silent || options?.allowSilent === true) && !preview?.deleted;
      })
      .map((row) => {
        const roster = (members ?? []).filter((m) => m.conversation_id === row.id);
        const mine = roster.find((m) => m.user_id === me);

        const preview = previewByConversation.get(row.id);
        const last = preview?.last_message_id
          ? lastById.get(preview.last_message_id)
          : undefined;

        const others = roster.filter((m) => m.user_id !== me);
        const otherUser = others[0] ? this.#people.get(others[0].user_id) : undefined;

        /*
         * How far the *others* have read.
         *
         * This used to be `undefined`, unconditionally, which is why the chat
         * list could never show a second tick: the thread knew the message had
         * been read and the row beside it still said "sent". One number was
         * missing from one call, and the two screens disagreed about the same
         * message.
         *
         * The furthest reader wins. In a group that means two ticks appear when
         * the first person reads it, which matches what the thread's "Seen by"
         * line counts from - a row cannot express "three of six", and pretending
         * a group behaves like a direct chat is better than saying nothing until
         * the last straggler catches up.
         */
        const theirReadAt = others
          .map((m) => Date.parse(m.last_read_at))
          .sort((a, b) => b - a)[0];
        // The furthest delivery, the same way: the grey double tick.
        const theirDeliveredAt = furthestDelivered(others);

        /*
         * And mine: the newest message here is from somebody else and past my
         * own delivered and read cursors, so it reached this device just now.
         * Only then is the server told - no blanket "check everything" call.
         */
        if (last && mine && last.sender_id !== me) {
          const at = parseTimestamp(last.created_at);
          const myCursor = Math.max(
            Date.parse(mine.last_read_at) || 0,
            mine.last_delivered_at ? Date.parse(mine.last_delivered_at) : 0,
          );
          if (at > myCursor) this.#deliver(row.id);
        }

        const aiProfile = row.kind === 'ai' ? aiByUser.get(me) : undefined;
        if (row.kind === 'ai') this.#aiConversationIds.add(row.id);

        // Global face first (owner default for everyone), personal name/avatar
        // only as optional polish on top.
        const aiTitle =
          aiProfile?.display_name?.trim() ||
          aiPublic?.display_name?.trim() ||
          // A side chat's own name ('New chat', 'Goa trip') is not PINGO AI's name.
          (row.ai_side ? undefined : row.title) ||
          'PINGO';
        const aiAvatar =
          aiProfile?.avatar_url || aiPublic?.avatar_url || undefined;

        // A real answer, kept for the day the next one fails.
        if (row.kind !== 'ai') {
          const realTitle = row.title ?? otherUser?.name;
          if (realTitle) {
            const face = row.avatar_url ?? otherUser?.avatarUrl;
            this.#titleMemo.set(row.id, { title: realTitle, ...(face ? { avatarUrl: face } : {}) });
          }
        }

        return {
          id: row.id,
          kind: row.kind,
          /*
           * A PINGO AI side chat: still `kind: 'ai'` with PINGO AI's name and
           * face, so the thread renders as PINGO AI's room. Its own name rides
           * beside it for the drawer. The provider keeps these out of the list.
           */
          ...(row.kind === 'ai' && row.ai_side
            ? { aiSide: true, aiChatTitle: row.title?.trim() || 'New chat' }
            : {}),
          // A direct chat is titled by whoever else is in it, per viewer.
          // AI is a person-shaped row: name from prefs, not a "bot" label.
          title: row.kind === 'ai' ? aiTitle : (row.title ?? otherUser?.name ?? this.#titleMemo.get(row.id)?.title ?? 'Conversation'),
          /*
           * A group's own picture, or the other person's.
           *
           * Checked in that order rather than merged: a group that has had its
           * picture removed must fall back to nothing, not to whichever member
           * happens to sort first - which would give the group a face belonging
           * to somebody who might later leave it.
           */
          ...(row.kind === 'ai' && aiAvatar
            ? { avatarUrl: aiAvatar }
            : row.avatar_url
              ? { avatarUrl: row.avatar_url }
              : otherUser?.avatarUrl
                ? { avatarUrl: otherUser.avatarUrl }
                : this.#titleMemo.get(row.id)?.avatarUrl
                  ? { avatarUrl: this.#titleMemo.get(row.id)!.avatarUrl! }
                  : {}),
          ...((row.kind === 'group' || row.kind === 'community') && row.description
            ? { description: row.description }
            : {}),
          ...((row.kind === 'group' || row.kind === 'community') && row.cover_url
            ? { coverUrl: row.cover_url }
            : {}),
          participantIds: roster.map((m) => m.user_id),
          // Only groups have ranks, so a direct chat carries an empty list
          // rather than an absent field the screens would have to guard.
          adminIds: roster.filter((m) => m.role === 'admin').map((m) => m.user_id),
          // Shared room backdrop - direct chats keep wallpaper on-device only.
          ...((row.kind === 'group' || row.kind === 'community') && row.wallpaper_id
            ? { wallpaperId: row.wallpaper_id }
            : {}),
          ...((row.kind === 'group' || row.kind === 'community') && row.wallpaper_photo_url
            ? { wallpaperPhotoUrl: row.wallpaper_photo_url }
            : {}),
          // Every kind of conversation, unlike the wallpaper: a timer is about
          // what is kept, and a direct chat is where that matters most.
          ...(row.disappear_seconds ? { disappearSeconds: row.disappear_seconds } : {}),
          /*
           * A preview never goes backwards to nothing.
           *
           * `last` is undefined whenever the row behind `last_message_id` did
           * not come back - the message was inserted a moment ago and this read
           * has not caught up, it failed to decrypt and was deliberately not
           * cached above, it is hidden on this device. Omitting the field then
           * makes `messagePreview` fall through to "No messages yet", and the
           * home screen said that about a conversation somebody had just sent a
           * message to, for the fraction of a second until the next hydrate.
           *
           * What this device already knew is a better answer than nothing in
           * every one of those cases, and it is replaced the moment a real one
           * arrives - `#bumpConversation` patches it on the incoming message,
           * ahead of any rebuild.
           */
          ...(last && !hiddenByBlock(last.sender_id, parseTimestamp(last.created_at))
            ? { lastMessage: toMessage(last, theirReadAt, theirDeliveredAt) }
            : this.#known.get(row.id)?.lastMessage
              ? { lastMessage: this.#known.get(row.id)!.lastMessage! }
              : {}),
          /*
           * Counted in SQL over the real rows, not over whatever this client
           * happened to have fetched - unless this device has read the thread
           * without telling anybody. The server cannot know about that cursor,
           * by design, so it is applied here: read after the last message means
           * nothing is unread, whatever the row says.
           */
          unreadCount:
            heldRead(row.id) >= (last ? parseTimestamp(last.created_at) : 0) ||
            (last && hiddenByBlock(last.sender_id, parseTimestamp(last.created_at)))
              ? 0
              : (preview?.unread_count ?? 0),
          pinned: mine?.pinned ?? false,
          // Both computed in SQL, so an expired mute needs nothing to clear it.
          muted: preview?.muted ?? false,
          ...(preview?.muted_until
            ? { mutedUntil: parseTimestamp(preview.muted_until) }
            : {}),
          favorite: mine?.favorite ?? false,
          /*
           * Raw, as the server sees it. Whether a chat with newer messages is
           * still archived is the reader's preference to answer, and the
           * service has no business knowing which way they set it.
           */
          archived: preview?.archived_at !== null && preview?.archived_at !== undefined,
          ...(preview?.archived_at
            ? { archivedAt: Date.parse(preview.archived_at) }
            : {}),
          listIds: listsByConversation.get(row.id) ?? [],
          /*
           * Whoever the socket says is typing, not an empty list.
           *
           * This was hardcoded to `[]`, and that is why typing appeared for a
           * moment and vanished. The indicator was set correctly by the
           * `typing:changed` event - and then the next conversation reload,
           * which realtime triggers constantly, rebuilt the row from the
           * database and wiped it. The dots lasted exactly until the next
           * refresh, which is usually a fraction of a second.
           *
           * Typing lives on the socket and no table has it, so a rebuild must
           * carry it across rather than assume nobody is there.
           */
          typingUserIds: [...(this.#liveTyping.get(row.id)?.userIds ?? [])],
          ...(this.#liveTyping.get(row.id)?.activity
            ? { typingActivity: this.#liveTyping.get(row.id)!.activity }
            : {}),
          /*
           * A rebuilt row keeps the reaction this device already knows about -
           * the rebuild reads the conversation, which a reaction never touches,
           * so without this opening a chat wiped "You reacted" off its row.
           */
          ...(this.#known.get(row.id)?.lastReaction
            ? { lastReaction: this.#known.get(row.id)!.lastReaction! }
            : {}),
          updatedAt: Math.max(
            Date.parse(row.last_message_at),
            this.#known.get(row.id)?.lastReaction?.at ?? 0,
          ),
          // Omitted entirely when there is no streak, so the row renders nothing.
          ...(streakByConversation.has(row.id)
            ? { streak: streakByConversation.get(row.id) }
            : {}),
        } satisfies Conversation;
      })
      .sort((a, b) => {
        if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
        return b.updatedAt - a.updatedAt;
      })
      /*
       * Remembered on the way out, so an arriving message does not have to ask
       * the server what this conversation looks like - see `#bumpConversation`.
       */
      .map((conversation) => {
        this.#known.set(conversation.id, conversation);
        return conversation;
      });
  }

  /**
   * The list row for a conversation a message just landed in.
   *
   * ## Why this exists
   *
   * The realtime handler used to call `getConversation`, whose comment said
   * "only a refetch can produce a correctly-shaped `Conversation`". That was
   * true and it was expensive: a rebuild is fourteen queries, and it ran once
   * per arriving message **on every recipient's device**. Measured over 15.8
   * hours of ordinary production traffic, that path was running at roughly 450
   * hydrations an hour - about 6 MB an hour, or 4 GB a month, to learn things
   * that had not changed.
   *
   * Nothing a new message changes is worth fourteen queries. The title is the
   * same, the roster is the same, the wallpaper is the same. What moves is the
   * preview line, the position in the list, and the unread count.
   *
   * ## What it does not do
   *
   * Invent a row it has never seen. Without a cached copy this returns
   * undefined and the caller falls back to the refetch, which is correct for
   * the one case that genuinely needs it: a conversation this device has not
   * loaded yet.
   *
   * The unread count is incremented rather than re-counted, so it can drift
   * from the server's own tally between rebuilds. That is the same arithmetic
   * the read cursor already does locally, and any real hydrate corrects it.
   */
  #bumpConversation(
    conversationId: ConversationId,
    message: Message,
    mine: boolean,
  ): Conversation | undefined {
    const known = this.#known.get(conversationId);
    if (!known) return undefined;

    const next: Conversation = {
      ...known,
      lastMessage: message,
      updatedAt: message.createdAt,
      unreadCount: mine ? known.unreadCount : known.unreadCount + 1,
    };
    this.#known.set(conversationId, next);
    return next;
  }

  /**
   * The ticks on the list row, when somebody has read what you sent.
   *
   * ## Why this is not a refetch
   *
   * The receipts handler used to call `getConversation` for every read cursor
   * that moved, and that is the single most expensive habit in the app. In a
   * group of nine, one message is read by eight people, so one message
   * produced eight rebuilds - nine queries each - on the sender's device
   * alone. Measured over an hour of ordinary traffic: 104 messages, 1,128
   * hydrations. Eleven per message, to learn the same roster, the same title,
   * the same wallpaper and the same streaks that were there a second ago.
   *
   * What a read receipt actually changes on the list is one tick, on one
   * message, and that is the whole of this function.
   *
   * ## What it deliberately does not decide
   *
   * Anything about messages that are not the newest one. The list only ever
   * draws the last message's state, so nothing else is worth carrying here -
   * the thread has its own receipts stream for the rest.
   */
  /**
   * A live "read" from somebody with this thread open (`PresenceHub.sendRead`):
   * the same news as their cursor moving in the database, seconds earlier.
   *
   * The database cursor that follows carries the server's own time, and is
   * what anybody not watching right now catches up from.
   */
  /*
   * Delivered receipts (20261203000000_delivered_receipts): tell the server
   * that what others sent has reached this device, so their single tick turns
   * into the grey double one. Batched: a burst of messages, or a list load and
   * a socket message together, is one call. `null` means every conversation.
   * The server moves a cursor only when something new from someone else is
   * behind it, so an extra call costs a query and nothing else.
   */
  #deliverQueue: Set<ConversationId> | null | undefined;
  #deliverTimer: ReturnType<typeof setTimeout> | undefined;

  #deliver(conversationId: ConversationId | null): void {
    if (conversationId === null) this.#deliverQueue = null;
    else if (this.#deliverQueue !== null) (this.#deliverQueue ??= new Set()).add(conversationId);
    if (this.#deliverTimer) return;
    this.#deliverTimer = setTimeout(() => {
      const queue = this.#deliverQueue;
      this.#deliverQueue = undefined;
      this.#deliverTimer = undefined;
      void this.#client
        .rpc('mark_delivered', { convs: queue === null || queue === undefined ? null : [...queue] })
        .then(
          () => undefined,
          () => undefined,
        );
    }, 800);
  }

  #readArrived(conversationId: ConversationId, userId: UserId, upTo: number | undefined): void {
    /*
     * Up to the newest message the reader had - their word, in server time -
     * never this clock or this device's newest: a message sent while the read
     * was in flight must not turn up already seen.
     */
    if (!upTo) return;
    const readAt = upTo;
    this.#emit({ type: 'receipts:changed', conversationId, readers: [{ userId, readAt }] });
    const patched = this.#markPreviewRead(conversationId, userId, readAt);
    if (patched) this.#emit({ type: 'conversation:updated', conversation: patched });
  }

  #markPreviewRead(
    conversationId: ConversationId,
    readerId: UserId,
    readAt: number,
    deliveredAt?: number,
  ): Conversation | undefined {
    const known = this.#known.get(conversationId);
    if (!known) return undefined;

    const last = known.lastMessage;
    /*
     * Nothing to mark, and that is still a hit - returning the cached row says
     * "no refetch needed" rather than "I do not know this conversation", which
     * is what `undefined` means to the caller.
     */
    if (!last) return known;
    // Their own message, their own cursor, or a cursor that has not reached
    // the message yet. None of the three changes a tick.
    if (last.authorId === readerId) return known;
    if (last.status === 'read') return known;
    const status =
      last.createdAt <= readAt ? 'read'
      : deliveredAt !== undefined && last.createdAt <= deliveredAt ? 'delivered'
      : undefined;
    if (!status || status === last.status || last.status === 'sending' || last.status === 'failed') return known;

    const next: Conversation = {
      ...known,
      lastMessage: { ...last, status },
    };
    this.#known.set(conversationId, next);
    return next;
  }

  // -- session -------------------------------------------------------------

  async getCurrentUser(): Promise<CurrentUser> {
    const id = await this.#userId();
    const { data, error } = await this.#client.from('profiles').select('*').eq('id', id).maybeSingle();

    // A read that failed is not a missing profile: offline it would hand back a
    // nameless user, which the startup snapshot then stores over the real one.
    if (error) throw error;

    if (!data) {
      // Signed in without a profile - the setup flow's job, not this one's.
      return {
        id,
        name: '',
        handle: '',
        presence: { state: 'online', lastSeenAt: Date.now() },
        settings: this.#settings,
      };
    }

    return { ...toUser(data), presence: { state: 'online', lastSeenAt: Date.now() }, settings: this.#settings };
  }

  /** In memory for this session - there is no settings table yet. */
  async updateSettings(settings: Partial<UserSettings>): Promise<CurrentUser> {
    this.#settings = { ...this.#settings, ...settings };
    return this.getCurrentUser();
  }

  // -- conversations -------------------------------------------------------

  async listConversations(): Promise<Conversation[]> {
    /*
     * The cache answers first when the network cannot.
     *
     * Not cache-first: a stale list shown ahead of a fresh one makes every
     * launch flash the wrong unread counts. This tries the network, and falls
     * back only when it fails - so an offline launch opens on the conversations
     * you had rather than on an empty screen with an error.
     */
    /*
     * Keyed by account, not by the word "all".
     *
     * One record per device meant the offline fallback below could hand a
     * signed-in account the previous account's conversation list - the same
     * crossing as the startup snapshot, and the list carries a preview line
     * from every chat. Two accounts on one phone is the ordinary case here.
     */
    const key = await this.#userId();

    /*
     * A burst of these is one query.
     *
     * The same rule as `getConversation`, and for a bigger reason: this one is
     * nine queries across the whole list, and navigating between the list and a
     * thread ran it thirteen times in a six-navigation session. Callers within
     * the window share the answer; anything after it is a fresh read, so the
     * list is never stale by more than a blink.
     */
    const inFlight = this.#conversationListRead;
    if (inFlight && Date.now() - inFlight.at < CONVERSATION_COALESCE_MS) return inFlight.work;

    /*
     * The newest reactions are asked for alongside the list, not after it.
     *
     * The RPC takes no arguments - it answers for the whole account - so it
     * never needed the list to exist first, and chaining it put one more round
     * trip between the splash and a current list, on every launch.
     */
    const reactions = this.#latestReactions();
    const work = this.#listConversationsOnce(key).then(async (list) =>
      this.#withLastReactions(list, await reactions),
    );
    this.#conversationListRead = { at: Date.now(), work };
    void work.then((list) => this.#prefetchNewest(list)).catch(() => undefined);
    void work
      .catch(() => undefined)
      .finally(() => {
        window.setTimeout(() => {
          if (this.#conversationListRead?.work === work) this.#conversationListRead = undefined;
        }, CONVERSATION_COALESCE_MS);
      });
    return work;
  }

  /** The read itself, so the coalescing above stays readable. */
  async #listConversationsOnce(key: string): Promise<Conversation[]> {
    try {
      /*
       * Ask what changed before reading everything.
       *
       * The list is nine queries and, on a cold start, the answer to all nine
       * is usually the answer this device already has on disk. Every deploy
       * reloads the fleet - `registerType: 'autoUpdate'` with `skipWaiting`,
       * which is deliberate - so "a cold start where nothing changed" is not
       * an edge case here, it is most of them.
       *
       * Three rows of about forty bytes decide it. If they match what was
       * stored beside the cached list, the cache *is* the answer.
       */
      const fingerprint = await this.#listFingerprint();
      if (fingerprint) {
        const cached = await this.#cachedList(key);
        // A cached list with nobody in it, or with chats that lost their names, is not an answer
        // worth reusing: read it again.
        if (cached && cached.fingerprint === fingerprint && cached.list.length > 0 && !hasUnnamed(cached.list)) {
          /*
           * Remembered, or nothing else works.
           *
           * `#bumpConversation` and `#publishRead` patch the list in place
           * from `#known`, and both fall back to a whole-account read when it
           * is empty. Returning the cache without filling it would save nine
           * queries now and spend nine on the next message that arrives.
           */
          for (const conversation of cached.list) {
            this.#known.set(conversation.id, conversation);
          }
          return cached.list;
        }

        /*
         * Something changed: read what changed, not everything.
         *
         * A mismatch used to throw the whole cached list away - nine queries
         * and ~80 kB for an account with fifty chats - when the usual cause is
         * one message in one conversation. Measured on 2026-10-28: 368 whole
         * reads a day out of 466 checks.
         */
        if (cached && cached.list.length > 0 && !hasUnnamed(cached.list)) {
          const patched = await this.#patchList(cached, fingerprint).catch(() => undefined);
          if (patched && patched.length > 0 && !hasUnnamed(patched)) {
            void sealRecord({ fingerprint, builtAt: cached.builtAt, list: patched }).then((sealed) =>
              localSet(STORE.conversations, key, sealed),
            );
            return patched;
          }
        }
      }

      const live = await this.#listConversationsFromNetwork();
      // Sealed too. The list carries message previews, which is to say it
      // carries the first line of every conversation you have.
      // Kept only when it is whole: an empty list, or one with unnamed chats, is what a bad read
      // looks like, and writing it down made a bad moment permanent.
      if (live.length > 0 && !hasUnnamed(live)) {
        void sealRecord({ fingerprint, builtAt: Date.now(), list: live }).then((sealed) =>
          localSet(STORE.conversations, key, sealed),
        );
      }
      return live;
    } catch (cause) {
      const cached = await this.#cachedList(key);
      if (cached) {
        for (const conversation of cached.list) {
          this.#known.set(conversation.id, conversation);
        }
        return cached.list;
      }
      throw cause;
    }
  }

  /**
   * The cached list, in either shape it has been written in.
   *
   * Records from before the fingerprint existed are the bare array. They are
   * read back without one, which means they never match and are replaced by
   * the first real read - which is the correct outcome, not a fallback.
   */
  async #cachedList(
    key: string,
  ): Promise<{ fingerprint?: string; builtAt?: number; list: Conversation[] } | undefined> {
    const stored = await openRecord<
      Conversation[] | { fingerprint?: string; builtAt?: number; list: Conversation[] }
    >(await localGet<unknown>(STORE.conversations, key));

    if (!stored) return undefined;
    if (Array.isArray(stored)) return { list: stored };
    return Array.isArray(stored.list) ? stored : undefined;
  }

  /**
   * Everything that can change this list, in three rows.
   *
   * - the newest `last_message_at`: a message arriving anywhere;
   * - how many conversations there are: one started, left or archived away;
   * - the newest `last_read_at`: a badge cleared on another device, and the
   *   ticks on what this user sent, which move when somebody else reads.
   *
   * All three are scoped by RLS to what this account can see, so none of them
   * needs a membership list to ask - which is the point, because fetching the
   * memberships is already a third of what this is trying to avoid.
   *
   * Returns `undefined` when any of them fails, and an unknown answer must
   * always mean "read it properly". A fingerprint that silently matched on a
   * failed request would freeze the list for as long as the failure lasted.
   */
  async #listFingerprint(): Promise<string | undefined> {
    const [newest, total, read] = await Promise.all([
      this.#client
        .from('conversations')
        .select('last_message_at')
        .order('last_message_at', { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle(),
      this.#client.from('conversations').select('id', { count: 'exact', head: true }),
      this.#client
        .from('conversation_members')
        .select('last_read_at')
        .order('last_read_at', { ascending: false, nullsFirst: false })
        .limit(1)
        .maybeSingle(),
    ]);

    if (newest.error || total.error || read.error) return undefined;

    return [
      newest.data?.last_message_at ?? '',
      total.count ?? 0,
      read.data?.last_read_at ?? '',
    ].join('|');
  }

  /**
   * The cached list with only the conversations that moved read again.
   *
   * The fingerprint says *that* something changed; its parts say where to look.
   * A newer `last_message_at` names the conversations a message arrived in, a
   * newer `last_read_at` the ones somebody read. Those are hydrated and merged
   * over the cached rows; everything else is kept as it was.
   *
   * Returns `undefined` - read the whole list - whenever the cheap answer could
   * be wrong: no fingerprint stored, a different number of conversations (one
   * joined or left, which no timestamp records), a cache older than
   * `LIST_FULL_READ_MS`, too many changes for a patch to be cheaper, or any
   * failed request.
   */
  async #patchList(
    cached: { fingerprint?: string; builtAt?: number; list: Conversation[] },
    fingerprint: string,
  ): Promise<Conversation[] | undefined> {
    if (!cached.fingerprint || !cached.builtAt) return undefined;
    if (Date.now() - cached.builtAt > LIST_FULL_READ_MS) return undefined;

    const [oldNewest, oldTotal, oldRead] = cached.fingerprint.split('|');
    const [newest, total, read] = fingerprint.split('|');
    if (oldTotal !== total) return undefined;
    // A part that was empty before cannot be compared against.
    if ((newest !== oldNewest && !oldNewest) || (read !== oldRead && !oldRead)) return undefined;

    const messaged = newest !== oldNewest
      ? this.#client
          .from('conversations')
          .select('*')
          .gt('last_message_at', oldNewest)
          .limit(DELTA_LIMIT)
      : undefined;
    // Anyone's cursor, not only mine: the ticks on what I sent move when they read.
    const readIn = read !== oldRead
      ? this.#client
          .from('conversation_members')
          .select('conversation_id')
          .gt('last_read_at', oldRead)
          .limit(DELTA_LIMIT)
      : undefined;

    const [messagedRows, readRows] = await Promise.all([messaged, readIn]);
    if (messagedRows?.error || readRows?.error) return undefined;
    if ((messagedRows?.data?.length ?? 0) >= DELTA_LIMIT || (readRows?.data?.length ?? 0) >= DELTA_LIMIT) {
      return undefined;
    }

    const rows = new Map<string, ConversationRow>(
      (messagedRows?.data ?? []).map((row) => [row.id, row as ConversationRow]),
    );
    const missing = [
      ...new Set((readRows?.data ?? []).map((row) => row.conversation_id)),
    ].filter((id) => !rows.has(id));
    if (missing.length > 0) {
      const { data, error } = await this.#client.from('conversations').select('*').in('id', missing);
      if (error) return undefined;
      for (const row of data ?? []) rows.set(row.id, row as ConversationRow);
    }

    for (const conversation of cached.list) this.#known.set(conversation.id, conversation);
    if (rows.size === 0) return cached.list;

    const me = await this.#userId();
    // The same rule as the whole read: AI side chats live in their drawer.
    const changed = [...rows.values()].filter((row) => !row.ai_side);
    const fresh = await this.#hydrate(changed, me);

    /*
     * Replaced by id, and dropped when the hydrate dropped them: a chat that
     * was deleted, or a direct chat that went silent, leaves the list exactly
     * as it would have on a whole read.
     */
    const byId = new Map(cached.list.map((conversation) => [conversation.id, conversation]));
    for (const row of rows.values()) byId.delete(row.id);
    for (const conversation of fresh) byId.set(conversation.id, conversation);

    return [...byId.values()].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt - a.updatedAt;
    });
  }

  async #listConversationsFromNetwork(): Promise<Conversation[]> {
    const me = await this.#userId();

    /*
     * The memberships and the conversations together, not one after the other.
     *
     * The second used to wait for the first so it could name the ids - one
     * whole round trip spent on the way to a current list, to ask for exactly
     * what RLS already returns: "members read their conversations" is the only
     * select policy on the table, the same scoping `#listFingerprint` relies
     * on. The membership list is kept, and still filters, so a policy that is
     * ever widened cannot put somebody else's conversation in this list.
     */
    const [{ data: memberships, error: membershipsError }, { data: rows, error: rowsError }] = await Promise.all([
      this.#client.from('conversation_members').select('conversation_id').eq('user_id', me),
      this.#client.from('conversations').select('*'),
    ]);

    /*
     * A failed read is not an empty account.
     *
     * Both errors used to be dropped, so a request that failed - a timeout, a
     * 5xx, a rate limit - looked like "no memberships", the next line returned
     * an empty list, and that list was then written to disk beside the
     * fingerprint. Everyone's chats vanished and stayed gone until something
     * changed the fingerprint. Throwing falls back to the cached list instead.
     */
    if (membershipsError || rowsError) {
      throw new Error(`conversation list read failed: ${(membershipsError ?? rowsError)!.message}`);
    }

    const ids = new Set((memberships ?? []).map((m) => m.conversation_id));
    if (ids.size === 0) return [];
    /*
     * PINGO AI side chats are not in the chat list: they live in PINGO AI's
     * drawer (`listAiChats`), and open by id like any thread.
     */
    return this.#hydrate(
      (rows ?? []).filter((row) => ids.has(row.id) && !row.ai_side),
      me,
    );
  }

  // -- conversation management ----------------------------------------------

  /*
   * Every one of these writes to `conversation_members` for this user only, so
   * RLS on `user_id = auth.uid()` is what makes them safe - there is no way to
   * express "archive it for them" and no code path that would want to.
   */

  async setConversationFlags(
    conversationIds: ConversationId[],
    flags: ConversationFlags,
  ): Promise<void> {
    if (conversationIds.length === 0) return;
    const me = await this.#userId();

    const patch: Database['public']['Tables']['conversation_members']['Update'] = {};
    if (flags.pinned !== undefined) patch.pinned = flags.pinned;
    if (flags.mutedUntil !== undefined) {
      /*
       * `Infinity` is stored as Postgres `infinity` rather than as a date far
       * enough away to look permanent. A sentinel year would eventually arrive,
       * and every read would have to know which one was chosen to mean forever.
       */
      patch.muted_until =
        flags.mutedUntil === null
          ? null
          : Number.isFinite(flags.mutedUntil)
            ? new Date(flags.mutedUntil).toISOString()
            : 'infinity';
    }
    if (flags.favorite !== undefined) patch.favorite = flags.favorite;
    if (flags.archived !== undefined) {
      patch.archived_at = flags.archived ? new Date().toISOString() : null;
      /*
       * Archiving un-pins. The pinned section sits above the main list, so a
       * pinned-and-archived chat would have to be in two places at once - and
       * the pin limit would be spent on something the user has put away.
       */
      if (flags.archived) patch.pinned = false;
    }
    if (flags.unread !== undefined) {
      patch.marked_unread = flags.unread;
      // Marking read has to move the cursor too, or the real unreads survive
      // and the row goes straight back to bold.
      if (!flags.unread) patch.last_read_at = new Date().toISOString();
    }

    if (Object.keys(patch).length === 0) return;

    /*
     * Shown now, written behind.
     *
     * This wrote the flags and then rebuilt each conversation from the server
     * - members, previews, streaks, lists - before anything on screen moved.
     * Measured: a mute appeared after 3.8 s, an unmute after 2.0 s, on a good
     * connection. The row already holds everything but the flag, so the flag
     * is applied to it at once; the write follows, and a write that fails puts
     * the row back and throws, for the caller to say so.
     */
    const before = conversationIds.flatMap((id) => {
      const known = this.#known.get(id);
      return known ? [known] : [];
    });
    for (const known of before) {
      const next = this.#withFlags(known, flags);
      this.#known.set(known.id, next);
      this.#emit({ type: 'conversation:updated', conversation: next });
    }

    try {
      await this.#writeMembership(conversationIds, me, patch);
    } catch (cause) {
      for (const known of before) {
        this.#known.set(known.id, known);
        this.#emit({ type: 'conversation:updated', conversation: known });
      }
      throw cause;
    }

    // Only a conversation this device has never loaded needs the server's copy.
    const unknown = conversationIds.filter((id) => !before.some((known) => known.id === id));
    if (unknown.length > 0) await this.#refresh(unknown);
  }

  /** A conversation with the flags applied, the way the server will store them. */
  #withFlags(conversation: Conversation, flags: ConversationFlags): Conversation {
    const next: Conversation = { ...conversation };
    if (flags.pinned !== undefined) next.pinned = flags.pinned;
    if (flags.favorite !== undefined) next.favorite = flags.favorite;
    if (flags.mutedUntil !== undefined) {
      if (flags.mutedUntil === null) {
        next.muted = false;
        delete next.mutedUntil;
      } else {
        next.muted = flags.mutedUntil > Date.now();
        next.mutedUntil = flags.mutedUntil;
      }
    }
    if (flags.archived !== undefined) {
      next.archived = flags.archived;
      if (flags.archived) {
        next.archivedAt = Date.now();
        // Archiving un-pins, as the write below does.
        next.pinned = false;
      } else {
        delete next.archivedAt;
      }
    }
    if (flags.unread !== undefined) {
      next.unreadCount = flags.unread ? Math.max(next.unreadCount, 1) : 0;
    }
    return next;
  }

  async deleteConversations(conversationIds: ConversationId[]): Promise<void> {
    if (conversationIds.length === 0) return;
    const me = await this.#userId();
    const now = new Date().toISOString();

    /*
     * Both timestamps. `cleared_at` hides the history, `deleted_at` hides the
     * row - a chat that only cleared would sit in the list looking empty, and
     * one that only "deleted" would come back with its whole history intact the
     * moment anyone replied.
     */
    await this.#writeMembership(conversationIds, me, {
      cleared_at: now,
      deleted_at: now,
      pinned: false,
      marked_unread: false,
    });

    for (const id of conversationIds) {
      void this.#forgetThread(id);
      this.#emit({ type: 'conversation:removed', conversationId: id });
    }
  }

  async deleteChatsForEveryone(conversationIds: ConversationId[]): Promise<void> {
    for (const id of conversationIds) {
      const { error } = await this.#client.rpc('delete_chat_for_everyone', { p_conversation_id: id });
      if (error) throw new Error(error.message);
      // The server hid it from this person's list as well; the screen follows.
      void this.#forgetThread(id);
      this.#emit({ type: 'conversation:removed', conversationId: id });
    }
  }

  async clearConversations(conversationIds: ConversationId[]): Promise<void> {
    if (conversationIds.length === 0) return;
    const me = await this.#userId();

    await this.#writeMembership(conversationIds, me, {
      cleared_at: new Date().toISOString(),
    });
    for (const id of conversationIds) void this.#forgetThread(id);
    await this.#refresh(conversationIds);
  }

  /**
   * Updates this user's membership rows, and refuses to succeed quietly.
   *
   * An `update` filtered by RLS does not error - it matches nothing and returns
   * 200. So an archive that the policy declines, or one aimed at a conversation
   * the user is not in, would look exactly like an archive that worked, and the
   * row would spring back on the next refresh with no explanation. Asking for
   * the count is what turns that into a failure the UI can report.
   */
  async #writeMembership(
    conversationIds: ConversationId[],
    me: UserId,
    patch: Database['public']['Tables']['conversation_members']['Update'],
  ): Promise<void> {
    const { error, count } = await this.#client
      .from('conversation_members')
      .update(patch, { count: 'exact' })
      .eq('user_id', me)
      .in('conversation_id', conversationIds);

    if (error) throw error;
    if (!count) throw new Error('No conversations were updated.');
  }

  /** Re-reads the affected rows so the list reflects what the server now says. */
  async #refresh(conversationIds: ConversationId[]): Promise<void> {
    for (const id of conversationIds) {
      const conversation = await this.getConversation(id);
      if (conversation) this.#emit({ type: 'conversation:updated', conversation });
      // Gone from this member's list - archived away, or deleted.
      else this.#emit({ type: 'conversation:removed', conversationId: id });
    }
  }

  // -- custom lists ----------------------------------------------------------

  async listChatLists(): Promise<ChatList[]> {
    const me = await this.#userId();

    const [{ data: lists }, { data: members }] = await Promise.all([
      this.#client.from('chat_lists').select('*').eq('owner_id', me).order('name'),
      // RLS already restricts this to lists I own, so no second filter is needed.
      this.#client.from('chat_list_members').select('list_id'),
    ]);

    const counts = new Map<string, number>();
    for (const row of members ?? []) {
      counts.set(row.list_id, (counts.get(row.list_id) ?? 0) + 1);
    }

    return (lists ?? []).map((row) => ({
      id: row.id,
      name: row.name,
      count: counts.get(row.id) ?? 0,
    }));
  }

  async createChatList(name: string): Promise<ChatList> {
    const me = await this.#userId();
    const { data, error } = await this.#client
      .from('chat_lists')
      .insert({ owner_id: me, name: name.trim() })
      .select()
      .single();

    if (error) throw error;
    return { id: data.id, name: data.name, count: 0 };
  }

  async renameChatList(listId: string, name: string): Promise<void> {
    const { error } = await this.#client
      .from('chat_lists')
      .update({ name: name.trim() })
      .eq('id', listId);
    if (error) throw error;
  }

  async deleteChatList(listId: string): Promise<void> {
    // Membership rows go with it by cascade; the conversations are untouched,
    // because a list is a view of chats rather than a container holding them.
    const { error } = await this.#client.from('chat_lists').delete().eq('id', listId);
    if (error) throw error;
  }

  async setChatListMembership(
    listId: string,
    conversationIds: ConversationId[],
    member: boolean,
  ): Promise<void> {
    if (conversationIds.length === 0) return;

    if (member) {
      const { error } = await this.#client
        .from('chat_list_members')
        .upsert(
          conversationIds.map((conversation_id) => ({ list_id: listId, conversation_id })),
          // Filing a chat twice is not an error, it is a no-op.
          { onConflict: 'list_id,conversation_id', ignoreDuplicates: true },
        );
      if (error) throw error;
    } else {
      const { error } = await this.#client
        .from('chat_list_members')
        .delete()
        .eq('list_id', listId)
        .in('conversation_id', conversationIds);
      if (error) throw error;
    }

    await this.#refresh(conversationIds);
  }

  /**
   * One conversation, rebuilt from the server.
   *
   * ## Why a burst of these has to become one
   *
   * `#hydrate` is nine queries - the row, the roster, the profiles behind it,
   * the previews, the streaks, the lists, the AI profile, the privacy flags -
   * and almost every caller here is a realtime event. Opening one thread of
   * fifty messages produced thirty reads of `conversation_members`, nineteen of
   * `conversations`, nineteen `conversation_previews`, seventeen `profiles`:
   * 289 requests for 53 distinct URLs, because each arriving row announced
   * itself separately and each announcement re-read the whole list.
   *
   * So calls made while one is already running share its answer, and a call
   * made within a blink of one finishing gets that answer rather than starting
   * again. The window is deliberately short - long enough to fold a burst of
   * events from one send, far too short for anybody to see a stale row.
   */
  async getConversation(id: ConversationId): Promise<Conversation | undefined> {
    const pending = this.#conversationReads.get(id);
    if (pending && Date.now() - pending.at < CONVERSATION_COALESCE_MS) return pending.work;

    const work = (async () => {
      const me = await this.#userId();
      const { data } = await this.#client
        .from('conversations')
        .select('*')
        .eq('id', id)
        .maybeSingle();
      if (!data) return undefined;
      // Point read, not a list render: a thread created moments ago by
      // `startDirectConversation` is still silent, and the navigation that
      // follows needs it resolved. See `allowSilent` in `#hydrate`.
      const [conversation] = await this.#hydrate([data], me, { allowSilent: true });
      return conversation;
    })();

    this.#conversationReads.set(id, { at: Date.now(), work });

    /*
     * The entry is dropped once the window is up rather than kept and checked,
     * so a conversation nobody is looking at stops occupying memory - and a
     * failed read is never the answer a later caller gets.
     */
    void work
      .catch(() => undefined)
      .finally(() => {
        window.setTimeout(() => {
          if (this.#conversationReads.get(id)?.work === work) {
            this.#conversationReads.delete(id);
          }
        }, CONVERSATION_COALESCE_MS);
      });

    return work;
  }

  /** A thread, without what somebody blocked sent after the block (features/safety/blocks.ts). */
  async listMessages(
    conversationId: ConversationId,
    options?: { limit?: number; before?: MessageId; onEarly?: (messages: Message[]) => void },
  ): Promise<Message[]> {
    const shown = (list: Message[]) => list.filter((m) => !hiddenByBlock(m.authorId, m.createdAt));
    const onEarly = options?.onEarly;
    const read = () =>
      this.#listMessagesAll(conversationId, {
        ...options,
        ...(onEarly ? { onEarly: (early: Message[]) => onEarly(shown(early)) } : {}),
      });

    // Paging back is never shared: each `before` is a different question.
    if (options?.before) return shown(await read());

    /*
     * The newest page is asked once, however many callers want it.
     *
     * The chat list starts this read for the chats that changed while the app
     * was closed (`#prefetchNewest`), and tapping one of them a moment later
     * used to ask the same question again from the beginning - a second delta,
     * a second reactions read, a second wait, and the stale cached page on
     * screen for all of it. That second wait is the "it loads twice" report:
     * the list had already spent the time, and the thread spent it again.
     *
     * A read still in flight is always shared. A finished one is shared only
     * while it can still be trusted, which is two conditions: it started with
     * the socket connected - so anything newer than its snapshot came as an
     * event - and no event for this thread has arrived since, which `#emit`
     * enforces by retiring the entry. Without the socket a finished read is
     * never reused; the thread asks again, and the delta it asks is small
     * because the shared read already moved the cursor.
     *
     * A caller joining a shared read does not get its `onEarly`. The early
     * paint exists for a thread with nothing on disk, and the reads that get
     * shared are the prefetch's, which only runs where there is a cached page.
     */
    const shared = this.#newestPages.get(conversationId);
    if (shared && (!shared.done || (shared.live && Date.now() - shared.at < NEWEST_PAGE_REUSE_MS))) {
      return shown(await shared.work);
    }

    const entry = {
      at: Date.now(),
      live: this.#connection === 'connected',
      done: false,
      work: read(),
    };
    this.#newestPages.set(conversationId, entry);
    try {
      const all = await entry.work;
      entry.done = true;
      return shown(all);
    } catch (cause) {
      // A failure is nobody's answer.
      if (this.#newestPages.get(conversationId) === entry) this.#newestPages.delete(conversationId);
      throw cause;
    }
  }

  /**
   * The newest page of each thread being read or just read - see
   * `listMessages`. Retired by `#emit` the moment anything changes it.
   */
  #newestPages = new Map<
    ConversationId,
    { at: number; live: boolean; done: boolean; work: Promise<Message[]> }
  >();

  /**
   * Brings the top of the list's threads up to date before anybody opens them.
   *
   * ## Why
   *
   * The list and a thread are separate reads of the same news. A launch after
   * messages arrived painted the cached list, waited a second or two for the
   * fresh one - and then, when the chat was opened, painted the cached *page*
   * from before those messages and waited about as long again for the thread's
   * own delta. Nothing the list had learned reached the thread: the list
   * fetches previews, the thread fetches pages, and they share no cache.
   *
   * So the moment the list knows a chat near the top has something newer than
   * this device's page of it, that page's delta starts. If it finishes before
   * the tap, the disk page is already current and the open paints the right
   * thing first; if it is still running, the open joins it rather than
   * starting again.
   *
   * ## What it will not do
   *
   * Only threads that already have a page and a cursor - the delta path, a few
   * rows each. A thread never opened on this device would cost a whole page of
   * history for a chat that may not be opened at all, and stays an open-time
   * read. And only the top few, because that is where the tap lands.
   *
   * ponytail: a delta the service declines (a placeholder owed its retry, or
   * more than DELTA_LIMIT rows changed) falls through to a full page here like
   * it would on open; rare, and bounded by PREFETCH_THREADS per list read.
   * Give `#listMessagesAll` a delta-only mode if egress ever shows it.
   */
  async #prefetchNewest(list: Conversation[]): Promise<void> {
    const top = list.filter((c) => !c.archived && c.lastMessage).slice(0, PREFETCH_THREADS);
    for (const conversation of top) {
      if (this.#newestPages.has(conversation.id)) continue;
      const cursor = await this.#syncCursor(conversation.id).catch(() => undefined);
      if (!cursor) continue;
      // Nothing newer than what this device stored: the cached page is current.
      if ((conversation.lastMessage?.createdAt ?? 0) <= Date.parse(cursor)) continue;
      void this.listMessages(conversation.id, { limit: MESSAGE_PAGE_CACHE }).catch(() => undefined);
    }
  }

  /**
   * Everything this device holds of a conversation's history: the page, the
   * stored rows, the run and the sync cursor.
   *
   * A chat that was deleted or cleared has to come back empty, not from the
   * disk. The server already stops returning the old messages (`messages_page`
   * honours `cleared_at`), but this device kept a full copy and drew it the
   * moment the chat was opened again - which is how a deleted chat returned with
   * all of its history as soon as somebody wrote.
   */
  async #forgetThread(conversationId: ConversationId): Promise<void> {
    this.#clearedSeen.set(conversationId, Math.max(this.#clearedSeen.get(conversationId) ?? 0, Date.now()));
    try {
      const keys = await localKeys(STORE.messageRows, messageRowRange(conversationId));
      await Promise.all(keys.map((key) => localDelete(STORE.messageRows, key)));
    } catch {
      // The rows are a shadow copy; the page and cursor below are what get drawn.
    }
    await Promise.allSettled([
      localDelete(STORE.messages, conversationId),
      localDelete(STORE.meta, `rows:${conversationId}`),
      localDelete(STORE.meta, `sync:${conversationId}`),
      localDelete(STORE.meta, `retried:${conversationId}`),
    ]);
  }

  /**
   * A clear that happened somewhere else - another device, or the other person
   * deleting the chat for everyone - has to empty the copy held here as well.
   * One small question when a thread is opened; the answer is remembered, so a
   * clear is acted on once.
   */
  async #honourClearedHistory(conversationId: ConversationId): Promise<void> {
    try {
      const me = await this.#userId();
      const { data } = await this.#client
        .from('conversation_members')
        .select('cleared_at')
        .eq('conversation_id', conversationId)
        .eq('user_id', me)
        .maybeSingle();
      const at = data?.cleared_at ? Date.parse(data.cleared_at) : 0;
      if (!at) return;
      const seen = (await openRecord<number>(await localGet<unknown>(STORE.meta, `cleared:${conversationId}`))) ?? 0;
      if (at <= seen) return;
      await this.#forgetThread(conversationId);
      await localSet(STORE.meta, `cleared:${conversationId}`, await sealRecord(at));
    } catch {
      // Offline: the server still hides it on the next read, and this is asked again.
    }
  }

  async #listMessagesAll(
    conversationId: ConversationId,
    options?: { limit?: number; before?: MessageId; onEarly?: (messages: Message[]) => void },
  ): Promise<Message[]> {
    if (options?.before) return this.#listOlder(conversationId, options);

    // Before any copy on this device is trusted: has the history been cleared since it was kept?
    await this.#honourClearedHistory(conversationId);

    /*
     * Milestone 3: ask what changed, not for the page again.
     *
     * The old path refetched fifty messages every time a conversation was
     * opened, whether or not anything had happened in it. This asks a single
     * indexed question instead - and for a quiet conversation the answer is
     * zero rows, so opening it costs one small query rather than a page of
     * history and a page of decryption.
     *
     * Everything here is conditional on already having a trustworthy local
     * copy. Without a cursor, without a cached page, or if the delta cannot be
     * answered cleanly, it falls through to the full fetch below, which is
     * slower and always correct. That asymmetry is deliberate: the fast path
     * is allowed to decline, and the correct path is not allowed to be skipped.
     */
    const cursor = await this.#syncCursor(conversationId);
    const cached = cursor ? await this.cachedMessages(conversationId) : undefined;

    /*
     * A cached page carrying the placeholder is not an answer.
     *
     * `openRow` writes "sent before you added this device" into the body when a
     * message cannot be opened, and a page holding one used to be corrected by
     * the next open, because every open refetched. The delta path removed that
     * safety net: when nothing has changed it returns the cached page and asks
     * the server for nothing, so a placeholder that reached the disk once was
     * served forever and the real message never came back.
     *
     * Declining here costs one fetch and is the difference between a temporary
     * failure and a permanent one.
     *
     * ## Once, though. Not for ever.
     *
     * The reasoning above holds for a placeholder a refetch could clear. It
     * does not hold for the case that actually produces most of them: a message
     * sent before this device existed carries no wrapped key for it, so the
     * bytes to open it do not exist anywhere and no number of refetches will
     * invent them. That page is poisoned permanently, and this gate therefore
     * disabled the delta path permanently with it - measured at two full pages
     * and 610 kB on every open of a conversation the device already held in
     * full, for ever.
     *
     * So the retry is bounded. One full fetch to clear a placeholder that can
     * be cleared, and after that the cached page is accepted for what it is:
     * the best answer that exists on this device.
     */
    const hasPlaceholder = cached?.some((message) => message.body === UNREADABLE) ?? false;
    const trusted = shouldTrustCache({
      hasPlaceholder,
      alreadyRetried: await this.#placeholderRetried(conversationId),
    });

    if (cursor && cached && trusted) {
      const changed = await this.#deltaMessages(conversationId, cursor);

      if (changed) {
        if (changed.length === 0) {
          // Nothing has happened here since last time. The cached page is the
          // answer, and no message was fetched or decrypted to establish that.
          this.#deltaStats.hits += 1;
          /*
           * Still signed, though.
           *
           * The messages are unchanged; their URLs are not. A signature lasts
           * an hour and this cache lasts until the thread changes, so a quiet
           * conversation came back with every photo pointing at an expired
           * URL - a thread of broken images, from the one path that returned
           * without signing anything.
           */
          return this.#signPhotos([], await this.#withReactions(cached));
        }

        const decrypted = await openRows(changed);
        if (decrypted) {
          const merged = await this.#withReactions(
            mergeMessages(cached, changed.map((row) => toMessage(row, undefined))),
          );
          this.#deltaStats.hits += 1;
          this.#deltaStats.rowsFetched += changed.length;

          void sealRecord(merged).then((sealed) =>
            localSet(STORE.messages, conversationId, sealed),
          );
          void writeMessageRows(conversationId, merged);
          void this.#extendRowRun(conversationId, runOf(conversationId, merged));
          void this.#setSyncCursor(conversationId, newestUpdatedAt(changed, cursor));

          return this.#signPhotos(changed, merged);
        }
      }
    }

    this.#deltaStats.misses += 1;

    try {
      const live = await this.#listMessagesFromNetwork(conversationId, options);
      // Sealed with this device's database key before it reaches the disk.
      /*
       * Only cache what was fully readable.
       *
       * A page containing a placeholder must not be written to disk: the
       * placeholder would be served ahead of the network next time and a
       * temporary decryption failure would look permanent. Skipping the write
       * costs one refetch and keeps the message recoverable.
       *
       * ## And exactly one refetch
       *
       * "Costs one refetch" was the intention and not what happened. A message
       * sent before this device existed has no wrapped key for it anywhere, so
       * its placeholder is permanent - and this gate then refused to cache the
       * page containing it for ever. A conversation with one such message never
       * had a local copy at all: no cache, no cursor, and therefore two full
       * network pages on every single open.
       *
       * So the second attempt accepts the page. The placeholder is stored with
       * it, which is honest - it is what this device can actually read - and
       * the thread stops paying 610 kB to rediscover that every time.
       */
      const retried = await this.#placeholderRetried(conversationId);
      if (!this.#pageFullyDecrypted && !retried) {
        await this.#notePlaceholderRetry(conversationId);
      }

      if (this.#pageFullyDecrypted || retried) {
        void sealRecord(live).then((sealed) => localSet(STORE.messages, conversationId, sealed));

        /*
         * The same page, written again as individual rows.
         *
         * Beside the blob rather than instead of it: the blob is this page, the
         * rows are the history it is the newest end of. The integrity check
         * stays - it is what proved the two agree on real data before anything
         * was allowed to read the rows, and it costs nothing to keep proving.
         *
         * Not awaited, and failures inside are swallowed: a copy that cannot be
         * written must not be able to affect what the user sees.
         */
        void writeMessageRows(conversationId, live).then((written) =>
          verifyRowStore(conversationId, live).then((integrity) => {
            this.#rowStoreIntegrity.set(conversationId, { ...integrity, written });
          }),
        );

        // How far back the device can now be trusted to page from disk. This
        // stretch may or may not join what was already stored; `extendRun`
        // decides, and drops the run rather than welding it across a gap.
        // An empty conversation has no stretch and leaves the run alone.
        if (live.length > 0) void this.#extendRowRun(conversationId, runOf(conversationId, live));

        /*
         * Seed the cursor from what was just stored, so the next open can take
         * the delta path. Set only when the page decrypted completely - a
         * cursor implies the local copy is trustworthy, and claiming that over
         * a page with a placeholder in it would let the delta path skip past
         * the very message that failed.
         */
        void this.#setSyncCursor(conversationId, this.#pageNewestUpdatedAt);
      } else {
        // Drop any previously poisoned copy, so the stale placeholder cannot
        // outlive the failure that produced it.
        void localDelete(STORE.messages, conversationId);
      }
      return live;
    } catch (cause) {
      const cached = await openRecord<Message[]>(
        await localGet<unknown>(STORE.messages, conversationId),
      );
      if (cached) return cached;
      throw cause;
    }
  }

  /**
   * The last completed load, from disk. Sealed, like everything else here.
   *
   * Costs one IndexedDB read and one AES-GCM decrypt - measured at 0.41ms for
   * a comparable record - against a median 2311.8ms for the three network
   * calls it stands in for. That ratio is the entire point of this method.
   */
  async cachedStartup(): Promise<StartupSnapshot | undefined> {
    const snapshot = await openRecord<StartupSnapshot>(
      await localGet<unknown>(STORE.meta, 'startup'),
    );

    // A snapshot with no conversations is indistinguishable from a fresh
    // account, and painting an empty list that fills in a second later is
    // worse than waiting. Treated as absent.
    if (!snapshot || snapshot.conversations.length === 0) return undefined;

    /*
     * And it has to belong to whoever is signed in now.
     *
     * There is one snapshot per device, not one per account, so after
     * switching accounts this handed the new session the previous account's
     * conversations, contacts and profile - painted instantly, before any
     * network call could correct it. It is why switching appeared not to work
     * at all: you tapped a different face and arrived at the same chat list.
     *
     * It is also the more serious half of that bug. The cache is sealed to the
     * device rather than to the account, so it opens perfectly well for the
     * wrong person - two accounts on one phone is the ordinary case here, not
     * an exotic one.
     *
     * Discarded rather than deleted: the other account's snapshot is still
     * correct for the other account, and leaving it is what keeps switching
     * back fast.
     */
    const me = await this.#userId();
    if (snapshot.currentUser.id !== me) return undefined;
    for (const c of snapshot.conversations) {
      if (c.kind !== 'ai' && c.title && c.title !== 'Conversation' && !this.#titleMemo.has(c.id)) {
        this.#titleMemo.set(c.id, { title: c.title, ...(c.avatarUrl ? { avatarUrl: c.avatarUrl } : {}) });
      }
    }
    return snapshot;
  }

  async cacheStartup(snapshot: StartupSnapshot): Promise<void> {
    // An empty list or one with unnamed chats is what a failed read looks like. It must not replace a good snapshot.
    if (snapshot.conversations.length === 0 || hasUnnamed(snapshot.conversations)) return;
    await localSet(STORE.meta, 'startup', await sealRecord(snapshot));
  }

  /**
   * Keeps the cached page current as messages arrive.
   *
   * The cache was only ever written by a network load, so a thread you were
   * *watching* went stale the moment somebody replied: the live message
   * rendered, the stored page did not change, and closing and reopening the
   * thread painted the page from before it - then the network answered and the
   * missing messages appeared. That is the "old chat loads first, then the new
   * one" report, and it is not a race worth tuning; the cache was simply wrong.
   *
   * Only for threads that already have a page. A conversation nobody has opened
   * has nothing to keep current, and writing one here would build a cache for
   * every conversation on the account from the socket alone.
   */
  async #appendToCachedPage(message: Message): Promise<void> {
    try {
      const cached = await openRecord<Message[]>(
        await localGet<unknown>(STORE.messages, message.conversationId),
      );
      if (!cached) return;
      if (cached.some((m) => m.id === message.id)) return;

      // Trimmed from the front: the page is the newest window, and letting it
      // grow without bound would make every open slower than the last.
      const next = [...cached, message].slice(-MESSAGE_PAGE_CACHE);
      await localSet(STORE.messages, message.conversationId, await sealRecord(next));
    } catch {
      // A cache that cannot be updated is a cache that will be corrected by the
      // next load. It must never break delivery.
    }
  }

  async cachedMessages(conversationId: ConversationId): Promise<Message[] | undefined> {
    const cached = await openRecord<Message[]>(
      await localGet<unknown>(STORE.messages, conversationId),
    );

    // An empty array is not worth rendering - it looks like an empty chat, and
    // an empty chat that turns out to have fifty messages is a worse first
    // frame than a brief spinner.
    return cached && cached.length > 0 ? cached : undefined;
  }

  /**
   * Scrolling back, from this device first.
   *
   * The row store already holds every message this device has ever fetched or
   * backfilled - it was written on every load and read by nothing but the
   * backup builder. So the history was on the disk the whole time, and paging
   * asked the server for it anyway, once per screenful, and could not answer at
   * all without a connection.
   *
   * ## A short local page is not an answer
   *
   * The thread stops paging when a page comes back shorter than it asked for,
   * because that is what the end of history looks like. Serving four stored
   * messages to a request for fifty would therefore end the scrollback
   * permanently, with two years of conversation still on the server. So the
   * local copy is served only when it fills the page, and a partial one falls
   * through to the network exactly as before.
   *
   * The one exception is when the network has nothing to add: no rows came
   * back, and the device is holding some. That is the offline case, and there a
   * short page is the best answer there is.
   *
   * ponytail: a message deleted for everyone *while paged past* keeps its
   * stored text until something re-reads that row. Live edits and deletions are
   * written through below, so this needs a device that was offline for the
   * deletion and never reopens the thread near it.
   */
  async #listOlder(
    conversationId: ConversationId,
    options: { limit?: number; before?: MessageId },
  ): Promise<Message[]> {
    const limit = options.limit ?? 50;
    const run = await this.#rowRun(conversationId);
    const stored = options.before
      ? await readMessageRowsBefore<Message>(conversationId, options.before, limit, run?.from)
      : undefined;

    // Deleted-for-me is a client-side join, and a stored row knows nothing
    // about it. Filtering here is what stops a message you removed from
    // reappearing the moment you scroll past it.
    const local = stored?.filter((message) => !this.#hidden.has(message.id));

    if (local && local.length >= limit) {
      this.#deltaStats.hits += 1;
      // Signed, because the URLs in a stored page expired an hour after it was
      // stored even though the messages did not.
      return this.#signPhotos([], local);
    }

    this.#deltaStats.misses += 1;

    try {
      const page = await this.#listMessagesFromNetwork(conversationId, options);

      /*
       * History that was paged in used to be thrown away when the thread
       * closed: only the newest page was ever written. Persisting it here is
       * what makes the second scroll back through a conversation free.
       *
       * The run's top is the anchor rather than the page's own newest message,
       * because the server returned exactly the rows below that anchor - they
       * join it by construction, and dating the stretch from its own newest
       * message would make it look separated from the run by one message and
       * throw the whole run away on every page.
       */
      if (page.length > 0 && this.#pageFullyDecrypted) {
        void writeMessageRows(conversationId, page);
        const stretch = runOf(conversationId, page);
        const joinsAnchor = run !== undefined && run.from.endsWith(`|${options.before}`);
        await this.#extendRowRun(
          conversationId,
          joinsAnchor ? { ...stretch, to: run.from } : stretch,
        );
      }

      if (page.length === 0 && local && local.length > 0) return this.#signPhotos([], local);
      return page;
    } catch (cause) {
      if (local && local.length > 0) return this.#signPhotos([], local);
      throw cause;
    }
  }

  /**
   * Everything that changed in this conversation since we last looked.
   *
   * One cursor, not two, because `updated_at` already covers both cases: an
   * insert defaults it to now and the trigger moves it on any edit or
   * deletion. So a single `updated_at > cursor` returns new messages *and*
   * messages whose text changed, which is the whole reason that column exists.
   *
   * Returns `undefined` when the answer cannot be trusted - no cursor yet, an
   * error, or a full page of changes, which means more remain and merging a
   * partial answer would leave a hole no later sync would notice. The caller
   * falls back to a normal fetch, which is slower and always correct.
   */
  async #deltaMessages(
    conversationId: ConversationId,
    since: string,
  ): Promise<MessageRow[] | undefined> {
    const data = await this.#fetchMessagePage(conversationId, {
      limit: DELTA_LIMIT,
      since,
    });

    if (!data) return undefined;
    // A full page means there is more; a gap is worse than a slow path.
    if (data.length >= DELTA_LIMIT) return undefined;
    return data;
  }

  /**
   * A page of message rows, carrying only this device's own wrapped key.
   *
   * ## Why it goes through an RPC
   *
   * `select('*')` shipped the whole `envelope`, which is 95% of a message row
   * and holds one wrapped content key per device that could ever open it -
   * 15.46 of them on average. This device reads exactly one. `messages_page`
   * returns the same rows RLS would return with the other fifteen removed,
   * measured at 3383 bytes down to 1025.
   *
   * ## The fallback is not decoration
   *
   * A device that has not published its key yet - first launch, mid-enrolment -
   * is refused by the function, and so is any deployment where the migration
   * has not landed. Falling back to the old query means the worst case is the
   * bill we already had, rather than a thread that will not open.
   */
  /**
   * Named messages, trimmed the same way a page is.
   *
   * The conversation list's previews, which are the only read that asks for
   * rows across conversations. Falls back for the same reasons as a page.
   */
  async #fetchMessagesById(ids: string[]): Promise<MessageRow[]> {
    try {
      const identity = await deviceIdentity();
      const { data, error } = await this.#client.rpc('messages_page', {
        // The function ignores it when `ids` is set; null says so plainly
        // rather than passing a message id where a conversation is named.
        conv: null,
        device: identity.deviceId,
        ids,
      });
      if (!error && data) return data as unknown as MessageRow[];
    } catch {
      // Fall through.
    }

    const { data } = await this.#client.from('messages').select('*').in('id', ids);
    return data ?? [];
  }

  /** The newest clear this session has already acted on, per conversation. */
  #clearedSeen = new Map<string, number>();

  /** When this reader last cleared the conversation, if they did. */
  async #myClearedAt(conversationId: ConversationId): Promise<string | undefined> {
    try {
      const me = await this.#userId();
      const { data } = await this.#client
        .from('conversation_members')
        .select('cleared_at')
        .eq('conversation_id', conversationId)
        .eq('user_id', me)
        .maybeSingle();
      return data?.cleared_at ?? undefined;
    } catch {
      return undefined;
    }
  }

  async #fetchMessagePage(
    conversationId: ConversationId,
    options: { limit: number; before?: string; since?: string },
  ): Promise<MessageRow[] | undefined> {
    try {
      const identity = await deviceIdentity();
      const { data, error } = await this.#client.rpc('messages_page', {
        conv: conversationId,
        device: identity.deviceId,
        page_limit: options.limit,
        before_at: options.before ?? null,
        since: options.since ?? null,
      });
      if (!error && data) return data as unknown as MessageRow[];
    } catch {
      // Fall through - the shape below is always correct, only larger.
    }

    let query = this.#client
      .from('messages')
      .select('*')
      .eq('conversation_id', conversationId)
      .limit(options.limit);

    // What this reader cleared stays cleared, as it does in `messages_page`.
    const clearedAt = await this.#myClearedAt(conversationId);
    if (clearedAt) query = query.gt('created_at', clearedAt);

    if (options.since) {
      query = query.gt('updated_at', options.since).order('updated_at', { ascending: true });
    } else {
      query = query.order('created_at', { ascending: false });
      if (options.before) query = query.lt('created_at', options.before);
    }

    const { data, error } = await query;
    if (error) return undefined;
    return data ?? [];
  }

  /**
   * Whether the one refetch a placeholder is owed has already been spent.
   *
   * On disk beside the sync cursor rather than in memory, because the whole
   * point is to survive the reload - a flag that reset on every launch would
   * buy exactly one delta hit per session and then go back to full pages.
   */
  async #placeholderRetried(conversationId: ConversationId): Promise<boolean> {
    return (
      (await openRecord<boolean>(
        await localGet<unknown>(STORE.meta, `retried:${conversationId}`),
      )) === true
    );
  }

  /** Records that the refetch happened, so the next open may trust the cache. */
  async #notePlaceholderRetry(conversationId: ConversationId): Promise<void> {
    await localSet(STORE.meta, `retried:${conversationId}`, await sealRecord(true));
  }

  /** The newest `updated_at` this device has stored for a conversation. */
  async #syncCursor(conversationId: ConversationId): Promise<string | undefined> {
    return openRecord<string>(await localGet<unknown>(STORE.meta, `sync:${conversationId}`));
  }

  async #setSyncCursor(conversationId: ConversationId, at: string): Promise<void> {
    await localSet(STORE.meta, `sync:${conversationId}`, await sealRecord(at));
  }

  /**
   * The stretch of this conversation the device holds without a gap.
   *
   * Beside the sync cursor rather than in a store of its own: both are the same
   * kind of fact - how far the local copy can be trusted - and keeping them
   * together means one thing to clear on sign-out instead of two.
   *
   * Absent on every device that has not fetched a page since this shipped, and
   * absent is handled: paging falls back to the network exactly as it did
   * before, and the first fetch establishes the run.
   */
  async #rowRun(conversationId: ConversationId): Promise<RowRun | undefined> {
    return openRecord<RowRun>(await localGet<unknown>(STORE.meta, `rows:${conversationId}`));
  }

  async #extendRowRun(conversationId: ConversationId, next: RowRun): Promise<void> {
    const merged = extendRun(await this.#rowRun(conversationId), next);
    await localSet(STORE.meta, `rows:${conversationId}`, await sealRecord(merged));
  }

  async #listMessagesFromNetwork(
    conversationId: ConversationId,
    options?: { limit?: number; before?: MessageId; onEarly?: (messages: Message[]) => void },
  ): Promise<Message[]> {
    /*
     * Opening a thread is what subscribes to its typing channel. Doing it here
     * rather than in the UI means every screen that shows a conversation gets
     * it, and none of them has to remember to.
     */
    this.#presenceHub.watchTyping(conversationId);

    const me = await this.#userId();

    /*
     * Started together, awaited where they are used.
     *
     * The roster, the hidden list and the page are independent reads, and they
     * ran one after another - then reactions, then decryption, each a full
     * round trip. Measured on a thread with no local copy: first paint at 3.6 s
     * and 9.9 s. `.then` is what sends a query builder; without it nothing
     * leaves until the await.
     */
    // The other side's read cursor is what lets an outgoing message show as
    // read rather than merely sent.
    const rosterRead = this.#client
      .from('conversation_members')
      .select('*')
      .eq('conversation_id', conversationId)
      .then((result) => result);

    /*
     * What I deleted for myself.
     *
     * RLS cannot filter this - the row is still legitimately mine to read, and
     * the other people in the thread must keep seeing it. So the hiding is a
     * join the client does, and the cache keeps a live removal from reappearing
     * when the thread is reopened.
     */
    const hiddenRead = this.#client
      .from('hidden_messages')
      .select('message_id')
      .eq('user_id', me)
      .then((result) => {
        for (const row of result.data ?? []) this.#hidden.add(row.message_id);
      });

    const limit = options?.limit ?? 50;

    /** Newest-first while paging; reversed once the page is complete. */
    const collected: MessageRow[] = [];
    let cursor: string | undefined;

    if (options?.before) {
      const { data: anchor } = await this.#client
        .from('messages')
        .select('created_at')
        .eq('id', options.before)
        .maybeSingle();
      // No anchor means the cursor names a message this reader cannot see, and
      // paging from the newest end would silently hand back the wrong page.
      if (!anchor) return [];
      cursor = anchor.created_at;
    }

    /*
     * Keep reading until the page is full, or the thread runs out.
     *
     * The hidden filter runs after the database limit, so a raw page of 50
     * containing two of my own deletions yields 48 - and a caller deciding
     * "fewer than asked for means there is no more history" would stop early
     * and lose everything before it. Filling the page here keeps that test
     * true, which is what the whole pagination contract rests on.
     */
    for (let attempt = 0; collected.length < limit && attempt < MAX_PAGE_READS; attempt++) {
      const batch =
        (await this.#fetchMessagePage(conversationId, {
          limit,
          ...(cursor ? { before: cursor } : {}),
        })) ?? [];
      // A short read from the database itself is the real end of the thread.
      if (batch.length === 0) break;

      // The hidden list has to be in before anything is filtered by it.
      await hiddenRead;
      collected.push(...batch.filter((row) => !this.#hidden.has(row.id)));
      cursor = batch[batch.length - 1]!.created_at;
      if (batch.length < limit) break;
    }

    const rows = collected.slice(0, limit).reverse();

    /*
     * Reactions for the whole page in one query.
     *
     * `Message.reactions` is the single source of truth, so the bar renders
     * from the model and never asks the server what the current state is - the
     * shape already carries all three things it needs: grouped by emoji, count
     * from `userIds.length`, and "mine" from whether my id is in there.
     *
     * Beside decryption rather than before it: neither reads the other, and a
     * sealed row can need its own fetch for an account wrap.
     */
    // Decrypted as a batch before anything reads a body. Concurrent, because
    // each row carries its own wrapped key and none depends on another.
    // Whether every row opened decides whether this page may be cached. See
    // openRows: caching a page that failed to decrypt makes the placeholder
    // permanent.
    const reactionsRead = this.#reactionsFor(rows.map((row) => row.id)).catch(
      () => new Map<MessageId, Reaction[]>(),
    );
    const [fullyDecrypted, rosterResult] = await Promise.all([openRows(rows), rosterRead]);
    const theirReadAt = (rosterResult.data ?? [])
      .filter((m) => m.user_id !== me)
      .map((m) => Date.parse(m.last_read_at))
      .sort((a, b) => b - a)[0];
    const theirDeliveredAt = furthestDelivered((rosterResult.data ?? []).filter((m) => m.user_id !== me));

    /*
     * First paint for a thread with no local copy, before its reactions.
     *
     * The page used to wait for the reactions query as well - one more round
     * trip, measured at 230-390 ms before a never-opened chat showed a single
     * message. The complete page, reactions and signed media included, still
     * resolves below and replaces this.
     */
    if (options?.onEarly && !options.before) {
      options.onEarly(
        rows.map((row) => ({
          ...toMessage(row, row.sender_id === me ? theirReadAt : undefined, row.sender_id === me ? theirDeliveredAt : undefined),
          reactions: this.#reactions.get(row.id) ?? [],
        })),
      );
    }
    const reactions = await reactionsRead;
    // The cache is filled here and mutated from then on. docs/13 § 8.1.
    for (const row of rows) {
      this.#reactions.set(row.id, reactions.get(row.id) ?? []);

      /*
       * An outstanding toggle survives the page it lands in the middle of.
       *
       * This overwrote the cache with server truth for every row, which is
       * right except for the one message whose reaction has been tapped and not
       * yet confirmed. Any hydrate in that window - a reconnect, coming back to
       * the tab, paging older messages - read the server's older answer and
       * dropped the optimistic emoji. On screen it reacts, and then a moment
       * later the emoji is simply gone; the echo that would have restored it
       * had already been consumed as the confirmation of a value that was no
       * longer in the map.
       *
       * `#pending` is the record of what this user asked for and has not been
       * told about yet, so it is applied on top. Its own echo still clears it
       * in `#onReactionChange`, and a failed toggle still rolls it back.
       */
      const pending = this.#pending.get(row.id);
      if (pending && me) this.#applyLocal(row.id, me, pending.emoji);
    }

    this.#pageFullyDecrypted = fullyDecrypted;
    // The high-water mark this page establishes, for the delta on the next open.
    this.#pageNewestUpdatedAt = newestUpdatedAt(rows, EPOCH);

    // Fetched newest-first for the limit; returned newest-last so the UI can
    // append without re-sorting.
    const page = rows.map((row) => ({
      ...toMessage(row, row.sender_id === me ? theirReadAt : undefined, row.sender_id === me ? theirDeliveredAt : undefined),
      reactions: this.#reactions.get(row.id) ?? [],
    }));

    return this.#signPhotos(rows, page);
  }

  /**
   * Reconciles one incoming reaction change. docs/13 § 8.2-8.3.
   *
   * For somebody else's change there is nothing to reconcile - apply it. For
   * our own, it is a confirmation, and the three cases are: it matches the
   * newest intent (clear pending), it does not but something newer is still in
   * flight (ignore - that echo is still coming), or nothing is pending (the
   * server has the truth and we do not).
   */
  async #onReactionChange(
    messageId: MessageId,
    userId: UserId,
    emoji: string | undefined,
  ): Promise<void> {
    const me = await this.#userId().catch(() => undefined);
    const pending = this.#pending.get(messageId);

    if (userId === me && pending) {
      if (pending.emoji === emoji) this.#pending.delete(messageId);
      // Newer intent outstanding: its own echo decides, not this one.
      else return;
    }

    this.#applyLocal(messageId, userId, emoji);
    const base = await this.#messageRow(messageId);
    this.#emitFromCache(messageId, base);

    // Somebody reacting to mine, or me reacting to anything, is news for the
    // list row too - WhatsApp and Instagram show both.
    if (userId !== me && base.authorId !== me) return;
    const known = this.#known.get(base.conversationId);
    if (!known) return;
    let next: Conversation | undefined;
    if (emoji) {
      const at = Date.now();
      next = { ...known, lastReaction: { emoji, userId, messageId, at }, updatedAt: Math.max(known.updatedAt, at) };
    } else if (known.lastReaction?.messageId === messageId && known.lastReaction.userId === userId) {
      const { lastReaction: _gone, ...rest } = known;
      next = rest;
    }
    if (!next) return;
    this.#known.set(next.id, next);
    this.#emit({ type: 'conversation:updated', conversation: next });
  }

  /**
   * The newest reaction to one of my messages, per conversation.
   *
   * One small query beside the list rather than a column on it: a reaction
   * does not touch the conversation row, so the cached list and its
   * fingerprint never see one. A failure leaves the list as it was.
   */
  /**
   * The newest reaction per conversation, or `undefined` when it could not be
   * read - never a rejection, because it runs beside the list and a failure
   * here must leave the list as it was rather than fail it.
   */
  async #latestReactions(): Promise<Map<ConversationId, Conversation['lastReaction']> | undefined> {
    try {
      /*
       * One RPC, newest reaction per conversation - see
       * 20261021000000_latest_reactions_rpc.sql. This was two embedded
       * selects under RLS, and they were the two costliest statements on the
       * database.
       */
      const { data, error } = await this.#client.rpc('latest_reactions');
      if (error || !data) return undefined;
      const newest = new Map<ConversationId, Conversation['lastReaction']>();
      for (const row of data) {
        newest.set(row.conversation_id, {
          emoji: row.emoji,
          userId: row.user_id,
          messageId: row.message_id,
          at: Date.parse(row.created_at),
        });
      }
      return newest;
    } catch {
      return undefined;
    }
  }

  #withLastReactions(
    list: Conversation[],
    newest: Map<ConversationId, Conversation['lastReaction']> | undefined,
  ): Conversation[] {
    if (!newest) return list;
    return list.map((conversation) => {
      const reaction = newest.get(conversation.id);
      if (!reaction) return conversation;
      // A reaction is activity: the chat rises to its moment, like a message.
      const next = { ...conversation, lastReaction: reaction, updatedAt: Math.max(conversation.updatedAt, reaction.at) };
      this.#known.set(next.id, next);
      return next;
    });
  }

  /** Applies one person's choice to a message's grouped reactions. */
  #applyLocal(messageId: MessageId, userId: UserId, emoji: string | undefined): void {
    const list = (this.#reactions.get(messageId) ?? []).map((r) => ({
      emoji: r.emoji,
      userIds: r.userIds.filter((id) => id !== userId),
    }));

    if (emoji) {
      const group = list.find((r) => r.emoji === emoji);
      if (group) group.userIds.push(userId);
      else list.push({ emoji, userIds: [userId] });
    }

    // Emptied groups are dropped here; the UI animates them out before this
    // lands, which is why removal is not visible as a jump.
    this.#reactions.set(
      messageId,
      list.filter((r) => r.userIds.length > 0),
    );
  }

  /** What this user currently has on a message, per the cache. */
  #mine(messageId: MessageId, userId: UserId): string | undefined {
    return this.#reactions.get(messageId)?.find((r) => r.userIds.includes(userId))?.emoji;
  }

  /**
   * Re-emits a message from the cache, without reading it back.
   *
   * docs/13 § 8.1: no reads after a successful toggle. The row itself has not
   * changed - only its reactions have - so re-fetching it would be asking the
   * server to repeat something we already know.
   */
  #emitFromCache(messageId: MessageId, base: Message): void {
    this.#emit({
      type: 'message:updated',
      message: { ...base, reactions: this.#reactions.get(messageId) ?? [] },
    });
  }

  /**
   * A stored page, with its reactions as they are now.
   *
   * A reaction does not move a message's `updated_at`, so the delta path -
   * which asks only what changed since last time - never sees one, and served
   * the page with whatever reactions it had when it was stored. React, leave,
   * come back: the emoji was gone. One small query per open puts it back.
   */
  async #withReactions(messages: Message[]): Promise<Message[]> {
    const me = await this.#userId().catch(() => undefined);
    // The newest end only: that is what is on screen, and it keeps the id list
    // well inside a URL.
    const tail = new Set(messages.slice(-80).map((m) => m.id));
    const fresh = await this.#reactionsFor([...tail]).catch(() => undefined);
    if (!fresh) return messages;
    return messages.map((m) => {
      if (!tail.has(m.id)) return m;
      this.#reactions.set(m.id, fresh.get(m.id) ?? []);
      const pending = this.#pending.get(m.id);
      if (pending && me) this.#applyLocal(m.id, me, pending.emoji);
      return { ...m, reactions: this.#reactions.get(m.id) ?? [] };
    });
  }

  /** Grouped by emoji, in the shape `Message.reactions` already expects. */
  async #reactionsFor(messageIds: MessageId[]): Promise<Map<MessageId, Reaction[]>> {
    const grouped = new Map<MessageId, Reaction[]>();
    if (messageIds.length === 0) return grouped;

    const { data, error } = await this.#client
      .from('message_reactions')
      .select('message_id, user_id, emoji')
      .in('message_id', messageIds);
    // Thrown, not read as "no reactions": an empty answer would wipe them.
    if (error) throw error;

    for (const row of data ?? []) {
      const list = grouped.get(row.message_id) ?? [];
      const existing = list.find((r) => r.emoji === row.emoji);
      if (existing) existing.userIds.push(row.user_id);
      else list.push({ emoji: row.emoji, userIds: [row.user_id] });
      grouped.set(row.message_id, list);
    }

    return grouped;
  }

  // -- sending -------------------------------------------------------------

  /**
   * Puts a snap in the private bucket and returns its **path**, not a URL.
   *
   * A signed URL stored on the message would be a copy the viewer keeps, and
   * the two-view limit would mean nothing. The path is useless on its own - a
   * URL is minted per view by `openPing`, and minting it is what spends one.
   */
  /**
   * Every upload is announced, checked against its limit, and then made.
   *
   * The claim exists because of the gap this architecture cannot remove: the
   * object is written before the message row that names it, so an insert that
   * fails leaves bytes nothing points at. A row in `media_uploads` written
   * first turns that invisible orphan into a list its owner can collect - see
   * `abandoned_uploads()` and `media-reaper.ts`.
   *
   * The size check is here rather than only in the composer because not every
   * path goes through the composer: a share target, a paste, a forward and the
   * camera all arrive at these four methods.
   */
  async #claimAndUpload(
    bucket: string,
    path: string,
    body: Blob,
    contentType: string,
    kind: MediaKind,
    conversationId: ConversationId,
  ): Promise<string> {
    const complaint = mediaTooLarge(body.size, kind);
    if (complaint) throw new Error(complaint);

    const me = await this.#userId();

    /*
     * R2 is the only place chat media goes now.
     *
     * Supabase Storage used to take it whenever the Worker could not, or a
     * member's device had not said it could read R2, and that quiet fallback was
     * where the egress kept coming from: whole chats, 40 MB videos included,
     * stayed on Supabase for one old install. The database refuses the upload
     * there as well (`chat_media_supabase_upload`), so a fallback would only
     * fail later and less clearly. A file the Worker will not take is an error
     * the person can see and retry.
     *
     * The Worker names the file, so the orphan claim is written after the upload
     * rather than before; a crash inside that gap is the only way to lose track
     * of one.
     */
    const r2Kind = R2_KIND[bucket];
    const onR2 = r2Kind ? await r2Upload(r2Kind, body, contentType) : null;
    if (!onR2) throw new Error('Could not upload that file. Check your connection and try again.');
    await Promise.resolve(uploadClaims(this.#client).insert({ path: onR2.path, bucket, user_id: me })).then(
      undefined,
      () => undefined,
    );
    return onR2.path;
  }

  /**
   * Files on R2 by the file the person picked: the upload (so a second send of the same file that starts while the
   * first is still uploading waits for it instead of uploading again), its path once known, and until when it may be
   * reused.
   */
  readonly #uploaded = new Map<Blob, { upload: Promise<string>; path?: string; until: number }>();

  /**
   * The path of this file on R2, uploading it only if nobody has.
   *
   * Three callers reach for the same file: the retry of a send whose insert failed (the file is already there), and
   * a share to several chats (ShareScreen sends the one file to every chat at once, which was one upload per chat).
   * The messages then name the same object, as WhatsApp does when one file goes to many chats. That is safe on the
   * server since `20261114000000_shared_media_survives`: the object is only removed when no live message names it.
   */
  async #uploadOnce(source: Blob, upload: () => Promise<string>): Promise<string> {
    const now = Date.now();
    for (const [blob, hit] of this.#uploaded) if (hit.until < now) this.#uploaded.delete(blob);   // old entries go
    const hit = this.#uploaded.get(source);
    if (hit) return hit.upload;
    const entry: { upload: Promise<string>; path?: string; until: number } = { upload: upload(), until: now + UPLOAD_REUSE_MS };
    this.#uploaded.set(source, entry);
    try {
      entry.path = await entry.upload;
      return entry.path;
    } catch (cause) {
      if (this.#uploaded.get(source) === entry) this.#uploaded.delete(source);   // a failed upload is not reused
      throw cause;
    }
  }

  /**
   * The message exists, so the file belongs to it. It stays available to the other sends of the same share for a
   * couple of minutes, and then a send of that file uploads its own: a message deleted for everyone parks its file
   * at once, and a later send must not name an object the collector is about to remove.
   */
  #forgetUploaded(paths: (string | undefined)[]): void {
    const soon = Date.now() + SHARED_REUSE_MS;
    for (const hit of this.#uploaded.values()) if (hit.path && paths.includes(hit.path)) hit.until = Math.min(hit.until, soon);
  }

  /** The message that owns these objects exists now; they are not orphans. */
  async #releaseUploadClaims(paths: (string | undefined)[]): Promise<void> {
    const real = paths.filter((path): path is string => Boolean(path));
    if (real.length === 0) return;
    await Promise.resolve(uploadClaims(this.#client).delete().in('path', real)).then(
      undefined,
      () => undefined,
    );
  }

  async #uploadSnap(image: Blob, conversationId: ConversationId): Promise<string> {
    if (!image || image.size === 0) {
      throw new Error('No image to send.');
    }
    const me = await this.#userId();
    const path = `${me}/${crypto.randomUUID()}.jpg`;

    /*
     * Shrunk like a chat photo. The camera editor exports full resolution and
     * a Ping is viewed on a phone screen; sending the raw sensor output meant
     * every Ping cost what a dozen compressed ones do. Never throws.
     */
    const sending = await toStandardQuality(
      new File([image], 'snap', { type: image.type || 'image/jpeg' }),
    ).catch(() => new File([image], 'snap', { type: image.type || 'image/jpeg' }));

    return this.#claimAndUpload(SNAP_BUCKET, path, sending, sending.type || 'image/jpeg', 'snap', conversationId);
  }

  async #uploadPhoto(image: Blob, conversationId: ConversationId): Promise<string> {
    if (!image || image.size === 0) {
      throw new Error('No image to send.');
    }
    const me = await this.#userId();
    /*
     * The uploader's id leads the path, which is what the storage policy checks.
     *
     * The extension follows the bytes rather than always saying `.jpg`. Nothing
     * reads it - the stored content type is what decides how a picture is
     * served, and that was always right - but a GIF from the keyboard stored
     * under a `.jpg` name is a lie waiting to be believed by whoever saves it.
     */
    /*
     * At most 1600 px on the long side, like WhatsApp. Originals reached the
     * bucket at 3-5 MB and every member of a group downloaded one per view;
     * GIFs and anything that does not get smaller go as they are. Never throws.
     */
    const sending = await toChatQuality(
      new File([image], 'photo', { type: image.type || 'image/jpeg' }),
    ).catch(() => image);
    const path = `${me}/${crypto.randomUUID()}.${imageExtension(sending.type)}`;

    return this.#claimAndUpload(PHOTO_BUCKET, path, sending, sending.type || 'image/jpeg', 'photo', conversationId);
  }

  /**
   * Signs every unlimited photo in a page, in one request.
   *
   * Limited photos are skipped deliberately: their URL only exists after the
   * reader spends a view, and handing one out here would let the picture be
   * seen without the limit ever being consulted.
   *
   * ## Why the message carries the path and the row is only a hint
   *
   * These passes used to pair `messages[i]` with `rows[i]`, which holds on a
   * fresh page and nowhere else. The delta path calls this with every message
   * in the thread and only the handful of rows that changed, so the pairing
   * slid: most photos were skipped, and the ones at the start of the page were
   * handed a URL belonging to a different message. Matching on the id cannot
   * slide, and falling back to the path stored on the message itself is what
   * lets a page that has no rows at all - a cache hit - still be signed.
   */
  async #signPhotos(rows: MessageRow[], messages: Message[]): Promise<Message[]> {
    const rowById = new Map(rows.map((row) => [row.id, row]));

    /** Where this message's picture lives, or nothing if it has none to sign. */
    const pathOf = (message: Message): string | undefined => {
      if (!message.photo || message.photo.viewLimit !== undefined) return undefined;
      return (
        rowById.get(message.id)?.photo_path ??
        message.photo.storagePath ??
        pathFromSignedUrl(message.photo.url, PHOTO_BUCKET)
      );
    };

    const paths = [...new Set(messages.map(pathOf).filter((path) => path !== undefined))];

    // No photos on this page still leaves the voice pass to run - returning
    // here outright would silently skip it for any thread of only voice notes.
    if (paths.length === 0) return this.#signVoice(rows, messages);

    const urlByPath = await this.#signStoragePaths(PHOTO_BUCKET, paths);

    const withPhotos = messages.map((message) => {
      const path = pathOf(message);
      if (!path || !message.photo) return message;
      const url = urlByPath.get(path);
      // The path is kept alongside the URL so the next read can re-sign it
      // without needing the row back.
      return url ? { ...message, photo: { ...message.photo, url, storagePath: path } } : message;
    });

    return this.#signVoice(rows, withPhotos);
  }

  /**
   * Fills in the URL on every voice note in a page, in one request.
   *
   * Separate from the photo pass only because they live in different buckets
   * and `createSignedUrls` signs one bucket at a time. A message can never be
   * both, so the two never contend.
   */
  async #signVoice(rows: MessageRow[], messages: Message[]): Promise<Message[]> {
    const rowById = new Map(rows.map((row) => [row.id, row]));

    /** By id, and by the path the attachment already carries. See `#signPhotos`. */
    const pathOf = (message: Message): string | undefined => {
      const audio = message.attachments.find((a) => a.kind === 'audio');
      return (
        rowById.get(message.id)?.voice_path ??
        audio?.storagePath ??
        pathFromSignedUrl(audio?.url, VOICE_BUCKET)
      );
    };

    const paths = [...new Set(messages.map(pathOf).filter((path) => path !== undefined))];

    if (paths.length === 0) return this.#signDocuments(rows, messages);

    const urlByPath = await this.#signStoragePaths(VOICE_BUCKET, paths);

    const signed = messages.map((message) => {
      const path = pathOf(message);
      if (!path) return message;
      const url = urlByPath.get(path);
      if (!url) return message;

      const row = rowById.get(message.id);

      // Guarantee an audio attachment even if mapping earlier dropped it.
      const attachments = message.attachments.some((a) => a.kind === 'audio')
        ? message.attachments.map((attachment) =>
            attachment.kind === 'audio'
              ? { ...attachment, url, storagePath: attachment.storagePath ?? path }
              : attachment,
          )
        : [
            {
              id: message.id,
              kind: 'audio' as const,
              url,
              duration: row?.voice_duration ?? 0,
              waveform: normalizeWaveform(row?.voice_waveform),
              storagePath: path,
            },
          ];

      return { ...message, attachments };
    });

    return this.#signDocuments(rows, signed);
  }

  /**
   * Fresh signed URL for a voice storage path — used when play finds no URL
   * or the previous one expired mid-thread.
   *
   * Reads through the same cache as the page passes: a note replayed within
   * the hour reuses its signature instead of minting another.
   */
  async signVoiceUrl(path: string): Promise<string | undefined> {
    if (!path.trim()) return undefined;
    const hit = this.#signedUrlCache.get(this.#signedUrlCacheKey(VOICE_BUCKET, path));
    if (hit && hit.expiresAt - Date.now() > 5 * 60 * 1000) return hit.url;
    const fresh = await this.#signMissingStoragePaths(VOICE_BUCKET, [path]);
    const url = fresh.get(path);
    if (!url) {
      console.warn('[voice] signVoiceUrl failed', path);
    }
    return url;
  }

  /**
   * Signed URLs, remembered until near expiry.
   *
   * Every thread open re-signed every photo/voice/document on the page - up to
   * three `createSignedUrls` calls per open for URLs that live an hour. The
   * cache is keyed on the stable storage path (never on a URL, which changes
   * per signature) and entries are reused until five minutes before expiry,
   * then re-signed. Memory-only, deliberately: a signed URL on disk would
   * outlive the tab that earned it, and the saving from persisting is one
   * signing call per cold start - not worth the lifetime questions.
   *
   * Batch-signing keeps its index + singular fallbacks (see
   * `#signMissingStoragePaths`): Supabase sometimes returns entries without a
   * usable `path` key, or a null `signedUrl` on one of a batch - either leaves
   * the receiver with a silent voice bubble. Zip by request index first, then
   * retry failures one by one.
   */
  #signedUrlCache = persistentUrlCache();
  /** Signings in flight, so two pages opening together sign once. */
  #signingInFlight = new Map<string, Promise<Map<string, string>>>();

  /** Cache key: the bucket plus the stable path. Five minutes of skew are held back at read time. */
  #signedUrlCacheKey(bucket: string, path: string): string {
    return `${bucket}:${path}`;
  }

  async #signStoragePaths(
    bucket: string,
    paths: string[],
  ): Promise<Map<string, string>> {
    const urlByPath = new Map<string, string>();
    if (paths.length === 0) return urlByPath;

    const now = Date.now();
    const SKEW_MS = 5 * 60 * 1000;
    const missing = paths.filter((path) => {
      const hit = this.#signedUrlCache.get(this.#signedUrlCacheKey(bucket, path));
      if (hit && hit.expiresAt - now > SKEW_MS) {
        urlByPath.set(path, hit.url);
        recordMetric('signedUrlCacheHits');
        return false;
      }
      return true;
    });

    // Everything remembered: no request at all. This is the common case on a
    // thread revisited within the hour - three signing calls become zero.
    if (missing.length === 0) return urlByPath;

    // One flight per bucket+set, so a realtime echo landing mid-open does not
    // sign the same page twice.
    const flightKey = `${bucket}:${[...missing].sort().join(',')}`;
    let flight = this.#signingInFlight.get(flightKey);
    if (!flight) {
      recordMetric('signedUrlRequests');
      flight = this.#signMissingStoragePaths(bucket, missing);
      this.#signingInFlight.set(flightKey, flight);
      void flight.finally(() => {
        if (this.#signingInFlight.get(flightKey) === flight) {
          this.#signingInFlight.delete(flightKey);
        }
      });
    }

    const fresh = await flight;
    for (const [path, url] of fresh) urlByPath.set(path, url);
    return urlByPath;
  }

  /**
   * The actual signing request, split out so the cache above can share it.
   *
   * Writes every fresh URL back into `#signedUrlCache` with its expiry, so
   * the next open reuses rather than re-signs.
   */
  async #signMissingStoragePaths(
    bucket: string,
    paths: string[],
  ): Promise<Map<string, string>> {
    const urlByPath = new Map<string, string>();

    // Files on R2 are signed by the Worker, which asks the database who may see
    // them; everything older is signed by Supabase, as it always was.
    const onR2 = paths.filter(isR2Path);
    if (onR2.length > 0) {
      const fresh = await r2Sign(onR2);
      const expiresAt = Date.now() + PHOTO_URL_TTL_SECONDS * 1000;
      for (const [path, url] of fresh) {
        urlByPath.set(path, url);
        this.#signedUrlCache.set(this.#signedUrlCacheKey(bucket, path), { url, expiresAt });
      }
      paths = paths.filter((path) => !isR2Path(path));
      if (paths.length === 0) return urlByPath;
    }

    const { data } = await this.#client.storage
      .from(bucket)
      .createSignedUrls(paths, PHOTO_URL_TTL_SECONDS);

    const failed: string[] = [];
    paths.forEach((path, index) => {
      const entry = data?.[index] as
        | { path?: string | null; signedUrl?: string | null; signedURL?: string | null; error?: string | null }
        | undefined;
      const url = entry?.signedUrl || entry?.signedURL || undefined;
      // Prefer the path we asked for; response path is only a secondary key.
      if (url && entry && !entry.error) {
        urlByPath.set(path, url);
        if (entry.path && entry.path !== path) urlByPath.set(entry.path, url);
      } else {
        failed.push(path);
      }
    });

    // Singular retry — batch signing can miss individual objects intermittently.
    await Promise.all(
      failed.map(async (path) => {
        const { data: one } = await this.#client.storage
          .from(bucket)
          .createSignedUrl(path, PHOTO_URL_TTL_SECONDS);
        const url = one?.signedUrl;
        if (url) urlByPath.set(path, url);
      }),
    );

    const expiresAt = Date.now() + PHOTO_URL_TTL_SECONDS * 1000;
    for (const [path, url] of urlByPath) {
      this.#signedUrlCache.set(this.#signedUrlCacheKey(bucket, path), { url, expiresAt });
    }

    return urlByPath;
  }

  /**
   * Fills in the URL on every document in a page, in one request.
   *
   * A third pass rather than a merged one, because `createSignedUrls` signs a
   * single bucket at a time. Each kind lives in its own bucket, and a message
   * is only ever one kind, so the passes never contend.
   */
  async #signDocuments(rows: MessageRow[], messages: Message[]): Promise<Message[]> {
    const rowById = new Map(rows.map((row) => [row.id, row]));

    /** By id, and by the path the attachment already carries. See `#signPhotos`. */
    const pathOf = (message: Message): string | undefined => {
      const file = message.attachments.find((a) => a.kind === 'file');
      return (
        rowById.get(message.id)?.file_path ??
        file?.storagePath ??
        pathFromSignedUrl(file?.url, DOCUMENT_BUCKET)
      );
    };

    const paths = [...new Set(messages.map(pathOf).filter((path) => path !== undefined))];

    if (paths.length === 0) return messages;

    const urlByPath = await this.#signStoragePaths(DOCUMENT_BUCKET, paths);

    return messages.map((message) => {
      const path = pathOf(message);
      if (!path) return message;
      const url = urlByPath.get(path);
      if (!url) return message;

      return {
        ...message,
        attachments: message.attachments.map((attachment) =>
          attachment.kind === 'file' ? { ...attachment, url, storagePath: path } : attachment,
        ),
      };
    });
  }

  async #uploadVoice(audio: Blob, conversationId: ConversationId): Promise<string> {
    const me = await this.#userId();
    // Prefer WAV always (recorder produces it). Fallback types for legacy callers.
    const type = (audio.type || 'audio/wav').split(';')[0]!.toLowerCase();
    const isWav = type.includes('wav') || type.includes('wave');
    const extension = isWav
      ? 'wav'
      : type.includes('mpeg') || type.includes('mp3')
        ? 'mp3'
        : type.includes('mp4') || type.includes('m4a') || type.includes('aac')
          ? 'm4a'
          : type.includes('ogg')
            ? 'ogg'
            : 'webm';
    // The uploader's id leads the path, which is what the storage policy checks.
    const path = `${me}/${crypto.randomUUID()}.${extension}`;

    const contentType =
      extension === 'wav'
        ? 'audio/wav'
        : extension === 'mp3'
          ? 'audio/mpeg'
          : extension === 'm4a'
            ? 'audio/mp4'
            : extension === 'ogg'
              ? 'audio/ogg'
              : 'audio/webm';

    // Force correct Content-Type so receivers do not get octet-stream silence.
    const body =
      isWav && audio.type !== 'audio/wav'
        ? new Blob([audio], { type: 'audio/wav' })
        : audio;

    return this.#claimAndUpload(VOICE_BUCKET, path, body, contentType, 'voice', conversationId);
  }

  async #uploadDocument(file: File, conversationId: ConversationId): Promise<string> {
    const me = await this.#userId();
    /*
     * The original name is kept in a column, not in the path. Filenames carry
     * spaces, accents and slashes, and a storage key made from one is a key
     * that eventually fails to round-trip.
     */
    const path = me + '/' + crypto.randomUUID();

    return this.#claimAndUpload(
      DOCUMENT_BUCKET,
      path,
      file,
      file.type || 'application/octet-stream',
      'file',
      conversationId,
    );
  }

  /**
   * "The whole file is on my device now." Releases PINGO's buffer copy.
   *
   * Deliberately not called from playback. See `20260911000000_media_receipts`
   * for why watching a video is not evidence of having received one.
   *
   * Failure is swallowed: the consequence of a lost receipt is that the server
   * keeps a copy slightly longer than it needed to, which is the safe direction
   * to fail in. Retrying hard would risk the unsafe one.
   */
  async confirmMediaReceived(messageId: MessageId): Promise<void> {
    /*
     * Cast because the generated database types are built from the deployed
     * schema, and this function ships in `20260911000000_media_receipts`. The
     * cast comes off the moment those types are regenerated against a database
     * that has the migration.
     */
    const rpc = this.#client.rpc as unknown as (
      name: string,
      args: Record<string, unknown>,
    ) => Promise<{ error: unknown }>;
    await rpc.call(this.#client, 'confirm_media_received', { target: messageId });
  }

  async openPhoto(
    messageId: MessageId,
  ): Promise<{ url: string; viewsLeft?: number } | undefined> {
    const { data, error } = await this.#client.rpc('open_photo', { target: messageId });
    const row = data?.[0];
    if (error || !row?.path) return undefined;

    // The same single look, whichever side the file is on.
    let signedUrl: string | undefined;
    if (isR2Path(row.path)) {
      signedUrl = (await r2Sign([row.path])).get(row.path);
    } else {
      const { data: signed } = await this.#client.storage
        .from(PHOTO_BUCKET)
        .createSignedUrl(row.path, PHOTO_URL_TTL_SECONDS);
      signedUrl = signed?.signedUrl;
    }

    if (!signedUrl) return undefined;
    return {
      url: signedUrl,
      ...(row.views_left !== null ? { viewsLeft: row.views_left } : {}),
    };
  }

  /**
   * Opens a Ping, or says it is spent - and those are now two different answers.
   *
   * `undefined` means the server has no bytes for this Ping: it was viewed out,
   * it expired, or it was never there. That is the only case the bubble is
   * entitled to draw as gone.
   *
   * Anything else throws. This used to fold a failed RPC and a failed signing
   * into the same `undefined`, so a dropped request told somebody their one-shot
   * Ping had been spent - and the bubble's `gone` state is terminal, so it took
   * a Ping that was still sitting on the server and made it unreachable. Being
   * wrong in that direction is worse than being unable to open it, because it
   * cannot be undone by trying again.
   */
  async openPing(messageId: MessageId): Promise<PingView | undefined> {
    const { data, error } = await this.#client.rpc('open_snap', { snap_id: messageId });
    if (error) throw error;

    const row = data?.[0];
    if (!row?.path) return undefined;

    /*
     * A minute. The URL only has to survive the fetch that follows it - anything
     * longer is a window in which a shared link still works after the Ping is
     * supposed to be gone.
     */
    if (isR2Path(row.path)) {
      // Never remembered, and good for two minutes: the Worker's `short` link.
      const url = await r2SignShort(row.path);
      // The row exists, so a missing link is a failure to sign it, not an absence.
      if (!url) throw new Error('Could not sign the Ping.');
      return { url, viewsLeft: row.views_left };
    }

    const signed = await this.#client.storage
      .from(SNAP_BUCKET)
      .createSignedUrl(row.path, SNAP_URL_TTL_SECONDS);

    // The row exists, so this is a failure to reach it, not an absence.
    if (signed.error) throw signed.error;
    if (!signed.data) throw new Error('Could not sign the Ping.');

    return { url: signed.data.signedUrl, viewsLeft: row.views_left };
  }

  async savePing(messageId: MessageId): Promise<Blob | undefined> {
    const opened = await this.openPing(messageId);
    if (!opened) return undefined;

    /*
     * A failed fetch throws rather than returning empty, for the same reason the
     * `download_snap` call below is last: a dropped connection must not cost the
     * receiver the Ping. `undefined` here means spent, and the caller draws it
     * as gone - which for a download that simply did not arrive would destroy
     * the thing this ordering exists to protect.
     */
    const response = await fetch(opened.url);
    if (!response.ok) throw new Error(`Could not download the Ping (${response.status}).`);
    const blob = await response.blob();

    /*
     * Destroyed only once the bytes are in hand. Marking it saved first would
     * mean a dropped connection costs the receiver the Ping entirely.
     */
    await this.#client.rpc('download_snap', { snap_id: messageId });
    return blob;
  }
  /*
   * Heals what the registry remembers for this thread (see
   * `ChatService.warmThread`). Opening a conversation is the moment a healed
   * message matters most - it is on screen - and the attempt is local crypto
   * plus one fetch for exactly the ids that failed before, never a full
   * re-read.
   *
   * It no longer pre-reads recipient keys: normal chats are not sealed, so a
   * send needs none, and that read cost every thread open a round trip.
   */
  async warmThread(conversationId: string): Promise<void> {
    const ids = takeUnhealedFor(conversationId);
    if (ids.length > 0) await this.#healConversation(conversationId, ids).catch(() => undefined);
  }

  /**
   * Retries exactly the messages that failed to open, then writes the wins
   * back everywhere the placeholder went: the sealed page, the row store,
   * the live bubbles, and the list previews (dropped so they re-read).
   *
   * Rows that still fail re-register themselves through `openRows`, so a
   * heal attempt can never lose track of anything - it either fixes ids or
   * hands them back to the registry for the next key-state change.
   */
  async #healConversation(conversationId: string, messageIds: string[]): Promise<void> {
    if (messageIds.length === 0) return;
    const rows = await this.#fetchMessagesById(messageIds).catch(() => undefined);
    if (!rows || rows.length === 0) return;
    await openRows(rows);
    const fixed = rows.filter((row) => row.body !== UNREADABLE);
    if (fixed.length === 0) return;

    const signed = await this.#signPhotos(
      fixed,
      fixed.map((row) => ({
        ...toMessage(row, undefined),
        reactions: this.#reactions.get(row.id) ?? [],
      })),
    );

    try {
      const cached = await openRecord<Message[]>(
        await localGet<unknown>(STORE.messages, conversationId),
      );
      if (cached) {
        const byId = new Map(signed.map((message) => [message.id, message]));
        const next = cached.map((message) => byId.get(message.id) ?? message);
        await localSet(STORE.messages, conversationId, await sealRecord(next));
      }
    } catch {
      // The live bubbles below still heal; the disk catches up next load.
    }
    void writeMessageRows(conversationId, signed);
    for (const message of signed) this.#emit({ type: 'message:updated', message });
    for (const row of fixed) this.#forgetPreview(row.id);
  }

  /** Heals everything the registry holds, after the key state moved. */
  async #healNoted(): Promise<void> {
    const pending = takeUnhealedAll();
    for (const { conversationId, messageIds } of pending) {
      await this.#healConversation(conversationId, messageIds).catch(() => undefined);
    }
  }


  async sendMessage(draft: OutgoingMessage): Promise<Message> {
    /*
     * Queued rather than refused when there is no connection.
     *
     * The message still appears in the thread - emitted below as `sending`  - 
     * and goes out on reconnect. Without this, a message typed in a tunnel is
     * lost with the tab, and that is exactly the message somebody assumes was
     * sent.
     *
     * Media is deliberately excluded. A photo or voice note is a file handle
     * that does not survive a reload, so queueing one would promise a delivery
     * the outbox cannot keep. Those still fail immediately and visibly.
     */
    if (!navigator.onLine && !hasMediaDraft(draft)) {
      const entry = await enqueue(draft);
      const queued: Message = {
        id: entry.id,
        conversationId: draft.conversationId,
        authorId: await this.#userId(),
        body: draft.body,
        createdAt: entry.queuedAt,
        status: 'sending',
        attachments: [],
        reactions: [],
        ...(draft.replyToId ? { replyToId: draft.replyToId } : {}),
      };
      this.#emit({ type: 'message:new', message: queued });
      return queued;
    }

    return this.#sendNow(draft);
  }

  async #sendNow(draft: OutgoingMessage, existingId?: string): Promise<Message> {
    const me = await this.#userId();

    /*
     * The bubble appears now, not six round trips from now.
     *
     * Sending a line of text used to wait on a chain of sequential requests
     * before anything reached the screen: is this an AI thread, then the whole
     * conversation with its members and previews, then the recipients' device
     * keys to seal with, then the insert. Each is a round trip, and on a slow
     * connection each is a second. The message did not appear until the last
     * one came back, so on 2G the app looked broken for the length of the
     * whole chain - while every other messenger has put the text on screen the
     * instant you press send and dealt with the network behind it.
     *
     * The id is generated here and handed to the insert, so the row the server
     * writes *is* this message rather than a second one to reconcile against.
     * `message:new` de-duplicates by id and `message:updated` replaces by id,
     * so the optimistic bubble becomes the real one in place, with no flicker
     * and nothing to merge.
     *
     * Media too, and that is the part that used to be missing. A photo, a voice
     * note or a file has to be uploaded before the server knows anything about
     * it - seconds on a slow connection - and the bubble waited for the upload
     * *and* the insert. But the bytes are already on the device: an object URL
     * shows the exact picture that is being sent, immediately, and the waveform
     * and duration of a voice note were recorded before this was even called.
     * The only thing the network adds is a URL somebody else can read.
     */
    // A flushed queue entry keeps the id its bubble is already showing.
    const id = existingId ?? crypto.randomUUID();

    const previews: string[] = [];
    const preview = (blob: Blob) => {
      const url = URL.createObjectURL(blob);
      previews.push(url);
      return url;
    };

    const pending: Message = {
      id,
      conversationId: draft.conversationId,
      authorId: me,
      body: draft.body,
      createdAt: Date.now(),
      status: 'sending',
        /*
         * A voice note plays from the local blob while it uploads, and a file
         * shows its real name and size - both are known here and neither needs
         * the server to say them.
         */
        attachments: draft.voice
          ? [
              {
                id,
                kind: 'audio' as const,
                url: preview(draft.voice.audio),
                duration: draft.voice.seconds,
                waveform: draft.voice.waveform,
              },
            ]
          : draft.document
            ? [
                {
                  id,
                  kind: 'file' as const,
                  url: preview(draft.document.file),
                  fileName: draft.document.file.name,
                  mimeType: draft.document.file.type || 'application/octet-stream',
                  size: draft.document.file.size,
                },
              ]
            : [],
        reactions: [],
        ...(draft.replyToId ? { replyToId: draft.replyToId } : {}),
        ...(draft.sticker ? { sticker: draft.sticker } : {}),
        ...(draft.photo
          ? {
              photo: {
                url: preview(draft.photo.image),
                ...(draft.photo.drawing ? { drawing: draft.photo.drawing } : {}),
                ...(draft.photo.viewLimit ? { viewLimit: draft.photo.viewLimit } : {}),
              },
            }
          : {}),
      /*
       * A Ping gets its cover, and deliberately not the picture.
       *
       * `PingRef` carries no URL at all - the image only ever comes back
       * through `open_ping`, which is what makes the view limit real. The
       * bubble a Ping shows before it is opened is the cover, so that is the
       * whole of what there is to show optimistically, and it is the same thing
       * the sender would see a second later anyway.
       *
       * `expiresAt` is a placeholder the real row replaces; a Ping that has not
       * been written has no expiry yet.
       */
      ...(draft.ping
        ? {
            ping: {
              expiresAt: Date.now(),
              gone: false,
              views: draft.ping.views ?? 0,
            },
          }
        : {}),
    };

    if (!draft.quiet) this.#emit({ type: 'message:new', message: pending });

    /*
     * Handed back when the real row replaces this one.
     *
     * An object URL pins its blob in memory until it is revoked, and a thread
     * where somebody sends thirty photos would hold all thirty for the life of
     * the tab. Revoked on the next frame after the swap, not immediately: the
     * element is still pointing at it until React has painted the new one.
     */
    const releasePreviews = () => {
      if (previews.length === 0) return;
      const urls = [...previews];
      previews.length = 0;
      requestAnimationFrame(() => {
        for (const url of urls) URL.revokeObjectURL(url);
      });
    };

    /*
     * Uploaded before the row is inserted, deliberately. A message row whose
     * media never arrived is a permanently broken bubble in someone's thread;
     * a failed upload that inserts nothing is a retry.
     */
    /*
     * A Ping's `views` chooses the mechanism, not merely a number.
     *
     * One or two goes down the ephemeral path: its own bucket, a path rather
     * than a URL on the row, and `open_ping` as the only way to the bytes.
     * `null` is Keep in Chat, which *is* a photo message - so it takes the
     * photo path rather than teaching the ephemeral one to never expire.
     */
    const keptPing = draft.ping && draft.ping.views === null ? draft.ping : undefined;
    const ephemeralPing = draft.ping && draft.ping.views !== null ? draft.ping : undefined;

    /*
     * Each file goes up once per send, not once per try.
     *
     * The upload comes before the insert, so a try that uploaded and then failed
     * on the insert (a dropped line, a restart of the database) left the bytes
     * on R2 and the next try - the outbox, or Retry on a failed bubble - sent the
     * whole file up again: the same photo or video twice, a second orphan for the
     * reaper, and on a phone the upload bill again. `#uploadOnce` remembers the
     * path against the file the person picked, so the retry goes straight to the
     * insert. It is forgotten the moment the message exists (see below), and
     * after half an hour, well inside the two hours the reaper leaves a fresh
     * upload alone (`media_upload_grace`).
     */
    const snapPath = ephemeralPing ? await this.#uploadOnce(ephemeralPing.image, () => this.#uploadSnap(ephemeralPing.image, draft.conversationId)) : undefined;
    const photoPath = draft.photo
      ? await this.#uploadOnce(draft.photo.image, () => this.#uploadPhoto(draft.photo!.image, draft.conversationId))
      : keptPing
        ? await this.#uploadOnce(keptPing.image, () => this.#uploadPhoto(keptPing.image, draft.conversationId))
        : undefined;
    const voicePath = draft.voice ? await this.#uploadOnce(draft.voice.audio, () => this.#uploadVoice(draft.voice!.audio, draft.conversationId)) : undefined;
    const filePath = draft.document ? await this.#uploadOnce(draft.document.file, () => this.#uploadDocument(draft.document!.file, draft.conversationId)) : undefined;
    const snapExpiry = snapPath
      ? new Date(Date.now() + SNAP_EXPIRY_MS).toISOString()
      : undefined;

    /*
     * Stored as sent.
     *
     * Normal chats are not end-to-end encrypted (phase 1 of the normal/private
     * split): the server is the source of truth, so history follows the
     * account to every device instead of living and dying with device keys.
     * End-to-end encryption comes back as an opt-in Private mode. Rows sealed
     * before this change keep their envelope and still open wherever a key
     * exists - `openRow` passes anything unsealed straight through.
     *
     * Whether this is an AI thread, or a group message that @mentions PINGO
     * AI, still matters below: it decides whether the assistant is asked.
     */
    /*
     * The heavy read happens only when it can change the answer.
     *
     * `getConversation` is not one request - it hydrates members, previews,
     * streaks and profiles - and it was awaited on every single send, right
     * after a separate round trip asking whether the thread was an AI one.
     * Two sequential requests to answer one question, on the path where each
     * costs a second on a slow connection.
     *
     * `#isAiConversation` now remembers both answers, so it is one small query
     * per conversation per session rather than one per message. And the
     * conversation itself is only fetched when the body actually mentions the
     * assistant, which is what decides whether a *group* message calls it. No
     * mention, nothing to look up.
     */
    const mentioned = mentionsPingoAi(draft.body);
    /*
     * Asked now, answered only when needed, and never in the way of the insert.
     *
     * Whether this is an AI thread decides one thing - whether to ask the
     * assistant to reply - and that happens after the row is written. It used to
     * be awaited here, so the first message of every conversation in a session
     * waited on one more round trip before its insert even started. Started in
     * parallel instead, it is usually answered by the time the insert returns.
     * A group message that @mentions somebody does need it up front, for the
     * conversation lookup below.
     */
    const aiLookup = this.#isAiConversation(draft.conversationId).catch(() => false);
    const isAiEarly = mentioned ? await aiLookup : undefined;

    const conversationSnap =
      mentioned && !isAiEarly ? await this.getConversation(draft.conversationId) : undefined;

    const groupHasAi =
      (conversationSnap?.kind === 'group' || conversationSnap?.kind === 'community') &&
      Boolean(conversationSnap.participantIds.includes(PINGO_AI_USER_ID));
    const callAiInGroup = groupHasAi && mentioned;

    const sealed = { body: draft.body, encryption: null as string | null, envelope: null as null };

    /*
     * Who was @mentioned in this body — resolved on-device, stored in meta.
     *
     * The server cannot read encrypted group bodies. Putting member ids in
     * meta is how `on_message_insert` fans out `mention` notifications without
     * ever decrypting the message.
     */
    const mentionedUserIds = await this.#resolveMentionedUserIds(
      draft.body,
      me,
      conversationSnap?.participantIds ?? [],
    );

    /*
     * One meta object. Location/contact/event/call *are* the meta payload;
     * story replies and mention lists are fields on a text message's meta.
     * Spreading two `{ meta: ... }` branches would drop the earlier one.
     */
    const meta: Record<string, unknown> | undefined = draft.location
      ? { ...draft.location }
      : draft.contact
        ? { ...draft.contact }
        : draft.event
          ? { ...draft.event }
          : draft.call
            ? { ...draft.call }
            : (() => {
                const bits: Record<string, unknown> = {};
                if (draft.storyReply) bits.storyId = draft.storyReply.storyId;
                // Playback marks, not content: the file is untouched and this
                // is what every reader applies to it.
                if (draft.videoEdit) bits.videoEdit = draft.videoEdit;
                if (draft.photo?.drawing) bits.drawing = draft.photo.drawing;
                if (mentionedUserIds.length > 0) bits.mentionedUserIds = mentionedUserIds;
                return Object.keys(bits).length > 0 ? bits : undefined;
              })();

    /*
     * A flaky moment is retried before it is ever shown.
     *
     * Most "couldn't be sent" errors were not refusals: a statement timeout under
     * load, an expired token mid-send, a gateway blip. Each of those succeeds a
     * second later, so the insert is tried again (twice, 250 ms then 900 ms) with
     * a fresh session when the token was the problem. The id is ours, so a retry
     * that raced a slow success lands on the same row instead of a copy.
     */
    const insertRow = () => this.#client
      .from('messages')
      .insert({
        // Ours, so the row the server writes is the bubble already on screen.
        id,
        conversation_id: draft.conversationId,
        sender_id: me,
        body: sealed.body,
        encryption: sealed.encryption,
        envelope: sealed.envelope,
        ...(draft.replyToId ? { reply_to_id: draft.replyToId } : {}),
        ...(draft.sticker ? { kind: 'sticker', media_url: draft.sticker.url } : {}),
        ...(filePath && draft.document
          ? {
              kind: 'document' as const,
              file_path: filePath,
              file_name: draft.document.file.name,
              file_size: draft.document.file.size,
              file_mime: draft.document.file.type,
            }
          : {}),
        ...(draft.location ? { kind: 'location' as const } : {}),
        ...(draft.contact ? { kind: 'contact' as const } : {}),
        ...(draft.event ? { kind: 'event' as const } : {}),
        ...(draft.call ? { kind: 'call' as const } : {}),
        ...(meta ? { meta } : {}),
        ...(voicePath && draft.voice
          ? {
              kind: 'voice' as const,
              voice_path: voicePath,
              voice_duration: draft.voice.seconds,
              voice_waveform: draft.voice.waveform,
            }
          : {}),
        ...(photoPath
          ? {
              kind: 'photo',
              photo_path: photoPath,
              ...(draft.photo?.viewLimit ? { view_limit: draft.photo.viewLimit } : {}),
            }
          : {}),
        ...(snapPath
          ? {
              kind: 'snap',
              /*
               * `media_url` is written but never read for this kind. It once
               * carried the snap's URL; the lifecycle moved to storing the path
               * and minting a signed URL per view, which is what made the limit
               * real. Kept populated because a row with neither is harder to
               * recognise in the database than one with a redundant copy.
               */
              media_url: snapPath,
              snap_path: snapPath,
              snap_expires_at: snapExpiry,
              // The sender's choice. `open_ping` clamps and defaults it.
              view_limit: ephemeralPing?.views ?? 2,
            }
          : {}),
      })
      .select('*')
      .single();

    let attempt = await insertRow();
    for (const wait of SEND_RETRY_MS) {
      if (!attempt.error || !isTransientSendError(attempt.error)) break;
      if (/jwt|token/i.test(attempt.error.message ?? '') || attempt.error.code === 'PGRST301') {
        await this.#client.auth.refreshSession().catch(() => undefined);
      }
      await new Promise((resolve) => setTimeout(resolve, wait));
      attempt = await insertRow();
      // A retry that raced a slow success finds its own row: that is a send, not a clash.
      if (attempt.error?.code === '23505') {
        const found = await this.#client.from('messages').select('*').eq('id', id).single();
        if (found.data) attempt = found as typeof attempt;
      }
    }
    /*
     * "That id already exists" is a message that WENT, not one that failed.
     *
     * The id is ours (the bubble has shown it since the first tap). A first try
     * that reached the server but whose answer was lost on a bad line leaves the
     * row behind; the next try - the outbox resending it, or the loop above when
     * its read of the row failed too - then meets `messages_pkey` (409, code
     * 23505). That was classed as the server refusing the message: the bubble
     * went "Not sent" and the text came back into the composer, so the sender
     * pressed send again and one message became two. Seen in the logs
     * 2026-11-14, three `messages_pkey` violations in a few hours.
     *
     * So the row is read back and it is the send. If even that read fails, it is
     * the network again: the error loses its code, which makes it transient, and
     * the outbox tries once more (and finds the row then).
     */
    if (attempt.error?.code === '23505') {
      const found = await this.#client.from('messages').select('*').eq('id', id).maybeSingle();
      if (found.data) attempt = found as typeof attempt;
      else if (found.error) attempt = { ...attempt, error: { message: 'network: could not confirm the message' } } as typeof attempt;
    }
    const { error } = attempt;

    if (error) {
      /*
       * The bubble stays, and says so.
       *
       * Removing it would make a failed send look like a message that was
       * never typed, which is the one outcome worse than a failure - somebody
       * would retype it, or worse, believe it went. `failed` is a state the
       * thread already knows how to draw.
       */
      /*
       * A connection that gave out is not a message that failed.
       *
       * On a weak signal a request times out or the socket drops, and that used
       * to end the message: `failed`, and the sender had to notice and press
       * again. On 2G that is most sends, which is the whole of why chatting on
       * a bad line felt impossible.
       *
       * The distinction is the error itself. Postgres refusing something -
       * permission, a constraint, a rule - carries a `code`, and it will refuse
       * it again in a minute, so retrying is pointless and saying so is honest.
       * Everything else is the network, and the network comes back.
       *
       * So it goes in the queue that already exists for being offline, under
       * the id the bubble is already showing, and stays `sending`. It leaves on
       * the next flush with no one having to do anything.
       *
       * Media is the exception, as it is for the offline path: a queued photo
       * is a file handle that does not survive a reload, so promising to send
       * it later is a promise the queue cannot keep.
       */
      const serverRefused = !isTransientSendError(error);

      /*
       * And a retry that hits the same bad line is still only waiting.
       *
       * With `existingId` this is the outbox resending, and the entry is still
       * queued - marking the bubble `failed` here told the sender a message was
       * lost that was about to go out on the next pass.
       */
      if (!serverRefused && !hasMediaDraft(draft)) {
        // The outbox resending must see the failure so its pass stops; a first send must not.
        if (existingId) throw error;
        await enqueue(draft, id).catch(() => undefined);
        this.#scheduleRetry();
        /*
         * Not an error to the sender: the clock stays on the bubble and it goes out by itself.
         * Throwing here put the text back in the composer under a red "could not be sent" while
         * the very same message was queued, which is how one message became two.
         */
        return pending;
      }

      /*
       * The same bubble, still holding its own picture.
       *
       * Rebuilding it as a bare text message would blank a failed photo, which
       * reads as the photo being lost rather than not sent. The previews are
       * deliberately not revoked here - they are what the bubble is still
       * showing.
       */
      if (!draft.quiet) this.#emit({ type: 'message:updated', message: { ...pending, status: 'failed' } });
      throw error;
    }

    /*
     * The row that came back holds the ciphertext this method just wrote, and
     * the sender already has the plaintext in hand. Putting it back is both
     * cheaper than a decrypt and immune to the one failure that would matter
     * here - a sender who cannot read their own message the instant they send
     * it has no way to tell that from the message not sending.
     */
    const data = attempt.data!;
    data.body = draft.body;

    // Signed here too, or the sender stares at their own photo as a blank frame
    // until the thread is reloaded.
    const [message] = await this.#signPhotos([data], [toMessage(data, undefined)]);
    if (!message) throw new Error('Message could not be prepared.');

    /*
     * Emitted here, not left to Realtime.
     *
     * `useMessages` sets no state of its own - its `send` awaits this and waits
     * for `message:new` to put the bubble on screen. Relying on the socket to
     * echo our own insert would make sending look broken whenever realtime is
     * slow, reconnecting, or switched off. The hook de-duplicates by id, so the
     * echo that follows is harmless.
     */
    /*
     * The objects now belong to a message, so they are not orphans.
     *
     * Released after the insert and not before: the claim's whole purpose is
     * to survive an insert that never happened.
     */
    this.#forgetUploaded([snapPath, photoPath, voicePath, filePath]);          // the message exists: these files are its own now, never reused
    void this.#releaseUploadClaims([snapPath, photoPath, voicePath, filePath]);

    /*
     * `updated` when the bubble is already there, `new` when it is not.
     *
     * Both carry the same id, and the hook replaces by id on one and
     * de-duplicates by id on the other - so the optimistic bubble turns into
     * the real row in place rather than blinking out and back.
     */
    // A quiet send never showed a bubble, so the real one arrives as new.
    this.#emit({ type: draft.quiet ? 'message:new' : 'message:updated', message });
    releasePreviews();

    /*
     * The sender already holds every byte just uploaded, so the vault is told.
     *
     * Without this the sender's own bubble downloads its own send on first
     * render - through a signed URL, spending egress to fetch bytes that never
     * left the device. Keyed on the client-made id, which is the row's id, so
     * the bubble finds it exactly where a recipient's copy would be. Best
     * effort and unawaited: a vault write that fails only costs a future
     * download, never the send.
     */
    void (async () => {
      const own: Blob[] = [];
      if (draft.document) own.push(draft.document.file);
      if (draft.photo) own.push(draft.photo.image);
      if (keptPing) own.push(keptPing.image);
      // Ephemeral Pings are deliberately excluded: their bytes are view-limited
      // server-side, and nothing on this device reads the vault for a Ping, so
      // writing them would be storage for nothing.
      if (draft.voice) own.push(draft.voice.audio);
      for (const blob of own) {
        await putMedia(id, blob).catch(() => undefined);
      }
    })();

    /*
     * Replying is the receipt.
     *
     * With read receipts off, everything read in this thread has been sitting
     * on this device unpublished. Answering says "I read it" more plainly than
     * any tick, so this is the moment the held cursor goes to the server -
     * which is exactly the rule the setting promises: not before I say
     * something, and never a surprise afterwards.
     */
    /*
     * Both of these are after-the-fact, so neither is awaited.
     *
     * The message is written and on screen by this point. Publishing the read
     * cursor and refreshing the chat-list row are housekeeping - two more round
     * trips that the send was waiting on for no reason anybody could see. On a
     * slow connection they were the difference between "sent" and "still
     * spinning", and neither can fail in a way the sender needs to know about.
     */
    if (hasHeldRead(draft.conversationId)) {
      void (async () => {
        try {
          await this.#client.rpc('mark_conversation_read', { conv: draft.conversationId });
          releaseRead(draft.conversationId);
        } catch {
          // The reply is sent either way; the cursor stays held and goes with
          // the next one rather than failing a send nobody asked to retry.
        }
      })();
    }

    /*
     * The sender's own list row, moved to the top with the line just sent.
     *
     * This was a `getConversation` - nine queries, on every send, to learn a
     * preview the caller is holding in its hand. The realtime INSERT that
     * follows patches the same row through `#bumpConversation` anyway, so the
     * refetch was buying a race with itself.
     */
    const bumped = this.#bumpConversation(draft.conversationId, message, true);
    if (bumped) {
      this.#emit({ type: 'conversation:updated', conversation: bumped });
    } else {
      // First message in a conversation this device has not listed yet.
      void this.getConversation(draft.conversationId)
        .then((conversation) => {
          if (conversation) this.#emit({ type: 'conversation:updated', conversation });
        })
        .catch(() => undefined);
    }

    /*
     * Person-shaped AI: 1:1 thread always replies; groups only on @pingoai.
     * In its own thread a photo or a file with no caption is a turn too: it
     * can see and read them now, so "what is this" can go without saying.
     */
    const isAi = await aiLookup;
    if ((isAi && (draft.body.trim() || photoPath || filePath || draft.aiCommand)) || (callAiInGroup && draft.body.trim())) {
      void this.#requestAiReply(
        draft.conversationId,
        draft.body,
        draft.spokenAloud === true,
        draft.onSentence,
        draft.aiCommand,
      ).catch((cause) => {
        console.error('[pingo-ai]', cause);
      });
    }

    return message;
  }

  /**
   * True for `kind = 'ai'` threads. Cached so a flaky re-select cannot seal
   * ciphertext into a thread the server has to be able to read.
   *
   * Both answers are remembered, not only the yes. Caching only the positive
   * meant every message in every ordinary conversation paid a round trip to be
   * told "no" again - once per message, forever, on the path where a round trip
   * is the thing that makes a slow connection feel broken. A conversation's
   * `kind` does not change, so one query per conversation per session is the
   * honest cost of the question.
   */
  async #isAiConversation(conversationId: ConversationId): Promise<boolean> {
    if (this.#aiConversationIds.has(conversationId)) return true;
    if (this.#nonAiConversationIds.has(conversationId)) return false;

    const { data, error } = await this.#client
      .from('conversations')
      .select('kind')
      .eq('id', conversationId)
      .maybeSingle();

    // A failed read is not an answer. Left uncached so the next send asks
    // again rather than sealing a thread on the strength of a dropped request.
    if (error || !data) return false;

    if (data.kind === 'ai') {
      this.#aiConversationIds.add(conversationId);
      return true;
    }

    /*
     * A one-to-one thread with the assistant in it, whatever its `kind` says.
     *
     * `kind = 'ai'` was the only test, and measured against the live database
     * no conversation has ever had that kind - the assistant's threads are
     * `direct`. So this answered "no" for every one of them, and both things it
     * gates were wrong at once: the message was sealed, so the assistant could
     * not read what was said to it, and it was never asked to reply.
     *
     * The thread that shows it is still there: seven plaintext messages up to
     * 4 August, then fourteen encrypted ones, then it stops. That is somebody
     * talking to something that had gone deaf.
     *
     * Membership is the honest test. Two people in a room and one of them is
     * the assistant means the assistant is being talked to, and a `kind` column
     * somebody forgot to set cannot make that untrue. Restricted to exactly two
     * members: a group that happens to contain the assistant still answers only
     * when it is mentioned, which is the privacy rule and stays.
     */
    if (data.kind === 'direct') {
      const { data: members, error: memberError } = await this.#client
        .from('conversation_members')
        .select('user_id')
        .eq('conversation_id', conversationId);

      if (memberError || !members) return false;

      const isPair = members.length === 2;
      const withAi = members.some((m) => m.user_id === PINGO_AI_USER_ID);

      if (isPair && withAi) {
        this.#aiConversationIds.add(conversationId);
        return true;
      }
    }

    this.#nonAiConversationIds.add(conversationId);
    return false;
  }

  /**
   * Map `@handles` in a body to conversation members' user ids.
   *
   * Only people already in the room are notified — mentioning a stranger by
   * handle does not invent a membership or leak that they exist in the app.
   */
  async #resolveMentionedUserIds(
    body: string,
    me: string,
    participantIds: string[],
  ): Promise<string[]> {
    const handles = extractMentionHandles(body);
    if (handles.length === 0 || participantIds.length === 0) return [];

    const members = participantIds.filter(
      (id) => id !== me && id !== PINGO_AI_USER_ID,
    );
    if (members.length === 0) return [];

    // Prefer the in-memory roster (already loaded for the thread).
    const byHandle = new Map<string, string>();
    for (const id of members) {
      const person = this.#people.get(id);
      const handle = person?.handle?.toLowerCase().replace(/^@/, '');
      if (handle) byHandle.set(handle, id);
    }

    // Fill gaps with a single profiles query when the cache is incomplete.
    const missing = members.filter((id) => {
      const person = this.#people.get(id);
      return !person?.handle;
    });
    if (missing.length > 0) {
      const { data } = await this.#client
        .from('profiles')
        .select('id, username')
        .in('id', missing);
      for (const row of data ?? []) {
        if (row.username) byHandle.set(String(row.username).toLowerCase(), row.id);
      }
    }

    const ids: string[] = [];
    for (const handle of handles) {
      // Autocomplete uses `pingoai`; profile row is often `pingo_ai`.
      const id =
        byHandle.get(handle) ??
        (handle === 'pingoai' ? byHandle.get('pingo_ai') : undefined) ??
        (handle === 'pingo_ai' ? byHandle.get('pingoai') : undefined);
      if (id && id !== me && id !== PINGO_AI_USER_ID) ids.push(id);
    }
    return [...new Set(ids)];
  }


  /** Local typing dots for the AI person - not a Realtime presence channel. */
  /*
   * `activity` because "drawing" is a different promise from "typing", and a
   * ten-second wait under dots that mean words reads as the assistant being
   * broken.
   *
   * Written into `#liveTyping` as well as emitted, which the previous version
   * did not do. That map is what a conversation rebuild restores from - see the
   * note at its other writer - and realtime rebuilds constantly, so without
   * this the line lasted until the next refresh. Human typing already had the
   * fix; the assistant's had been missed.
   */
  #setAiTyping(
    conversationId: ConversationId,
    typing: boolean,
    activity: ChatActivity = 'typing',
  ): void {
    this.#rememberAiPerson();
    const userIds = typing ? [PINGO_AI_USER_ID] : [];
    if (typing) this.#liveTyping.set(conversationId, { userIds, activity });
    else this.#liveTyping.delete(conversationId);
    this.#emit({ type: 'typing:changed', conversationId, userIds, activity });
  }

  /** So "PINGO is typing" has a name even when the bot is not in contacts. */
  #rememberAiPerson(displayName = 'PINGO'): void {
    if (this.#people.has(PINGO_AI_USER_ID)) return;
    this.#people.set(PINGO_AI_USER_ID, {
      id: PINGO_AI_USER_ID,
      name: displayName,
      handle: 'pingo_ai',
      presence: { state: 'online', lastSeenAt: Date.now() },
    });
  }

  /**
   * Asks the Edge Function to generate a reply and insert it via `post_ai_reply`.
   * Realtime (or a follow-up refresh) puts the bubble on screen like any human.
   *
   * `userMessage` is the plaintext we just sent - the model must not depend only
   * on rows that might still be ciphertext from an earlier bug.
   */
  /**
   * "Try again" - the same question, a fresh answer.
   *
   * Deliberately the same path as an ordinary turn, retry and model routing
   * included, so a second attempt is not a different feature with its own
   * behaviour to keep in step.
   */
  async regenerateAiReply(conversationId: ConversationId, userMessage: string, command?: AiCommand): Promise<void> {
    await this.#requestAiReply(conversationId, userMessage, false, undefined, command);
  }


  async #requestAiReply(
    conversationId: ConversationId,
    userMessage: string,
    spoken = false,
    onSentence?: (sentence: string) => void,
    /** A slash command, sent beside the text (see `OutgoingMessage.aiCommand`). */
    command?: AiCommand,
  ): Promise<void> {
    /*
     * This used to add the conversation to `#aiConversationIds`, and that one
     * line was the whole of a bad bug.
     *
     * That set is the cache behind `#isAiConversation`, which answers "is this
     * a one-to-one thread with the assistant" - a thread whose `kind` is `ai`,
     * where nothing is encrypted because the server has to read all of it.
     * Adding a *group* to it made every later message in that group answer yes.
     *
     * From then on `isAi` was true, so `plaintextForAi` was true, so every
     * message anybody typed in that group was sent unencrypted - not only the
     * ones mentioning @pingoai - and `#requestAiReply` ran on all of them.
     * `isAi` also short-circuits the membership test, which is why removing
     * the assistant from the group changed nothing: the typing indicator kept
     * appearing on every message, and only the server's refusal stopped a
     * reply. One @pingoai, once, and the group's encryption was off for that
     * device for the rest of the session.
     *
     * Nothing is cached here now. `#isAiConversation` reads `kind` and caches
     * only a genuine `ai` thread, which is what it was always for.
     */
    /*
     * Decided here rather than waited for, because the server cannot tell the
     * client anything until it has already finished. The detector is the same
     * one the function runs on the same text, so the line somebody reads while
     * they wait is the truth about what is happening.
     */
    /*
     * The opening guess, replaced within a moment by what the server actually
     * reports. It exists because the first stage cannot arrive before the
     * request does, and an empty pause is the one thing this is here to
     * remove.
     */
    /*
     * Outside its own thread, the assistant answers only a message that tags
     * it. `sendMessage` already decides this; asked again here because this is
     * the one door every reply goes through (sending, "try again", a call),
     * and a group where it answered untagged messages is the bug this closes.
     */
    if (!mentionsPingoAi(userMessage) && !(await this.#isAiConversation(conversationId))) return;

    this.#setAiTyping(conversationId, true, imagePrompt(userMessage) ? 'drawing' : 'thinking');
    // Anything older than this is a message the UI already has.
    const startedAt = Date.now();

    try {
      void this.#client.rpc('log_ai_user_turn', {
        target_conversation: conversationId,
        turn_body: userMessage.slice(0, 4000),
      });

      /*
       * Streaming first, the plain call if it cannot be used.
       *
       * `#streamAiChat` returns false only when it never got a stream to read -
       * no session, a proxy answering instead, an older deploy. A turn that
       * genuinely failed throws, and is handled by the same catch as before.
       * The fallback is deliberately the untouched original call, so the worst
       * case is today's behaviour with no running commentary rather than a
       * reply that does not arrive.
       */
      const streamed = await this.#streamAiChat(
        conversationId,
        userMessage.slice(0, 4000),
        (stage) => ((stage as string) === 'done' ? this.#setAiTyping(conversationId, false) : this.#setAiTyping(conversationId, true, stage)),
        spoken,
        onSentence,
        command,
      ).catch((cause) => {
        // A thrown turn is a real failure and must not be retried by the
        // fallback - that would post two replies.
        throw cause;
      });

      if (!streamed) await this.#invokeAiChat(conversationId, userMessage.slice(0, 4000), spoken, command);

      // Ensure the new assistant row is in the list even if realtime lags.
      const conversation = await this.getConversation(conversationId);
      if (conversation) this.#emit({ type: 'conversation:updated', conversation });

      /*
       * The reply, not the last eight messages.
       *
       * This announced a whole page as `message:new` every time, so everything
       * that reacts to a new message - the sound, the badge, the unread mark -
       * fired again for messages already on screen. It is meant to be a safety
       * net for realtime lagging, and a net that catches things it already had
       * is how the app ends up announcing an assistant reply from an hour ago.
       */
      // The real message takes the place of the one being written.
      clearAiDraft(conversationId);
      for (const msg of await this.listMessages(conversationId, { limit: 8 })) {
        if (msg.authorId !== PINGO_AI_USER_ID) continue;
        if (msg.createdAt < startedAt) continue;
        this.#emit({ type: 'message:new', message: msg });
      }
    } catch (cause) {
      console.error('[pingo-ai]', cause);

      /*
       * Nothing to apologise for when the assistant simply is not there.
       *
       * The fallback below exists for a model that failed, and it is wrong for
       * a group that has turned PINGO AI off: the server refuses correctly, and
       * writing "something glitched on my side" would be the assistant speaking
       * in a room it was removed from. Silence is the right answer, and the
       * conversation is re-read so this device stops believing otherwise.
       */
      if (String(cause).includes('not in this group')) {
        const fresh = await this.getConversation(conversationId);
        if (fresh) this.#emit({ type: 'conversation:updated', conversation: fresh });
        return;
      }

      /*
       * Before apologising, look and try once more.
       *
       * A stream that drops (a phone changing network, an expired token, a busy
       * moment) often leaves the answer already written, and writing "glitched"
       * beside a good reply is the one thing worse than the glitch. If nothing
       * landed, the plain call runs once on a refreshed session; only when that
       * fails too does the apology go out.
       */
      try {
        const announce = async () => {
          const fresh = await this.listMessages(conversationId, { limit: 8 });
          const mine = fresh.filter((msg) => msg.authorId === PINGO_AI_USER_ID && msg.createdAt >= startedAt);
          for (const msg of mine) this.#emit({ type: 'message:new', message: msg });
          return mine.length > 0;
        };
        if (await announce()) return;
        await this.#client.auth.refreshSession().catch(() => undefined);
        await this.#invokeAiChat(conversationId, userMessage.slice(0, 4000), spoken, command);
        if (await announce()) return;
      } catch (again) {
        console.error('[pingo-ai] retry', again);
        try {
          const fresh = await this.listMessages(conversationId, { limit: 8 });
          const mine = fresh.filter((msg) => msg.authorId === PINGO_AI_USER_ID && msg.createdAt >= startedAt);
          if (mine.length) {
            for (const msg of mine) this.#emit({ type: 'message:new', message: msg });
            return;
          }
        } catch {
          /* fall through to the apology */
        }
      }

      // Last resort only - do not spam this if post_ai_reply already wrote one.
      try {
        await this.#client.rpc('post_ai_reply', {
          target_conversation: conversationId,
          reply_body: "Something glitched on my side. Say that again?",
        });
        for (const msg of await this.listMessages(conversationId, { limit: 5 })) {
          if (msg.authorId !== PINGO_AI_USER_ID) continue;
          if (msg.createdAt < startedAt) continue;
          this.#emit({ type: 'message:new', message: msg });
        }
      } catch {
        /* ignore double-failure */
      }
    } finally {
      clearAiDraft(conversationId);
      this.#setAiTyping(conversationId, false);
    }
  }

  /**
   * Call the ai-chat Edge Function.
   *
   * Uses session-aware fetch rather than only `functions.invoke`, because the
   * invoke helper can surface opaque CORS/relay errors without the body that
   * already contains a successful `messageId`.
   */
  /**
   * Read the turn as it happens, and report each stage.
   *
   * The function sends server-sent events - one per stage, then a final frame
   * carrying what the non-streaming call would have returned. Anything that
   * goes wrong on the way is answered by falling back to the plain call, so a
   * proxy that will not stream costs a person nothing but the running
   * commentary.
   *
   * Resolves false when this route could not be used at all, which is the
   * caller's signal to take the ordinary one.
   */
  async #streamAiChat(
    conversationId: ConversationId,
    userMessage: string,
    onStage: (stage: ChatActivity) => void,
    spoken = false,
    onSentence?: (sentence: string) => void,
    command?: AiCommand,
  ): Promise<boolean> {
    /*
     * Stop closes this stream; the function sees the cancel, ends the model
     * call and keeps what was already on screen. Here the draft just goes, and
     * the kept reply arrives as a message like any other.
     */
    const abort = new AbortController();
    const unregister = registerAiStop(conversationId, () => abort.abort());
    try {
      return await this.#readAiStream(conversationId, userMessage, onStage, spoken, onSentence, command, abort.signal);
    } catch (cause) {
      if (!abort.signal.aborted) throw cause;
      clearAiDraft(conversationId);
      onStage('done' as ChatActivity);
      return true;
    } finally {
      unregister();
    }
  }

  async #readAiStream(
    conversationId: ConversationId,
    userMessage: string,
    onStage: (stage: ChatActivity) => void,
    spoken: boolean,
    onSentence: ((sentence: string) => void) | undefined,
    command: AiCommand | undefined,
    signal: AbortSignal,
  ): Promise<boolean> {
    const {
      data: { session },
    } = await this.#client.auth.getSession();
    const base = import.meta.env.VITE_SUPABASE_URL?.replace(/\/$/, '');
    const anon = import.meta.env.VITE_SUPABASE_ANON_KEY;
    if (!session?.access_token || !base || !anon) return false;

    const response = await fetch(`${base}/functions/v1/ai-chat`, {
      signal,
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        apikey: anon,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
      },
      body: JSON.stringify({ conversationId, userMessage, stream: true, voice: spoken, ...(command ? { command } : {}) }),
    });

    /*
     * A body that is not an event stream means something in front of the
     * function answered instead - a proxy, an error page, an older deploy. Do
     * not try to parse it; hand back to the caller.
     */
    if (!response.ok || !response.body) return false;
    if (!(response.headers.get('Content-Type') ?? '').includes('text/event-stream')) return false;

    const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
    let buffer = '';
    let finished = false;

    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += value;

      /*
       * Split on the blank line that ends an event, and keep the remainder:
       * a chunk boundary lands mid-frame often enough that parsing per chunk
       * silently drops stages.
       */
      const frames = buffer.split('\n\n');
      buffer = frames.pop() ?? '';

      for (const frame of frames) {
        const line = frame.split('\n').find((l) => l.startsWith('data: '));
        if (!line) continue;
        let event: {
          stage?: string;
          sentence?: string;
          /** A piece of the reply as it is written (Luna). */
          delta?: string;
          /** Every source cited so far, sent again whole each time one is added. */
          sources?: AiSource[];
          /** The picture it drew, once it is a message in the thread. */
          image?: { messageId: string; path: string };
          done?: boolean;
          payload?: {
            error?: string;
            messageId?: string;
            sources?: AiSource[];
            image?: { messageId: string; path: string };
            /** The face for the 3D character: the model's choice, or sad when the turn failed. */
            mood?: AiMood;
          };
        };
        try {
          event = JSON.parse(line.slice(6));
        } catch {
          continue;
        }
        if (event.stage) onStage(event.stage as ChatActivity);
        /*
         * A finished sentence, while the rest is still being written.
         *
         * Handed straight on so the voice can start on it. This is the whole
         * point of the streaming turn: the model and the speaking overlap
         * instead of running end to end.
         */
        if (event.sentence) onSentence?.(event.sentence);
        if (event.delta) appendAiDraft(conversationId, event.delta);
        /*
         * Sources ride beside the draft until the real message replaces it,
         * and that message carries them itself (`message.aiMeta.sources`).
         */
        if (Array.isArray(event.sources)) setAiDraftSources(conversationId, event.sources);
        if (event.done) {
          finished = true;
          if (event.payload?.mood) setAiMood(conversationId, event.payload.mood);
          const failed = event.payload?.error && !event.payload.messageId;
          if (failed) throw new Error(String(event.payload?.error));
          // Written: no more "thinking" or "typing", whatever the reads after this take.
          onStage('done' as ChatActivity);
        }
      }
    }

    /*
     * A stream that ended without its final frame is a turn whose outcome
     * nobody knows. Reported as not-handled so the plain call runs, rather
     * than as success - the cost of being wrong the other way is a reply that
     * never arrives and nothing saying so.
     */
    return finished;
  }

  async #invokeAiChat(
    conversationId: ConversationId,
    userMessage: string,
    spoken = false,
    command?: AiCommand,
  ): Promise<void> {
    const {
      data: { session },
    } = await this.#client.auth.getSession();
    if (!session?.access_token) {
      throw new Error('Sign in required for AI reply.');
    }

    // Prefer invoke; on failure fall through to a direct fetch with the same JWT.
    const { data, error } = await this.#client.functions.invoke('ai-chat', {
      body: { conversationId, userMessage, voice: spoken, ...(command ? { command } : {}) },
      headers: { Authorization: `Bearer ${session.access_token}` },
    });

    if (!error) {
      if (data && typeof data === 'object' && 'error' in data && data.error && !('messageId' in data)) {
        throw new Error(String((data as { error: string }).error));
      }
      return;
    }

    console.warn('[pingo-ai] functions.invoke failed, retrying with fetch', error);

    const base = import.meta.env.VITE_SUPABASE_URL?.replace(/\/$/, '');
    const anon = import.meta.env.VITE_SUPABASE_ANON_KEY;
    if (!base || !anon) throw error;

    const response = await fetch(`${base}/functions/v1/ai-chat`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${session.access_token}`,
        apikey: anon,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ conversationId, userMessage, voice: spoken, ...(command ? { command } : {}) }),
    });

    const payload = (await response.json().catch(() => ({}))) as {
      messageId?: string;
      error?: string;
      reply?: string;
    };

    if (!response.ok) {
      throw new Error(payload.error ?? `ai-chat HTTP ${response.status}`);
    }
    if (payload.error && !payload.messageId) {
      throw new Error(payload.error);
    }
  }

  async ensureAiConversation(): Promise<ConversationId> {
    const { data, error } = await this.#client.rpc('ensure_ai_conversation');
    if (error) throw error;
    const id = data as ConversationId;
    this.#aiConversationIds.add(id);
    this.#rememberAiPerson();
    const conversation = await this.getConversation(id);
    if (conversation) this.#emit({ type: 'conversation:updated', conversation });
    return id;
  }

  // -- PINGO AI: Recents, goals, library --------------------------------------
  //
  // Side chats are `kind = 'ai'` conversations with `ai_side = true`
  // (20261025000000_ai_side_chats_goals). They are kept out of
  // `listConversations` and come back from `getConversation` with
  // `aiSide: true`, so /chats/:id renders them as PINGO AI's room.

  async listAiChats(): Promise<AiChatSummary[]> {
    /*
     * The rows, and the previews beside them. RLS ("members read their
     * conversations") scopes the first to this account; the second answers for
     * the whole account in one call, which is what the chat list already pays.
     */
    const [{ data: rows, error }, { data: previews }] = await Promise.all([
      this.#client
        .from('conversations')
        .select('*')
        .eq('kind', 'ai')
        .order('last_message_at', { ascending: false })
        .limit(300),
      this.#client.rpc('conversation_previews'),
    ]);
    if (error) throw error;
    const all = (rows ?? []) as ConversationRow[];
    for (const row of all) this.#aiConversationIds.add(row.id);

    const previewById = new Map(
      ((previews ?? []) as ConversationPreviewRow[]).map((row) => [row.conversation_id, row]),
    );

    // The newest message of each, through the same cache the chat list uses.
    const lastIds = all
      .map((row) => previewById.get(row.id)?.last_message_id)
      .filter((id): id is string => Boolean(id));
    const wanted = lastIds.filter((id) => !this.#previewRows.has(id));
    const lastById = new Map<string, MessageRow>();
    if (wanted.length > 0) {
      const fetched = await this.#fetchMessagesById(wanted).catch(() => [] as MessageRow[]);
      for (const row of fetched) {
        if (row.encryption) continue; // AI threads are plaintext; anything else has no snippet.
        lastById.set(row.id, row);
      }
    }
    for (const id of lastIds) {
      const cached = this.#previewRows.get(id);
      if (cached && !lastById.has(id)) lastById.set(id, cached);
    }

    // The main thread is the oldest that is not a side chat (`ensure_ai_conversation`).
    const mainId = all
      .filter((row) => !row.ai_side)
      .sort((a, b) => Date.parse(a.created_at) - Date.parse(b.created_at))[0]?.id;

    const summaries = all
      .filter((row) => row.ai_side || row.id === mainId)
      .map((row): AiChatSummary => {
        const preview = previewById.get(row.id);
        const last = preview?.last_message_id ? lastById.get(preview.last_message_id) : undefined;
        const main = row.id === mainId;
        return {
          id: row.id,
          title: main
            ? (this.#known.get(row.id)?.title ?? row.title ?? 'PINGO')
            : row.title?.trim() || 'New chat',
          snippet: aiSnippet(last, PINGO_AI_USER_ID),
          updatedAt: Date.parse(last?.created_at ?? row.last_message_at),
          main,
          unreadCount:
            last && heldRead(row.id) >= parseTimestamp(last.created_at) ? 0 : (preview?.unread_count ?? 0),
        };
      });

    return [
      ...summaries.filter((chat) => chat.main),
      ...summaries.filter((chat) => !chat.main).sort((a, b) => b.updatedAt - a.updatedAt),
    ];
  }

  async createAiChat(): Promise<ConversationId> {
    const { data, error } = await this.#client.rpc('create_ai_side_chat');
    if (error) throw error;
    const id = data as ConversationId;
    this.#aiConversationIds.add(id);
    this.#rememberAiPerson();
    // Announced before the caller navigates, so /chats/:id resolves at once.
    const conversation = await this.getConversation(id);
    if (conversation) this.#emit({ type: 'conversation:updated', conversation });
    return id;
  }

  async renameAiChat(conversationId: ConversationId, title: string): Promise<void> {
    const { error } = await this.#client.rpc('rename_ai_side_chat', {
      target: conversationId,
      new_title: title,
    });
    if (error) throw error;
    // A read from just before the rename would otherwise be handed back.
    this.#conversationReads.delete(conversationId);
    const conversation = await this.getConversation(conversationId);
    if (conversation) this.#emit({ type: 'conversation:updated', conversation });
  }

  async deleteAiChat(conversationId: ConversationId): Promise<void> {
    const { error } = await this.#client.rpc('delete_ai_side_chat', { target: conversationId });
    if (error) throw error;
    this.#known.delete(conversationId);
    this.#conversationReads.delete(conversationId);
    this.#aiConversationIds.delete(conversationId);
    this.#emit({ type: 'conversation:removed', conversationId });
  }

  async listAiGoals(): Promise<AiGoal[]> {
    const { data, error } = await this.#client
      .from('ai_goals')
      .select('*')
      .order('created_at', { ascending: false })
      .limit(200);
    if (error) throw error;
    return (data ?? []).map(toAiGoal);
  }

  async addAiGoal(title: string): Promise<AiGoal> {
    const clean = title.replace(/\s+/g, ' ').trim();
    if (clean.length < 1 || clean.length > 120) throw new Error('A goal is 1 to 120 characters.');
    const { data, error } = await this.#client
      .from('ai_goals')
      .insert({ title: clean })
      .select('*')
      .single();
    if (error) throw error;
    return toAiGoal(data);
  }

  async setAiGoalDone(goalId: string, done: boolean): Promise<void> {
    // `done_at` is stamped by the table's trigger.
    const { error } = await this.#client.from('ai_goals').update({ done }).eq('id', goalId);
    if (error) throw error;
  }

  async deleteAiGoal(goalId: string): Promise<void> {
    const { error } = await this.#client.from('ai_goals').delete().eq('id', goalId);
    if (error) throw error;
  }

  async listAiLibrary(options?: { before?: number; limit?: number }): Promise<AiLibraryItem[]> {
    const { data, error } = await this.#client.rpc('ai_library_page', {
      before_at: options?.before !== undefined ? new Date(options.before).toISOString() : null,
      page_size: Math.min(Math.max(options?.limit ?? 60, 1), 100),
    });
    if (error) throw error;
    const rows = (data ?? []) as Database['public']['Functions']['ai_library_page']['Returns'];

    // Signed the same way, and through the same cache, as a thread's photos and files.
    const photoPaths = [...new Set(rows.flatMap((r) => (r.kind === 'photo' && r.photo_path ? [r.photo_path] : [])))];
    const filePaths = [...new Set(rows.flatMap((r) => (r.kind === 'document' && r.file_path ? [r.file_path] : [])))];
    const [photoUrls, fileUrls] = await Promise.all([
      this.#signStoragePaths(PHOTO_BUCKET, photoPaths).catch(() => new Map<string, string>()),
      this.#signStoragePaths(DOCUMENT_BUCKET, filePaths).catch(() => new Map<string, string>()),
    ]);

    return rows.flatMap((row): AiLibraryItem[] => {
      const createdAt = parseTimestamp(row.created_at);
      if (row.kind === 'photo' && row.photo_path) {
        const url = photoUrls.get(row.photo_path);
        return [
          {
            messageId: row.message_id,
            conversationId: row.conversation_id,
            kind: row.sender_id === PINGO_AI_USER_ID ? 'image' : 'photo',
            path: row.photo_path,
            ...(url ? { url } : {}),
            createdAt,
          },
        ];
      }
      if (row.kind === 'document' && row.file_path) {
        const url = fileUrls.get(row.file_path);
        return [
          {
            messageId: row.message_id,
            conversationId: row.conversation_id,
            kind: 'file',
            path: row.file_path,
            ...(url ? { url } : {}),
            ...(row.file_name ? { name: row.file_name } : {}),
            ...(row.file_mime ? { mime: row.file_mime } : {}),
            ...(row.file_size ? { size: Number(row.file_size) } : {}),
            createdAt,
          },
        ];
      }
      return [];
    });
  }

  async markConversationRead(conversationId: ConversationId): Promise<void> {
    /*
     * With receipts off, reading is this device's business and nobody else's.
     *
     * The cursor is held locally instead - which clears the badge here without
     * telling the sender anything - and published the moment a reply is sent,
     * because a reply says it louder than a tick does. See `read-cursor.ts`.
     */
    if (!readReceiptsOn()) {
      holdRead(conversationId);
      this.#publishRead(conversationId);
      return;
    }

    // Seen at once for whoever has the thread open; the database write below is paced.
    this.#presenceHub.sendRead(conversationId, this.#known.get(conversationId)?.lastMessage?.createdAt);

    /*
     * Through the function rather than straight at the column.
     *
     * The cursor and its history have to move together - a client that updated
     * `last_read_at` on its own would leave no record of *when* it caught up,
     * and the message-info screen would have nothing to show. Doing both in one
     * `security definer` call also means the cursor cannot be set to a time the
     * caller did not earn.
     *
     * Coalesced, because the caller fires on every new bottom message: an
     * active thread would otherwise write once per incoming message, and each
     * write echoes over Realtime to every member's `conversation_members`
     * subscription. The first mark in a quiet spell goes immediately (opening a
     * thread still reads at once); marks arriving within the window fold into
     * one trailing write. The badge clears locally either way - see
     * `#publishRead` below - so nobody watches this delay.
     */
    const now = Date.now();
    const since = now - (this.#lastMarkAt.get(conversationId) ?? 0);
    if (since >= READ_MARK_MIN_GAP_MS) {
      this.#lastMarkAt.set(conversationId, now);
      recordMetric('readMarksSent');
      const pending = this.#markPending.get(conversationId);
      if (pending) {
        clearTimeout(pending);
        this.#markPending.delete(conversationId);
      }
      await this.#client.rpc('mark_conversation_read', { conv: conversationId });
    } else if (!this.#markPending.has(conversationId)) {
      recordMetric('readMarksCoalesced');
      this.#markPending.set(
        conversationId,
        setTimeout(
          () => {
            this.#markPending.delete(conversationId);
            this.#lastMarkAt.set(conversationId, Date.now());
            // Fire-and-forget: a trailing mark that fails leaves the cursor
            // for the next open, which re-marks anyway.
            void (async () => {
              try {
                await this.#client.rpc('mark_conversation_read', { conv: conversationId });
              } catch {
                // Nothing to tell the reader; the badge already cleared locally.
              }
            })();
          },
          READ_MARK_MIN_GAP_MS - since,
        ),
      );
    }
    releaseRead(conversationId);

    this.#publishRead(conversationId);
  }

  /**
   * The badge going to zero, which is all that reading changes on the list.
   *
   * ## Why this is not a refetch
   *
   * Both branches above used to call `getConversation` - nine queries - and
   * this is the most frequently called thing in the app: opening a thread marks
   * it read, and so does every message that arrives while it is open. Measured
   * on 2026-08-22, after the receipts, send and update paths had already been
   * patched: `mark_conversation_read` ran 5,619 times in a day, and rebuilds
   * were still running at seven per message with the assistant completely idle.
   * This was the rest of it.
   *
   * Nothing else about a conversation changes when you read it. The title, the
   * roster, the wallpaper and the streaks are all exactly what they were.
   */
  #publishRead(conversationId: ConversationId): void {
    const known = this.#known.get(conversationId);
    if (!known) {
      // Never listed on this device - the one case that needs the real read.
      void this.getConversation(conversationId)
        .then((conversation) => {
          if (conversation) this.#emit({ type: 'conversation:updated', conversation });
        })
        .catch(() => undefined);
      return;
    }

    // Already zero: emitting again would be a render for no change.
    if (known.unreadCount === 0) return;

    const next: Conversation = { ...known, unreadCount: 0 };
    this.#known.set(conversationId, next);
    this.#emit({ type: 'conversation:updated', conversation: next });
  }

  // -- groups ---------------------------------------------------------------
  //
  // Every one of these is an RPC rather than a table write, and for one reason:
  // each has a condition attached, and a condition about `conversation_members`
  // expressed as a policy *on* `conversation_members` is the recursion this
  // schema already hit once. The rules live in `security definer` functions;
  // the table stays readable and, apart from your own personal state, not
  // writable at all.

  async createGroup(input: {
    title: string;
    memberIds: UserId[];
    avatarUrl?: string;
  }): Promise<ConversationId> {
    const { data, error } = await this.#client.rpc('create_group', {
      title: input.title,
      member_ids: input.memberIds,
      avatar_url: input.avatarUrl ?? null,
    });
    if (error) throw groupError(error);

    const conversation = await this.getConversation(data as string);
    if (conversation) this.#emit({ type: 'conversation:updated', conversation });
    return data as string;
  }

  async addGroupMembers(conversationId: ConversationId, memberIds: UserId[]): Promise<void> {
    const { error } = await this.#client.rpc('add_group_members', {
      conv: conversationId,
      member_ids: memberIds,
    });
    if (error) throw groupError(error);
    await this.#announce(conversationId);
  }

  async removeGroupMember(conversationId: ConversationId, userId: UserId): Promise<void> {
    const { error } = await this.#client.rpc('remove_group_member', {
      conv: conversationId,
      target: userId,
    });
    if (error) throw groupError(error);
    await this.#announce(conversationId);
  }

  async leaveGroup(conversationId: ConversationId): Promise<void> {
    const { error } = await this.#client.rpc('leave_group', { conv: conversationId });
    if (error) throw groupError(error);
    // Not `#announce`: the row is gone from this person's list entirely, and
    // re-reading it would hand back nothing and leave the old one on screen.
    this.#emit({ type: 'conversation:removed', conversationId });
  }

  async setGroupAdmin(
    conversationId: ConversationId,
    userId: UserId,
    admin: boolean,
  ): Promise<void> {
    const { error } = await this.#client.rpc('set_group_admin', {
      conv: conversationId,
      target: userId,
      make_admin: admin,
    });
    if (error) throw groupError(error);
    await this.#announce(conversationId);
  }

  /**
   * Adds or removes PINGO AI from a group.
   *
   * A membership change, not a setting - see `set_group_ai`. `#announce`
   * re-reads the conversation so `participantIds` is right immediately, which
   * matters more than usual here: that list is what `sendMessage` consults
   * before deciding a message may go in plaintext, and a stale copy would keep
   * sending one to an assistant that had just been removed.
   */
  async setGroupAi(conversationId: ConversationId, enabled: boolean): Promise<void> {
    const { error } = await this.#client.rpc('set_group_ai', {
      conv: conversationId,
      enabled,
    });
    if (error) throw groupError(error);
    if (enabled) this.#rememberAiPerson('PINGO AI');
    await this.#announce(conversationId);
  }

  async updateGroup(
    conversationId: ConversationId,
    changes: {
      title: string;
      description?: string;
      avatarUrl?: string;
      coverUrl?: string;
      clearAvatar?: boolean;
      clearCover?: boolean;
    },
  ): Promise<void> {
    const { error } = await this.#client.rpc('update_group', {
      conv: conversationId,
      title: changes.title,
      avatar_url: changes.avatarUrl ?? null,
      description: changes.description ?? null,
      cover_url: changes.coverUrl ?? null,
      clear_avatar: Boolean(changes.clearAvatar),
      clear_cover: Boolean(changes.clearCover),
    });
    if (error) throw groupError(error);
    await this.#announce(conversationId);
  }

  async setGroupWallpaper(
    conversationId: ConversationId,
    wallpaperId: string,
    photoUrl?: string,
  ): Promise<void> {
    const { error } = await this.#client.rpc('set_group_wallpaper', {
      conv: conversationId,
      wallpaper_id: wallpaperId,
      wallpaper_photo_url: photoUrl ?? null,
    });
    if (error) throw groupError(error);
    await this.#announce(conversationId);
  }

  /**
   * Turns the conversation's timer on, changes it, or turns it off.
   *
   * `undefined` is off. The server validates membership and the range, posts the
   * system notice, and refuses to stamp anything retroactively - so this is a
   * decision about what gets said next, not a way to clear a thread.
   */
  async setDisappearing(
    conversationId: ConversationId,
    seconds: number | undefined,
  ): Promise<void> {
    const { error } = await this.#client.rpc('set_disappearing', {
      conv: conversationId,
      seconds: seconds ?? null,
    });
    if (error) throw error;
    await this.#announce(conversationId);
  }

  async groupInviteCode(conversationId: ConversationId): Promise<string> {
    const { data, error } = await this.#client.rpc('group_invite_code', {
      conv: conversationId,
    });
    if (error) throw groupError(error);
    return data as string;
  }

  async revokeGroupInvite(conversationId: ConversationId): Promise<void> {
    const { error } = await this.#client.rpc('revoke_group_invite', {
      conv: conversationId,
    });
    if (error) throw groupError(error);
  }

  async previewGroupInvite(code: string) {
    const { data } = await this.#client.rpc('preview_group_invite', { invite_code: code });
    const row = (data ?? [])[0] as
      | { conversation_id: string; title: string | null; avatar_url: string | null; member_count: number }
      | undefined;
    if (!row) return undefined;

    return {
      conversationId: row.conversation_id,
      title: row.title ?? 'Group',
      memberCount: row.member_count,
      ...(row.avatar_url ? { avatarUrl: row.avatar_url } : {}),
    };
  }

  async joinGroupWithCode(code: string): Promise<ConversationId> {
    const { data, error } = await this.#client.rpc('join_group_with_code', {
      invite_code: code,
    });
    if (error) throw groupError(error);

    const conversation = await this.getConversation(data as string);
    if (conversation) this.#emit({ type: 'conversation:updated', conversation });
    return data as string;
  }

  /**
   * Re-reads a group and tells the app.
   *
   * A roster change is not a message, so nothing on the socket announces it  - 
   * without this, promoting somebody leaves the screen you did it from showing
   * the roles as they were.
   */
  /**
   * Sends everything queued, oldest first, and tells the app what went.
   *
   * Each message is re-emitted on success so the bubble that has been sitting
   * at 'sending' since a tunnel becomes a real message with the server's own
   * id and timestamp - otherwise the thread would hold a ghost that never
   * resolves and a duplicate would arrive beside it over realtime.
   */
  /** The outbox pass in flight, so a reconnect and a retry never send one entry twice. */
  #flushing: Promise<void> | undefined;
  #retryTimer: ReturnType<typeof setTimeout> | undefined;
  #retryDelay = RETRY_FIRST_MS;

  /*
   * Resend on a timer while anything is queued.
   *
   * The outbox drained only when the socket came back. On an unstable line the
   * socket often stays up while one request drops, so nothing ever came back:
   * measured 2026-09-14, a send whose request failed stayed `sending` for as
   * long as it was watched, with the connection `connected` throughout. Backs
   * off to half a minute, and stops as soon as the queue is empty.
   */
  #scheduleRetry(): void {
    if (this.#retryTimer) return;
    this.#retryTimer = setTimeout(() => {
      this.#retryTimer = undefined;
      void this.#flushOutbox()
        .then(() => pending())
        .then((left) => {
          if (left.length === 0) {
            this.#retryDelay = RETRY_FIRST_MS;
            return;
          }
          this.#retryDelay = Math.min(this.#retryDelay * 2, RETRY_MAX_MS);
          this.#scheduleRetry();
        })
        .catch(() => undefined);
    }, this.#retryDelay);
  }

  #flushOutbox(): Promise<void> {
    this.#flushing ??= this.#drainOutbox().finally(() => {
      this.#flushing = undefined;
    });
    return this.#flushing;
  }

  async #drainOutbox(): Promise<void> {
    await flush(async (draft, id) => {
      // Same id, so the bubble that has been sitting at `sending` becomes the
      // real message rather than being joined by a copy of itself.
      await this.#sendNow(draft, id);
    });
  }

  /**
   * Whether a conversation row changed only in when its last message was.
   *
   * `messages_touch_conversation` bumps `last_message_at` on every message
   * insert, so every message in every chat reached each member's socket twice:
   * once as the message, which `#bumpConversation` already applies to the list
   * row, and once as this row - which re-read the whole conversation. Measured
   * on 2026-09-14: eight full rebuilds (six requests each, `conversation_previews`
   * among them) for one message sent, and bursts every few seconds while idle.
   *
   * A rename, a picture, a wallpaper or a disappearing timer changes another
   * column, and is still re-read. So is a row this device has not seen yet.
   */
  #onlyActivityMoved(row: ConversationRow): boolean {
    const previous = this.#conversationRows.get(row.id);
    this.#conversationRows.set(row.id, row);
    if (!previous || !this.#known.has(row.id)) return false;
    return (Object.keys(row) as (keyof ConversationRow)[]).every(
      (key) =>
        key === 'last_message_at' || JSON.stringify(row[key]) === JSON.stringify(previous[key]),
    );
  }

  async #announce(conversationId: ConversationId): Promise<void> {
    /*
     * Fetched first, checked second.
     *
     * `getConversation` hydrates, and hydrating reads `has_messages` fresh from
     * the server - so by the time the check below runs it reflects this
     * moment's truth rather than whatever the last full load believed. A
     * referral creating a thread is announced to both members' sockets while
     * the thread is still empty; this is where that announcement stops.
     *
     * Deliberately not the rule for every emit: `startDirectConversation` and
     * `ensureAiConversation` announce their result themselves, unfiltered,
     * because they answer a tap that is on its way into the thread. The list
     * may hold such a chat until its next rebuild - which is the same session
     * the user opened it in, and the first message makes it permanent.
     */
    const conversation = await this.getConversation(conversationId);
    if (this.#silentDirect.has(conversationId)) return;
    if (conversation) this.#emit({ type: 'conversation:updated', conversation });
  }

  /**
   * Everyone else's read cursor, newest state.
   *
   * Excludes me, so the thread never has to filter it and can never draw a
   * second tick because of its own reading.
   */
  async listReceipts(conversationId: ConversationId): Promise<ReadReceipt[]> {
    const me = await this.#userId();

    const { data } = await this.#client
      .from('conversation_members')
      .select('*')
      .eq('conversation_id', conversationId);

    return (data ?? [])
      .filter((row) => row.user_id !== me)
      .map((row) => ({
        userId: row.user_id,
        readAt: Date.parse(row.last_read_at),
        ...(row.last_delivered_at ? { deliveredAt: Date.parse(row.last_delivered_at) } : {}),
      }));
  }

  async messageReceipts(messageId: MessageId): Promise<MessageReceipt[]> {
    const { data } = await this.#client.rpc('message_receipts', { msg: messageId });
    const rows = (data ?? []) as { user_id: string; read_at: string | null }[];

    // The names come from the same cache the thread already filled, so opening
    // message info costs one round trip rather than one per reader.
    await this.#loadPeople(rows.map((row) => row.user_id));

    return rows.map((row) => ({
      userId: row.user_id,
      ...(row.read_at ? { readAt: Date.parse(row.read_at) } : {}),
    }));
  }

  /** Not persisted - typing needs a realtime presence channel, not a table. */
  async setTyping(conversationId: ConversationId, typing: boolean): Promise<void> {
    await this.#presenceHub.setTyping(conversationId, typing);
  }

  /**
   * Announces that this user is holding the microphone.
   *
   * The same channel and the same expiry as typing, because it is the same kind
   * of fact: true for seconds, wrong forever after. A recorder that dies
   * mid-note never sends the stopping signal, and the sweeper is what takes the
   * indicator down rather than a promise that the sender will behave.
   */
  async setRecording(conversationId: ConversationId, recording: boolean): Promise<void> {
    await this.#presenceHub.setTyping(conversationId, recording, 'recording');
  }

  /** Strokes as they are drawn, over the thread's own realtime channel. */
  liveDraw(conversationId: ConversationId): LiveDrawLink {
    return this.#presenceHub.liveDraw(conversationId);
  }

  /** Somebody has the sketch pad open over this thread: the other side sees "is drawing". */
  async setSketching(conversationId: ConversationId, sketching: boolean): Promise<void> {
    await this.#presenceHub.setTyping(conversationId, sketching, 'sketching');
  }

  /**
   * Optimistic, then confirmed. docs/13 § 8.
   *
   * The client already knows whether the tap is an add, a swap or a remove, so
   * the cache is updated and emitted before the request leaves. The realtime
   * echo confirms rather than informs, and no read follows either one.
   *
   * On failure the cache is restored to what it was and the error is rethrown,
   * so the bar can put back the previous state rather than showing one the
   * server never accepted.
   */
  async toggleReaction(messageId: MessageId, emoji: string): Promise<Message> {
    const me = await this.#userId();
    const base = await this.#messageRow(messageId);

    const before = this.#mine(messageId, me);
    // Tapping what you already have removes it; anything else replaces it.
    const after = before === emoji ? undefined : emoji;

    const revision = ++this.#revision;
    this.#pending.set(messageId, { revision, emoji: after });

    this.#applyLocal(messageId, me, after);
    this.#emitFromCache(messageId, base);

    const { error } = await this.#client.rpc('toggle_reaction', {
      target: messageId,
      symbol: emoji,
    });

    if (error) {
      // Only roll back if nothing newer has been asked for since.
      if (this.#pending.get(messageId)?.revision === revision) {
        this.#pending.delete(messageId);
        this.#applyLocal(messageId, me, before);
        this.#emitFromCache(messageId, base);
      }
      throw error;
    }

    return { ...base, reactions: this.#reactions.get(messageId) ?? [] };
  }

  /** The row only - reactions come from the cache, never from a re-read. */
  async #messageRow(messageId: MessageId): Promise<Message> {
    const { data, error } = await this.#client
      .from('messages')
      .select('*')
      .eq('id', messageId)
      .maybeSingle();

    if (error) throw error;
    if (!data) throw new Error(`No message ${messageId}`);
    await openRow(data);
    return toMessage(data, undefined);
  }

  // -- message actions ------------------------------------------------------

  /*
   * Every one of these delegates the *rule* to the database. Who may edit, who
   * may delete for everyone, who may pin - all of it is enforced there, so a
   * client that gets it wrong is refused rather than obeyed.
   */

  /**
   * Edits go in as plain text, like sends (see `sendMessage`).
   *
   * The four-argument `edit_message` clears `encryption` and the envelope with
   * the new body, so editing a message sealed before the normal/private split
   * turns it into a plain one rather than leaving an envelope that no longer
   * describes its body - which would put the placeholder over the edit.
   */
  async editMessage(messageId: MessageId, body: string): Promise<void> {
    const trimmed = body.trim();
    if (!trimmed) throw new Error('Message cannot be empty.');

    // Only for the fallback event below, if the re-read after the edit fails.
    const { data, error } = await this.#client
      .from('messages')
      .select('conversation_id')
      .eq('id', messageId)
      .maybeSingle();

    if (error) throw new Error(error.message || 'Could not load the message.');
    if (!data) throw new Error('That message is no longer available.');

    const { error: editError } = await this.#client.rpc('edit_message', {
      target: messageId,
      new_body: trimmed,
      new_encryption: null,
      new_envelope: null,
    });
    if (editError) throw new Error(editError.message || 'Could not save the edit.');

    /*
     * Prefer a fresh row, but never fail the whole edit because the re-read
     * hiccuped - the RPC already committed. Emit a minimal update so the
     * bubble still refreshes.
     */
    try {
      this.#emit({ type: 'message:updated', message: await this.#messageRow(messageId) });
    } catch {
      this.#emit({
        type: 'message:updated',
        message: {
          id: messageId,
          conversationId: data.conversation_id,
          authorId: await this.#userId(),
          body: trimmed,
          createdAt: Date.now(),
          status: 'sent',
          attachments: [],
          reactions: [],
          editedAt: Date.now(),
        },
      });
    }
  }

  async deleteMessage(messageId: MessageId, forEveryone: boolean, known?: Message): Promise<void> {
    /*
     * Shown as deleted first, asked of the server second.
     *
     * Deleting for everyone used to wait for the call, then for a second read of
     * the row, before anything on screen changed: two round trips for a tap.
     * With the message in hand the tombstone goes up at once, and if the server
     * refuses it comes back with the reason. The server still owns the rule.
     */
    const tombstone: Message | undefined =
      forEveryone && known
        ? { ...known, body: '', attachments: [], reactions: [], deleted: true, deletedAt: Date.now() }
        : undefined;
    if (tombstone) this.#emit({ type: 'message:updated', message: tombstone });

    const { error } = await this.#client.rpc('delete_message', {
      target: messageId,
      for_everyone: forEveryone,
    });

    /*
     * The call reports failure in `error`; it does not throw. This used to be
     * dropped, so a refusal looked like success and the thread never changed.
     */
    if (error) {
      if (known && tombstone) this.#emit({ type: 'message:updated', message: known });
      throw new Error(error.message);
    }

    /*
     * Two different outcomes, so two different events.
     *
     * For everyone, the row is still there with an empty body and a
     * `deleted_at`, which every reader renders as a tombstone. For me, the row
     * is untouched and a `hidden_messages` entry says I should not see it - a
     * `message:updated` carrying the unchanged row would leave it on screen,
     * which is how this quietly did nothing before.
     */
    if (forEveryone) {
      // Settled behind the tap. If this read fails the delete still happened, so it must not
      // turn the tap into an error; the tombstone above stands, or the next refresh shows it.
      const settle = (message: Message) => this.#emit({ type: 'message:updated', message });
      if (tombstone) void this.#messageRow(messageId).then(settle, () => undefined);
      else settle(await this.#messageRow(messageId));
    } else {
      this.#hidden.add(messageId);
      this.#emit({ type: 'message:removed', messageId });
    }
  }

  async toggleStar(messageId: MessageId): Promise<boolean> {
    const me = await this.#userId();
    const { data } = await this.#client
      .from('starred_messages')
      .select('message_id')
      .eq('message_id', messageId)
      .eq('user_id', me)
      .maybeSingle();

    if (data) {
      await this.#client
        .from('starred_messages')
        .delete()
        .eq('message_id', messageId)
        .eq('user_id', me);
      return false;
    }

    await this.#client
      .from('starred_messages')
      .insert({ message_id: messageId, user_id: me });
    return true;
  }

  async togglePin(messageId: MessageId): Promise<boolean> {
    const me = await this.#userId();
    const { data: existing } = await this.#client
      .from('pinned_messages')
      .select('message_id')
      .eq('message_id', messageId)
      .maybeSingle();

    if (existing) {
      await this.#client.from('pinned_messages').delete().eq('message_id', messageId);
      return false;
    }

    // The conversation comes from the message rather than the caller, so a pin
    // cannot be filed against a thread the message is not in.
    const { data: row } = await this.#client
      .from('messages')
      .select('conversation_id')
      .eq('id', messageId)
      .maybeSingle();
    if (!row) return false;

    await this.#client.from('pinned_messages').insert({
      message_id: messageId,
      conversation_id: row.conversation_id,
      pinned_by: me,
    });
    return true;
  }

  async remindAboutMessage(messageId: MessageId, at: number): Promise<void> {
    const me = await this.#userId();
    await this.#client.from('message_reminders').insert({
      message_id: messageId,
      user_id: me,
      remind_at: new Date(at).toISOString(),
    });
  }

  async reportMessage(messageId: MessageId): Promise<void> {
    const me = await this.#userId();
    // Duplicates are a unique-constraint violation, and re-reporting is not an
    // error worth showing anyone - it means the same thing as reporting once.
    await this.#client
      .from('message_reports')
      .insert({ message_id: messageId, reporter_id: me });
  }

  // -- people --------------------------------------------------------------

  async getUser(id: UserId): Promise<User | undefined> {
    const cached = this.#people.get(id);
    if (cached) return cached;

    const [{ data }, lastSeen] = await Promise.all([
      this.#client.from('profiles').select('*').eq('id', id).maybeSingle(),
      this.#lastSeenFor([id]),
    ]);
    if (!data) return undefined;

    const user = toUser(data, lastSeen.get(id), this.#statusById.get(id), this.#customSeenById.get(id));
    this.#people.set(id, user);
    return user;
  }

  /** Everyone else on PINGO. Contact matching needs a device, not a browser. */
  async listContacts(): Promise<User[]> {
    /*
     * The hundred newest accounts, and not once per resume.
     *
     * This is the widest read in the app and the least urgent: it answers "who
     * else exists" for search, the people picker and name lookups, and the
     * answer changes when somebody signs up. `load()` ran it on every resume
     * alongside the conversation list, which is a hundred rows to learn that
     * nobody had joined in the last forty seconds.
     *
     * People who matter to what is on screen do not come from here - the
     * members of a conversation are loaded with it, by id, in `#loadPeople`.
     * This is the long tail, and five minutes of it is not stale in any way
     * anybody can see.
     */
    const cached = this.#contacts;
    if (cached && Date.now() - cached.at < CONTACTS_TTL_MS) return cached.work;

    const work = this.#listContactsOnce();
    this.#contacts = { at: Date.now(), work };
    void work.catch(() => {
      // A failure must not be cached as the answer for the next five minutes.
      if (this.#contacts?.work === work) this.#contacts = undefined;
    });
    return work;
  }

  async #listContactsOnce(): Promise<User[]> {
    const me = await this.#userId();
    const { data, error } = await this.#client
      .from('profiles')
      .select(USER_COLUMNS)
      .neq('id', me)
      .order('created_at', { ascending: false })
      .limit(100);

    // Not an empty roster: see `getCurrentUser`. The failure is not cached either (above).
    if (error) throw error;

    /*
     * Called with an explicit row, never passed straight to `.map`.
     *
     * `.map(toUser)` hands the callback (value, index, array), so the moment
     * `toUser` grew a second parameter the array index started arriving as
     * `lastSeenAt` - and the first contact in the list reported "last seen
     * Jan 1", the epoch, rendered with total confidence.
     */
    const rows = data ?? [];
    const lastSeen = await this.#lastSeenFor(rows.map((row) => row.id));
    /*
     * The socket's word wins here too.
     *
     * This is the list the provider hands every screen as `users`, and it was
     * writing `offline` for everybody from `last_seen_at` - so whoever was
     * actually connected went grey the moment contacts loaded or reloaded, and
     * stayed grey until their next presence event. Which side saw whom online
     * came down to timing, which is why it worked one way and not the other.
     *
     * The same overlay as the conversation roster. Both sites rebuild people
     * from the database; neither may claim to know who is connected.
     */
    const users = rows.map((row) => {
      const user = toUser(row, lastSeen.get(row.id), this.#statusById.get(row.id), this.#customSeenById.get(row.id));
      const live = this.#statusById.has(row.id) ? undefined : this.#livePresence.get(row.id);
      return live ? { ...user, presence: live } : user;
    });
    for (const user of users) this.#people.set(user.id, user);
    return users;
  }

  // -- not yet backed by schema -------------------------------------------

  /**
   * Every call, newest first, across every conversation this user is in.
   *
   * Reads the same rows the threads render. RLS on  already limits
   * this to conversations they belong to, so there is no second visibility rule
   * to keep in step with the first.
   */
  /*
   * Egress, measured 2026-09-29: this was `select('*')`, and `*` carries each
   * row's `envelope` - a wrapped key per device, ~3 KB a row - for a list
   * that reads four small columns. A hundred rows a call, and the Calls
   * screen, the daily missions and the Journey badges all called it on every
   * render that touched them: 3,252 times in a day, the largest single cost
   * on the project. Now the four columns, and one answer shared for a minute.
   */
  #callsRead: { at: number; work: Promise<CallRecord[]> } | undefined;

  async listCalls(): Promise<CallRecord[]> {
    const held = this.#callsRead;
    if (held && Date.now() - held.at < 60_000) return held.work;
    const work = this.#readCalls();
    this.#callsRead = { at: Date.now(), work };
    void work.catch(() => {
      if (this.#callsRead?.work === work) this.#callsRead = undefined;
    });
    return work;
  }

  async #readCalls(): Promise<CallRecord[]> {
    const me = await this.#userId();

    const { data, error } = await this.#client
      .from('messages')
      .select('id, sender_id, created_at, meta')
      .eq('kind', 'call')
      .order('created_at', { ascending: false })
      .limit(100);
    if (error) throw error;

    return (data ?? []).flatMap((row) => {
      const meta = row.meta as unknown as Message['call'];
      if (!meta) return [];

      // A room has no single other party, and that is how it is recognised -
      // see `callRecordFrom`, which the history screen and this share.
      return [callRecordFrom(row, meta, me)];
    });
  }

  async logCall(entry: {
    conversationId: string;
    calleeId?: string;
    callKind: 'voice' | 'video';
    outcome: CallOutcome;
    durationSeconds: number;
    callId?: string;
  }): Promise<Message> {
    // A new call is history the minute-old list does not have.
    this.#callsRead = undefined;
    /*
     * Sent as an ordinary message, so it lands in the thread, reaches the other
     * end over realtime, and updates the conversation list - all the machinery
     * a call log needs already exists for messages.
     */
    return this.sendMessage({
      conversationId: entry.conversationId,
      body: '',
      call: {
        callKind: entry.callKind,
        outcome: entry.outcome,
        durationSeconds: entry.durationSeconds,
        ...(entry.calleeId ? { calleeId: entry.calleeId } : {}),
        ...(entry.callId ? { callId: entry.callId } : {}),
      },
    });
  }

  /**
   * Turns a live group-call entry into history.
   *
   * The same row, edited. A second message would put two calls in the thread
   * for one, and the first would go on offering to join a room that emptied an
   * hour ago - which is worse than no entry at all, because it is an invitation
   * that leads nowhere.
   *
   * `meta` is rewritten whole rather than merged: it is this client's own
   * shape, written by `logCall` moments earlier, so there is nothing of anybody
   * else's in it to preserve. Dropping `callId` is what ends the offer.
   */
  async endCallLog(
    messageId: string,
    entry: { outcome: CallOutcome; durationSeconds: number },
  ): Promise<void> {
    /*
     * Both halves are checked, and that is the whole point of this function.
     *
     * PostgREST answers a refusal with `{ data: null, error }` rather than a
     * rejection, so reading only `data` made every failure here look like a
     * success. Nothing in the app sweeps a stale entry - not the client, not a
     * cron - so a swallowed failure leaves `callId` on the row for good, and
     * `isLiveCall` keeps offering everyone in the thread a way into a room that
     * emptied. Failing loudly is what lets the caller try again.
     *
     * The read matters as much as the write: an unnoticed failure there turns
     * `before` into `{}`, which quietly rewrites a video call as a voice one and
     * drops `calleeId`.
     */
    const { data, error: readError } = await this.#client
      .from('messages')
      .select('meta')
      .eq('id', messageId)
      .maybeSingle();

    if (readError) throw readError;

    const before = (data?.meta ?? {}) as Record<string, unknown>;

    const { error } = await this.#client
      .from('messages')
      .update({
        meta: {
          callKind: before['callKind'] ?? 'voice',
          outcome: entry.outcome,
          durationSeconds: entry.durationSeconds,
          ...(before['calleeId'] ? { calleeId: before['calleeId'] } : {}),
        },
      })
      .eq('id', messageId);

    if (error) throw error;
  }

  /** No gallery table. */
  async listGallery(): Promise<GalleryItem[]> {
    return [];
  }

  /** No moments table. */
  async listMoments(): Promise<Moment[]> {
    return [];
  }

  /**
   * The feed, with actor names resolved.
   *
   * Titles are built here rather than stored, so a renamed user is not stuck
   * with their old name in every notification they ever caused. The row keeps
   * ids; the words are assembled at read time.
   *
   * ## Kept on the device, because it was the last screen that wasn't
   *
   * This was the one remaining feed that went blank without a connection: the
   * query failed, `[]` came back, and the screen said there was nothing rather
   * than that it could not ask. What is stored is the assembled list, names and
   * all - the words are cheap to rebuild but the ids they were built from are
   * not, and a cached feed that has to make three more queries to be readable
   * is not a cached feed.
   *
   * Keyed by account. There is one database per device and two accounts on one
   * phone is ordinary here, so an unkeyed feed would show the other person
   * theirs.
   */
  async listNotifications(): Promise<AppNotification[]> {
    const me = await this.#userId();
    const key = `notifications:${me}`;

    /*
     * Activity, not chats. A message has its own home - the chat, with its
     * unread count and the phone's notification - and listing every message
     * here too was a second inbox nobody read. Mentions stay: being tagged
     * is something happening to you, like a like or a follow.
     */
    const { data, error } = await this.#client
      .from('notifications')
      .select('*')
      .not('kind', 'in', '(message,voice,snap,ai)')
      .order('created_at', { ascending: false })
      .limit(50);

    if (error) {
      return (await openRecord<AppNotification[]>(await localGet<unknown>(STORE.meta, key))) ?? [];
    }

    const rows = data ?? [];
    const actorIds = [...new Set(rows.map((r) => r.actor_id).filter(Boolean))] as string[];

    // One lookup for every actor in the page, not one per row.
    const names = new Map<string, string>();
    if (actorIds.length > 0) {
      const { data: people } = await this.#client
        .from('profiles')
        .select('id, display_name, ghost_look')
        .in('id', actorIds);
      for (const person of people ?? []) names.set(person.id, ghostRow({ ...person, avatar_url: null }).display_name);
    }

    const feed = rows.map((row) => {
      const who = (row.actor_id && names.get(row.actor_id)) || 'Someone';
      /*
       * The column still says `snap`; the product says Ping.
       *
       * Renamed on the way out rather than in the database. A migration over
       * live notification rows buys nothing a reader would notice, and the one
       * thing it could do is fail halfway.
       */
      const kind = row.kind === 'snap' ? ('ping' as const) : row.kind;
      const copy = NOTIFICATION_COPY[kind] ?? { title: who, body: 'Something happened.' };

      /*
       * The one kind with nobody behind it.
       *
       * Every other row is somebody doing something to you, so the title is
       * their name and the body finishes the sentence. A device signing in has
       * no actor - and `subject_id` is a device id, not a conversation, so
       * passing it on would give the row a tap that opens nothing.
       */
      const fromPingo = kind === 'new_device';

      return {
        id: row.id,
        kind,
        title: fromPingo ? 'PINGO' : who,
        body: copy.body,
        createdAt: Date.parse(row.created_at),
        read: row.read_at !== null,
        ...(row.subject_id && !fromPingo ? { conversationId: row.subject_id } : {}),
        ...(row.actor_id ? { actorId: row.actor_id } : {}),
      } satisfies AppNotification;
    });

    // Sealed like every other record on disk. Not awaited: the screen has its
    // answer and the copy is for next time.
    void sealRecord(feed).then((sealed) => localSet(STORE.meta, key, sealed));
    return feed;
  }

  async markNotificationRead(id: string): Promise<void> {
    await this.#client
      .from('notifications')
      .update({ read_at: new Date().toISOString() })
      .eq('id', id);
  }

  async unreadNotifications(): Promise<number> {
    const { data, error } = await this.#client.rpc('unread_notifications');
    if (!error) return data ?? 0;

    /*
     * Offline, the badge is counted from the stored feed instead of dropped.
     *
     * Zero used to be returned on any failure, on the grounds that a badge
     * showing a number it cannot justify is worse than no badge. It can justify
     * this one: it is the same list the screen will open to, counted the same
     * way. What it cannot do is see anything that arrived since, so this is a
     * floor rather than a guess, and the next successful call replaces it.
     */
    const me = await this.#userId().catch(() => undefined);
    if (!me) return 0;
    const cached = await openRecord<AppNotification[]>(
      await localGet<unknown>(STORE.meta, `notifications:${me}`),
    );
    return cached?.filter((item) => !item.read).length ?? 0;
  }

  async markAllNotificationsRead(): Promise<void> {
    await this.#client.rpc('mark_notifications_read');
  }

  // -- search --------------------------------------------------------------

  async search(query: string): Promise<SearchResult[]> {
    const term = query.trim().replace(/^@/u, '');
    if (term.length === 0) return [];

    const me = await this.#userId();
    const lowered = term.toLowerCase();
    const uuid =
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(term);

    // The feedback bot is a name on the operator's chat, not somebody to find and message.
    const peopleQuery = this.#client.from('profiles').select(USER_COLUMNS).neq('id', me).neq('id', PINGO_FEEDBACK_USER_ID);
    const [{ data: people }, conversations] = await Promise.all([
      uuid
        ? peopleQuery.eq('id', term).limit(1)
        : peopleQuery
            .or(`username.ilike.%${term}%,display_name.ilike.%${term}%`)
            .limit(10),
      this.listConversations(),
    ]);

    const results: SearchResult[] = (people ?? []).map((row) => ({
      kind: 'user' as const,
      user: toUser(row),
    }));

    for (const conversation of conversations) {
      const titleHit = conversation.title.toLowerCase().includes(lowered);
      const idHit = conversation.id.toLowerCase().includes(lowered);
      const memberHit = conversation.participantIds.some((id) =>
        id.toLowerCase().includes(lowered),
      );
      if (titleHit || idHit || memberHit) {
        results.push({ kind: 'conversation', conversation });
      }
    }

    return results;
  }

  // -- live ----------------------------------------------------------------

  subscribe(listener: (event: ChatEvent) => void): Unsubscribe {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  connectionState(): ConnectionState {
    return this.#connection;
  }

  /** Called by `ChatProvider` when the tree unmounts. */
  dispose(): void {
    this.#listeners.clear();
    this.#authWatcher?.unsubscribe();
    this.#closeChannel();
  }

  // -- beyond the interface ------------------------------------------------

  /**
   * Opens (or reuses) a direct conversation with someone.
   *
   * Not on `ChatService` yet - starting a conversation is a Phase 3 screen that
   * does not exist. It is here because the RPC does, and because the first
   * thing anyone will want to do with this service is talk to somebody.
   */
  async startDirectConversation(otherUserId: UserId): Promise<ConversationId> {
    const { data, error } = await this.#client.rpc('start_direct_conversation', {
      other_user: otherUserId,
    });

    if (error) throw error;

    /*
     * Announce it before returning.
     *
     * The RPC creates the conversation server-side, but the client's list is
     * whatever it last fetched - so navigating straight to `/chats/{id}` found
     * no conversation and rendered nothing. The caller had done everything
     * right and landed on an empty screen.
     *
     * Realtime does not cover this: it carries message inserts, not
     * conversation ones, and there is no message yet.
     *
     * Deliberately announced even though the thread is empty - this emit is
     * what the navigation below resolves against, and the caller is one tap
     * away from filling it. The list rule that hides untouched threads lives
     * in `#announce`, which this bypasses on purpose.
     */
    const conversation = await this.getConversation(data);
    if (conversation) this.#emit({ type: 'conversation:updated', conversation });

    return data;
  }
}

/**
 * The signed-URL cache, kept in localStorage so a relaunch reuses yesterday's
 * URLs (and with them the browser's cached files) instead of minting new ones.
 *
 * Expired entries are dropped on load, the store is capped, and a write is
 * coalesced to one per second. Snaps never come through here - their URLs are
 * minted per view on purpose.
 */
function persistentUrlCache(): Map<string, { url: string; expiresAt: number }> {
  const KEY = 'pingo:signed-urls';
  const MAX = 400;
  const cache = new Map<string, { url: string; expiresAt: number }>();
  try {
    const stored = JSON.parse(localStorage.getItem(KEY) ?? '[]') as [string, { url: string; expiresAt: number }][];
    const now = Date.now();
    for (const [key, entry] of stored) if (entry?.expiresAt > now + 5 * 60 * 1000) cache.set(key, entry);
  } catch {
    // Nothing kept, or unreadable: start empty.
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const save = () => {
    timer = undefined;
    try {
      localStorage.setItem(KEY, JSON.stringify([...cache].slice(-MAX)));
    } catch {
      // Full or private: memory still works for this launch.
    }
  };
  const set = cache.set.bind(cache);
  cache.set = (key, value) => {
    set(key, value);
    if (cache.size > MAX) cache.delete(cache.keys().next().value!);
    timer ??= setTimeout(save, 1000);
    return cache;
  };
  return cache;
}
