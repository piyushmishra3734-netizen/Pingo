/**
 * Inside a meeting.
 *
 * The stage is everyone (a grid, or a shared screen with the faces beside it),
 * and one bar at the bottom holds what a meeting app holds: mic, camera,
 * screen, hand, reactions, chat, people, more, leave. Chat and people open as
 * a side panel on a computer and over the call on a phone.
 *
 * The host also keeps the door (admit, deny, admit all), the room (lock, mute
 * everyone, remove someone, record) and the end of it (end for everyone, or
 * leave and let it carry on).
 */

import { Avatar, cn } from '@pingo/ui';
import {
  Check,
  CircleDot,
  Copy,
  Ellipsis,
  Hand,
  Lock,
  LockOpen,
  MessageSquare,
  Mic,
  MicOff,
  Paperclip,
  PhoneOff,
  ScreenShare,
  ScreenShareOff,
  SendHorizontal,
  Settings2,
  Smile,
  Square,
  Users,
  Video,
  VideoOff,
  X,
} from 'lucide-react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { Sheet, SheetCancel, SheetItem } from '../../components/Sheet.js';
import type { MeetPeer, MeetRoom as Room, MeetSignal } from '../../lib/livekit/meet-room.js';
import { liveScreenShareMode, stopNativeScreenShare } from '../../lib/livekit/native-screen.js';
import { LiveRoomView, remoteTile, type LiveTile } from '../live/LiveRoomView.js';
import { LinkedText, LiveFileCard, LiveReconnecting, LiveWeakConnection, LocalVideo, buzz, useMicLevel } from '../live/LiveWidgets.js';
import { LiveRecorder, canRecordLive, saveRecording, type RecordSources } from '../live/recorder.js';
import type { useLivePreview } from '../live/useLivePreview.js';
import {
  meetingGrant,
  meetingLink,
  sendFile,
  sendMessage,
  setHand,
  setSeat,
  updateMeeting,
  type MeetingDoor,
} from './meet-service.js';
import { useMeeting } from './useMeeting.js';

const REACTIONS = ['👍', '❤️', '😂', '👏', '🎉', '😮'];

type Preview = ReturnType<typeof useLivePreview>;

interface Floating {
  id: string;
  emoji: string;
  name: string;
}

function useClock(from: number | undefined): string {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, []);
  if (!from) return '';
  const seconds = Math.max(0, Math.floor((now - from) / 1000));
  const two = (n: number) => String(n).padStart(2, '0');
  const hours = Math.floor(seconds / 3600);
  return hours > 0 ? `${hours}:${two(Math.floor((seconds % 3600) / 60))}:${two(seconds % 60)}` : `${Math.floor(seconds / 60)}:${two(seconds % 60)}`;
}

function BarButton({
  label,
  onClick,
  active = true,
  danger,
  badge,
  children,
  className,
}: {
  label: string;
  onClick: () => void;
  /** Off-state buttons (mic off, camera off) turn red, the way meeting apps show them. */
  active?: boolean;
  danger?: boolean;
  badge?: number;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      onClick={onClick}
      className={cn(
        'focus-ring relative grid size-12 shrink-0 place-items-center rounded-full transition-colors duration-150 active:opacity-70',
        danger ? 'bg-danger text-white' : active ? 'bg-white/[0.1] text-white hover:bg-white/[0.16]' : 'bg-danger/90 text-white',
        className,
      )}
    >
      {children}
      {badge ? (
        <span className="absolute -top-0.5 -right-0.5 grid h-5 min-w-5 place-items-center rounded-full bg-white px-1 text-[11px] font-bold text-black tabular-nums">
          {badge > 9 ? '9+' : badge}
        </span>
      ) : null}
    </button>
  );
}

/** Your own mic button: a ring that moves with your voice, red when muted. */
function MicButton({ stream, on, onToggle }: { stream: MediaStream | undefined; on: boolean; onToggle: () => void }) {
  const level = useMicLevel(stream);
  return (
    <BarButton label={on ? 'Mute' : 'Unmute'} active={on} onClick={onToggle}>
      {on && <span aria-hidden className="pointer-events-none absolute inset-0 rounded-full ring-2 ring-online" style={{ opacity: Math.min(1, level * 1.6) }} />}
      {on ? <Mic size={20} strokeWidth={1.75} /> : <MicOff size={20} strokeWidth={1.75} />}
    </BarButton>
  );
}

