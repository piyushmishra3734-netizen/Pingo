import React, { useEffect, useRef } from 'react';

/**
 * Pixel paintings for Pingo Wrapped, drawn in code on a tiny canvas and shown
 * large with crisp pixels.
 *
 * Every shape is lit like a real object: a light from the upper left, each
 * colour a ramp of shades, an ordered dither where one shade meets the next,
 * and a dark outline - the way a pixel artist paints, so it has weight and
 * depth instead of looking like a flat icon. Nothing is downloaded.
 */

type Ramp = string[];
type Put = (x: number, y: number, c: string) => void;

// 4x4 ordered dither, -0.5..0.5.
const BAYER = [0, 8, 2, 10, 12, 4, 14, 6, 3, 11, 1, 9, 15, 7, 13, 5].map((v) => (v + 0.5) / 16 - 0.5);
const dither = (x: number, y: number) => BAYER[(y & 3) * 4 + (x & 3)]!;

/** Pick a shade from a ramp for a brightness 0..1, dithered between shades. */
function shade(ramp: Ramp, v: number, x: number, y: number, spread = 0.9): string {
  const i = Math.round(Math.min(1, Math.max(0, v)) * (ramp.length - 1) + dither(x, y) * spread);
  return ramp[Math.min(ramp.length - 1, Math.max(0, i))]!;
}

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return () => (s = (s * 1664525 + 1013904223) >>> 0) / 4294967296;
}

const clamp01 = (v: number) => Math.min(1, Math.max(0, v));

// ---------- the paintings ----------

const NIGHT_SKY: Ramp = ['#0b0d2a', '#141846', '#22205e', '#382a74', '#573585', '#7c4290', '#a85696'];
const DUSK_SKY: Ramp = ['#5d4a9c', '#8a5aa8', '#b76aa8', '#e07f9c', '#f59c8e', '#ffbc8c', '#ffd9a3'];
const BUILDING_NIGHT: Ramp = ['#06071a', '#0c0e28', '#151838', '#20244a'];
const BUILDING_DUSK: Ramp = ['#2a1f4f', '#3a2a63', '#4d3775', '#64468a'];
const WINDOW: Ramp = ['#b8661e', '#ee9b35', '#ffcb63', '#fff0b0'];
const MOON: Ramp = ['#4b4a78', '#7676a8', '#a5a4d0', '#d3d2f1', '#f3f2ff', '#ffffff'];
const SUN: Ramp = ['#ff8a5c', '#ffa463', '#ffc070', '#ffdb8a', '#fff1c2'];

