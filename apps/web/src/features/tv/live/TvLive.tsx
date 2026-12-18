/**
 * Live TV inside PINGO TV: news and sports channels, by country.
 *
 * - `TvLiveRail`     one row of channel cards (Hotstar's live row: the picture
 *                    right now where YouTube gives one, else the channel's logo)
 * - `TvFixturesRail` today's and tomorrow's cricket and football, with badges
 * - `TvLiveTab`      the Live tab: News or Sports, then India, Pakistan and the
 *                    rest of the world, a row each
 * - `TvLivePlayer`   the channel playing, with the rest of its country below to
 *                    flip through
 */

import { cn } from '@pingo/ui';
import { ArrowLeft, ChevronLeft, ChevronRight, Radio, Tv } from 'lucide-react';
import React, { useEffect, useMemo, useRef, useState } from 'react';

import { byCountry, countryName, liveThumb, loadFixtures, loadLiveTv, nowLine, type Fixture, type LiveChannel, type LiveTvData } from './live-tv.js';

const TvHlsPlayer = React.lazy(() => import('../components/TvHlsPlayer.js').then((module) => ({ default: module.TvHlsPlayer })));

export function useLiveTv(active = true): LiveTvData | undefined {
  const [data, setData] = useState<LiveTvData>();
  useEffect(() => {
    if (!active) return;
    let on = true;
    void loadLiveTv().then((loaded) => on && setData(loaded));
    return () => {
      on = false;
    };
  }, [active]);
  return data;
}

function LiveTag({ className }: { className?: string }) {
  return <span className={cn('rounded-[4px] bg-danger px-1.5 py-[3px] text-[10px] leading-none font-bold tracking-[0.06em] text-white', className)}>LIVE</span>;
}

/** The picture: a live frame, or the logo on a quiet ground. */
function ChannelArt({ channel, big }: { channel: LiveChannel; big?: boolean }) {
  const [frameBroken, setFrameBroken] = useState(false);
  const [logoBroken, setLogoBroken] = useState(false);
  const frame = !frameBroken ? liveThumb(channel) : undefined;
  if (frame) {
    return <img src={frame} alt="" loading="lazy" decoding="async" draggable={false} onLoad={(event) => event.currentTarget.setAttribute('data-loaded', '')} onError={() => setFrameBroken(true)} className="tvm-img size-full object-cover group-hover:scale-[1.04]" />;
  }
  return (
    <div className="flex size-full items-center justify-center bg-[radial-gradient(120%_100%_at_50%_0%,#23252d_0%,#121318_70%)]">
      {channel.logo && !logoBroken ? (
        <img src={channel.logo} alt="" loading="lazy" decoding="async" draggable={false} onError={() => setLogoBroken(true)} className={cn('max-h-[52%] max-w-[62%] object-contain drop-shadow-[0_2px_10px_rgba(0,0,0,0.5)]', big && 'max-h-[40%]')} />
      ) : (
        <span className="px-3 text-center text-[15px] font-semibold text-white/80">{channel.name}</span>
      )}
    </div>
  );
}

function ChannelCard({ channel, onOpen, active }: { channel: LiveChannel; onOpen: (channel: LiveChannel) => void; active?: boolean }) {
  const now = nowLine(channel);
  return (
    <button type="button" onClick={() => onOpen(channel)} aria-label={`${channel.name}, live`} className="group flex w-full flex-col text-left focus:outline-none">
      <div className={cn('tvm-card relative aspect-video w-full overflow-hidden rounded-md bg-[#15161b] ring-1 ring-white/[0.06] group-focus-visible:ring-2 group-focus-visible:ring-white', active && 'ring-2 ring-white')}>
        <ChannelArt channel={channel} />
        <div aria-hidden className="absolute inset-x-0 bottom-0 h-1/2 bg-gradient-to-t from-black/70 to-transparent" />
        <LiveTag className="absolute top-2 left-2" />
        {channel.logo && liveThumb(channel) && (
          <img src={channel.logo} alt="" loading="lazy" className="absolute right-2 bottom-2 h-6 max-w-[40%] object-contain drop-shadow-[0_1px_4px_rgba(0,0,0,0.7)]" onError={(event) => (event.currentTarget.style.display = 'none')} />
        )}
      </div>
      <span className="mt-2 truncate text-[13px] font-semibold text-white/90 md:text-sm">{channel.name}</span>
      <span className="mt-0.5 truncate text-[12px] text-white/45">{now ?? countryName(channel.country)}</span>
    </button>
  );
}

