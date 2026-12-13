import { publicAppUrl } from '../../lib/public-origin.js';

/**
 * Info filters - the time, date, weather and battery on a snap.
 *
 * On Snapchat these started as swipe overlays and grew into stickers: you drag
 * one anywhere, pinch it bigger or smaller, and tap it to see it another way
 * (Celsius or Fahrenheit, a forecast...). PINGO's work the same way. Swipe
 * across the viewfinder to move through them; then the one on screen is an
 * object: drag it, pinch it, tap it for its next style.
 *
 * The styles are PINGO's own sticker language - the story fonts (Manrope,
 * Anton, Yellowtail, Instrument Serif), the white chip with the sweep in its
 * text, the purple-pink-orange sweep itself - and the weather and battery
 * icons are drawn, not emoji, so every phone shows the same thing.
 *
 * ## Drawn once, by one function
 *
 * The overlay on the viewfinder and the overlay baked into the photo or clip
 * are the same `drawInfo` call on two canvases, so what the camera shows is
 * exactly what the snap gets. Everything is laid out on a 1080x1920 card and
 * scaled to the target.
 */

export type InfoKey = 'none' | 'time' | 'date' | 'day' | 'weather' | 'battery' | 'stamp';

export interface InfoFilter { key: InfoKey; name: string; styles: string[] }

export const INFO_FILTERS: InfoFilter[] = [
  { key: 'none', name: 'No info', styles: [] },
  { key: 'time', name: 'Time', styles: ['Bold', 'Chip', 'Clock', 'Retro'] },
  { key: 'date', name: 'Date', styles: ['Calendar', 'Chip', 'Serif'] },
  { key: 'day', name: 'Day', styles: ['Neon', 'Poster', 'Week'] },
  { key: 'weather', name: 'Weather', styles: ['Big', 'Chip', 'Forecast'] },
  { key: 'battery', name: 'Battery', styles: ['Big', 'Chip', 'Ring'] },
  { key: 'stamp', name: 'Film stamp', styles: ['Date', 'Date and time'] },
];

export interface WeatherDay { date: string; code: number; max: number; min: number }
export interface Weather { temp: number; code: number; day: boolean; city?: string; days?: WeatherDay[] }
export interface InfoData { weather?: Weather; battery?: { level: number; charging: boolean } }

/** Where a sticker sits on the 9:16 card (its centre, 0-1 across and down), how big, and which style. */
export interface InfoLook { style: number; x: number; y: number; s: number }
/** A sticker's box on the 1080x1920 card, for finding it under a finger. */
export interface InfoBox { x: number; y: number; w: number; h: number }

export const defaultLook = (key: InfoKey): InfoLook =>
  key === 'stamp' ? { style: 0, x: 0.72, y: 0.86, s: 1 } : { style: 0, x: 0.5, y: key === 'time' ? 0.56 : 0.54, s: 1 };

/** Shown in the picker's previews until the real numbers arrive, so no tile is ever empty. */
export const SAMPLE_DATA: Required<InfoData> = {
  weather: { temp: 24, code: 2, day: true, days: [{ date: '', code: 0, max: 27, min: 18 }, { date: '', code: 61, max: 23, min: 17 }, { date: '', code: 3, max: 25, min: 18 }] },
  battery: { level: 0.76, charging: false },
};

/** Whether this phone tells the page its battery. iPhones do not, so Battery is left off there. */
export const hasBattery = (): boolean => typeof navigator !== 'undefined' && 'getBattery' in navigator;

const DW = 1080, DH = 1920;

// ---- type ----------------------------------------------------------------------

/*
 * Canvas only draws a face the page has loaded, and the story fonts are only
 * declared by the story editor's stylesheet. So the camera registers its own
 * copies of the same self-hosted files, under its own names.
 */
const FACES: [string, string, FontFaceDescriptors?][] = [
  ['PingoCam Manrope', '/fonts/manrope-latin.woff2', { weight: '200 800' }],
  ['PingoCam Anton', '/fonts/anton-latin.woff2'],
  ['PingoCam Yellowtail', '/fonts/yellowtail-latin.woff2'],
  ['PingoCam Serif', '/fonts/instrument-serif-italic-latin.woff2', { style: 'italic' }],
];
let fontsReady: Promise<void> | undefined;
/** Loads the sticker fonts once; resolves when they can be drawn (or when they never will). */
export function loadInfoFonts(): Promise<void> {
  if (fontsReady) return fontsReady;
  if (typeof FontFace === 'undefined' || typeof document === 'undefined') return (fontsReady = Promise.resolve());
  fontsReady = Promise.all(FACES.map(async ([name, url, d]) => {
    try { document.fonts.add(await new FontFace(name, `url(${url})`, d).load()); } catch { /* the fallback face will do */ }
  })).then(() => undefined);
  return fontsReady;
}