/** A city skyline under the sky, at night or at golden hour. */
function city(put: Put, W: number, H: number, night: boolean, seed: number) {
  const r = rng(seed);
  const sky = night ? NIGHT_SKY : DUSK_SKY;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) put(x, y, shade(sky, Math.pow(y / (H * 0.95), 1.25), x, y));

  // Moon or sun, lit from the upper left, with a soft halo.
  const cx = Math.round(W * 0.72),
    cy = night ? Math.round(H * 0.24) : Math.round(H * 0.5),
    R = night ? 6.5 : 9;
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const dx = x - cx + 0.5,
        dy = y - cy + 0.5,
        d = Math.hypot(dx, dy);
      if (d < R) {
        const nz = Math.sqrt(Math.max(0, 1 - (d / R) ** 2));
        let v = clamp01(0.25 + 0.75 * (-0.55 * (dx / R) - 0.5 * (dy / R) + 0.67 * nz));
        if (night) {
          if (Math.hypot(dx + 2, dy - 1.5) < 1.8 || Math.hypot(dx - 2.5, dy + 2.5) < 1.3) v -= 0.22;
          put(x, y, shade(MOON, v, x, y, 0.7));
        } else put(x, y, shade(SUN, clamp01(0.4 + 0.6 * nz), x, y, 0.7));
      } else if (d < R + (night ? 4 : 6)) {
        const t = 1 - (d - R) / (night ? 4 : 6);
        if (dither(x, y) < t * 0.9 - 0.45) put(x, y, night ? '#5b4a98' : '#ffe0a8');
      }
    }

  if (night)
    for (let i = 0; i < W * 0.6; i++) {
      const x = Math.floor(r() * W),
        y = Math.floor(r() * H * 0.55);
      if (Math.hypot(x - cx, y - cy) < R + 5) continue;
      const big = r() < 0.12;
      put(x, y, big ? '#ffffff' : r() < 0.5 ? '#c9c6ff' : '#8f8bd6');
      if (big) {
        put(x - 1, y, '#8f8bd6');
        put(x + 1, y, '#8f8bd6');
        put(x, y - 1, '#8f8bd6');
        put(x, y + 1, '#8f8bd6');
      }
    }

  const ground = H - 3;
  const ramp = night ? BUILDING_NIGHT : BUILDING_DUSK;
  const row = (far: boolean) => {
    let x = far ? -2 : -1;
    while (x < W) {
      const w = 4 + Math.floor(r() * (far ? 6 : 7));
      const h = Math.floor((far ? 0.3 : 0.18) * H + r() * (far ? 0.22 : 0.3) * H);
      const top = ground - h;
      const spire = !far && r() < 0.18;
      for (let y = top; y < ground; y++)
        for (let i = 0; i < w; i++) {
          const px = x + i;
          if (px < 0 || px >= W) continue;
          const lit = i === w - 1 && !far; // rim light on the side facing the light
          put(px, y, far ? ramp[2]! : lit ? ramp[3]! : y === top ? ramp[2]! : ramp[1]!);
        }
      if (spire) for (let y = top - 4; y < top; y++) put(x + Math.floor(w / 2), y, ramp[2]!);
      if (!far)
        for (let y = top + 2; y < ground - 1; y += 2)
          for (let i = 1; i < w - 1; i += 2)
            if (r() < (night ? 0.42 : 0.16)) {
              const px = x + i;
              if (px >= 0 && px < W) put(px, y, shade(WINDOW, 0.45 + r() * 0.55, px, y, 0));
            }
      x += w + (far ? 0 : r() < 0.3 ? 1 : 0);
    }
  };
  row(true);
  row(false);
  for (let y = ground; y < H; y++) for (let x = 0; x < W; x++) put(x, y, night ? '#05061a' : '#251a45');
  for (let x = 0; x < W; x++) if (dither(x, ground) > 0.3) put(x, ground, night ? '#2a2a5e' : '#7a4f86');
}

/** A record on a turntable, with grooves catching the light. */
function turntable(put: Put, W: number, H: number) {
  const WALL: Ramp = ['#f3c6d8', '#f7d3e1', '#fae0ea', '#fdeef3'];
  const WOOD: Ramp = ['#4a2615', '#6b3a1f', '#8f5228', '#b26c36', '#d08b4e'];
  const VINYL: Ramp = ['#09090f', '#15151f', '#22222f', '#383848', '#5a5a70', '#9a9ab4'];
  const LABEL: Ramp = ['#7c1d4a', '#b0306a', '#e0508c', '#f88ab4'];
  const METAL: Ramp = ['#6b6f80', '#9aa0b4', '#c9cedd', '#f2f4fa'];
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) put(x, y, shade(WALL, 1 - y / H, x, y, 0.5));
  const top = Math.round(H * 0.16),
    bottom = H - 6,
    left = 5,
    right = W - 6;
  for (let y = top; y <= bottom + 3; y++)
    for (let x = left; x <= right; x++) {
      const edge = y > bottom;
      put(x, y, edge ? WOOD[y === bottom + 3 ? 0 : 1]! : shade(WOOD, 0.8 - ((y - top) / (bottom - top)) * 0.4, x, y, 0.35));
    }
  for (let x = left; x <= right; x++) put(x, top, WOOD[4]!);
  // Shadow under the deck.
  for (let x = left + 2; x <= right + 2; x++) put(x, bottom + 4, '#e0a9bf');
  const cx = Math.round(W * 0.42),
    cy = Math.round((top + bottom) / 2) + 1,
    R = Math.min(bottom - top, right - left) * 0.47;
  for (let y = top + 1; y <= bottom; y++)
    for (let x = left; x <= right; x++) if (Math.hypot(x - cx - 1.5, y - cy - 1.5) < R + 0.5) put(x, y, WOOD[0]!);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const dx = x - cx + 0.5,
        dy = y - cy + 0.5,
        d = Math.hypot(dx, dy);
      if (d >= R) continue;
      if (d < R * 0.3) {
        if (d < 1.1) put(x, y, '#e9e5f5');
        else put(x, y, shade(LABEL, clamp01(0.75 - (dx + dy) / (R * 0.6)), x, y, 0.6));
        continue;
      }
      const a = Math.atan2(dy, dx);
      const sheen = Math.pow(Math.max(0, Math.cos(2 * (a + 0.9))), 6);
      const groove = Math.floor(d) % 2 === 0 ? 0.08 : 0;
      put(x, y, shade(VINYL, clamp01(0.12 + groove + sheen * 0.75 - (d > R - 1 ? 0.1 : 0)), x, y, 0.5));
    }
  const px = right - 4,
    py = top + 4;
  for (let y = -2; y <= 2; y++) for (let x = -2; x <= 2; x++) if (x * x + y * y <= 5) put(px + x, py + y, shade(METAL, 0.6 - (x + y) * 0.12, px + x, py + y, 0));
  const ex = Math.round(cx + R * 0.55),
    ey = Math.round(cy + R * 0.2);
  const steps = Math.max(Math.abs(ex - px), Math.abs(ey - py));
  for (let i = 0; i <= steps; i++) {
    const x = Math.round(px + ((ex - px) * i) / steps),
      y = Math.round(py + ((ey - py) * i) / steps);
    put(x, y, METAL[2]!);
    put(x + 1, y, METAL[0]!);
  }
  put(ex, ey, METAL[3]!);
  put(ex - 1, ey, METAL[1]!);
  put(ex, ey + 1, METAL[0]!);
}

