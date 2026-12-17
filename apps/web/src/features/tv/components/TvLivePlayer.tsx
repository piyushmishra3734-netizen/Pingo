import React, { useEffect, useRef, useState } from 'react';
import Hls from 'hls.js';
import { X } from 'lucide-react';

interface TvLivePlayerProps {
  src: string;
  title: string;
  poster?: string | null;
  onClose: () => void;
}

/** A live channel or match: one HLS URL, no probing, no source list. */
export function TvLivePlayer({ src, title, poster, onClose }: TvLivePlayerProps) {
  const videoRef = useRef<HTMLVideoElement>(null);
  const [error, setError] = useState(false);

  useEffect(() => {
    const video = videoRef.current;
    if (!video) return;
    setError(false);

    let hls: Hls | null = null;
    if (Hls.isSupported()) {
      hls = new Hls({ enableWorker: true });
      hls.loadSource(src);
      hls.attachMedia(video);
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) setError(true);
      });
    } else if (video.canPlayType('application/vnd.apple.mpegurl')) {
      video.src = src;
    } else {
      setError(true);
    }

    void video.play().catch(() => undefined);
    return () => {
      hls?.destroy();
    };
  }, [src]);

  return (
    <div className="fixed inset-0 z-[230] flex flex-col bg-black">
      <div className="flex items-center justify-between gap-3 px-4 py-3">
        <h2 className="truncate text-sm font-semibold text-white">{title}</h2>
        <button
          type="button"
          onClick={onClose}
          aria-label="Close"
          className="grid size-9 shrink-0 place-items-center rounded-full bg-white/10 text-white transition hover:bg-white/20"
        >
          <X className="size-5" />
        </button>
      </div>
      <div className="relative min-h-0 flex-1">
        <video
          ref={videoRef}
          poster={poster ?? undefined}
          controls
          autoPlay
          playsInline
          className="h-full w-full bg-black"
        />
        {error && (
          <div className="absolute inset-0 flex items-center justify-center bg-black/80 px-6 text-center text-sm text-white">
            This channel is not answering right now.
          </div>
        )}
      </div>
    </div>
  );
}
