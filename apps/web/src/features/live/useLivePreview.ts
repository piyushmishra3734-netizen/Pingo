/**
 * The live camera: one hook for preview and publishing.
 *
 * Plain `getUserMedia` into a `<video>`, deliberately *not* the GL pipeline -
 * a live publishes its raw tracks to LiveKit, and a filter baked into pixels
 * would be encoded twice. The setup screen previews with this; the host screen
 * publishes the same stream.
 */

import { useCallback, useEffect, useRef, useState } from 'react';

/**
 * `audio`: no camera (a desktop without one, or the camera refused) but the
 * microphone works. Still a real live: people hear you, and a shared screen
 * can be the picture.
 */
export type LivePreviewStatus = 'starting' | 'ready' | 'audio' | 'failed' | 'headless';

export function useLivePreview(active: boolean) {
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [stream, setStream] = useState<MediaStream | undefined>();
  const [status, setStatus] = useState<LivePreviewStatus>('starting');
  const [facing, setFacing] = useState<'user' | 'environment'>('user');
  const [muted, setMuted] = useState(false);
  const [cameraOff, setCameraOff] = useState(false);
  /**
   * Testing without hardware.
   *
   * A denied permission or a device with no camera used to be a dead end.
   * Headless mode stops asking and runs the flow with no tracks - comments,
   * hearts, guests and viewers all work, only the picture is a placeholder.
   */
  const [off, setOff] = useState(false);
  /** A chosen camera and microphone (desktop picker). Empty means the default. */
  const [videoId, setVideoId] = useState<string | undefined>();
  const [audioId, setAudioId] = useState<string | undefined>();
  const [devices, setDevices] = useState<MediaDeviceInfo[]>([]);

  useEffect(() => {
    if (!active || off) return;
    let cancelled = false;
    let current: MediaStream | undefined;

    /*
     * Capture at the screen's own shape.
     *
     * A fixed 720x1280 request on a wider sensor means `object-cover` slices
     * the sides off to fill a tall screen - every face arrives zoomed in.
     * Asking for the viewport's aspect instead leaves almost nothing to crop,
     * so what you framed is what they get.
     */
    const viewportAspect =
      window.innerWidth > 0 && window.innerHeight > 0
        ? Math.min(0.75, Math.max(0.46, window.innerWidth / window.innerHeight))
        : 0.5625;

    setStatus('starting');
    navigator.mediaDevices
      .getUserMedia({
        // A live is a voice in a room: clean it the way a call app does.
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          ...(audioId ? { deviceId: { exact: audioId } } : {}),
        },
        video: {
          ...(videoId ? { deviceId: { exact: videoId } } : { facingMode: facing }),
          width: { ideal: 720 },
          aspectRatio: { ideal: viewportAspect },
          frameRate: { ideal: 30 },
        },
      })
      .then(
        (got) => ({ got, audioOnly: false }),
        // Camera and microphone are asked for together, so a missing camera
        // used to take the microphone down with it. Ask for the voice alone.
        () =>
          navigator.mediaDevices
            .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, ...(audioId ? { deviceId: { exact: audioId } } : {}) } })
            .then((got) => ({ got, audioOnly: true })),
      )
      .then(({ got, audioOnly }) => {
        if (cancelled) {
          for (const track of got.getTracks()) track.stop();
          return;
        }
        current = got;
        setStream(got);
        setStatus(audioOnly ? 'audio' : 'ready');
        // Labels are only readable once a permission is granted, so list now.
        void navigator.mediaDevices
          .enumerateDevices()
          .then((list) => {
            if (!cancelled) setDevices(list.filter((device) => device.deviceId && device.kind !== 'audiooutput'));
          })
          .catch(() => undefined);
      })
      .catch(() => {
        if (!cancelled) setStatus('failed');
      });

    return () => {
      cancelled = true;
      if (current) for (const track of current.getTracks()) track.stop();
      setStream(undefined);
    };
  }, [active, facing, off, videoId, audioId]);

  // The element paints whatever the current stream is.
  useEffect(() => {
    const element = videoRef.current;
    if (!element) return;
    element.srcObject = stream ?? null;
    if (stream) void element.play().catch(() => undefined);
  }, [stream]);

  // Mute applies to the live tracks, so it survives re-renders by construction.
  useEffect(() => {
    for (const track of stream?.getAudioTracks() ?? []) track.enabled = !muted;
  }, [stream, muted]);

  useEffect(() => {
    for (const track of stream?.getVideoTracks() ?? []) track.enabled = !cameraOff;
  }, [stream, cameraOff]);

  const flip = useCallback(() => {
    setOff(false);
    setVideoId(undefined);
    setFacing((previous) => (previous === 'user' ? 'environment' : 'user'));
  }, []);

  const goHeadless = useCallback(() => {
    setStream((previous) => {
      if (previous) for (const track of previous.getTracks()) track.stop();
      return undefined;
    });
    setOff(true);
    setStatus('headless');
  }, []);

  /** Picks a camera or microphone by id (desktop). The stream restarts on it. */
  const chooseDevice = useCallback((kind: 'videoinput' | 'audioinput', id: string) => {
    if (kind === 'videoinput') setVideoId(id);
    else setAudioId(id);
  }, []);

  return {
    videoRef,
    stream,
    status,
    facing,
    flip,
    muted,
    setMuted,
    cameraOff,
    setCameraOff,
    goHeadless,
    devices,
    videoId: videoId ?? stream?.getVideoTracks()[0]?.getSettings().deviceId,
    audioId: audioId ?? stream?.getAudioTracks()[0]?.getSettings().deviceId,
    chooseDevice,
  };
}
