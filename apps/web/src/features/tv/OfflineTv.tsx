import { useEffect, useRef, useState } from 'react';
import { ArrowLeft, Download, Film, Play, RotateCw, Trash2, Wifi, WifiOff, X } from 'lucide-react';
import { TvLogo } from './components/TvLogo.js';
import { TvHlsPlayer } from './components/TvHlsPlayer.js';
import { ensureMovieBoxProxy } from './native-proxy.js';
import { enterImmersive, exitImmersive, isHandheld } from './immersive.js';
import { cancelDownload, deleteDownload, formatBytes, localUrl, retryDownload, useOffline, useTvDownloads, type DownloadRow, type TvDownload } from './downloads.js';

/**
 * PINGO TV with no internet: the films and episodes kept on the phone, the
 * way music's offline page shows its songs (`music/app/OfflineMusic.tsx`).
 *
 * Nothing here touches the network. The list, its posters and the videos all
 * come from the phone. With nothing downloaded yet it says what will appear
 * here, rather than showing rows that cannot load.
 */
export function OfflineTv({ onClose }: { onClose?: () => void } = {}) {
  const offline = useOffline();
  const downloads = useTvDownloads();
  const [playing, setPlaying] = useState<TvDownload | null>(null);
  const total = downloads.reduce((sum, d) => sum + (d.progress?.total || d.bytes), 0);

  return (
    <div className="tv-theme relative flex h-full min-h-0 w-full flex-col overflow-hidden bg-page text-white">
      <header className="flex shrink-0 items-center gap-2 px-[18px] pb-2 pt-[max(14px,env(safe-area-inset-top))]">
        {onClose && (
          <button type="button" aria-label="Back" onClick={onClose} className="-ml-2 grid size-10 place-items-center rounded-full active:bg-white/10">
            <ArrowLeft size={22} />
          </button>
        )}
        <TvLogo className="[&_img]:h-7" />
      </header>

      <div className="min-h-0 flex-1 overflow-y-auto overscroll-contain pb-32 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden">
        <div className={`mx-[18px] mt-3 items-center gap-3.5 rounded-2xl bg-white/[0.06] p-4 ring-1 ring-white/10 ${onClose && !offline ? 'hidden' : 'flex'}`}>
          <span className="grid size-11 shrink-0 place-items-center rounded-full bg-white/[0.08]">
            {offline ? <WifiOff size={21} className="text-white/70" /> : <Wifi size={21} className="text-white" />}
          </span>
          <span className="min-w-0 flex-1">
            <b className="block text-[15.5px] font-semibold">{offline ? "You're offline" : "You're back online"}</b>
            <small className="block text-[13px] leading-snug text-white/60">
              {offline ? 'Your downloads still play. Everything else waits for the internet.' : 'PINGO TV is coming back.'}
            </small>
          </span>
        </div>

        <div className="mx-[18px] mt-7">
          <h1 className="text-[26px] font-semibold leading-tight tracking-[-0.02em]">Downloads</h1>
          <p className="text-[13px] text-white/60">
            {downloads.length === 1 ? '1 video' : `${downloads.length} videos`}
            {downloads.length > 0 && ` · ${formatBytes(total)}`}
          </p>
        </div>

        {downloads.length === 0 ? (
          <div className="mx-[18px] mt-10 flex flex-col items-center px-6 text-center">
            <span className="grid size-16 place-items-center rounded-full bg-white/[0.06] ring-1 ring-white/10">
              <Download size={26} className="text-white/70" />
            </span>
            <b className="mt-4 text-[16px] font-semibold">Nothing downloaded yet</b>
            <p className="mt-1.5 max-w-[280px] text-[13.5px] leading-snug text-white/60">
              Films and episodes you download will show up here, to watch without internet.
            </p>
          </div>
        ) : (
          <ul className="tvm-stagger mt-4 space-y-1 px-2">
            {downloads.map((d) => (
              <li key={d.key} className="flex items-center gap-3 rounded-xl p-2 active:bg-white/[0.06]">
                <button type="button" disabled={d.progress?.state !== 'done'} onClick={() => setPlaying(d)} className="flex min-w-0 flex-1 items-center gap-3 text-left">
                  <span className="relative grid h-[84px] w-14 shrink-0 place-items-center overflow-hidden rounded-lg bg-white/[0.08]">
                    {d.poster ? <img src={d.poster} alt="" className="h-full w-full object-cover" draggable={false} /> : <Film size={20} className="text-white/50" />}
                    <span className="absolute inset-0 grid place-items-center bg-black/35">
                      {d.progress?.state === 'done' ? <Play size={18} className="fill-white text-white" /> : <Ring row={d} />}
                    </span>
                  </span>
                  <span className="min-w-0 flex-1">
                    <b className="block truncate text-[15px] font-semibold">{d.title}</b>
                    <small className="block truncate text-[13px] text-white/60">
                      {[d.type === 'tv' ? `S${d.season ?? 1} · E${d.episode ?? 1}` : d.year, d.language, d.quality].filter(Boolean).join(' · ')}
                    </small>
                    <small className="block truncate text-[12.5px] text-white/45">{statusLine(d)}
                    </small>
                  </span>
                </button>
                {d.progress?.state === 'failed' && (
                  <button type="button" aria-label={`Try ${d.title} again`} onClick={() => void retryDownload(d.key)} className="grid size-10 shrink-0 place-items-center rounded-full text-white/70 active:bg-white/10">
                    <RotateCw size={18} />
                  </button>
                )}
                <button
                  type="button"
                  aria-label={d.progress?.state === 'done' ? `Delete ${d.title}` : `Cancel ${d.title}`}
                  onClick={() => void (d.progress?.state === 'done' ? deleteDownload(d.key) : cancelDownload(d.key))}
                  className="grid size-10 shrink-0 place-items-center rounded-full text-white/60 active:bg-white/10"
                >
                  <Trash2 size={18} />
                </button>
              </li>
            ))}
          </ul>
        )}
      </div>

      {playing && <OfflinePlayer item={playing} onClose={() => setPlaying(null)} />}
    </div>
  );
}

