import {
  cardLine,
  detectSocialLink,
  withoutSocialLink,
  detectVideoLink,
  withoutVideoLink,
  formatEventTime,
  formatTime,
  linkify,
  useChat,
  type AudioAttachment,
  type Message,
} from '@pingo/core';
import {
  CheckDoubleIcon,
  CheckIcon,
  ClockIcon,
  PingoDot,
  cn,
  variantFromSeed,
} from '@pingo/ui';
import { useCallback, useMemo } from 'react';

import { useT } from '../i18n/useT.js';
import {
  CallBubble,
  ContactBubble,
  EventBubble,
  LocationBubble,
} from './AttachmentBubbles.js';
import { PINGO_AI_USER_ID } from '../ai/ai-mentions.js';
import { AchievementMark } from '../achievements/AchievementArt.js';
import { useAchievements } from '../achievements/useAchievements.js';
import { AiMessageActions } from './AiMessageActions.js';
import { AiCards } from '../ai/AiCards.js';
import { AiSources } from '../ai/AiSources.js';
import { FileBubble } from './FileBubble.js';
import { MessageText } from './MessageText.js';
import { MessageTranslate } from '../polish/MessageTranslate.js';
import { SocialPostCard } from '../social/SocialPostCard.js';
import { Sparkles } from 'lucide-react';
import { MasterActionCard } from '../master/MasterActionCard.js';
import { PhotoBubble } from './PhotoBubble.js';
import { readReceiptsOn } from '../settings/privacy-flags.js';
import { PingBubble } from './PingBubble.js';
import { ArcadeInviteCard } from '../arcade/ArcadeInviteCard.js';
import { AnimatedEmoji } from './animated-emoji/AnimatedEmoji.js';
import { bigEmoji } from './animated-emoji/emoji.js';
import { emojiSeen, markEmojiSeen } from './animated-emoji/seen-emoji.js';
import { parseArcadeInvite } from '../arcade/arcade-link.js';
import { TvShareCard } from '../tv/components/TvShareCard.js';
import { parseTvShare, withoutTvShare } from '../tv/tv-share.js';
import { LinkPreviewCard } from './LinkPreviewCard.js';
import { VideoLinkCard } from './VideoLinkCard.js';
import { SongCard } from '../music/SongCard.js';
import { parseSongShare } from '../music/song-share.js';
import { ClipCard } from '../explore/ClipCard.js';
import { parseClipShare } from '../explore/clip-share.js';
import { parseCollectionShare } from '../music/music-share.js';
import { CollectionCard } from '../music/CollectionCard.js';
import { StoryMentionCard } from '../stories/StoryMentionCard.js';
import { parseStoryMention } from '../stories/story-mentions.js';
import { parseNickname } from './nicknames.js';
import { VoiceNote } from './VoiceNote.js';
import { parseSoundShare } from '../explore/sound-share.js';

/**
 * A message bubble.
 *
 * Outgoing messages carry the brand gradient; incoming ones sit on Soft White.
 * In a 1:1 that is enough — the header already names the other person. In a
 * group, `authorName` labels the first bubble of each incoming cluster so you
 * can tell who is talking without opening profiles.
 *
 * Corner shaping does the grouping work: a run of messages from one author keeps
 * square-ish corners where it meets its neighbours and rounds fully at the ends,
 * so a cluster reads as one utterance. The timestamp appears once per cluster,
 * on the last bubble - repeating it on every line is the fastest way to make a
 * thread look cluttered.
 */

export interface MessageBubbleProps {
  message: Message;
  /**
   * PINGO AI's reply while it is still being written: no time, no actions,
   * and a caret where the next words will land.
   */
  streaming?: boolean;
  /** In PINGO AI's room: no time stamps and no action row; the long-press menu still works. */
  room?: boolean;
  /**
   * One of the newest two big-emoji messages in the thread: it may play by
   * itself, once, if this device has not seen it play before. Every other big
   * emoji stays still until tapped.
   */
  liveEmoji?: boolean;
  mine: boolean;
  /** Position within its author cluster, which decides corner shaping. */
  position: 'single' | 'first' | 'middle' | 'last';
  /** Shown on the cluster's final bubble only. */
  showMeta: boolean;
  /**
   * Group threads only: name above the first bubble of an incoming cluster.
   * Direct chats leave this off — the header already says who you are talking to.
   */
  authorName?: string;
  /**
   * Spread onto the bubble. Supplied by `MessageMenu`, which owns every way of
   * opening the context menu, docs/13 § 4.5.
   */
  trigger?: Record<string, unknown>;
  /**
   * Joins the group call this bubble describes, while it is still running.
   *
   * Passed in rather than reached for here: the bubble is presentational, and
   * the thread is what knows which conversation and which members.
   */
  onJoinCall?: () => void;
  /**
   * Quote this message in the composer.
   *
   * Only used by the assistant's action row for now. The context menu has its
   * own path to the same place, and both end up calling the thread's reply
   * handler - this one is passed down because a row of buttons under a bubble
   * cannot reach for the menu's plumbing.
   */
  onReply?: () => void;
  /** Ask the assistant again. Absent on anything that is not its reply. */
  onRegenerate?: () => void;
  /** Reactions, rendered beneath. Passed in so the bubble stays presentational. */
  reactions?: React.ReactNode;
  /**
   * The message this one answers, already resolved by the thread.
   *
   * Absent when this is not a reply, or when the original is not in the loaded
   * page, the quote is then simply not drawn, because a placeholder saying
   * "message unavailable" is noise for something the reader can scroll to.
   */
  replyTo?: Message;
  /** Who wrote the quoted message. The bubble has no roster of its own. */
  replyToAuthor?: string;
  /** Tapping the quote goes to the original. Absent means the quote is inert. */
  onJumpToReply?: () => void;
}

