import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { Download, Share, Volume2, VolumeX, X } from 'lucide-react';
import './wrapped.css';
import { PixelObject, PixelPainting, Sparkles } from './PixelArt.js';
import { useProfile } from '@pingo/core';
import { useWrappedMusic } from './music.js';
import { seenKey } from './WrappedCircle.js';
import { renderShareCard, saveCard, shareCard } from './share-card.js';
import { explored, fetchWrapped, minutesTogether, persona, topPercent, wrappedYear, type WrappedFriend, type WrappedStats } from './wrapped-api.js';

/**
 * Pingo Wrapped: the year, as a short story.
 *
 * Each page is a picture in a soft pastel sky - a number, the people, the
 * songs, a small pixel drawing - over a white page with a few quiet words. Tap
 * the right side for the next page, the left for the one before, hold to
 * pause. Pages with nothing to say (no calls, no music) are left out rather
 * than shown as zeros.
 */

const PAGE_MS = 7000;

/** The sky's three colours, one set per page. */
const SKIES: Array<[string, string, string, string]> = [
  ['#fde2cf', '#fbbf8a', '#f9a8d4', '#c4b5fd'],
  ['#e0e7ff', '#a5b4fc', '#f0abfc', '#fecaca'],
  ['#fce7f3', '#f9a8d4', '#fdba74', '#fde68a'],
  ['#dcfce7', '#86efac', '#a5f3fc', '#c4b5fd'],
  ['#ede9fe', '#c4b5fd', '#f9a8d4', '#bae6fd'],
  ['#fef3c7', '#fcd34d', '#fda4af', '#f0abfc'],
  ['#e0f2fe', '#7dd3fc', '#c4b5fd', '#fbcfe8'],
];

function useCountUp(target: number, ms = 1500): number {
  const [value, setValue] = useState(0);
  useEffect(() => {
    if (window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) return setValue(target);
    let raf = 0;
    const start = performance.now() + 200;
    const step = (now: number) => {
      const t = Math.min(1, Math.max(0, (now - start) / ms));
      setValue(Math.round(target * (1 - Math.pow(1 - t, 4))));
      if (t < 1) raf = requestAnimationFrame(step);
    };
    raf = requestAnimationFrame(step);
    return () => cancelAnimationFrame(raf);
  }, [target, ms]);
  return value;
}

function Figure({ value, unit }: { value: number; unit?: string }) {
  const n = useCountUp(value);
  return (
    <div className="wr-figure">
      <div className="wr-figure-n">
        <span aria-hidden>{value.toLocaleString('en-IN')}</span>
        <span>{n.toLocaleString('en-IN')}</span>
      </div>
      {unit && <small>{unit}</small>}
    </div>
  );
}

function Face({ friend, big }: { friend: WrappedFriend; big?: boolean }) {
  const [broken, setBroken] = useState(false);
  if (!friend.avatar || broken) {
    return <div className={`wr-face wr-face-fallback${big ? ' big' : ''}`}>{(friend.name || '?').slice(0, 1).toUpperCase()}</div>;
  }
  return <img className={`wr-face${big ? ' big' : ''}`} src={friend.avatar} alt="" onError={() => setBroken(true)} />;
}

const hourName = (h: number) => `${h % 12 === 0 ? 12 : h % 12} ${h < 12 ? 'AM' : 'PM'}`;
const dayName = (iso: string) => new Date(`${iso}T12:00:00`).toLocaleDateString('en-IN', { day: 'numeric', month: 'long' });
const artistsOf = (a: unknown) =>
  Array.isArray(a) ? a.map((x) => (typeof x === 'string' ? x : (x as { name?: string })?.name)).filter(Boolean).slice(0, 2).join(', ') : typeof a === 'string' ? a : '';
const imageOf = (i: unknown) => (typeof i === 'string' ? i : '');
const n = (v: number) => v.toLocaleString('en-IN');

/** Song names from the catalogue arrive HTML-escaped ("Tum Hi Ho &amp; ..."). */
function decode(text: string): string {
  if (!text || !text.includes('&')) return text;
  const el = document.createElement('textarea');
  el.innerHTML = text;
  return el.value;
}

interface Page {
  id: string;
  hero: React.ReactNode;
  kicker: string;
  title: React.ReactNode;
  serif?: boolean;
  /** More words than usual: the picture gets less room. */
  tall?: boolean;
  /** A win: a soft light behind the picture, the trophy lands, one light tap. */
  celebrate?: boolean;
  body?: React.ReactNode;
  extra?: React.ReactNode;
}

