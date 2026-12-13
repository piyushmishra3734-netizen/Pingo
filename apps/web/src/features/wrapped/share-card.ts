import { Capacitor } from '@capacitor/core';
import { Share } from '@capacitor/share';
import { isNative } from '../native/shell.js';
import { saveImage } from '../native/save-image.js';
import { pixelCanvas } from './PixelArt.js';
import { persona, topPercent, type WrappedStats } from './wrapped-api.js';

/**
 * The picture someone shares from Pingo Wrapped.
 *
 * A story-sized image (1080 x 1920), because that is where a year-in-review
 * gets posted: Instagram and WhatsApp status take it full screen, and every
 * chat app shows it as a clean tall card. It is the last page of Wrapped as one
 * still: the same sky, the same lit trophy, the same two typefaces, and only
 * the four facts someone would actually show off. The address sits at the
 * bottom so whoever sees it knows where to get their own.
 */

const W = 1080;
const H = 1920;
const INK = '#18171c';
const INK_2 = '#4a4752';
const INK_3 = '#8a8693';
const SERIF = '"Instrument Serif", "Times New Roman", serif';
const SANS = 'Inter, -apple-system, Roboto, sans-serif';
export const SITE = 'pingochat.xyz';

const n = (v: number) => v.toLocaleString('en-IN');

function decode(text: string): string {
  if (!text || !text.includes('&')) return text;
  const el = document.createElement('textarea');
  el.innerHTML = text;
  return el.value;
}

function loadImage(src: string): Promise<HTMLImageElement | null> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => resolve(null);
    img.src = src;
  });
}

/** Breaks text into lines that fit, for the one sentence under the title. */
function lines(ctx: CanvasRenderingContext2D, text: string, max: number): string[] {
  const out: string[] = [];
  let line = '';
  for (const word of text.split(' ')) {
    const next = line ? `${line} ${word}` : word;
    if (ctx.measureText(next).width > max && line) {
      out.push(line);
      line = word;
    } else line = next;
  }
  if (line) out.push(line);
  return out;
}

/** Shortens a value with an ellipsis until it fits. */
function fit(ctx: CanvasRenderingContext2D, text: string, max: number): string {
  if (ctx.measureText(text).width <= max) return text;
  let t = text;
  while (t.length > 1 && ctx.measureText(`${t}…`).width > max) t = t.slice(0, -1);
  return `${t.trimEnd()}…`;
}