type Fam = 'Manrope' | 'Anton' | 'Yellowtail' | 'Serif';
const F = (weight: number, px: number, fam: Fam = 'Manrope', style = '') =>
  `${style} ${weight} ${Math.round(px)}px "PingoCam ${fam}", ${fam === 'Serif' ? 'Georgia, serif' : 'system-ui, sans-serif'}`.trim();

type G = CanvasRenderingContext2D;
const spacing = (g: G, px: number) => { if ('letterSpacing' in g) (g as G & { letterSpacing: string }).letterSpacing = `${px}px`; };
function measure(g: G, s: string, f: string, sp = 0) { g.font = f; spacing(g, sp); const w = g.measureText(s).width; spacing(g, 0); return w; }
function put(g: G, s: string, x: number, y: number, f: string, fill: string | CanvasGradient, sp = 0, align: CanvasTextAlign = 'center') {
  g.font = f; spacing(g, sp); g.textAlign = align; g.fillStyle = fill; g.fillText(s, x, y); spacing(g, 0);
}
/** A font size that keeps `s` within `max` pixels. */
function fit(g: G, s: string, px: number, max: number, fam: Fam = 'Manrope', weight = 800, style = '', sp = 0) {
  const w = measure(g, s, F(weight, px, fam, style), sp);
  return w > max ? (px * max) / w : px;
}

const soft = (g: G, blur = 34, a = 0.38, y = 10) => { g.shadowColor = `rgba(0,0,0,${a})`; g.shadowBlur = blur; g.shadowOffsetX = 0; g.shadowOffsetY = y; };
const flat = (g: G) => { g.shadowColor = 'transparent'; g.shadowBlur = 0; g.shadowOffsetX = 0; g.shadowOffsetY = 0; };

function rr(g: G, x: number, y: number, w: number, h: number, r: number) {
  r = Math.min(r, w / 2, h / 2);
  g.beginPath();
  g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}

/** PINGO's sweep: purple, pink, orange. */
const sweep = (g: G, x0: number, x1: number, y0 = 0, y1 = 0) => {
  const gr = g.createLinearGradient(x0, y0, x1, y1);
  gr.addColorStop(0, '#8b5dff'); gr.addColorStop(0.55, '#e0559b'); gr.addColorStop(1, '#ff9a5a');
  return gr;
};

/** The frosted chip: dark glass with a bright edge, readable on any picture. */
function glass(g: G, x: number, y: number, w: number, h: number, r: number) {
  soft(g, 40, 0.25, 8);
  rr(g, x, y, w, h, r); g.fillStyle = 'rgba(22,20,32,.42)'; g.fill();
  flat(g);
  g.lineWidth = 4; g.strokeStyle = 'rgba(255,255,255,.38)'; rr(g, x + 2, y + 2, w - 4, h - 4, r - 2); g.stroke();
}

/** The white chip, as on PINGO's story stickers. */
function chip(g: G, w: number, h: number) {
  soft(g, 36, 0.28, 10);
  rr(g, -w / 2, -h / 2, w, h, h * 0.34); g.fillStyle = '#fff'; g.fill();
  flat(g);
}

// ---- words and numbers -------------------------------------------------------------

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
  const period = parts.find((p) => p.type === 'dayPeriod')?.value.toUpperCase().replace(/\./g, '');
  return { hm, period };
}

type Sky = 'sun' | 'moon' | 'partly' | 'partly-night' | 'cloud' | 'fog' | 'rain' | 'snow' | 'storm';
const WMO: [number[], Sky, string][] = [
  [[0], 'sun', 'Clear'], [[1], 'partly', 'Mostly clear'], [[2], 'partly', 'Partly cloudy'], [[3], 'cloud', 'Cloudy'],
  [[45, 48], 'fog', 'Foggy'], [[51, 53, 55, 56, 57], 'rain', 'Drizzle'], [[61, 63, 65, 66, 67, 80, 81, 82], 'rain', 'Rain'],
  [[71, 73, 75, 77, 85, 86], 'snow', 'Snow'], [[95, 96, 99], 'storm', 'Storm'],
];
export function weatherFace(code: number, day = true): { sky: Sky; label: string } {
  const hit = WMO.find(([codes]) => codes.includes(code));
  let sky: Sky = hit?.[1] ?? 'cloud';
  if (!day && sky === 'sun') sky = 'moon';
  if (!day && sky === 'partly') sky = 'partly-night';
  return { sky, label: hit?.[2] ?? 'Weather' };
}

/** Fahrenheit only where people read it - the US and a few others. */
const fahrenheit = () => /-(US|LR|MM|BS|BZ|KY|PW)$/i.test(typeof navigator !== 'undefined' ? navigator.language : '');
export const degrees = (c: number) => `${Math.round(fahrenheit() ? c * 9 / 5 + 32 : c)}°`;

// ---- drawn icons ---------------------------------------------------------------------

