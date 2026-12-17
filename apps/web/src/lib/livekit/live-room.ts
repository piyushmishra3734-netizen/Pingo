/**
 * The LiveKit half of a live stream.
 *
 * One room, three seats: the host publishes, an approved guest publishes, and
 * the audience subscribes. The token decides the seat - see
 * `supabase/functions/live-token` - so joining as the wrong role fails at
 * `connect`, not halfway through the broadcast.
 *
 * Imported dynamically by the live screens so `livekit-client` stays off the
 * startup path - same reason the call room is.
 */

import { Room, RoomEvent, Track, type RemoteTrack } from 'livekit-client';

export interface LiveGrant {
  url: string;
  token: string;
}

export interface LiveHostRoom {
  setMicrophoneEnabled: (enabled: boolean) => void;
  setCameraEnabled: (enabled: boolean) => void;
  /**
   * Swaps in a new camera/mic stream (a flipped camera is a new stream).
   * The publications stay; only their tracks change, so viewers never drop.
   */
  replaceStream: (stream: MediaStream) => Promise<void>;
  /** Desktop: the browser's own picker. Resolves with what is now on air. */
  startScreenShare: (onEnded: () => void) => Promise<MediaStream>;
  stopScreenShare: () => Promise<void>;
  viewerCount: () => number;
  onViewersChanged: (handler: (count: number) => void) => void;
  leave: () => Promise<void>;
}

export interface LiveRoomEvents {
  /** A second publisher arrived (guest on the host's screen, host on guest's). */
  onCoStream: (userId: string, stream: MediaStream) => void;
  onCoGone: (userId: string) => void;
  onDisconnected: () => void;
  /** A shared screen came on (or changed). Kept apart from faces. */
  onScreen?: (stream: MediaStream | undefined) => void;
}

/** The native Android share joins as `<user>#screen`; see native-screen.ts. */
const SCREEN_SUFFIX = '#screen';

function isScreen(publication: { source?: Track.Source } | undefined, identity: string): boolean {
  return identity.endsWith(SCREEN_SUFFIX) || publication?.source === Track.Source.ScreenShare || publication?.source === Track.Source.ScreenShareAudio;
}

async function publishLocal(room: Room, stream: MediaStream): Promise<void> {
  for (const track of stream.getTracks()) {
    await room.localParticipant.publishTrack(track, {
      ...(track.kind === 'audio'
        ? { audioBitrate: 48_000, dtx: false, red: true }
        : {
            source: Track.Source.Camera,
            videoEncoding: { maxBitrate: 1_700_000, maxFramerate: 30 },
          }),
    });
  }
}

/**
 * Binds remote publishers to per-person streams.
 *
 * One MediaStream per identity, grown as tracks arrive - audio and video land
 * separately and in either order, so a stream per track would show half a
 * person twice.
 */