function Rail({ title, sub, children, count, onAll }: { title: string; sub?: string; children: React.ReactNode; count: number; onAll?: () => void }) {
  const scroller = useRef<HTMLDivElement>(null);
  if (count === 0) return null;
  const scroll = (dir: -1 | 1) => scroller.current?.scrollBy({ left: dir * scroller.current.clientWidth * 0.85, behavior: 'smooth' });
  return (
    <section aria-label={title} className="tvm-rail group/rail relative mt-7">
      <div className="mb-2 flex items-end justify-between gap-3 px-4 md:px-10">
        <div className="min-w-0">
          <h2 className="flex items-center gap-2 truncate text-[17px] font-semibold tracking-tight text-white/95 md:text-[22px]">{title}</h2>
          {sub && <p className="mt-0.5 truncate text-xs text-text-secondary">{sub}</p>}
        </div>
        {onAll && (
          <button type="button" onClick={onAll} className="flex shrink-0 items-center gap-0.5 text-[13px] font-semibold text-white/60 transition-colors hover:text-white">
            See all
            <ChevronRight className="size-4" />
          </button>
        )}
        <div className="hidden shrink-0 items-center gap-1.5 opacity-0 transition-opacity group-hover/rail:opacity-100 md:flex">
          <button type="button" aria-label="Scroll left" onClick={() => scroll(-1)} className="grid size-8 place-items-center rounded-full bg-white/10 text-ink transition hover:bg-white/20 active:scale-95">
            <ChevronLeft className="size-4" />
          </button>
          <button type="button" aria-label="Scroll right" onClick={() => scroll(1)} className="grid size-8 place-items-center rounded-full bg-white/10 text-ink transition hover:bg-white/20 active:scale-95">
            <ChevronRight className="size-4" />
          </button>
        </div>
      </div>
      <div ref={scroller} className="flex snap-x snap-proximity gap-2.5 overflow-x-auto scroll-px-4 px-4 pt-1.5 pb-3 [scrollbar-width:none] md:scroll-px-10 md:gap-3.5 md:px-10 [&::-webkit-scrollbar]:hidden">
        {children}
      </div>
    </section>
  );
}

export function TvLiveRail({ title, sub, channels, onOpen, onAll }: { title: string; sub?: string; channels: LiveChannel[]; onOpen: (channel: LiveChannel, list: LiveChannel[]) => void; onAll?: () => void }) {
  return (
    <Rail title={title} {...(sub ? { sub } : {})} {...(onAll ? { onAll } : {})} count={channels.length}>
      {channels.map((channel) => (
        <div key={channel.id} className="tvm-card-in w-[220px] shrink-0 snap-start md:w-[288px]">
          <ChannelCard channel={channel} onOpen={(picked) => onOpen(picked, channels)} />
        </div>
      ))}
    </Rail>
  );
}

function kickoff(fixture: Fixture): string {
  const now = Date.now();
  const finished = /^(FT|AET|PEN|Match Finished)$/i.test(fixture.status) || (fixture.homeScore !== undefined && fixture.at < now - 3 * 60 * 60 * 1000);
  if (finished) return 'Full time';
  if (fixture.at <= now && fixture.at > now - 4 * 60 * 60 * 1000 && fixture.status && fixture.status !== 'NS') return 'Live now';
  const date = new Date(fixture.at);
  const sameDay = date.toDateString() === new Date().toDateString();
  return `${sameDay ? 'Today' : 'Tomorrow'}, ${date.toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}`;
}

function Badge({ src, name }: { src?: string; name: string }) {
  const [broken, setBroken] = useState(false);
  return src && !broken ? (
    <img src={src} alt="" loading="lazy" onError={() => setBroken(true)} className="size-12 object-contain md:size-14" />
  ) : (
    <span className="grid size-12 place-items-center rounded-full bg-white/10 text-[15px] font-bold text-white/80 md:size-14">{name.slice(0, 2).toUpperCase()}</span>
  );
}

