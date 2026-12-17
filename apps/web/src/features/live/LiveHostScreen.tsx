/**
 * Hosting a live.
 *
 * The host sees what the audience sees, plus the tools of the trade: flip the
 * camera, bring a viewer on screen, pin the comment worth answering, and end
 * it all from the X. Guests arrive as requests, leave as a tap, and the split
 * screen is the whole of the layout - host above, guest below, names on both.
 */

import { PingoDot, cn } from '@pingo/ui';
import {
  Ellipsis,
  CircleDot,
  Square,
  Video,
  VideoOff,
  Settings2,
  Eye,
  Send,
  Hand,
  Heart,
  Link,
  MessageSquare,
  MessageSquareOff,
  ScreenShare,
  ScreenShareOff,
  SwitchCamera,
  UserPlus,
  Users,
  X,
} from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useChat } from '@pingo/core';

import { Sheet, SheetCancel, SheetItem } from '../../components/Sheet.js';
import type { LiveHostRoom } from '../../lib/livekit/live-room.js';
import { liveScreenShareMode, startNativeLiveScreenShare, stopNativeScreenShare } from '../../lib/livekit/native-screen.js';
import { useLive } from './LiveContext.js';
import {
  LiveComments,
  LiveComposer,
  LiveHearts,
  LiveHostCluster,
  LivePin,
  LiveGoal,
  LiveTimer,
  LiveMotion,
  LiveIconButton,
  LiveMicButton,
  LiveReconnecting,
  LiveWeakConnection,
  LiveTag,
  FanRow,
  LocalVideo,
  RemoteVideo,
  buzz,
  useTapGestures,
  LiveFilesButton,
} from './LiveWidgets.js';
import { LiveFilesSheet } from './LiveFiles.js';
import { LiveRoomView, remoteTile } from './LiveRoomView.js';
import { LiveRecorder, canRecordLive, saveRecording, type RecordSources } from './recorder.js';
import { fetchLiveGrant, useLiveSession, useMountedRef } from './useLiveSession.js';
import { useLivePreview } from './useLivePreview.js';
import { PeoplePicker } from '../stories/PeoplePicker.js';

const MAX_ON_AIR = 3;

