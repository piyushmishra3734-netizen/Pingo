import { formatDuration, useAuth, useChat, type CallParticipant } from '@pingo/core';
import {
  Avatar,
  CameraFlipIcon,
  ChatIcon,
  FullscreenIcon,
  ScreenShareIcon,
  ScreenShareOffIcon,
  MicIcon,
  MicOffIcon,
  PhoneIcon,
  SpeakerIcon,
  VideoIcon,
  VideoOffIcon,
  cn,
} from '@pingo/ui';
import { useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';

import './call-screen.css';
import { useT } from '../i18n/useT.js';
import { CallChatPanel, useCallChatUnread, useChatWindow } from './CallChat.js';
import { useCall } from './CallProvider.js';
import { screenCaptureAvailable } from './screen-capture-support.js';
import { canOfferScreenShare, personBehind, primaryShare } from './screen-share-rules.js';

/**
 * The call surface: incoming sheet, in-call screen, voice and video.
 *
 * One component for all of it, because they are one thing at different moments  - 
 * the same avatar, the same name, the same status line, and what changes is the
 * action row and whether video sits behind it. Splitting them would mean the
 * avatar jumping the instant a call connects.
 *
 * ## Why it covers everything
 *
 * A call is modal in the real sense: while it is happening it is the only thing
 * the user is doing. So this sits above the app at `z-1000` rather than being
 * routed to, which also means answering a call does not lose the user's place in
 * whatever screen they were on.
 *
 * ## Video is a layer, not a different screen
 *
 * On a video call the remote picture fills the background and the avatar block
 * fades out once frames arrive. Until then - dialling, ringing, camera still
 * opening - it is exactly the voice layout, so there is never an empty black
 * rectangle where a person should be.
 */
export function CallOverlay() {
  const {
    call,
    answer,
    decline,
    hangUp,
    toggleMute,
    toggleCamera,
    switchCamera,
    cameraFacing,
    localStream,
    remoteStreams,
    screenStreams,
    toggleScreenShare,
    screenError,
    chat,
    sendChat,
    error,
    dismissError,
    failureNotice,
    speaker,
    weakConnection,
  } = useCall();
  const { users } = useChat();
  const { session } = useAuth();
  const t = useT();

  const [chatOpen, setChatOpen] = useState(false);
  const selfId = session?.user.id;
  const unread = useCallChatUnread(chat, chatOpen, selfId);

  /*
   * A floating window, but only while this device is the one sharing.
   *
   * The sharer is the person who cannot see PINGO - they are looking at
   * whatever they are presenting. Everybody else already has the panel in
   * front of them and does not need a second window on top of their desktop.
   */
  const chatWindow = useChatWindow(chatOpen && Boolean(call?.screenSharing));
  const wide = useWideWindow();

  // A call that ends with the panel open must not reopen it on the next one.
  useEffect(() => {
    if (!call) setChatOpen(false);
  }, [call]);

  /*
   * A call that never started still has something to say. "No microphone found"
   * arrives *after* the service has torn the call down, so without this the
   * screen closes and the reason goes with it.
   */
  /*
   * A call that did not connect keeps the screen for a moment after it ends,
   * saying why - the same beat a real call gives you before the line drops.
   * Not dismissable: it clears itself when the announcement finishes.
   */
  if (!call && failureNotice) return <CallError message={failureNotice} />;

  if (!call) return error ? <CallError message={error} onDismiss={dismissError} /> : null;

  // The service only knows the peer's id. The name comes from the chat roster,
  // which is where names live for everyone the user has ever spoken to.
  const known = users.find((user) => user.id === call.peer.userId);
  const name = known?.name ?? call.peer.name;
  const incoming = call.direction === 'incoming' && call.state === 'ringing';
  const video = call.kind === 'video';
  /*
   * Somebody is actually on the other end.
   *
   * The controls that need a second person - screen sharing, chat - wait for
   * this. Before it there is only your own equipment to set up, and three
   * switches is the whole of what a ringing phone should be asking you to
   * think about.
   */
  const connected = call.state === 'connected' || call.state === 'reconnecting';

  /*
   * A group call shows a roster instead of one big face.
   *
   * Branching on `participants` rather than on the conversation's kind keeps
   * this honest: it is the *call* that is a group call, and a call placed to
   * one person from inside a group is still a direct call.
   */
  const roster = call.participants;

  /*
   * "Are we actually showing a picture?" - not "is this a video call?".
   *
   * A video call spends its first seconds with no remote track at all, and the
   * peer may have their camera off for the whole call. Both of those must keep
   * the avatar layout rather than showing a black rectangle. A group never
   * takes the full-bleed path at all - one person cannot own the background
   * when four people are talking.
   */
  const primaryRemote = [...remoteStreams.values()][0];

  /*
   * A shared screen is the main content, whoever it belongs to.
   *
   * It outranks every camera including this device's own: somebody sharing is
   * showing the room something, and the faces become context around it. Only
   * the first is promoted - two people sharing at once is rare enough that
   * picking one and leaving the other as a tile beats a split view nobody could
   * read on a phone.
   */
  const share = primaryShare(screenStreams);
  const sharerId = share?.userId;
  const sharedScreen = share?.stream;

  const showingRemote =
    video && !roster && Boolean(primaryRemote?.getVideoTracks().length);

  /*
   * The face and the name step aside the moment there is a picture to show.
   * Hidden rather than unmounted: the timer stays in the accessibility tree.
   */
  const picture = showingRemote || Boolean(sharedScreen);

  /*
   * Over a picture the switches shrink into one frosted bar with hang-up at
   * its end, FaceTime-style, so they cover as little of the face as possible.
   * On the plain call screen they are the big iPhone circles with words.
   */
  const compact = picture;

  const switches = (
    <>
      <CallAction
        label={call.muted ? t('call.unmuteMic') : t('call.muteMic')}
        caption={call.muted ? t('call.capUnmute') : t('call.capMute')}
        compact={compact}
        tone="neutral"
        pressed={call.muted}
        onClick={toggleMute}
      >
        {call.muted ? <MicOffIcon size={compact ? 22 : 28} /> : <MicIcon size={compact ? 22 : 28} />}
      </CallAction>

      {video ? (
        <CallAction
          label={call.cameraOff ? t('call.cameraOn') : t('call.cameraOff')}
          caption={t('call.capCamera')}
          compact={compact}
          tone="neutral"
          pressed={call.cameraOff}
          onClick={toggleCamera}
        >
          {call.cameraOff ? <VideoOffIcon size={compact ? 22 : 28} /> : <VideoIcon size={compact ? 22 : 28} />}
        </CallAction>
      ) : null}

      {/* Offered from the first ring: reaching for the speaker before they pick up is normal. */}
      {speaker && (
        <CallAction
          label={speaker.on ? t('call.speakerOff') : t('call.speakerOn')}
          caption={t('call.capSpeaker')}
          compact={compact}
          tone="neutral"
          pressed={speaker.on}
          onClick={speaker.toggle}
        >
          <SpeakerIcon size={compact ? 22 : 28} />
        </CallAction>
      )}

      {/* Sharing and chat wait for somebody to be on the line. */}
      {connected &&
      canOfferScreenShare({
        kind: call.kind,
        onRoom: Boolean(toggleScreenShare),
        incoming,
        supported: screenCaptureAvailable(),
      }) &&
      toggleScreenShare ? (
        <CallAction
          label={call.screenSharing ? t('call.stopShare') : t('call.shareScreen')}
          caption={t('call.capShare')}
          compact={compact}
          tone="neutral"
          pressed={Boolean(call.screenSharing)}
          onClick={() => void toggleScreenShare()}
        >
          {call.screenSharing ? (
            <ScreenShareOffIcon size={compact ? 22 : 28} />
          ) : (
            <ScreenShareIcon size={compact ? 22 : 28} />
          )}
        </CallAction>
      ) : null}

      {connected && sendChat ? (
        <CallAction
          label={t('call.chatTitle')}
          caption={t('call.chatTitle')}
          compact={compact}
          tone="neutral"
          pressed={chatOpen}
          badge={unread}
          onClick={() => setChatOpen((open) => !open)}
        >
          <ChatIcon size={compact ? 22 : 28} />
        </CallAction>
      ) : null}
    </>
  );

  const hangUpButton = (
    <CallAction label={t('call.end')} caption={t('call.end')} tone="end" compact={compact} onClick={() => void hangUp()}>
      <PhoneIcon size={compact ? 24 : 32} className="rotate-[135deg]" />
    </CallAction>
  );

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={
        incoming
          ? video
            ? t('call.incomingVideo', { name })
            : t('call.incomingVoice', { name })
          : t('call.with', { name })
      }
      className={cn(
        /*
          The iPhone call screen: always dark whatever the app theme, the
          the app's own theme: light graphite-on-white, or white-on-graphite.
        */
        'call-root fixed! inset-0 z-1000 flex flex-col overflow-hidden bg-[var(--cs-bg)] text-[var(--cs-fg)]',
        // Over a picture everything is white, whatever the theme.
        picture && 'text-white',
        'pt-[max(3.5rem,calc(env(safe-area-inset-top)+2.25rem))] pb-[max(2.25rem,calc(env(safe-area-inset-bottom)+1.25rem))]',
        'animate-fade-in',
      )}
    >
      {!picture ? <CallBackdrop /> : null}

      {sharedScreen ? (
        <SharedScreen
          stream={sharedScreen}
          mine={Boolean(call.screenSharing)}
          /*
            The sharer, not the connection sharing: on Android the screen comes
            from `<user>#screen`, a second LiveKit participant.
          */
          who={users.find((u) => u.id === personBehind(sharerId ?? ''))?.name ?? name}
          faces={(roster ?? [{ userId: call.peer.userId, state: 'connected' as const }]).map(
            (participant) => {
              const person = users.find((user) => user.id === participant.userId);
              return {
                userId: participant.userId,
                name: person?.name ?? t('call.someone'),
                avatarUrl: person?.avatarUrl,
                stream: remoteStreams.get(participant.userId),
              };
            },
          )}
        />
      ) : showingRemote ? (
        <RemoteVideo stream={primaryRemote} />
      ) : null}

      {/* Name and status at the top, the way a phone call has always looked. */}
      <header
        className={cn(
          'relative flex shrink-0 flex-col items-center px-8 text-center',
          'transition-opacity duration-base ease-standard',
          picture && 'pointer-events-none opacity-0',
        )}
      >
        <p className="text-[13px] font-medium tracking-wide text-[var(--cs-fg-3)]">
          {video ? t('call.kindVideo') : t('call.kindVoice')}
        </p>
        <h1 className="mt-1 max-w-full truncate text-[34px] leading-tight font-normal tracking-[-0.02em]">
          {name}
        </h1>
        <p className="mt-1 text-[17px] text-[var(--cs-fg-2)] tabular-nums" aria-live="polite">
          <StatusLine state={call.state} direction={call.direction} connectedAt={call.connectedAt} />
          {roster ? <RosterCount participants={roster} /> : null}
        </p>
        {weakConnection ? <WeakLine /> : null}
        {error ? <p className="mt-2 text-[13px] text-[var(--cs-red)]">{error}</p> : null}

        {/* A refused capture prompt is not a broken call: say so, offer it again. */}
        {screenError && toggleScreenShare ? (
          <p className="mt-2 flex items-center justify-center gap-2 text-[13px] text-[var(--cs-red)]">
            {t('call.shareFailed')}
            <button
              type="button"
              onClick={() => void toggleScreenShare()}
              className="focus-ring rounded-full px-2 py-0.5 font-medium underline"
            >
              {t('call.tryAgain')}
            </button>
          </p>
        ) : null}
      </header>

      {/*
        The middle: one face, or the whole room. It takes what is left and
        scrolls inside itself, so however many people join, the buttons at the
        bottom never get pushed off the screen.
      */}
      <div
        className={cn(
          'call-scroll relative flex min-h-0 flex-1 flex-col overflow-y-auto px-5 py-6',
          'transition-opacity duration-base ease-standard',
          picture && 'pointer-events-none opacity-0',
        )}
      >
        <div className="my-auto flex justify-center">
          {roster ? (
            <CallRoster participants={roster} streams={remoteStreams} video={video} />
          ) : (
            <div className={cn('call-face', !connected && 'call-ripple')}>
              <Avatar name={name} id={call.peer.userId} src={known?.avatarUrl} size="2xl" />
            </div>
          )}
        </div>
      </div>

      {/* Over a picture: dark at the top and bottom, so the timer and the bar stay readable. */}
      {showingRemote ? (
        <>
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 top-0 h-40 bg-gradient-to-b from-black/55 to-transparent"
          />
          <div
            aria-hidden
            className="pointer-events-none absolute inset-x-0 bottom-0 h-48 bg-gradient-to-t from-black/60 to-transparent"
          />
        </>
      ) : null}

      {/* Over video the only thing worth saying is how long it has been. */}
      {showingRemote ? (
        <div className="pointer-events-none absolute inset-x-0 top-10 flex flex-col items-center gap-1">
          <span
            className="rounded-full bg-black/45 px-2.5 py-1 text-caption font-medium text-white/95 tabular-nums"
            aria-live="polite"
          >
            <StatusLine state={call.state} direction={call.direction} connectedAt={call.connectedAt} />
          </span>
          {weakConnection ? <WeakLine onVideo /> : null}
        </div>
      ) : null}

      {/* On video the status block is hidden behind the picture, so an error floats over it instead. */}
      {video && error && !incoming ? <CallError message={error} onDismiss={dismissError} /> : null}

      {/* The self-preview, from the moment the camera opens. */}
      {video && localStream && !incoming ? (
        <LocalPreview
          stream={localStream}
          cameraOff={call.cameraOff}
          mirrored={cameraFacing === 'user'}
          onFlip={() => void switchCamera()}
          flipLabel={t('call.switchCamera')}
          low={compact}
        />
      ) : null}

      <div className="relative mx-auto w-full max-w-[360px] shrink-0 px-6">
        {incoming ? (
          <div className="flex items-start justify-between px-4">
            <CallAction label={t('call.decline')} caption={t('call.decline')} tone="end" onClick={() => void decline()}>
              <PhoneIcon size={32} className="rotate-[135deg]" />
            </CallAction>
            <CallAction
              label={video ? t('call.answerVideo') : t('call.answer')}
              caption={t('call.answer')}
              tone="answer"
              pulse
              onClick={() => void answer()}
            >
              {video ? <VideoIcon size={32} /> : <PhoneIcon size={32} />}
            </CallAction>
          </div>
        ) : compact ? (
          <div className="mx-auto flex w-fit items-center gap-2.5 rounded-[30px] bg-black/45 p-2.5 shadow-[0_8px_30px_rgba(0,0,0,0.35)] backdrop-blur-xl">
            {switches}
            {hangUpButton}
          </div>
        ) : (
          <>
            {/* Three to a row, centred, like the iPhone's in-call keys. */}
            <div className="flex flex-wrap justify-center gap-x-[22px] gap-y-5">{switches}</div>
            <div className="mt-9 flex justify-center">{hangUpButton}</div>
          </>
        )}
      </div>

      {/* Docked beside a shared screen on a wide window, a sheet everywhere else. */}
      {chatOpen && sendChat && !chatWindow ? (
        <CallChatPanel
          messages={chat}
          onSend={sendChat}
          onClose={() => setChatOpen(false)}
          selfId={selfId}
          docked={Boolean(sharedScreen) && wide}
        />
      ) : null}

      {/* The same panel, in the floating window, while this device is the one sharing. */}
      {chatOpen && sendChat && chatWindow
        ? createPortal(
            <CallChatPanel
              messages={chat}
              onSend={sendChat}
              onClose={() => setChatOpen(false)}
              selfId={selfId}
              docked
            />,
            chatWindow as unknown as Element,
          )
        : null}
    </div>
  );
}