/**
 * What a quoted message reads as in one line.
 *
 * A Ping or sticker has no text worth quoting, so it is named rather than shown
 * - quoting a sticker's emoji fallback would look like the person typed it.
 */
export function quoteText(message: Message): string {
  if (message.deleted) return 'This message was deleted';
  if (message.call) return message.call.callKind === 'video' ? 'Video call' : 'Voice call';
  if (message.location) return message.location.label ?? 'Location';
  if (message.contact) return message.contact.name;
  if (message.event) return message.event.title;
  if (message.photo) return message.body.trim() || (message.photo.drawing ? 'Drawing' : 'Photo');
  if (message.ping) return 'Ping';
  if (message.sticker) return 'Sticker';
  if (message.attachments.some((a) => a.kind === 'audio')) return 'Voice message';
  // A song or story card: its name, not its link.
  const card = cardLine(message.body, false);
  if (card) return card;
  return message.body.trim() || 'Attachment';
}

/**
 * Corner radii per cluster position. The 6px inner corner is the "seam" - small
 * enough to read as joined, large enough to stay in the rounded design language.
 *
 * Do not retune these lightly: `bg-brand-glass` / `glass-water` use squircle
 * materials that were tuned against this geometry. Changing the radius rewrites
 * how liquid glass reads in the thread.
 */
const SHAPE = {
  mine: {
    single: 'rounded-lg',
    first: 'rounded-lg rounded-br-[6px]',
    middle: 'rounded-lg rounded-r-[6px]',
    last: 'rounded-lg rounded-tr-[6px]',
  },
  theirs: {
    single: 'rounded-lg',
    first: 'rounded-lg rounded-bl-[6px]',
    middle: 'rounded-lg rounded-l-[6px]',
    last: 'rounded-lg rounded-tl-[6px]',
  },
} as const;

/**
 * Stable name colours for group threads only (labels above glass, not the glass).
 */
const NAME_TINTS = [
  'text-[#5B6FE8]',
  'text-[#C45C8A]',
  'text-[#2F9B8A]',
  'text-[#C47B3A]',
  'text-[#7B6BB0]',
  'text-[#3D8FB8]',
  'text-[#A65D7B]',
  'text-[#4F8F5B]',
] as const;

function authorNameClass(seed: string): string {
  return NAME_TINTS[variantFromSeed(seed, NAME_TINTS.length)] ?? NAME_TINTS[0]!;
}

