/**
 * The picture of a live, for every seat: one to four people, and a screen.
 *
 * - People only: a grid. One fills the screen; two split it (stacked on a
 *   phone, side by side on a wide screen); three or four make a 2 x 2.
 * - A screen shared: the screen fills the space whole, the people ride in a
 *   column of small tiles on the right. Tap a tile and the people take the
 *   space with the screen in the corner; tap the screen to go back.
 * - Whoever is talking gets a quiet green edge, the way meeting apps do.
 */

import { Avatar, cn } from '@pingo/ui';
import { MicOff, X } from 'lucide-react';
import { useEffect, useState } from 'react';

import { RemoteVideo } from './LiveWidgets.js';

export interface LiveTile {
  /** LiveKit identity (the user id). */
  id: string;
  name: string;
  avatarUrl?: string;
  /** The picture element: a remote stream's video, or the host's own preview. */
  node?: React.ReactNode;
  /** Whether `node` shows a picture right now (camera on and arriving). */
  video: boolean;
  /** One quiet line under the still face. */
  note?: string;
  muted?: boolean;
  /** Host only: take this person off the stage. */
  onRemove?: () => void;
}

export function remoteTile(stream: MediaStream | undefined, tile: Omit<LiveTile, 'node' | 'video'> & { cameraOff?: boolean }): LiveTile {
  const { cameraOff, ...rest } = tile;
  return {
    ...rest,
    ...(stream ? { node: <RemoteVideo stream={stream} label={`${tile.name}'s camera`} compact /> } : {}),
    video: !cameraOff && Boolean(stream?.getVideoTracks().length),
  };
}

function useWide(): boolean {
  const query = '(min-aspect-ratio: 1/1)';
  const [wide, setWide] = useState(() => typeof matchMedia === 'function' && matchMedia(query).matches);
  useEffect(() => {
    const list = matchMedia(query);
    const sync = () => setWide(list.matches);
    list.addEventListener('change', sync);
    return () => list.removeEventListener('change', sync);
  }, []);
  return wide;
}

function Tile({ tile, speaking, small, label }: { tile: LiveTile; speaking: boolean; small?: boolean; label?: boolean }) {
  return (
    <div className="relative size-full overflow-hidden bg-neutral-950">
      {tile.node && <div className={cn('absolute inset-0', !tile.video && 'invisible')}>{tile.node}</div>}
      {!tile.video && (
        <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 px-4 text-center">
          <Avatar name={tile.name} id={tile.id} {...(tile.avatarUrl ? { src: tile.avatarUrl } : {})} size={small ? 'md' : 'lg'} />
          {!small && <p className="text-[15px] font-semibold text-white">{tile.name}</p>}
          {!small && tile.note && <p className="text-[13px] text-white/55">{tile.note}</p>}
        </div>
      )}
      {label && (
        <span className="absolute bottom-2.5 left-3 flex max-w-[80%] items-center gap-1.5 truncate text-[13px] font-semibold text-white [text-shadow:0_1px_6px_rgba(0,0,0,0.6)]">
          {tile.muted && <MicOff size={13} strokeWidth={2} aria-label="Muted" />}
          {tile.name}
        </span>
      )}
      {tile.onRemove && !small && (
        <button
          type="button"
          aria-label={`Take ${tile.name} off the live`}
          onClick={tile.onRemove}
          onPointerDown={(event) => event.stopPropagation()}
          className="focus-ring absolute top-2.5 right-2.5 grid size-8 place-items-center rounded-full bg-black/40 text-white transition-opacity duration-150 active:opacity-60"
        >
          <X size={16} strokeWidth={2} />
        </button>
      )}
      <span
        aria-hidden
        className={cn('pointer-events-none absolute inset-0 ring-2 ring-online ring-inset transition-opacity duration-200', speaking ? 'opacity-100' : 'opacity-0')}
      />
    </div>
  );
}

