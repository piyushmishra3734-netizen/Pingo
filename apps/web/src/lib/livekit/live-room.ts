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

import { ConnectionQuality, Room, RoomEvent, Track, type Participant, type RemoteTrack } from 'livekit-client';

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
  /** The network dropped and LiveKit is trying again, or it got back. */
  onConnection?: (state: 'connected' | 'reconnecting') => void;
  /** This device's own link got weak (or recovered). */
  onQuality?: (weak: boolean) => void;
  /** Who is talking right now, by identity (this device's own included). */
  onSpeakers?: (ids: string[]) => void;
}

function bindSpeakers(room: Room, onSpeakers: ((ids: string[]) => void) | undefined): () => void {
  if (!onSpeakers) return () => undefined;
  const changed = (speakers: Participant[]) => onSpeakers(speakers.map((speaker) => speaker.identity));
  room.on(RoomEvent.ActiveSpeakersChanged, changed);
  return () => room.off(RoomEvent.ActiveSpeakersChanged, changed);
}

/** Says when this device's own connection turns poor, and when it recovers. */
function bindQuality(room: Room, onQuality: ((weak: boolean) => void) | undefined): () => void {
  if (!onQuality) return () => undefined;
  let last: boolean | undefined;
  const changed = (quality: ConnectionQuality, participant: Participant) => {
    if (participant.identity !== room.localParticipant.identity) return;
    const weak = quality === ConnectionQuality.Poor || quality === ConnectionQuality.Lost;
    if (weak !== last) {
      last = weak;
      onQuality(weak);
    }
  };
  room.on(RoomEvent.ConnectionQualityChanged, changed);
  return () => room.off(RoomEvent.ConnectionQualityChanged, changed);
}

