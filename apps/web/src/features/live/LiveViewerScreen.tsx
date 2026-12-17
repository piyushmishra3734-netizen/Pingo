/**
 * Watching a live.
 *
 * The shape every live app converged on: the broadcast full-bleed, the host
 * named top-left with a Follow button beside them, close top-right, comments
 * as bare text over the picture, a heart wherever a double-tap lands, and a
 * single tap hiding all of it for the unobstructed picture. Join lines and the
 * viewer count are the social proof; the guest button is the way in.
 */

import { Avatar, PingoDot, cn } from '@pingo/ui';
import { Check, Hand, Maximize, Minimize, PictureInPicture2, Send, UserPlus, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useProfile, type FollowState } from '@pingo/core';

import { Sheet, SheetCancel } from '../../components/Sheet.js';
import type { LiveViewerFeed, LiveViewerRoom } from '../../lib/livekit/live-room.js';
import { useLive } from './LiveContext.js';
import {
  FanRow,
  LiveComments,
  LiveComposer,
  LiveHearts,
  LiveHostCluster,
  LivePin,
  LiveGoal,
  LiveMotion,
  LiveIconButton,
  LiveReconnecting,
  LiveStage,
  LiveWeakConnection,
  RemoteVideo,
  buzz,
  readBumpStreak,
  useTapGestures,
  LiveFilesButton,
} from './LiveWidgets.js';
import { LiveFilesSheet } from './LiveFiles.js';
import { fetchLiveGrant, useLiveSession, useMountedRef } from './useLiveSession.js';

const EMPTY_FEED: LiveViewerFeed = { camera: undefined, guest: undefined, screen: undefined, cameraOff: false, micOff: false };