export function MessageBubble({
  message,
  mine,
  position,
  showMeta,
  authorName,
  trigger,
  onJoinCall,
  reactions,
  replyTo,
  replyToAuthor,
  onJumpToReply,
  onReply,
  onRegenerate,
  streaming = false,
  room = false,
  liveEmoji = false,
}: MessageBubbleProps) {
  /*
   * Only the sender of this bubble. Every bubble on screen asks in the same
   * tick, so the whole thread resolves in one query - see `useEarnedBadges`.
   */
  const authorAchievements = useAchievements([message.authorId]);
  const { service, currentUser } = useChat();

  /*
   * The assistant's own text, and nothing else.
   *
   * Keyed on the author rather than on the conversation kind: the assistant
   * speaks in groups too, and every other message in that group belongs to a
   * person. A photo it drew is excluded because none of the three actions means
   * anything for one - there is no text to copy, nothing to read aloud, and
   * "try again" on a picture is a different feature with a different cost.
   */
  const isAiReply =
    message.authorId === PINGO_AI_USER_ID && !!message.body.trim() && !message.photo;

  /*
   * Which way this bubble comes in from.
   *
   * Held once rather than branched at each of the five places a bubble is
   * rendered - a voice note, a photo, a sticker and a tombstone are all
   * bubbles, and they were all rising from below identically.
   */
  const arrive = mine ? 'animate-bubble-in-mine' : 'animate-bubble-in';

  /* A Freesound sound: drawn as a voice message, played from Freesound; there is no attachment of ours. */
  const sound = useMemo(
    () => (message.deleted ? undefined : parseSoundShare(message.body)),
    [message.body, message.deleted],
  );
  const soundNote = useMemo<AudioAttachment | undefined>(
    () => (sound ? { id: `sound:${sound.url}`, kind: 'audio', url: sound.url, duration: sound.secs, waveform: [] } : undefined),
    [sound],
  );
  const voiceNote = message.attachments.find((a) => a.kind === 'audio') ?? soundNote;
  const file = message.attachments.find((a) => a.kind === 'file');
  /* A PINGO Arcade invite is drawn as a Join card, in place of its text and link. */
  const arcadeInvite = useMemo(
    () => (message.deleted ? undefined : parseArcadeInvite(message.body)),
    [message.body, message.deleted],
  );
  /* A movie or show shared from PINGO TV: a poster card, with whatever was said about it underneath. */
  const tvShare = useMemo(
    () => (message.deleted ? undefined : parseTvShare(message.body)),
    [message.body, message.deleted],
  );
  /*
   * Derived, not stored - see the note at the end of the `Message` type.
   *
   * A tombstone is skipped because its body is already gone; there is nothing
   * to recognise and a card under "This message was deleted" would be a link
   * the sender took back.
   */
  const videoLink = useMemo(
    () => (message.deleted || tvShare ? undefined : detectVideoLink(message.body)),
    [message.body, message.deleted, tvShare],
  );
  const nicknameEvent = useMemo(
    () => (message.deleted ? undefined : parseNickname(message.body)),
    [message.body, message.deleted],
  );
  const storyMention = useMemo(
    () => (message.deleted ? undefined : parseStoryMention(message.body)),
    [message.body, message.deleted],
  );
  const song = useMemo(
    () => (message.deleted ? undefined : parseSongShare(message.body)),
    [message.body, message.deleted],
  );
  const clip = useMemo(
    () => (message.deleted || song ? undefined : parseClipShare(message.body)),
    [message.body, message.deleted, song],
  );
  const collection = useMemo(
    () => (message.deleted || song ? undefined : parseCollectionShare(message.body)),
    [message.body, message.deleted, song],
  );
  /*
   * What is written, less the video link: the video is shown, so the URL under
   * it would be the same thing twice. Copying the message still copies it.
   */
  const socialLink = useMemo(
    () => (message.deleted || videoLink || tvShare ? undefined : detectSocialLink(message.body)),
    [message.body, message.deleted, videoLink, tvShare],
  );
  const shownBody = useMemo(
    () =>
      sound
        ? ''
        : videoLink
          ? withoutVideoLink(message.body, videoLink)
          : socialLink
            ? withoutSocialLink(message.body, socialLink)
            : tvShare
              ? withoutTvShare(message.body)
              : message.body,
    [message.body, sound, videoLink, socialLink, tvShare],
  );
  const hasBody = !arcadeInvite && shownBody.trim().length > 0;
  /*
   * The first ordinary link, when there is no video card already.
   *
   * First rather than all of them: a message with six links is a list, and six
   * cards under it is a wall. The one at the front is the one the message is
   * about.
   */
  const firstLink = useMemo(() => {
    if (message.deleted || videoLink || socialLink || arcadeInvite || tvShare) return undefined;
    for (const segment of linkify(message.body)) {
      // `mailto:` is a link the same way a phone number is - there is no page
      // behind it to describe.
      if (segment.kind === 'link' && segment.href.startsWith('http')) return segment.href;
    }
    return undefined;
  }, [message.body, message.deleted, videoLink, socialLink, arcadeInvite, tvShare]);
  /** First bubble of a group cluster from someone else. Sits above the glass. */
  const nameLabel =
    !mine && authorName && (position === 'first' || position === 'single') ? (
      <span
        className={cn(
          'mb-0.5 flex items-center gap-1 truncate px-1 text-caption font-medium',
          authorNameClass(message.authorId || authorName),
        )}
      >
        <span className="truncate">{authorName}</span>
        {/*
          On the name label, never on the bubble.

          This is the one place in a group where a person is named, so it is the
          one place their badge belongs. Putting it on the message itself would
          decorate every line they write with an achievement, which is the
          opposite of a badge - it stops being a mark and becomes wallpaper.
        */}
        <AchievementMark achievement={authorAchievements.lead(message.authorId)} />
      </span>
    ) : null;

  // System notices are not bubbles at all - they are centred captions.
  // (handled below after delete branch)

  const resolveVoiceUrl = useCallback(
    async (path: string) => {
      if (!service.signVoiceUrl) return undefined;
      return service.signVoiceUrl(path);
    },
    [service],
  );

  /*
   * A message that is one to three emoji and nothing else is drawn big and
   * moving, without a bubble (see `bigEmoji`). Not when it carries anything
   * more - an attachment needs the bubble to hold it. A reply stays big too, with
   * its quote in a small bubble of its own above the emoji, as on WhatsApp.
   */
  const big = useMemo(
    () =>
      message.deleted || message.attachments.length > 0 || streaming ? undefined : bigEmoji(message.body),
    [message.body, message.deleted, message.attachments.length, streaming],
  );

  /*
   * Deleted, and said so.
   *
   * WhatsApp's answer, and the right one: the bubble stays on its author's side
   * at its place in time, because "something was here and is gone" is itself
   * information - silently removing the message would edit the past instead.
   * Italic and muted so it never reads as text somebody wrote.
   */
  if (message.deleted) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div
          id={`message-${message.id}`}
          className={cn(
            'max-w-[76%] px-3 py-[7px]',
            arrive,
            SHAPE[mine ? 'mine' : 'theirs'][position],
            'lq-bubble',
          )}
        >
          <p className="text-body italic text-text-tertiary">
            {mine ? 'You deleted this message' : 'This message was deleted'}
          </p>
          {/*
            The deletion's own time, not the send time, and labelled.
            The tombstone keeps its original place in the thread, so an
            unlabelled later time would read as a message out of sequence  - 
            "Deleted" is what makes it a different kind of fact.
          */}
          <span
            className="mt-1 block text-caption text-text-tertiary"
            title={`Sent ${formatTime(message.createdAt)}`}
          >
            Deleted {formatEventTime(message.deletedAt ?? message.createdAt)}
          </span>
        </div>
      </div>
    );
  }

  // System notices are not bubbles at all - they are centred captions.
  // Kept plain so they never compete with the thread's liquid glass surfaces.
  /*
   * A nickname being set is a line in the thread, like a system notice - from
   * each reader's side: "You set Rohit's nickname", "Rohit set your nickname".
   */
  if (nicknameEvent) {
    const who = mine ? 'You' : nicknameEvent.actorName;
    const whose = nicknameEvent.userId === currentUser?.id ? 'your' : mine ? `${nicknameEvent.targetName}'s` : `${nicknameEvent.targetName}'s`;
    return (
      <div id={`message-${message.id}`} {...trigger} className="py-2 text-center outline-none">
        <span className="text-caption text-text-tertiary">
          {nicknameEvent.nick ? <>{who} set {whose} nickname to <b className="font-semibold text-text-secondary">{nicknameEvent.nick}</b></> : <>{who} removed {whose} nickname</>}
        </span>
      </div>
    );
  }

  if (message.system) {
    return (
      <div className="py-2 text-center">
        <span className="text-caption text-text-tertiary">{message.body}</span>
      </div>
    );
  }

  /*
   * The three card kinds. Each *is* the whole message, so like a photo they
   * replace the bubble rather than sitting inside one.
   */
  if (message.location || message.contact || message.event || message.call) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div
          id={`message-${message.id}`}
          /*
            These cards had no menu at all.

            Every branch that replaces the bubble - a location, a contact, an
            event, a call, a photo, a Ping - returned its own markup and quietly
            dropped `trigger` on the way. So the one thing every message is
            supposed to offer, holding it to reply or delete it, worked on text
            and on nothing else. A shared location could not be deleted by its
            own sender.
          */
          {...trigger}
          className={cn(arrive, 'max-w-[72%] min-w-0', 'outline-none')}
        >
          {nameLabel}
          {message.location && <LocationBubble location={message.location} mine={mine} />}
          {message.contact && <ContactBubble contact={message.contact} mine={mine} />}
          {message.event && <EventBubble event={message.event} mine={mine} />}
          {message.call && (
            <CallBubble
              call={message.call}
              mine={mine}
              outgoing={mine}
              {...(onJoinCall ? { onJoin: onJoinCall } : {})}
            />
          )}
          {showMeta && (
            <span className="mt-1 block text-caption text-text-tertiary">
              {formatTime(message.createdAt)}
            </span>
          )}
        </div>
      </div>
    );
  }

  /*
   * A photo is the message, so it gets no bubble either - its caption gets one
   * of its own underneath. Before the Ping branch because the two are mutually
   * exclusive and this is the commoner of the pair.
   */
  /* A song from the Music tab: a card that plays, in place of the text and link. */
  if (song) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div id={`message-${message.id}`} {...trigger} className={cn(arrive, 'flex flex-col outline-none', mine ? 'items-end' : 'items-start')}>
          {nameLabel}
          <SongCard song={song} mine={mine} />
          <span className="mt-0.5 text-caption text-text-tertiary">{formatTime(message.createdAt)}</span>
          <div className="clear-both">{reactions}</div>
        </div>
      </div>
    );
  }

  /* A GIPHY Clip from the Explore tab: a video that plays from GIPHY, in place of the text and link. */
  if (clip) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div id={`message-${message.id}`} {...trigger} className={cn(arrive, 'flex flex-col outline-none', mine ? 'items-end' : 'items-start')}>
          {nameLabel}
          <ClipCard clip={clip} mine={mine} />
          <span className="mt-0.5 text-caption text-text-tertiary">{formatTime(message.createdAt)}</span>
          <div className="clear-both">{reactions}</div>
        </div>
      </div>
    );
  }

  /* A playlist, album or artist from PINGO Music: a card that opens it there. */
  if (collection) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div id={`message-${message.id}`} {...trigger} className={cn(arrive, 'flex flex-col outline-none', mine ? 'items-end' : 'items-start')}>
          {nameLabel}
          <CollectionCard item={collection} mine={mine} />
          <span className="mt-0.5 text-caption text-text-tertiary">{formatTime(message.createdAt)}</span>
          <div className="clear-both">{reactions}</div>
        </div>
      </div>
    );
  }

  /* "Mentioned you in their story": Instagram's card, in place of the text and link. */
  if (storyMention) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div id={`message-${message.id}`} {...trigger} className={cn(arrive, 'flex flex-col outline-none', mine ? 'items-end' : 'items-start')}>
          {nameLabel}
          <StoryMentionCard mention={storyMention} mine={mine} otherName={authorName ?? 'them'} />
          <span className="mt-0.5 text-caption text-text-tertiary">{formatTime(message.createdAt)}</span>
          <div className="clear-both">{reactions}</div>
        </div>
      </div>
    );
  }

  /*
   * A message that is only a video link is the video: no bubble, no URL, the
   * clip at its own shape - the way a sent video looks. With words beside the
   * link it stays a bubble, the video above them.
   */
  if (videoLink && !hasBody && !replyTo && !voiceNote && !file && !message.editedAt) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div id={`message-${message.id}`} {...trigger} className={cn(arrive, 'flex flex-col outline-none', mine ? 'items-end' : 'items-start')}>
          {nameLabel}
          <VideoLinkCard preview={videoLink} messageId={message.id} bare />
          <span className="mt-0.5 flex items-center gap-1 text-caption text-text-tertiary">
            {formatTime(message.createdAt)}
          </span>
          <div className="clear-both">{reactions}</div>
        </div>
      </div>
    );
  }

  // The same for a post from X or Pinterest: the card is the message.
  if (socialLink && !hasBody && !replyTo && !voiceNote && !file && !message.editedAt) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div id={`message-${message.id}`} {...trigger} className={cn(arrive, 'flex flex-col outline-none', mine ? 'items-end' : 'items-start')}>
          {nameLabel}
          <SocialPostCard link={socialLink} bare />
          <span className="mt-0.5 flex items-center gap-1 text-caption text-text-tertiary">
            {formatTime(message.createdAt)}
          </span>
          <div className="clear-both">{reactions}</div>
        </div>
      </div>
    );
  }

  if (message.photo) {
    return (
      // Wrapped rather than passed down: the trigger belongs to "this message",
      // not to the picture, and PhotoBubble already owns its own tap.
      <div id={`message-${message.id}`} {...trigger} className="w-full outline-none">
        {nameLabel}
        <PhotoBubble message={message} photo={message.photo} mine={mine} />
      </div>
    );
  }

  /*
   * A Ping gets no bubble either, for the same reason: the picture *is* the
   * message. It is rounded and capped in height so a portrait shot cannot push
   * the rest of the thread off screen.
   */
  if (message.ping) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div id={`message-${message.id}`} {...trigger} className={cn(arrive, 'outline-none')}>
          {nameLabel}
          <PingBubble message={message} ping={message.ping} mine={mine} />
          <span className="mt-0.5 block text-caption text-text-tertiary">
            {formatTime(message.createdAt)}
          </span>
        </div>
      </div>
    );
  }

  /*
   * A sticker gets no bubble.
   *
   * The bubble exists to group text and mark who said it; a sticker is already
   * a distinct object with its own silhouette, and wrapping it in a coloured
   * rectangle makes it look like a pasted image rather than a sticker. Every
   * messaging product that ships stickers arrives at the same answer.
   */
  if (message.sticker) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        {/*
          Held like any message: react, reply, forward. The sticker had none of
          the menu's wiring (no trigger, no id to jump to, no reactions), so a
          long press did nothing and a reply to one could not be scrolled to.
        */}
        <div
          id={`message-${message.id}`}
          {...trigger}
          className={cn(arrive, 'outline-none select-none [-webkit-touch-callout:none]')}
        >
          {nameLabel}
          <img
            src={message.sticker.url}
            // `body` is the emoji fallback, which makes a real alt text.
            alt={message.body}
            draggable={false}
            // 160px: the packs carry words now ("vibes only", "caught in 4K"), and they have to be read.
            className={cn(
              'pointer-events-none select-none',
              // A photo from Explore is a picture, not a sticker: it gets room, rounded, and keeps its shape.
              /^https:\/\/images\.pexels\.com\//.test(message.sticker.url)
                ? 'max-h-80 w-60 max-w-full rounded-2xl object-cover'
                : 'size-40 object-contain',
            )}
            onError={(event) => {
              // Pack gone, or offline. The emoji is a better fallback than a
              // broken-image icon, and it is already in `body`.
              const image = event.currentTarget;
              const text = document.createElement('span');
              text.className = 'text-[4rem] leading-none';
              text.textContent = message.body;
              image.replaceWith(text);
            }}
          />
          {reactions}
          <span className="mt-0.5 block text-caption text-text-tertiary">
            {formatTime(message.createdAt)}
          </span>
        </div>
      </div>
    );
  }

  /*
   * Time and ticks inside every bubble, floated onto the last line of text -
   * the approved design. Ticks take the bubble's own ink so they read on the brand.
   */
  const stamp = (
    <span
      className={cn(
        'float-right mt-1.5 ml-2.5 inline-flex items-center gap-[3px] text-[11px] leading-none whitespace-nowrap',
        mine ? 'text-white/75 [&_*]:!text-current' : 'text-text-tertiary',
      )}
    >
      {message.viaAi && (
        // Said on the message itself, to both sides: this was sent by PINGO AI at the sender's request.
        <span className="inline-flex items-center gap-0.5 font-medium" title="Sent by PINGO AI, approved by the sender">
          <Sparkles size={10} aria-hidden />
          via PINGO AI
          <span aria-hidden> ·</span>
        </span>
      )}
      {formatTime(message.createdAt)}
      {mine && <DeliveryIndicator status={message.status} />}
    </span>
  );

  /*
   * The quote of the message this one answers. Inside the bubble for a normal
   * message; for a big emoji, alone in a small bubble above it, as WhatsApp does.
   */
  const quote = replyTo && (
        /*
         * The quote sits inside the bubble, tinted against it rather than
         * given its own colour: it is part of this message, not a second
         * one stacked above it. A left rule carries the "quoted" reading
         * without needing a label to say so.
         */
        <button
          type="button"
          onClick={onJumpToReply}
          disabled={!onJumpToReply}
          className={cn(
            'mb-1.5 flex w-full flex-col items-start gap-0.5 rounded-md',
            'border-l-2 px-2 py-1 text-left',
            'transition-opacity duration-instant',
            onJumpToReply && 'hover:opacity-80',
            /*
              Tinted against the bubble it sits in, both sides. On an
              incoming bubble that bubble is now glass, so a solid `bg-hover`
              panel inside it was the one opaque rectangle left in the
              conversation - a quote is part of this message, and it should
              be made of the same thing the message is.
            */
            mine
              ? 'border-white/60 bg-white/15 text-white/85'
              : 'border-brand bg-white/22 text-text-secondary',
          )}
        >
          {replyToAuthor && (
            <span className="text-caption font-medium">{replyToAuthor}</span>
          )}
          <span className="line-clamp-2 text-caption break-words opacity-90">
            {quoteText(replyTo)}
          </span>
        </button>
  );

  /*
   * Big emoji: no bubble, like a sticker, because the emoji is the whole message
   * and a coloured rectangle around it only makes it smaller. One is drawn
   * larger than two or three, which have to share the width.
   */
  if (big) {
    const size = big.length === 1 ? 120 : 76;
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div
          id={`message-${message.id}`}
          {...trigger}
          className={cn(arrive, 'flex flex-col outline-none select-none [-webkit-touch-callout:none]', mine ? 'items-end' : 'items-start')}
        >
          {nameLabel}
          {quote && (
            /*
             * A small bubble of its own with the quote filling it, so it reads
             * as "this answers that". Corners are concentric - 16px outside,
             * 11px inside a 5px rim - so the two curves run together; a
             * squared tail corner here looked like a clipped chip.
             */
            <div
              className={cn(
                'mb-1 w-fit min-w-[150px] max-w-[260px] rounded-[16px] p-[5px]',
                '[&>button]:mb-0 [&>button]:overflow-hidden [&>button]:rounded-[11px] [&>button]:border-l-[3px] [&>button]:py-1.5 [&>button]:pl-2.5',
                mine ? 'lq-bubble-mine' : 'lq-bubble text-ink',
              )}
            >
              {quote}
            </div>
          )}
          <span role="img" aria-label={message.body.trim()} className="flex items-end gap-0.5">
            {big.map((emoji, index) => (
              <AnimatedEmoji
                key={`${index}:${emoji}`}
                emoji={emoji}
                size={size}
                // WhatsApp's rule: one of the newest two, not yet seen here, plays once.
                autoplay={liveEmoji && !emojiSeen(message.id)}
                onPlayed={() => markEmojiSeen(message.id)}
              />
            ))}
          </span>
          {reactions}
          <span className="mt-0.5 inline-flex items-center gap-[3px] text-caption text-text-tertiary">
            {formatTime(message.createdAt)}
            {mine && <DeliveryIndicator status={message.status} />}
          </span>
        </div>
      </div>
    );
  }

  /*
   * A movie or show from PINGO TV: its picture and a play button, with no
   * bubble round it - like a video someone sent. Whatever was written with it
   * goes underneath in a small bubble of its own.
   */
  if (tvShare) {
    return (
      <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
        <div
          id={`message-${message.id}`}
          {...trigger}
          className={cn(arrive, 'flex max-w-[80%] flex-col gap-1 outline-none select-none [-webkit-touch-callout:none]', mine ? 'items-end' : 'items-start')}
        >
          {nameLabel}
          {quote && (
            <div
              className={cn(
                'w-fit min-w-[150px] max-w-[260px] rounded-[16px] p-[5px]',
                '[&>button]:mb-0 [&>button]:overflow-hidden [&>button]:rounded-[11px] [&>button]:border-l-[3px] [&>button]:py-1.5 [&>button]:pl-2.5',
                mine ? 'lq-bubble-mine' : 'lq-bubble text-ink',
              )}
            >
              {quote}
            </div>
          )}
          <TvShareCard share={tvShare} />
          {hasBody && (
            <p
              className={cn(
                'w-fit max-w-[16.5rem] rounded-[16px] px-3 py-1.5 text-body break-words whitespace-pre-wrap',
                mine ? 'lq-bubble-mine text-white' : 'lq-bubble text-ink',
              )}
            >
              <MessageText body={shownBody} mine={mine} />
            </p>
          )}
          {reactions}
          <span className="inline-flex items-center gap-[3px] text-caption text-text-tertiary">
            {formatTime(message.createdAt)}
            {mine && <DeliveryIndicator status={message.status} />}
          </span>
        </div>
      </div>
    );
  }

  return (
    <div className={cn('flex w-full', mine ? 'justify-end' : 'justify-start')}>
      <div
        /*
          Jump-to-original scrolls to this. Without it that action silently does
          nothing, which is the failure mode hardest to notice.
        */
        id={`message-${message.id}`}
        // Every way of opening the menu lands here: press, right-click, keyboard.
        {...trigger}
        className={cn(
          'group relative min-w-0',
          room ? 'max-w-[86%]' : 'max-w-[76%]',
          // Holding a bubble opens its menu; it must not also select text and summon the browser's search sheet.
          'select-none [-webkit-touch-callout:none]',
          arrive,
          // Focusable for the keyboard openers, never outlined by a press  - 
          // the menu appearing is the feedback.
          'outline-none',
          // Media-bearing bubbles need more room than a line of text.
          (voiceNote || file) && 'max-w-[85%] sm:max-w-[22rem]',
        )}
      >
        <div
          className={cn(
            'px-3 pt-[7px] pb-[5px] leading-[1.35]',
            SHAPE[mine ? 'mine' : 'theirs'][position],
            mine
              ? 'lq-bubble-mine'
              /*
                Incoming bubbles look like glass - see `.lq-bubble` for why they
                are not blurred any more.

                They were an opaque white card needing a shadow to be seen at
                all against a near-white page. With a wallpaper behind, that
                card is the one surface in the conversation that refuses to
                admit there is anything behind it - and one material used
                everywhere is what the whole look depends on. The sent bubble
                keeps the brand gradient: it is the mark that identifies PINGO
                at a glance, and it is the one thing worth not being glass.

                Shape + padding are locked to the glass material — do not
                restyle these for “aesthetics” without re-tuning glass itself.
              */
              : 'lq-bubble text-ink',
            // A failed send desaturates and outlines, rather than turning red.
            message.status === 'failed' && 'opacity-60 ring-1 ring-danger/40',
          )}
        >
          {/* The sender's name opens the run, inside its first bubble - the approved group look. */}
          {!mine && authorName && (position === 'first' || position === 'single') && (
            <span
              className={cn(
                'flex items-center gap-1 text-[13px] font-bold',
                authorNameClass(message.authorId || authorName),
              )}
            >
              <span className="truncate">{authorName}</span>
              <AchievementMark achievement={authorAchievements.lead(message.authorId)} />
            </span>
          )}
          {quote}

          {sound && <p className={cn('mb-1 truncate text-caption font-semibold', mine ? 'text-white/85' : 'text-text-secondary')}>{sound.name}</p>}
          {voiceNote && (
            <VoiceNote
              attachment={voiceNote}
              tone={mine ? 'outgoing' : 'incoming'}
              className={cn(hasBody && 'mb-2')}
              resolveUrl={resolveVoiceUrl}
              // A sound is not ours to keep or to release: no local copy, no receipt.
              {...(sound ? {} : { messageId: message.id })}
              onStored={() => {
                if (!sound) void service.confirmMediaReceived?.(message.id).catch(() => undefined);
              }}
            />
          )}

          {/*
            `messageId` is what lets a received video tell the server its copy
            is safely here, which is what releases PINGO's buffer copy. Without
            it the receipt never fires and every video ever sent stays on the
            server - the exact accumulation `media_receipts` exists to stop.
          */}
          {file && (
            <FileBubble
              file={file}
              mine={mine}
              spaced={hasBody}
              messageId={message.id}
              edit={message.videoEdit}
            />
          )}

          {/*
            Above the text, which is where every messenger puts a link preview -
            you see what was shared, then whatever was said about it. The text
            itself is untouched below, so the original URL is always still there
            to copy even when the card renders.
          */}
          {videoLink && (
            <VideoLinkCard preview={videoLink} messageId={message.id} spaced={hasBody} />
          )}

          {socialLink && <SocialPostCard link={socialLink} spaced={hasBody} />}

          {arcadeInvite && <ArcadeInviteCard invite={arcadeInvite} mine={mine} />}

          {firstLink && <LinkPreviewCard href={firstLink} mine={mine} spaced={hasBody} />}

          {hasBody && (
            // `break-words` so a pasted URL cannot widen the bubble past its max.
            <p className="text-body break-words whitespace-pre-wrap">
              <MessageText body={shownBody} mine={mine} markdown={message.authorId === PINGO_AI_USER_ID} />
              {message.editedAt && (
                /*
                 * Inside the bubble, on the edited message itself - not with
                 * the cluster timestamp, which appears once per run and would
                 * leave three of four edited messages unmarked. Trailing the
                 * text is WhatsApp's placement and the reason it works: you
                 * read the change and the marker in one movement.
                 *
                 * It carries the edit's own time, so the bubble states both
                 * moments: the meta line below is when it was sent, this is
                 * when it changed. Neither is inferable from the other, and
                 * the second is the one that just happened.
                 */
                <span
                  title={`Sent ${formatTime(message.createdAt)}`}
                  className={cn(
                    'ml-1.5 align-baseline text-caption whitespace-nowrap',
                    mine ? 'text-white/70' : 'text-text-tertiary',
                  )}
                >
                  Edited {formatEventTime(message.editedAt)}
                </span>
              )}
              {streaming ? <span aria-hidden className="ai-caret" /> : room ? null : stamp}
            </p>
          )}
          {hasBody && !mine && !streaming && !isAiReply && <MessageTranslate body={shownBody} mine={mine} />}
          {!hasBody && !room && <span className="flex justify-end">{stamp}</span>}
          {/* Reactions inside the bubble, at its foot - once, as in the approved design. */}
          <div className="clear-both">{reactions}</div>
        </div>

        {/*
          Under the answer, and only the assistant's.
          
          Not on a person's message: there is nothing to regenerate, reading a
          friend's line aloud is not what anybody wants, and a row of controls
          under every bubble in a busy group would be most of the screen.
        */}
        {/* Where the reply came from, when it searched the web. Plain for now: styled by the chat redesign. */}
        {message.aiMeta?.sources?.length ? <AiSources sources={message.aiMeta.sources} /> : null}
        {message.aiMeta?.cards?.length ? <AiCards cards={message.aiMeta.cards} /> : null}
        {message.aiMeta?.actions?.map((id) => <MasterActionCard key={id} id={id} />)}

        {isAiReply && !streaming && !room && (
          <AiMessageActions
            text={message.body}
            messageId={message.id}
            onReply={() => onReply?.()}
            {...(onRegenerate ? { onRegenerate } : {})}
          />
        )}


      </div>
    </div>
  );
}