export async function renderShareCard(s: WrappedStats): Promise<Blob> {
  await Promise.all([
    document.fonts.load(`400 110px ${SERIF}`),
    document.fonts.load(`500 38px ${SANS}`),
    document.fonts.load(`600 38px ${SANS}`),
  ]).catch(() => undefined);

  const canvas = document.createElement('canvas');
  canvas.width = W;
  canvas.height = H;
  const ctx = canvas.getContext('2d')!;

  // Sky: three soft colours, blurred, melting into white.
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, W, H);
  ctx.save();
  ctx.filter = 'blur(140px)';
  for (const [x, y, r, c] of [
    [180, 160, 620, '#fdba8c'],
    [960, 360, 640, '#f5a8d4'],
    [420, 820, 560, '#c4b5fd'],
  ] as const) {
    ctx.fillStyle = c;
    ctx.beginPath();
    ctx.arc(x, y, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
  const fade = ctx.createLinearGradient(0, 760, 0, 1260);
  fade.addColorStop(0, 'rgba(255,255,255,0)');
  fade.addColorStop(1, 'rgba(255,255,255,1)');
  ctx.fillStyle = fade;
  ctx.fillRect(0, 760, W, H - 760);

  // Film grain.
  const tile = document.createElement('canvas');
  tile.width = tile.height = 256;
  const tctx = tile.getContext('2d')!;
  const noise = tctx.createImageData(256, 256);
  for (let i = 0; i < noise.data.length; i += 4) {
    const v = Math.random() * 255;
    noise.data[i] = noise.data[i + 1] = noise.data[i + 2] = v;
    noise.data[i + 3] = 255;
  }
  tctx.putImageData(noise, 0, 0);
  ctx.save();
  ctx.globalAlpha = 0.07;
  ctx.globalCompositeOperation = 'overlay';
  ctx.fillStyle = ctx.createPattern(tile, 'repeat')!;
  ctx.fillRect(0, 0, W, 1300);
  ctx.restore();

  // Header: the mark, the name, the year.
  const icon = await loadImage('/pingo-icon.png');
  if (icon) {
    ctx.save();
    ctx.beginPath();
    ctx.roundRect(90, 164, 76, 76, 20);
    ctx.clip();
    ctx.drawImage(icon, 90, 164, 76, 76);
    ctx.restore();
  }
  ctx.fillStyle = INK;
  ctx.textBaseline = 'middle';
  ctx.font = `600 38px ${SANS}`;
  ctx.fillText('PINGO Wrapped', 190, 203);
  ctx.textAlign = 'right';
  ctx.font = `400 64px ${SERIF}`;
  ctx.fillText(String(s.year), W - 90, 206);
  ctx.textAlign = 'left';

  // The trophy, lit, with a soft light behind it and its shadow below.
  const halo = ctx.createRadialGradient(W / 2, 560, 0, W / 2, 560, 420);
  halo.addColorStop(0, 'rgba(255,255,255,0.9)');
  halo.addColorStop(0.45, 'rgba(255,255,255,0.35)');
  halo.addColorStop(1, 'rgba(255,255,255,0)');
  ctx.fillStyle = halo;
  ctx.fillRect(0, 100, W, 920);
  const trophy = pixelCanvas('trophy');
  const scale = 10;
  const tw = trophy.width * scale,
    th = trophy.height * scale;
  const tx = (W - tw) / 2,
    ty = 330;
  const shadow = ctx.createRadialGradient(W / 2, ty + th + 40, 0, W / 2, ty + th + 40, 200);
  shadow.addColorStop(0, 'rgba(60,24,80,0.28)');
  shadow.addColorStop(1, 'rgba(60,24,80,0)');
  ctx.save();
  ctx.translate(W / 2, ty + th + 40);
  ctx.scale(1, 0.12);
  ctx.translate(-W / 2, -(ty + th + 40));
  ctx.fillStyle = shadow;
  ctx.fillRect(W / 2 - 220, ty + th + 40 - 220, 440, 440);
  ctx.restore();
  ctx.imageSmoothingEnabled = false;
  ctx.save();
  ctx.shadowColor = 'rgba(60,24,80,0.25)';
  ctx.shadowBlur = 50;
  ctx.shadowOffsetY = 30;
  ctx.drawImage(trophy, tx, ty, tw, th);
  ctx.restore();
  // A few pixel sparkles.
  ctx.fillStyle = '#fff';
  for (const [x, y, u] of [
    [250, 330, 12],
    [840, 300, 9],
    [870, 700, 12],
    [210, 760, 8],
  ] as const) {
    ctx.fillRect(x - u / 2, y - (u * 3) / 2, u, u * 3);
    ctx.fillRect(x - (u * 3) / 2, y - u / 2, u * 3, u);
  }

  // The award.
  const me = persona(s);
  const first = (s.name ?? '').split(' ')[0] || 'My';
  ctx.textAlign = 'center';
  ctx.fillStyle = INK_3;
  ctx.font = `500 34px ${SANS}`;
  ctx.fillText(`${first === 'My' ? 'My' : `${first}'s`} ${s.year} award`, W / 2, 1010);
  ctx.fillStyle = INK;
  ctx.font = `400 112px ${SERIF}`;
  ctx.fillText(fit(ctx, me.title, W - 160), W / 2, 1100);
  ctx.fillStyle = INK_2;
  ctx.font = `400 36px ${SANS}`;
  // Two even lines rather than a long one and an orphan.
  let body = lines(ctx, me.line, W - 260);
  if (body.length === 2) body = lines(ctx, me.line, Math.ceil(ctx.measureText(me.line).width / 2) + 60);
  body
    .slice(0, 2)
    .forEach((l, i) => ctx.fillText(l, W / 2, 1190 + i * 50));

  // Four facts, on hairlines.
  const top = topPercent(s);
  const facts: Array<[string, string]> = [['Messages', n(s.messages)]];
  if (top != null) facts.push(['On PINGO', `Top ${top}%`]);
  if (s.top_friends[0]) facts.push(['Person of the year', s.top_friends[0].name]);
  if (s.top_songs[0]) facts.push(['Song of the year', decode(s.top_songs[0].name)]);
  if (facts.length < 4) facts.push(['Days active', n(s.active_days)]);
  const y0 = 1370;
  facts.slice(0, 4).forEach(([label, value], i) => {
    const y = y0 + i * 96;
    if (i > 0) {
      ctx.fillStyle = 'rgba(24,23,28,0.09)';
      ctx.fillRect(110, y - 48, W - 220, 2);
    }
    ctx.textAlign = 'left';
    ctx.fillStyle = INK;
    ctx.font = `500 38px ${SANS}`;
    ctx.fillText(label, 110, y);
    ctx.textAlign = 'right';
    ctx.fillStyle = INK_3;
    ctx.font = `400 38px ${SANS}`;
    ctx.fillText(fit(ctx, value, 430), W - 110, y);
  });

  // Where to get one.
  ctx.textAlign = 'center';
  ctx.fillStyle = INK_3;
  ctx.font = `400 30px ${SANS}`;
  ctx.fillText(`Get your year on PINGO  ·  ${SITE}`, W / 2, H - 200);

  return new Promise((resolve, reject) => canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('No image'))), 'image/jpeg', 0.93));
}