function sun(g: G, x: number, y: number, s: number) {
  g.save(); g.translate(x, y);
  g.strokeStyle = '#ffc93c'; g.lineCap = 'round'; g.lineWidth = s * 0.07;
  for (let i = 0; i < 8; i++) {
    const a = (i * Math.PI) / 4;
    g.beginPath(); g.moveTo(Math.cos(a) * s * 0.36, Math.sin(a) * s * 0.36); g.lineTo(Math.cos(a) * s * 0.47, Math.sin(a) * s * 0.47); g.stroke();
  }
  const gr = g.createRadialGradient(-s * 0.08, -s * 0.08, 0, 0, 0, s * 0.27);
  gr.addColorStop(0, '#fff1a8'); gr.addColorStop(1, '#ffb21e');
  g.beginPath(); g.arc(0, 0, s * 0.26, 0, Math.PI * 2); g.fillStyle = gr; g.fill();
  g.restore();
}

function moon(g: G, x: number, y: number, s: number) {
  // A crescent: a circle with an offset circle taken out of it, kept inside the first.
  const r = s * 0.3, ox = s * 0.14, oy = -s * 0.1, ir = r * 0.86;
  g.save(); g.translate(x, y);
  g.beginPath(); g.arc(0, 0, r, 0, Math.PI * 2); g.clip();
  g.beginPath();
  g.arc(0, 0, r, 0, Math.PI * 2);
  g.moveTo(ox + ir, oy); g.arc(ox, oy, ir, 0, Math.PI * 2, true);
  g.fillStyle = '#ffe9a8';
  g.fill('nonzero');
  g.restore();
}

function cloud(g: G, x: number, y: number, s: number, tone = '#ffffff', shade = '#dfe3ee') {
  g.save(); g.translate(x, y);
  g.beginPath();
  g.arc(-s * 0.19, s * 0.05, s * 0.19, 0, Math.PI * 2);
  g.moveTo(s * 0.29, -s * 0.07); g.arc(s * 0.02, -s * 0.07, s * 0.27, 0, Math.PI * 2);
  g.moveTo(s * 0.41, s * 0.07); g.arc(s * 0.23, s * 0.07, s * 0.18, 0, Math.PI * 2);
  g.moveTo(-s * 0.19, s * 0.06); g.rect(-s * 0.19, s * 0.06, s * 0.42, s * 0.18);
  const gr = g.createLinearGradient(0, -s * 0.34, 0, s * 0.25);
  gr.addColorStop(0, tone); gr.addColorStop(1, shade);
  g.fillStyle = gr; g.fill('nonzero');
  g.restore();
}

function sky(g: G, kind: Sky, x: number, y: number, s: number) {
  switch (kind) {
    case 'sun': sun(g, x, y, s); break;
    case 'moon': moon(g, x, y, s); break;
    case 'partly': sun(g, x - s * 0.14, y - s * 0.12, s * 0.78); cloud(g, x + s * 0.06, y + s * 0.1, s * 0.86); break;
    case 'partly-night': moon(g, x - s * 0.12, y - s * 0.12, s * 0.8); cloud(g, x + s * 0.06, y + s * 0.1, s * 0.86); break;
    case 'cloud': cloud(g, x, y, s); break;
    case 'fog':
      cloud(g, x, y - s * 0.1, s * 0.86, '#f2f4f8', '#cfd4df');
      g.save(); g.strokeStyle = 'rgba(255,255,255,.9)'; g.lineCap = 'round'; g.lineWidth = s * 0.055;
      for (const [dy, w] of [[0.22, 0.62], [0.33, 0.46]] as const) { g.beginPath(); g.moveTo(x - s * w / 2, y + s * dy); g.lineTo(x + s * w / 2, y + s * dy); g.stroke(); }
      g.restore(); break;
    case 'rain':
    case 'snow':
    case 'storm': {
      const dark = kind === 'storm';
      cloud(g, x, y - s * 0.1, s * 0.92, dark ? '#c9cdd8' : '#ffffff', dark ? '#8e94a3' : '#dfe3ee');
      g.save(); g.lineCap = 'round';
      if (kind === 'rain') {
        g.strokeStyle = '#5ac8fa'; g.lineWidth = s * 0.055;
        for (const dx of [-0.16, 0.02, 0.2]) { g.beginPath(); g.moveTo(x + s * dx, y + s * 0.2); g.lineTo(x + s * (dx - 0.05), y + s * 0.34); g.stroke(); }
      } else if (kind === 'snow') {
        g.fillStyle = '#e6f4ff';
        for (const [dx, dy] of [[-0.16, 0.24], [0.04, 0.33], [0.22, 0.24]] as const) { g.beginPath(); g.arc(x + s * dx, y + s * dy, s * 0.045, 0, Math.PI * 2); g.fill(); }
      } else {
        g.fillStyle = '#ffc93c'; g.beginPath();
        g.moveTo(x + s * 0.04, y + s * 0.1); g.lineTo(x - s * 0.1, y + s * 0.3); g.lineTo(x + s * 0.0, y + s * 0.3);
        g.lineTo(x - s * 0.06, y + s * 0.46); g.lineTo(x + s * 0.14, y + s * 0.22); g.lineTo(x + s * 0.04, y + s * 0.22); g.closePath(); g.fill();
      }
      g.restore(); break;
    }
  }
}

