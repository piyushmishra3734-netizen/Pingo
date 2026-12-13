import { publicAppUrl } from '../../lib/public-origin.js';

/**
 * Info filters - Snapchat's time, date, weather and battery overlays.
 *
 * A colour look changes the picture; an info filter sits on top of it, so the
 * two stack: a Cinematic shot can carry the time. Swipe across the viewfinder
 * to move through them, or pick one from the Info button.
 *
 * ## Drawn once, by one function
 *
 * The overlay on the viewfinder and the overlay baked into the photo or clip
 * are the same `drawInfo` call on two canvases, so what the camera shows is
 * exactly what the snap gets - there is no DOM version to drift from it.
 * Everything is laid out on a 1080x1920 card and scaled to the target.
 */

export type InfoKey = 'none' | 'time' | 'date' | 'day' | 'weather' | 'battery' | 'stamp';

export interface InfoFilter { key: InfoKey; name: string }

export const INFO_FILTERS: InfoFilter[] = [
  { key: 'none', name: 'No info' },
  { key: 'time', name: 'Time' },
  { key: 'date', name: 'Date' },
  { key: 'day', name: 'Day' },
  { key: 'weather', name: 'Weather' },
  { key: 'battery', name: 'Battery' },
  { key: 'stamp', name: 'Film stamp' },
];

export interface Weather { temp: number; code: number; day: boolean; city?: string }
export interface InfoData { weather?: Weather; battery?: { level: number; charging: boolean } }

/** Whether this phone tells the page its battery. iPhones do not, so Battery is left off there. */
export const hasBattery = (): boolean => typeof navigator !== 'undefined' && 'getBattery' in navigator;

// ---- drawing ---------------------------------------------------------------------

const DW = 1080, DH = 1920;
let family: string | undefined;
const font = (weight: number | string, px: number, style = '') => {
  family ??= (typeof document !== 'undefined' && getComputedStyle(document.body).fontFamily) || 'system-ui, sans-serif';
  return `${style} ${weight} ${px}px ${family}`.trim();
};

