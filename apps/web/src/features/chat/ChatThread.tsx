import {
  formatDayDivider,
  formatPresence,
  formatTime,
  formatTypingLabel,
  useChat,
  useMessages,
  useProfile,
  type CallKind,
  type Conversation,
  type Message,
  type VideoEdit,
} from '@pingo/core';
import {
  Avatar,
  AvatarStack,
  CheckIcon,
  ChevronLeftIcon,
  IconButton,
  ImageIcon,
  ThreadSkeleton,
  MoreIcon,
  PingoDot,
  cn,
} from '@pingo/ui';
import { CloseIcon } from '@pingo/ui';
import {
  type CSSProperties,
  Suspense,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';

import { useSharedElement } from '../../hooks/useSharedElement.js';
import { primeMessageSounds } from '../../lib/audio/message-sounds.js';
import { OLDER_THRESHOLD, shouldLoadOlder } from '../../lib/egress-rules.js';
import { getSupabaseClient } from '../../lib/supabase/client.js';
import { mentionsPingoAi, PINGO_AI_USER_ID } from '../ai/ai-mentions.js';
import { stopAi, useAiDraft, useAiMood, useAiStoppable } from '../ai/ai-draft.js';
import { AiContextRing } from '../ai/room/AiContextRing.js';
import { aiCommandsFor, parseAiCommand } from '../ai/ai-commands.js';
import { parseGroupPersonality, type GroupPersonalityId } from '../ai/group-personality.js';
import { GroupPersonalityCard } from '../ai/GroupPersonalityCard.js';
import { AiIdeas } from '../ai/AiIdeas.js';
import { PingoFlow } from '../ai/flow/PingoFlow.js';
import { reactWith, useFlowFace } from '../ai/flow/flow-face.js';
import { AiStatus } from '../ai/AiStatus.js';
import { AiPrivacyNotice } from '../ai/AiPrivacyNotice.js';
import { useCall } from '../calls/CallProvider.js';
import { useMutuals } from '../profile/useMutuals.js';
import { useT } from '../i18n/useT.js';
import { AchievementMark } from '../achievements/AchievementArt.js';
import { useAchievements } from '../achievements/useAchievements.js';
import { isMessageMenuOpen } from './context-menu/MessageContextMenu.js';
import { MessageMenu } from './context-menu/MessageMenu.js';
import { ReactionPills } from './context-menu/ReactionPills.js';
import { Composer, type MentionOption } from './Composer.js';
import { connectionTitle, useConnectionStatus } from '../connection/useConnectionStatus.js';
import { ConversationMenu } from './ConversationMenu.js';
import { DeleteMessagesSheet } from './DeleteMessagesSheet.js';
import { mediaTooLarge, type MediaKind } from '@pingo/core';

import { useConfirm } from '../../components/ConfirmProvider.js';
import { useIsBlocked } from '../safety/blocks.js';
import { learnNicknames, nicknameOf, useNickname } from './nicknames.js';
import { MessageBubble, quoteText } from './MessageBubble.js';
import { MessageSelectionBar } from './MessageSelectionBar.js';
import { startRain } from './rain.js';
import { EmojiRain } from './animated-emoji/EmojiRain.js';
import { rainEmoji } from './animated-emoji/emoji.js';
import { newestBigEmoji } from './animated-emoji/seen-emoji.js';
import { Greeting } from './animated-emoji/Greeting.js';
import { startRainSound } from './rain-sound.js';
import {
  chosenWallpaperId,
  customWallpaperPhoto,
  hydrateWallpaper,
  onWallpaperChange,
  rainScene,
  wallpaperCss,
  wallpaperIsDark,
  wallpaperIsLive,
  type WallpaperScope,
} from './wallpaper.js';
import { ContactSheet, EventSheet, LocationSheet } from './AttachSheets.js';
import { useBackStep } from '../navigation/useBackStep.js';
import { NewMessagesDivider } from './NewMessagesDivider.js';
import { probeKind, retypedAsAudio, type PickedKind } from './picked-media.js';
import type { PickedMedia } from './MediaSendSheet.js';
import { lazyNamed, lazySuspended } from '../../lib/lazy-named.js';
import { probeVideo, videoTooLong } from './media-variants.js';
import { SwipeableMessage } from './SwipeableMessage.js';
import { JumpToLatestButton } from './JumpToLatestButton.js';
import { ThreadSearchBar } from './ThreadSearchBar.js';
import { DisappearingSheet } from './DisappearingSheet.js';
import { readReceiptsOn } from '../settings/privacy-flags.js';
import { useListening } from '../music/listening.js';
import { ListenAlongBar } from '../music/ListenAlongBar.js';
import { MusicMark } from '../music/MusicMark.js';
import { useWatching, watchingLine } from '../tv/watching.js';
import { WatchAlongBar } from '../tv/WatchAlongBar.js';
import { Clapperboard, Menu, Mic, MicOff, Phone, PhoneOff, Sparkles, Zap } from 'lucide-react';
import { useRealtimeCall } from '../ai/realtime/useRealtimeCall.js';
import { useAiPrefs, useAiVoice } from '../ai/room/ai-prefs.js';
import { clearChatTray, setOpenChat } from '../notifications/chat-tray.js';
import { queueMedia } from './media-outbox.js';
import { LiveDrawState } from '../draw/live-draw.js';
import { DrawingLayer } from './DrawingLayer.js';
import { LiveDrawOverlay } from './LiveDrawOverlay.js';
import { PendingMedia } from './PendingMedia.js';

// Sheets this screen can open, fetched the first time one is opened rather than
// with the thread, which is on the path of every launch.
const AiProfileSheet = lazyNamed(() => import('../ai/AiProfileSheet.js'), 'AiProfileSheet');
const VoiceCall = lazyNamed(() => import('../ai/VoiceCall.js'), 'VoiceCall');
const AiSettingsPage = lazyNamed(() => import('../ai/room/AiSettingsPage.js'), 'AiSettingsPage');
const AiDrawer = lazyNamed(() => import('../ai/room/AiDrawer.js'), 'AiDrawer');
const GroupInfoSheet = lazyNamed(() => import('./GroupInfoSheet.js'), 'GroupInfoSheet');
const ChatInfo = lazyNamed(() => import('./ChatInfo.js'), 'ChatInfo');
const SketchPad = lazyNamed(() => import('./SketchPad.js'), 'SketchPad');
const MediaSendSheet = lazyNamed(() => import('./MediaSendSheet.js'), 'MediaSendSheet');
const SharedMediaSheet = lazySuspended(() => import('./SharedMediaSheet.js'), 'SharedMediaSheet');
const AiOnboardingSheet = lazySuspended(() => import('../ai/AiOnboardingSheet.js'), 'AiOnboardingSheet');

/**
 * An open conversation: header, scrolling thread, composer.
 *
 * Layout is a three-part column with a single scroll region in the middle, so the
 * header and composer stay fixed while messages move. This is what lets the
 * composer sit against the keyboard on a phone without JavaScript measuring
 * anything.
 *
 * Autoscroll is intentionally conditional: it follows new messages only when the
 * user is already near the bottom. Yanking someone away from history they are
 * reading to show them a new arrival is one of the rudest things a chat app can
 * do.
 */

export interface ChatThreadProps {
  conversation: Conversation;
  /** Renders the back button. Off in the desktop two-pane layout. */
  showBack?: boolean;
  className?: string;
}

/** How close to the bottom counts as "following the conversation", in px. */
const FOLLOW_THRESHOLD = 120;



/**
 * A microphone that breathes, for "recording a voice note".
 *
 * Deliberately not the typing dots. Dots mean words are on the way; this is a
 * different promise, and a receiver who reads it as text will keep waiting for
 * text. The pulse is CSS rather than a timer so it costs nothing and stops with
 * the element.
 *
 * `motion-reduce` drops the animation and leaves the icon, because the
 * information is the microphone, not the movement.
 */
/**
 * @param size in pixels. Small beside the name in the header, larger where it
 * stands alone in the thread - with no bubble and no words around it, the mark
 * has to carry the meaning by itself, and at 12px it reads as a speck.
 */
/**
 * What the assistant is doing right now, in one line that changes as it does.
 *
 * Answering is the longest thing PINGO does on somebody's behalf - seconds, not
 * the instant before a sentence lands - and the typing dots spend all of it
 * promising words. This says the true thing instead, in a shape nobody has to
 * learn: a mark, and a sweep of light crossing the words the way every loading
 * state on the web has for a decade.
 *
 * The words come from the server as each stage is reached, so the line is a
 * report and not a story told by a timer here.
 *
 * The sweep is the one place a shimmer is right. `Skeleton` deliberately
 * refuses one because it cannot know about progress; here the wait is real,
 * bounded and already under way, and movement is what separates "working" from
 * "stuck".
 *
 * `motion-reduce` drops the sweep and leaves the words, because the
 * information is the sentence, not the light.
 */
/**
 * What each stage is called, in words somebody waiting would use.
 *
 * Plain and present tense. "Invoking inference endpoint" is the app admiring
 * its own plumbing; "thinking" is what a person wants to know. 'reconsidering'
 * earns its place - it is a second complete model call, two thirds of a slow
 * turn, and without a name for it the wait looks like nothing happening.
 */
const AI_STAGES = {
  remembering: 'saving that for later',
  reading: 'catching up on our chat',
  thinking: 'thinking',
  reconsidering: 'thinking that through again',
  reading_reply: 'reading it back',
  polishing: 'tidying that up',
  drawing: 'drawing your picture',
  uploading: 'sending it over',
  writing: 'writing',
  searching: 'searching the web',
  looking: 'looking at your photo',
  reading_file: 'reading your file',
} as const;

/** Under the call's controls: who has the floor. */
const ACTIVITY_LINE: Record<string, string> = { listening: 'Listening…', thinking: 'Thinking…', talking: 'Speaking…' };

/** What PINGO AI is doing, as Muse says it under its name: a small picture and a few words. */
const ROOM_STATUS: Record<string, [string, string]> = {
  remembering: ['🧠', 'Remembering…'],
  reading: ['💭', 'Reading the chat…'],
  thinking: ['💭', 'Thinking…'],
  reconsidering: ['🤔', 'Thinking again…'],
  reading_reply: ['💭', 'Checking…'],
  polishing: ['✨', 'Polishing…'],
  searching: ['🔎', 'Searching the web…'],
  looking: ['👀', 'Looking at your photo…'],
  reading_file: ['📄', 'Reading your file…'],
  drawing: ['🎨', 'Creating an image…'],
  uploading: ['🎨', 'Finishing the image…'],
  writing: ['✍️', 'Writing…'],
};

function AiActivity({ label = 'drawing your picture' }: { label?: string }) {
  return (
    <span className="inline-flex items-center gap-2" role="status">
      <ImageIcon size={16} className="shrink-0 text-brand" aria-hidden />
      <span
        className={cn(
          'bg-clip-text text-transparent',
          'bg-[linear-gradient(100deg,var(--color-text-secondary)_35%,var(--color-brand)_50%,var(--color-text-secondary)_65%)]',
          'bg-[length:220%_100%] animate-ai-sweep',
          'motion-reduce:animate-none motion-reduce:bg-none motion-reduce:text-text-secondary',
        )}
      >
        {label}
      </span>
      {/*
        The visible words are already the whole message, so this only adds who
        is doing it - a screen reader meets "thinking…" with no idea whose.
      */}
      <span className="sr-only">PINGO is {label}.</span>
    </span>
  );
}

/** One frame of the wave: a line across the box whose bends sit at `phase`, calmer at both ends. */
function wavePath(phase: number): string {
  const points: string[] = [];
  for (let i = 0; i <= 24; i += 1) {
    const t = i / 24;
    const x = 2 + t * 24;
    const y = 7 + Math.sin(t * Math.PI * 2.5 + phase) * 4.2 * Math.sin(t * Math.PI) ** 0.7;
    points.push(`${i === 0 ? 'M' : 'L'}${x.toFixed(2)} ${y.toFixed(2)}`);
  }
  return points.join(' ');
}
const WAVE_FRAMES = [0, 1, 2, 3, 4].map((k) => wavePath((k * Math.PI * 2) / 4));

/**
 * A line being drawn, for somebody with the sketch pad open: it stays where it
 * is and wriggles, the way a snake moves, the bends passing along it.
 */
function SketchPulse({ size = 14 }: { size?: number }) {
  return (
    <svg aria-hidden viewBox="0 0 28 14" width={size * 2} height={size} fill="none" className="text-brand">
      <path d={WAVE_FRAMES[0]!} stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round">
        <animate attributeName="d" values={WAVE_FRAMES.join(';')} dur="1.1s" repeatCount="indefinite" />
      </path>
    </svg>
  );
}

function RecordingPulse({ size = 12 }: { size?: number }) {
  return (
    <span
      aria-hidden
      className="relative inline-flex items-center justify-center text-brand"
      style={{ width: size, height: size }}
    >
      <span
        className="absolute inline-flex animate-mic-breath rounded-full bg-brand/40 motion-reduce:hidden"
        style={{ width: size, height: size }}
      />
      <svg
        viewBox="0 0 24 24"
        className="relative animate-mic-settle motion-reduce:animate-none"
        style={{ width: size, height: size }}
        fill="currentColor"
      >
        <path d="M12 14a3 3 0 0 0 3-3V5a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3Z" />
        <path d="M18 11a6 6 0 0 1-12 0H4a8 8 0 0 0 7 7.94V22h2v-3.06A8 8 0 0 0 20 11h-2Z" />
      </svg>
    </span>
  );
}

/** Messages drawn at once, and how many more each reach of the top adds. */
const WINDOW = 40;

export function ChatThread({
  conversation,
  showBack = false,
  className,
}: ChatThreadProps) {
  const { currentUser, users, service, conversations } = useChat();
  const t = useT();
  const confirm = useConfirm();

  /**
   * Refuses a file that is too large, out loud.
   *
   * Said before the upload starts rather than after it fails, and it names the
   * limit and the file's own size - "too large" with neither is a dead end. The
   * service checks again before uploading, because not every path into it comes
   * through this screen; this is the one that can explain itself.
   */
  const refuseIfTooLarge = async (file: File, kind: MediaKind): Promise<boolean> => {
    const complaint = mediaTooLarge(file.size, kind);
    if (!complaint) return false;
    await confirm({
      title: 'That file is too large',
      description: complaint,
      confirmLabel: 'OK',
    });
    return true;
  };
  /**
   * Refuses a clip that runs past the duration ceiling, out loud.
   *
   * The twin of `refuseIfTooLarge` for the dimension size cannot see: the web
   * cannot re-encode, so an hour-long screen recording would otherwise leave
   * as hundreds of megabytes every recipient then downloads. Probed from the
   * container header (kilobytes, not the clip), and silent when the probe
   * fails - an unknown duration is sent as today, not refused on suspicion.
   */
  const refuseIfTooLong = async (file: File): Promise<boolean> => {
    const shape = await probeVideo(file).catch(() => undefined);
    const complaint = shape ? videoTooLong(shape.durationSeconds) : undefined;
    if (!complaint) return false;
    await confirm({
      title: 'That video is too long',
      description: complaint,
      confirmLabel: 'OK',
    });
    return true;
  };

  /**
   * What was picked, sorted and checked, ready for the send page.
   *
   * Audio and anything unrecognised go straight out as documents (whole bytes,
   * original name) - the send page is for pictures and clips. Size and length
   * are checked for every one; the first refusal stops the batch with a
   * sentence. Kinds are probed, not read off the type: Android reports an
   * audio-only `.m4a` as `video/mp4`, and a keyboard's stickers are WebP.
   */
  const vetMedia = async (chosen: File[]): Promise<PickedMedia[]> => {
    const kinds = await Promise.all(chosen.map((file) => probeKind(file)));
    const of = (want: PickedKind) => chosen.filter((_, index) => kinds[index] === want);
    const images = of('image');
    const videos = of('video');
    const files = [...of('audio').map(retypedAsAudio), ...of('file')];

    const oversized = [
      ...videos.filter((file) => mediaTooLarge(file.size, 'file')),
      ...files.filter((file) => mediaTooLarge(file.size, 'file')),
      ...images.filter((file) => mediaTooLarge(file.size, 'photo')),
    ];
    if (oversized[0]) {
      void refuseIfTooLarge(oversized[0], images.includes(oversized[0]) ? 'photo' : 'file');
      return [];
    }
    for (const file of videos) {
      if (await refuseIfTooLong(file)) return [];
    }
    for (const file of files) {
      void service.sendMessage({ conversationId: conversation.id, body: '', document: { file } });
    }
    // In the order they were picked, pictures and clips mixed.
    return chosen
      .map((file, index) => ({ file, kind: kinds[index] }))
      .filter((m): m is PickedMedia => m.kind === 'image' || m.kind === 'video');
  };
  const {
    messages,
    receipts,
    groups: allGroups,
    loading,
    loadingOlder,
    hasOlder,
    loadOlder,
    send,
    sendSticker,
  } = useMessages(conversation.id);
  // Drawings are laid over the thread (`DrawingLayer`), not set in its flow.
  const groups = useMemo(
    () => allGroups.map((group) => group.filter((m) => !m.photo?.drawing)).filter((group) => group.length > 0),
    [allGroups],
  );
  /*
   * Only the newest messages are drawn: 40, and 40 more each time the reader
   * reaches the top. A long thread used to put every bubble it had loaded on
   * the page, and every send redrew all of them (twice: once optimistic, once
   * confirmed), which is what made the composer lag after a lot of chatting.
   * The rest stay in memory and come back from there, not from the server.
   */
  const [shown, setShown] = useState(WINDOW);
  useEffect(() => setShown(WINDOW), [conversation.id]);
  const visibleGroups = useMemo(() => {
    let count = 0;
    let start = groups.length;
    while (start > 0 && count < shown) {
      start -= 1;
      count += groups[start]!.length;
    }
    if (start === 0 && count <= shown) return groups;
    // One person's long run is one group: cut inside it, keeping its newest messages.
    const first = groups[start]!;
    const over = count - shown;
    return over > 0 ? [first.slice(over), ...groups.slice(start + 1)] : groups.slice(start);
  }, [groups, shown]);
  const hiddenGroups = groups.reduce((n, g) => n + g.length, 0) - visibleGroups.reduce((n, g) => n + g.length, 0);
  const hiddenRef = useRef(0);
  hiddenRef.current = hiddenGroups;
  const [growing, setGrowing] = useState(false);
  // Nicknames are messages; whatever this thread has loaded is learned (see nicknames.ts).
  useEffect(() => learnNicknames(conversation.id, messages), [conversation.id, messages]);
  const { startCall, startGroupCall, joinGroupCall, call: activeCall } = useCall();
  const navigate = useNavigate();
  const galleryRef = useRef<HTMLInputElement>(null);
  /** Pictures chosen but not yet sent - the composer owns them until then. */
  const [pending, setPending] = useState<PickedMedia[]>();
  const { profile: mine, service: profileService } = useProfile();

  /*
   * 480p unless this account has premium and asked for HD.
   *
   * The same rule the photo path follows, and the same default: HD is the
   * exception somebody chooses, not the setting they have to remember to turn
   * off. On the web this is always the original - there is no encoder in the
   * DOM - which `toStandardVideo` reports by handing the file straight back.
   */
  /*
   * Original quality for everyone now: chat video is capped at a minute
   * instead (`MAX_VIDEO_SECONDS`), which is what keeps it a sensible size.
   */
  const standardVideo = useCallback(async (file: File) => file, []);
  const documentRef = useRef<HTMLInputElement>(null);
  /** Which of the three small attach sheets is open, if any. */
  const [sheet, setSheet] = useState<'location' | 'contact' | 'event' | 'draw'>();
  const mutuals = useMutuals();

  /**
   * What the next send answers, if anything.
   *
   * Held here rather than in the composer because Reply is chosen from a menu
   * over the thread, and the composer would otherwise need to be told about a
   * gesture that happens nowhere near it.
   */
  const [replyTo, setReplyTo] = useState<Message>();

  /**
   * Ask again, with the message that produced this answer.
   *
   * The prompt is the last thing a person said before the assistant spoke, so
   * that is what is searched for - walking back past the assistant's own
   * bubbles, since one turn can produce several. Nothing happens when there is
   * nothing to re-ask, which is the opening greeting and only that.
   */
  const regenerate = useCallback(
    (reply: Message) => {
      const index = messages.findIndex((m) => m.id === reply.id);
      if (index < 0) return;
      for (let i = index - 1; i >= 0; i -= 1) {
        const candidate = messages[i]!;
        if (candidate.authorId === PINGO_AI_USER_ID) continue;
        // In a group, the question is the last message that tagged it, not whatever was said last.
        if (conversation.kind !== 'ai' && conversation.kind !== 'direct' && !mentionsPingoAi(candidate.body)) continue;
        const body = candidate.body.trim();
        if (body) void service.regenerateAiReply?.(conversation.id, body).catch(() => undefined);
        return;
      }
    },
    [messages, service, conversation.id, conversation.kind],
  );

  /**
   * Message ids picked out, or undefined when the thread is being read normally.
   *
   * Undefined rather than an empty set, so "am I selecting?" and "have I picked
   * anything?" stay separate questions - a selection you have emptied is still
   * a selection, and dropping out of the mode the moment the last message is
   * unticked would take the header away mid-decision.
   */
  const [selection, setSelection] = useState<Set<string> | undefined>();
  /** Telegram's delete question for the selected messages, in a one to one chat. */
  const [askDelete, setAskDelete] = useState(false);

  /** Whether the header is currently a search over this thread. */
  const [searching, setSearching] = useState(false);

  /** Whether the media/docs/links sheet is open over the thread. */
  const [sharedMedia, setSharedMedia] = useState(false);

  /** Whether the disappearing-messages timer is being changed. */
  const [disappearing, setDisappearing] = useState(false);

  const toggleSelected = (id: string) =>
    setSelection((current) => {
      if (!current) return current;
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  // Leaving the thread, or the conversation changing underneath it, ends the
  // selection - ids from one conversation mean nothing in another.
  useEffect(() => {
    setSelection(undefined);
    setSearching(false);
    setSharedMedia(false);
    setDisappearing(false);
  }, [conversation.id]);

  /*
   * Selecting messages is a mode the thread is in, and replying is a state the
   * composer is in. Back leaves the innermost of them rather than the
   * conversation - the same thing their own × does, and what Back does in
   * every other app that has a selection mode.
   */
  useBackStep(selection !== undefined, () => setSelection(undefined));
  useBackStep(searching, () => setSearching(false));
  useBackStep(replyTo !== undefined, () => setReplyTo(undefined));

  /**
   * The wallpaper, and a repaint when it is changed elsewhere.
   *
   * Scoped to this conversation: DMs/AI read localStorage (and IndexedDB for
   * photos); groups/communities read the shared fields on the conversation so
   * one member's pick repaints every open client via realtime.
   */
  const wallpaperScope = useMemo((): WallpaperScope => {
    const shared =
      conversation.kind === 'group' || conversation.kind === 'community';
    return {
      conversationId: conversation.id,
      shared,
      ...(conversation.wallpaperId ? { serverWallpaperId: conversation.wallpaperId } : {}),
      ...(conversation.wallpaperPhotoUrl
        ? { serverWallpaperPhotoUrl: conversation.wallpaperPhotoUrl }
        : {}),
    };
  }, [
    conversation.id,
    conversation.kind,
    conversation.wallpaperId,
    conversation.wallpaperPhotoUrl,
  ]);

  const [wallpaperTick, setWallpaperTick] = useState(0);
  useEffect(() => {
    // Groups: also pull the shared photo into IndexedDB so GIF display matches DMs
    // (blob URL of original bytes, not a frozen CSS/server still).
    hydrateWallpaper(
      conversation.id,
      conversation.kind === 'group' || conversation.kind === 'community'
        ? conversation.wallpaperPhotoUrl
        : undefined,
    );
    return onWallpaperChange((changedId) => {
      if (!changedId || changedId === conversation.id) {
        setWallpaperTick((n) => n + 1);
      }
    });
  }, [conversation.id, conversation.kind, conversation.wallpaperPhotoUrl]);

  const wallpaper = useMemo(() => {
    const id = chosenWallpaperId(wallpaperScope);
    const photo = id === 'custom' ? customWallpaperPhoto(wallpaperScope) : undefined;
    return {
      css: wallpaperCss(wallpaperScope),
      /** Custom photo URL for an <img> layer (GIF-safe). Absent on presets. */
      photo,
      dark: wallpaperIsDark(wallpaperScope),
      live: wallpaperIsLive(wallpaperScope),
      scene: rainScene(wallpaperScope),
    };
  }, [wallpaperTick, wallpaperScope]);

  /*
   * The rain, when it is raining.
   *
   * Its own canvas behind everything, started and stopped with the choice. The
   * effect owns its frame loop and stops itself when the tab is hidden or the
   * thread scrolls out of view - see `rain.ts` - so there is nothing to
   * coordinate here beyond handing it a canvas and taking it away again.
   */
  const rainRef = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (!wallpaper.live || !rainRef.current) return;
    const handle = startRain(rainRef.current, wallpaper.scene ? { image: wallpaper.scene } : {});
    // The sound belongs to the same lifetime: it starts with the rain and it
    // stops when you leave the conversation, not when you leave the app.
    const sound = startRainSound();
    return () => {
      handle.stop();
      sound.stop();
    };
  }, [wallpaper.live, wallpaper.scene, wallpaperTick]);

  /*
   * The avatar that was pressed, arriving.
   *
   * The header's own avatar is transformed back to where the row's was and the
   * transform animated away, so there is one avatar rather than a clone flying
   * over everything. Silent when nothing was pressed - a thread opened from a
   * notification or a reload has nothing to travel from.
   */
  const headerAvatar = useRef<HTMLSpanElement>(null);
  /*
   * The ref goes on a wrapper rather than on `Avatar` itself, which is not a
   * forwardRef - and making it one to satisfy a navigation transition would
   * push a concern about routing down into a primitive that has nothing to do
   * with it.
   */
  useSharedElement(headerAvatar, `chat-avatar:${conversation.id}`);

  /** Group info: the roster, the roles and the invite link. */
  const [groupInfo, setGroupInfo] = useState(false);
  /** The info page: the person or the group, and what can be done about this chat. */
  const [infoOpen, setInfoOpen] = useState(false);

  /*
   * The header and the composer float over the thread, and the thread runs
   * under both - the way it does on iOS. Their heights are measured, not
   * assumed: the composer grows with a reply preview, a draft, a picker.
   */
  const headerRef = useRef<HTMLElement>(null);
  const composerRef = useRef<HTMLDivElement>(null);
  const [chrome, setChrome] = useState({ top: 72, bottom: 76 });
  useEffect(() => {
    const header = headerRef.current;
    const composer = composerRef.current;
    if (!header || !composer) return;
    const measure = () =>
      setChrome({ top: header.offsetTop + header.offsetHeight, bottom: composer.offsetHeight });
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(header);
    observer.observe(composer);
    return () => observer.disconnect();
  }, []);
  const netTitle = connectionTitle(useConnectionStatus(), t);

  // Cleared when the thread changes: a reply aimed at another conversation
  // would attach to whatever is open now.
  useEffect(() => setReplyTo(undefined), [conversation.id]);

  /*
   * Warms the next send while the reader reads. Recipient keys are the slow
   * half of sealing, and fetching them the moment the thread opens - beside
   * the history load, not after it - means the first message usually seals
   * against a warm cache instead of paying three round trips mid-send.
   */
  useEffect(() => {
    void service.warmThread?.(conversation.id).catch(() => undefined);
  }, [service, conversation.id]);

  /*
   * Open the audio path on the first touch anywhere in the thread.
   *
   * A browser starts an `AudioContext` suspended until a gesture, and the first
   * use after that costs a few milliseconds of device setup. Spending it here
   * means the first message is not the one that sounds late — which is the one
   * an impression is formed on. Once is enough, so it removes itself.
   */
  useEffect(() => {
    const prime = () => primeMessageSounds();
    window.addEventListener('pointerdown', prime, { once: true, passive: true });
    window.addEventListener('keydown', prime, { once: true });
    return () => {
      window.removeEventListener('pointerdown', prime);
      window.removeEventListener('keydown', prime);
    };
  }, []);

  // Reset jump / new-message session when switching threads.
  useEffect(() => {
    setAwayFromBottom(false);
    setNewSession(undefined);
    setDividerAtId(undefined);
    lastTrackedNewestRef.current = undefined;
    followingRef.current = true;
  }, [conversation.id]);

  /** Resolves a quoted message against the loaded page. */
  const byId = useMemo(() => new Map(messages.map((m) => [m.id, m])), [messages]);

  const nameOf = (userId: string) =>
    userId === currentUser?.id
      ? 'You'
      : nicknameOf(conversation.id, userId) ?? users.find((u) => u.id === userId)?.name;

  const personOf = (userId: string) => users.find((u) => u.id === userId);

  const prefersReducedMotion = useCallback(() => {
    if (typeof window === 'undefined') return false;
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  }, []);

  /** Scrolls the original into view and marks it, for a beat. */
  const jumpTo = useCallback(
    (messageId: string) => {
      const target = document.getElementById(`message-${messageId}`);
      if (!target) {
        // Further back than what is drawn: draw everything held, then look again.
        if (hiddenRef.current > 0) {
          setShown(Number.MAX_SAFE_INTEGER);
          requestAnimationFrame(() => requestAnimationFrame(() => jumpTo(messageId)));
        }
        return;
      }
      target.scrollIntoView({
        behavior: prefersReducedMotion() ? 'auto' : 'smooth',
        block: 'center',
      });
      // A flash rather than a lasting highlight: it answers "which one" and then
      // gets out of the way.
      if (!prefersReducedMotion()) {
        target.animate(
          [{ opacity: 1 }, { opacity: 0.45 }, { opacity: 1 }],
          { duration: 600, easing: 'ease-in-out' },
        );
      }
    },
    [prefersReducedMotion],
  );

  const scrollRef = useRef<HTMLDivElement>(null);
  const bottomRef = useRef<HTMLDivElement>(null);
  /** Whether the user was at the bottom *before* this render's new content. */
  const followingRef = useRef(true);
  /** React state mirror of followingRef so the jump button can re-render. */
  const [awayFromBottom, setAwayFromBottom] = useState(false);
  /*
   * The composer grew or shrank (emoji panel, reply bar, a longer draft), and
   * with it the space the thread is padded by. Somebody at the latest message
   * stays at it, in the same frame, rather than having it slide under the
   * panel. Before paint, and before the scroll event that would mark them as
   * "scrolled up", so `followingRef` still says where they were.
   */
  useLayoutEffect(() => {
    const el = scrollRef.current;
    if (el && followingRef.current) el.scrollTop = el.scrollHeight;
  }, [chrome.bottom]);
  /** PINGO AI's reply as it is being written, shown as a bubble that grows. */
  const aiDraft = useAiDraft(conversation.id);
  const aiStoppable = useAiStoppable(conversation.id);
  // A reply being written grows at the bottom; keep it in view unless they scrolled up to read.
  useEffect(() => {
    if (!aiDraft || awayFromBottom) return;
    bottomRef.current?.scrollIntoView({ block: 'end' });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [aiDraft]);

  /**
   * New-messages session: one pin, one count, while the reader is away.
   * Cleared at the bottom (which the jump button scrolls to).
   */
  const [newSession, setNewSession] = useState<
    { firstId: string; count: number } | undefined
  >();
  /** Message id that currently hosts the in-thread "New Messages" divider. */
  const [dividerAtId, setDividerAtId] = useState<string | undefined>();
  const lastTrackedNewestRef = useRef<string | undefined>(undefined);

  const partner =
    conversation.kind === 'direct'
      ? users.find(
          (u) => conversation.participantIds.includes(u.id) && u.id !== currentUser?.id,
        )
      : undefined;
  // A direct chat is titled by the nickname you gave them, if you did.
  const partnerNickname = useNickname(conversation.id, partner?.id);
  const headerTitle = partnerNickname ?? conversation.title;
  // Blocked: no composer, and the way back (features/safety/blocks.ts).
  const partnerBlocked = useIsBlocked(partner?.id);

  /**
   * PINGO AI is a person-shaped thread: no calls, no E2EE lock line, settings
   * instead of a profile. Everything else reuses the same chat chrome.
   */
  const isAi = conversation.kind === 'ai';
  /** full: never set up. about: set up before the interests steps existed, and has not answered or skipped them yet. */
  const [aiOnboarding, setAiOnboarding] = useState<false | 'full' | 'about'>(false);
  const [aiProfileOpen, setAiProfileOpen] = useState(false);

  useEffect(() => {
    if (!isAi || !currentUser) return;
    // Dev only: ?ai-onboarding=about (or =full) opens the sheet as a preview that saves nothing.
    const asked = import.meta.env.DEV ? new URLSearchParams(location.search).get('ai-onboarding') : null;
    if (asked === 'about' || asked === 'full') {
      setAiOnboarding(asked);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const { data, error } = await getSupabaseClient()
          .from('ai_profiles')
          .select('onboarded_at, about_done_at')
          .eq('user_id', currentUser.id)
          .maybeSingle();
        // Missing table / offline: skip the sheet rather than block chat.
        if (cancelled || error) return;
        if (!data?.onboarded_at) setAiOnboarding('full');
        // Asked again on every open until they answer or skip it; closing it is not either.
        else if (!(data as { about_done_at?: string | null }).about_done_at) setAiOnboarding('about');
      } catch {
        /* offline / not configured */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [isAi, currentUser?.id, conversation.id]);

  /*
   * A direct call needs a mutual follow; a group call does not.
   *
   * `mutuals` is undefined while loading, so the buttons are not briefly
   * disabled on first render - a control that flickers to disabled reads as
   * broken rather than as loading.
   *
   * The rule for a direct call is that a stranger must not be able to make your
   * phone ring. Being in a group is already the answer to that: you were either
   * added by a friend or you walked in through a link, and either way you
   * agreed to be in the room. Requiring friendship *inside* the room would mean
   * a group of six where four people can be called and two cannot, which is not
   * a privacy rule - it is a broken button.
   *
   * AI has no ringing - the call buttons are omitted entirely, not greyed out.
   */
  const isGroup = conversation.kind !== 'direct' && !isAi;
  const [voiceCall, setVoiceCall] = useState(false);

  /*
   * Arriving already talking.
   *
   * Holding the line under the dock lands here with `voice` on the navigation
   * state rather than opening a call of its own - the call needs this thread's
   * `askByVoice`, so the gesture asks the thread to open it. The state is
   * replaced away immediately: without that, a back gesture returning to this
   * route would open the call a second time, which is a phone call you did not
   * make.
   */
  const location = useLocation();
  useEffect(() => {
    if (!isAi) return;
    if (!(location.state as { voice?: boolean } | null)?.voice) return;
    setVoiceCall(true);
    navigate(location.pathname, { replace: true, state: null });
  }, [isAi, location.pathname, location.state, navigate]);

  /*
   * The current messages, readable from inside an async loop.
   *
   * `askByVoice` waits for a reply that arrives after it started, and a closure
   * over `messages` would be looking at the list as it was when the turn began -
   * which never contains the answer.
   */
  const messagesRef = useRef(messages);
  messagesRef.current = messages;

  /**
   * A spoken turn, sent the way a typed one is.
   *
   * The transcript goes through `sendMessage`, so it lands in the thread, gets
   * the same model routing, the same memory and the same filters - and the
   * conversation is still there afterwards to scroll back through. A separate
   * path for voice would be a second assistant to keep in step with the first.
   *
   * The reply is then waited for rather than returned, because the send does
   * not carry one: the answer arrives as a message like any other. Polling the
   * rendered list is the honest way to see it - that is the same list the
   * person would be reading.
   */
  const askByVoice = useCallback(
    async (
      spoken: string,
      onStage?: (stage: string) => void,
      onSentence?: (sentence: string) => void,
    ): Promise<string | undefined> => {
      const before = Date.now();
      /*
       * `voice` on the draft, not a second call.
       *
       * Sending is already what asks the assistant, so a separate "ask aloud"
       * would have produced two replies to one sentence. The flag rides along
       * and the function drops its retry and its follow-up question - the retry
       * alone measured at 13.6 seconds, which on a call is dead air.
       */
      /*
       * The stage the function reports is forwarded straight to the call
       * screen, so the longest silence in the exchange says what it is doing
       * rather than "thinking" for all of it.
       */
      if (onStage) {
        const off = service.subscribe?.((event) => {
          if (event.type === 'typing:changed' && event.conversationId === conversation.id) {
            const stage = event.activity;
            if (stage && stage !== 'typing' && stage !== 'recording') {
              onStage(AI_STAGES[stage as keyof typeof AI_STAGES] ?? String(stage));
            }
          }
        });
        // Released when the turn ends, whichever way it ends.
        window.setTimeout(() => off?.(), 60_000);
      }

      await service.sendMessage({
        conversationId: conversation.id,
        body: spoken,
        spokenAloud: true,
        ...(onSentence ? { onSentence } : {}),
      });

      // Generous, because a heavy question routes to the 120B and can take a
      // retry on top. Giving up early would look like PINGO ignoring them.
      const deadline = before + 60_000;
      while (Date.now() < deadline) {
        const reply = messagesRef.current.find(
          (m) => m.authorId === PINGO_AI_USER_ID && m.createdAt >= before && m.body.trim(),
        );
        if (reply) return reply.body;
        /*
         * A tenth of a second. This loop sits between the answer existing and
         * the voice starting, so its interval is latency in the most literal
         * sense - the old 400 ms added a fifth of a second on average to every
         * spoken turn for nothing.
         */
        await new Promise((r) => setTimeout(r, 100));
      }
      return undefined;
    },
    [service, conversation.id],
  );

  const canCall = isAi
    ? true
    : isGroup
      ? conversation.participantIds.length > 1
      : Boolean(partner && mutuals?.has(partner.id));

  /**
   * Why calling is unavailable, in a sentence. Undefined when it is available.
   *
   * The rule itself is not new, calls have always needed a mutual follow, but
   * it was expressed only as a greyed-out icon, which reads as the feature
   * being broken rather than as a condition the user can do something about.
   */
  const callBlockedReason = canCall
    ? undefined
    : isGroup
      ? 'There is nobody else in this group yet.'
      : mutuals === undefined
        ? 'Checking whether you can call…'
        : `You and ${partner?.name ?? 'they'} need to follow each other before you can call.`;

  /** Shown when someone presses a call button that cannot do anything. */
  const [callNotice, setCallNotice] = useState<string>();

  /**
   * Places the call this thread is for - one person, or the whole room.
   *
   * One function rather than a ternary at each of the three call sites, because
   * the three sites are the voice button, the video button and the menu, and
   * they must never disagree about what "call" means here.
   */
  const placeCall = (kind: CallKind) => {
    if (!canCall) {
      setCallNotice(callBlockedReason);
      return;
    }

    if (isGroup) {
      void startGroupCall(
        conversation.id,
        conversation.title,
        conversation.participantIds,
        kind,
      );
      return;
    }

    // The conversation authorises the room token - see `startCall`.
    /*
     * The assistant's call is not a call.
     *
     * There is no room, no ringing and nobody to answer - it is the microphone,
     * two models and a speaker, all on this device and two edge functions. So
     * it opens its own screen rather than going anywhere near LiveKit, and only
     * audio: there is nothing to look at.
     */
    if (isAi) {
      setVoiceCall(true);
      return;
    }
    if (partner) void startCall(partner.id, partner.name, kind, conversation.id);
  };

  useEffect(() => {
    if (!callNotice) return;
    const timer = window.setTimeout(() => setCallNotice(undefined), 4000);
    return () => window.clearTimeout(timer);
  }, [callNotice]);

  const members = users.filter((u) => conversation.participantIds.includes(u.id));
  const isTyping = conversation.typingUserIds.length > 0;
  const isRecording = isTyping && conversation.typingActivity === 'recording';
  /** The other person has the sketch pad open over this chat. */
  const isSketching = isTyping && conversation.typingActivity === 'sketching';
  /*
   * Everything the assistant reports about itself, as opposed to the two
   * things a person can be doing. One list, so adding a stage is one edit.
   */
  const aiStage =
    isTyping && conversation.typingActivity && conversation.typingActivity in AI_STAGES
      ? (conversation.typingActivity as keyof typeof AI_STAGES)
      : undefined;
  /** AI has no contact row - still show a normal typing line, not a blank. */
  const typingLabel = isAi
    ? 'typing…'
    : formatTypingLabel(conversation.typingUserIds, users, conversation.typingActivity);

  /* Pingo Flow, at the top of PINGO AI's chat: its face follows what PINGO AI is doing. */
  const lastAiReply = isAi ? [...messages].reverse().find((m) => m.authorId === PINGO_AI_USER_ID) : undefined;
  const liveMood = useAiMood(conversation.id);
  const aiPrefs = useAiPrefs();
  const flow = useFlowFace({
    stage: isAi ? aiStage : undefined,
    writing: isAi && Boolean(aiDraft),
    lastReplyId: lastAiReply?.id,
    lastReplyMood: liveMood ?? lastAiReply?.aiMeta?.mood,
  });

  /* A live call with PINGO AI over OpenAI Realtime: Pingo Flow listens and talks with the audio. */
  const call = useRealtimeCall({ trackLevels: false });
  const callVoice = useAiVoice();
  const onCall = call.state === 'connecting' || call.state === 'connected';
  // A failed call says why for a few seconds, then the capsule goes back to normal.
  const [callError, setCallError] = useState(false);
  useEffect(() => {
    if (call.state !== 'error') return;
    setCallError(true);
    const timer = window.setTimeout(() => setCallError(false), 6000);
    return () => window.clearTimeout(timer);
  }, [call.state]);
  const flowNow = onCall
    ? call.state === 'connecting'
      ? { face: 'default' as const, mode: 'idle' as const }
      : call.activity === 'talking'
        ? { face: 'talking' as const, mode: 'talking' as const }
        : call.activity === 'thinking'
          ? { face: 'thinking' as const, mode: 'idle' as const }
          : { face: 'listening' as const, mode: 'listening' as const }
    : flow;
  const [composerPrefill, setComposerPrefill] = useState<{ text: string }>();
  const [aiMenu, setAiMenu] = useState<'menu' | 'settings'>();
  // A short line over the composer after /goal adds one.
  const [goalNote, setGoalNote] = useState<string>();
  useEffect(() => {
    if (!goalNote) return;
    const timer = window.setTimeout(() => setGoalNote(undefined), 3500);
    return () => window.clearTimeout(timer);
  }, [goalNote]);

  /*
   * The "Seen" line, the way Instagram does it.
   *
   * Only under the *last* message, and only while it is still mine. A reply is
   * a stronger acknowledgement than a receipt, so once they answer, the line
   * goes - leaving it there would be telling you something their own message
   * already told you, and it would stack up down a long thread as a row of
   * receipts for messages nobody is waiting on any more.
   *
   * Ticks are unaffected: those stay on every message, which is where you look
   * when you want the history rather than the latest word.
   */
  const seen = useMemo(() => {
    // The same trade as the ticks: with this account's receipts off - which is
    // every moment it is invisible or on do not disturb - nobody else's are
    // shown here either.
    if (!readReceiptsOn()) return undefined;
    const last = messages[messages.length - 1];
    if (!last || last.authorId !== currentUser?.id || last.status !== 'read') return undefined;

    const readers = receipts.filter((r) => r.readAt >= last.createdAt);
    if (readers.length === 0) return undefined;

    // A direct chat has one reader, so counting them would only ever say "1".
    // The moment is the interesting fact there; in a group it is the tally.
    if (conversation.kind === 'direct') {
      return `Seen ${formatTime(Math.min(...readers.map((r) => r.readAt)))}`;
    }

    const everyone = conversation.participantIds.length - 1;
    return readers.length >= everyone
      ? 'Seen by everyone'
      : `Seen by ${readers.length}`;
  }, [messages, receipts, currentUser?.id, conversation.kind, conversation.participantIds.length]);

  // Track scroll position continuously; the value is read after new messages land.
  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;

    const onScroll = (fromScroll: boolean) => {
      const distanceFromBottom = el.scrollHeight - el.scrollTop - el.clientHeight;
      const following = distanceFromBottom < FOLLOW_THRESHOLD;
      followingRef.current = following;
      setAwayFromBottom(!following);

      /*
       * Back at the bottom: clear the new-messages session and divider.
       * The jump button hides because awayFromBottom is false.
       */
      if (following) {
        setNewSession(undefined);
        setDividerAtId(undefined);
      }

      /*
       * Reaching the top asks for the page before.
       *
       * `loadOlder` is a no-op while one is in flight or once history has run
       * out, so this can fire on every scroll frame without being guarded here.
       *
       * ## Only from a real scroll, and only from a real top
       *
       * This used to run from the synthetic first call below as well, and at
       * that moment the container is empty: `scrollTop` is 0, 0 is less than
       * the threshold, and every conversation open therefore fetched a second
       * page of fifty messages nobody had scrolled to. Measured at 251 kB per
       * open, on a device that already held the whole thread.
       *
       * The height test is the other half. A thread shorter than its own
       * viewport sits at `scrollTop` 0 for ever, so without it any scroll
       * event at all would keep asking for history that is not there.
       */
      if (
        shouldLoadOlder({
          fromScroll,
          scrollTop: el.scrollTop,
          scrollHeight: el.scrollHeight,
          clientHeight: el.clientHeight,
        })
      ) {
        // What is already held comes first; the server only once it runs out.
        if (hiddenRef.current > 0) setGrowing(true);
        else void loadOlder();
      }
    };

    // The first call is for the follow state only - see above.
    onScroll(false);
    const listener = () => onScroll(true);
    el.addEventListener('scroll', listener, { passive: true });
    return () => el.removeEventListener('scroll', listener);
  }, [loadOlder]);

  /*
   * Keep the reader where they were when older messages arrive.
   *
   * Prepending content pushes everything down by its height, so without this
   * the thread jumps and the message being read shoots off the bottom. The
   * anchor is the distance from the *bottom*, which prepending does not change.
   */
  const anchorRef = useRef<number | undefined>(undefined);
  if ((loadingOlder || growing) && anchorRef.current === undefined && scrollRef.current) {
    anchorRef.current = scrollRef.current.scrollHeight - scrollRef.current.scrollTop;
  }
  // The anchor is taken above, in this render; the window grows after it.
  useEffect(() => {
    if (!growing) return;
    setShown((n) => n + WINDOW);
    setGrowing(false);
  }, [growing]);

  useLayoutEffect(() => {
    const el = scrollRef.current;
    const anchor = anchorRef.current;
    if (!el || anchor === undefined || loadingOlder || growing) return;
    el.scrollTop = el.scrollHeight - anchor;
    anchorRef.current = undefined;
  }, [loadingOlder, growing, messages.length, visibleGroups.length]);

  /*
   * Reading a thread is what clears its unread count, and what tells the other
   * person you have seen them. Fires on open, and again each time something new
   * lands while the thread is in front of you.
   *
   * ## Keyed on the newest message, not on the cluster count
   *
   * This used to depend on `groups.length`, which is the number of *clusters*  - 
   * and consecutive messages from one person inside five minutes are one
   * cluster. So a burst of four moved this number once. The reader's cursor
   * advanced for the first message and then stopped, and the sender watched one
   * message turn to "Seen" while the next three stayed on a single tick
   * forever. Leaving the chat and coming back fixed it, because that remounts
   * and re-runs this - which is exactly the workaround people found.
   *
   * The last message's id is the honest key: it changes when, and only when,
   * something new arrives at the bottom. `messages.length` would also do it,
   * but it moves when older history is paged in at the *top* as well, which is
   * a write with nothing new to acknowledge.
   */
  const newestMessageId = messages[messages.length - 1]?.id;

  useEffect(() => {
    if (loading) return;
    void service.markConversationRead(conversation.id);
    // Read here, so its notification goes from the tray (the server clears other devices).
    clearChatTray(conversation.id);
  }, [service, conversation.id, loading, newestMessageId]);

  // The phone's notifier skips the chat on screen.
  useEffect(() => {
    setOpenChat(conversation.id);
    return () => setOpenChat(undefined);
  }, [conversation.id]);

  /*
   * New-messages session while the reader is away from the bottom.
   *
   * Pins the first foreign message once, then only increments count. Never
   * rescans the full thread for "first unread" on each render.
   */
  useEffect(() => {
    if (loading || !newestMessageId) return;

    const previous = lastTrackedNewestRef.current;
    if (previous === newestMessageId) return;

    if (previous === undefined) {
      // First paint / open: establish the watermark without treating history as new.
      lastTrackedNewestRef.current = newestMessageId;
      return;
    }

    const prevIndex = messages.findIndex((m) => m.id === previous);
    const start = prevIndex >= 0 ? prevIndex + 1 : Math.max(0, messages.length - 1);
    const incoming = messages.slice(start);
    lastTrackedNewestRef.current = newestMessageId;

    if (followingRef.current) return;

    const foreign = incoming.filter(
      (m) => m.authorId !== currentUser?.id && !m.system && !m.deleted,
    );
    if (foreign.length === 0) return;

    setNewSession((session) => {
      if (!session) {
        const firstId = foreign[0]!.id;
        setDividerAtId(firstId);
        return { firstId, count: foreign.length };
      }
      return { ...session, count: session.count + foreign.length };
    });
  }, [messages, newestMessageId, loading, currentUser?.id]);

  /*
   * Emoji rain: a ❤️ or 🎉 (see `rainEmoji`) sent or received while the thread
   * is open falls down it once, as on Instagram.
   *
   * Its own watermark rather than the one above, which stops at "following":
   * the rain is for both sides, read or not. Only what arrives after the
   * thread opened counts - opening a chat must not replay yesterday's hearts -
   * and only if it is fresh, so a backlog that syncs in after a reconnect does
   * not set off a storm for messages written an hour ago.
   */
  /*
   * The newest two big-emoji messages: the only ones that may animate by
   * themselves (once, on first sight - see AnimatedEmoji).
   */
  const liveEmojiIds = useMemo(() => newestBigEmoji(messages), [messages]);

  const rainWatermarkRef = useRef<string | undefined>(undefined);
  const [rain, setRain] = useState<{ emoji: string; key: number } | undefined>();
  useEffect(() => {
    if (loading || !newestMessageId) return;
    const previous = rainWatermarkRef.current;
    rainWatermarkRef.current = newestMessageId;
    if (previous === undefined || previous === newestMessageId) return;

    const prevIndex = messages.findIndex((m) => m.id === previous);
    if (prevIndex < 0) return;
    const fresh = Date.now() - 60_000;
    for (const message of messages.slice(prevIndex + 1).reverse()) {
      if (message.deleted || message.system || message.createdAt < fresh) continue;
      const emoji = rainEmoji(message.body);
      if (emoji) {
        setRain({ emoji, key: Date.now() });
        return;
      }
    }
  }, [messages, newestMessageId, loading]);
  const endRain = useCallback(() => setRain(undefined), []);

  // Jump to the newest message when the thread opens, then follow smoothly.
  const openedRef = useRef(false);
  /*
   * Held at the bottom while the thread settles.
   *
   * Opening is not one render: the stored page paints, the network page
   * replaces it, reactions arrive, photos and fonts load and grow their rows.
   * One jump at the first paint, followed by a smooth scroll for each of the
   * rest, raced - a later swap landed mid-animation, the half-way position
   * read as "the reader scrolled up", and following stopped. Sometimes the
   * chat opened at the top. So for the first moments every change of height
   * snaps straight to the bottom, until the person touches the thread.
   */
  const pinUntilRef = useRef(0);
  const contentRef = useRef<HTMLDivElement>(null);

  // Live drawing: what somebody else is drawing right now, and whether the pad may be opened.
  // Only in small chats: a broadcast reaches everyone who has the thread open, so a big group would multiply the traffic.
  const liveEligible = conversation.participantIds.length <= 8;
  const liveLink = useMemo(() => (liveEligible ? service.liveDraw?.(conversation.id) : undefined), [service, conversation.id, liveEligible]);
  const liveState = useRef(new LiveDrawState());
  const drawingCount = useMemo(() => messages.filter((m) => m.photo?.drawing).length, [messages]);
  const [drawBusy, setDrawBusy] = useState(false);
  useEffect(() => {
    openedRef.current = false;
    pinUntilRef.current = 0;
  }, [conversation.id]);

  useEffect(() => {
    const el = scrollRef.current;
    const content = contentRef.current;
    if (!el || !content) return;
    let viewport = el.clientHeight;
    const pin = () => {
      /*
       * The thread's own window got shorter or taller: the emoji panel, the
       * reply bar, the keyboard. Somebody reading the latest message keeps
       * reading it, as in any messenger, instead of having it slide under the
       * panel. `followingRef` still holds where they were before the resize:
       * the scroll event for it has not run yet.
       */
      const resized = el.clientHeight !== viewport;
      viewport = el.clientHeight;
      if (resized && followingRef.current) {
        el.scrollTop = el.scrollHeight;
        return;
      }
      if (Date.now() > pinUntilRef.current) return;
      el.scrollTop = el.scrollHeight;
      followingRef.current = true;
    };
    const release = () => {
      pinUntilRef.current = 0;
    };
    const observer = new ResizeObserver(pin);
    observer.observe(content);
    observer.observe(el);
    el.addEventListener('wheel', release, { passive: true });
    el.addEventListener('touchstart', release, { passive: true });
    el.addEventListener('pointerdown', release);
    el.addEventListener('keydown', release);
    return () => {
      observer.disconnect();
      el.removeEventListener('wheel', release);
      el.removeEventListener('touchstart', release);
      el.removeEventListener('pointerdown', release);
      el.removeEventListener('keydown', release);
    };
  }, [loading]);

  /*
   * Following the bottom, and only when there is something new down there.
   *
   * This used to run on every change to the message list - and a read receipt
   * or a typing flag rebuilds that list without adding a line - so the thread
   * lurched each time somebody read a message or started typing, and any menu
   * or edit open on a message was carried off with it. It also used
   * `scrollIntoView`, which scrolls every scrollable box up the tree, the page
   * included. Now: the thread's own scroller, only when its content grew, and
   * never while a message menu is open.
   */
  const lastHeightRef = useRef(0);
  useEffect(() => {
    if (loading) return;
    const el = scrollRef.current;
    if (!el) return;

    if (!openedRef.current) {
      // Not until there is something to stand at the bottom of.
      if (groups.length === 0) return;
      openedRef.current = true;
      pinUntilRef.current = Date.now() + 2500;
      el.scrollTop = el.scrollHeight;
      lastHeightRef.current = el.scrollHeight;
      return;
    }

    const grew = el.scrollHeight > lastHeightRef.current + 1;
    lastHeightRef.current = el.scrollHeight;
    if (Date.now() < pinUntilRef.current) {
      el.scrollTop = el.scrollHeight;
      return;
    }
    if (!grew || !followingRef.current || isMessageMenuOpen()) return;
    el.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }, [groups, loading, prefersReducedMotion]);

  const jumpToLatest = useCallback(() => {
    const el = scrollRef.current;
    el?.scrollTo({ top: el.scrollHeight, behavior: prefersReducedMotion() ? 'auto' : 'smooth' });
  }, [prefersReducedMotion]);

  /**
   * Day dividers, computed once per render of the thread. Placed before the first
   * cluster of each calendar day.
   */
  const clustersWithDividers = useMemo(() => {
    let lastDay: string | undefined;
    return visibleGroups.map((cluster) => {
      const first = cluster[0]!;
      const day = formatDayDivider(first.createdAt);
      const divider = day === lastDay ? undefined : day;
      lastDay = day;
      return { cluster, divider };
    });
  }, [visibleGroups]);

  const presenceLine = isAi
    ? 'Always here'
    : partner
      ? formatPresence(partner)
      : `${members.length} members`;

  /* ---- the header's three pieces ---- */
  const headerAchievements = useAchievements([partner?.id]);
  const onlineOthers = members.filter(
    (m) => m.id !== currentUser?.id && m.presence.state === 'online',
  ).length;
  const partnerListening = useListening(!isGroup && !isAi ? partner?.id : undefined);
  const partnerWatching = useWatching(!isGroup && !isAi ? partner?.id : undefined);
  const headerLive = isAi || partner?.presence.state === 'online' || Boolean(partnerListening) || Boolean(partnerWatching);
  const headerStatus = isGroup
    ? `${members.length} members${onlineOthers ? `, ${onlineOthers} online` : ''}`
    : partnerWatching
      ? `watching ${watchingLine(partnerWatching)}`
      : partnerListening
      ? `listening to ${partnerListening.n}`
      : headerLive && !isAi
        ? 'online'
        : presenceLine;
  /** Unread elsewhere, on the back button - Telegram's way of saying what is waiting. */
  const otherUnread = conversations.reduce(
    (sum, c) => (c.id === conversation.id || c.muted ? sum : sum + c.unreadCount),
    0,
  );
  const openInfo = () => {
    if (isAi) setAiProfileOpen(true);
    else setInfoOpen(true);
  };

  const PINGO_AI_ID = 'a1000000-0000-4000-8000-0000000000a1';
  /** A group with PINGO AI in it: `/personality` is offered there. */
  const [personaCard, setPersonaCard] = useState<{ start?: GroupPersonalityId }>();
  const groupHasAi = isGroup && conversation.participantIds.includes(PINGO_AI_ID);
  /**
   * @ autocomplete for groups (and AI DMs).
   * AI is listed when it is a member of the room so @pingoai is discoverable.
   */
  const mentionOptions = useMemo((): MentionOption[] | undefined => {
    // In PINGO AI's own chat everything is for it already; `/` brings up its commands instead.
    if (isAi) return undefined;
    if (!isGroup) return undefined;

    const options: MentionOption[] = [];
    const hasAi = conversation.participantIds.includes(PINGO_AI_ID);
    if (hasAi) {
      options.push({
        id: PINGO_AI_ID,
        handle: 'pingoai',
        name: 'PINGO AI',
        kind: 'ai',
      });
    }

    for (const person of members) {
      if (person.id === currentUser?.id) continue;
      if (person.id === PINGO_AI_ID) continue;
      options.push({
        id: person.id,
        handle: person.handle || person.id.slice(0, 8),
        name: person.name,
        ...(person.avatarUrl ? { avatarUrl: person.avatarUrl } : {}),
        kind: 'person',
      });
    }

    return options.length > 0 ? options : undefined;
  }, [isAi, isGroup, conversation.participantIds, members, currentUser?.id]);

  /*
   * The call replaces what this renders, not this.
   *
   * `ChatThread` stays mounted and its subscriptions keep running, so the reply
   * the call is waiting for still arrives in `messages` and `messagesRef` stays
   * current. Showing the call from somewhere else - a route, a portal above the
   * thread - would have meant unmounting the thing the call is listening to.
   */
  if (voiceCall) {
    return (
      <Suspense fallback={null}>
        <VoiceCall
          conversationId={conversation.id}
          onEnd={() => setVoiceCall(false)}
          ask={askByVoice}
        />
      </Suspense>
    );
  }

  return (
    <div
      className={cn('chat-wallpaper relative flex h-full min-h-0 flex-col', isAi && 'ai-room', className)}
      onPointerMove={(event) => {
        const glass = (event.target as HTMLElement).closest<HTMLElement>('.lq-glass-water');
        if (!glass) return;
        const r = glass.getBoundingClientRect();
        glass.style.setProperty('--mx', `${((event.clientX - r.left) / r.width) * 100}%`);
        glass.style.setProperty('--my', `${((event.clientY - r.top) / r.height) * 100}%`);
      }}
      /*
        The chosen wallpaper, read straight rather than through a provider.
        It has to be right in the first painted frame - a thread that starts
        plain and changes under you a moment later is worse than not having
        the feature.
      */
      style={{
        /*
          A live wallpaper *is* the background, so the element must not paint
          one of its own underneath it - see the canvas below for what that
          cost the first time.

          Custom photos use a real <img> (see below). CSS background-image freezes
          GIFs in Android WebView; the img path keeps them moving for everyone.
        */
        ...(wallpaper.live
          ? { backgroundImage: 'none', backgroundColor: '#0d0e13' }
          : wallpaper.photo
            ? {
                backgroundImage: 'none',
                backgroundColor: wallpaper.dark ? '#14151d' : 'var(--color-page)',
              }
            : {
                ...(wallpaper.css
                  ? { backgroundImage: wallpaper.css }
                  : { backgroundImage: 'none' }),
                ...(wallpaper.dark ? { backgroundColor: '#14151d' } : {}),
              }),
        backgroundSize: 'cover',
        backgroundPosition: 'center',
      }}
      data-wallpaper-dark={wallpaper.dark ? '' : undefined}
      data-wallpaper-photo={wallpaper.photo ? '' : undefined}
    >
      {rain && <EmojiRain key={rain.key} emoji={rain.emoji} onDone={endRain} />}
      {askDelete && selection && (
        <DeleteMessagesSheet
          count={selection.size}
          name={conversation.title}
          canEveryone
          onCancel={() => setAskDelete(false)}
          onConfirm={(forEveryone) => {
            const ids = [...selection];
            const byId = new Map(messages.map((message) => [message.id, message]));
            setAskDelete(false);
            // At once, and all together: each is its own call, and one failing leaves the rest
            // alone. The thread shows them deleted before the server has answered any of them.
            setSelection(undefined);
            void Promise.allSettled(ids.map((id) => service.deleteMessage(id, forEveryone, byId.get(id))));
          }}
        />
      )}
      {wallpaper.photo && !wallpaper.live ? (
        <img
          src={wallpaper.photo}
          alt=""
          aria-hidden
          draggable={false}
          className="chat-wallpaper-photo pointer-events-none absolute inset-0 h-full w-full object-cover"
        />
      ) : null}
      {wallpaper.live && (
        /*
          First in the DOM, and no z-index at all.

          It was `-z-10`, which puts an element behind its own parent's
          background - and this parent paints one. So the rain was drawn, every
          frame, underneath an opaque sheet of page colour: the canvas measured
          as animating and the screen was flat black. Painting order alone does
          the job, because everything after it in the flow paints over it, and
          giving the thread's children z-indexes is how a scrolling list starts
          painting in the wrong order.
        */
        <canvas
          ref={rainRef}
          aria-hidden
          className="pointer-events-none absolute inset-0 size-full"
        />
      )}
      {/* ---- Header ------------------------------------------------------- */}
      <header
        ref={headerRef}
        className={cn(
          'absolute inset-x-0 top-0 z-100 flex items-center gap-3',
          /*
            A panel that floats, not a bar that spans.

            This was full width with square corners and a rule along the
            bottom - a wall across the top of the screen. Every liquid-glass
            reference does the opposite: the chrome is an object sitting over
            the content with space all round it, and the content runs behind
            and past it. A slab of glass has edges on all four sides; drawn
            edge to edge it has two, and reads as a painted strip rather than
            as a thing lying on top.

            The composer already floats. This is the header catching up, and
            it is most of what was still missing.
          */
          selection || searching
            ? 'glass-water mx-2 mt-2 rounded-xl px-3 py-2.5'
            : // Telegram's header, in glass: back, the name in a capsule, the face. Three objects, not a bar.
              cn('mx-2 mt-2 grid gap-2', isAi ? 'grid-cols-[1fr_auto_1fr] items-start' : 'grid-cols-[auto_minmax(0,1fr)_auto]'),
          'mt-[max(0.5rem,env(safe-area-inset-top))]',
        )}
      >
      {selection ? (
        /*
          The header becomes the selection rather than growing a second bar
          beneath it. There is only ever one thing to do with this strip, and
          two of them stacked would push the conversation down the screen every
          time somebody started picking messages.
        */
        <MessageSelectionBar
          selected={messages.filter((message) => selection.has(message.id))}
          mine={(message) => message.authorId === currentUser?.id}
          {...(conversation.kind === 'direct' ? { onAskDelete: () => setAskDelete(true) } : {})}
          onCancel={() => setSelection(undefined)}
          onCopy={() => {
            const text = messages
              .filter((message) => selection.has(message.id) && message.body.trim())
              .map((message) => message.body)
              .join('\n\n');
            void navigator.clipboard?.writeText(text).catch(() => undefined);
            setSelection(undefined);
          }}
          onDelete={(forEveryone) => {
            void (async () => {
              const ids = [...selection];
              const go = await confirm({
                title:
                  ids.length === 1
                    ? forEveryone
                      ? 'Delete for everyone?'
                      : 'Delete for you?'
                    : forEveryone
                      ? `Delete ${ids.length} messages for everyone?`
                      : `Delete ${ids.length} messages for you?`,
                description: forEveryone
                  ? 'They go from this chat for both of you. They will see that messages were deleted.'
                  : 'They go from your side only. The other person still has their copies.',
                confirmLabel: 'Delete',
              });
              if (!go) return;
              /*
               * Together, and each on its own: a batch endpoint would be better and does not
               * exist, but one call per message run side by side takes the time of the slowest,
               * not the sum, and message nineteen failing leaves the other eighteen deleted.
               */
              const byId = new Map(messages.map((message) => [message.id, message]));
              setSelection(undefined);
              await Promise.allSettled(ids.map((id) => service.deleteMessage(id, forEveryone, byId.get(id))));
            })();
          }}
        />
      ) : searching ? (
        /*
          Search takes the header the same way selection does. Both are things
          you are doing to this conversation, and only one of them can be
          happening at a time.
        */
        <ThreadSearchBar
          messages={messages}
          onJump={jumpTo}
          onClose={() => setSearching(false)}
          hasOlder={hasOlder}
          loadingOlder={loadingOlder}
          onLoadOlder={() => void loadOlder()}
        />
      ) : isAi ? (
        /*
          PINGO AI's room, the way Muse does it: Pingo Flow on a round plate,
          sitting on the top edge of a capsule with its name and, while it
          works, what it is doing. The capsule opens its settings.
        */
        <>
          <div className="flex shrink-0 items-center gap-1.5">
            {showBack && (
              <Link
                to="/chats"
                aria-label="Back to conversations"
                className="relative grid size-11 shrink-0 place-items-center rounded-full bg-[var(--room-bar)] text-[var(--room-ink)] shadow-[var(--room-bar-shadow)] focus-ring active:scale-95"
              >
                <ChevronLeftIcon size={22} />
                {otherUnread > 0 && (
                  <span className="absolute -top-1 -right-2 grid h-5 min-w-5 place-items-center rounded-full bg-[var(--room-accent)] px-1.5 text-[11px] font-bold tabular-nums text-on-brand">
                    {otherUnread > 99 ? '99+' : otherUnread}
                  </span>
                )}
              </Link>
            )}
            <button
              type="button"
              aria-label="PINGO AI menu"
              onClick={() => setAiMenu('menu')}
              className="grid size-11 shrink-0 place-items-center rounded-full bg-[var(--room-bar)] text-[var(--room-ink)] shadow-[var(--room-bar-shadow)] focus-ring active:scale-95"
            >
              <Menu size={21} aria-hidden />
            </button>
          </div>
          <div className="flex min-w-0 flex-col items-center">
            <span className="relative z-[1] -mb-4 grid size-[62px] place-items-center overflow-hidden rounded-full bg-[var(--room-plate)] shadow-[0_2px_10px_rgb(0_0_0/0.18)]">
              <PingoFlow face={flowNow.face} mode={flowNow.mode} src={aiPrefs.prefs.avatar_url} label="Pingo AI profile" onTap={() => setAiProfileOpen(true)} className="size-[60px]" />
            </span>
            <button
              type="button"
              onClick={() => setAiMenu('settings')}
              aria-label={`${conversation.title}, settings`}
              className="flex min-w-[11rem] max-w-full flex-col items-center rounded-[26px] border border-[var(--room-capsule-line)] bg-[var(--room-capsule)] px-7 pb-3 pt-5 shadow-[0_6px_20px_-8px_rgb(0_0_0/0.25)] focus-ring active:scale-[0.98]"
            >
              <span className="max-w-full truncate text-[21px] font-bold leading-tight tracking-[-0.01em] text-[var(--room-ink)]">{headerTitle}</span>
              {onCall || (call.state === 'error' && callError) ? (
                <span className="mt-0.5 flex max-w-full items-center gap-1.5 text-[16.5px] leading-tight text-[var(--room-sub)]" role="status">
                  <span
                    aria-hidden
                    className={cn(
                      'grid size-[18px] shrink-0 place-items-center rounded-full text-white',
                      call.state === 'connected' ? 'bg-[#22c55e]' : call.state === 'error' ? 'bg-[#e5484d]' : 'bg-[var(--room-sub)]',
                    )}
                  >
                    <Zap size={11} fill="currentColor" strokeWidth={0} />
                  </span>
                  <span className="truncate">{call.state === 'connected' ? 'Connected' : call.state === 'error' ? (call.error?.message ?? 'Call failed') : 'Connecting…'}</span>
                </span>
              ) : (netTitle || aiStage || aiDraft) && (
                <span className="mt-0.5 flex max-w-full items-center gap-1.5 text-[16.5px] leading-tight text-[var(--room-sub)]" role="status">
                  {!aiStage && !aiDraft ? (
                    netTitle
                  ) : (
                    <>
                      <span aria-hidden>{aiDraft ? '✍️' : ROOM_STATUS[aiStage ?? '']?.[0] ?? '💭'}</span>
                      <span className="truncate">{aiDraft ? 'Writing…' : ROOM_STATUS[aiStage ?? '']?.[1] ?? 'Thinking…'}</span>
                    </>
                  )}
                </span>
              )}
            </button>
          </div>
          <div className="flex items-center justify-end gap-0.5">
            {!onCall && <AiContextRing conversationId={conversation.id} version={messages.length} />}
            <button
              type="button"
              aria-label={onCall ? 'End call' : `Call ${conversation.title}`}
              aria-pressed={onCall}
              onClick={() => (onCall ? void call.end() : call.start(conversation.id, callVoice))}
              className={cn(
                'grid size-11 shrink-0 place-items-center rounded-full shadow-[var(--room-bar-shadow)] focus-ring active:scale-95',
                onCall ? 'bg-[#e5484d] text-white' : 'bg-[var(--room-bar)] text-[var(--room-ink)]',
              )}
            >
              {onCall ? <PhoneOff size={20} aria-hidden /> : <Phone size={20} aria-hidden />}
            </button>
          </div>
        </>
      ) : (
        <>
        {showBack ? (
          <Link
            to="/chats"
            aria-label="Back to conversations"
            className={cn(
              'lq-glass-water grid size-[46px] shrink-0 place-items-center rounded-full',
              'focus-ring text-ink',
            )}
          >
            <ChevronLeftIcon size={22} />
            {otherUnread > 0 && (
              <span className="absolute -top-1 -right-2 grid h-5 min-w-5 place-items-center rounded-full bg-brand px-1.5 text-[11px] font-bold tabular-nums text-on-brand shadow-sm">
                {otherUnread > 99 ? '99+' : otherUnread}
              </span>
            )}
          </Link>
        ) : (
          <span className="size-[46px]" aria-hidden />
        )}
        <button
          type="button"
          onClick={openInfo}
          aria-label={`${conversation.title}, info`}
          className={cn(
            'lq-glass-water mx-auto flex min-w-0 max-w-full flex-col items-center justify-center rounded-full px-5 py-1.5',
            'focus-ring',
          )}
        >
          <span className="flex max-w-full items-center gap-1.5 text-[16px] font-semibold leading-tight text-ink">
            <span className="truncate">{headerTitle}</span>
            {partner && <AchievementMark achievement={headerAchievements.lead(partner.id)} />}
          </span>
          {netTitle ? (
            <span className="flex items-center gap-1.5 text-[12.5px] text-text-secondary" role="status">
              <span aria-hidden className="size-2.5 animate-spin rounded-full border-[1.5px] border-current border-r-transparent" />
              {netTitle.toLowerCase()}
            </span>
          ) : isTyping ? (
            <span className="flex items-center gap-1.5 text-[12.5px] text-brand">
              {aiStage ? (
                <AiActivity label={`${AI_STAGES[aiStage]}…`} />
              ) : (
                <>
                  {isRecording ? <RecordingPulse /> : isSketching ? <SketchPulse size={16} /> : <PingoDot state="typing" size={4} />}
                  {typingLabel}
                </>
              )}
            </span>
          ) : (
            <span className={cn('flex max-w-full items-center gap-1 text-[12.5px]', headerLive ? 'text-brand' : 'text-text-secondary')}>
              {partnerWatching ? <Clapperboard size={12} strokeWidth={2.4} className="shrink-0" aria-hidden /> : partnerListening && <MusicMark size={14} />}
              <span className="truncate">{headerStatus}</span>
            </span>
          )}
        </button>
        {/* The capsule opens the info page; the face opens the person's profile. */}
        <button
          type="button"
          onClick={partner && !isAi ? () => navigate(`/profile/${partner.handle}`) : openInfo}
          aria-label={`${conversation.title}, photo`}
          className="lq-glass-water grid size-[46px] shrink-0 place-items-center rounded-full p-[3px] focus-ring"
        >
          <span ref={headerAvatar} className="inline-grid size-full place-items-center">
            {isGroup && !conversation.avatarUrl ? (
              <AvatarStack
                people={members.map((m) => ({ id: m.id, name: m.name, src: m.avatarUrl }))}
                size="xs"
                max={2}
              />
            ) : (
              <Avatar
                name={conversation.title}
                id={partner?.id ?? conversation.id}
                src={partner?.avatarUrl ?? conversation.avatarUrl ?? (conversation.kind === 'ai' ? '/pingo-avatar.png' : undefined)}
                size="sm"
              />
            )}
          </span>
        </button>
        </>
      )}
      </header>

      {partner && !isGroup && !isAi && !callNotice && (
        partnerWatching ? (
          <WatchAlongBar userId={partner.id} name={partner.name} myId={currentUser?.id} top={chrome.top} />
        ) : (
          <ListenAlongBar userId={partner.id} name={partner.name} myId={currentUser?.id} top={chrome.top} />
        )
      )}

      {callNotice && (
        <p
          role="status"
          className="absolute inset-x-2 z-100 rounded-xl bg-surface px-4 py-2 text-caption text-text-secondary shadow-sm"
          style={{ top: chrome.top + 6 }}
        >
          {callNotice}
        </p>
      )}

      {/* ---- Thread ------------------------------------------------------- */}
      <div
        ref={scrollRef}
        // One pixel short of the screen, on purpose. A scroller that exactly fills
        // the viewport is promoted by Chrome to the page's root scroller, and then
        // scrolling it slides the address bar away - the screen grows, and the
        // composer riding its bottom edge jumps up and down with every scroll.
        className="mb-px min-h-0 flex-1 overflow-y-auto"
        style={{ paddingTop: chrome.top, paddingBottom: chrome.bottom + 44 }}
      >
        {loading ? (
          <ThreadSkeleton />
        ) : (
          <div
            ref={contentRef}
            className={cn(
              'relative mx-auto flex w-full max-w-3xl flex-col gap-2 px-3 py-4',
              // Anchors a short thread to the bottom, against the composer, rather
              // than leaving it stranded at the top under a large void. Long
              // threads overflow past `min-h-full` and scroll as normal.
              'min-h-full justify-end',
            )}
          >
            {/*
              Says which of the two silences this is: more history being
              fetched, or the actual beginning of the conversation. Without it,
              a thread that stops scrolling looks identical to one that ran out.
            */}
            {hasOlder || hiddenGroups > 0 ? (
              <div className="flex justify-center py-3">
                {loadingOlder && <PingoDot state="loading" size={5} label="Loading earlier messages" />}
              </div>
            ) : (
              messages.length > 0 && !isAi && (
                <p className="py-3 text-center text-caption text-text-tertiary">
                  This is the beginning of your conversation
                </p>
              )
            )}

            {conversation.kind === 'direct' && !partnerBlocked && messages.length === 0 && !hasOlder && (
              <Greeting
                name={(partnerNickname ?? partner?.name)?.split(' ')[0]}
                onSend={(emoji) => void send(emoji)}
              />
            )}

            {isAi && messages.length === 0 && !aiDraft && !aiStage && !hasOlder && (
              <AiIdeas name={currentUser?.name?.split(' ')[0]} onPick={(text) => setComposerPrefill({ text })} />
            )}

            {clustersWithDividers.map(({ cluster, divider }, group) => (
              <div
                key={cluster[0]!.id}
                className="flex flex-col gap-0.5"
                /*
                 * Opening a thread, one group after another.
                 *
                 * Every bubble already animated in, and all of them started on
                 * the same frame - so a thread did not arrive, it appeared. The
                 * motion was there and nobody could see it, because a hundred
                 * things moving together read as one thing not moving.
                 *
                 * Counted from the newest backwards, because that is the end
                 * somebody is looking at: the last thing said lands first and
                 * the history settles in behind it. Per group rather than per
                 * bubble, since a burst from one person was sent together and
                 * should arrive together.
                 *
                 * Capped at eight steps. A long thread would otherwise spend
                 * two seconds assembling itself, and a stagger that outlasts
                 * the glance it decorates is just latency with a curve on it.
                 */
                style={
                  {
                    '--arrive-delay': `${
                      Math.min(clustersWithDividers.length - 1 - group, 8) * 45
                    }ms`,
                  } as CSSProperties
                }
              >
                {divider && !isAi && (
                  <div className="py-3 text-center">
                    {/*
                      A pill of the same glass, not bare text.

                      Loose words floating on a wallpaper are the first thing
                      that stops being readable when somebody sets a
                      photograph, and the day marker is exactly the kind of
                      small grey text that disappears first.
                    */}
                    <span
                      className={cn(
                        'lq-glass-water lq-chip inline-block rounded-full px-3 py-1',
                        'text-caption text-text-secondary',
                      )}
                    >
                      {divider}
                    </span>
                  </div>
                )}

                {cluster.map((message, index) => {
                  const showNewDivider = dividerAtId === message.id;
                  const position =
                    cluster.length === 1
                      ? ('single' as const)
                      : index === 0
                        ? ('first' as const)
                        : index === cluster.length - 1
                          ? ('last' as const)
                          : ('middle' as const);

                  const picked = selection?.has(message.id) ?? false;
                  const mine = message.authorId === currentUser?.id;
                  const author = personOf(message.authorId);
                  /*
                   * Groups only: who said it.
                   *
                   * Direct chats have one other person (header). In a group of
                   * ten, colour-alone bubbles are unreadable — name on the first
                   * of a cluster, face on the last (WhatsApp-style).
                   */
                  const groupTheirs = isGroup && !mine && !message.system;
                  const authorName = groupTheirs
                    ? nameOf(message.authorId) ?? author?.handle ?? 'Member'
                    : undefined;
                  const showFace =
                    groupTheirs && (position === 'last' || position === 'single');

                  const bubbleProps = {
                    message,
                    mine,
                    room: isAi,
                    position,
                    liveEmoji: liveEmojiIds.has(message.id),
                    /*
                     * The assistant's action row. Reply lands in the same place
                     * the swipe and the menu do; "try again" re-sends the
                     * message that produced this answer, which the thread knows
                     * and a bubble cannot.
                     */
                    onReply: () => setReplyTo(message),
                    ...(message.authorId === PINGO_AI_USER_ID
                      ? { onRegenerate: () => regenerate(message) }
                      : {}),
                    showMeta: index === cluster.length - 1,
                    ...(authorName ? { authorName } : {}),
                    replyTo: message.replyToId ? byId.get(message.replyToId) : undefined,
                    replyToAuthor: message.replyToId
                      ? nameOf(byId.get(message.replyToId)?.authorId ?? '')
                      : undefined,
                    /*
                     * Tapping a call that is still running walks into it.
                     *
                     * Offered only while the entry carries a `callId`, which is
                     * what `endCallLog` clears when the room empties - so a
                     * finished call is a record and cannot be tapped into a
                     * room that is not there. Absent while already on a call,
                     * because joining the one you are in is not a thing.
                     */
                    ...(message.call?.callId && !activeCall
                      ? {
                          onJoinCall: () =>
                            void joinGroupCall(
                              message.call!.callId!,
                              conversation.id,
                              conversation.title,
                              conversation.participantIds,
                              message.call!.callKind,
                            ),
                        }
                      : {}),
                  };

                  const withGroupChrome = (node: ReactNode) =>
                    groupTheirs ? (
                      <div className="flex w-full items-end gap-2">
                        <div className="mb-0.5 w-8 shrink-0">
                          {showFace ? (
                            <Avatar
                              name={authorName ?? 'Member'}
                              id={message.authorId}
                              src={author?.avatarUrl}
                              size="xs"
                            />
                          ) : null}
                        </div>
                        <div className="min-w-0 flex-1">{node}</div>
                      </div>
                    ) : (
                      node
                    );

                  return (
                    <div key={message.id}>
                      {showNewDivider && !isAi && <NewMessagesDivider />}
                      {selection ? (
                        /*
                          While selecting, the whole row is one control and
                          nothing inside it is.

                          A bubble carries a reaction bar, a swipe to reply, a
                          photo that opens and a voice note that plays. Leaving
                          those live during a selection means every attempt to
                          tick a message risks doing something else instead, so
                          the row is covered rather than each of them disabled -
                          one place that decides, instead of a rule every
                          bubble has to remember.
                        */
                        <button
                          type="button"
                          role="checkbox"
                          aria-checked={picked}
                          onClick={() => toggleSelected(message.id)}
                          className={cn(
                            'relative flex w-full items-center gap-2 rounded-lg px-1 py-0.5 text-left',
                            'transition-colors duration-instant',
                            /*
                              The tick sits beside the bubble, on the bubble's
                              own side. Fixed to the left it ended up a hand's
                              width away from a message you sent, with nothing
                              between them - two unrelated marks rather than a
                              message and its checkbox.
                            */
                            mine && 'flex-row-reverse',
                            picked ? 'bg-brand-soft' : 'hover:bg-hover',
                          )}
                        >
                          <span
                            aria-hidden
                            className={cn(
                              'grid size-5 shrink-0 place-items-center rounded-full border-2',
                              'transition-[background-color,border-color] duration-instant',
                              picked ? 'border-brand bg-brand text-on-brand' : 'border-line',
                            )}
                          >
                            {picked && <CheckIcon size={12} />}
                          </span>

                          {/* Inert: the row above is what receives the tap. */}
                          <span className="pointer-events-none min-w-0 flex-1">
                            {withGroupChrome(<MessageBubble {...bubbleProps} />)}
                          </span>
                        </button>
                      ) : (
                      <SwipeableMessage
                        mine={mine}
                        // Nothing to answer on a tombstone, so the track stays inert.
                        enabled={!message.deleted && !message.system}
                        onReply={() => setReplyTo(message)}
                      >
                      {withGroupChrome(
                      <MessageMenu
                        message={message}
                        mine={mine}
                        onReply={setReplyTo}
                        onForward={() => undefined}
                        {...(message.authorId === PINGO_AI_USER_ID
                          ? { ai: { regenerate: () => regenerate(message) } }
                          : {})}
                        children={<MessageBubble {...bubbleProps} />}
                        render={({ hidden, ...trigger }) => (
                          <MessageBubble
                            {...bubbleProps}
                            onJumpToReply={
                              message.replyToId && byId.has(message.replyToId)
                                ? () => jumpTo(message.replyToId!)
                                : undefined
                            }
                            trigger={{
                              ...trigger,
                              // Hidden, not unmounted: the menu holds a copy at
                              // the same coordinates, and removing this one would
                              // collapse the thread underneath it.
                              style: hidden ? { opacity: 0 } : undefined,
                            }}
                            reactions={
                              <ReactionPills
                                reactions={message.reactions}
                                me={currentUser?.id}
                                onToggle={(emoji) =>
                                  void service.toggleReaction(message.id, emoji).catch(() => undefined)
                                }
                              />
                            }
                          />
                        )}
                      />,
                      )}
                      </SwipeableMessage>
                      )}
                    </div>
                  );
                })}
              </div>
            ))}

            {/*
              The assistant's reply while it is being written: the same bubble
              the message will be, growing as the words arrive, replaced by the
              real one the moment it lands.
            */}
            {/* PINGO AI at work: a bubble in the reply's own place, which the reply then fills. */}
            {aiStage && !aiDraft && (
              <div className="mt-1">
                {isAi ? (
                  <div className="room-dots flex h-[46px] w-[68px] items-center justify-center gap-1.5 rounded-full bg-[var(--room-raised)]" role="status" aria-label="PINGO AI is working">
                    <span />
                    <span />
                    <span />
                  </div>
                ) : (
                  <AiStatus stage={aiStage} />
                )}
              </div>
            )}

            {aiDraft && (
              <div className="mt-1" aria-live="polite">
                <MessageBubble
                  message={{
                    id: 'ai-draft' as Message['id'],
                    conversationId: conversation.id,
                    authorId: PINGO_AI_USER_ID,
                    body: aiDraft,
                    createdAt: Date.now(),
                    status: 'sent',
                    attachments: [],
                    reactions: [],
                  }}
                  mine={false}
                  position="single"
                  showMeta={false}
                  room={isAi}
                  streaming
                />
              </div>
            )}

            {/*
              What is said on a call, as it is said. The finished turns are
              saved into the chat when the call ends and come back as ordinary
              messages, so these show only while it is live.
            */}
            {isAi && onCall && call.turns.length > 0 && (
              <div className="mt-1 flex flex-col gap-2" aria-live="polite">
                {call.turns
                  .filter((turn) => turn.text.trim())
                  .map((turn) => (
                    <MessageBubble
                      key={`call-${turn.id}`}
                      message={{
                        id: `call-${turn.id}` as Message['id'],
                        conversationId: conversation.id,
                        authorId: turn.role === 'user' ? (currentUser?.id ?? '') : PINGO_AI_USER_ID,
                        body: turn.text,
                        createdAt: Date.now(),
                        status: 'sent',
                        attachments: [],
                        reactions: [],
                      }}
                      mine={turn.role === 'user'}
                      position="single"
                      showMeta={false}
                      room
                      streaming={!turn.final}
                    />
                  ))}
              </div>
            )}

            {/* Its room is kept whenever the last word is mine, so 'Seen' arriving does not move anything. */}
            {(seen || messages[messages.length - 1]?.authorId === currentUser?.id) && (
              <p
                className="min-h-[1.25rem] pr-1 pt-0.5 text-right text-caption text-text-tertiary"
                /*
                 * Announced when it changes rather than on every render. A
                 * screen reader user gets told once that the message landed,
                 * which is the same single beat a sighted user gets.
                 */
                aria-live="polite"
              >
                {seen ?? ' '}
              </p>
            )}

            {/*
              Sits under the typing indicator (never above it). AI gets honesty
              that this chat is processed for replies. Normal human chats carry
              no lock line: they are not end-to-end encrypted (see sendMessage).
            */}
            {isAi && <AiPrivacyNotice />}

            {/* Photos and videos still going out, or failed with Retry. */}
            <PendingMedia conversationId={conversation.id} />

            <DrawingLayer messages={messages} contentRef={contentRef} />

            {/* Scroll anchor. */}
            <div ref={bottomRef} className="h-0" />
          </div>
        )}
      </div>

      <div aria-hidden className="lq-scrim-top pointer-events-none absolute inset-x-0 top-0 z-[90]" style={{ height: chrome.top + 36 }} />
      <div aria-hidden className="lq-scrim-bottom pointer-events-none absolute inset-x-0 bottom-0 z-[90]" style={{ height: chrome.bottom + 24 }} />

      {/*
        Somebody typing, as Instagram draws it: their face and a bubble of three
        bouncing dots, just above the composer. Out of the thread on purpose - in
        it, the thread grew and shrank each time somebody started or stopped, and
        everything on screen moved with it. The thread keeps room for it always.
      */}
      {isTyping && !aiDraft && !aiStage && (
        <div className="animate-fade-in pointer-events-none absolute left-3 z-[96] flex items-end gap-2" style={{ bottom: chrome.bottom + 6 }} aria-live="polite">
          {(() => {
            const typer = users.find((u) => u.id === conversation.typingUserIds[0]);
            return isAi ? null : <Avatar name={typer?.name ?? conversation.title} id={typer?.id ?? conversation.id} src={typer?.avatarUrl ?? conversation.avatarUrl} size="xs" />;
          })()}
          <div className="lq-glass-water lq-read flex h-9 items-center rounded-[18px] px-3.5 text-caption">
            {isRecording ? <RecordingPulse size={18} />
              : isSketching ? <SketchPulse size={28} />
              : <span className="ig-typing" aria-label={typingLabel || 'typing'}><i /><i /><i /></span>}
          </div>
        </div>
      )}

      {/*
        Scrolled up: WhatsApp's round jump button, bottom-right above the
        composer - the typing bubble owns the bottom-left, so the two never meet.
        `right-3` is the thread pane's edge, so the desktop two-pane layout keeps
        it beside the composer rather than at the window's edge.
      */}
      <JumpToLatestButton
        visible={awayFromBottom}
        count={newSession?.count ?? 0}
        onClick={jumpToLatest}
        className="absolute right-3 z-[96]"
        style={{ bottom: chrome.bottom + 6 }}
      />

      {/* ---- Composer ----------------------------------------------------- */}
      <div
        ref={composerRef}
        className={cn(
          'absolute inset-x-0 bottom-0 z-[95]',
          /*
            No bar behind the bar.

            This used to be a full-width translucent strip with its own blur
            and a rule along the top, and the composer sat inside it - two
            stacked surfaces where there is one object. Now the composer pill
            is the surface, and this is only the space it floats in, so the
            conversation runs behind it the way it does behind the header.
          */
          'shrink-0',
          'px-3 py-3',
          'pb-[max(0.75rem,env(safe-area-inset-bottom))]',
        )}
      >
        <div className="mx-auto w-full max-w-3xl">
          {replyTo && (
            /*
             * Sits directly on the composer, not floating over the thread: what
             * you are answering has to be visible while you type it, and a
             * banner that scrolls away with the messages is not.
             */
            <div
              className={cn(
                'animate-panel-in mb-2 flex items-start gap-2 rounded-lg',
                'border-l-2 border-brand bg-surface py-2 pr-1 pl-2.5 shadow-sm',
              )}
            >
              <button
                type="button"
                onClick={() => jumpTo(replyTo.id)}
                className="focus-ring min-w-0 flex-1 rounded-md text-left"
              >
                <span className="block text-caption font-medium text-brand">
                  Replying to {nameOf(replyTo.authorId) ?? 'message'}
                </span>
                <span className="mt-0.5 line-clamp-2 block text-caption text-text-secondary">
                  {quoteText(replyTo)}
                </span>
              </button>
              <IconButton
                label="Cancel reply"
                variant="ghost"
                onClick={() => setReplyTo(undefined)}
              >
                <CloseIcon size={16} />
              </IconButton>
            </div>
          )}

          {personaCard && currentUser && (
            <GroupPersonalityCard
              conversationId={conversation.id}
              userId={currentUser.id}
              start={personaCard.start}
              onClose={() => setPersonaCard(undefined)}
              onSaved={(p) => {
                setPersonaCard(undefined);
                setGoalNote(`${p.emoji} PINGO AI will be ${p.label} with you here`);
              }}
            />
          )}
          {(isAi || groupHasAi) && goalNote && (
            <p role="status" className={cn('mx-auto mb-2 w-fit rounded-full px-4 py-2 text-[14px] font-medium', isAi ? 'bg-[var(--room-raised)] text-[var(--room-ink)]' : 'bg-surface text-ink shadow-sm ring-1 ring-line')}>
              {goalNote}
            </p>
          )}
          {partnerBlocked && partner ? (
            <div className="flex items-center justify-between gap-3 rounded-[16px] bg-surface px-4 py-3 shadow-sm ring-1 ring-line">
              <span className="min-w-0 text-caption text-text-secondary">You blocked {partner.name}. They can't message or call you.</span>
              <button type="button" onClick={() => void profileService.setBlocked(partner.id, false).catch(() => undefined)} className="focus-ring shrink-0 rounded-full bg-brand px-3.5 py-1.5 text-caption font-semibold text-on-brand">Unblock</button>
            </div>
          ) : isAi && onCall ? (
            /* On a call the pill becomes the call's controls: mute, and a red End. */
            <div className="room-composer flex items-center justify-between gap-2" role="group" aria-label="Call controls">
              <span className="flex min-w-0 items-center gap-2.5 pl-3 text-[16px] text-[var(--room-sub)]">
                <span aria-hidden className={cn('size-2.5 shrink-0 rounded-full', call.state === 'connected' ? 'bg-[#22c55e]' : 'animate-pulse bg-[var(--room-sub)]')} />
                <span className="truncate">{call.state === 'connected' ? (call.muted ? 'You are muted' : ACTIVITY_LINE[call.activity]) : 'Connecting…'}</span>
              </span>
              <span className="flex shrink-0 items-center gap-1.5">
                <button
                  type="button"
                  aria-label={call.muted ? 'Unmute' : 'Mute'}
                  aria-pressed={call.muted}
                  onClick={call.toggleMute}
                  className={cn('grid size-11 place-items-center rounded-full active:scale-95', call.muted ? 'bg-[var(--room-ink)] text-[var(--room-bg)]' : 'text-[var(--room-ink)]')}
                >
                  {call.muted ? <MicOff size={21} aria-hidden /> : <Mic size={21} aria-hidden />}
                </button>
                <button
                  type="button"
                  onClick={() => void call.end()}
                  className="flex h-11 items-center gap-1.5 rounded-full bg-[#e5484d] px-4 text-[15px] font-semibold text-white active:scale-95"
                >
                  <PhoneOff size={18} aria-hidden />
                  End
                </button>
              </span>
            </div>
          ) : (
          <Composer
            mentions={mentionOptions}
            {...(isAi && aiStoppable ? { onStop: () => stopAi(conversation.id) } : {})}
            {...(isAi ? { commands: aiCommandsFor(mine?.isPremium === true), prefill: composerPrefill, placeholder: 'Message', room: true } : {})}
            {...(groupHasAi
              ? { commands: [{ name: 'personality', hint: 'Pick how PINGO AI talks to you here', icon: <Sparkles size={17} strokeWidth={2} aria-hidden /> }] }
              : {})}
            onSend={async (body) => {
              // Captured before the await: a reply cleared mid-flight must not
              // turn this into a plain message.
              const target = replyTo?.id;
              setReplyTo(undefined);

              /*
               * PINGO AI's slash commands. A face (/happy) is Pingo Flow's alone
               * and is never sent; the rest go with the text as `aiCommand`.
               */
              /*
               * `@pingoai /personality` in a group PINGO AI is in: opens the card
               * where they pick how it talks to them there. Never sent.
               */
              const persona = groupHasAi ? parseGroupPersonality(body) : undefined;
              if (persona) {
                setPersonaCard(persona);
                return;
              }

              const parsed = isAi ? parseAiCommand(body) : undefined;
              if (parsed?.kind === 'face') {
                reactWith(parsed.face);
                return;
              }
              if (parsed?.kind === 'app') {
                if (parsed.action === 'call') {
                  if (!onCall) call.start(conversation.id, callVoice);
                } else if (parsed.action === 'settings') {
                  setAiMenu('settings');
                } else if (parsed.action === 'new') {
                  const id = await service.createAiChat?.();
                  if (id) navigate(`/chats/${id}`);
                } else if (parsed.action === 'goal') {
                  if (!parsed.body) {
                    setComposerPrefill({ text: '/goal ' });
                    return;
                  }
                  await service.addAiGoal?.(parsed.body);
                  reactWith('excited');
                  setGoalNote(`Added to your goals: ${parsed.body}`);
                }
                return;
              }
              if (parsed?.kind === 'ask') {
                // A command with nothing after it: put it back and wait for the rest (summarize can stand alone).
                if (!parsed.body && parsed.command !== 'summarize') {
                  setComposerPrefill({ text: `/${parsed.command} ` });
                  return;
                }
                reactWith(parsed.face, 1600);
                await service.sendMessage({
                  conversationId: conversation.id,
                  body: parsed.body || 'Summarize this',
                  aiCommand: parsed.command,
                  ...(target ? { replyToId: target } : {}),
                });
                return;
              }

              /*
               * Sending makes no sound, on purpose.
               *
               * It was tried on the tap and again on the acknowledgement, and
               * neither earned its place: the sender already knows they sent it,
               * they are looking at the screen when it happens, and the ticks
               * say the rest. Arrival is the only event here the user is not
               * already watching, so it is the only one worth a sound.
               *
               * `SENT` stays designed and tested in `message-sounds.ts` — the
               * decision here is about when to use a sound, not about whether
               * PINGO has one.
               */
              await send(body, target);
            }}
            onSendSticker={(sticker) =>
              sendSticker({ id: sticker.id, url: sticker.url, body: sticker.emoji ?? sticker.name })
            }
            onSendVoice={async (take) => {
              await service.sendMessage({
                conversationId: conversation.id,
                body: '',
                voice: { audio: take.blob, seconds: take.seconds, waveform: take.waveform },
              });
            }}
            attach={{
              gallery: () => galleryRef.current?.click(),
              /*
                Pass this thread so the camera send stage already has a
                recipient. Without it, open-from-chat lands on an empty picker
                and Send stays disabled.
              */
              camera: () =>
                navigate('/camera', { state: { conversationId: conversation.id } }),
              document: () => documentRef.current?.click(),
              location: () => setSheet('location'),
              contact: () => setSheet('contact'),
              event: () => setSheet('event'),
              draw: () => {
                // One person draws at a time: while somebody else is, the pad stays shut.
                if (liveState.current.busy()) {
                  setDrawBusy(true);
                  window.setTimeout(() => setDrawBusy(false), 2500);
                } else setSheet('draw');
              },
            }}
            onTyping={(typing) => void service.setTyping(conversation.id, typing)}
            onRecording={(recording) => void service.setRecording(conversation.id, recording)}
            // A GIF or sticker from the keyboard lands where a gallery pick
            // lands: same preview, caption and send. The file is passed through
            // untouched, which is what keeps an animated GIF animated.
            onPasteFiles={(files) => setPending(files.map((file) => ({ file, kind: file.type.startsWith('video/') ? 'video' : 'image' })))}
            draftKey={conversation.id}
            ariaLabel={`Message ${conversation.title}`}
          />
          )}
        </div>
      </div>

      {/*
        The real picker, hidden. The attach menu's rows have to look like the
        other rows, and a file input cannot be one of those.
      */}
      <input
        ref={galleryRef}
        type="file"
        /*
          Pictures and clips only, so the phone opens its photo picker.

          Audio used to be in this list too, and a list with anything but
          images and videos in it sends Android to the old file browser
          instead of the photo grid (see MainActivity). A song or a recording
          goes through Document now. Some pickers ignore the list and hand
          audio back anyway; `probeKind` below still sorts that out.
        */
        accept="image/*,video/*"
        multiple
        hidden
        onChange={(event) => {
          const chosen = [...(event.target.files ?? [])];
          // Cleared first, so picking the same photo twice still fires.
          event.target.value = '';
          if (chosen.length === 0) return;

          void (async () => {
            /*
             * Asked, not assumed.
             *
             * This used to be `type.startsWith('video/')` and *everything else*
             * is a picture, which was wrong in both directions: a song went to
             * the photo composer to be drawn onto a canvas, and an audio-only
             * `.m4a` - which Android hands back as `video/mp4`, because that is
             * genuinely the container - opened the video trimmer and was sent
             * as a video with no picture in it. `probeKind` decodes it and
             * looks.
             */
            const media = await vetMedia(chosen);
            if (media.length > 0) setPending(media);
          })();
        }}
      />

      {/* Any file type, since a document is whatever the sender calls one. */}
      <input
        ref={documentRef}
        type="file"
        hidden
        onChange={(event) => {
          const file = event.target.files?.[0];
          event.target.value = '';
          if (!file) return;
          void (async () => {
            if (await refuseIfTooLarge(file, 'file')) return;
            /*
             * Probed here too, for the one thing that survives this path.
             *
             * A document keeps its type all the way to the recipient's bubble,
             * so an audio-only `.m4a` picked here - which the system reports as
             * `video/mp4` - would open a video player over a file with no
             * picture in it. Everything else is sent exactly as chosen.
             */
            const sending =
              (await probeKind(file)) === 'audio' ? retypedAsAudio(file) : file;
            await service.sendMessage({
              conversationId: conversation.id,
              body: '',
              document: { file: sending },
            });
          })();
        }}
      />

      {sheet === 'location' && (
        <LocationSheet
          onClose={() => setSheet(undefined)}
          onSend={(location) => {
            setSheet(undefined);
            void service.sendMessage({ conversationId: conversation.id, body: '', location });
          }}
        />
      )}

      {sheet === 'contact' && (
        <ContactSheet
          onClose={() => setSheet(undefined)}
          onSend={(contact) => {
            setSheet(undefined);
            void service.sendMessage({ conversationId: conversation.id, body: '', contact });
          }}
        />
      )}

      <LiveDrawOverlay link={liveLink} state={liveState} drawingCount={drawingCount} paused={sheet === 'draw'} />
      {drawBusy && (
        <div role="status" className="fixed inset-x-0 top-20 z-[70] mx-auto w-fit rounded-full bg-black/80 px-4 py-2 text-[14px] font-medium text-white">
          Someone is drawing right now
        </div>
      )}

      {sheet === 'draw' && (
        <Suspense fallback={null}>
          <SketchPad
            {...(liveLink ? { live: liveLink } : {})}
            onActivity={(on) => void service.setSketching(conversation.id, on)}
            onCancel={() => setSheet(undefined)}
            content={contentRef.current}
            onDone={(file, anchor) => {
              setSheet(undefined);
              // Not queued and not scrolled to: it lands where it was drawn.
              void service.sendMessage({
                conversationId: conversation.id,
                body: '',
                photo: { image: file, drawing: anchor },
              });
            }}
          />
        </Suspense>
      )}

      {sheet === 'event' && (
        <EventSheet
          onClose={() => setSheet(undefined)}
          onSend={(event) => {
            setSheet(undefined);
            void service.sendMessage({ conversationId: conversation.id, body: '', event });
          }}
        />
      )}


      {pending && (
        <Suspense fallback={null}>
        <MediaSendSheet
          items={pending}
          to={conversation.title}
          onCancel={() => setPending(undefined)}
          onAddMore={vetMedia}
          onSend={async (items, caption, viewOnce) => {
            /*
             * Queued, bytes and all, and the page closes at once. The media
             * outbox sends the set in order in the background, keeps it across
             * a closed app or a lost connection, and shows it in the thread
             * until it has gone (or failed, with Retry). See `media-outbox.ts`.
             */
            await queueMedia({
              conversationId: conversation.id,
              caption,
              viewOnce,
              items: items.map((item) =>
                item.kind === 'photo'
                  ? { kind: 'photo' as const, blob: item.image, name: 'photo' }
                  : { kind: 'video' as const, blob: item.file, name: item.file.name || 'video.mp4', ...(item.edit ? { edit: item.edit } : {}) },
              ),
            });
            setPending(undefined);
            window.setTimeout(() => bottomRef.current?.scrollIntoView({ block: 'end', behavior: 'smooth' }), 60);
          }}
        />
        </Suspense>
      )}

      {groupInfo && (
        <Suspense fallback={null}>
        <GroupInfoSheet conversation={conversation} onClose={() => setGroupInfo(false)} />
        </Suspense>
      )}

      {infoOpen && (
        <Suspense fallback={null}>
        <ChatInfo
          conversation={conversation}
          {...(partner ? { partner } : {})}
          members={members}
          isGroup={isGroup}
          messages={messages}
          status={{
            text: netTitle ? netTitle.toLowerCase() : headerStatus,
            live: !netTitle && headerLive,
            busy: Boolean(netTitle),
          }}
          canCall={canCall}
          menu={
            <ConversationMenu
              conversation={conversation}
              {...(canCall
                ? {
                    onCall: (kind: 'audio' | 'video') =>
                      placeCall(kind === 'audio' ? 'voice' : 'video'),
                  }
                : {})}
              {...(callBlockedReason && !isAi ? { callBlockedReason } : {})}
              onSelectMessages={() => {
                setInfoOpen(false);
                setSelection(new Set());
              }}
              onSearchMessages={() => {
                setInfoOpen(false);
                setSearching(true);
              }}
              onSharedMedia={() => setSharedMedia(true)}
              onDisappearing={() => setDisappearing(true)}
            />
          }
          onClose={() => setInfoOpen(false)}
          onSearch={() => {
            setInfoOpen(false);
            setSearching(true);
          }}
          onCall={(kind) => {
            setInfoOpen(false);
            placeCall(kind);
          }}
          onManageGroup={() => setGroupInfo(true)}
          onDisappearing={() => setDisappearing(true)}
          onJump={jumpTo}
        />
        </Suspense>
      )}

      {sharedMedia && (
        <SharedMediaSheet
          conversationId={conversation.id}
          onClose={() => setSharedMedia(false)}
          onJump={jumpTo}
        />
      )}

      {disappearing && (
        <DisappearingSheet
          conversation={conversation}
          onClose={() => setDisappearing(false)}
        />
      )}

      {isAi && aiOnboarding && (
        <AiOnboardingSheet
          conversationId={conversation.id}
          mode={aiOnboarding}
          preview={import.meta.env.DEV && new URLSearchParams(location.search).has('ai-onboarding')}
          onDone={() => setAiOnboarding(false)}
          onClose={() => setAiOnboarding(false)}
        />
      )}

      {isAi && aiMenu === 'menu' && (
        <Suspense fallback={null}>
          <AiDrawer
            currentId={conversation.id}
            onClose={() => setAiMenu(undefined)}
            onSettings={() => setAiMenu('settings')}
            onIdea={(text) => setComposerPrefill({ text })}
          />
        </Suspense>
      )}
      {isAi && aiMenu === 'settings' && (
        <Suspense fallback={null}>
          <AiSettingsPage
            conversationId={conversation.id}
            onClose={() => setAiMenu(undefined)}
            onCall={() => {
              if (!onCall) call.start(conversation.id, callVoice);
            }}
          />
        </Suspense>
      )}
      {isAi && aiProfileOpen && (
        <Suspense fallback={null}>
        <AiProfileSheet
          conversationId={conversation.id}
          onClose={() => setAiProfileOpen(false)}
          onExit={() => setAiProfileOpen(false)}
          onCall={() => {
            setAiProfileOpen(false);
            if (!onCall) call.start(conversation.id, callVoice);
          }}
          onChanged={() => {
            // ensure re-hydrates AI title/avatar and emits conversation:updated.
            void service.ensureAiConversation().catch(() => undefined);
          }}
        />
        </Suspense>
      )}
    </div>
  );
}