/**
 * A downloaded video, straight into PINGO TV's own player (the same controls as
 * online: seek, ten seconds either way, speed, full screen), from the file on
 * the phone. No source to find and nothing to load first.
 */
function OfflinePlayer({ item, onClose }: { item: TvDownload; onClose: () => void }) {
  const rootRef = useRef<HTMLDivElement>(null);
  // The player shows its full controls only when it has somewhere for its menu.
  const [slot, setSlot] = useState<HTMLSpanElement | null>(null);
  const [full, setFull] = useState(false);
  const handheld = isHandheld();
  // The file plays from the phone's own server, which may still be starting.
  const [src, setSrc] = useState<string | null>(() => localUrl(item.key, item.format));
  useEffect(() => {
    if (src) return;
    let live = true;
    void ensureMovieBoxProxy().then(() => {
      if (live) setSrc(localUrl(item.key, item.format));
    });
    return () => {
      live = false;
    };
  }, [src, item.key]);

  useEffect(() => () => void exitImmersive(), []);
  useEffect(() => {
    const onChange = () => setFull(Boolean(document.fullscreenElement));
    document.addEventListener('fullscreenchange', onChange);
    return () => document.removeEventListener('fullscreenchange', onChange);
  }, []);

  const toggleFull = () => {
    if (handheld) {
      if (full) void exitImmersive();
      else void enterImmersive(rootRef.current, true);
      setFull(!full);
      return;
    }
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
    else void rootRef.current?.requestFullscreen().catch(() => undefined);
  };

  const meta = [item.type === 'tv' ? `S${item.season ?? 1} · E${item.episode ?? 1}` : item.year, 'Downloaded'].filter(Boolean).join(' · ');

  return (
    <div ref={rootRef} role="dialog" aria-label={item.title} className="fixed inset-0 z-[230] flex flex-col bg-black">
      <span ref={setSlot} className="hidden" />
      <button
        type="button"
        aria-label="Close"
        onClick={onClose}
        className="absolute right-3 top-[max(12px,env(safe-area-inset-top))] z-30 grid size-10 place-items-center rounded-full bg-black/50 text-white"
      >
        <X size={20} />
      </button>
      <div className="relative min-h-0 flex-1">
        {src && <TvHlsPlayer
          src={src}
          format={item.format ?? 'mp4'}
          title={item.title}
          {...(item.poster ? { poster: item.poster } : {})}
          meta={meta}
          slot={slot}
          fullscreen={{ on: full, toggle: toggleFull }}
        />}
      </div>
    </div>
  );
}

/** The ring over a poster while it comes in: how much of it is on the phone. */
function Ring({ row }: { row: DownloadRow }) {
  const p = row.progress;
  const share = p && p.total > 0 ? p.bytes / p.total : 0;
  const r = 13;
  const c = 2 * Math.PI * r;
  return (
    <svg width="34" height="34" viewBox="0 0 34 34" aria-hidden>
      <circle cx="17" cy="17" r={r} fill="none" stroke="rgba(255,255,255,.3)" strokeWidth="3" />
      <circle
        cx="17"
        cy="17"
        r={r}
        fill="none"
        stroke={p?.state === 'failed' ? '#ff6b6b' : '#fff'}
        strokeWidth="3"
        strokeLinecap="round"
        strokeDasharray={c}
        strokeDashoffset={c * (1 - Math.max(0.02, share))}
        transform="rotate(-90 17 17)"
        style={{ transition: 'stroke-dashoffset 600ms linear' }}
      />
    </svg>
  );
}

function statusLine(d: DownloadRow): string {
  const p = d.progress;
  const size = formatBytes(p?.total || d.bytes);
  if (!p) return 'Waiting…';
  if (p.state === 'done') return size;
  const pct = p.total > 0 ? Math.round((p.bytes / p.total) * 100) : 0;
  if (p.state === 'failed') return `Stopped at ${pct}% · tap ↻ to try again`;
  if (p.state === 'paused') return `Paused · ${pct}%`;
  return `Downloading · ${pct}% of ${size}`;
}