export function LiveViewerScreen() {
  const { liveId } = useParams<{ liveId: string }>();
  const navigate = useNavigate();
  const { service: lives } = useLive();
  const { service: profiles } = useProfile();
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
    wave,
    viewers,
    meId,
    meName,
    sendComment,
    sendHeart,
    announceJoin,
  } = session;
  const mounted = useMountedRef();
  const [showFiles, setShowFiles] = useState(false);
  const fileCount = session.comments.filter((comment) => comment.file).length;

  const roomRef = useRef<LiveViewerRoom | undefined>(undefined);
  const [feed, setFeed] = useState<LiveViewerFeed>(EMPTY_FEED);
  const [reconnecting, setReconnecting] = useState(false);
  const [weak, setWeak] = useState(false);
  /** Bumped to join the room again after LiveKit gave up on a reconnect. */
  const [rejoin, setRejoin] = useState(0);
  /** Face big and screen in the corner, by the viewer's choice. */
  const [swapped, setSwapped] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  /** In the room. The picture may still be absent: a host on mic only is live too. */
  const [joined, setJoined] = useState(false);
  const [chrome, setChrome] = useState(true);
  const [shared, setShared] = useState(false);
  const [showViewers, setShowViewers] = useState(false);
  const [follow, setFollow] = useState<FollowState | undefined>();
  const [requesting, setRequesting] = useState(false);
  const [fansTab, setFansTab] = useState(false);
  // Counted once per mount: walking in extends the streak (kept for later, not shown).
  useEffect(() => {
    if (live && meId && live.hostId !== meId) {
      readBumpStreak(live.hostId, live.id);
      buzz(10);
    }
  }, [live?.id]);

  const watchers = viewers.filter((viewer) => viewer.userId !== meId);
  const audience = watchers.length + 1;
  const mySeat = guests.find((guest) => guest.userId === meId);
  const onAirGuest = guests.find((guest) => guest.status === 'joined');

  // Follow state drives the button beside the host's name.
  useEffect(() => {
    if (!live || live.hostId === meId) {
      setFollow(undefined);
      return;
    }
    let active = true;
    profiles
      .followState(live.hostId)
      .then((state) => {
        if (active) setFollow(state);
      })
      .catch(() => undefined);
    return () => {
      active = false;
    };
  }, [profiles, live?.id, live?.hostId, meId]);

  // ---- subscribe ---------------------------------------------------------
  useEffect(() => {
    if (!live || live.status !== 'live' || roomRef.current) return;
    let cancelled = false;

    if (rejoin === 0) announceJoin();
    (async () => {
      try {
        const grant = await fetchLiveGrant(live.id);
        const { joinLiveAsViewer } = await import('../../lib/livekit/live-room.js');
        if (cancelled) return;
        // eslint-disable-next-line prefer-const
        let room: LiveViewerRoom | undefined;
        room = await joinLiveAsViewer(grant, {
          hostId: live.hostId,
          onFeed: (next) => {
            if (mounted.current) setFeed(next);
          },
          onHostLeft: () => {
            if (mounted.current) setFeed(EMPTY_FEED);
          },
          onDisconnected: () => {
            /*
             * LiveKit's own reconnect can fail after a network switch (wifi to
             * mobile data). Not our leave: join again with a fresh pass.
             */
            if (!mounted.current || roomRef.current !== room) return;
            roomRef.current = undefined;
            setReconnecting(true);
            window.setTimeout(() => {
              if (mounted.current) setRejoin((count) => count + 1);
            }, 1500);
          },
          onConnected: () => {
            if (mounted.current) {
              setJoined(true);
              setReconnecting(false);
            }
          },
          onConnection: (state) => {
            if (mounted.current) setReconnecting(state === 'reconnecting');
          },
          onQuality: (isWeak) => {
            if (mounted.current) setWeak(isWeak);
          },
        });
        if (cancelled) {
          await room.leave().catch(() => undefined);
          return;
        }
        roomRef.current = room;
      } catch {
        // No transport (or no grant): comments, hearts and presence still
        // work. Try again in a while; the live may only just be starting.
        if (mounted.current && !cancelled) {
          setJoined(false);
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
  }, [live?.id, live?.status, announceJoin, mounted, rejoin]);

  useEffect(() => {
    return () => {
      const room = roomRef.current;
      roomRef.current = undefined;
      if (room) void room.leave().catch(() => undefined);
    };
  }, []);

  // An invite or approval lands while watching: go be a guest.
  useEffect(() => {
    if (mySeat && (mySeat.status === 'invited' || mySeat.status === 'joined')) {
      navigate(`/live/guest/${liveId}`, { replace: true });
    }
  }, [mySeat?.status, liveId, navigate]);

  const gestures = useTapGestures({
    onSingleTap: () => setChrome((visible) => !visible),
    onDoubleTap: (x, y) => {
      sendHeart(x, y);
    },
  });

  const followHost = async () => {
    if (!live || follow !== 'none') return;
    try {
      setFollow(await profiles.requestFollow(live.hostId));
    } catch {
      // The button keeps its label; the request can be retried.
    }
  };

  const askToJoin = async () => {
    if (!liveId || requesting) return;
    setRequesting(true);
    try {
      await lives.requestToJoin(liveId);
    } catch {
      // The button stays; asking twice is harmless.
    } finally {
      if (mounted.current) setRequesting(false);
    }
  };

  const share = async () => {
    if (!live) return;
    const url = `${window.location.origin}/live/${live.id}`;
    try {
      if (navigator.share) {
        await navigator.share({ title: `${live.hostName} is live on PINGO`, url });
      } else {
        await navigator.clipboard.writeText(url);
      }
    } catch {
      try {
        await navigator.clipboard.writeText(url);
      } catch {
        // The rail already leads here; sharing is a courtesy.
      }
    }
    setShared(true);
    window.setTimeout(() => {
      if (mounted.current) setShared(false);
    }, 1600);
  };

  const leave = () => {
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    navigate('/chats');
  };

  // A shared screen ends: back to the screen-first layout for the next one.
  useEffect(() => {
    if (!feed.screen) setSwapped(false);
  }, [feed.screen]);

  useEffect(() => {
    const sync = () => setFullscreen(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', sync);
    return () => document.removeEventListener('fullscreenchange', sync);
  }, []);

  /** Full screen; on a phone watching a shared screen, sideways too. */
  const toggleFullscreen = async () => {
    try {
      if (document.fullscreenElement) {
        await document.exitFullscreen();
        return;
      }
      await (rootRef.current ?? document.documentElement).requestFullscreen();
      const orientation = screen.orientation as ScreenOrientation & { lock?: (o: string) => Promise<void> };
      if (feed.screen && matchMedia('(pointer: coarse)').matches) await orientation.lock?.('landscape').catch(() => undefined);
    } catch {
      // Not allowed here (some in-app browsers): the page stays as it is.
    }
  };
  const canFullscreen = typeof document !== 'undefined' && Boolean(document.fullscreenEnabled);

  /*
   * Picture in picture: keep watching in a small window over other apps or
   * tabs. The big picture goes: the screen when one is shared, else the face.
   */
  const canPip = typeof document !== 'undefined' && Boolean(document.pictureInPictureEnabled) && !matchMedia('(pointer: coarse)').matches && Boolean(feed.camera || feed.screen);
  const togglePip = async () => {
    try {
      if (document.pictureInPictureElement) {
        await document.exitPictureInPicture();
        return;
      }
      const label = feed.screen && !swapped ? `${live?.hostName}'s screen` : `${live?.hostName}'s camera`;
      const video = [...(rootRef.current?.querySelectorAll('video') ?? [])].find((element) => element.getAttribute('aria-label') === label);
      await video?.requestPictureInPicture();
    } catch {
      // Refused (no video frame yet, or the browser said no): nothing changes.
    }
  };

  // ---- states ---------------------------------------------------------------
  if (loading) {
    return (
      <div className="grid h-full place-items-center bg-backdrop">
        <PingoDot state="loading" size={8} label="Joining live" />
      </div>
    );
  }

  if (!live || live.status === 'ended') {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 bg-backdrop px-8 text-center">
        <Avatar name={live?.hostName ?? '?'} id={live?.hostId} {...(live?.hostAvatarUrl ? { src: live.hostAvatarUrl } : {})} size="lg" />
        <p className="mt-3 text-[19px] font-semibold text-white">Live ended</p>
        <p className="text-[14px] text-white/55">{live ? `${live.hostName} has finished.` : 'It may have just finished.'}</p>
        <button
          type="button"
          onClick={leave}
          className="focus-ring mt-2 rounded-full bg-white px-5 py-2.5 text-body font-medium text-backdrop"
        >
          Back to chats
        </button>
      </div>
    );
  }

  const asked = mySeat?.status === 'requested';

  return (
    <div
      ref={(element) => {
        gestures.current = element;
        rootRef.current = element;
      }}
      className="relative flex h-full touch-none flex-col overflow-hidden bg-black select-none"
    >
      <LiveMotion />
      {feed.guest && !feed.screen ? (
        /* A guest on air: host above, guest below, the way the host sees it. */
        <div className="absolute inset-0 flex flex-col bg-black">
          <div className="relative h-1/2 overflow-hidden">
            <LiveStage
              camera={feed.camera}
              screen={feed.screen}
              cameraOff={feed.cameraOff && Boolean(feed.camera)}
              swapped={swapped}
              onSwap={() => setSwapped((value) => !value)}
              name={live.hostName}
              id={live.hostId}
              {...(live.hostAvatarUrl ? { avatarUrl: live.hostAvatarUrl } : {})}
              waiting={!joined}
              chrome={chrome}
              note="Camera is off"
      />
          </div>
          <div className="relative h-1/2 overflow-hidden border-t border-black">
            <RemoteVideo stream={feed.guest} label={`${onAirGuest?.userName ?? 'Guest'}'s video`} />
            {onAirGuest && (
              <span className="absolute bottom-3 left-4 text-[13px] font-semibold text-white [text-shadow:0_1px_6px_rgba(0,0,0,0.6)]">
                {onAirGuest.userName}
              </span>
            )}
          </div>
        </div>
      ) : (
        <LiveStage
          camera={feed.camera}
          screen={feed.screen}
          cameraOff={feed.cameraOff && Boolean(feed.camera)}
          swapped={swapped}
          onSwap={() => setSwapped((value) => !value)}
          name={live.hostName}
          id={live.hostId}
          {...(live.hostAvatarUrl ? { avatarUrl: live.hostAvatarUrl } : {})}
          waiting={!joined}
          chrome={chrome}
          note="Camera is off"
      />
      )}
      {/* With a screen up, the guest rides in the corner under the host. */}
      {feed.guest && feed.screen && (
        <div className="absolute right-4 bottom-[13rem] z-[5] aspect-[3/4] w-[96px] overflow-hidden rounded-2xl bg-neutral-900 ring-1 ring-white/10 sm:w-[132px]">
          <RemoteVideo stream={feed.guest} label={`${onAirGuest?.userName ?? 'Guest'}'s video`} compact />
        </div>
      )}

      <LiveHearts hearts={hearts} />
      {reconnecting ? <LiveReconnecting /> : weak && joined && <LiveWeakConnection />}

      {/* A wave landing: the host noticed you, personally. */}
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
          'relative z-10 flex items-center justify-between gap-3 px-4 pt-[max(0.875rem,env(safe-area-inset-top))]',
          'transition-opacity duration-300',
          !chrome && 'pointer-events-none opacity-0',
        )}
      >
        <div className="min-w-0">
          <LiveHostCluster
            onViewers={() => setShowViewers(true)}
            micOff={joined && feed.micOff && Boolean(feed.camera)}
            hostName={onAirGuest ? `${live.hostName} + ${onAirGuest.userName.split(' ')[0]}` : live.hostName}
            hostId={live.hostId}
            {...(live.hostAvatarUrl ? { hostAvatarUrl: live.hostAvatarUrl } : {})}
            viewerCount={audience}
            {...(follow === 'none'
              ? { followLabel: 'Follow', onFollow: () => void followHost() }
              : follow === 'requested'
                ? { followLabel: 'Requested' }
                : {})}
          />
        </div>
        <div className="flex shrink-0 items-center gap-2">
          {canPip && (
            <LiveIconButton label="Picture in picture" onClick={() => void togglePip()}>
              <PictureInPicture2 size={18} strokeWidth={1.75} />
            </LiveIconButton>
          )}
          {canFullscreen && (
            <LiveIconButton label={fullscreen ? 'Exit full screen' : 'Full screen'} onClick={() => void toggleFullscreen()}>
              {fullscreen ? <Minimize size={18} strokeWidth={1.75} /> : <Maximize size={18} strokeWidth={1.75} />}
            </LiveIconButton>
          )}
          <LiveIconButton label={shared ? 'Link copied' : 'Share live'} onClick={() => void share()}>
            {shared ? <Check size={19} strokeWidth={2} /> : <Send size={18} strokeWidth={1.75} />}
          </LiveIconButton>
          <LiveIconButton label="Leave live" onClick={leave}>
            <X size={20} strokeWidth={1.75} />
          </LiveIconButton>
        </div>
      </div>

      {/* ---- bottom ----------------------------------------------------------- */}
      <div
        className={cn(
          'relative z-10 mt-auto space-y-3 px-4 pb-[max(1rem,env(safe-area-inset-bottom))]',
          'transition-opacity duration-300',
          !chrome && 'pointer-events-none opacity-0',
        )}
      >
        {pin && <LivePin comment={pin} />}

        {live.goalTarget && (
          <div className="max-w-[85%] sm:max-w-sm">
            <LiveGoal title={live.goalTitle ?? ''} target={live.goalTarget} current={stats.likesCount} />
          </div>
        )}

        <LiveFilesButton count={fileCount} onOpen={() => setShowFiles(true)} />
        <div className="max-w-[85%] sm:max-w-sm">
          <LiveComments comments={comments} joins={joins} />
        </div>

        <div className="flex items-center gap-1.5">
          <div className="min-w-0 flex-1">
            <LiveComposer onSend={(body) => void sendComment(body)} onHeart={() => sendHeart()} placeholder="Add a comment" />
          </div>
          <button
            type="button"
            aria-label={asked ? 'Request sent, waiting for the host' : 'Ask to join the live'}
            onPointerDown={(event) => event.stopPropagation()}
            onClick={() => {
              if (!asked && !requesting) {
                buzz(12);
                void askToJoin();
              }
            }}
            className="focus-ring grid size-11 shrink-0 place-items-center rounded-full text-white transition-opacity duration-150 active:opacity-60"
          >
            {asked ? <Check size={22} strokeWidth={2} /> : <UserPlus size={22} strokeWidth={1.75} />}
          </button>
        </div>
        {asked && (
          <p role="status" className="text-center text-[12px] text-white/60">
            Asked to join. The host will see it.
          </p>
        )}
      </div>

      {/* ---- viewers ------------------------------------------------------------ */}
      {showViewers && (
        <Sheet
          title={fansTab ? 'Top fans' : `${audience} watching`}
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
                  {tab === 'watching' ? `Watching (${audience})` : 'Top fans'}
                </button>
              );
            })}
          </div>
          <ul className="mt-2 max-h-72 space-y-1 overflow-y-auto">
            {!fansTab &&
              watchers.length === 0 &&
              topFans.length === 0 && (
                <li className="px-1 py-4 text-center text-caption text-text-secondary">
                  Just you and the host, for now.
                </li>
              )}
            {!fansTab &&
              watchers.map((viewer) => (
                <FanRow key={viewer.userId} name={viewer.userName} />
              ))}
            {fansTab &&
              topFans.length === 0 && (
                <li className="px-1 py-4 text-center text-caption text-text-secondary">
                  No hearts yet.
                </li>
              )}
            {fansTab &&
              topFans.map((fan, index) => (
                <FanRow
                  key={fan.userId}
                  name={fan.userName}
                  count={fan.count}
                  rank={index + 1}
                  you={fan.userId === meId}
                />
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
      {showFiles && <LiveFilesSheet comments={session.comments} onClose={() => setShowFiles(false)} />}
    </div>
  );
}