export function LiveRoomView({
  tiles,
  screen,
  screenOwner,
  speaking = [],
  chrome,
  swapped = false,
  onSwap,
  waiting,
}: {
  tiles: LiveTile[];
  screen?: MediaStream | undefined;
  /** Whose screen it is, for its label. */
  screenOwner?: string;
  speaking?: string[];
  /** Controls showing: corner tiles step below the top bar. */
  chrome?: boolean;
  /** People big, screen in the corner. */
  swapped?: boolean;
  onSwap?: () => void;
  /** Still joining: the single still face says so. */
  waiting?: boolean;
}) {
  const wide = useWide();
  const talking = new Set(speaking);
  const many = tiles.length > 1;

  /*
   * More than one face: the grid sits between the top bar and the comment box,
   * so nobody's name (or the host's remove button) ends up under the controls.
   */
  const grid = (
    <div
      className={cn(
        'grid size-full gap-[2px] bg-black',
        many && 'pt-[calc(max(0.875rem,env(safe-area-inset-top))+3.25rem)] pb-[calc(max(1rem,env(safe-area-inset-bottom))+4rem)]',
        tiles.length === 2 && (wide ? 'grid-cols-2' : 'grid-rows-2'),
        tiles.length >= 3 && 'grid-cols-2 grid-rows-2',
      )}
    >
      {tiles.map((tile, index) => (
        <div key={tile.id} className={cn('relative min-h-0 min-w-0', tiles.length === 3 && index === 0 && !wide && 'col-span-2')}>
          <Tile tile={tile} speaking={many && talking.has(tile.id)} label={many} />
        </div>
      ))}
    </div>
  );

  const cornerTop = chrome ? 'top-[calc(max(0.875rem,env(safe-area-inset-top))+3.75rem)]' : 'top-[max(0.875rem,env(safe-area-inset-top))]';

  return (
    <div className="absolute inset-0 bg-black">
      {screen ? (
        swapped ? (
          <>
            {grid}
            <button
              type="button"
              aria-label="Show the screen big"
              onClick={onSwap}
              onPointerDown={(event) => event.stopPropagation()}
              className={cn('absolute right-4 z-[5] aspect-video w-[150px] overflow-hidden rounded-xl bg-black shadow-[0_8px_24px_rgba(0,0,0,0.45)] ring-1 ring-white/10 transition-[top] duration-300 sm:w-[220px]', cornerTop)}
            >
              <RemoteVideo stream={screen} label={`${screenOwner ?? 'Host'}'s screen`} fit="contain" compact />
            </button>
          </>
        ) : (
          <>
            <RemoteVideo stream={screen} label={`${screenOwner ?? 'Host'}'s screen`} fit="contain" />
            <div className={cn('absolute right-4 z-[5] flex flex-col gap-2 transition-[top] duration-300', cornerTop)}>
              {tiles.slice(0, 4).map((tile) => (
                <button
                  key={tile.id}
                  type="button"
                  aria-label={`Show ${tile.name} big`}
                  onClick={onSwap}
                  onPointerDown={(event) => event.stopPropagation()}
                  className="relative aspect-[3/4] w-[84px] overflow-hidden rounded-xl shadow-[0_8px_24px_rgba(0,0,0,0.45)] ring-1 ring-white/10 sm:w-[120px]"
                >
                  <Tile tile={tile} speaking={talking.has(tile.id)} small />
                </button>
              ))}
            </div>
          </>
        )
      ) : tiles.length === 1 && (waiting || !tiles[0]!.video) ? (
        <div className="relative size-full">
          {tiles[0]!.node && <div className="invisible absolute inset-0">{tiles[0]!.node}</div>}
          <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-8 text-center">
            <Avatar name={tiles[0]!.name} id={tiles[0]!.id} {...(tiles[0]!.avatarUrl ? { src: tiles[0]!.avatarUrl } : {})} size="lg" />
            <p className="text-[15px] font-semibold text-white">{tiles[0]!.name}</p>
            {waiting ? (
              <p className="flex items-center gap-2 text-[13px] text-white/55">
                <span className="size-1.5 animate-pulse rounded-full bg-white/60" aria-hidden />
                Joining
              </p>
            ) : (
              tiles[0]!.note && <p className="text-[13px] text-white/55">{tiles[0]!.note}</p>
            )}
          </div>
        </div>
      ) : (
        grid
      )}
      <div className="pointer-events-none absolute inset-x-0 top-0 h-32 bg-gradient-to-b from-black/55 to-transparent" />
      <div className="pointer-events-none absolute inset-x-0 bottom-0 h-80 bg-gradient-to-t from-black/70 via-black/25 to-transparent" />
    </div>
  );
}