/** An old television glowing in a dark room. */
function television(put: Put, W: number, H: number) {
  const WALL: Ramp = ['#120d26', '#181232', '#1f173e', '#271d4b', '#30245a', '#3b2d6b'];
  const CASE: Ramp = ['#3a1e14', '#5a3020', '#7c452c', '#9c5c3a', '#bd7a52'];
  const SCREEN: Ramp = ['#2c5fa8', '#3f86d4', '#63b0ee', '#9fd8ff', '#dff4ff'];
  const L = Math.round(W * 0.2),
    R = Math.round(W * 0.8),
    T = Math.round(H * 0.28),
    B = Math.round(H * 0.8);
  // The wall, lit by the screen.
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const d = Math.hypot((x - W / 2) / (W * 0.55), (y - (T + B) / 2) / (H * 0.6));
      put(x, y, shade(WALL, clamp01(0.15 + (1 - d) * 0.9), x, y, 0.45));
    }
  for (let y = B + 1; y < H; y++) for (let x = 0; x < W; x++) put(x, y, shade(['#0c0920', '#17123a', '#2a2e6e'], 1 - Math.abs(x - W / 2) / (W * 0.45), x, y));
  for (let i = 0; i < 8; i++) {
    put(Math.round(W / 2 - 2 - i * 0.9), T - 1 - i, '#b8b8d0');
    put(Math.round(W / 2 + 2 + i * 0.9), T - 1 - i, '#b8b8d0');
  }
  put(Math.round(W / 2), T - 1, '#d8d8ea');
  for (let y = T; y <= B; y++)
    for (let x = L; x <= R; x++) {
      const v = 0.55 + (y === T || x === L ? 0.35 : 0) - (y === B || x === R ? 0.35 : 0) - ((y - T) / (B - T)) * 0.15;
      put(x, y, shade(CASE, v, x, y, 0.4));
    }
  const sl = L + 3,
    sr = R - 9,
    st = T + 3,
    sb = B - 3;
  for (let y = st; y <= sb; y++)
    for (let x = sl; x <= sr; x++) {
      if ((x === sl || x === sr) && (y === st || y === sb)) continue;
      const u = (x - sl) / (sr - sl),
        w = (y - st) / (sb - st);
      let v = 0.85 - Math.hypot(u - 0.35, w - 0.3) * 0.9;
      if (y % 2 === 1) v -= 0.12;
      put(x, y, shade(SCREEN, v, x, y, 0.6));
    }
  const mx = Math.round((sl + sr) / 2) - 1,
    my = Math.round((st + sb) / 2);
  for (let i = 0; i < 4; i++) for (let j = -i; j <= i; j++) put(mx + 3 - i, my + j, '#ffffff');
  for (const ky of [T + 5, T + 10]) {
    put(R - 5, ky, '#e8d2b8');
    put(R - 4, ky, '#a07c5c');
    put(R - 5, ky + 1, '#a07c5c');
    put(R - 4, ky + 1, '#5a3020');
  }
  for (let y = B + 1; y < B + 4; y++) {
    put(L + 3, y, CASE[0]!);
    put(R - 3, y, CASE[0]!);
  }
}