/**
 * The background of a call with no picture: plain graphite, lit softly from
 * the top - the classic phone-call look. No photo tint, so every call looks
 * the same calm way whoever is ringing.
 */
function CallBackdrop() {
  return (
    <div aria-hidden className="pointer-events-none absolute inset-0">
      <div className="absolute inset-0 bg-[image:var(--cs-ground)]" />
      <div className="absolute inset-x-0 top-0 h-[55%] bg-[image:var(--cs-glow)]" />
    </div>
  );
}

/** "· 3 of 5" after the status on a group call: how much of the room is here. */
function RosterCount({ participants }: { participants: CallParticipant[] }) {
  const here = participants.filter((p) => p.state === 'connected').length;
  return (
    <>
      {' · '}
      {here}/{participants.length}
    </>
  );
}

/**
 * Whether the window is wide enough to put two things side by side.
 *
 * A media query rather than a breakpoint class, because the answer changes
 * which component tree is built - `docked` is a prop, not a style - and a
 * class cannot decide that.
 */
function useWideWindow(): boolean {
  const [wide, setWide] = useState(
    () => typeof window !== 'undefined' && window.innerWidth >= 768,
  );

  useEffect(() => {
    const query = window.matchMedia('(min-width: 768px)');
    const onChange = () => setWide(query.matches);
    onChange();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, []);

  return wide;
}

/**
 * Binds a stream to a video element.
 *
 * `srcObject` is a property, not an attribute, so React cannot set it from JSX  - 
 * it has to be assigned through a ref. Re-run on every stream identity change,
 * which is also what makes `switchCamera`'s re-emit take effect.
 */
function useStream(stream: MediaStream | undefined) {
  const ref = useRef<HTMLVideoElement>(null);

  useEffect(() => {
    const element = ref.current;
    if (!element || !stream) return;
    element.srcObject = stream;
    void element.play().catch(() => {
      // Autoplay refusals are the browser's business; the element is muted, so
      // this only ever means a frame arrives a beat later.
    });
    return () => {
      element.srcObject = null;
    };
  }, [stream]);

  return ref;
}

/** The peer, full-bleed. Muted - their audio plays on the provider's `<audio>`. */
/**
 * Everyone on a group call, as a grid.
 *
 * ## Everybody is here from the first ring
 *
 * Including the people who have not picked up, dimmed and labelled. A grid that
 * filled in as people answered would give no sense of how big the room is or
 * who is still missing, and the tiles would jump under your eyes as each person
 * arrived - the two things you most want to be still while you wait.
 *
 * ## Faces, not video, past two people
 *
 * A four-way video mesh already asks a phone to encode one stream and decode
 * three. Laying them out as live rectangles invites six- and eight-person calls
 * that the format cannot carry. Video plays for a pair; beyond that the grid
 * shows who is here and lets the voices do the work - which is what these calls
 * are for anyway.
 */
/** Faces shown on a group call before the rest fold into "+N more". */
const ROSTER_FACES = 5;
const STATE_ORDER: Record<CallParticipant['state'], number> = { connected: 0, connecting: 1, ringing: 2, left: 3 };

function CallRoster({
  participants,
  streams,
  video,
}: {
  participants: CallParticipant[];
  streams: Map<string, MediaStream>;
  video: boolean;
}) {
  const { users } = useChat();
  const [all, setAll] = useState(false);

  // Two people is still a conversation with a face in it; past that it is a room.
  const showVideo = video && participants.length === 1;
  const few = participants.length <= 2;

  /*
   * A big group does not fill the screen with faces: the people already
   * talking come first, then a "+N more" circle says there are others - tap it
   * to see everyone. Six cells, two tidy rows, whatever the size of the group.
   */
  const ordered = [...participants].sort((a, b) => STATE_ORDER[a.state] - STATE_ORDER[b.state]);
  const fold = !all && ordered.length > ROSTER_FACES + 1;
  const shown = fold ? ordered.slice(0, ROSTER_FACES) : ordered;
  const hidden = ordered.length - shown.length;
  const cells = shown.length + (fold ? 1 : 0);
  const faceSize = few ? 'xl' : 'lg';

  return (
    <ul
      className={cn(
        'grid w-full max-w-sm justify-items-center gap-x-4 gap-y-6',
        cells <= 1 ? 'grid-cols-1' : cells <= 4 ? 'grid-cols-2' : 'grid-cols-3',
      )}
    >
      {shown.map((participant, i) => {
        const person = users.find((user) => user.id === participant.userId);
        const stream = streams.get(participant.userId);
        const live = showVideo && Boolean(stream?.getVideoTracks().length);
        const here = participant.state === 'connected';

        return (
          <li
            key={participant.userId}
            className="call-tile flex w-full min-w-0 flex-col items-center gap-2"
            style={{ animationDelay: `${Math.min(i, 12) * 40}ms` }}
            aria-label={`${person?.name ?? 'Someone'}, ${participant.state}`}
          >
            <span
              className={cn(
                'call-disc transition-opacity duration-base ease-standard',
                here ? 'opacity-100' : 'opacity-50',
                participant.state !== 'left' && !here && 'call-tile-ring',
              )}
            >
              {live ? (
                <RemoteVideo stream={stream} inline />
              ) : (
                <Avatar name={person?.name ?? 'Someone'} id={participant.userId} src={person?.avatarUrl} size={faceSize} />
              )}
            </span>
            <span className="w-full truncate text-center text-[13px] text-[var(--cs-fg)]">{person?.name ?? 'Someone'}</span>
            {!here && (
              <span className="-mt-1.5 text-[12px] text-[var(--cs-fg-3)]">
                {participant.state === 'left' ? 'Left' : 'Ringing…'}
              </span>
            )}
          </li>
        );
      })}

      {fold ? (
        <li
          className="call-tile flex w-full flex-col items-center gap-2"
          style={{ animationDelay: `${ROSTER_FACES * 40}ms` }}
        >
          <button
            type="button"
            onClick={() => setAll(true)}
            aria-label={`${hidden} more people on this call, show everyone`}
            className="call-disc size-[62px] place-items-center bg-[var(--cs-key)] text-[19px] font-medium text-[var(--cs-fg)] transition active:scale-95 active:bg-[var(--cs-key-down)]"
          >
            +{hidden}
          </button>
          <span className="text-[13px] text-[var(--cs-fg-3)]">more</span>
        </li>
      ) : null}
    </ul>
  );
}

function RemoteVideo({
  stream,
  inline = false,
}: {
  stream: MediaStream | undefined;
  /** Sized to a roster tile instead of filling the screen. */
  inline?: boolean;
}) {
  const ref = useStream(stream);

  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted
      /*
        `cover`, not `contain`. A portrait phone camera inside a landscape window
        letterboxes into thick black bars with `contain`; cropping to fill is what
        every video app does and what people expect to see.
      */
      className={cn(
        'object-cover',
        inline
          ? 'size-20 rounded-full bg-surface-sunken'
          : 'absolute inset-0 size-full',
      )}
    />
  );
}