function text(g: CanvasRenderingContext2D, s: string, x: number, y: number, f: string, fill: string | CanvasGradient = '#fff', spacing = 0) {
  g.font = f;
  if ('letterSpacing' in g) (g as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = `${spacing}px`;
  g.fillStyle = fill;
  g.fillText(s, x, y);
  if ('letterSpacing' in g) (g as CanvasRenderingContext2D & { letterSpacing: string }).letterSpacing = '0px';
}

const shadow = (g: CanvasRenderingContext2D, blur = 26, alpha = 0.45) => {
  g.shadowColor = `rgba(0,0,0,${alpha})`; g.shadowBlur = blur; g.shadowOffsetY = blur / 5;
};

function pill(g: CanvasRenderingContext2D, x: number, y: number, w: number, h: number, r: number) {
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}

const sweep = (g: CanvasRenderingContext2D, x0: number, x1: number) => {
  const gr = g.createLinearGradient(x0, 0, x1, 0);
  gr.addColorStop(0, '#8b5dff'); gr.addColorStop(0.5, '#e0559b'); gr.addColorStop(1, '#ffcc4d');
  return gr;
};

/*
 * Formatters are made once: a clip draws the overlay thirty times a second,
 * and building an Intl formatter each frame is the expensive part.
 */
const fmt: Record<string, Intl.DateTimeFormat> = {};
const fmtOf = (k: string, o: Intl.DateTimeFormatOptions) => (fmt[k] ??= new Intl.DateTimeFormat(undefined, o));

/** Hours and minutes in the phone's own clock, and the AM/PM beside them when it uses one. */
function clock(now: Date) {
  const parts = fmtOf('hm', { hour: 'numeric', minute: '2-digit' }).formatToParts(now);
  const hm = parts.filter((p) => p.type !== 'dayPeriod').map((p) => p.value).join('').trim();
  const period = parts.find((p) => p.type === 'dayPeriod')?.value.toUpperCase();
  return { hm, period };
}

const WMO: [number[], string, string][] = [
  [[0], '☀️', 'Clear'], [[1], '🌤️', 'Mostly clear'], [[2], '⛅', 'Partly cloudy'], [[3], '☁️', 'Cloudy'],
  [[45, 48], '🌫️', 'Foggy'], [[51, 53, 55, 56, 57], '🌦️', 'Drizzle'], [[61, 63, 65, 66, 67, 80, 81, 82], '🌧️', 'Rain'],
  [[71, 73, 75, 77, 85, 86], '❄️', 'Snow'], [[95, 96, 99], '⛈️', 'Storm'],
];
export function weatherFace(w: Weather): { icon: string; label: string } {
  const hit = WMO.find(([codes]) => codes.includes(w.code));
  let icon = hit?.[1] ?? '🌡️';
  if (!w.day && (w.code === 0 || w.code === 1)) icon = '🌙';
  return { icon, label: hit?.[2] ?? 'Weather' };
}

/** Fahrenheit only where people read it - the US and a few others. */
const fahrenheit = () => /-(US|LR|MM|BS|BZ|KY|PW)$/i.test(typeof navigator !== 'undefined' ? navigator.language : '');
export const degrees = (c: number) => `${Math.round(fahrenheit() ? c * 9 / 5 + 32 : c)}°`;

/**
 * Draws one info filter onto `g`, filling a W x H card (9:16). Nothing is drawn
 * for 'none', or for weather and battery before their numbers are known.
 */
export function drawInfo(g: CanvasRenderingContext2D, W: number, H: number, key: InfoKey, data: InfoData, now = new Date()): void {
  if (key === 'none') return;
  g.save();
  g.scale(W / DW, H / DH);
  g.textAlign = 'center';
  g.textBaseline = 'alphabetic';
  shadow(g);
  const cx = DW / 2;

  if (key === 'time') {
    const { hm, period } = clock(now);
    g.font = font(800, 230);
    const w = g.measureText(hm).width;
    const pw = period ? (g.font = font(700, 74), g.measureText(period).width + 18) : 0;
    const x = cx - (w + pw) / 2;
    g.textAlign = 'left';
    text(g, hm, x, 1260, font(800, 230), '#fff', -6);
    if (period) text(g, period, x + w + 18, 1260, font(700, 74));
  } else if (key === 'date') {
    const day = fmtOf('d', { day: 'numeric' }).format(now);
    const month = fmtOf('m', { month: 'long' }).format(now).toUpperCase();
    const year = String(now.getFullYear());
    text(g, day, cx, 1170, font(900, 260), sweep(g, cx - 160, cx + 160), -4);
    text(g, month, cx, 1262, font(800, 70), '#fff', 14);
    text(g, year, cx, 1330, font(600, 46), 'rgba(255,255,255,.8)', 18);
  } else if (key === 'day') {
    const name = fmtOf('w', { weekday: 'long' }).format(now);
    g.font = font(900, 190, 'italic');
    const raw = g.measureText(name).width;
    const size = raw > 980 ? (190 * 980) / raw : 190;
    const w = Math.min(raw, 980);
    text(g, name, cx, 1240, font(900, size, 'italic'), sweep(g, cx - w / 2, cx + w / 2), -3);
  } else if (key === 'weather') {
    const w = data.weather; if (!w) { g.restore(); return; }
    const { icon, label } = weatherFace(w);
    const temp = degrees(w.temp);
    const sub = w.city ? `${label} · ${w.city}` : label;
    g.font = font(800, 200);
    const tw = g.measureText(temp).width;
    const bw = Math.max(tw + 230, (g.font = font(700, 50), g.measureText(sub).width + 120));
    const bx = cx - bw / 2, by = 1080, bh = 330;
    g.save(); g.shadowColor = 'rgba(0,0,0,.25)'; g.shadowBlur = 40;
    pill(g, bx, by, bw, bh, 80); g.fillStyle = 'rgba(20,20,28,.38)'; g.fill(); g.restore();
    g.textAlign = 'left';
    const rowX = cx - (tw + 170) / 2;
    text(g, icon, rowX, by + 205, font(400, 140));
    text(g, temp, rowX + 170, by + 215, font(800, 200), '#fff', -4);
    g.textAlign = 'center';
    text(g, sub, cx, by + 292, font(700, 50), 'rgba(255,255,255,.9)');
  } else if (key === 'battery') {
    const b = data.battery; if (!b) { g.restore(); return; }
    const pct = Math.round(b.level * 100);
    const bw = 420, bh = 200, bx = cx - bw / 2 - 18, by = 1010;
    g.lineWidth = 22; g.strokeStyle = '#fff';
    pill(g, bx, by, bw, bh, 44); g.stroke();
    g.shadowColor = 'transparent';
    pill(g, bx + bw + 10, by + 62, 30, 76, 12); g.fillStyle = '#fff'; g.fill();
    const fill = b.level <= 0.2 ? '#ff4d5e' : b.charging ? '#ffcc4d' : '#3ddc84';
    pill(g, bx + 26, by + 26, Math.max(40, (bw - 52) * b.level), bh - 52, 26); g.fillStyle = fill; g.fill();
    shadow(g);
    text(g, `${pct}%${b.charging ? ' ⚡' : ''}`, cx, by + bh + 150, font(800, 120));
  } else if (key === 'stamp') {
    // The orange date a film camera burns into the corner.
    const y2 = String(now.getFullYear()).slice(2);
    const mm = String(now.getMonth() + 1).padStart(2, '0');
    const dd = String(now.getDate()).padStart(2, '0');
    g.textAlign = 'right';
    g.shadowColor = 'rgba(255,120,30,.85)'; g.shadowBlur = 18; g.shadowOffsetY = 0;
    text(g, `'${y2}  ${mm}  ${dd}`, DW - 90, DH - 300, font(700, 78, ''), '#ff9a3c', 6);
  }
  g.restore();
}

/**
 * Where the 1080x1920 snap sits inside the viewfinder box, in its pixels.
 *
 * The viewfinder and the snap are both centred crops of the same camera frame,
 * but to different shapes, so the snap's card can run past the viewfinder's
 * edges. Laying the overlay out on that card keeps it where the photo will
 * have it.
 */
export function snapRect(viewW: number, viewH: number, srcW = 1080, srcH = 1920) {
  const sv = Math.max(viewW / srcW, viewH / srcH);
  const sc = Math.max(DW / srcW, DH / srcH);
  const w = (DW / sc) * sv, h = (DH / sc) * sv;
  return { x: (viewW - w) / 2, y: (viewH - h) / 2, w, h };
}

// ---- the numbers -----------------------------------------------------------------

const WEATHER_KEY = 'pingo.cameraWeather';
const WEATHER_FRESH_MS = 20 * 60_000;

/**
 * The weather where the phone is.
 *
 * Asked of PINGO's own edge (`/api/weather`), which places the request by its
 * network the way any website can, so no location prompt is shown. If the
 * person has already allowed location for PINGO, the phone's own position is
 * sent instead (rounded to about a kilometre) for a better match. Kept for
 * twenty minutes so swiping past Weather again costs nothing.
 */
export async function loadWeather(): Promise<Weather | undefined> {
  try {
    const kept = JSON.parse(localStorage.getItem(WEATHER_KEY) ?? 'null') as { at: number; w: Weather } | null;
    if (kept && Date.now() - kept.at < WEATHER_FRESH_MS) return kept.w;
  } catch { /* nothing kept */ }
  let q = '';
  try {
    const state = await navigator.permissions?.query({ name: 'geolocation' as PermissionName });
    if (state?.state === 'granted') {
      const pos = await new Promise<GeolocationPosition>((ok, no) =>
        navigator.geolocation.getCurrentPosition(ok, no, { maximumAge: 10 * 60_000, timeout: 4000, enableHighAccuracy: false }));
      q = `?lat=${pos.coords.latitude.toFixed(2)}&lon=${pos.coords.longitude.toFixed(2)}`;
    }
  } catch { /* the network's place will do */ }
  try {
    const r = await fetch(publicAppUrl(`/api/weather${q}`));
    if (!r.ok) return undefined;
    const w = await r.json() as Weather;
    if (typeof w.temp !== 'number' || typeof w.code !== 'number') return undefined;
    try { localStorage.setItem(WEATHER_KEY, JSON.stringify({ at: Date.now(), w })); } catch { /* private mode */ }
    return w;
  } catch {
    return undefined;
  }
}

type BatteryLike = EventTarget & { level: number; charging: boolean };

/** The battery level, kept current while `on` returns true. Resolves to a stop function. */
export async function watchBattery(on: (b: { level: number; charging: boolean }) => void): Promise<() => void> {
  if (!hasBattery()) return () => undefined;
  try {
    const bat = await (navigator as Navigator & { getBattery: () => Promise<BatteryLike> }).getBattery();
    const send = () => on({ level: bat.level, charging: bat.charging });
    send();
    bat.addEventListener('levelchange', send); bat.addEventListener('chargingchange', send);
    return () => { bat.removeEventListener('levelchange', send); bat.removeEventListener('chargingchange', send); };
  } catch {
    return () => undefined;
  }
}
