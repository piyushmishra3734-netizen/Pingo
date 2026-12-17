/**
 * The LiveKit half of a meeting (`meet_<id>`).
 *
 * Unlike a live, everybody here is a participant: each one publishes a camera
 * and a microphone (either may be off), anyone may share a screen, and the room
 * reports people rather than "the host and the rest". Small signals that need
 * no database row (a reaction, "please unmute") travel as data messages.
 *
 * Paints raw tracks into the screen's own <video>s, so adaptiveStream is off
 * (it judges visibility from elements it attached itself); see live-room.ts.
 */

import { ConnectionQuality, Room, RoomEvent, Track, type Participant, type RemoteTrack } from 'livekit-client';

export interface MeetGrant {
  url: string;
  token: string;
}

/** One person in the room, as the screen draws them. */
export interface MeetPeer {
  id: string;
  /** Camera and microphone. */
  stream: MediaStream | undefined;
  /** Their shared screen, if any (a desktop share, or a phone's `#screen`). */
  screen: MediaStream | undefined;
  micOff: boolean;
  cameraOff: boolean;
}

export type MeetSignal =
  | { type: 'reaction'; emoji: string }
  | { type: 'mute'; to: 'all' | string }
  | { type: 'ask-unmute'; to: string };

export interface MeetRoomEvents {
  onPeers: (peers: MeetPeer[]) => void;
  onSpeakers?: (ids: string[]) => void;
  onConnection?: (state: 'connected' | 'reconnecting') => void;
  onQuality?: (weak: boolean) => void;
  onSignal?: (from: string, signal: MeetSignal) => void;
  onDisconnected: () => void;
}

export interface MeetRoom {
  setMicrophoneEnabled: (on: boolean) => void;
  setCameraEnabled: (on: boolean) => void;
  replaceStream: (stream: MediaStream) => Promise<void>;
  startScreenShare: (onEnded: () => void) => Promise<MediaStream>;
  stopScreenShare: () => Promise<void>;
  send: (signal: MeetSignal) => void;
  leave: () => Promise<void>;
}

const SCREEN_SUFFIX = '#screen';
const SCREEN_SOURCES = new Set([Track.Source.ScreenShare, Track.Source.ScreenShareAudio]);