function pagesFor(s: WrappedStats, firstName: string): Page[] {
  const pages: Page[] = [];
  const top = topPercent(s);
  const together = minutesTogether(s);
  const days = s.joined_at ? Math.max(1, Math.floor((Date.now() - new Date(s.joined_at).getTime()) / 86400000)) : null;
  const me = persona(s);
  const features = explored(s);
  const found = features.filter((f) => f.used).length;
  const night = s.busiest_hour != null && (s.busiest_hour >= 21 || s.busiest_hour < 5);

  if (s.messages > 0) {
    pages.push({
      id: 'messages',
      hero: <Figure value={s.messages} unit="messages" />,
      kicker: `Your ${s.year} in words`,
      title: top != null && top <= 10 ? `More than almost anyone on PINGO` : `${firstName}, you had a lot to say`,
      body: top != null ? `That puts you in the top ${top}% of everyone on PINGO this year.` : [s.photos && `${n(s.photos)} photos`, s.stickers && `${n(s.stickers)} stickers`].filter(Boolean).join(', ') || undefined,
    });
  }

  if (days) {
    pages.push({
      id: 'days',
      hero: <Figure value={s.active_days} unit={`of ${n(days)} days`} />,
      kicker: 'You showed up',
      title: s.longest_streak > 1 ? `${s.longest_streak} days in a row, at your best` : 'Day after day',
      body: `You've been on PINGO since ${new Date(s.joined_at!).toLocaleDateString('en-IN', { month: 'long', year: 'numeric' })}. Thanks for being here from the start.`,
    });
  }

  if (s.busiest_hour != null) {
    pages.push({
      id: 'rhythm',
      hero: <PixelPainting scene={night ? 'night' : 'dusk'} seed={s.busiest_hour * 31 + s.year} />,
      kicker: 'Your year, painted in pixels',
      title: night ? '“Late Nights in the City”' : '“Golden Hour, Every Day”',
      serif: true,
      body: <>You came alive around {hourName(s.busiest_hour)}.{s.busiest_day ? <> Your biggest day was {dayName(s.busiest_day.date)}, with {n(s.busiest_day.messages)} messages.</> : null}</>,
    });
  }

  if (s.top_friends.length > 0) {
    const [first, second, third] = s.top_friends;
    pages.push({
      id: 'people',
      hero: (
        <div className="wr-faces">
          {second && <Face friend={second} />}
          <Face friend={first!} big />
          {third && <Face friend={third} />}
        </div>
      ),
      kicker: 'Your person of the year',
      title: first!.name,
      serif: true,
      body: `${n(first!.messages)} messages between you two.`,
      extra:
        s.top_friends.length > 1 ? (
          <div className="wr-list">
            {s.top_friends.map((f, i) => (
              <div key={f.id} className="wr-item">
                <span className="n">{i + 1}</span>
                <b>{f.name}</b>
                <span>{n(f.messages)}</span>
              </div>
            ))}
          </div>
        ) : undefined,
    });
  }

  if (s.call_minutes > 0) {
    pages.push({
      id: 'calls',
      hero: <Figure value={s.call_minutes} unit="minutes on calls" />,
      kicker: 'Some things you just say out loud',
      title: `${n(s.calls)} calls${s.video_calls ? `, ${n(s.video_calls)} face to face` : ''}`,
      body: s.voice_notes ? `Plus ${n(s.voice_notes)} voice notes, ${n(s.voice_minutes)} minutes of you.` : undefined,
    });
  }

  if (s.songs_played > 0) {
    const covers = s.top_songs.slice(0, 3);
    pages.push({
      id: 'music',
      hero: covers.some((c) => imageOf(c.image)) ? (
        <div className="wr-covers">
          {covers.map((c, i) => (imageOf(c.image) ? <img key={i} className="wr-cover" src={imageOf(c.image)} alt="" /> : <div key={i} className="wr-cover" />))}
        </div>
      ) : (
        <PixelPainting scene="record" />
      ),
      kicker: 'Your soundtrack',
      title: `${n(s.music_minutes)} minutes of music`,
      extra: (
        <div className="wr-list">
          {s.top_songs.slice(0, 3).map((song, i) => (
            <div key={`${song.name}-${i}`} className="wr-item">
              <span className="n">{i + 1}</span>
              <b>{decode(song.name)}</b>
              <span>{decode(artistsOf(song.artists))}</span>
            </div>
          ))}
        </div>
      ),
    });
  }

  if (s.tv_titles > 0) {
    pages.push({
      id: 'tv',
      hero: <PixelPainting scene="tv" />,
      kicker: 'On PINGO TV',
      title: `${n(s.tv_titles)} ${s.tv_titles === 1 ? 'title' : 'films and shows'}`,
      body: s.tv_minutes > 0 ? `${n(Math.round(s.tv_minutes / 60))} hours of screen time. Popcorn not included.` : 'Popcorn not included.',
    });
  }

  if (together > 0) {
    pages.push({
      id: 'hours',
      hero: <Figure value={Math.max(1, Math.round(together / 60))} unit="hours" />,
      kicker: 'All together',
      title: 'PINGO kept you company',
      body: 'Counting calls, voice notes, music and TV.',
    });
  }

  pages.push({
    id: 'explored',
    hero: <Figure value={found} unit={`of ${features.length} things PINGO can do`} />,
    kicker: 'You explored',
    tall: true,
    title: found >= features.length - 2 ? 'You found almost everything' : 'Plenty left to find',
    extra: (
      <div className="wr-found">
        {features.map((f) => (
          <span key={f.name} className={f.used ? 'on' : undefined}>
            {f.name}
          </span>
        ))}
      </div>
    ),
  });

  pages.push({
    id: 'award',
    hero: (
      <div className="wr-stage">
        <Sparkles count={6} />
        <PixelObject thing="trophy" size={176} />
      </div>
    ),
    kicker: `If ${s.year} gave out awards, you'd get:`,
    title: me.title,
    serif: true,
    celebrate: true,
    body: me.line,
    extra: <p className="wr-awarded">Awarded to {firstName} · PINGO {s.year}</p>,
  });

  pages.push({
    id: 'card',
    hero: (
      <div className="wr-stage">
        <Sparkles count={5} />
        <PixelObject thing="heart" size={124} />
      </div>
    ),
    kicker: `${firstName}'s ${s.year} on PINGO`,
    title: 'Thank you for being here',
    celebrate: true,
    tall: true,
    serif: true,
    extra: (
      <div className="wr-list">
        <div className="wr-item"><b>Messages</b><span>{n(s.messages)}</span></div>
        {top != null && <div className="wr-item"><b>On PINGO</b><span>Top {top}%</span></div>}
        {s.top_friends[0] && <div className="wr-item"><b>Person of the year</b><span>{s.top_friends[0].name}</span></div>}
        {s.top_songs[0] && <div className="wr-item"><b>Song of the year</b><span>{decode(s.top_songs[0].name)}</span></div>}
      </div>
    ),
  });

  return pages;
}