function bolt(g: G, x: number, y: number, s: number, fill: string) {
  g.beginPath();
  g.moveTo(x + s * 0.1, y - s * 0.5); g.lineTo(x - s * 0.32, y + s * 0.08); g.lineTo(x - s * 0.02, y + s * 0.08);
  g.lineTo(x - s * 0.12, y + s * 0.5); g.lineTo(x + s * 0.32, y - s * 0.1); g.lineTo(x + s * 0.02, y - s * 0.1); g.closePath();
  g.fillStyle = fill; g.fill();
}

const batteryTone = (b: { level: number; charging: boolean }) => b.level <= 0.2 && !b.charging ? '#ff4d5e' : b.charging ? '#ffcc4d' : '#3ddc84';

/*
 * The seven-segment digits a film camera burns into the corner. Segments a-g,
 * each a rounded bar, lit or not.
 */
const SEG: Record<string, string> = { 0: 'abcdef', 1: 'bc', 2: 'abdeg', 3: 'abcdg', 4: 'bcfg', 5: 'acdfg', 6: 'acdefg', 7: 'abc', 8: 'abcdefg', 9: 'abcdfg' };
function segments(g: G, s: string, x: number, y: number, h: number, draw = true) {
  const w = h * 0.52, t = h * 0.11, gap = h * 0.22;
  let cx = x;
  for (const ch of s) {
    if (ch === ' ') { cx += gap * 1.6; continue; }
    if (ch === "'") { if (draw) { rr(g, cx, y - h / 2, t, h * 0.26, t / 2); g.fill(); } cx += t + gap * 0.8; continue; }
    if (ch === ':') { if (draw) for (const dy of [-0.2, 0.2]) { g.beginPath(); g.arc(cx + t / 2, y + dy * h, t * 0.6, 0, Math.PI * 2); g.fill(); } cx += t + gap; continue; }
    const on = SEG[ch] ?? '';
    const top = y - h / 2, mid = y, bot = y + h / 2;
    const bar = (seg: string, bx: number, by: number, bw: number, bh: number) => { if (draw && on.includes(seg)) { rr(g, bx, by, bw, bh, t / 2); g.fill(); } };
    bar('a', cx + t * 0.6, top, w - t * 1.2, t);
    bar('g', cx + t * 0.6, mid - t / 2, w - t * 1.2, t);
    bar('d', cx + t * 0.6, bot - t, w - t * 1.2, t);
    bar('f', cx, top + t * 0.6, t, h / 2 - t * 0.9);
    bar('b', cx + w - t, top + t * 0.6, t, h / 2 - t * 0.9);
    bar('e', cx, mid + t * 0.3, t, h / 2 - t * 0.9);
    bar('c', cx + w - t, mid + t * 0.3, t, h / 2 - t * 0.9);
    cx += w + gap;
  }
  return cx - x - gap;
}

// ---- the stickers ----------------------------------------------------------------------
// Each draws centred on (0, 0) and returns its size, or nothing when it has nothing to show.

type Size = { w: number; h: number } | undefined;