// ---------- objects (no background, outlined) ----------

const GOLD: Ramp = ['#6b420c', '#94600f', '#c08518', '#e3ab2a', '#f6cc4a', '#ffe58c', '#fff8d6'];
const MARBLE: Ramp = ['#5b4f86', '#7d70ad', '#a598d0', '#cfc5ec', '#f0ebff'];
const RED: Ramp = ['#5c0a25', '#8d1236', '#c41f4b', '#e8395f', '#ff6886', '#ffa9bb', '#ffe5ea'];

function trophy(put: Put, W: number) {
  const cx = W / 2;
  const cupTop = 6,
    cupBottom = 25;
  const half = (y: number): number => {
    if (y >= cupTop && y <= cupBottom) {
      const t = (y - cupTop) / (cupBottom - cupTop);
      return 12.5 * Math.sqrt(Math.max(0, 1 - Math.pow(t, 2.2)));
    }
    if (y > cupBottom && y <= 29) return 2.2;
    if (y > 29 && y <= 31) return 3.6;
    if (y > 31 && y <= 34) return 2.4;
    if (y > 34 && y <= 36) return 7;
    return 0;
  };
  for (let y = 0; y < 48; y++) {
    const h = half(y);
    if (!h) continue;
    for (let x = Math.floor(cx - h); x < Math.ceil(cx + h); x++) {
      const nx = (x + 0.5 - cx) / h;
      let v = 0.62 - 0.5 * nx - 0.12 * Math.abs(nx) ** 3;
      if (nx > -0.62 && nx < -0.38) v += 0.4;
      if (y === cupTop) v = 0.2;
      if (y === cupTop + 1 && Math.abs(nx) < 0.85) v = 0.35;
      put(x, y, shade(GOLD, v, x, y, 0.55));
    }
  }
  for (const side of [-1, 1]) {
    const hx = cx + side * 13.5,
      hy = 12;
    for (let y = hy - 6; y <= hy + 6; y++)
      for (let x = Math.floor(hx - 6); x <= Math.ceil(hx + 6); x++) {
        const d = Math.hypot(x + 0.5 - hx, (y + 0.5 - hy) * 0.9);
        if (d < 3 || d > 5.2) continue;
        if (side * (x + 0.5 - cx) < 11) continue;
        const v = 0.55 - (side * (x + 0.5 - hx)) / 10 - (y - hy) / 14;
        put(x, y, shade(GOLD, v, x, y, 0.5));
      }
  }
  const step = (y0: number, y1: number, hw: number) => {
    for (let y = y0; y <= y1; y++)
      for (let x = Math.floor(cx - hw); x < Math.ceil(cx + hw); x++) {
        const nx = (x + 0.5 - cx) / hw;
        put(x, y, shade(MARBLE, y === y0 ? 0.95 : 0.6 - 0.35 * nx - (y - y0) * 0.04, x, y, 0.5));
      }
  };
  step(37, 41, 10);
  step(42, 46, 12.5);
  for (let x = Math.floor(cx - 4); x < Math.ceil(cx + 4); x++) {
    put(x, 39, shade(GOLD, 0.75 - (x - cx) / 12, x, 39, 0));
    put(x, 40, GOLD[2]!);
  }
}

function heart(put: Put, W: number) {
  const s = W / 2.9;
  for (let y = 0; y < W; y++)
    for (let x = 0; x < W; x++) {
      const u = (x + 0.5 - W / 2) / s,
        v = -((y + 0.5 - W * 0.47) / s);
      const f = Math.pow(u * u + v * v - 1, 3) - u * u * v * v * v;
      if (f > 0) continue;
      const d = Math.hypot(u + 0.48, v - 0.42);
      let b = 0.95 - d * 0.55;
      if (d < 0.18) b = 1.1;
      put(x, y, shade(RED, b, x, y, 0.6));
    }
}

export type Painting = 'night' | 'dusk' | 'record' | 'tv';
export type Thing = 'trophy' | 'heart';

const OUTLINE: Record<Thing, string> = { trophy: '#3a2205', heart: '#3d0516' };