export function WrappedScreen() {
  const navigate = useNavigate();
  const year = wrappedYear() ?? new Date().getFullYear();
  const [stats, setStats] = useState<WrappedStats | null>(null);
  const [failed, setFailed] = useState(false);
  const [started, setStarted] = useState(false);
  const [index, setIndex] = useState(0);
  const [held, setHeld] = useState(false);
  const pressedAt = useRef(0);
  const user = useProfile().profile?.id;
  const musicStop = useRef<() => void>(() => undefined);

  useEffect(() => {
    let live = true;
    fetchWrapped(year)
      .then((s) => live && setStats(s))
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [year]);

  const firstName = (stats?.name ?? '').split(' ')[0] || 'you';
  const pages = useMemo(() => (stats ? pagesFor(stats, firstName) : []), [stats, firstName]);
  const last = pages.length - 1;

  const close = useCallback(() => {
    musicStop.current();
    try {
      if (user) localStorage.setItem(seenKey(user, year), '1');
    } catch {
      /* fine */
    }
    navigate(-1);
  }, [navigate, year, user]);

  // Share: a sheet with the picture that will go out, then the phone's share sheet.
  const [sheet, setSheet] = useState(false);
  const [card, setCard] = useState<{ blob: Blob; url: string } | null>(null);
  const [note, setNote] = useState<string | null>(null);
  const share = () => {
    if (!stats) return;
    setSheet(true);
    if (!card)
      renderShareCard(stats)
        .then((blob) => setCard({ blob, url: URL.createObjectURL(blob) }))
        .catch(() => setNote("Couldn't make the picture"));
  };
  useEffect(() => () => void (card && URL.revokeObjectURL(card.url)), [card]);
  useEffect(() => {
    if (!note) return;
    const t = window.setTimeout(() => setNote(null), 2400);
    return () => window.clearTimeout(t);
  }, [note]);
  const send = async () => {
    if (!card || !stats) return;
    const how = await shareCard(card.blob, stats);
    if (how === 'text') setNote('Shared as text. Save the picture to post it too.');
  };
  const save = async () => {
    if (!card) return;
    setNote((await saveCard(card.blob, year)) ? 'Saved to Photos' : "Couldn't save the picture");
  };

  // On to the next page by itself, except the last, which waits.
  useEffect(() => {
    if (!started || !pages.length || held || sheet || index >= last) return;
    const timer = window.setTimeout(() => setIndex((i) => Math.min(i + 1, last)), PAGE_MS);
    return () => window.clearTimeout(timer);
  }, [started, index, held, sheet, pages.length, last]);

  const music = useWrappedMusic(started);
  musicStop.current = music.fadeOut;

  // A small buzz when a win appears, where the phone allows it.
  const celebrating = started && pages[index]?.celebrate;
  useEffect(() => {
    if (celebrating) navigator.vibrate?.(12);
  }, [celebrating, index]);

  const sky = SKIES[(started ? index + 1 : 0) % SKIES.length]!;
  const page = started ? pages[index] : undefined;

  return (
    <div
      className={['wr-root', held && 'held', page?.tall && 'tall', page?.celebrate && 'celebrate'].filter(Boolean).join(' ')}
      onPointerDown={() => {
        if (!started) return;
        pressedAt.current = Date.now();
        setHeld(true);
      }}
      onPointerUp={(e) => {
        if (!started) return;
        setHeld(false);
        if (Date.now() - pressedAt.current > 250) return; // a hold, not a tap
        if ((e.target as HTMLElement).closest('button')) return;
        const back = e.clientX < window.innerWidth * 0.3;
        setIndex((i) => (back ? Math.max(0, i - 1) : Math.min(last, i + 1)));
      }}
      onPointerCancel={() => setHeld(false)}
    >
      <div className="wr-sky" style={{ backgroundColor: sky[0] }}>
        <div className="wr-glow" style={{ backgroundColor: sky[1] }} />
        <div className="wr-glow" style={{ backgroundColor: sky[2] }} />
        <div className="wr-glow" style={{ backgroundColor: sky[3] }} />
        <div className="wr-grain" />
      </div>

      <div className="wr-top">
        <img className="wr-mark" src="/pingo-icon.png" alt="" />
        <div className="wr-dots" aria-hidden>
          {started &&
            pages.map((p, i) => (
              <span key={p.id} className={i < index ? 'wr-dot done' : i === index ? 'wr-dot live' : 'wr-dot'}>
                {i === index && <i key={index} style={index < last ? { animationDuration: `${PAGE_MS}ms` } : { transform: 'scaleX(1)', animation: 'none' }} />}
              </span>
            ))}
        </div>
        {started && (
          <button type="button" aria-label={music.muted ? 'Play music' : 'Mute music'} className="wr-icon" onClick={music.toggle}>
            {music.muted ? <VolumeX className="size-[17px]" /> : <Volume2 className="size-[17px]" />}
          </button>
        )}
        {started && (
          <button type="button" aria-label="Share" className="wr-icon" onClick={share}>
            <Share className="size-[17px]" />
          </button>
        )}
        <button type="button" aria-label="Close" className="wr-icon" onClick={close}>
          <X className="size-[18px]" />
        </button>
      </div>

      {!started && (
        <div className="wr-center">
          <h1>Your {year} on PINGO</h1>
          <p>{failed ? "Couldn't load your year. Check your connection." : 'Made just for you.'}</p>
          {!failed && (
            <button type="button" className={stats ? 'wr-begin' : 'wr-begin wr-breathe'} disabled={!stats} onClick={() => setStarted(true)}>
              {stats ? "Let's begin" : 'Getting it ready…'}
            </button>
          )}
        </div>
      )}

      {page && (
        <React.Fragment key={page.id}>
          {page.celebrate && <div className="wr-ray-stage"><span className="wr-halo" /></div>}
          <div className="wr-hero">{page.hero}</div>
          <div className="wr-page">
            <p className="wr-kicker">{page.kicker}</p>
            <h2 className={page.serif ? 'wr-title serif' : 'wr-title'}>{page.title}</h2>
            {page.body && <p className="wr-body">{page.body}</p>}
            {page.extra}
            {index === last && (
              <div className="wr-end">
                <button type="button" className="wr-share" onClick={share}>
                  <span>Share your {year}</span>
                  <i>
                    <Share className="size-4" />
                  </i>
                </button>
                <button type="button" className="wr-again" onClick={() => setIndex(0)}>
                  Watch again
                </button>
              </div>
            )}
          </div>
        </React.Fragment>
      )}
      {sheet && (
        <div
          className="wr-sheet-scrim"
          onPointerDown={(e) => e.stopPropagation()}
          onPointerUp={(e) => {
            e.stopPropagation();
            if (e.target === e.currentTarget) setSheet(false);
          }}
        >
          <div className="wr-sheet">
            <div className="wr-card">{card ? <img src={card.url} alt={`Your ${year} on PINGO`} /> : <span className="wr-card-wait" />}</div>
            <button type="button" className="wr-share" disabled={!card} onClick={send}>
              <span>Share your {year}</span>
              <i>
                <Share className="size-4" />
              </i>
            </button>
            <div className="wr-sheet-row">
              <button type="button" className="wr-again" disabled={!card} onClick={save}>
                <Download className="mr-1.5 inline size-3.5 align-[-2px]" />
                Save to Photos
              </button>
              <button type="button" className="wr-again" onClick={() => setSheet(false)}>
                Close
              </button>
            </div>
          </div>
        </div>
      )}
      {note && <div className="wr-note">{note}</div>}
    </div>
  );
}

export default WrappedScreen;