async function toBase64(blob: Blob): Promise<string> {
  const buffer = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let i = 0; i < buffer.length; i += 8192) binary += String.fromCharCode(...buffer.subarray(i, i + 8192));
  return btoa(binary);
}

export function shareText(s: WrappedStats): string {
  const top = topPercent(s);
  return `My ${s.year} on PINGO: ${n(s.messages)} messages${top != null ? `, top ${top}%` : ''}, and "${persona(s).title}". Get yours: https://${SITE}`;
}

/**
 * Hands the picture to the phone's share sheet, whichever way this build can:
 * the app's own bridge (picture + words, newer app versions), the browser's
 * share with files, or - on an older app - the words alone through the
 * system share sheet.
 *
 * @returns 'image' when the picture went, 'text' when only words could.
 */
export async function shareCard(blob: Blob, s: WrappedStats): Promise<'image' | 'text' | 'none'> {
  const text = shareText(s);
  const bridge = window.AndroidShare;
  if (isNative() && bridge?.shareImage) {
    try {
      if (bridge.shareImage(await toBase64(blob), blob.type || 'image/jpeg', text)) return 'image';
    } catch {
      /* fall through */
    }
  }
  const file = new File([blob], `pingo-wrapped-${s.year}.jpg`, { type: blob.type || 'image/jpeg' });
  try {
    if (navigator.canShare?.({ files: [file] })) {
      await navigator.share({ files: [file], text });
      return 'image';
    }
  } catch (e) {
    if ((e as Error)?.name === 'AbortError') return 'none';
  }
  try {
    if (Capacitor.isPluginAvailable('Share')) {
      await Share.share({ text, dialogTitle: 'Share your year' });
      return 'text';
    }
    if (navigator.share) {
      await navigator.share({ text });
      return 'text';
    }
    await navigator.clipboard.writeText(text);
    return 'text';
  } catch {
    return 'none';
  }
}

export function saveCard(blob: Blob, year: number): Promise<boolean> {
  return saveImage(blob, `pingo-wrapped-${year}.jpg`);
}