export function TvFixturesRail() {
  const [list, setList] = useState<Fixture[]>([]);
  useEffect(() => {
    let on = true;
    void loadFixtures().then((loaded) => on && setList(loaded));
    return () => {
      on = false;
    };
  }, []);
  return (
    <Rail title="Matches" sub="Today and tomorrow, cricket and football" count={list.length}>
      {list.map((fixture) => {
        const when = kickoff(fixture);
        const score = fixture.homeScore !== undefined && fixture.awayScore !== undefined;
        return (
          <div key={fixture.id} className="tvm-card-in w-[240px] shrink-0 snap-start md:w-[300px]">
            <div className="flex aspect-video flex-col justify-between rounded-md bg-[radial-gradient(120%_100%_at_50%_0%,#23252d_0%,#121318_75%)] p-3 ring-1 ring-white/[0.06]">
              <p className="truncate text-[11px] font-medium text-white/50">{fixture.league}</p>
              <div className="flex items-center justify-between gap-2">
                <div className="flex w-[38%] flex-col items-center gap-1.5">
                  <Badge {...(fixture.homeBadge ? { src: fixture.homeBadge } : {})} name={fixture.home} />
                  <span className="w-full truncate text-center text-[12px] font-semibold text-white/90">{fixture.home}</span>
                </div>
                <span className={cn('shrink-0 text-center tabular-nums', score ? 'text-[20px] font-bold text-white' : 'text-[12px] font-semibold text-white/45')}>
                  {score ? `${fixture.homeScore} - ${fixture.awayScore}` : 'vs'}
                </span>
                <div className="flex w-[38%] flex-col items-center gap-1.5">
                  <Badge {...(fixture.awayBadge ? { src: fixture.awayBadge } : {})} name={fixture.away} />
                  <span className="w-full truncate text-center text-[12px] font-semibold text-white/90">{fixture.away}</span>
                </div>
              </div>
              <p className={cn('text-center text-[12px] font-semibold', when === 'Live now' ? 'text-danger' : 'text-white/60')}>{when}</p>
            </div>
          </div>
        );
      })}
    </Rail>
  );
}

/** The Live tab: News or Sports, then a row per country. */
export function TvLiveTab({ onOpen }: { onOpen: (channel: LiveChannel, list: LiveChannel[]) => void }) {
  const data = useLiveTv();
  const [kind, setKind] = useState<'news' | 'sports'>('news');
  const groups = useMemo(() => byCountry(data?.[kind] ?? []), [data, kind]);

  return (
    <div className="pt-28 md:pt-24">
      <div className="mb-6 flex items-center gap-2 px-4 md:px-10">
        {(
          [
            ['news', 'News'],
            ['sports', 'Sports'],
          ] as const
        ).map(([value, label]) => (
          <button
            key={value}
            type="button"
            onClick={() => setKind(value)}
            aria-pressed={kind === value}
            className={cn('h-9 rounded-full px-4 text-[14px] font-semibold transition-colors', kind === value ? 'bg-white text-black' : 'bg-white/[0.08] text-white/75 hover:bg-white/[0.12]')}
          >
            {label}
            {data && <span className={cn('ml-1.5 tabular-nums', kind === value ? 'text-black/45' : 'text-white/40')}>{data[value].length}</span>}
          </button>
        ))}
      </div>
      {!data && (
        <div className="px-4 md:px-10">
          <div className="flex gap-3 overflow-hidden">
            {Array.from({ length: 5 }, (_, index) => (
              <div key={index} className="aspect-video w-[220px] shrink-0 animate-pulse rounded-md bg-white/[0.05] md:w-[288px]" />
            ))}
          </div>
        </div>
      )}
      {data && groups.length === 0 && <p className="px-4 py-16 text-center text-[14px] text-white/50 md:px-10">Live channels are not available right now.</p>}
      {kind === 'sports' && <TvFixturesRail />}
      {groups.map((group) => (
        <TvLiveRail
          key={group.country || 'intl'}
          title={countryName(group.country)}
          sub={`${group.channels.length} ${group.channels.length === 1 ? 'channel' : 'channels'}`}
          channels={group.channels}
          onOpen={onOpen}
        />
      ))}
    </div>
  );
}