function bindCoStreams(
  room: Room,
  events: LiveRoomEvents,
): { cleanup: () => void } {
  const streams = new Map<string, MediaStream>();
  const screen = new MediaStream();

  const emitScreen = () => events.onScreen?.(screen.getVideoTracks().length > 0 ? new MediaStream(screen.getTracks()) : undefined);

  const onSubscribed = (track: RemoteTrack, publication: { source?: Track.Source }, participant: { identity: string }) => {
    if (isScreen(publication, participant.identity)) {
      screen.addTrack(track.mediaStreamTrack);
      emitScreen();
      return;
    }
    const stream = streams.get(participant.identity) ?? new MediaStream();
    stream.addTrack(track.mediaStreamTrack);
    streams.set(participant.identity, stream);
    events.onCoStream(participant.identity, stream);
  };
  const onUnsubscribed = (track: RemoteTrack) => {
    if (screen.getTracks().includes(track.mediaStreamTrack)) {
      screen.removeTrack(track.mediaStreamTrack);
      emitScreen();
      return;
    }
    for (const [identity, stream] of streams) {
      if (!stream.getTracks().includes(track.mediaStreamTrack)) continue;
      stream.removeTrack(track.mediaStreamTrack);
      if (stream.getTracks().length === 0) {
        streams.delete(identity);
        events.onCoGone(identity);
      } else {
        events.onCoStream(identity, stream);
      }
    }
  };
  const onLeft = (participant: { identity: string }) => {
    if (participant.identity.endsWith(SCREEN_SUFFIX)) return;
    if (streams.delete(participant.identity)) events.onCoGone(participant.identity);
  };
  const onGone = () => events.onDisconnected();

  room.on(RoomEvent.TrackSubscribed, onSubscribed);
  room.on(RoomEvent.TrackUnsubscribed, onUnsubscribed);
  room.on(RoomEvent.ParticipantDisconnected, onLeft);
  room.on(RoomEvent.Disconnected, onGone);

  return {
    cleanup: () => {
      room.off(RoomEvent.TrackSubscribed, onSubscribed);
      room.off(RoomEvent.TrackUnsubscribed, onUnsubscribed);
      room.off(RoomEvent.ParticipantDisconnected, onLeft);
      room.off(RoomEvent.Disconnected, onGone);
    },
  };
}

/**
 * Puts a new stream's tracks into the existing publications.
 *
 * Flipping the camera ends the old tracks; without this the room kept
 * publishing a dead track and every viewer froze on the last frame.
 */
async function replaceLocal(room: Room, stream: MediaStream): Promise<void> {
  const local = room.localParticipant;
  for (const track of stream.getTracks()) {
    const publications = track.kind === 'audio' ? local.audioTrackPublications : local.videoTrackPublications;
    const current = [...publications.values()].find(
      (publication) => publication.source !== Track.Source.ScreenShare && publication.source !== Track.Source.ScreenShareAudio,
    );
    if (current?.track?.mediaStreamTrack === track) continue;
    if (current?.track) {
      await current.track.replaceTrack(track, { userProvidedTrack: true });
    } else {
      await publishLocal(room, new MediaStream([track]));
    }
  }
}

/** Publishes the host's camera + microphone into `live_<id>`. */
export async function joinLiveAsHost(
  grant: LiveGrant,
  stream: MediaStream,
  events: LiveRoomEvents,
): Promise<LiveHostRoom> {
  const room = new Room({ adaptiveStream: false, dynacast: true });
  let viewersHandler: ((count: number) => void) | undefined;

  const emitViewers = () => {
    viewersHandler?.(room.remoteParticipants.size);
  };

  room.on(RoomEvent.ParticipantConnected, emitViewers);
  room.on(RoomEvent.ParticipantDisconnected, emitViewers);

  const bound = bindCoStreams(room, events);
  await room.connect(grant.url, grant.token);
  await publishLocal(room, stream);

  let screenTracks: MediaStreamTrack[] = [];

  const stopScreen = async () => {
    const tracks = screenTracks;
    screenTracks = [];
    for (const track of tracks) {
      await room.localParticipant.unpublishTrack(track).catch(() => undefined);
      track.stop();
    }
  };

  return {
    async replaceStream(next: MediaStream) {
      await replaceLocal(room, next);
    },
    async startScreenShare(onEnded: () => void) {
      await stopScreen();
      /*
       * Whole screen, a window or a tab: naming none of them keeps all three in
       * Chrome's picker. Audio is offered where the browser can (a tab, or the
       * whole screen on Windows), and simply absent elsewhere.
       */
      const captured = await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: { ideal: 30, max: 30 } },
        audio: true,
      });
      screenTracks = captured.getTracks();
      for (const track of screenTracks) {
        if (track.kind === 'video') {
          track.contentHint = 'detail';
          track.addEventListener('ended', () => {
            void stopScreen().then(onEnded);
          });
          await room.localParticipant.publishTrack(track, {
            source: Track.Source.ScreenShare,
            videoEncoding: { maxBitrate: 2_500_000, maxFramerate: 30 },
          });
        } else {
          await room.localParticipant.publishTrack(track, { source: Track.Source.ScreenShareAudio });
        }
      }
      return captured;
    },
    stopScreenShare: stopScreen,
    setMicrophoneEnabled(enabled: boolean) {
      for (const publication of room.localParticipant.audioTrackPublications.values()) {
        if (enabled) void publication.track?.unmute();
        else void publication.track?.mute();
      }
    },
    setCameraEnabled(enabled: boolean) {
      for (const publication of room.localParticipant.videoTrackPublications.values()) {
        if (publication.source === Track.Source.ScreenShare) continue;
        if (enabled) void publication.track?.unmute();
        else void publication.track?.mute();
      }
    },
    viewerCount: () => room.remoteParticipants.size,
    onViewersChanged: (handler) => {
      viewersHandler = handler;
      handler(room.remoteParticipants.size);
    },
    leave: async () => {
      await stopScreen();
      bound.cleanup();
      await room.disconnect();
    },
  };
}