export async function joinMeeting(grant: MeetGrant, stream: MediaStream | undefined, events: MeetRoomEvents): Promise<MeetRoom> {
  const room = new Room({ adaptiveStream: false, dynacast: true });

  /*
   * Streams per person, rebuilt only when their tracks change: handing a
   * <video> a new object for a mute reloads it (black flash, sound off).
   */
  const views = new Map<string, { key: string; view: MediaStream }>();
  const view = (slot: string, tracks: MediaStreamTrack[], needsVideo = false): MediaStream | undefined => {
    if (tracks.length === 0 || (needsVideo && !tracks.some((track) => track.kind === 'video'))) {
      views.delete(slot);
      return undefined;
    }
    const key = tracks.map((track) => track.id).sort().join(',');
    const last = views.get(slot);
    if (last?.key === key) return last.view;
    const next = new MediaStream(tracks);
    views.set(slot, { key, view: next });
    return next;
  };

  const emit = () => {
    const byPerson = new Map<string, { face: MediaStreamTrack[]; screen: MediaStreamTrack[]; micOff: boolean; cameraOff: boolean }>();
    for (const participant of room.remoteParticipants.values()) {
      const isScreenSeat = participant.identity.endsWith(SCREEN_SUFFIX);
      const id = isScreenSeat ? participant.identity.slice(0, -SCREEN_SUFFIX.length) : participant.identity;
      const entry = byPerson.get(id) ?? { face: [], screen: [], micOff: true, cameraOff: true };
      for (const publication of participant.trackPublications.values()) {
        const track = publication.track?.mediaStreamTrack;
        if (isScreenSeat || SCREEN_SOURCES.has(publication.source)) {
          if (track && publication.isSubscribed) entry.screen.push(track);
          continue;
        }
        if (publication.source === Track.Source.Microphone) entry.micOff = publication.isMuted;
        if (publication.source === Track.Source.Camera) entry.cameraOff = publication.isMuted;
        if (track && publication.isSubscribed) entry.face.push(track);
      }
      byPerson.set(id, entry);
    }
    events.onPeers(
      [...byPerson].map(([id, entry]) => ({
        id,
        stream: view(`${id}:face`, entry.face),
        screen: view(`${id}:screen`, entry.screen, true),
        micOff: entry.micOff,
        cameraOff: entry.cameraOff,
      })),
    );
  };

  for (const event of [
    RoomEvent.TrackSubscribed,
    RoomEvent.TrackUnsubscribed,
    RoomEvent.TrackMuted,
    RoomEvent.TrackUnmuted,
    RoomEvent.TrackPublished,
    RoomEvent.TrackUnpublished,
    RoomEvent.ParticipantConnected,
    RoomEvent.ParticipantDisconnected,
  ] as const) {
    room.on(event, emit);
  }
  room.on(RoomEvent.ActiveSpeakersChanged, (speakers: Participant[]) =>
    events.onSpeakers?.(speakers.map((speaker) => speaker.identity.replace(SCREEN_SUFFIX, ''))),
  );
  room.on(RoomEvent.Reconnecting, () => events.onConnection?.('reconnecting'));
  room.on(RoomEvent.SignalReconnecting, () => events.onConnection?.('reconnecting'));
  room.on(RoomEvent.Reconnected, () => events.onConnection?.('connected'));
  room.on(RoomEvent.ConnectionQualityChanged, (quality: ConnectionQuality, participant: Participant) => {
    if (participant.identity === room.localParticipant.identity) {
      events.onQuality?.(quality === ConnectionQuality.Poor || quality === ConnectionQuality.Lost);
    }
  });
  room.on(RoomEvent.DataReceived, (payload: Uint8Array, participant?: { identity: string }) => {
    if (!participant) return;
    try {
      const signal = JSON.parse(new TextDecoder().decode(payload)) as MeetSignal;
      if (signal && typeof signal === 'object' && 'type' in signal) events.onSignal?.(participant.identity, signal);
    } catch {
      // Not ours: ignore.
    }
  });
  room.on(RoomEvent.Disconnected, events.onDisconnected);

  await room.connect(grant.url, grant.token);

  const local = room.localParticipant;
  if (stream) {
    for (const track of stream.getTracks()) {
      await local.publishTrack(track, {
        ...(track.kind === 'audio'
          ? { source: Track.Source.Microphone, audioBitrate: 48_000, dtx: true, red: true }
          : { source: Track.Source.Camera, simulcast: true, videoEncoding: { maxBitrate: 1_200_000, maxFramerate: 30 } }),
      });
    }
  }
  emit();

  let screenTracks: MediaStreamTrack[] = [];
  const stopScreen = async () => {
    const tracks = screenTracks;
    screenTracks = [];
    for (const track of tracks) {
      await local.unpublishTrack(track).catch(() => undefined);
      track.stop();
    }
  };

  const muteSource = (source: Track.Source, on: boolean) => {
    const publication = local.getTrackPublication(source);
    if (!publication?.track) return;
    void (on ? publication.track.unmute() : publication.track.mute());
  };

  return {
    setMicrophoneEnabled: (on) => muteSource(Track.Source.Microphone, on),
    setCameraEnabled: (on) => muteSource(Track.Source.Camera, on),
    async replaceStream(next) {
      for (const track of next.getTracks()) {
        const source = track.kind === 'audio' ? Track.Source.Microphone : Track.Source.Camera;
        const publication = local.getTrackPublication(source);
        if (publication?.track?.mediaStreamTrack === track) continue;
        if (publication?.track) await publication.track.replaceTrack(track, { userProvidedTrack: true });
        else await local.publishTrack(track, { source });
      }
    },
    async startScreenShare(onEnded) {
      await stopScreen();
      const captured = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: { ideal: 30, max: 30 } }, audio: true });
      screenTracks = captured.getTracks();
      for (const track of screenTracks) {
        if (track.kind === 'video') {
          track.contentHint = 'detail';
          track.addEventListener('ended', () => void stopScreen().then(onEnded));
          await local.publishTrack(track, { source: Track.Source.ScreenShare, videoEncoding: { maxBitrate: 2_500_000, maxFramerate: 30 } });
        } else {
          await local.publishTrack(track, { source: Track.Source.ScreenShareAudio });
        }
      }
      return captured;
    },
    stopScreenShare: stopScreen,
    send(signal) {
      void local.publishData(new TextEncoder().encode(JSON.stringify(signal)), { reliable: true }).catch(() => undefined);
    },
    async leave() {
      await stopScreen();
      await room.disconnect();
    },
  };
}