/**
 * The little picture of yourself, bottom right, with its own camera switch.
 *
 * ## Where it sits
 *
 * Bottom right, above the controls, because that is where every video call
 * anybody has used puts it - and because the top of the screen belongs to the
 * other person's name. It used to be top right, over exactly that.
 *
 * ## Why the flip button lives here
 *
 * Switching between the front and rear camera changes *this* picture and
 * nothing else, so the control belongs on it. In the row below it was a sixth
 * anonymous circle competing with hang-up; here it needs no label, because it
 * is sitting on the thing it changes. It also disappears with the preview when
 * the camera is off, which is correct - there is nothing to flip.
 *
 * Kept out of the accessibility tree apart from the button: a mirrored video of
 * yourself has nothing to announce, but a control does.
 */
function LocalPreview({
  stream,
  cameraOff,
  mirrored,
  onFlip,
  flipLabel,
  low,
}: {
  stream: MediaStream;
  cameraOff: boolean;
  /** The front camera, shown as a mirror; the rear one shows the world the right way round. */
  mirrored: boolean;
  onFlip: () => void;
  flipLabel: string;
  /** Controls are the compact bar: the bottom corners can sit lower. */
  low: boolean;
}) {
  const ref = useStream(stream);
  const { corner, dragging, handlers } = useDraggableCorner();

  return (
    <div
      {...handlers}
      className={cn(
        'absolute z-10 overflow-hidden rounded-2xl',
        'h-36 w-28 border border-white/20 bg-black shadow-xl',
        'touch-none select-none',
        // Bottom corners clear the control block: two rows ending 96px up.
        corner === 'bottom-right' && (low ? 'right-4 bottom-32' : 'right-4 bottom-[21rem]'),
        corner === 'bottom-left' && (low ? 'bottom-32 left-4' : 'bottom-[21rem] left-4'),
        corner === 'top-right' && 'top-24 right-4',
        corner === 'top-left' && 'top-24 left-4',
        // No transition while a finger is on it, or the tile lags behind.
        !dragging && 'transition-all duration-base ease-standard',
        dragging && 'scale-105 shadow-2xl',
        // Hidden rather than unmounted, so turning the camera back on does not
        // rebuild the element and lose the first second of picture.
        cameraOff && 'pointer-events-none opacity-0',
      )}
    >
      <video
        ref={ref}
        autoPlay
        playsInline
        muted
        aria-hidden
        /*
          Mirrored for the front camera, like every selfie preview and every
          video app; the rear camera is shown as it is. Only the preview -
          what the peer receives is never flipped.
        */
        className={cn('size-full object-cover', mirrored && '-scale-x-100')}
      />

      <button
        type="button"
        onClick={onFlip}
        aria-label={flipLabel}
        className={cn(
          'focus-ring absolute right-1.5 bottom-1.5 grid size-8 place-items-center',
          'rounded-full bg-black/55 text-white',
          'transition-transform duration-instant active:scale-90',
        )}
      >
        <CameraFlipIcon size={16} />
      </button>
    </div>
  );
}