export interface LiveGuestRoom {
  replaceStream: (stream: MediaStream) => Promise<void>;
  leave: () => Promise<void>;
}

/** A co-host: publishes like the host, watches the host's picture. */
export async function joinLiveAsGuest(
  grant: LiveGrant,
  stream: MediaStream,
  events: LiveRoomEvents,
): Promise<LiveGuestRoom> {
  const room = new Room({ adaptiveStream: true, dynacast: true });
  const bound = bindCoStreams(room, events);
  await room.connect(grant.url, grant.token);
  await publishLocal(room, stream);
  return {
    replaceStream: (next) => replaceLocal(room, next),
    leave: async () => {
      bound.cleanup();
      await room.disconnect();
    },
  };
}

export interface LiveViewerRoom {
  leave: () => Promise<void>;
}

export interface LiveViewerFeed {
  /** The faces and voices: host camera + mic, and a guest's when on air. */
  camera: MediaStream | undefined;
  /** A shared screen, with its sound when the browser sent any. */
  screen: MediaStream | undefined;
}

/**
 * Subscribes to the broadcast. Viewers publish nothing.
 *
 * `onConnected` fires as soon as the room is joined, before any track: a host
 * on mic only (no camera) is still live, and the screen should say so rather
 * than wait on "Joining" forever.
 */
export async function joinLiveAsViewer(
  grant: LiveGrant,
  onFeed: (feed: LiveViewerFeed) => void,
  onHostLeft: () => void,
  onDisconnected: () => void,
  onConnected?: () => void,
): Promise<LiveViewerRoom> {
  const room = new Room({ adaptiveStream: true, dynacast: true });
  const camera = new MediaStream();
  const screen = new MediaStream();

  // A fresh object per change: React only paints what changes identity.
  const emit = () =>
    onFeed({
      camera: camera.getTracks().length > 0 ? new MediaStream(camera.getTracks()) : undefined,
      screen: screen.getVideoTracks().length > 0 ? new MediaStream(screen.getTracks()) : undefined,
    });

  room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, publication, participant) => {
    (isScreen(publication, participant.identity) ? screen : camera).addTrack(track.mediaStreamTrack);
    emit();
  });
  room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
    camera.removeTrack(track.mediaStreamTrack);
    screen.removeTrack(track.mediaStreamTrack);
    emit();
  });
  room.on(RoomEvent.ParticipantDisconnected, () => {
    const people = [...room.remoteParticipants.values()].filter((p) => !p.identity.endsWith(SCREEN_SUFFIX));
    if (people.length === 0) onHostLeft();
  });
  room.on(RoomEvent.Disconnected, onDisconnected);

  await room.connect(grant.url, grant.token);
  onConnected?.();

  return {
    leave: async () => {
      await room.disconnect();
    },
  };
}