/** Paints a drawing onto a canvas, one cell per pixel, outlining it if asked. */
function paint(canvas: HTMLCanvasElement, draw: (put: Put) => void, W: number, H: number, outline?: string) {
  const ctx = canvas.getContext('2d');
  if (!ctx) return;
  const grid: (string | null)[] = new Array(W * H).fill(null);
  draw((x, y, c) => {
    if (x >= 0 && y >= 0 && x < W && y < H) grid[y * W + x] = c;
  });
  ctx.clearRect(0, 0, W, H);
  const at = (x: number, y: number) => (x >= 0 && y >= 0 && x < W && y < H ? grid[y * W + x] : null);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      let c = grid[y * W + x];
      if (!c && outline && (at(x - 1, y) || at(x + 1, y) || at(x, y - 1) || at(x, y + 1))) c = outline;
      if (c) {
        ctx.fillStyle = c;
        ctx.fillRect(x, y, 1, 1);
      }
    }
}

function useCanvas(draw: (put: Put) => void, W: number, H: number, outline?: string) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    if (ref.current) paint(ref.current, draw, W, H, outline);
  }, [draw, W, H, outline]);
  return ref;
}

/** The same drawings off screen, at their own tiny size, for the share card. */
export function pixelCanvas(what: Thing | Painting, seed = 7): HTMLCanvasElement {
  const c = document.createElement('canvas');
  if (what === 'trophy' || what === 'heart') {
    const W = what === 'trophy' ? 44 : 32,
      H = what === 'trophy' ? 48 : 32;
    c.width = W;
    c.height = H;
    paint(c, (put) => (what === 'trophy' ? trophy(put, W) : heart(put, W)), W, H, OUTLINE[what]);
  } else {
    c.width = 72;
    c.height = 54;
    paint(c, (put) => (what === 'night' || what === 'dusk' ? city(put, 72, 54, what === 'night', seed) : what === 'record' ? turntable(put, 72, 54) : television(put, 72, 54)), 72, 54);
  }
  return c;
}

/** A framed pixel painting, like a small canvas hung on a wall. */
export function PixelPainting({ scene, seed = 7 }: { scene: Painting; seed?: number }) {
  const W = 72,
    H = 54;
  const draw = React.useCallback(
    (put: Put) => {
      if (scene === 'night' || scene === 'dusk') city(put, W, H, scene === 'night', seed);
      else if (scene === 'record') turntable(put, W, H);
      else television(put, W, H);
    },
    [scene, seed],
  );
  const ref = useCanvas(draw, W, H);
  return (
    <div className="wr-painting">
      <canvas ref={ref} width={W} height={H} />
    </div>
  );
}

/** A single lit object standing in the sky, with its shadow below it. */
export function PixelObject({ thing, size = 200, still }: { thing: Thing; size?: number; still?: boolean }) {
  const W = thing === 'trophy' ? 44 : 32;
  const H = thing === 'trophy' ? 48 : 32;
  const draw = React.useCallback((put: Put) => (thing === 'trophy' ? trophy(put, W) : heart(put, W)), [thing, W]);
  const ref = useCanvas(draw, W, H, OUTLINE[thing]);
  return (
    <div className={still ? 'wr-object still' : 'wr-object'} style={{ width: size }}>
      <canvas ref={ref} width={W} height={H} style={{ width: size, height: (size * H) / W }} />
      {!still && <span className="wr-object-shadow" />}
    </div>
  );
}

/** Four-point pixel sparkles that twinkle around a picture. */
export function Sparkles({ count = 5 }: { count?: number }) {
  const spots = [
    { left: '10%', top: '14%', s: 4, d: 0 },
    { left: '86%', top: '8%', s: 3, d: 0.7 },
    { left: '90%', top: '62%', s: 4, d: 1.2 },
    { left: '4%', top: '68%', s: 3, d: 1.7 },
    { left: '30%', top: '0%', s: 2, d: 0.35 },
    { left: '72%', top: '88%', s: 2, d: 1 },
  ].slice(0, count);
  return (
    <>
      {spots.map((p, i) => (
        <span key={i} className="wr-spark" style={{ left: p.left, top: p.top, animationDelay: `${p.d}s`, ['--s' as string]: `${p.s * 3}px` }} />
      ))}
    </>
  );
}