type Corner = 'bottom-right' | 'bottom-left' | 'top-right' | 'top-left';

/**
 * Lets the self-preview be dragged out of the way, and snapped to a corner.
 *
 * ## Corners, not free placement
 *
 * The tile only ever exists to be got out of the way of something - a face, a
 * shared spreadsheet, a caption. Four corners answers that completely, and it
 * is the arrangement that cannot be got wrong: nothing ends up half off the
 * screen, nothing needs remembering in pixels, and a rotation does not leave
 * the tile somewhere that no longer exists.
 *
 * ## Why the drag is measured, not followed
 *
 * The element does not move under the finger - it snaps when the finger lifts.
 * Following the pointer means positioning in pixels, which means owning the
 * edges, the safe areas and the rotation, all to end at one of four places
 * anyway. The lift decides, and the scale-up during the drag is what says the
 * gesture was noticed.
 *
 * The flip button is inside the tile and must still be pressable, so a gesture
 * that never really moved is not a drag at all.
 */
function useDraggableCorner() {
  const [corner, setCorner] = useState<Corner>('bottom-right');
  const [dragging, setDragging] = useState(false);
  const from = useRef<{ x: number; y: number } | undefined>(undefined);

  const onPointerDown = (event: React.PointerEvent<HTMLDivElement>) => {
    from.current = { x: event.clientX, y: event.clientY };
    setDragging(true);
  };

  const onPointerUp = (event: React.PointerEvent<HTMLDivElement>) => {
    const start = from.current;
    from.current = undefined;
    setDragging(false);
    if (!start) return;

    // Under this it was a tap, and the flip button underneath needs it.
    const moved = Math.hypot(event.clientX - start.x, event.clientY - start.y);
    if (moved < 24) return;

    setCorner(
      `${event.clientY < window.innerHeight / 2 ? 'top' : 'bottom'}-${
        event.clientX < window.innerWidth / 2 ? 'left' : 'right'
      }` as Corner,
    );
  };

  return {
    corner,
    dragging,
    handlers: {
      onPointerDown,
      onPointerUp,
      // A pointer that leaves the window must not leave the tile enlarged.
      onPointerCancel: () => {
        from.current = undefined;
        setDragging(false);
      },
    },
  };
}

