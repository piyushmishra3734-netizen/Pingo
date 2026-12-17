/**
 * `/meet/:code`, everything a meeting link can lead to:
 *
 *   the door      not found, ended, or "starts at…" with a countdown
 *   the mirror    camera and mic checked before going in (a meeting app's pre-join)
 *   the hallway   a private meeting's waiting room, until the host lets you in
 *   the room      the call itself (MeetRoom)
 */

import { Avatar, PingoDot, cn } from '@pingo/ui';
import { Mic, MicOff, Video, VideoOff, X } from 'lucide-react';
import { useCallback, useEffect, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';

import { getSupabaseClient } from '../../lib/supabase/client.js';
import { LiveMicMeter, LocalVideo } from '../live/LiveWidgets.js';
import { useLivePreview } from '../live/useLivePreview.js';
import { MeetRoom } from './MeetRoom.js';
import { joinMeeting, me, meetingDoor, type JoinResult, type MeetingDoor } from './meet-service.js';

type Phase = 'loading' | 'door' | 'mirror' | 'joining' | 'waiting' | 'room' | 'gone';

function countdown(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  const days = Math.floor(seconds / 86400);
  const hours = Math.floor((seconds % 86400) / 3600);
  const minutes = Math.floor((seconds % 3600) / 60);
  const rest = seconds % 60;
  if (days > 0) return `${days}d ${hours}h`;
  if (hours > 0) return `${hours}h ${minutes}m`;
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

const GONE: Partial<Record<JoinResult, { title: string; line: string }>> = {
  not_found: { title: 'No meeting here', line: 'Check the link, or ask for a new one.' },
  ended: { title: 'This meeting has ended', line: 'The host closed it.' },
  locked: { title: 'This meeting is locked', line: 'The host is not letting anyone else in right now.' },
  removed: { title: 'You were removed', line: 'The host took you out of this meeting.' },
  denied: { title: 'The host did not let you in', line: 'You can ask them for another invite.' },
};

export function MeetScreen() {
  const { code = '' } = useParams<{ code: string }>();
  const navigate = useNavigate();
  const [door, setDoor] = useState<MeetingDoor>();
  const [phase, setPhase] = useState<Phase>('loading');
  const [gone, setGone] = useState<JoinResult>();
  const [error, setError] = useState<string>();
  const [now, setNow] = useState(Date.now());
  const [meId, setMeId] = useState<string>();
  const preview = useLivePreview(phase === 'mirror' || phase === 'joining' || phase === 'waiting' || phase === 'room');

  useEffect(() => {
    void me().then(setMeId);
    let active = true;
    void meetingDoor(code)
      .then((found) => {
        if (!active) return;
        if (!found) {
          setGone('not_found');
          setPhase('gone');
          return;
        }
        setDoor(found);
        if (found.status === 'ended') {
          setGone('ended');
          setPhase('gone');
        } else if (!found.isHost && found.scheduledFor && found.scheduledFor > Date.now()) setPhase('door');
        else setPhase('mirror');
      })
      .catch(() => {
        if (active) {
          setGone('not_found');
          setPhase('gone');
        }
      });
    return () => {
      active = false;
    };
  }, [code]);

  // The door's clock; at the start time it opens by itself.
  useEffect(() => {
    if (phase !== 'door') return;
    const timer = window.setInterval(() => {
      setNow(Date.now());
      if (door?.scheduledFor && door.scheduledFor <= Date.now()) setPhase('mirror');
    }, 1000);
    return () => window.clearInterval(timer);
  }, [phase, door?.scheduledFor]);

  const enter = useCallback(async () => {
    if (!door) return;
    setPhase('joining');
    setError(undefined);
    try {
      const result = await joinMeeting(door.code);
      if (result === 'admitted') setPhase('room');
      else if (result === 'waiting') setPhase('waiting');
      else if (result === 'not_started') setPhase('door');
      else {
        setGone(result);
        setPhase('gone');
      }
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "Couldn't join.");
      setPhase('mirror');
    }
  }, [door]);

  // The hallway: the host's answer arrives on our own row.
  useEffect(() => {
    if (phase !== 'waiting' || !door || !meId) return;
    const check = async () => {
      const { data } = await (getSupabaseClient() as never as { from: (t: string) => any })
        .from('meeting_participants')
        .select('status')
        .eq('meeting_id', door.id)
        .eq('user_id', meId)
        .maybeSingle();
      const status = (data as { status?: string } | null)?.status;
      if (status === 'admitted') setPhase('room');
      else if (status === 'denied' || status === 'removed') {
        setGone(status);
        setPhase('gone');
      }
    };
    const channel = getSupabaseClient()
      .channel(`pingo:meet-door:${door.id}:${meId}`)
      .on('postgres_changes', { event: 'UPDATE', schema: 'public', table: 'meeting_participants', filter: `meeting_id=eq.${door.id}` }, () => void check())
      .subscribe();
    // And a slow look as well, in case the socket missed it.
    const timer = window.setInterval(() => void check(), 5000);
    return () => {
      window.clearInterval(timer);
      void getSupabaseClient().removeChannel(channel);
    };
  }, [phase, door, meId]);

  const shell = (children: React.ReactNode) => (
    <div className="relative flex h-full flex-col bg-[#0b0c10] text-white">
      <div className="flex items-center px-4 pt-[max(0.875rem,env(safe-area-inset-top))]">
        <button type="button" aria-label="Close" onClick={() => navigate('/chats')} className="focus-ring grid size-10 place-items-center rounded-full bg-white/[0.07]">
          <X size={20} strokeWidth={1.75} />
        </button>
      </div>
      <div className="flex flex-1 flex-col items-center justify-center px-6 pb-[max(1.5rem,env(safe-area-inset-bottom))] text-center">{children}</div>
    </div>
  );

  if (phase === 'loading') return shell(<PingoDot state="loading" size={8} label="Opening meeting" />);

  if (phase === 'gone') {
    const words = GONE[gone ?? 'not_found'] ?? GONE.not_found!;
    return shell(
      <>
        <h1 className="text-[22px] font-semibold">{words.title}</h1>
        <p className="mt-2 max-w-xs text-[14px] text-white/55">{words.line}</p>
        <button type="button" onClick={() => navigate('/chats')} className="focus-ring mt-8 h-11 rounded-full bg-white px-6 text-[15px] font-semibold text-black">
          Back to chats
        </button>
      </>,
    );
  }

  if (phase === 'door' && door?.scheduledFor) {
    return shell(
      <>
        <Avatar name={door.hostName} id={door.hostId} {...(door.hostAvatarUrl ? { src: door.hostAvatarUrl } : {})} size="lg" />
        <h1 className="mt-5 text-[24px] font-semibold text-balance">{door.title || `${door.hostName}'s meeting`}</h1>
        <p className="mt-1 text-[14px] text-white/55">Hosted by {door.hostName}</p>
        <p className="mt-8 text-[13px] text-white/45">Starts in</p>
        <p className="mt-1 font-mono text-[40px] font-semibold tabular-nums">{countdown(door.scheduledFor - now)}</p>
        <p className="mt-2 text-[14px] text-white/60">
          {new Date(door.scheduledFor).toLocaleString([], { weekday: 'short', day: 'numeric', month: 'short', hour: 'numeric', minute: '2-digit' })}
        </p>
        <p className="mt-6 max-w-xs text-[13px] text-white/40">Keep this open: it lets you in at the start time.</p>
      </>,
    );
  }

  if (phase === 'room' && door && meId) {
    return <MeetRoom door={door} meId={meId} preview={preview} onLeave={() => navigate('/chats')} />;
  }

  // The mirror (and the hallway, which keeps the mirror up while you wait).
  const ready = preview.status === 'ready';
  const camOn = ready && !preview.cameraOff;
  const micOn = Boolean(preview.stream?.getAudioTracks().length) && !preview.muted;
  return (
    <div className="relative flex h-full flex-col bg-[#0b0c10] text-white">
      <div className="flex items-center px-4 pt-[max(0.875rem,env(safe-area-inset-top))]">
        <button type="button" aria-label="Close" onClick={() => navigate('/chats')} className="focus-ring grid size-10 place-items-center rounded-full bg-white/[0.07]">
          <X size={20} strokeWidth={1.75} />
        </button>
      </div>
      <div className="mx-auto flex w-full max-w-md flex-1 flex-col justify-center gap-6 px-5 pb-[max(1.5rem,env(safe-area-inset-bottom))]">
        <div className="relative aspect-[4/3] w-full overflow-hidden rounded-3xl bg-neutral-900">
          {camOn ? (
            <LocalVideo stream={preview.stream} mirror={preview.facing === 'user'} />
          ) : (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 text-white/55">
              {preview.status === 'starting' ? <PingoDot state="loading" size={6} label="Starting camera" /> : <VideoOff size={28} strokeWidth={1.5} />}
              {preview.status !== 'starting' && <span className="text-[13px]">{ready ? 'Camera is off' : preview.status === 'audio' ? 'No camera' : 'Camera not available'}</span>}
            </div>
          )}
          <div className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-3 bg-gradient-to-t from-black/60 to-transparent pt-10 pb-4">
            <button
              type="button"
              aria-label={micOn ? 'Mute microphone' : 'Unmute microphone'}
              disabled={!preview.stream?.getAudioTracks().length}
              onClick={() => preview.setMuted(micOn)}
              className={cn('focus-ring grid size-12 place-items-center rounded-full transition-colors duration-150 disabled:opacity-40', micOn ? 'bg-white/15 text-white' : 'bg-danger text-white')}
            >
              {micOn ? <Mic size={20} strokeWidth={1.75} /> : <MicOff size={20} strokeWidth={1.75} />}
            </button>
            <button
              type="button"
              aria-label={camOn ? 'Turn camera off' : 'Turn camera on'}
              disabled={!ready}
              onClick={() => preview.setCameraOff(camOn)}
              className={cn('focus-ring grid size-12 place-items-center rounded-full transition-colors duration-150 disabled:opacity-40', camOn ? 'bg-white/15 text-white' : 'bg-danger text-white')}
            >
              {camOn ? <Video size={20} strokeWidth={1.75} /> : <VideoOff size={20} strokeWidth={1.75} />}
            </button>
          </div>
        </div>

        <div className="text-center">
          <h1 className="text-[22px] font-semibold text-balance">{door?.title || (door ? `${door.hostName}'s meeting` : 'Meeting')}</h1>
          <p className="mt-1 text-[14px] text-white/55">{door?.isHost ? 'You are the host' : `Hosted by ${door?.hostName ?? ''}`}</p>
          <div className="mt-3 flex justify-center">
            <LiveMicMeter stream={preview.stream} />
          </div>
        </div>

        {phase === 'waiting' ? (
          <div className="text-center">
            <p className="flex items-center justify-center gap-2 text-[15px] font-medium">
              <span className="size-2 animate-pulse rounded-full bg-white/70" aria-hidden />
              Waiting for the host to let you in
            </p>
            <p className="mt-1 text-[13px] text-white/45">You will join as soon as they do.</p>
          </div>
        ) : (
          <>
            {error && (
              <p role="alert" className="text-center text-[13px] text-danger">
                {error}
              </p>
            )}
            <button
              type="button"
              disabled={phase === 'joining' || !door}
              onClick={() => void enter()}
              className="focus-ring h-12 w-full rounded-full bg-white text-[16px] font-semibold text-black transition-opacity duration-150 active:opacity-75 disabled:opacity-50"
            >
              {phase === 'joining' ? 'Joining' : door?.access === 'private' && !door.isHost ? 'Ask to join' : 'Join now'}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