/**
 * Delivery state, as the board's double-check.
 *
 * Only `read` is brand-coloured. Earlier states stay grey so the eye is drawn to
 * the one transition that carries meaning for the sender: they've seen it.
 */
function DeliveryIndicator({ status }: { status: Message['status'] }) {
  const t = useT();

  /*
   * Receipts are a trade: turning yours off hides theirs from you - and
   * invisible and do not disturb always have them off.
   *
   * What it hides is the read, not the delivery - as on WhatsApp. That used to
   * be one tick for everything, because "delivered" was never a real step
   * (a message went from sent straight to read, so any double tick was the
   * read receipt in grey). Now delivery is recorded on its own
   * (20261203000000_delivered_receipts), and every read message was delivered
   * first, so a grey double tick says only that it reached their phone.
   */
  if ((status === 'read' || status === 'delivered') && !readReceiptsOn()) {
    return <CheckDoubleIcon size={14} className="text-text-tertiary" title={t('thread.delivered')} />;
  }

  /*
   * A clock, not a spinner.
   *
   * This was PINGO's own pulsing dot, which is a loading indicator - it says
   * "something is happening" and nothing about what. The clock is the first of
   * the three shapes every messenger draws in this exact corner, so it is
   * already understood before anybody is told: waiting, then sent, then seen.
   * The one place to be unoriginal is the thing a person checks fifty times a
   * day without looking properly.
   */
  if (status === 'sending') {
    // Turning while it waits, as in the approved design: a still clock reads as stuck.
    return (
      <ClockIcon
        size={13}
        className="animate-spin text-text-tertiary [animation-duration:1.6s]"
        title={t('thread.sending')}
      />
    );
  }

  if (status === 'failed') {
    return <span className="text-caption text-danger">{t('thread.notSent')}</span>;
  }

  if (status === 'read') {
    return <CheckDoubleIcon size={14} className="text-brand" title={t('thread.read')} />;
  }

  if (status === 'delivered') {
    return <CheckDoubleIcon size={14} className="text-text-tertiary" title={t('thread.delivered')} />;
  }

  return <CheckIcon size={14} className="text-text-tertiary" title={t('thread.sent')} />;
}