/** A toast for a call that could not begin. Dismissible, and never blocking. */
function CallError({ message, onDismiss }: { message: string; onDismiss?: () => void }) {
  return (
    <div
      role="status"
      className={cn(
        'fixed inset-x-0 top-4 z-1000 mx-auto w-fit max-w-[90vw]',
        'glass-surface flex items-center gap-3 rounded-full px-4 py-2.5 shadow-md',
        'animate-fade-in',
      )}
    >
      <span className="text-caption text-ink">{message}</span>
      <button
        type="button"
        onClick={onDismiss}
        className="focus-ring rounded-full px-2 py-0.5 text-caption font-medium text-brand"
      >
        Dismiss
      </button>
    </div>
  );
}

/**
 * The one line under the name.
 *
 * Once connected it becomes a running timer, which is the only part of this
 * screen that needs to re-render every second - so the interval lives here and
 * not in the provider, where it would re-render the whole app.
 */
/**
 * "Weak connection", said once, quietly.
 *
 * A call that is breaking up is the one moment a person starts to doubt the app
 * rather than the network - they repeat themselves, hear nothing back, and hang
 * up believing PINGO dropped it. One line naming what is actually happening
 * turns that into an ordinary bad signal, which is the same thing every other
 * phone call in their life has taught them to wait out.
 *
 * Deliberately not an error: nothing has failed, nothing needs dismissing, and
 * a call still in progress must not be dressed up as a call that has broken.
 * It appears and disappears with the measurement, so it stops saying so the
 * moment the line recovers.
 */