function time(g: G, style: number, now: Date): Size {
  const { hm, period } = clock(now);
  if (style === 1) {
    const text = period ? `${hm} ${period}` : hm;
    const f = F(800, 118), tw = measure(g, text, f, -2), w = 56 + 92 + 26 + tw + 60, h = 184;
    chip(g, w, h);
    const ix = -w / 2 + 56 + 46;
    g.save(); g.strokeStyle = sweep(g, ix - 46, ix + 46); g.lineWidth = 13; g.lineCap = 'round';
    g.beginPath(); g.arc(ix, 0, 40, 0, Math.PI * 2); g.stroke();
    const a = ((now.getHours() % 12) + now.getMinutes() / 60) * (Math.PI / 6) - Math.PI / 2, m = now.getMinutes() * (Math.PI / 30) - Math.PI / 2;
    g.beginPath(); g.moveTo(ix, 0); g.lineTo(ix + Math.cos(a) * 18, Math.sin(a) * 18); g.moveTo(ix, 0); g.lineTo(ix + Math.cos(m) * 26, Math.sin(m) * 26); g.stroke();
    g.restore();
    put(g, text, ix + 46 + 26, 42, f, sweep(g, ix, w / 2), -2, 'left');
    return { w, h };
  }
  if (style === 2) {
    const R = 190;
    soft(g, 46, 0.35, 14);
    g.beginPath(); g.arc(0, 0, R, 0, Math.PI * 2); g.fillStyle = '#fff'; g.fill();
    flat(g);
    g.lineWidth = 10; g.strokeStyle = sweep(g, -R, R, -R, R); g.beginPath(); g.arc(0, 0, R - 5, 0, Math.PI * 2); g.stroke();
    g.lineCap = 'round';
    for (let i = 0; i < 60; i++) {
      const a = (i * Math.PI) / 30, big = i % 5 === 0;
      g.strokeStyle = big ? '#1a1822' : '#c8c6d2'; g.lineWidth = big ? (i % 15 === 0 ? 11 : 7) : 3;
      const r0 = big ? R - 46 : R - 34;
      g.beginPath(); g.moveTo(Math.cos(a) * r0, Math.sin(a) * r0); g.lineTo(Math.cos(a) * (R - 22), Math.sin(a) * (R - 22)); g.stroke();
    }
    const hand = (ang: number, len: number, wid: number, col: string | CanvasGradient, tail = 0) => {
      const a = ang - Math.PI / 2;
      g.strokeStyle = col; g.lineWidth = wid;
      g.beginPath(); g.moveTo(-Math.cos(a) * tail, -Math.sin(a) * tail); g.lineTo(Math.cos(a) * len, Math.sin(a) * len); g.stroke();
    };
    const h = now.getHours() % 12, m = now.getMinutes(), s = now.getSeconds();
    soft(g, 8, 0.25, 3);
    hand(((h + m / 60) * Math.PI) / 6, 96, 17, '#1a1822');
    hand(((m + s / 60) * Math.PI) / 30, 140, 11, '#1a1822');
    hand((s * Math.PI) / 30, 152, 5, '#e0559b', 34);
    flat(g);
    g.beginPath(); g.arc(0, 0, 13, 0, Math.PI * 2); g.fillStyle = '#e0559b'; g.fill();
    g.beginPath(); g.arc(0, 0, 5, 0, Math.PI * 2); g.fillStyle = '#fff'; g.fill();
    return { w: R * 2, h: R * 2 };
  }
  if (style === 3) {
    const text = period ? `${hm}${period}` : hm;
    const px = fit(g, text, 300, 880, 'Anton', 400), f = F(400, px, 'Anton'), w = measure(g, text, f, 4), base = px * 0.36;
    g.save(); g.transform(1, 0, -0.14, 1, 0, 0);
    g.lineJoin = 'round'; g.font = f; spacing(g, 4); g.textAlign = 'center';
    for (let i = 12; i >= 1; i--) {
      g.fillStyle = i > 9 ? '#2b1259' : '#6b3cf0';
      g.fillText(text, i * 2.4, base + i * 2.4);
    }
    g.lineWidth = 16; g.strokeStyle = '#140f22'; g.strokeText(text, 0, base);
    g.fillStyle = '#fff'; g.fillText(text, 0, base);
    spacing(g, 0); g.restore();
    return { w: w + 70, h: px * 0.85 };
  }
  // Bold: the big clock.
  const f = F(800, 250), w = measure(g, hm, f, -8);
  const pf = F(800, 76), pw = period ? measure(g, period, pf, 2) + 18 : 0;
  const x0 = -(w + pw) / 2;
  soft(g, 40, 0.42, 10);
  put(g, hm, x0, 90, f, '#fff', -8, 'left');
  if (period) put(g, period, x0 + w + 18, -36, pf, '#fff', 2, 'left');
  flat(g);
  return { w: w + pw + 30, h: 250 };
}

function date(g: G, style: number, now: Date): Size {
  const day = fmtOf('d', { day: 'numeric' }).format(now);
  if (style === 1) {
    const text = fmtOf('wdm', { weekday: 'short', day: 'numeric', month: 'short' }).format(now).toUpperCase();
    const f = F(800, 88), tw = measure(g, text, f, 4), w = tw + 56 * 2 + 50, h = 166;
    glass(g, -w / 2, -h / 2, w, h, h / 2);
    g.beginPath(); g.arc(-w / 2 + 56 + 14, 0, 15, 0, Math.PI * 2); g.fillStyle = sweep(g, -w / 2 + 40, -w / 2 + 90); g.fill();
    soft(g, 12, 0.3, 3);
    put(g, text, -w / 2 + 56 + 50, 31, f, '#fff', 4, 'left');
    flat(g);
    return { w, h };
  }
  if (style === 2) {
    const line = `${day} ${fmtOf('ml', { month: 'long' }).format(now)}`;
    const px = fit(g, line, 200, 920, 'Serif', 400, 'italic');
    soft(g, 34, 0.45, 8);
    put(g, line, 0, 30, F(400, px, 'Serif', 'italic'), '#fff');
    put(g, String(now.getFullYear()), 0, 30 + 96, F(800, 44), 'rgba(255,255,255,.88)', 26);
    flat(g);
    return { w: measure(g, line, F(400, px, 'Serif', 'italic')) + 40, h: px + 140 };
  }
  // Calendar: a small calendar page.
  const w = 340, h = 384, top = -h / 2;
  soft(g, 46, 0.35, 14);
  rr(g, -w / 2, top, w, h, 64); g.fillStyle = '#fff'; g.fill();
  flat(g);
  g.save(); rr(g, -w / 2, top, w, h, 64); g.clip();
  g.fillStyle = sweep(g, -w / 2, w / 2); g.fillRect(-w / 2, top, w, 116);
  g.restore();
  put(g, fmtOf('ms', { month: 'short' }).format(now).toUpperCase().replace('.', ''), 0, top + 82, F(800, 60), '#fff', 10);
  put(g, day, 0, top + 116 + 178, F(800, fit(g, day, 196, w - 60)), '#16141d', -6);
  put(g, fmtOf('ws', { weekday: 'long' }).format(now).toUpperCase(), 0, top + h - 34, F(800, 34), '#8d8a99', 6);
  return { w, h };
}

