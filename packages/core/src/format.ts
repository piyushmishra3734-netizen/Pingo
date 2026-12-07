/**
 * Presentation helpers shared by web and (later) native.
 *
 * These live in core rather than in the UI package because the formatting rules
 * are product decisions, not styling decisions - "yesterday" instead of a date,
 * relative times that stop being relative after a week, and so on.
 */

import type { ChatActivity } from './chat-service.js';
import type { Conversation, Message, User, UserId } from './types.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function startOfDay(ms: number): number {
  const d = new Date(ms);
  d.setHours(0, 0, 0, 0);
  return d.getTime();
}

/** Whole calendar days between two instants, ignoring clock time. */
function calendarDaysAgo(ms: number, now = Date.now()): number {
  return Math.round((startOfDay(now) - startOfDay(ms)) / DAY);
}

/** "11:30 AM" - the timestamp shown beside a message. */
export function formatTime(ms: number): string {
  return new Date(ms).toLocaleTimeString(undefined, {
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * When something *happened to* a message - an edit, a deletion.
 *
 * Not `formatTime`, because these are the one timestamp in a thread that can
 * disagree with its position. A message sits under the day divider it was sent
 * on, but it can be edited a week later, and "Edited 1:24 AM" beneath
 * yesterday's divider reads as a message out of sequence rather than as an
 * event with its own date. Same day as the reader's today, the clock is enough;
 * beyond that the date has to come with it.
 */
export function formatEventTime(ms: number, now = Date.now()): string {
  const then = new Date(ms);
  const today = new Date(now);

  const sameDay =
    then.getFullYear() === today.getFullYear() &&
    then.getMonth() === today.getMonth() &&
    then.getDate() === today.getDate();

  if (sameDay) return formatTime(ms);

  return then.toLocaleString(undefined, {
    day: 'numeric',
    month: 'short',
    hour: 'numeric',
    minute: '2-digit',
  });
}

/**
 * Timestamps in the conversation list, per the board: today shows a clock time,
 * yesterday says so in words, this week shows a weekday, older shows a date.
 * Words beat numbers when a human can read them at a glance.
 */
export function formatConversationTimestamp(ms: number, now = Date.now()): string {
  const days = calendarDaysAgo(ms, now);
  if (days === 0) return formatTime(ms);
  if (days === 1) return 'Yesterday';
  if (days < 7) return new Date(ms).toLocaleDateString(undefined, { weekday: 'short' });
  return new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
}

/** The centred divider inside a thread: "Today", "Yesterday", or a full date. */
export function formatDayDivider(ms: number, now = Date.now()): string {
  const days = calendarDaysAgo(ms, now);
  if (days === 0) return 'Today';
  if (days === 1) return 'Yesterday';
  if (days < 7) return new Date(ms).toLocaleDateString(undefined, { weekday: 'long' });
  return new Date(ms).toLocaleDateString(undefined, {
    day: 'numeric',
    month: 'long',
    year: calendarDaysAgo(ms, now) > 365 ? 'numeric' : undefined,
  });
}

/** "0:12" / "1:24:00" - voice notes and call durations. */
export function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

/** "2.4 MB". Decimal units, because that is what users' file managers show. */
export function formatFileSize(bytes: number): string {
  if (bytes < 1000) return `${bytes} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let value = bytes / 1000;
  let unit = 0;
  while (value >= 1000 && unit < units.length - 1) {
    value /= 1000;
    unit += 1;
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[unit]}`;
}

/** Presence line under a name in the chat header. */
export function formatPresence(user: User, now = Date.now()): string {
  const label = user.presence.label?.trim();
  if (label) return /^last seen/i.test(label) ? label : `last seen ${label}`;
  if (user.presence.state === 'online') return 'online';
  if (user.presence.state === 'away') return 'away';
  // A chosen status, and no date with it: last seen is exactly what it hides.
  if (user.presence.state === 'invisible') return 'invisible';
  if (user.presence.state === 'dnd') return 'do not disturb';

  const elapsed = now - user.presence.lastSeenAt;
  if (elapsed < MINUTE) return 'last seen just now';
  if (elapsed < HOUR) return `last seen ${Math.floor(elapsed / MINUTE)}m ago`;
  if (calendarDaysAgo(user.presence.lastSeenAt, now) === 0) {
    return `last seen at ${formatTime(user.presence.lastSeenAt)}`;
  }
  if (calendarDaysAgo(user.presence.lastSeenAt, now) === 1) {
    return `last seen yesterday at ${formatTime(user.presence.lastSeenAt)}`;
  }
  return `last seen ${formatConversationTimestamp(user.presence.lastSeenAt, now)}`;
}

/**
 * What a card message reads as in one line, or undefined for ordinary text.
 *
 * A song, a shared story and a story mention are sent as a sentence and a long
 * link, and drawn as cards in the thread. Everywhere that shows a message as a
 * line - the chat list, a reply quote - showed that link in full; this is the
 * short name to use there instead.
 */
export function cardLine(body: string, mine: boolean): string | undefined {
  const song = /https?:\/\/\S+\/song\?(\S+)/.exec(body);
  if (song) {
    const name = new URLSearchParams(song[1]).get('n')?.trim();
    return name ? `Song: ${name}` : 'Song';
  }
  if (/https?:\/\/\S+\/clip\?(\S+)/.test(body)) return 'Clip';
  if (/https?:\/\/\S+\/sound\?(\S+)/.test(body)) return 'Sound';
  const music = /https?:\/\/\S+\/music\?(\S+)/.exec(body);
  if (music) {
    const q = new URLSearchParams(music[1]);
    const kind = q.get('k') === 'album' ? 'Album' : q.get('k') === 'artist' ? 'Artist' : 'Playlist';
    const name = q.get('n')?.trim();
    return name ? `${kind}: ${name}` : kind;
  }
  // A movie or show from PINGO TV.
  const tv = /https?:\/\/\S+?\/tv\/(?:title|watch)\/(movie|tv)\/\d+(?:\?(\S*))?/.exec(body);
  if (tv) {
    const name = new URLSearchParams(tv[2] ?? '').get('t')?.trim();
    const kind = tv[1] === 'movie' ? 'Movie' : 'Series';
    return name ? `${kind}: ${name}` : kind;
  }
  const story = /https?:\/\/\S+\/story\?(\S+)/.exec(body);
  if (story) {
    const shared = new URLSearchParams(story[1]).get('k') === 'share';
    if (shared) return mine ? 'You sent a story' : 'Sent you a story';
    return mine ? 'You mentioned them in your story' : 'Mentioned you in their story';
  }
  return undefined;
}

/**
 * The one-line preview under a conversation title.
 *
 * Attachment-only messages get a description rather than blank space, and group
 * messages are prefixed with the sender - both visible on the branding board.
 */
export function messagePreview(
  message: Message | undefined,
  options: { conversation: Conversation; currentUserId: UserId; users: User[] },
): string {
  if (!message) return 'No messages yet';

  const { conversation, currentUserId, users } = options;

  /*
   * A deleted message has an empty body, so without this it fell through to the
   * generic "Message" - the list saying nothing about the one thing that just
   * happened to the thread.
   */
  if (message.deleted) {
    return message.authorId === currentUserId
      ? 'You deleted this message'
      : 'This message was deleted';
  }

  let text = message.body.trim();
  // A PINGO Arcade invite is a Join card in the thread; its link is not a preview.
  if (/\/arcade\?room=/.test(text)) text = 'Game invite';
  // A story mention and a nickname are cards and lines in the thread; their links are not a preview.
  const card = cardLine(text, message.authorId === currentUserId);
  if (card) return card;
  if (/\/nick\?u=/.test(text)) return text.split('\n')[0] ?? 'Nickname changed';
  // Attachment kinds carry no body, so each says what it is.
  if (!text && message.photo) text = message.photo.drawing ? 'Drawing' : 'Photo';
  if (!text && message.location) text = message.location.label ?? 'Location';
  if (!text && message.contact) text = message.contact.name;
  if (!text && message.event) text = message.event.title;
  if (!text && message.call) {
    const kind = message.call.callKind === 'video' ? 'Video' : 'Voice';
    text =
      // A room that is still open is the one call worth interrupting the list
      // for. "Missed" would be the exact opposite of what is true.
      message.call.outcome === 'ongoing'
        ? `${kind} call · now`
        : message.call.outcome === 'answered'
          ? `${kind} call`
          : `Missed ${kind.toLowerCase()} call`;
  }
  if (!text) {
    const attachment = message.attachments[0];
    switch (attachment?.kind) {
      case 'audio':
        text = 'Voice message';
        break;
      case 'image':
        text = 'Photo';
        break;
      case 'video':
        text = 'Video';
        break;
      case 'file':
        text = `Shared ${attachment.fileName}`;
        break;
      default:
        text = 'Message';
    }
  }

  if (message.system) return text;

  // Only group and community threads need attribution, in a direct chat the
  // other party is already the row's title.
  if (conversation.kind !== 'direct') {
    const author =
      message.authorId === currentUserId
        ? 'You'
        : (users.find((u) => u.id === message.authorId)?.name.split(' ')[0] ??
          'Someone');
    return `${author}: ${text}`;
  }

  return text;
}

/**
 * "Anaya is typing" / "Anaya is recording" / "3 people are typing".
 *
 * The verb is a parameter because the two states share a line and a channel but
 * are not the same news. Showing "typing" while somebody is holding the
 * microphone is worse than showing nothing — the receiver waits for text that
 * is never coming.
 */
export function formatTypingLabel(
  userIds: UserId[],
  users: User[],
  activity: ChatActivity = 'typing',
): string {
  /*
   * Only the two a *person* can be doing get a name here. The assistant's
   * stages never reach this function - they render as one bubble with no name
   * in front, because "PINGO is reconsidering" reads as a third party being
   * discussed rather than the thing you are waiting for.
   */
  const verb = activity === 'recording' ? 'recording' : activity === 'sketching' ? 'drawing' : 'typing';
  const names = userIds
    .map((id) => users.find((u) => u.id === id)?.name.split(' ')[0])
    .filter((n): n is string => Boolean(n));

  // Someone is there but their name is not in the contact cache (e.g. AI person).
  if (names.length === 0) return userIds.length > 0 ? `${verb}…` : '';
  if (names.length === 1) return `${names[0]} is ${verb}`;
  if (names.length === 2) return `${names[0]} and ${names[1]} are ${verb}`;
  return `${names.length} people are ${verb}`;
}

/**
 * Groups a thread into runs that should render as one visual cluster: same
 * author, within five minutes, no day boundary crossed. Clustering is what stops
 * a busy conversation from looking like a wall of separate cards.
 */
export function groupMessages(messages: Message[]): Message[][] {
  const CLUSTER_WINDOW = 5 * MINUTE;
  const groups: Message[][] = [];

  for (const message of messages) {
    const currentGroup = groups[groups.length - 1];
    const previous = currentGroup?.[currentGroup.length - 1];

    const continuesRun =
      previous !== undefined &&
      currentGroup !== undefined &&
      previous.authorId === message.authorId &&
      previous.system === message.system &&
      message.createdAt - previous.createdAt < CLUSTER_WINDOW &&
      calendarDaysAgo(previous.createdAt) === calendarDaysAgo(message.createdAt);

    if (continuesRun) currentGroup.push(message);
    else groups.push([message]);
  }

  return groups;
}