function WeakLine({ onVideo = false }: { onVideo?: boolean }) {
  return (
    <p
      role="status"
      className={cn(
        'mt-1 flex items-center justify-center gap-1.5 text-caption',
        onVideo ? 'text-white/90 drop-shadow-lg' : 'text-warning',
      )}
    >
      <span
        aria-hidden
        className="size-1.5 shrink-0 animate-pulse rounded-full bg-current"
      />
      Weak connection
    </p>
  );
}

function StatusLine({
  state,
  direction,
  connectedAt,
}: {
  state: string;
  direction: 'incoming' | 'outgoing';
  connectedAt?: number;
}) {
  const t = useT();
  const [now, setNow] = useState(() => Date.now());

  useEffect(() => {
    if (!connectedAt) return;
    const id = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(id);
  }, [connectedAt]);

  if (state === 'connected' && connectedAt) {
    return <>{formatDuration(Math.floor((now - connectedAt) / 1000))}</>;
  }

  switch (state) {
    case 'dialling':
      return <>{t('call.calling')}</>;
    case 'ringing':
      return <>{direction === 'incoming' ? t('call.incomingShort') : t('call.ringing')}</>;
    case 'connecting':
      return <>{t('call.connecting')}</>;
    case 'reconnecting':
      return <>{t('call.reconnecting')}</>;
    default:
      return <>{t('call.ended')}</>;
  }
}