function weekday(g: G, style: number, now: Date): Size {
  const name = fmtOf('w', { weekday: 'long' }).format(now);
  if (style === 1) {
    const text = name.toUpperCase();
    const px = fit(g, text, 320, 900, 'Anton', 400, '', 6), f = F(400, px, 'Anton'), w = measure(g, text, f, 6), base = px * 0.36;
    g.save(); g.transform(1, 0, -0.1, 1, 0, 0);
    g.font = f; spacing(g, 6); g.textAlign = 'center'; g.lineJoin = 'round';
    soft(g, 30, 0.4, 12);
    g.lineWidth = 30; g.strokeStyle = '#fff'; g.strokeText(text, 0, base);
    flat(g);
    g.fillStyle = sweep(g, -w / 2, w / 2); g.fillText(text, 0, base);
    spacing(g, 0); g.restore();
    return { w: w + 70, h: px * 0.9 };
  }
  if (style === 2) {
    // The week as seven dots, today lit.
    const d = 112, gap = 18, total = d * 7 + gap * 6, letters: string[] = [];
    const monday = new Date(now); monday.setDate(now.getDate() - ((now.getDay() + 6) % 7));
    for (let i = 0; i < 7; i++) { const t = new Date(monday); t.setDate(monday.getDate() + i); letters.push(fmtOf('wn', { weekday: 'narrow' }).format(t)); }
    const today = (now.getDay() + 6) % 7;
    soft(g, 30, 0.42, 8);
    put(g, name, 0, -42, F(800, 104), '#fff', -2);
    flat(g);
    letters.forEach((l, i) => {
      const x = -total / 2 + d / 2 + i * (d + gap), y = 70;
      g.beginPath(); g.arc(x, y, d / 2, 0, Math.PI * 2);
      if (i === today) { soft(g, 24, 0.3, 6); g.fillStyle = '#fff'; g.fill(); flat(g); }
      else { g.fillStyle = 'rgba(22,20,32,.42)'; g.fill(); g.lineWidth = 3; g.strokeStyle = 'rgba(255,255,255,.4)'; g.stroke(); }
      put(g, l, x, y + 18, F(800, 50), i === today ? sweep(g, x - 30, x + 30) : '#fff');
    });
    return { w: total + 20, h: 320 };
  }
  // Neon: the day in script, glowing.
  const px = fit(g, name, 250, 900, 'Yellowtail', 400), f = F(400, px, 'Yellowtail');
  g.save();
  g.shadowColor = '#e0559b'; g.shadowBlur = 60; put(g, name, 0, px * 0.3, f, '#ffd6ec');
  g.shadowColor = '#ff7ac0'; g.shadowBlur = 18; put(g, name, 0, px * 0.3, f, '#fff');
  g.restore();
  return { w: measure(g, name, f) + 80, h: px * 1.05 };
}

