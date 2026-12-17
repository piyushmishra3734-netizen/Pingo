import React, { useState } from 'react';
import type { NewsChannel } from '../types.js';

interface TvNewsCardProps {
  channel: NewsChannel;
  onSelect: (channel: NewsChannel) => void;
}

/** A live news channel: its logo as the poster, and a live badge. */
export function TvNewsCard({ channel, onSelect }: TvNewsCardProps) {
  const [broken, setBroken] = useState(false);

  return (
    <button
      type="button"
      onClick={() => onSelect(channel)}
      className="group relative flex w-full cursor-pointer flex-col text-left focus:outline-none"
    >
      <div className="relative aspect-video w-full overflow-hidden rounded-md bg-sunken ring-1 ring-white/[0.05]">
        {channel.logo && !broken ? (
          <img
            src={channel.logo}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            onError={() => setBroken(true)}
            className="h-full w-full object-contain p-3 transition-transform duration-300 group-hover:scale-[1.04]"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center p-3 text-center text-xs font-medium text-text-secondary">
            {channel.name}
          </div>
        )}
        <span className="absolute left-1.5 top-1.5 flex items-center gap-1 rounded bg-red-600 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-white">
          <span className="size-1.5 animate-pulse rounded-full bg-white" />
          Live
        </span>
      </div>
      <h3 className="mt-1.5 line-clamp-1 text-[12px] font-semibold text-ink">{channel.name}</h3>
    </button>
  );
}
