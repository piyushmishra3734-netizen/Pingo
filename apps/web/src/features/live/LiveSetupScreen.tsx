/**
 * Setting up a live: frame yourself, name it, go.
 *
 * One camera, one decision. The preview is the screen; the title and audience
 * ride above a single Go Live button. Tapping it creates the live (which is
 * what notifies friends) and walks straight into the broadcast through a
 * brief connecting beat - no confirmation sheet, no countdown. Nobody else
 * asks twice, and the tap already said yes.
 */

import { PingoDot, cn } from '@pingo/ui';
import { Mic, SwitchCamera, VideoOff, X } from 'lucide-react';
import { useEffect, useState } from 'react';
import { useNavigate } from 'react-router-dom';

import { getSupabaseClient } from '../../lib/supabase/client.js';
import { useLive } from './LiveContext.js';
import { LiveMicMeter, LocalVideo, buzz } from './LiveWidgets.js';
import type { LiveAudience } from './types.js';
import { useLivePreview } from './useLivePreview.js';

export function LiveSetupScreen() {
  const navigate = useNavigate();
  const { startLive } = useLive();
  const preview = useLivePreview(true);

  const [title, setTitle] = useState('');
  /** Friends (mutuals) by default; a meeting is opened to anyone with the link. */
  const [audience, setAudience] = useState<LiveAudience>('friends');
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState<string>();
  /** Mutuals who will be notified the moment this goes live. */
  const [notifyCount, setNotifyCount] = useState<number | undefined>();

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const client = getSupabaseClient();
        const {
          data: { session },
        } = await client.auth.getSession();
        const me = session?.user.id;
        if (!active || !me) return;
        const { data } = await client
          .from('follows')
          .select('follower_id, followee_id')
          .eq('status', 'accepted');
        if (!active) return;
        const iFollow = new Set<string>();
        const followsMe = new Set<string>();
        for (const row of (data ?? []) as { follower_id: string; followee_id: string }[]) {
          if (row.follower_id === me) iFollow.add(row.followee_id);
          if (row.followee_id === me) followsMe.add(row.follower_id);
        }
        setNotifyCount([...iFollow].filter((id) => followsMe.has(id)).length);
      } catch {
        // The count is a courtesy line; the setup works without it.
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const ready = preview.status === 'ready' || preview.status === 'audio' || preview.status === 'headless';
  const headless = preview.status === 'headless';

  const goLive = async () => {
    if (starting) return;
    setStarting(true);
    setError(undefined);
    buzz(20);
    try {
      const live = await startLive(title, audience);
      navigate(`/live/host/${live.id}`, { replace: true });
    } catch (cause) {
      // Said out loud, not swallowed: while the backend is still landing,
      // the exact failure is what tells preview apart from a real problem.
      console.error('[live] start failed', cause);
      setStarting(false);
      const detail =
        cause instanceof Error && cause.message
          ? cause.message
          : typeof cause === 'string'
            ? cause
            : JSON.stringify(cause);
      setError(detail || "Couldn't start the live. Try again.");
    }
  };

  const quiet = (icon: React.ReactNode, line: string, sub?: string) => (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-10 text-center">
      <span className="text-white/70">{icon}</span>
      <p className="text-[15px] font-medium text-white">{line}</p>
      {sub && <p className="max-w-xs text-[13px] leading-relaxed text-white/55">{sub}</p>}
    </div>
  );

  return (
    <div className="relative flex h-full flex-col bg-black">
      {/* ---- preview ---------------------------------------------------- */}
      <div className="absolute inset-0 overflow-hidden">
        {preview.status === 'ready' ? (
          <LocalVideo stream={preview.stream} mirror={preview.facing === 'user'} />
        ) : preview.status === 'audio' ? (
          quiet(<Mic size={30} strokeWidth={1.5} />, 'No camera found', 'You can still go live with your voice, and share your screen once you are on air.')
        ) : headless ? (
          quiet(<VideoOff size={30} strokeWidth={1.5} />, 'Camera and mic are off', 'Testing mode. Comments and hearts work, nobody sees or hears you.')
        ) : preview.status === 'starting' ? (
          <div className="absolute inset-0 grid place-items-center">
            <PingoDot state="loading" size={8} label="Starting camera" />
          </div>
        ) : (
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-4 px-10 text-center">
            <VideoOff size={30} strokeWidth={1.5} className="text-white/70" />
            <div>
              <p className="text-[15px] font-medium text-white">Camera and mic are blocked</p>
              <p className="mt-1.5 text-[13px] text-white/55">Allow them in settings, or keep testing without.</p>
            </div>
            <button
              type="button"
              onClick={preview.goHeadless}
              className="focus-ring h-10 rounded-full bg-white px-5 text-[14px] font-semibold text-black transition-opacity duration-150 active:opacity-70"
            >
              Continue without
            </button>
          </div>
        )}
        <div className="pointer-events-none absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-black/50 to-transparent" />
        <div className="pointer-events-none absolute inset-x-0 bottom-0 h-80 bg-gradient-to-t from-black/75 via-black/30 to-transparent" />

        {/* top bar */}
        <div className="absolute inset-x-0 top-0 flex items-center justify-between px-4 pt-[max(0.875rem,env(safe-area-inset-top))]">
          <button
            type="button"
            aria-label="Close"
            onClick={() => navigate('/chats')}
            className="focus-ring grid size-10 place-items-center rounded-full bg-black/30 text-white transition-opacity duration-150 active:opacity-60"
          >
            <X size={20} strokeWidth={1.75} />
          </button>
          {/* Two ways to go on air: a live for friends, or a meeting anyone with the link joins. */}
          <div className="flex rounded-full bg-black/35 p-1 text-[13px] font-semibold">
            <span className="flex h-8 items-center rounded-full bg-white px-4 text-black">Live</span>
            <button type="button" onClick={() => navigate('/meet/new', { replace: true })} className="focus-ring h-8 rounded-full px-4 text-white/75">
              Meeting
            </button>
          </div>
          {preview.status !== 'ready' && <span className="size-10" aria-hidden />}
          {preview.status === 'ready' && (
            <button
              type="button"
              aria-label="Switch camera"
              onClick={preview.flip}
              className="focus-ring grid size-10 place-items-center rounded-full bg-black/30 text-white transition-opacity duration-150 active:opacity-60"
            >
              <SwitchCamera size={19} strokeWidth={1.75} />
            </button>
          )}
        </div>

        {starting && (
          <div className="absolute inset-0 z-20 grid place-items-center bg-black/55">
            <p className="flex items-center gap-2.5 text-[14px] font-medium text-white">
              <span className="size-2 animate-pulse rounded-full bg-danger" aria-hidden />
              Going live
            </p>
          </div>
        )}
      </div>

      {/* ---- title + go ------------------------------------------------------ */}
      <div className="relative z-10 mt-auto shrink-0 px-5 pb-[max(1.25rem,env(safe-area-inset-bottom))]">
        {error && (
          <p role="alert" className="mb-3 text-center text-[13px] text-danger">
            {error}
          </p>
        )}
        <input
          value={title}
          onChange={(event) => setTitle(event.target.value.slice(0, 80))}
          placeholder="Add a title"
          aria-label="Live title"
          className="w-full bg-transparent text-center text-[20px] font-semibold text-white outline-none placeholder:text-white/45"
        />
        <div className="mt-4 flex justify-center" role="radiogroup" aria-label="Who can watch">
          <div className="flex rounded-full bg-white/10 p-1">
            {(
              [
                ['friends', 'Friends'],
                ['link', 'Anyone with the link'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                role="radio"
                aria-checked={audience === value}
                onClick={() => setAudience(value)}
                className={cn(
                  'focus-ring h-8 rounded-full px-3.5 text-[13px] font-semibold transition-colors duration-150',
                  audience === value ? 'bg-white text-black' : 'text-white/70',
                )}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
        <p className="mt-3 flex items-center justify-center gap-3 text-center text-[13px] text-white/55">
          <span>
            {audience === 'link'
              ? 'Anyone on PINGO with the link can watch'
              : notifyCount
                ? `${notifyCount} ${notifyCount === 1 ? 'friend' : 'friends'} will be notified`
                : 'Your friends will be notified'}
          </span>
          {preview.stream && <span className="h-3 w-px bg-white/20" aria-hidden />}
          <LiveMicMeter stream={preview.stream} />
        </p>
        <button
          type="button"
          disabled={!ready || starting}
          onClick={() => void goLive()}
          className={cn(
            'focus-ring mt-5 h-12 w-full rounded-full bg-danger text-[16px] font-semibold text-white',
            'transition-opacity duration-150 active:opacity-75 disabled:opacity-45',
          )}
        >
          Go live
        </button>
      </div>
    </div>
  );
}