function weather(g: G, style: number, w: Weather): Size {
  const { sky: kind, label } = weatherFace(w.code, w.day);
  const temp = degrees(w.temp);
  if (style === 1) {
    const f = F(800, 120), tw = measure(g, temp, f, -3);
    const city = w.city?.toUpperCase(), cf = F(800, 44), cw = city ? measure(g, city, cf, 4) : 0;
    const iw = 130, wd = 46 + iw + 16 + tw + (city ? 34 + 4 + 34 + cw : 0) + 54, h = 184;
    chip(g, wd, h);
    let x = -wd / 2 + 46;
    sky(g, kind, x + iw / 2, -4, iw); x += iw + 16;
    put(g, temp, x, 43, f, sweep(g, x, x + tw), -3, 'left'); x += tw + 34;
    if (city) { g.fillStyle = '#e4e2ea'; g.fillRect(x, -44, 4, 88); put(g, city, x + 38, 16, cf, '#6f6b7d', 4, 'left'); }
    return { w: wd, h };
  }
  if (style === 2 && w.days?.length) {
    const days = w.days.slice(0, 3), W = 940, H = 410;
    glass(g, -W / 2, -H / 2, W, H, 64);
    // now, on the left
    const lx = -W / 2 + 58;
    sky(g, kind, lx + 80, -78, 170);
    soft(g, 14, 0.3, 4);
    put(g, temp, lx, 98, F(800, 132), '#fff', -4, 'left');
    put(g, (w.city ?? label).toUpperCase(), lx + 4, 158, F(800, 34), 'rgba(255,255,255,.8)', 5, 'left');
    flat(g);
    g.fillStyle = 'rgba(255,255,255,.22)'; g.fillRect(-W / 2 + 360, -H / 2 + 50, 3, H - 100);
    // the next three days
    const colW = (W - 380) / 3;
    days.forEach((d, i) => {
      const x = -W / 2 + 380 + colW * i + colW / 2;
      const when = d.date ? new Date(`${d.date}T12:00:00`) : new Date(Date.now() + (i + 1) * 864e5);
      put(g, fmtOf('wd3', { weekday: 'short' }).format(when).toUpperCase().replace('.', ''), x, -110, F(800, 36), 'rgba(255,255,255,.75)', 5);
      sky(g, weatherFace(d.code, true).sky, x, -6, 116);
      put(g, degrees(d.max), x, 112, F(800, 58), '#fff', -1);
      put(g, degrees(d.min), x, 164, F(700, 42), 'rgba(255,255,255,.6)');
    });
    return { w: W, h: H };
  }
  // Big: the sky and the number.
  const f = F(800, 236), tw = measure(g, temp, f, -8), iw = 250, gap = 6, row = iw + gap + tw;
  const sub = (w.city ? `${label} · ${w.city}` : label).toUpperCase();
  const x0 = -row / 2;
  soft(g, 36, 0.35, 10);
  sky(g, kind, x0 + iw / 2, -40, iw);
  put(g, temp, x0 + iw + gap, 44, f, '#fff', -8, 'left');
  put(g, sub, 0, 150, F(800, fit(g, sub, 46, 900, 'Manrope', 800, '', 8)), 'rgba(255,255,255,.92)', 8);
  flat(g);
  return { w: Math.max(row, 600) + 40, h: 400 };
}

function battery(g: G, style: number, b: { level: number; charging: boolean }): Size {
  const pct = `${Math.round(b.level * 100)}%`, tone = batteryTone(b);
  if (style === 1) {
    const f = F(800, 112), tw = measure(g, pct, f, -2), bw = 104, bh = 54, w = 52 + bw + 14 + 28 + tw + 56, h = 176;
    chip(g, w, h);
    const x = -w / 2 + 52;
    g.lineWidth = 8; g.strokeStyle = '#1a1822'; rr(g, x, -bh / 2, bw, bh, 15); g.stroke();
    rr(g, x + bw + 5, -12, 9, 24, 4); g.fillStyle = '#1a1822'; g.fill();
    rr(g, x + 9, -bh / 2 + 9, Math.max(14, (bw - 18) * b.level), bh - 18, 8); g.fillStyle = tone; g.fill();
    if (b.charging) bolt(g, x + bw / 2, 0, 46, '#1a1822');
    put(g, pct, x + bw + 14 + 28, 40, f, '#1a1822', -2, 'left');
    return { w, h };
  }
  if (style === 2) {
    const R = 170;
    soft(g, 30, 0.35, 8);
    g.beginPath(); g.arc(0, 0, R, 0, Math.PI * 2); g.lineWidth = 34; g.strokeStyle = 'rgba(255,255,255,.28)'; g.stroke();
    flat(g);
    g.lineCap = 'round'; g.strokeStyle = tone;
    g.beginPath(); g.arc(0, 0, R, -Math.PI / 2, -Math.PI / 2 + Math.PI * 2 * Math.max(0.02, b.level)); g.stroke();
    soft(g, 18, 0.35, 5);
    put(g, pct, 0, 34, F(800, 112), '#fff', -3);
    if (b.charging) bolt(g, 0, -88, 54, '#ffcc4d');
    else put(g, 'BATTERY', 0, 92, F(800, 30), 'rgba(255,255,255,.8)', 8);
    flat(g);
    return { w: R * 2 + 40, h: R * 2 + 40 };
  }
  // Big: a battery you could pick up.
  const bw = 430, bh = 214, x = -bw / 2 - 16, y = -bh / 2;
  soft(g, 30, 0.38, 10);
  g.lineWidth = 20; g.strokeStyle = '#fff'; rr(g, x, y, bw, bh, 58); g.stroke();
  rr(g, x + bw + 12, -38, 30, 76, 13); g.fillStyle = '#fff'; g.fill();
  flat(g);
  const gr = g.createLinearGradient(0, y, 0, y + bh); gr.addColorStop(0, tone); gr.addColorStop(1, tone === '#3ddc84' ? '#1fb866' : tone);
  rr(g, x + 26, y + 26, Math.max(48, (bw - 52) * b.level), bh - 52, 34); g.fillStyle = gr; g.fill();
  soft(g, 16, 0.45, 4);
  if (b.charging) {
    const tw = measure(g, pct, F(800, 104), -2);
    bolt(g, x + bw / 2 - tw / 2 - 20, 0, 92, '#fff');
    put(g, pct, x + bw / 2 + 28, 38, F(800, 104), '#fff', -2);
  } else put(g, pct, x + bw / 2, 38, F(800, 104), '#fff', -2);
  flat(g);
  return { w: bw + 80, h: bh + 30 };
}