function bindConnection(room: Room, onConnection: ((state: 'connected' | 'reconnecting') => void) | undefined): () => void {
  if (!onConnection) return () => undefined;
  const down = () => onConnection('reconnecting');
  const up = () => onConnection('connected');
  room.on(RoomEvent.Reconnecting, down);
  room.on(RoomEvent.SignalReconnecting, down);
  room.on(RoomEvent.Reconnected, up);
  return () => {
    room.off(RoomEvent.Reconnecting, down);
    room.off(RoomEvent.SignalReconnecting, down);
    room.off(RoomEvent.Reconnected, up);
  };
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
        ? { source: Track.Source.Microphone, audioBitrate: 48_000, dtx: false, red: true }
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
  const unbindConnection = bindConnection(room, events.onConnection);
  const unbindQuality = bindQuality(room, events.onQuality);
  const unbindSpeakers = bindSpeakers(room, events.onSpeakers);

  return {
    cleanup: () => {
      unbindConnection();
      unbindQuality();
      unbindSpeakers();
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
        // The voice only: a shared screen's sound keeps playing.
        if (publication.source === Track.Source.ScreenShareAudio) continue;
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
  /*
   * adaptiveStream off: it judges visibility from elements LiveKit attached
   * itself, and these screens paint raw tracks into their own <video>s, so a
   * face moving into the corner read as "hidden" and its video stopped.
   */
  const room = new Room({ adaptiveStream: false, dynacast: true });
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
  /** The host's camera and voice. */
  camera: MediaStream | undefined;
  /** Guests on air, each with their own picture and voice, by identity. */
  guests: Record<string, MediaStream>;
  /** A shared screen, with its sound when the browser sent any. */
  screen: MediaStream | undefined;
  /** The host switched their camera off (the track stays, muted). */
  cameraOff: boolean;
  /** The host muted their microphone. */
  micOff: boolean;
}

export interface LiveViewerHandlers {
  /** Whose mute state the feed reports. */
  hostId: string;
  onFeed: (feed: LiveViewerFeed) => void;
  onHostLeft: () => void;
  onDisconnected: () => void;
  /**
   * In the room, before any track: a host on mic only is still live, and the
   * screen should say so rather than wait on "Joining" forever.
   */
  onConnected?: () => void;
  onConnection?: (state: 'connected' | 'reconnecting') => void;
  onQuality?: (weak: boolean) => void;
  onSpeakers?: (ids: string[]) => void;
}

/** Subscribes to the broadcast. Viewers publish nothing. */
export async function joinLiveAsViewer(grant: LiveGrant, handlers: LiveViewerHandlers): Promise<LiveViewerRoom> {
  /*
   * adaptiveStream off: it judges visibility from elements LiveKit attached
   * itself, and these screens paint raw tracks into their own <video>s, so a
   * face moving into the corner read as "hidden" and its video stopped.
   */
  const room = new Room({ adaptiveStream: false, dynacast: true });
  const camera = new MediaStream();
  const guests = new Map<string, MediaStream>();
  const screen = new MediaStream();

  const hostState = () => {
    const host = room.remoteParticipants.get(handlers.hostId);
    const cameraPub = host?.getTrackPublication(Track.Source.Camera);
    const micPub = host?.getTrackPublication(Track.Source.Microphone);
    return { cameraOff: !cameraPub || cameraPub.isMuted, micOff: !micPub || micPub.isMuted };
  };

  /*
   * A new object only when the tracks change. A mute or a publish says
   * nothing new about the picture, and handing the <video> a new stream for
   * it reloaded the element: a flash of black, and the sound switched off.
   */
  const views = new Map<MediaStream, { key: string; view: MediaStream }>();
  const view = (source: MediaStream, needsVideo = false): MediaStream | undefined => {
    const tracks = source.getTracks();
    if (tracks.length === 0 || (needsVideo && source.getVideoTracks().length === 0)) return undefined;
    const key = tracks.map((track) => track.id).sort().join(',');
    const last = views.get(source);
    if (last?.key === key) return last.view;
    const next = new MediaStream(tracks);
    views.set(source, { key, view: next });
    return next;
  };
  const emit = () =>
    handlers.onFeed({
      camera: view(camera),
      guests: Object.fromEntries(
        [...guests].flatMap(([identity, stream]) => {
          const shown = view(stream);
          return shown ? [[identity, shown] as const] : [];
        }),
      ),
      screen: view(screen, true),
      ...hostState(),
    });

  room.on(RoomEvent.TrackSubscribed, (track: RemoteTrack, publication, participant) => {
    let into: MediaStream;
    if (isScreen(publication, participant.identity)) into = screen;
    else if (participant.identity === handlers.hostId) into = camera;
    else {
      into = guests.get(participant.identity) ?? new MediaStream();
      guests.set(participant.identity, into);
    }
    into.addTrack(track.mediaStreamTrack);
    emit();
  });
  room.on(RoomEvent.TrackUnsubscribed, (track: RemoteTrack) => {
    camera.removeTrack(track.mediaStreamTrack);
    screen.removeTrack(track.mediaStreamTrack);
    for (const [identity, stream] of guests) {
      stream.removeTrack(track.mediaStreamTrack);
      if (stream.getTracks().length === 0) guests.delete(identity);
    }
    emit();
  });
  room.on(RoomEvent.TrackMuted, emit);
  room.on(RoomEvent.TrackUnmuted, emit);
  room.on(RoomEvent.TrackPublished, emit);
  room.on(RoomEvent.TrackUnpublished, emit);
  // The host leaving is the end of the picture; a guest or a phone screen leaving is not.
  room.on(RoomEvent.ParticipantDisconnected, (participant) => {
    if (participant.identity === handlers.hostId) handlers.onHostLeft();
    else {
      guests.delete(participant.identity);
      emit();
    }
  });
  room.on(RoomEvent.Disconnected, handlers.onDisconnected);
  bindConnection(room, handlers.onConnection);
  bindQuality(room, handlers.onQuality);
  bindSpeakers(room, handlers.onSpeakers);

  await room.connect(grant.url, grant.token);
  handlers.onConnected?.();
  emit();

  return {
    leave: async () => {
      await room.disconnect();
    },
  };
}