export function MeetRoom({ door, meId, preview, onLeave }: { door: MeetingDoor; meId: string; preview: Preview; onLeave: () => void }) {
  const { meeting, people, chat, addMessage } = useMeeting(door.id);
  const isHost = door.isHost;
  const roomRef = useRef<Room | undefined>(undefined);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const [peers, setPeers] = useState<MeetPeer[]>([]);
  const [speaking, setSpeaking] = useState<string[]>([]);
  const [connected, setConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [weak, setWeak] = useState(false);
  const [rejoin, setRejoin] = useState(0);
  const [joinError, setJoinError] = useState<string>();
  const [myScreen, setMyScreen] = useState<MediaStream | undefined>();
  const screenCapture = useRef<MediaStream | undefined>(undefined);
  const [swapped, setSwapped] = useState(false);
  const [panel, setPanel] = useState<'chat' | 'people' | undefined>();
  const [showMore, setShowMore] = useState(false);
  const [showReactions, setShowReactions] = useState(false);
  const [showDevices, setShowDevices] = useState(false);
  const [confirmLeave, setConfirmLeave] = useState(false);
  const [floating, setFloating] = useState<Floating[]>([]);
  const [toast, setToast] = useState<{ text: string; action?: { label: string; run: () => void } }>();
  const [copied, setCopied] = useState(false);
  const [seenChat, setSeenChat] = useState(0);
  const [recording, setRecording] = useState<{ recorder: LiveRecorder; startedAt: number } | undefined>();
  const [ended, setEnded] = useState<'ended' | 'removed' | undefined>();

  const desktop = typeof matchMedia === 'function' && !matchMedia('(pointer: coarse)').matches;
  const shareMode = liveScreenShareMode();
  const micOn = Boolean(preview.stream?.getAudioTracks().length) && !preview.muted;
  const camOn = preview.status === 'ready' && !preview.cameraOff;

  const byId = useMemo(() => new Map(people.map((person) => [person.userId, person])), [people]);
  const nameOf = useCallback((id: string) => byId.get(id)?.name ?? (id === meId ? 'You' : 'Someone'), [byId, meId]);
  const waiting = people.filter((person) => person.status === 'waiting');
  const mine = byId.get(meId);
  const handUp = Boolean(mine?.handRaisedAt);

  const showToast = useCallback((text: string, action?: { label: string; run: () => void }) => {
    setToast({ text, ...(action ? { action } : {}) });
    window.setTimeout(() => mounted.current && setToast((current) => (current?.text === text ? undefined : current)), 5000);
  }, []);

  // ---- the call --------------------------------------------------------------
  const setMic = useCallback(
    (on: boolean) => {
      preview.setMuted(!on);
      roomRef.current?.setMicrophoneEnabled(on);
    },
    [preview],
  );
  const setCam = useCallback(
    (on: boolean) => {
      preview.setCameraOff(!on);
      roomRef.current?.setCameraEnabled(on);
    },
    [preview],
  );

  const onSignal = useCallback(
    (from: string, signal: MeetSignal) => {
      if (signal.type === 'reaction') {
        const id = crypto.randomUUID();
        setFloating((list) => [...list.slice(-12), { id, emoji: signal.emoji, name: nameOf(from) }]);
        window.setTimeout(() => mounted.current && setFloating((list) => list.filter((entry) => entry.id !== id)), 4200);
        return;
      }
      // Only the host's word counts for these.
      if (from !== door.hostId) return;
      if (signal.type === 'mute' && (signal.to === 'all' || signal.to === meId) && !isHost) {
        setMic(false);
        showToast('The host muted you');
      }
      if (signal.type === 'ask-unmute' && signal.to === meId) {
        showToast('The host is asking you to unmute', { label: 'Unmute', run: () => setMic(true) });
      }
    },
    [door.hostId, isHost, meId, nameOf, setMic, showToast],
  );
  const signalRef = useRef(onSignal);
  signalRef.current = onSignal;

  useEffect(() => {
    if (roomRef.current || preview.status === 'starting' || ended) return;
    let cancelled = false;
    void (async () => {
      try {
        const grant = await meetingGrant(door.id);
        const { joinMeeting } = await import('../../lib/livekit/meet-room.js');
        if (cancelled) return;
        // eslint-disable-next-line prefer-const
        let joined: Room | undefined;
        joined = await joinMeeting(grant, preview.stream, {
          onPeers: (next) => mounted.current && setPeers(next),
          onSpeakers: (ids) => mounted.current && setSpeaking(ids),
          onConnection: (state) => mounted.current && setReconnecting(state === 'reconnecting'),
          onQuality: (isWeak) => mounted.current && setWeak(isWeak),
          onSignal: (from, signal) => signalRef.current(from, signal),
          onDisconnected: () => {
            if (!mounted.current || roomRef.current !== joined) return;
            roomRef.current = undefined;
            setConnected(false);
            setReconnecting(true);
            setMyScreen(undefined);
            window.setTimeout(() => mounted.current && setRejoin((count) => count + 1), 1500);
          },
        });
        if (cancelled) {
          await joined.leave().catch(() => undefined);
          return;
        }
        roomRef.current = joined;
        joined.setMicrophoneEnabled(!preview.muted);
        joined.setCameraEnabled(!preview.cameraOff);
        if (mounted.current) {
          setConnected(true);
          setReconnecting(false);
          setJoinError(undefined);
        }
      } catch (cause) {
        if (cancelled || !mounted.current) return;
        setJoinError(cause instanceof Error ? cause.message : 'Could not join the call.');
        if (rejoin < 5) window.setTimeout(() => mounted.current && setRejoin((count) => count + 1), 4000);
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [door.id, preview.status, rejoin, ended]);

  // A flipped camera or a new device is a new stream: swap it in.
  useEffect(() => {
    if (preview.stream) void roomRef.current?.replaceStream(preview.stream).catch(() => undefined);
  }, [preview.stream]);

  const hangUp = useCallback(async () => {
    const room = roomRef.current;
    roomRef.current = undefined;
    await stopNativeScreenShare().catch(() => undefined);
    await room?.leave().catch(() => undefined);
  }, []);

  useEffect(() => () => void hangUp(), [hangUp]);

  // The meeting ended, or the host took us out.
  useEffect(() => {
    if (meeting?.status === 'ended' && !ended) {
      setEnded('ended');
      void hangUp();
    }
  }, [meeting?.status, ended, hangUp]);
  useEffect(() => {
    if (mine?.status === 'removed' && !ended) {
      setEnded('removed');
      void hangUp();
    }
  }, [mine?.status, ended, hangUp]);

  // Someone at the door: the host hears about it once per person.
  const announced = useRef(new Set<string>());
  useEffect(() => {
    if (!isHost) return;
    for (const person of waiting) {
      if (announced.current.has(person.userId)) continue;
      announced.current.add(person.userId);
      buzz([12, 40, 12]);
      showToast(`${person.name} wants to join`, { label: 'Admit', run: () => void setSeat(door.id, person.userId, 'admitted') });
    }
  }, [isHost, waiting, door.id, showToast]);

  // ---- actions ---------------------------------------------------------------
  const toggleScreen = async () => {
    const room = roomRef.current;
    if (!room) return;
    try {
      if (myScreen) {
        await room.stopScreenShare();
        screenCapture.current = undefined;
        setMyScreen(undefined);
      } else if (shareMode === 'native') {
        // The phone's own share joins as `<me>#screen` with a screen-only pass.
        const grant = await meetingGrant(door.id, true);
        const plugin = (globalThis as { Capacitor?: { Plugins?: Record<string, { start: (o: { url: string; token: string }) => Promise<void> }> } }).Capacitor?.Plugins?.ScreenCapture;
        await plugin?.start(grant);
      } else {
        const captured = await room.startScreenShare(() => {
          screenCapture.current = undefined;
          if (mounted.current) setMyScreen(undefined);
        });
        screenCapture.current = captured;
        setMyScreen(new MediaStream(captured.getVideoTracks()));
      }
    } catch {
      // Cancelled in the picker: nothing changes.
    }
  };

  const react = (emoji: string) => {
    roomRef.current?.send({ type: 'reaction', emoji });
    signalRef.current(meId, { type: 'reaction', emoji });
    setShowReactions(false);
    buzz(8);
  };

  const toggleHand = () => {
    void setHand(door.id, meId, !handUp);
    buzz(10);
  };

  const copyLink = async () => {
    try {
      await navigator.clipboard.writeText(meetingLink(door.code));
    } catch {
      // The link is also in the More sheet's line.
    }
    setCopied(true);
    window.setTimeout(() => mounted.current && setCopied(false), 1600);
  };

  const recordSources = useRef<RecordSources>({ faces: [], audio: [] });
  const startRecording = () => {
    try {
      const recorder = new LiveRecorder(() => recordSources.current);
      recorder.start();
      setRecording({ recorder, startedAt: Date.now() });
      void updateMeeting(door.id, { recording: true });
    } catch {
      showToast("Couldn't start recording here");
    }
  };
  const stopRecording = async () => {
    const running = recording;
    if (!running) return;
    setRecording(undefined);
    const blob = await running.recorder.stop();
    if (blob.size > 0) saveRecording(blob, running.startedAt);
    void updateMeeting(door.id, { recording: false });
  };
  const recordingRef = useRef(stopRecording);
  recordingRef.current = stopRecording;
  useEffect(() => () => void recordingRef.current(), []);

  const leave = async (endForAll: boolean) => {
    setConfirmLeave(false);
    await recordingRef.current().catch(() => undefined);
    if (endForAll) await updateMeeting(door.id, { status: 'ended' }).catch(() => undefined);
    else await setSeat(door.id, meId, 'left').catch(() => undefined);
    await hangUp();
    onLeave();
  };

  // ---- the stage -------------------------------------------------------------
  const peerScreen = peers.find((peer) => peer.screen);
  const screen = myScreen ?? peerScreen?.screen;
  const screenOwner = myScreen ? 'You' : peerScreen ? nameOf(peerScreen.id) : undefined;

  const meTile: LiveTile = {
    id: meId,
    name: 'You',
    ...(mine?.avatarUrl ? { avatarUrl: mine.avatarUrl } : {}),
    ...(camOn ? { node: <LocalVideo stream={preview.stream} mirror={preview.facing === 'user'} /> } : {}),
    video: camOn,
    muted: !micOn,
    hand: handUp,
    note: 'Camera is off',
  };
  const tiles: LiveTile[] = [
    meTile,
    ...peers.map((peer) => {
      const person = byId.get(peer.id);
      return remoteTile(peer.stream, {
        id: peer.id,
        name: nameOf(peer.id) + (peer.id === door.hostId ? ' (host)' : ''),
        ...(person?.avatarUrl ? { avatarUrl: person.avatarUrl } : {}),
        cameraOff: peer.cameraOff,
        muted: peer.micOff,
        hand: Boolean(person?.handRaisedAt),
        note: 'Camera is off',
        ...(isHost && peer.id !== meId ? { onRemove: () => void setSeat(door.id, peer.id, 'removed') } : {}),
      });
    }),
  ];
  // Hands up first, the way a meeting app lifts them to the front.
  tiles.sort((a, b) => Number(Boolean(b.hand)) - Number(Boolean(a.hand)));

  recordSources.current = {
    screen,
    faces: [
      { stream: preview.stream, mirror: preview.facing === 'user', name: 'You', video: camOn },
      ...peers.map((peer) => ({ stream: peer.stream, name: nameOf(peer.id), video: !peer.cameraOff && Boolean(peer.stream?.getVideoTracks().length) })),
    ],
    audio: [preview.stream, screenCapture.current, ...peers.flatMap((peer) => [peer.stream, peer.screen])],
  };

  const clock = useClock(meeting?.startedAt);
  const unread = panel === 'chat' ? 0 : Math.max(0, chat.length - seenChat);
  useEffect(() => {
    if (panel === 'chat') setSeenChat(chat.length);
  }, [panel, chat.length]);

  if (ended) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-[#0b0c10] px-8 text-center text-white">
        <h1 className="text-[22px] font-semibold">{ended === 'removed' ? 'You were removed' : 'The meeting has ended'}</h1>
        <p className="mt-2 text-[14px] text-white/55">{ended === 'removed' ? 'The host took you out of this meeting.' : 'Thanks for joining.'}</p>
        <button type="button" onClick={onLeave} className="focus-ring mt-8 h-11 rounded-full bg-white px-6 text-[15px] font-semibold text-black">
          Back to chats
        </button>
      </div>
    );
  }

  const panelBody =
    panel === 'chat' ? (
      <MeetChat
        meetingId={door.id}
        meId={meId}
        messages={chat}
        onSent={addMessage}
        onError={(text) => showToast(text)}
      />
    ) : panel === 'people' ? (
      <MeetPeople
        isHost={isHost}
        meId={meId}
        hostId={door.hostId}
        people={people}
        peers={peers}
        onAdmit={(id) => void setSeat(door.id, id, 'admitted')}
        onDeny={(id) => void setSeat(door.id, id, 'denied')}
        onAdmitAll={() => waiting.forEach((person) => void setSeat(door.id, person.userId, 'admitted'))}
        onRemove={(id) => void setSeat(door.id, id, 'removed')}
        onMuteAll={() => {
          roomRef.current?.send({ type: 'mute', to: 'all' });
          showToast('Everyone else is muted');
        }}
        onAskUnmute={(id) => roomRef.current?.send({ type: 'ask-unmute', to: id })}
        onMute={(id) => roomRef.current?.send({ type: 'mute', to: id })}
        onLowerHand={(id) => void setHand(door.id, id, false)}
      />
    ) : null;

  return (
    <div className="relative flex h-full overflow-hidden bg-black text-white select-none">
      <div className="relative min-w-0 flex-1">
        <LiveRoomView
          tiles={tiles}
          screen={screen}
          {...(screenOwner ? { screenOwner } : {})}
          speaking={speaking}
          chrome
          swapped={swapped}
          onSwap={() => setSwapped((value) => !value)}
          bottomInset="pb-[calc(max(0.75rem,env(safe-area-inset-bottom))+4.75rem)]"
        />

        {/* top: name, clock, state */}
        <div className="absolute inset-x-0 top-0 z-10 flex items-center justify-between gap-3 px-4 pt-[max(0.875rem,env(safe-area-inset-top))]">
          <div className="flex min-w-0 items-center gap-2 rounded-full bg-black/40 py-2 pr-3.5 pl-3 text-[13px]">
            {meeting?.locked && <Lock size={14} strokeWidth={2} aria-label="Locked" />}
            <span className="truncate font-semibold">{door.title || `${door.hostName}'s meeting`}</span>
            {clock && <span className="text-white/60 tabular-nums">{clock}</span>}
            {meeting?.recordingSince && (
              <span className="flex items-center gap-1 font-semibold" aria-label="Recording">
                <span className="size-2 animate-pulse rounded-full bg-danger" aria-hidden />
                REC
              </span>
            )}
          </div>
          {!connected && !reconnecting && (
            <span className="rounded-full bg-black/50 px-3 py-1.5 text-[12px] text-white/75">{joinError ?? 'Connecting'}</span>
          )}
        </div>

        {reconnecting ? <LiveReconnecting /> : weak && connected && <LiveWeakConnection />}

        {/* reactions rising from the bottom, with who sent them */}
        <div className="pointer-events-none absolute bottom-24 left-4 z-20 flex flex-col-reverse gap-1.5" aria-live="polite">
          {floating.map((entry) => (
            <span key={entry.id} className="flex items-center gap-2 rounded-full bg-black/45 py-1 pr-3 pl-1.5 text-[13px]" style={{ animation: 'meet-rise 4.2s ease-out forwards' }}>
              <span className="text-[22px] leading-none">{entry.emoji}</span>
              {entry.name}
            </span>
          ))}
        </div>
        <style>{`@keyframes meet-rise { 0% { opacity: 0; transform: translateY(12px); } 10% { opacity: 1; transform: none; } 80% { opacity: 1; } 100% { opacity: 0; transform: translateY(-40px); } } @media (prefers-reduced-motion: reduce) { [style*="meet-rise"] { animation: none !important; } }`}</style>

        {toast && (
          <div className="absolute inset-x-0 top-[calc(max(0.875rem,env(safe-area-inset-top))+3.5rem)] z-30 flex justify-center px-4">
            <div role="status" className="flex items-center gap-3 rounded-full bg-white py-2 pr-2 pl-4 text-[14px] font-medium text-black shadow-[0_8px_24px_rgba(0,0,0,0.35)]">
              {toast.text}
              {toast.action && (
                <button
                  type="button"
                  onClick={() => {
                    toast.action!.run();
                    setToast(undefined);
                  }}
                  className="focus-ring rounded-full bg-black px-3 py-1 text-[13px] font-semibold text-white"
                >
                  {toast.action.label}
                </button>
              )}
              <button type="button" aria-label="Dismiss" onClick={() => setToast(undefined)} className="focus-ring grid size-7 place-items-center rounded-full text-black/50">
                <X size={15} strokeWidth={2} />
              </button>
            </div>
          </div>
        )}

        {showReactions && (
          <div className="absolute inset-x-0 bottom-[calc(max(0.75rem,env(safe-area-inset-bottom))+4.5rem)] z-30 flex justify-center">
            <div className="flex gap-1 rounded-full bg-neutral-900/95 p-1.5 shadow-[0_8px_24px_rgba(0,0,0,0.45)] ring-1 ring-white/10">
              {REACTIONS.map((emoji) => (
                <button key={emoji} type="button" aria-label={`React ${emoji}`} onClick={() => react(emoji)} className="focus-ring grid size-11 place-items-center rounded-full text-[24px] transition-transform duration-150 hover:bg-white/10 active:scale-90">
                  {emoji}
                </button>
              ))}
            </div>
          </div>
        )}

        {/* the bar */}
        <div className="absolute inset-x-0 bottom-0 z-20 flex justify-center bg-gradient-to-t from-black/70 to-transparent px-3 pt-6 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
          <div className="flex items-center gap-2 sm:gap-2.5">
            <MicButton stream={preview.stream} on={micOn} onToggle={() => setMic(!micOn)} />
            <BarButton label={camOn ? 'Stop video' : 'Start video'} active={camOn} onClick={() => setCam(!camOn)}>
              {camOn ? <Video size={20} strokeWidth={1.75} /> : <VideoOff size={20} strokeWidth={1.75} />}
            </BarButton>
            {desktop && shareMode && (
              <BarButton label={myScreen ? 'Stop sharing' : 'Share screen'} onClick={() => void toggleScreen()} className={cn(myScreen && 'bg-white text-black hover:bg-white')}>
                {myScreen ? <ScreenShareOff size={20} strokeWidth={1.75} /> : <ScreenShare size={20} strokeWidth={1.75} />}
              </BarButton>
            )}
            {desktop && (
              <>
                <BarButton label={handUp ? 'Lower hand' : 'Raise hand'} onClick={toggleHand} className={cn(handUp && 'bg-white text-black hover:bg-white')}>
                  <Hand size={20} strokeWidth={1.75} />
                </BarButton>
                <BarButton label="Reactions" onClick={() => setShowReactions((value) => !value)}>
                  <Smile size={20} strokeWidth={1.75} />
                </BarButton>
              </>
            )}
            <BarButton label="Chat" badge={unread} onClick={() => setPanel(panel === 'chat' ? undefined : 'chat')} className={cn(panel === 'chat' && 'bg-white text-black hover:bg-white')}>
              <MessageSquare size={20} strokeWidth={1.75} />
            </BarButton>
            <BarButton label="People" badge={isHost ? waiting.length : 0} onClick={() => setPanel(panel === 'people' ? undefined : 'people')} className={cn(panel === 'people' && 'bg-white text-black hover:bg-white')}>
              <Users size={20} strokeWidth={1.75} />
            </BarButton>
            <BarButton label="More" onClick={() => setShowMore(true)}>
              <Ellipsis size={20} strokeWidth={1.75} />
            </BarButton>
            <button
              type="button"
              aria-label="Leave"
              onClick={() => (isHost ? setConfirmLeave(true) : void leave(false))}
              className="focus-ring flex h-12 items-center gap-2 rounded-full bg-danger px-4 text-[14px] font-semibold text-white transition-opacity duration-150 active:opacity-70 sm:px-5"
            >
              <PhoneOff size={19} strokeWidth={2} />
              <span className="hidden sm:inline">Leave</span>
            </button>
          </div>
        </div>
      </div>

      {/* panels: beside the call on a computer, over it on a phone */}
      {panel && (
        <aside className={cn('z-40 flex flex-col bg-[#111216] text-white', desktop ? 'w-[360px] shrink-0 border-l border-white/[0.06]' : 'absolute inset-0')}>
          <div className="flex items-center justify-between px-4 pt-[max(0.875rem,env(safe-area-inset-top))] pb-2">
            <h2 className="text-[17px] font-semibold">{panel === 'chat' ? 'Chat' : `People · ${peers.length + 1}`}</h2>
            <button type="button" aria-label="Close" onClick={() => setPanel(undefined)} className="focus-ring grid size-9 place-items-center rounded-full bg-white/[0.07]">
              <X size={18} strokeWidth={1.75} />
            </button>
          </div>
          {panelBody}
        </aside>
      )}

      {showMore && (
        <Sheet title={door.title || 'Meeting'} onClose={() => setShowMore(false)} elevated>
          <div className="mt-3 flex flex-col gap-1">
            {!desktop && (
              <>
                <div className="flex justify-between px-1 pb-2">
                  {REACTIONS.map((emoji) => (
                    <button
                      key={emoji}
                      type="button"
                      aria-label={`React ${emoji}`}
                      onClick={() => {
                        react(emoji);
                        setShowMore(false);
                      }}
                      className="focus-ring grid size-11 place-items-center rounded-full bg-sunken text-[22px]"
                    >
                      {emoji}
                    </button>
                  ))}
                </div>
                <SheetItem
                  icon={<Hand size={20} strokeWidth={1.75} />}
                  label={handUp ? 'Lower hand' : 'Raise hand'}
                  onClick={() => {
                    toggleHand();
                    setShowMore(false);
                  }}
                />
                {shareMode && (
                  <SheetItem
                    icon={myScreen ? <ScreenShareOff size={20} strokeWidth={1.75} /> : <ScreenShare size={20} strokeWidth={1.75} />}
                    label={myScreen ? 'Stop sharing' : 'Share screen'}
                    onClick={() => {
                      setShowMore(false);
                      void toggleScreen();
                    }}
                  />
                )}
              </>
            )}
            <SheetItem
              icon={copied ? <Check size={20} strokeWidth={2} /> : <Copy size={20} strokeWidth={1.75} />}
              label={copied ? 'Link copied' : 'Copy invite link'}
              hint={meetingLink(door.code).replace(/^https?:\/\//, '')}
              onClick={() => void copyLink()}
            />
            {isHost && (
              <SheetItem
                icon={meeting?.locked ? <LockOpen size={20} strokeWidth={1.75} /> : <Lock size={20} strokeWidth={1.75} />}
                label={meeting?.locked ? 'Unlock meeting' : 'Lock meeting'}
                hint={meeting?.locked ? 'Let new people in again' : 'Nobody new can join'}
                onClick={() => {
                  void updateMeeting(door.id, { locked: !meeting?.locked });
                  setShowMore(false);
                }}
              />
            )}
            {isHost && desktop && connected && canRecordLive() && (
              <SheetItem
                icon={recording ? <Square size={18} strokeWidth={2} /> : <CircleDot size={20} strokeWidth={1.75} className="text-danger" />}
                label={recording ? 'Stop recording and save' : 'Record'}
                {...(recording ? {} : { hint: 'Saved to this computer. Everyone sees it is recording.' })}
                onClick={() => {
                  setShowMore(false);
                  if (recording) void stopRecording();
                  else startRecording();
                }}
              />
            )}
            {desktop && preview.devices.length > 0 && (
              <SheetItem
                icon={<Settings2 size={20} strokeWidth={1.75} />}
                label="Camera and microphone"
                onClick={() => {
                  setShowMore(false);
                  setShowDevices(true);
                }}
              />
            )}
            <SheetCancel onClick={() => setShowMore(false)} />
          </div>
        </Sheet>
      )}

      {showDevices && (
        <Sheet title="Camera and microphone" onClose={() => setShowDevices(false)} elevated>
          <div className="mt-3 space-y-4">
            {(
              [
                ['videoinput', 'Camera', preview.videoId],
                ['audioinput', 'Microphone', preview.audioId],
              ] as const
            ).map(([kind, label, value]) => {
              const list = preview.devices.filter((device) => device.kind === kind);
              if (list.length === 0) return null;
              return (
                <label key={kind} className="block">
                  <span className="mb-1.5 block px-1 text-caption text-text-secondary">{label}</span>
                  <select
                    value={value ?? ''}
                    onChange={(event) => preview.chooseDevice(kind, event.target.value)}
                    className="focus-ring w-full rounded-2xl border border-line/60 bg-surface px-4 py-3 text-body text-ink outline-none"
                  >
                    {list.map((device, index) => (
                      <option key={device.deviceId} value={device.deviceId}>
                        {device.label || `${label} ${index + 1}`}
                      </option>
                    ))}
                  </select>
                </label>
              );
            })}
          </div>
          <SheetCancel onClick={() => setShowDevices(false)} label="Done" />
        </Sheet>
      )}

      {confirmLeave && (
        <Sheet title="Leave the meeting?" onClose={() => setConfirmLeave(false)} elevated>
          <div className="mt-4 flex flex-col gap-1">
            <button type="button" onClick={() => void leave(true)} className="focus-ring w-full rounded-full bg-danger px-5 py-3.5 text-body font-semibold text-white">
              End meeting for everyone
            </button>
            <button type="button" onClick={() => void leave(false)} className="focus-ring w-full rounded-full px-5 py-3 text-body font-medium text-ink">
              Leave, keep it going
            </button>
            <SheetCancel onClick={() => setConfirmLeave(false)} />
          </div>
        </Sheet>
      )}
    </div>
  );
}

function MeetChat({
  meetingId,
  meId,
  messages,
  onSent,
  onError,
}: {
  meetingId: string;
  meId: string;
  messages: ReturnType<typeof useMeeting>['chat'];
  onSent: (message: ReturnType<typeof useMeeting>['chat'][number]) => void;
  onError: (text: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const [progress, setProgress] = useState<number>();
  const box = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [messages.length]);

  const send = async () => {
    const text = draft.trim();
    if (!text) return;
    setDraft('');
    try {
      onSent(await sendMessage(meetingId, text));
    } catch {
      setDraft(text);
      onError("Couldn't send");
    }
  };
  const attach = async (file: File) => {
    if (file.size > 100 * 1024 * 1024) {
      onError('Files up to 100 MB');
      return;
    }
    setProgress(0);
    try {
      onSent(await sendFile(meetingId, file, setProgress));
    } catch (cause) {
      onError(cause instanceof Error ? cause.message : "Couldn't share the file");
    } finally {
      setProgress(undefined);
    }
  };

  return (
    <>
      <div ref={box} className="min-h-0 flex-1 space-y-3 overflow-y-auto px-4 py-2">
        {messages.length === 0 && <p className="pt-10 text-center text-[13px] text-white/40">Messages here are seen by everyone in the meeting.</p>}
        {messages.map((message, index) => {
          const grouped = index > 0 && messages[index - 1]!.userId === message.userId && message.createdAt - messages[index - 1]!.createdAt < 120_000;
          return (
            <div key={message.id}>
              {!grouped && (
                <p className="mb-0.5 flex items-baseline gap-2 text-[12px]">
                  <span className="font-semibold text-white/85">{message.userId === meId ? 'You' : message.name}</span>
                  <span className="text-white/35 tabular-nums">{new Date(message.createdAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}</span>
                </p>
              )}
              {message.file ? (
                <LiveFileCard file={message.file} />
              ) : (
                <p className="text-[14px] leading-relaxed break-words text-white/90 [overflow-wrap:anywhere]">
                  <LinkedText text={message.body} />
                </p>
              )}
            </div>
          );
        })}
      </div>
      <div className="flex items-center gap-2 border-t border-white/[0.06] px-3 pt-2.5 pb-[max(0.75rem,env(safe-area-inset-bottom))]">
        <label aria-label="Share a file" className="focus-ring grid size-10 shrink-0 cursor-pointer place-items-center rounded-full text-white/80 hover:bg-white/[0.06]">
          {progress !== undefined ? <span className="text-[11px] font-semibold tabular-nums">{Math.round(progress * 100)}%</span> : <Paperclip size={19} strokeWidth={1.75} />}
          <input
            type="file"
            className="sr-only"
            disabled={progress !== undefined}
            onChange={(event) => {
              const picked = event.target.files?.[0];
              event.target.value = '';
              if (picked) void attach(picked);
            }}
          />
        </label>
        <input
          value={draft}
          onChange={(event) => setDraft(event.target.value.slice(0, 1000))}
          onKeyDown={(event) => {
            if (event.key === 'Enter') void send();
          }}
          placeholder="Message everyone"
          aria-label="Message everyone"
          className="h-10 min-w-0 flex-1 rounded-full bg-white/[0.07] px-4 text-[14px] text-white outline-none placeholder:text-white/40"
        />
        <button type="button" aria-label="Send" disabled={!draft.trim()} onClick={() => void send()} className="focus-ring grid size-10 shrink-0 place-items-center rounded-full bg-white text-black disabled:opacity-30">
          <SendHorizontal size={18} strokeWidth={2} />
        </button>
      </div>
    </>
  );
}

function MeetPeople({
  isHost,
  meId,
  hostId,
  people,
  peers,
  onAdmit,
  onDeny,
  onAdmitAll,
  onRemove,
  onMuteAll,
  onAskUnmute,
  onMute,
  onLowerHand,
}: {
  isHost: boolean;
  meId: string;
  hostId: string;
  people: ReturnType<typeof useMeeting>['people'];
  peers: MeetPeer[];
  onAdmit: (id: string) => void;
  onDeny: (id: string) => void;
  onAdmitAll: () => void;
  onRemove: (id: string) => void;
  onMuteAll: () => void;
  onAskUnmute: (id: string) => void;
  onMute: (id: string) => void;
  onLowerHand: (id: string) => void;
}) {
  const inCall = new Map(peers.map((peer) => [peer.id, peer]));
  const waiting = people.filter((person) => person.status === 'waiting');
  const present = people
    .filter((person) => person.userId === meId || inCall.has(person.userId))
    .sort((a, b) => (b.handRaisedAt ? 1 : 0) - (a.handRaisedAt ? 1 : 0) || (a.handRaisedAt ?? 0) - (b.handRaisedAt ?? 0));

  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-[max(1rem,env(safe-area-inset-bottom))]">
      {isHost && waiting.length > 0 && (
        <section className="mb-3 rounded-2xl bg-white/[0.04] p-2">
          <div className="flex items-center justify-between px-2 py-1.5">
            <p className="text-[13px] font-semibold text-white/80">Waiting to join · {waiting.length}</p>
            {waiting.length > 1 && (
              <button type="button" onClick={onAdmitAll} className="focus-ring rounded-full px-3 py-1 text-[13px] font-semibold text-white">
                Admit all
              </button>
            )}
          </div>
          {waiting.map((person) => (
            <div key={person.userId} className="flex items-center gap-3 px-2 py-2">
              <Avatar name={person.name} id={person.userId} {...(person.avatarUrl ? { src: person.avatarUrl } : {})} size="sm" />
              <span className="min-w-0 flex-1 truncate text-[14px]">{person.name}</span>
              <button type="button" onClick={() => onDeny(person.userId)} className="focus-ring h-8 rounded-full px-3 text-[13px] text-white/60">
                Deny
              </button>
              <button type="button" onClick={() => onAdmit(person.userId)} className="focus-ring h-8 rounded-full bg-white px-3.5 text-[13px] font-semibold text-black">
                Admit
              </button>
            </div>
          ))}
        </section>
      )}

      {isHost && present.length > 1 && (
        <div className="flex justify-end px-2 pb-1">
          <button type="button" onClick={onMuteAll} className="focus-ring flex h-8 items-center gap-1.5 rounded-full bg-white/[0.07] px-3 text-[13px] font-medium">
            <MicOff size={14} strokeWidth={2} /> Mute everyone
          </button>
        </div>
      )}

      {present.map((person) => {
        const peer = inCall.get(person.userId);
        const micOff = person.userId === meId ? undefined : peer?.micOff;
        const isMe = person.userId === meId;
        return (
          <div key={person.userId} className="group flex items-center gap-3 rounded-xl px-2 py-2 hover:bg-white/[0.03]">
            <Avatar name={person.name} id={person.userId} {...(person.avatarUrl ? { src: person.avatarUrl } : {})} size="sm" />
            <span className="min-w-0 flex-1">
              <span className="block truncate text-[14px]">
                {person.name}
                {isMe ? ' (you)' : ''}
              </span>
              {person.userId === hostId && <span className="block text-[12px] text-white/45">Host</span>}
            </span>
            {person.handRaisedAt && (
              <button type="button" aria-label={`Lower ${person.name}'s hand`} disabled={!isHost && !isMe} onClick={() => onLowerHand(person.userId)} className="grid size-8 place-items-center rounded-full bg-white text-black">
                <Hand size={15} strokeWidth={2} />
              </button>
            )}
            {micOff !== undefined && (micOff ? <MicOff size={16} strokeWidth={1.75} className="text-white/45" aria-label="Muted" /> : <Mic size={16} strokeWidth={1.75} className="text-white/70" aria-label="Mic on" />)}
            {isHost && !isMe && peer && (
              <span className="flex gap-1">
                <button
                  type="button"
                  onClick={() => (peer.micOff ? onAskUnmute(person.userId) : onMute(person.userId))}
                  className="focus-ring h-8 rounded-full bg-white/[0.07] px-2.5 text-[12px] font-medium"
                >
                  {peer.micOff ? 'Ask to unmute' : 'Mute'}
                </button>
                <button type="button" onClick={() => onRemove(person.userId)} className="focus-ring h-8 rounded-full bg-white/[0.07] px-2.5 text-[12px] font-medium text-danger">
                  Remove
                </button>
              </span>
            )}
          </div>
        );
      })}
    </div>
  );
}