/** A channel playing, with the rest of its list below to flip through. */
export function TvLivePlayer({ channel, list, onPick, onClose }: { channel: LiveChannel; list: LiveChannel[]; onPick: (channel: LiveChannel) => void; onClose: () => void }) {
  const [source, setSource] = useState<'hls' | 'youtube'>(channel.hls ? 'hls' : 'youtube');
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    setSource(channel.hls ? 'hls' : 'youtube');
    setFailed(false);
  }, [channel.id, channel.hls]);

  const now = nowLine(channel);
  const others = list.filter((entry) => entry.country === channel.country);

  return (
    <div className="fixed inset-0 z-[80] flex flex-col overflow-y-auto bg-[#0b0c10] text-white">
      <div className="sticky top-0 z-10 bg-black">
        <div className="relative mx-auto aspect-video w-full max-w-[1280px] bg-black md:max-h-[70vh]">
          {failed ? (
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-8 text-center">
              <Radio className="size-8 text-white/50" strokeWidth={1.5} />
              <p className="text-[15px] font-semibold">{channel.name} is not on air right now</p>
              <p className="text-[13px] text-white/50">Try another channel below.</p>
            </div>
          ) : source === 'hls' && channel.hls ? (
            <React.Suspense fallback={null}>
              <TvHlsPlayer
                key={channel.hls}
                src={channel.hls}
                title={channel.name}
                {...(liveThumb(channel) ? { poster: liveThumb(channel)! } : {})}
                onFail={() => (channel.youtube ? setSource('youtube') : setFailed(true))}
              />
            </React.Suspense>
          ) : channel.youtube ? (
            <iframe
              key={channel.youtube.id}
              title={channel.name}
              src={`https://www.youtube-nocookie.com/embed/${channel.youtube.id}?autoplay=1&playsinline=1&rel=0&modestbranding=1`}
              allow="autoplay; encrypted-media; fullscreen; picture-in-picture"
              allowFullScreen
              className="absolute inset-0 size-full border-0"
            />
          ) : null}
          <button
            type="button"
            aria-label="Back"
            onClick={onClose}
            className="absolute top-[max(0.75rem,env(safe-area-inset-top))] left-3 z-20 grid size-10 place-items-center rounded-full bg-black/45 text-white transition-opacity active:opacity-70"
          >
            <ArrowLeft className="size-5" strokeWidth={1.75} />
          </button>
        </div>
      </div>

      <div className="mx-auto w-full max-w-[1280px] px-4 pt-4 pb-[max(1.5rem,env(safe-area-inset-bottom))] md:px-6">
        <div className="flex items-start gap-3">
          {channel.logo ? (
            <img src={channel.logo} alt="" className="mt-0.5 size-11 shrink-0 rounded-lg bg-white/[0.06] object-contain p-1.5" onError={(event) => (event.currentTarget.style.display = 'none')} />
          ) : (
            <span className="mt-0.5 grid size-11 shrink-0 place-items-center rounded-lg bg-white/[0.06]">
              <Tv className="size-5 text-white/60" strokeWidth={1.75} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <h1 className="flex items-center gap-2 text-[19px] font-semibold">
              <span className="truncate">{channel.name}</span>
              <LiveTag />
            </h1>
            <p className="mt-0.5 text-[13px] text-white/50">{countryName(channel.country)}</p>
            {now && <p className="mt-2 line-clamp-2 text-[14px] text-white/75">{now}</p>}
          </div>
        </div>

        {channel.hls && channel.youtube && (
          <div className="mt-4 flex gap-2" role="group" aria-label="Source">
            {(
              [
                ['hls', 'PINGO player'],
                ['youtube', 'YouTube'],
              ] as const
            ).map(([value, label]) => (
              <button
                key={value}
                type="button"
                onClick={() => {
                  setFailed(false);
                  setSource(value);
                }}
                aria-pressed={source === value}
                className={cn('h-8 rounded-full px-3.5 text-[13px] font-semibold transition-colors', source === value ? 'bg-white text-black' : 'bg-white/[0.08] text-white/70')}
              >
                {label}
              </button>
            ))}
          </div>
        )}

        {others.length > 1 && (
          <section className="mt-7">
            <h2 className="mb-3 text-[15px] font-semibold text-white/85">More from {countryName(channel.country)}</h2>
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4">
              {others.slice(0, 40).map((entry) => (
                <ChannelCard key={entry.id} channel={entry} onOpen={onPick} active={entry.id === channel.id} />
              ))}
            </div>
          </section>
        )}
        <p className="mt-8 text-[11px] text-white/30">Channels stream from their own broadcasters. Listing from famelack and iptv-org.</p>
      </div>
    </div>
  );
}
