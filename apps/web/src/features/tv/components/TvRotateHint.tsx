import { useEffect, useState } from 'react';

const SHOW_MS = 4200;
const OUT_MS = 220;

/**
 * "Rotate for full screen", once the film has really started on a phone held
 * upright.
 *
 * Deliberately quiet, the way the big streaming apps do it: a small frosted
 * pill low over the picture - not a curtain over the film. A line-drawn phone
 * in it tips onto its side twice, then the pill slips away by itself. Tapping
 * the pill goes full screen and sideways; the film underneath stays tappable.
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
    <div className="pointer-events-none absolute inset-x-0 bottom-5 z-30 flex justify-center px-4">
      <style>{`
        .tvr { animation: tvr-in 380ms cubic-bezier(0.22, 1, 0.36, 1) both; transition: opacity ${OUT_MS}ms ease, transform ${OUT_MS}ms ease; }
        .tvr[data-leaving] { opacity: 0; transform: translateY(6px); }
        .tvr-phone { transform-origin: 12px 12px; animation: tvr-tip 1.9s cubic-bezier(0.65, 0, 0.35, 1) 450ms 2 both; }
        @keyframes tvr-in { from { opacity: 0; transform: translateY(10px); } to { opacity: 1; transform: none; } }
        @keyframes tvr-tip {
          0%, 15% { transform: rotate(0deg); }
          45%, 80% { transform: rotate(-90deg); }
          100% { transform: rotate(0deg); }
        }
        @media (prefers-reduced-motion: reduce) { .tvr, .tvr-phone { animation: none; } }
      `}</style>
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onTap();
        }}
        data-leaving={leaving || undefined}
        aria-label="Rotate for full screen"
        className="tvr pointer-events-auto flex items-center gap-2.5 rounded-full border border-white/10 bg-black/65 py-2 pl-3 pr-4 text-white shadow-[0_6px_24px_rgba(0,0,0,0.45)] backdrop-blur-md active:scale-[0.97]"
      >
        <svg width="22" height="22" viewBox="0 0 24 24" fill="none" aria-hidden>
          <g className="tvr-phone">
            <rect x="7" y="3" width="10" height="18" rx="2.2" stroke="currentColor" strokeWidth="1.6" />
            <line x1="10.5" y1="18" x2="13.5" y2="18" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" />
          </g>
        </svg>
        <span className="text-[13px] font-medium tracking-[-0.01em]">Rotate for full screen</span>
      </button>
    </div>
  );
}