/** A call button: a big target, and a word under it so nobody has to guess. */
function CallAction({
  label,
  caption,
  tone,
  pressed,
  badge,
  compact = false,
  pulse = false,
  onClick,
  children,
}: {
  label: string;
  /** The word under the button. The full `label` stays for screen readers. */
  caption?: string;
  /**
   * `neutral` is a switch; the other two are how a call begins and ends.
   * Red appears once on this screen, and it is the thing you cannot undo.
   */
  tone: 'answer' | 'end' | 'neutral';
  pressed?: boolean;
  /** A count to show on the corner. Zero draws nothing. */
  badge?: number;
  /** In the frosted bar over a picture: smaller, and no word under it. */
  compact?: boolean;
  /** Breathes while ringing, so the answer button is found at a glance. */
  pulse?: boolean;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <div className={cn('flex shrink-0 flex-col items-center gap-2', !compact && 'w-[76px]')}>
      <button
        type="button"
        aria-label={badge ? `${label}, ${badge} new` : label}
        aria-pressed={tone === 'neutral' ? pressed : undefined}
        onClick={onClick}
        className={cn(
          'focus-ring relative grid shrink-0 place-items-center rounded-full',
          compact ? 'size-[50px]' : 'size-[76px]',
          'transition-[transform,background-color,color] duration-150 ease-out active:scale-[0.92]',
          tone === 'answer' && 'bg-[#34c759] text-white',
          tone === 'answer' && pulse && 'call-answer-pulse',
          tone === 'end' && 'bg-[#ff3b30] text-white active:bg-[#d70015]',
          /*
            The iPhone in-call key: a soft tinted disc, filled solid when the
            switch is on - that is how "muted" announces itself. Theme
            colours on the call screen, always white glass over a picture.
          */
          tone === 'neutral' &&
            (compact
              ? pressed
                ? 'bg-white text-black'
                : 'bg-white/[0.16] text-white backdrop-blur-xl active:bg-white/30'
              : pressed
                ? 'bg-[var(--cs-fg)] text-[var(--cs-bg)]'
                : 'bg-[var(--cs-key)] text-[var(--cs-fg)] backdrop-blur-xl active:bg-[var(--cs-key-down)]'),
        )}
      >
        {children}
        {badge ? (
          <span
            aria-hidden
            className="absolute -top-0.5 -right-0.5 grid min-w-5 place-items-center rounded-full bg-[#ff3b30] px-1.5 py-0.5 text-[11px] font-semibold text-white tabular-nums"
          >
            {badge > 9 ? '9+' : badge}
          </span>
        ) : null}
      </button>
      {caption && !compact ? (
        <span aria-hidden className="max-w-full truncate text-[13px] text-[var(--cs-fg)]">
          {caption}
        </span>
      ) : null}
    </div>
  );
}