export function LiveHostScreen() {
  const { liveId } = useParams<{ liveId: string }>();
  const navigate = useNavigate();
  const { service, endLive } = useLive();
  const { service: chat } = useChat();
  const session = useLiveSession(liveId);
  const {
    live,
    stats,
    loading,
    comments,
    hearts,
    joins,
    pin,
    guests,
    topFans,
    viewers,
    meId,
    meName,
    sendComment,
    sendHeart,
    sendWave,
    pinComment,
  } = session;
  const preview = useLivePreview(true);
  const mounted = useMountedRef();
  const [showFiles, setShowFiles] = useState(false);
  /** A shared file on its way up (0 to 1), and the line if it failed. */
  const [attaching, setAttaching] = useState<number | undefined>();
  const [fileError, setFileError] = useState<string>();
  const fileCount = session.comments.filter((comment) => comment.file).length;

  const [previewMode, setPreviewMode] = useState(false);
  const [chrome, setChrome] = useState(true);
  const [commentsHidden, setCommentsHidden] = useState(false);
  const [confirmingEnd, setConfirmingEnd] = useState(false);
  const [ending, setEnding] = useState(false);
  const [summary, setSummary] = useState<{ duration: string; peak: number; joins: number; likes: number } | undefined>();
  const [showViewers, setShowViewers] = useState(false);
  const [fansTab, setFansTab] = useState(false);
  const [showGuests, setShowGuests] = useState(false);
  const [showMore, setShowMore] = useState(false);
  const [showGoal, setShowGoal] = useState(false);
  const [goalTarget, setGoalTarget] = useState('500');
  const [goalTitle, setGoalTitle] = useState('');
  const [savingGoal, setSavingGoal] = useState(false);
  const [showInvite, setShowInvite] = useState(false);
  const [invited, setInvited] = useState<Set<string>>(new Set());
  const [inviting, setInviting] = useState(false);
  const [inviteSent, setInviteSent] = useState(0);

  const roomRef = useRef<LiveHostRoom | undefined>(undefined);
  /** Each guest's picture and voice, by user id. */
  const [guestStreams, setGuestStreams] = useState<Record<string, MediaStream>>({});
  const [speaking, setSpeaking] = useState<string[]>([]);
  /** What is on air as a screen: this browser's capture, or the phone's native one coming back. */
  const [screen, setScreen] = useState<MediaStream | undefined>();
  const [screenBusy, setScreenBusy] = useState(false);
  const [connected, setConnected] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [weak, setWeak] = useState(false);
  /** Bumped to go back on air after LiveKit gave up on a reconnect. */
  const [rejoin, setRejoin] = useState(0);
  const [showDevices, setShowDevices] = useState(false);
  const [swapped, setSwapped] = useState(false);
  /** The local recording, while one is running. */
  const [recording, setRecording] = useState<{ recorder: LiveRecorder; startedAt: number } | undefined>();
  const [savingRecording, setSavingRecording] = useState(false);
  /** The whole desktop capture (picture and sound), for the recording's mix. */
  const screenCaptureRef = useRef<MediaStream | undefined>(undefined);
  const recordSources = useRef<RecordSources>({ faces: [], audio: [] });
  const shareMode = liveScreenShareMode();
  const likesRef = useRef(0);
  const joinsRef = useRef<Set<string>>(new Set());
  const endedAtRef = useRef<number | undefined>(undefined);
  /** New requests since the sheet was last opened: the badge + the buzz. */
  const seenRequests = useRef<Set<string>>(new Set());

  const watchers = viewers.filter((viewer) => viewer.userId !== meId);
  const requests = guests.filter((guest) => guest.status === 'requested');
  /** Up to three guests on the stage with the host: four faces, like a small meeting. */
  const onAirAll = guests.filter((guest) => guest.status === 'joined');
  const onAir = onAirAll[0];
  const stageFull = onAirAll.length >= MAX_ON_AIR;

  // A new face at the door buzzes once. Seen requests never buzz twice.
  useEffect(() => {
    const fresh = requests.filter((request) => !seenRequests.current.has(request.userId));
    if (fresh.length > 0 && mounted.current) buzz([15, 40, 15]);
    for (const request of requests) seenRequests.current.add(request.userId);
  }, [requests.length, mounted]);

  // A guest on air is a moment: feel it.
  const hadGuest = useRef(false);
  useEffect(() => {
    if (onAir && !hadGuest.current) buzz([15, 40, 25]);
    hadGuest.current = Boolean(onAir);
  }, [onAir?.userId]);

  const gestures = useTapGestures({
    onSingleTap: () => setChrome((visible) => !visible),
    onDoubleTap: (x, y) => {
      sendHeart(x, y);
      likesRef.current += 1;
    },
  });

  // ---- publish -----------------------------------------------------------
  useEffect(() => {
    if (!live || live.status !== 'live') return;
    const room = roomRef.current;
    // Already on air: a flipped camera is a new stream, so swap the tracks in.
    if (room) {
      if (preview.stream) void room.replaceStream(preview.stream).catch(() => undefined);
      return;
    }
    // Still asking for the camera: wait, this is not a failure yet.
    if (preview.status === 'starting') return;
    // No tracks at all (testing mode, or nothing allowed): comments and hearts only.
    if (!preview.stream) {
      setPreviewMode(true);
      return;
    }
    let cancelled = false;

    (async () => {
      try {
        const grant = await fetchLiveGrant(live.id);
        const { joinLiveAsHost } = await import('../../lib/livekit/live-room.js');
        if (cancelled) return;
        // eslint-disable-next-line prefer-const
        let joined: LiveHostRoom | undefined;
        joined = await joinLiveAsHost(grant, preview.stream!, {
          onCoStream: (_userId, stream) => {
            if (mounted.current) setGuestStreams((previous) => ({ ...previous, [_userId]: new MediaStream(stream.getTracks()) }));
          },
          onCoGone: (userId) => {
            if (mounted.current)
              setGuestStreams((previous) => {
                const { [userId]: _gone, ...rest } = previous;
                return rest;
              });
          },
          onSpeakers: (ids) => {
            if (mounted.current) setSpeaking(ids);
          },
          onDisconnected: () => {
            /*
             * Dropped for good (LiveKit's own reconnect can fail after a network
             * switch). Not our leave: go back on air with a fresh pass, so the
             * audience is not left looking at a frozen frame.
             */
            if (!mounted.current || roomRef.current !== joined) return;
            roomRef.current = undefined;
            setConnected(false);
            setReconnecting(true);
            setScreen(undefined);
            window.setTimeout(() => {
              if (mounted.current) setRejoin((count) => count + 1);
            }, 1500);
          },
          // The phone's native share comes back here; a desktop share is set directly.
          onScreen: (stream) => {
            if (mounted.current && shareMode === 'native') setScreen(stream);
          },
          onConnection: (state) => {
            if (mounted.current) setReconnecting(state === 'reconnecting');
          },
          onQuality: (isWeak) => {
            if (mounted.current) setWeak(isWeak);
          },
        });
        if (cancelled) {
          await joined.leave().catch(() => undefined);
          return;
        }
        roomRef.current = joined;
        joined.onViewersChanged(() => undefined);
        // Whatever was switched off before the room was ready stays off on air.
        joined.setMicrophoneEnabled(!preview.muted);
        joined.setCameraEnabled(!preview.cameraOff);
        if (mounted.current) {
          setPreviewMode(false);
          setConnected(true);
          setReconnecting(false);
        }
      } catch {
        if (!cancelled && mounted.current) {
          setPreviewMode(true);
          // A few tries, not forever: each one asks the server for a pass.
          if (rejoin < 5) {
            window.setTimeout(() => {
              if (mounted.current) setRejoin((count) => count + 1);
            }, 5000);
          }
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [live?.id, live?.status, preview.stream, preview.status, mounted, rejoin]);

  // ---- screen share ----------------------------------------------------------
  const toggleScreen = async () => {
    if (!live || screenBusy) return;
    const room = roomRef.current;
    setScreenBusy(true);
    try {
      if (screen) {
        if (shareMode === 'native') await stopNativeScreenShare();
        else await room?.stopScreenShare();
        screenCaptureRef.current = undefined;
        setScreen(undefined);
      } else if (shareMode === 'native') {
        // The system asks for consent; the picture arrives through onScreen.
        await startNativeLiveScreenShare(live.id);
      } else if (room) {
        const captured = await room.startScreenShare(() => {
          if (mounted.current) setScreen(undefined);
        });
        screenCaptureRef.current = captured;
        if (mounted.current) setScreen(new MediaStream(captured.getVideoTracks()));
      }
      buzz(12);
    } catch {
      // Cancelled in the picker, or refused: nothing changes on air.
    } finally {
      if (mounted.current) setScreenBusy(false);
    }
  };

  /*
   * Recording, the meeting-app way: the stage and every voice, encoded on this
   * computer. The room is told (a REC mark on every screen) for as long as it runs.
   */
  const stopRecording = async () => {
    const running = recording;
    if (!running || savingRecording) return;
    setSavingRecording(true);
    try {
      const blob = await running.recorder.stop();
      if (blob.size > 0) saveRecording(blob, running.startedAt);
    } finally {
      if (live) void service.setRecording(live.id, false).catch(() => undefined);
      if (mounted.current) {
        setRecording(undefined);
        setSavingRecording(false);
      }
    }
  };
  const startRecording = () => {
    if (!live || recording) return;
    try {
      const recorder = new LiveRecorder(() => recordSources.current);
      recorder.start();
      setRecording({ recorder, startedAt: Date.now() });
      void service.setRecording(live.id, true).catch(() => undefined);
      buzz(12);
    } catch {
      // The browser could not start it: nothing is recording, nothing is said.
    }
  };
  const recordingRef = useRef(stopRecording);
  recordingRef.current = stopRecording;
  // Leaving the screen mid-recording still saves what was recorded.
  useEffect(() => () => void recordingRef.current().catch(() => undefined), []);

  /*
   * Mic and camera: the preview's track switch (holds across a flip) and the
   * publication's mute (so viewers see "muted" and a still face, not black).
   */
  const micOn = !preview.muted;
  const cameraOn = !preview.cameraOff;
  const setMic = (on: boolean) => {
    preview.setMuted(!on);
    roomRef.current?.setMicrophoneEnabled(on);
    buzz(10);
  };
  const setCamera = (on: boolean) => {
    preview.setCameraOff(!on);
    roomRef.current?.setCameraEnabled(on);
    buzz(10);
  };
  const desktop = typeof matchMedia === 'function' && !matchMedia('(pointer: coarse)').matches;

  // Meet's own keys on a computer: Ctrl/Cmd+D for the mic, Ctrl/Cmd+E for the camera.
  const toggles = useRef({ setMic, setCamera, micOn, cameraOn });
  toggles.current = { setMic, setCamera, micOn, cameraOn };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
      const key = event.key.toLowerCase();
      if (key !== 'd' && key !== 'e') return;
      event.preventDefault();
      const t = toggles.current;
      if (key === 'd') t.setMic(!t.micOn);
      else t.setCamera(!t.cameraOn);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  const cameras = preview.devices.filter((device) => device.kind === 'videoinput');
  const mics = preview.devices.filter((device) => device.kind === 'audioinput');

  useEffect(() => {
    return () => {
      const room = roomRef.current;
      roomRef.current = undefined;
      if (room) void room.leave().catch(() => undefined);
      void stopNativeScreenShare().catch(() => undefined);
    };
  }, []);

  // ---- counters ------------------------------------------------------------
  /*
   * What the row last heard, and the highest room so far. Every write here
   * reaches every screen watching over realtime, so an unchanged tick writes
   * nothing, and the peak is read-and-written only when the room grows.
   */
  const flushedRef = useRef('');
  const peakRef = useRef(0);
  useEffect(() => {
    if (!live || live.status !== 'live') return;
    for (const viewer of watchers) joinsRef.current.add(viewer.userId);
    const count = watchers.length;
    const flush = () => {
      const counters = {
        viewerCount: count,
        likesCount: likesRef.current,
        totalJoins: joinsRef.current.size,
      };
      const stamp = `${counters.viewerCount}:${counters.likesCount}:${counters.totalJoins}`;
      if (stamp !== flushedRef.current) {
        flushedRef.current = stamp;
        void service.updateCounters(live.id, counters);
      }
      if (count > peakRef.current) {
        peakRef.current = count;
        void service.notePeak(live.id, count);
      }
    };
    flush();
    const tick = window.setInterval(flush, 5000);
    return () => window.clearInterval(tick);
  }, [service, live?.id, live?.status, watchers.length]);

  // ---- guest handshake -------------------------------------------------------
  const approveGuest = async (userId: string) => {
    if (!liveId) return;
    // Four on the stage at most (the host and three).
    if (stageFull && !onAirAll.some((guest) => guest.userId === userId)) return;
    await service.setGuestStatus(liveId, userId, 'joined');
  };

  const declineGuest = async (userId: string) => {
    if (!liveId) return;
    await service.setGuestStatus(liveId, userId, 'declined');
  };

  const removeGuest = async (userId: string) => {
    if (!liveId) return;
    await service.setGuestStatus(liveId, userId, 'removed');
    setGuestStreams((previous) => {
      const { [userId]: _gone, ...rest } = previous;
      return rest;
    });
  };

  const inviteWatcher = async (userId: string) => {
    if (!liveId) return;
    await service.inviteGuest(liveId, userId);
  };

  /** The shared hearts goal: a target with a promise attached. */
  const saveGoal = async () => {
    if (!liveId || savingGoal) return;
    const target = Math.floor(Number(goalTarget));
    setSavingGoal(true);
    try {
      if (!target || target <= 0) {
        await service.setGoal(liveId, null, '');
      } else {
        await service.setGoal(liveId, Math.min(target, 1000000), goalTitle.trim());
      }
      buzz(15);
      if (mounted.current) setShowGoal(false);
    } finally {
      if (mounted.current) setSavingGoal(false);
    }
  };

  // ---- invite to watch (DM + its notification) ----------------------------------
  const invite = async () => {
    if (!live || invited.size === 0 || inviting) return;
    setInviting(true);
    const url = `${window.location.origin}/live/${live.id}`;
    const body = `I'm live now${live.title ? ` - ${live.title}` : ''}. Tap to watch: ${url}`;
    const results = await Promise.allSettled(
      [...invited].map(async (userId) => {
        const conversationId = await chat.startDirectConversation(userId);
        await chat.sendMessage({ conversationId, body });
      }),
    );
    const sent = results.filter((result) => result.status === 'fulfilled').length;
    if (mounted.current) {
      setInviteSent(sent);
      setInviting(false);
    }
  };

  const finish = async () => {
    if (!live || ending) return;
    setConfirmingEnd(false);
    setEnding(true);
    endedAtRef.current = Date.now();
    await recordingRef.current().catch(() => undefined);
    try {
      await service.updateCounters(live.id, {
        viewerCount: 0,
        likesCount: likesRef.current,
        totalJoins: joinsRef.current.size,
      });
    } catch {
      // Bookkeeping must not block ending.
    }
    try {
      await endLive(live.id);
    } catch {
      // The picture matters more than the row agreeing immediately.
    }
    const room = roomRef.current;
    roomRef.current = undefined;
    await stopNativeScreenShare().catch(() => undefined);
    if (room) await room.leave().catch(() => undefined);
    if (!mounted.current) return;
    const endedAt = endedAtRef.current ?? Date.now();
    const seconds = Math.max(0, Math.floor((endedAt - (live.startedAt ?? endedAt)) / 1000));
    const two = (n: number) => String(n).padStart(2, '0');
    setSummary({
      duration: `${Math.floor(seconds / 60)}:${two(seconds % 60)}`,
      peak: Math.max(stats.peakViewers, live.peakViewers, watchers.length),
      joins: Math.max(stats.totalJoins, live.totalJoins, joinsRef.current.size),
      likes: Math.max(stats.likesCount, live.likesCount, likesRef.current),
    });
    setEnding(false);
  };

  // ---- states ---------------------------------------------------------------
  if (loading) {
    return (
      <div className="grid h-full place-items-center bg-backdrop">
        <PingoDot state="loading" size={8} label="Opening live" />
      </div>
    );
  }

  if (!live) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-backdrop px-8 text-center">
        <p className="text-body text-white">Couldn't open this live.</p>
        <button
          type="button"
          onClick={() => navigate('/chats')}
          className="focus-ring rounded-full bg-white px-5 py-2.5 text-body font-medium text-backdrop"
        >
          Back to chats
        </button>
      </div>
    );
  }

  if (live.status === 'ended' && !summary) {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-backdrop px-8 text-center">
        <p className="text-[19px] font-semibold text-white">Live ended</p>
        <button
          type="button"
          onClick={() => navigate('/chats')}
          className="focus-ring mt-2 rounded-full bg-white px-5 py-2.5 text-body font-medium text-backdrop"
        >
          Done
        </button>
      </div>
    );
  }

  if (summary) {
    return (
      <div className="flex h-full flex-col items-center justify-center bg-backdrop px-8 text-center">
        <h1 className="text-[22px] font-semibold text-white">Live ended</h1>
        <p className="mt-1 text-[14px] text-white/55 tabular-nums">{summary.duration} on air</p>
        <dl className="mt-8 grid w-full max-w-xs grid-cols-3 divide-x divide-white/10">
          {[
            { label: 'Viewers', value: summary.joins },
            { label: 'Peak', value: summary.peak },
            { label: 'Hearts', value: summary.likes },
          ].map((stat) => (
            <div key={stat.label} className="flex flex-col-reverse px-2">
              <dt className="mt-1 text-[12px] text-white/50">{stat.label}</dt>
              <dd className="text-[22px] font-semibold text-white tabular-nums">{stat.value}</dd>
            </div>
          ))}
        </dl>
        <button
          type="button"
          onClick={() => navigate('/chats')}
          className="focus-ring mt-10 w-full max-w-xs rounded-full bg-white py-3.5 text-[15px] font-semibold text-black transition-opacity duration-150 active:opacity-70"
        >
          Done
        </button>
      </div>
    );
  }

  const hasCamera = preview.status === 'ready' && Boolean(preview.stream?.getVideoTracks().length);
  const showFace = hasCamera && cameraOn;
  const cameraNote =
    hasCamera && !cameraOn
      ? 'Camera is off'
      : preview.status === 'audio'
      ? 'No camera. They can hear you.'
      : preview.status === 'headless' || preview.status === 'failed'
        ? 'Camera and microphone are off'
        : undefined;
  recordSources.current = {
    screen,
    faces: [
      { stream: preview.stream, mirror: preview.facing === 'user', name: meName || 'Host', video: showFace },
      ...onAirAll.map((guest) => ({
        stream: guestStreams[guest.userId],
        name: guest.userName,
        video: Boolean(guestStreams[guest.userId]?.getVideoTracks().length),
      })),
    ],
    audio: [preview.stream, screenCaptureRef.current, ...Object.values(guestStreams)],
  };
  const localFace = showFace ? <LocalVideo stream={preview.stream} mirror={preview.facing === 'user'} /> : undefined;

  return (
    <div ref={gestures} className="relative flex h-full touch-none flex-col overflow-hidden bg-black select-none">
      <LiveMotion />
      {/* ---- picture ---------------------------------------------------------- */}
      <LiveRoomView
        tiles={[
          {
            id: meId ?? 'me',
            name: meName || 'You',
            ...(session.myAvatarUrl ? { avatarUrl: session.myAvatarUrl } : {}),
            node:
              preview.status === 'starting' ? (
                <div className="grid size-full place-items-center">
                  <PingoDot state="loading" size={8} label="Starting camera" />
                </div>
              ) : (
                localFace
              ),
            video: showFace || preview.status === 'starting',
            muted: !micOn,
            ...(cameraNote ? { note: cameraNote } : {}),
          },
          ...onAirAll.map((guest) =>
            remoteTile(guestStreams[guest.userId], {
              id: guest.userId,
              name: guest.userName,
              ...(guest.userAvatarUrl ? { avatarUrl: guest.userAvatarUrl } : {}),
              note: 'Connecting',
              onRemove: () => void removeGuest(guest.userId),
            }),
          ),
        ]}
        screen={screen}
        screenOwner={meName || 'You'}
        speaking={speaking}
        chrome={chrome}
        swapped={swapped}
        onSwap={() => setSwapped((value) => !value)}
      />

      <LiveHearts hearts={hearts} />
      {reconnecting ? <LiveReconnecting /> : weak && connected && <LiveWeakConnection host />}

      {/* ---- top ------------------------------------------------------------ */}
      <div
        className={cn(
          'relative z-10 flex items-center justify-between gap-3 px-4 pt-[max(0.875rem,env(safe-area-inset-top))]',
          'transition-opacity duration-300',
          !chrome && 'pointer-events-none opacity-0',
        )}
      >
        <button
          type="button"
          onClick={() => setShowViewers(true)}
          onPointerDown={(event) => event.stopPropagation()}
          aria-label={`${watchers.length} watching`}
          className="focus-ring flex h-10 items-center gap-2.5 rounded-full bg-black/30 pr-3.5 pl-2.5 text-[13px] font-medium text-white tabular-nums"
        >
          <LiveTag />
          <LiveTimer startedAt={live.startedAt} className="tabular-nums" />
          {recording && (
            <span className="flex items-center gap-1.5 text-white" aria-label="Recording">
              <span className="size-2 animate-pulse rounded-full bg-danger" aria-hidden />
              REC
            </span>
          )}
          <span className="h-3.5 w-px bg-white/25" aria-hidden />
          <Eye size={15} strokeWidth={1.75} aria-hidden />
          {watchers.length}
        </button>
        <div className="flex items-center gap-2">
          {screen && (
            <span className="flex h-10 items-center gap-2 rounded-full bg-white px-3.5 text-[13px] font-semibold text-black">
              <ScreenShare size={15} strokeWidth={2} aria-hidden />
              Sharing
            </span>
          )}
          <LiveIconButton label="End live" onClick={() => setConfirmingEnd(true)}>
            <X size={20} strokeWidth={1.75} />
          </LiveIconButton>
        </div>
      </div>
      {previewMode && chrome && (
        <p className="relative z-10 mt-2 px-4 text-[12px] text-white/60">
          {preview.status === 'headless' || preview.status === 'failed' ? 'Testing mode: nobody sees or hears you' : 'Not connected. Viewers can only see comments.'}
        </p>
      )}

      {/* ---- tools: one column on the right, out of the way of comments ------- */}
      <div
        className={cn(
          'absolute right-3 bottom-[calc(max(1rem,env(safe-area-inset-bottom))+4.25rem)] z-20 flex flex-col gap-2.5',
          'transition-opacity duration-300',
          !chrome && 'pointer-events-none opacity-0',
        )}
      >
        {hasCamera && !desktop && cameraOn && (
          <LiveIconButton label="Flip camera" onClick={preview.flip}>
            <SwitchCamera size={19} strokeWidth={1.75} />
          </LiveIconButton>
        )}
        {preview.stream && (
          <LiveMicButton stream={preview.stream} on={micOn} onToggle={setMic} />
        )}
        {hasCamera && (
          <LiveIconButton label={cameraOn ? 'Turn camera off' : 'Turn camera on'} onClick={() => setCamera(!cameraOn)} className={cn(!cameraOn && 'bg-white text-black hover:bg-white')}>
            {cameraOn ? <Video size={19} strokeWidth={1.75} /> : <VideoOff size={19} strokeWidth={1.75} />}
          </LiveIconButton>
        )}
        {shareMode && connected && (
          <LiveIconButton label={screen ? 'Stop sharing screen' : 'Share screen'} onClick={() => void toggleScreen()} className={cn(screen && 'bg-white text-black hover:bg-white')}>
            {screen ? <ScreenShareOff size={19} strokeWidth={1.75} /> : <ScreenShare size={19} strokeWidth={1.75} />}
          </LiveIconButton>
        )}
        <LiveIconButton
          label={requests.length > 0 ? `${requests.length} asking to join` : 'Guests'}
          alert={requests.length > 0}
          onClick={() => setShowGuests(true)}
        >
          <UserPlus size={19} strokeWidth={1.75} />
        </LiveIconButton>
        <LiveIconButton label="More" onClick={() => setShowMore(true)}>
          <Ellipsis size={19} strokeWidth={1.75} />
        </LiveIconButton>
      </div>

      {/* ---- bottom ----------------------------------------------------------- */}
      <div
        className={cn(
          'relative z-10 mt-auto space-y-3 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]',
          'transition-opacity duration-300',
          !chrome && 'pointer-events-none opacity-0',
        )}
      >
        {live.goalTarget && (
          <div className="max-w-[78%] sm:max-w-sm">
            <LiveGoal title={live.goalTitle ?? ''} target={live.goalTarget} current={Math.max(stats.likesCount, likesRef.current)} />
          </div>
        )}
        <LiveFilesButton count={fileCount} onOpen={() => setShowFiles(true)} />
        {!commentsHidden && (
          <>
            {pin && <LivePin comment={pin} canUnpin onUnpin={() => void pinComment(null)} />}
            <div className="max-w-[78%] sm:max-w-sm">
              <LiveComments comments={comments} joins={joins} onPin={(comment) => void pinComment(comment)} />
            </div>
          </>
        )}
        {fileError && (
          <p role="alert" className="text-[13px] text-white/80">
            {fileError}
          </p>
        )}
        <LiveComposer
          attaching={attaching}
          onAttach={(file) => {
            if (file.size > 100 * 1024 * 1024) {
              setFileError('Files up to 100 MB.');
              return;
            }
            setFileError(undefined);
            setAttaching(0);
            void session
              .sendFile(file, (fraction) => {
                if (mounted.current) setAttaching(fraction);
              })
              .catch((cause: unknown) => {
                if (mounted.current) setFileError(cause instanceof Error ? cause.message : "Couldn't share the file.");
              })
              .finally(() => {
                if (mounted.current) setAttaching(undefined);
              });
          }}
          onSend={(body) => void sendComment(body)}
          onHeart={() => {
            sendHeart();
            likesRef.current += 1;
          }}
          placeholder="Add a comment"
        />
      </div>

      {/* ---- guests ------------------------------------------------------------ */}
      {showGuests && (
        <Sheet title="Guests" onClose={() => setShowGuests(false)} elevated>
          <div className="mt-3 space-y-4">
            {onAirAll.map((guest) => (
              <div key={guest.userId} className="flex items-center gap-3 rounded-2xl bg-online/10 px-3 py-2.5">
                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-online/20 text-caption font-semibold text-online">
                  {guest.userName.slice(0, 1).toUpperCase()}
                </span>
                <span className="min-w-0 flex-1 text-body text-ink">
                  <span className="block truncate font-medium">{guest.userName}</span>
                  <span className="block text-caption text-online">On the stage</span>
                </span>
                <button
                  type="button"
                  onClick={() => void removeGuest(guest.userId)}
                  className="focus-ring rounded-full bg-danger-soft px-4 py-2 text-caption font-semibold text-danger"
                >
                  Remove
                </button>
              </div>
            ))}
            {stageFull && (
              <p className="px-1 text-caption text-text-secondary">The stage is full: four people at a time.</p>
            )}
            {requests.length === 0 && !onAir && (
              <p className="py-3 text-center text-caption text-text-secondary">
                Nobody has asked to join yet.
              </p>
            )}
            {requests.map((request) => (
              <div key={request.userId} className="flex items-center gap-3 rounded-2xl bg-sunken/60 px-3 py-2.5">
                <span className="grid size-9 shrink-0 place-items-center rounded-full bg-brand-soft text-caption font-semibold text-brand">
                  {request.userName.slice(0, 1).toUpperCase()}
                </span>
                <span className="min-w-0 flex-1 truncate text-body font-medium text-ink">{request.userName}</span>
                <button
                  type="button"
                  disabled={stageFull}
                  onClick={() => void approveGuest(request.userId)}
                  className="focus-ring rounded-full bg-brand px-4 py-2 text-caption font-semibold text-on-brand disabled:opacity-40"
                >
                  Go live
                </button>
                <button
                  type="button"
                  onClick={() => void declineGuest(request.userId)}
                  aria-label={`Decline ${request.userName}`}
                  className="focus-ring grid size-9 place-items-center rounded-full bg-hover text-text-secondary"
                >
                  <X size={16} strokeWidth={2} />
                </button>
              </div>
            ))}
            <div>
              <p className="mb-1.5 px-1 text-[0.6875rem] font-semibold text-text-tertiary">Invite a watcher on air</p>
              {watchers.length === 0 ? (
                <p className="px-1 text-caption text-text-tertiary">Nobody watching yet.</p>
              ) : (
                <ul className="max-h-44 space-y-1 overflow-y-auto">
                  {watchers.map((viewer) => {
                    const state = guests.find((guest) => guest.userId === viewer.userId)?.status;
                    return (
                      <li key={viewer.userId} className="flex items-center gap-3 rounded-xl px-2 py-1.5">
                        <span className="grid size-8 shrink-0 place-items-center rounded-full bg-brand-soft text-caption font-semibold text-brand">
                          {viewer.userName.slice(0, 1).toUpperCase()}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-body text-ink">{viewer.userName}</span>
                        <button
                          type="button"
                          disabled={state === 'invited' || state === 'joined' || stageFull}
                          onClick={() => void inviteWatcher(viewer.userId)}
                          className="focus-ring rounded-full bg-hover px-3.5 py-1.5 text-caption font-semibold text-ink disabled:opacity-40"
                        >
                          {state === 'invited' ? 'Invited' : state === 'joined' ? 'On air' : 'Invite'}
                        </button>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
          <SheetCancel onClick={() => setShowGuests(false)} />
        </Sheet>
      )}

      {/* ---- more ---------------------------------------------------------------- */}
      {showMore && (
        <Sheet title="Live options" onClose={() => setShowMore(false)} elevated>
          <div className="mt-3 flex flex-col gap-1">
            <SheetItem
              icon={commentsHidden ? <MessageSquare size={20} strokeWidth={1.75} /> : <MessageSquareOff size={20} strokeWidth={1.75} />}
              label={commentsHidden ? 'Show comments' : 'Hide comments'}
              onClick={() => {
                setCommentsHidden(!commentsHidden);
                setShowMore(false);
              }}
            />
            <SheetItem
              icon={<Heart size={20} strokeWidth={1.75} />}
              label={live.goalTarget ? 'Edit hearts goal' : 'Set hearts goal'}
              {...(live.goalTarget ? { hint: `${Math.max(stats.likesCount, likesRef.current)} of ${live.goalTarget}` } : {})}
              onClick={() => {
                setGoalTarget(live.goalTarget ? String(live.goalTarget) : '500');
                setGoalTitle(live.goalTitle ?? '');
                setShowMore(false);
                setShowGoal(true);
              }}
            />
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
            {desktop && connected && canRecordLive() && (
              <SheetItem
                icon={recording ? <Square size={18} strokeWidth={2} /> : <CircleDot size={20} strokeWidth={1.75} className="text-danger" />}
                label={recording ? (savingRecording ? 'Saving the recording' : 'Stop recording and save') : 'Record'}
                {...(recording ? {} : { hint: 'Saved to this computer. Everyone sees it is recording.' })}
                onClick={() => {
                  setShowMore(false);
                  if (recording) void stopRecording();
                  else startRecording();
                }}
              />
            )}
            <SheetItem
              icon={<Link size={20} strokeWidth={1.75} />}
              label="Copy live link"
              onClick={() => {
                void navigator.clipboard.writeText(`${window.location.origin}/live/${live.id}`).catch(() => undefined);
                setShowMore(false);
              }}
            />
            <SheetItem
              icon={<Send size={20} strokeWidth={1.75} />}
              label="Invite friends to watch"
              onClick={() => {
                setShowMore(false);
                setShowInvite(true);
              }}
            />
            <SheetItem
              icon={<Users size={20} strokeWidth={1.75} />}
              label={`${watchers.length} watching`}
              onClick={() => {
                setShowMore(false);
                setShowViewers(true);
              }}
            />
            <SheetCancel onClick={() => setShowMore(false)} />
          </div>
        </Sheet>
      )}

      {/* ---- devices (desktop) ------------------------------------------------ */}
      {showDevices && (
        <Sheet title="Camera and microphone" onClose={() => setShowDevices(false)} elevated>
          <div className="mt-3 space-y-4">
            {[
              { kind: 'videoinput' as const, label: 'Camera', list: cameras, value: preview.videoId },
              { kind: 'audioinput' as const, label: 'Microphone', list: mics, value: preview.audioId },
            ]
              .filter((group) => group.list.length > 0)
              .map((group) => (
                <label key={group.kind} className="block">
                  <span className="mb-1.5 block px-1 text-caption text-text-secondary">{group.label}</span>
                  <select
                    value={group.value ?? ''}
                    onChange={(event) => preview.chooseDevice(group.kind, event.target.value)}
                    className="focus-ring w-full rounded-2xl border border-line/60 bg-surface px-4 py-3 text-body text-ink outline-none"
                  >
                    {group.list.map((device, index) => (
                      <option key={device.deviceId} value={device.deviceId}>
                        {device.label || `${group.label} ${index + 1}`}
                      </option>
                    ))}
                  </select>
                </label>
              ))}
          </div>
          <SheetCancel onClick={() => setShowDevices(false)} label="Done" />
        </Sheet>
      )}

      {/* ---- invite to watch -------------------------------------------------------- */}
      {showInvite && (
        <Sheet
          title="Invite friends"
          description="They each get a message with the live link - and a notification with it."
          onClose={() => {
            setShowInvite(false);
            setInviteSent(0);
          }}
          elevated
        >
          <PeoplePicker
            selected={invited}
            onToggle={(userId, next) =>
              setInvited((previous) => {
                const updated = new Set(previous);
                if (next) updated.add(userId);
                else updated.delete(userId);
                return updated;
              })
            }
            emptyLabel="Nobody to invite yet."
          />
          {inviteSent > 0 && (
            <p role="status" className="mt-2 text-center text-caption text-online">
              Invited {inviteSent} {inviteSent === 1 ? 'friend' : 'friends'}
            </p>
          )}
          <div className="mt-2 flex flex-col gap-1">
            <button
              type="button"
              disabled={invited.size === 0 || inviting}
              onClick={() => void invite()}
              className="focus-ring w-full rounded-full bg-brand-gradient px-5 py-3.5 text-body font-semibold text-on-brand transition-transform duration-[160ms] active:scale-[0.97] disabled:opacity-50"
            >
              {inviting ? 'Inviting…' : `Invite${invited.size > 0 ? ` (${invited.size})` : ''}`}
            </button>
            <SheetCancel
              onClick={() => {
                setShowInvite(false);
                setInviteSent(0);
              }}
            />
          </div>
        </Sheet>
      )}

      {/* ---- goal ---------------------------------------------------------------- */}
      {showGoal && (
        <Sheet
          title="Hearts goal"
          description="Name a target and what happens at it. Every tap moves one bar on every screen."
          onClose={() => setShowGoal(false)}
          elevated
        >
          <div className="mt-3 flex flex-wrap gap-1.5" role="group" aria-label="Goal presets">
            {['100', '500', '1000', '5000'].map((preset) => (
              <button
                key={preset}
                type="button"
                onClick={() => setGoalTarget(preset)}
                aria-pressed={goalTarget === preset}
                className={cn(
                  'focus-ring rounded-full px-4 py-2 text-caption font-semibold',
                  goalTarget === preset ? 'bg-ink text-white' : 'bg-sunken text-text-secondary',
                )}
              >
                {preset}
              </button>
            ))}
          </div>
          <div className="mt-2.5 flex gap-2">
            <input
              value={goalTarget}
              onChange={(event) => setGoalTarget(event.target.value.replace(/[^0-9]/g, '').slice(0, 7))}
              inputMode="numeric"
              placeholder="Custom target"
              aria-label="Custom hearts target"
              className="focus-ring min-w-0 flex-1 rounded-2xl border border-line/60 bg-surface px-4 py-3 text-body text-ink outline-none placeholder:text-text-tertiary"
            />
          </div>
          <input
            value={goalTitle}
            onChange={(event) => setGoalTitle(event.target.value.slice(0, 80))}
            placeholder="The promise - e.g. Q&A at 500"
            aria-label="Goal reward"
            className="focus-ring mt-2 w-full rounded-2xl border border-line/60 bg-surface px-4 py-3 text-body text-ink outline-none placeholder:text-text-tertiary"
          />
          <div className="mt-3 flex flex-col gap-1">
            <button
              type="button"
              disabled={savingGoal}
              onClick={() => void saveGoal()}
              className="focus-ring w-full rounded-full bg-brand-gradient px-5 py-3.5 text-body font-semibold text-on-brand transition-transform duration-[160ms] active:scale-[0.97] disabled:opacity-50"
            >
              {savingGoal ? 'Setting…' : 'Set goal'}
            </button>
            {live.goalTarget && (
              <button
                type="button"
                disabled={savingGoal}
                onClick={() => {
                  setGoalTarget('');
                  setGoalTitle('');
                  void service.setGoal(liveId!, null, '').then(() => {
                    if (mounted.current) setShowGoal(false);
                  });
                }}
                className="focus-ring w-full rounded-full px-5 py-2.5 text-caption font-medium text-danger disabled:opacity-50"
              >
                Clear goal
              </button>
            )}
            <SheetCancel onClick={() => setShowGoal(false)} />
          </div>
        </Sheet>
      )}

      {/* ---- viewers ------------------------------------------------------------ */}
      {showViewers && (
        <Sheet
          title={fansTab ? 'Top fans' : `${watchers.length} watching`}
          onClose={() => {
            setShowViewers(false);
            setFansTab(false);
          }}
          elevated
        >
          <div className="mt-2 flex gap-1.5" role="tablist" aria-label="Viewers">
            {(['watching', 'fans'] as const).map((tab) => {
              const active = fansTab === (tab === 'fans');
              return (
                <button
                  key={tab}
                  type="button"
                  role="tab"
                  aria-selected={active}
                  onClick={() => setFansTab(tab === 'fans')}
                  className={cn(
                    'focus-ring flex-1 rounded-full py-2 text-caption font-semibold',
                    active ? 'bg-ink text-white' : 'bg-sunken text-text-secondary',
                  )}
                >
                  {tab === 'watching' ? `Watching (${watchers.length})` : 'Top fans'}
                </button>
              );
            })}
          </div>
          <ul className="mt-2 max-h-72 space-y-1 overflow-y-auto">
            {!fansTab && watchers.length === 0 && (
              <li className="px-1 py-4 text-center text-caption text-text-secondary">
                Nobody yet - share the live to bring people in.
              </li>
            )}
            {!fansTab &&
              watchers.map((viewer) => (
                <FanRow
                  key={viewer.userId}
                  name={viewer.userName}
                  action={
                    <button
                      type="button"
                      onClick={() => {
                        sendWave(viewer.userId);
                        buzz(12);
                      }}
                      className="focus-ring shrink-0 rounded-full bg-hover px-3.5 py-1.5 text-caption font-semibold text-ink"
                    >
                      <Hand size={14} strokeWidth={1.75} aria-hidden className="mr-1 inline" />
                      Wave
                    </button>
                  }
                />
              ))}
            {fansTab && topFans.length === 0 && (
              <li className="px-1 py-4 text-center text-caption text-text-secondary">
                No hearts yet.
              </li>
            )}
            {fansTab &&
              topFans.map((fan, index) => (
                <FanRow key={fan.userId} name={fan.userName} count={fan.count} rank={index + 1} />
              ))}
          </ul>
          <SheetCancel
            onClick={() => {
              setShowViewers(false);
              setFansTab(false);
            }}
          />
        </Sheet>
      )}

      {/* ---- end confirm ------------------------------------------------------ */}
      {confirmingEnd && (
        <Sheet
          title="End live video?"
          description="Viewers will be sent home. This cannot be undone."
          onClose={() => setConfirmingEnd(false)}
          elevated
        >
          <div className="mt-4 flex flex-col gap-1">
            <button
              type="button"
              onClick={() => void finish()}
              className="focus-ring w-full rounded-full bg-danger px-5 py-3.5 text-body font-semibold text-white transition-transform duration-[160ms] active:scale-[0.97]"
            >
              End live
            </button>
            <SheetCancel onClick={() => setConfirmingEnd(false)} label="Keep going" />
          </div>
        </Sheet>
      )}
      {showFiles && <LiveFilesSheet comments={session.comments} onClose={() => setShowFiles(false)} />}
    </div>
  );
}