function stamp(g: G, style: number, now: Date): Size {
  const p = (n: number) => String(n).padStart(2, '0');
  const lines = [`'${String(now.getFullYear()).slice(2)} ${p(now.getMonth() + 1)} ${p(now.getDate())}`];
  if (style === 1) lines.push(`${p(now.getHours())}:${p(now.getMinutes())}`);
  const h = 84, lh = 128;
  g.save(); g.transform(1, 0, -0.08, 1, 0, 0);
  g.fillStyle = '#ff8a2a'; g.shadowColor = 'rgba(255,96,0,.9)'; g.shadowBlur = 22;
  const widths = lines.map((l) => segments(g, l, 0, 0, h, false));
  const wMax = Math.max(...widths);
  lines.forEach((l, i) => {
    // Right-aligned, as a camera burns it into the corner.
    const y = (i - (lines.length - 1) / 2) * lh, x = wMax / 2 - widths[i]!;
    segments(g, l, x, y, h);
    g.globalAlpha = 0.35; segments(g, l, x, y, h); g.globalAlpha = 1;
  });
  g.restore();
  return { w: wMax + 60, h: lh * (lines.length - 1) + h + 50 };
}

/**
 * Draws one info filter onto `g`, filling a W x H card (9:16), and returns
 * where it landed on the 1080x1920 card. Nothing is drawn for 'none', or for
 * weather and battery before their numbers are known.
 */
export function drawInfo(g: G, W: number, H: number, key: InfoKey, data: InfoData, look: InfoLook = defaultLook(key), now = new Date(), pop = 1): InfoBox | undefined {
  if (key === 'none') return undefined;
  g.save();
  g.scale(W / DW, H / DH);
  g.translate(look.x * DW, look.y * DH);
  const k = look.s * pop;
  g.scale(k, k);
  g.textBaseline = 'alphabetic';
  let size: Size;
  const style = look.style;
  if (key === 'time') size = time(g, style, now);
  else if (key === 'date') size = date(g, style, now);
  else if (key === 'day') size = weekday(g, style, now);
  else if (key === 'weather') size = data.weather ? weather(g, style, data.weather) : undefined;
  else if (key === 'battery') size = data.battery ? battery(g, style, data.battery) : undefined;
  else size = stamp(g, style, now);
  g.restore();
  if (!size) return undefined;
  return { x: look.x * DW - (size.w * k) / 2, y: look.y * DH - (size.h * k) / 2, w: size.w * k, h: size.h * k };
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

// ---- remembered styles and places ------------------------------------------------

const LOOKS_KEY = 'pingo.cameraInfoLooks';
/** How each info filter was last left: its style, where it sat, how big. */
export function loadLooks(): Partial<Record<InfoKey, InfoLook>> {
  try {
    const raw = JSON.parse(localStorage.getItem(LOOKS_KEY) ?? '{}') as Record<string, InfoLook>;
    const out: Partial<Record<InfoKey, InfoLook>> = {};
    for (const f of INFO_FILTERS) {
      const l = raw[f.key];
      if (l && [l.style, l.x, l.y, l.s].every((n) => typeof n === 'number' && Number.isFinite(n))) {
        out[f.key] = { style: Math.max(0, Math.min(f.styles.length - 1, Math.round(l.style))), x: clamp(l.x, 0, 1), y: clamp(l.y, 0, 1), s: clamp(l.s, 0.45, 2.2) };
      }
    }
    return out;
  } catch { return {}; }
}
export function saveLooks(looks: Partial<Record<InfoKey, InfoLook>>) {
  try { localStorage.setItem(LOOKS_KEY, JSON.stringify(looks)); } catch { /* private mode */ }
}
export const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n));

// ---- the numbers -----------------------------------------------------------------

const WEATHER_KEY = 'pingo.cameraWeather.v2';
const WEATHER_FRESH_MS = 20 * 60_000;

/**
 * The weather where the phone is, now and for the next three days.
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
    if (w.days && !(Array.isArray(w.days) && w.days.every((d) => typeof d.code === 'number' && typeof d.max === 'number' && typeof d.min === 'number'))) delete w.days;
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