/**
 * Somebody's screen, as the main content of the call.
 *
 * ## `contain`, not `cover`
 *
 * The opposite of every other video in this file, and deliberately. A face
 * cropped to fill looks right; a spreadsheet cropped to fill has lost the
 * column somebody is pointing at. A shared screen is information, so all of it
 * is shown and the letterboxing is accepted.
 *
 * ## Fullscreen is on the surface, not in a menu
 *
 * The one thing anybody wants from a shared screen on a phone is *bigger*.
 * `requestFullscreen` is asked of the wrapper rather than the video element,
 * because on iOS a fullscreen `<video>` is taken over by the system player -
 * which would put native controls over a live call and lose the call UI behind
 * it. Where the API is missing entirely the button is not drawn.
 */
function SharedScreen({
  stream,
  who,
  mine,
  faces,
}: {
  stream: MediaStream;
  /** Whose screen it is. Said differently for your own - you know it is yours. */
  who: string;
  mine: boolean;
  /** Everybody else on the call, for the strip along the bottom. */
  faces: { userId: string; name: string; avatarUrl?: string; stream?: MediaStream }[];
}) {
  const t = useT();
  const ref = useStream(stream);
  const frame = useRef<HTMLDivElement>(null);
  const [full, setFull] = useState(false);

  useEffect(() => {
    const onChange = () => setFull(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const canFullscreen =
    typeof document !== 'undefined' && Boolean(document.fullscreenEnabled);

  const toggle = () => {
    if (document.fullscreenElement) {
      void document.exitFullscreen().catch(() => undefined);
      return;
    }
    void frame.current?.requestFullscreen?.().catch(() => undefined);
  };

  return (
    <div
      ref={frame}
      /*
        `backdrop`, the same near-black the camera and the story viewer sit on,
        and the one colour that does not follow the theme - a shared screen is
        a picture, and a picture is dark around the edges in every product on
        earth. Using `ink` here would turn the stage white in dark mode.
      */
      className="absolute inset-0 bg-backdrop"
    >
      <video ref={ref} autoPlay playsInline muted className="size-full object-contain" />

      {/*
        One bar across the top carrying everything: who is presenting on the
        left, the controls on the right. Two floating islands at different
        heights was the arrangement before, and it read as two unrelated things
        stuck on rather than one piece of chrome belonging to the stage.
      */}
      <div className="pointer-events-none absolute inset-x-0 top-0 flex items-start justify-between gap-3 p-3 pt-10">
        <span
          className={cn(
            'pointer-events-auto flex items-center gap-2 rounded-full py-1.5 pr-3.5 pl-2.5',
            'bg-black/55 text-white backdrop-blur-glass',
            'text-caption font-medium',
          )}
        >
          {/*
            A live dot, because a still frame and a frozen one look identical.
            It is the one piece of motion on this surface and it earns its
            place: it is the difference between "this is happening" and "this
            has stopped".
          */}
          <span
            aria-hidden
            className="size-2 shrink-0 animate-pulse rounded-full bg-danger"
          />
          {mine ? t('call.youArePresenting') : t('call.isPresenting', { name: who })}
        </span>

        {canFullscreen && (
          <button
            type="button"
            onClick={toggle}
            aria-label={full ? t('call.exitFullscreen') : t('call.fullscreen')}
            className={cn(
              'pointer-events-auto focus-ring grid size-10 shrink-0 place-items-center rounded-full',
              'bg-black/55 text-white backdrop-blur-glass',
              'transition-transform duration-instant active:scale-95',
            )}
          >
            <FullscreenIcon size={20} />
          </button>
        )}
      </div>

      {/*
        The faces, kept along the bottom of the stage.

        A shared screen with nobody visible beside it is a screen recording, not
        a call. The strip is small on purpose - the content is the point and the
        people are context - and it sits above the control row rather than
        behind it.
      */}
      {faces.length > 0 && (
        <ul className="pointer-events-none absolute inset-x-0 bottom-28 flex justify-center gap-2 px-3">
          {faces.map((face) => (
            <li key={face.userId}>
              {face.stream?.getVideoTracks().length ? (
                <span className="block overflow-hidden rounded-lg border border-white/15 shadow-lg">
                  <PresenterFace stream={face.stream} />
                </span>
              ) : (
                <Avatar name={face.name} id={face.userId} src={face.avatarUrl} size="md" />
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}

/** A face beside a shared screen. Small, cropped to fill, always muted. */
function PresenterFace({ stream }: { stream: MediaStream }) {
  const ref = useStream(stream);
  return (
    <video
      ref={ref}
      autoPlay
      playsInline
      muted
      className="h-16 w-24 bg-backdrop object-cover"
    />
  );
}
