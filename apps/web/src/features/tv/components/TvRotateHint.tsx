import { useEffect, useState } from 'react';

const SHOW_MS = 5200;
const OUT_MS = 260;

/**
 * "Turn your phone", once the film has really started on a phone held upright.
 *
 * Over the picture, dimmed: a phone turns onto its side with a spring, its
 * screen lighting up as it lands, while an arc sweeps round ahead of it to say
 * which way. A thin line under the words runs out over five seconds, then the
 * whole thing fades away by itself. Tapping anywhere goes full screen and
 * sideways at once; "Not now" just closes it.
 */
export function TvRotateHint({ onTap, onClose }: { onTap: () => void; onClose: () => void }) {
  const [leaving, setLeaving] = useState(false);

  useEffect(() => {
    const t = window.setTimeout(() => setLeaving(true), SHOW_MS);
    return () => window.clearTimeout(t);
  }, []);
  useEffect(() => {
    if (!leaving) return;
    const t = window.setTimeout(onClose, OUT_MS);
    return () => window.clearTimeout(t);
  }, [leaving, onClose]);

  return (
    <div
      role="button"
      tabIndex={0}
      aria-label="Turn your phone for full screen, or tap to go full screen"
      onClick={onTap}
      onKeyDown={(e) => {
        if (e.key === 'Enter' || e.key === ' ') onTap();
      }}
      className="tvr absolute inset-0 z-30 flex cursor-pointer select-none flex-col items-center justify-center"
      data-leaving={leaving || undefined}
    >
      <style>{`
        .tvr { background: radial-gradient(ellipse at center, rgba(0,0,0,0.55) 0%, rgba(0,0,0,0.78) 100%); backdrop-filter: blur(2px); animation: tvr-fade 320ms ease-out both; transition: opacity ${OUT_MS}ms ease-in; }
        .tvr[data-leaving] { opacity: 0; }
        .tvr-stage { animation: tvr-rise 520ms cubic-bezier(0.2, 0.9, 0.25, 1.15) 60ms both; }
        .tvr-phone { transform-origin: 50% 50%; animation: tvr-turn 2.6s cubic-bezier(0.68, -0.25, 0.27, 1.25) 450ms infinite; }
        .tvr-glow { animation: tvr-glow 2.6s ease-in-out 450ms infinite; }
        .tvr-play { transform-origin: 50% 50%; animation: tvr-play 2.6s ease-in-out 450ms infinite; }
        .tvr-arc { stroke-dasharray: 46; stroke-dashoffset: 46; animation: tvr-arc 2.6s cubic-bezier(0.4, 0, 0.2, 1) 450ms infinite; }
        .tvr-head { animation: tvr-head 2.6s ease-out 450ms infinite; }
        .tvr-bar { transform-origin: left center; animation: tvr-bar ${SHOW_MS}ms linear both; }
        @keyframes tvr-fade { from { opacity: 0; } to { opacity: 1; } }
        @keyframes tvr-rise { from { opacity: 0; transform: translateY(14px) scale(0.9); } to { opacity: 1; transform: none; } }
        @keyframes tvr-turn { 0%, 12% { transform: rotate(0deg); } 42%, 72% { transform: rotate(-90deg); } 94%, 100% { transform: rotate(0deg); } }
        @keyframes tvr-glow { 0%, 22% { opacity: 0.25; } 44%, 70% { opacity: 1; } 92%, 100% { opacity: 0.25; } }
        @keyframes tvr-play { 0%, 30% { transform: scale(0.4); opacity: 0; } 46% { transform: scale(1.15); opacity: 1; } 54%, 70% { transform: scale(1); opacity: 1; } 86%, 100% { transform: scale(0.4); opacity: 0; } }
        @keyframes tvr-arc { 0%, 8% { stroke-dashoffset: 46; opacity: 0; } 14% { opacity: 1; } 40% { stroke-dashoffset: 0; opacity: 1; } 58%, 100% { stroke-dashoffset: 0; opacity: 0; } }
        @keyframes tvr-head { 0%, 34% { opacity: 0; } 40% { opacity: 1; } 58%, 100% { opacity: 0; } }
        @keyframes tvr-bar { from { transform: scaleX(1); } to { transform: scaleX(0); } }
        @media (prefers-reduced-motion: reduce) {
          .tvr-phone, .tvr-glow, .tvr-play, .tvr-arc, .tvr-head { animation: none; }
          .tvr-phone { transform: rotate(-90deg); }
          .tvr-glow, .tvr-play { opacity: 1; }
        }
      `}</style>

      <div className="tvr-stage flex flex-col items-center">
        <svg width="112" height="112" viewBox="0 0 112 112" aria-hidden>
          <defs>
            <linearGradient id="tvr-screen" x1="0" y1="0" x2="1" y2="1">
              <stop offset="0" stopColor="#8b5cf6" />
              <stop offset="1" stopColor="#ec4899" />
            </linearGradient>
          </defs>
          {/* Which way: an arc that draws itself round ahead of the phone. */}
          <path className="tvr-arc" d="M84 30 A 36 36 0 0 1 92 58" fill="none" stroke="white" strokeWidth="3" strokeLinecap="round" />
          <path className="tvr-head" d="M86.5 54.5 L92 58.5 L96 52.6" fill="none" stroke="white" strokeWidth="3" strokeLinecap="round" strokeLinejoin="round" />
          <g className="tvr-phone">
            <rect x="38" y="20" width="36" height="72" rx="8" fill="#0d0d12" stroke="white" strokeWidth="3" />
            <rect className="tvr-glow" x="42.5" y="27" width="27" height="58" rx="3.5" fill="url(#tvr-screen)" />
            <path className="tvr-play" d="M52 49 L63 56 L52 63 Z" fill="white" />
            <rect x="50" y="22.6" width="12" height="2.2" rx="1.1" fill="white" opacity="0.6" />
          </g>
        </svg>

        <p className="mt-3 text-[17px] font-bold tracking-tight text-white">Turn your phone</p>
        <p className="mt-0.5 text-[13px] text-white/70">for the full-screen picture</p>
        <span className="mt-3 h-[3px] w-24 overflow-hidden rounded-full bg-white/15">
          <span className="tvr-bar block h-full w-full rounded-full bg-white/80" />
        </span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setLeaving(true);
          }}
          className="mt-4 rounded-full px-3 py-1 text-[12.5px] font-semibold text-white/60 transition hover:text-white"
        >
          Not now
        </button>
      </div>
    </div>
  );
}
