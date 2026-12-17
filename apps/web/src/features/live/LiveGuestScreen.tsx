/**
 * On air as a guest.
 *
 * The split screen both sides see: the host above, you below, one comment
 * flow underneath. You publish your camera like a second host and watch the
 * host's picture like a viewer. Leaving the seat drops you back into the
 * audience; the host removing you does the same without asking.
 */

import { PingoDot, cn } from '@pingo/ui';
import { Hand, Mic, MicOff, SwitchCamera, Video, VideoOff, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';

import type { LiveGuestRoom } from '../../lib/livekit/live-room.js';
import { useLive } from './LiveContext.js';
import {
  LiveComments,
  LiveComposer,
  LiveHearts,
  LivePin,
  LiveGoal,
  LiveTimer,
  LiveMotion,
  LiveIconButton,
  LiveTag,
  LocalVideo,
  RemoteVideo,
  useTapGestures,
  LiveFilesButton,
} from './LiveWidgets.js';
import { LiveFilesSheet } from './LiveFiles.js';
import { fetchLiveGrant, useLiveSession, useMountedRef } from './useLiveSession.js';
import { useLivePreview } from './useLivePreview.js';

export function LiveGuestScreen() {
  const { liveId } = useParams<{ liveId: string }>();
  const navigate = useNavigate();
  const { service } = useLive();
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
    viewers,
    wave,
    meId,
    meName,
    sendComment,
    sendHeart,
  } = session;
  const preview = useLivePreview(true);
  const mounted = useMountedRef();
  const [showFiles, setShowFiles] = useState(false);
  const fileCount = session.comments.filter((comment) => comment.file).length;

  const roomRef = useRef<(Pick<LiveGuestRoom, 'leave'> & Partial<Pick<LiveGuestRoom, 'replaceStream'>>) | undefined>(undefined);
  const [hostStream, setHostStream] = useState<MediaStream | undefined>();
  const [hostScreen, setHostScreen] = useState<MediaStream | undefined>();
  const [previewMode, setPreviewMode] = useState(false);
  const [chrome, setChrome] = useState(true);
  const [leaving, setLeaving] = useState(false);

  const mySeat = guests.find((guest) => guest.userId === meId);

  const gestures = useTapGestures({
    onSingleTap: () => setChrome((visible) => !visible),
    onDoubleTap: (x, y) => sendHeart(x, y),
  });

  // Removed, or the live ended: back to the audience (or home).
  useEffect(() => {
    if (!live || !meId) return;
    if (live.status === 'ended') {
      navigate(`/live/${live.id}`, { replace: true });
      return;
    }
    if (mySeat && (mySeat.status === 'removed' || mySeat.status === 'declined' || mySeat.status === 'left')) {
      navigate(`/live/${live.id}`, { replace: true });
    }
  }, [live?.status, mySeat?.status, live?.id, meId, navigate]);

  // ---- publish + subscribe -------------------------------------------------
  // No camera: subscribe like a viewer so the host is still visible. The seat
  // is held the same way; only the outgoing picture is missing.
  useEffect(() => {
    if (!live || live.status !== 'live') return;
    // On air already: a flipped camera is a new stream, swap its tracks in.
    if (roomRef.current) {
      if (preview.stream) void roomRef.current.replaceStream?.(preview.stream).catch(() => undefined);
      return;
    }
    if (mySeat && !['invited', 'joined'].includes(mySeat.status)) return;
    if (preview.status === 'starting') return;
    if (!preview.stream) {
      let cancelled = false;
      (async () => {
        try {
          const grant = await fetchLiveGrant(live.id);
          const { joinLiveAsViewer } = await import('../../lib/livekit/live-room.js');
          if (cancelled) return;
          const room = await joinLiveAsViewer(grant, {
            hostId: live.hostId,
            onFeed: (feed) => {
              if (mounted.current) {
                setHostStream(feed.camera);
                setHostScreen(feed.screen);
              }
            },
            onHostLeft: () => {
              if (mounted.current) {
                setHostStream(undefined);
                setHostScreen(undefined);
              }
            },
            onDisconnected: () => {
              if (mounted.current) setPreviewMode(true);
            },
          });
          if (cancelled) {
            await room.leave().catch(() => undefined);
            return;
          }
          roomRef.current = room;
        } catch {
          if (!cancelled && mounted.current) setPreviewMode(true);
        }
      })();
      return () => {
        cancelled = true;
      };
    }
    let cancelled = false;

    (async () => {
      try {
        const grant = await fetchLiveGrant(live.id);
        const { joinLiveAsGuest } = await import('../../lib/livekit/live-room.js');
        if (cancelled) return;
        const room = await joinLiveAsGuest(grant, preview.stream!, {
          onCoStream: (_userId, stream) => {
            if (mounted.current) setHostStream(new MediaStream(stream.getTracks()));
          },
          onCoGone: () => {
            if (mounted.current) setHostStream(undefined);
          },
          onDisconnected: () => {
            if (mounted.current) setPreviewMode(true);
          },
          onScreen: (stream) => {
            if (mounted.current) setHostScreen(stream);
          },
        });
        if (cancelled) {
          await room.leave().catch(() => undefined);
          return;
        }
        roomRef.current = room;
        // Announce the seat as taken once media actually flows.
        if (meId) await service.setGuestStatus(live.id, meId, 'joined').catch(() => undefined);
      } catch {
        if (!cancelled && mounted.current) setPreviewMode(true);
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [live?.id, live?.status, preview.stream, preview.status, mySeat?.status, meId, service, mounted]);

  useEffect(() => {
    return () => {
      const room = roomRef.current;
      roomRef.current = undefined;
      if (room) void room.leave().catch(() => undefined);
    };
  }, []);

  const leaveSeat = async () => {
    if (!live || !meId || leaving) return;
    setLeaving(true);
    try {
      await service.setGuestStatus(live.id, meId, 'left');
    } catch {
      // The row disagrees; leaving the picture still stands.
    }
    const room = roomRef.current;
    roomRef.current = undefined;
    if (room) await room.leave().catch(() => undefined);
    navigate(`/live/${live.id}`, { replace: true });
  };

  if (loading) {
    return (
      <div className="grid h-full place-items-center bg-backdrop">
        <PingoDot state="loading" size={8} label="Joining live" />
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

  const ready = preview.status === 'ready';

  return (
    <div ref={gestures} className="relative flex h-full touch-none flex-col overflow-hidden bg-black select-none">
      <LiveMotion />
      {/* ---- split: host above, you below ---------------------------------- */}
      <div className="absolute inset-0 flex flex-col">
        <div className="relative h-1/2 overflow-hidden">
          {hostScreen ? (
            <>
              <RemoteVideo stream={hostScreen} label={`${live.hostName}'s screen`} fit="contain" />
              {/* Their voice keeps playing while the screen has the picture. */}
              {hostStream && <div className="invisible absolute size-0"><RemoteVideo stream={hostStream} label={`${live.hostName}'s camera`} /></div>}
            </>
          ) : hostStream ? (
            <RemoteVideo stream={hostStream} label={`${live.hostName}'s video`} />
          ) : (
            <div className="absolute inset-0 grid place-items-center px-8 text-center">
              <p className="flex items-center gap-2 text-[13px] text-white/60">
                <span className="size-1.5 animate-pulse rounded-full bg-white/60" aria-hidden />
                Connecting to {live.hostName}
              </p>
            </div>
          )}
          <span className="absolute bottom-3 left-4 text-[13px] font-semibold text-white [text-shadow:0_1px_6px_rgba(0,0,0,0.6)]">
            {live.hostName}
          </span>
        </div>
        <div className="relative h-1/2 overflow-hidden border-t border-black">
          {ready && !preview.cameraOff ? (
            <LocalVideo stream={preview.stream} mirror={preview.facing === 'user'} />
          ) : preview.status === 'failed' ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-8 text-center">
              <p className="text-[13px] text-white/70">Camera isn't available</p>
              <button
                type="button"
                onClick={preview.goHeadless}
                className="focus-ring rounded-full bg-white px-4 py-2 text-[13px] font-semibold text-black"
              >
                Continue without camera
              </button>
            </div>
          ) : preview.status === 'starting' ? (
            <div className="absolute inset-0 grid place-items-center">
              <PingoDot state="loading" size={6} label="Starting camera" />
            </div>
          ) : (
            <div className="absolute inset-0 grid place-items-center px-8 text-center">
              <p className="text-[13px] text-white/60">{preview.status === 'audio' ? 'No camera. They can hear you.' : 'Your camera is off'}</p>
            </div>
          )}
          <span className="absolute bottom-3 left-4 flex items-center gap-2 text-[13px] font-semibold text-white tabular-nums [text-shadow:0_1px_6px_rgba(0,0,0,0.6)]">
            <LiveTag />
            You · <LiveTimer startedAt={live.startedAt} />
          </span>
          {previewMode && (
            <span className="absolute top-3 left-4 text-[12px] text-white/60">Not connected</span>
          )}
        </div>
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-72 bg-gradient-to-t from-black/70 to-transparent" />
      </div>

      <LiveHearts hearts={hearts} />

      {wave && (
        <div className="pointer-events-none absolute inset-x-0 top-24 z-20 flex justify-center">
          <p className="live-pop flex items-center gap-2 rounded-full bg-white px-4 py-2 text-[14px] font-medium text-black" style={{ animation: 'live-pop 200ms ease-out' }}>
            <Hand size={16} strokeWidth={1.75} aria-hidden />
            {wave.fromName} waved at you
          </p>
        </div>
      )}

      {/* ---- top ------------------------------------------------------------ */}
      <div
        className={cn(
          'relative z-10 flex items-start justify-end px-4 pt-[max(0.875rem,env(safe-area-inset-top))]',
          'transition-opacity duration-200',
          !chrome && 'pointer-events-none opacity-0',
        )}
      >
        <LiveIconButton label="Leave the broadcast" onClick={() => void leaveSeat()}>
          <X size={20} strokeWidth={1.75} />
        </LiveIconButton>
      </div>

      {/* ---- your mic and camera, on the right like the host's -------------- */}
      {preview.stream && (
        <div
          className={cn(
            'absolute right-3 bottom-[calc(max(1rem,env(safe-area-inset-bottom))+4.25rem)] z-20 flex flex-col gap-2.5',
            'transition-opacity duration-300',
            !chrome && 'pointer-events-none opacity-0',
          )}
        >
          {ready && !preview.cameraOff && matchMedia('(pointer: coarse)').matches && (
            <LiveIconButton label="Flip camera" onClick={preview.flip}>
              <SwitchCamera size={19} strokeWidth={1.75} />
            </LiveIconButton>
          )}
          <LiveIconButton label={preview.muted ? 'Unmute microphone' : 'Mute microphone'} onClick={() => preview.setMuted(!preview.muted)} className={cn(preview.muted && 'bg-white text-black hover:bg-white')}>
            {preview.muted ? <MicOff size={19} strokeWidth={1.75} /> : <Mic size={19} strokeWidth={1.75} />}
          </LiveIconButton>
          {ready && (
            <LiveIconButton label={preview.cameraOff ? 'Turn camera on' : 'Turn camera off'} onClick={() => preview.setCameraOff(!preview.cameraOff)} className={cn(preview.cameraOff && 'bg-white text-black hover:bg-white')}>
              {preview.cameraOff ? <VideoOff size={19} strokeWidth={1.75} /> : <Video size={19} strokeWidth={1.75} />}
            </LiveIconButton>
          )}
        </div>
      )}

      {/* ---- bottom ----------------------------------------------------------- */}
      <div
        className={cn(
          'relative z-10 mt-auto space-y-3 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]',
          'transition-opacity duration-200',
          !chrome && 'pointer-events-none opacity-0',
        )}
      >
        {pin && <LivePin comment={pin} />}
        {live.goalTarget && (
          <LiveGoal title={live.goalTitle ?? ''} target={live.goalTarget} current={stats.likesCount} />
        )}
        <LiveFilesButton count={fileCount} onOpen={() => setShowFiles(true)} />
        <div className="max-w-[85%] sm:max-w-sm">
          <LiveComments comments={comments} joins={joins} />
        </div>
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <LiveComposer onSend={(body) => void sendComment(body)} onHeart={() => sendHeart()} placeholder="Add a comment" />
          </div>
          <button
            type="button"
            disabled={leaving}
            onClick={() => void leaveSeat()}
            onPointerDown={(event) => event.stopPropagation()}
            className="focus-ring h-11 shrink-0 rounded-full bg-white/15 px-4 text-[14px] font-semibold text-white transition-opacity duration-150 active:opacity-60 disabled:opacity-50"
          >
            {leaving ? 'Leaving' : 'Step down'}
          </button>
        </div>
      </div>

      <span className="sr-only" aria-live="polite">
        {viewers.length} watching
      </span>
      {showFiles && <LiveFilesSheet comments={session.comments} onClose={() => setShowFiles(false)} />}
    </div>
  );
}
