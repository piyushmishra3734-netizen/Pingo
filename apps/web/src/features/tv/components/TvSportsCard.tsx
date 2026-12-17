import React, { useState } from 'react';
import type { SportsEvent } from '../types.js';
import { isEventActive } from '../api/sports.js';

interface TvSportsCardProps {
  event: SportsEvent;
  onSelect: (event: SportsEvent) => void;
}

/** A live or upcoming match: teams, badges, and the time it starts. */
export function TvSportsCard({ event, onSelect }: TvSportsCardProps) {
  const [broken, setBroken] = useState(false);
  const active = isEventActive(event);
  const start = new Date(event.start);
  const time = Number.isNaN(start.getTime())
    ? ''
    : start.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  return (
    <button
      type="button"
      onClick={() => onSelect(event)}
      className="group relative flex w-full cursor-pointer flex-col text-left focus:outline-none"
    >
      <div className="relative aspect-video w-full overflow-hidden rounded-md bg-sunken ring-1 ring-white/[0.05]">
        {event.thumb && !broken ? (
          <img
            src={event.thumb}
            alt=""
            loading="lazy"
            decoding="async"
            draggable={false}
            onError={() => setBroken(true)}
            className="h-full w-full object-cover transition-transform duration-300 group-hover:scale-[1.04]"
          />
        ) : (
          <div className="flex h-full w-full items-center justify-center gap-3 p-3">
            {event.homeBadge && <img src={event.homeBadge} alt="" className="size-10 object-contain" />}
            <span className="text-[10px] font-bold text-text-secondary">VS</span>
            {event.awayBadge && <img src={event.awayBadge} alt="" className="size-10 object-contain" />}
          </div>
        )}
        {active && (
          <span className="absolute left-1.5 top-1.5 flex items-center gap-1 rounded bg-red-600 px-1.5 py-0.5 text-[9px] font-bold uppercase tracking-wide text-white">
            <span className="size-1.5 animate-pulse rounded-full bg-white" />
            Live
          </span>
        )}
        {!active && time && (
          <span className="absolute right-1.5 top-1.5 rounded bg-black/70 px-1.5 py-0.5 text-[9px] font-bold text-white">
            {time}
          </span>
        )}
      </div>
      <h3 className="mt-1.5 line-clamp-1 text-[12px] font-semibold text-ink">{event.title}</h3>
      <p className="line-clamp-1 text-[10px] text-text-secondary">
        {event.league}
        {time ? ` · ${time}` : ''}
      </p>
    </button>
  );
}
