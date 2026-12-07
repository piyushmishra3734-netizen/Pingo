import { Capacitor, registerPlugin } from '@capacitor/core';
import { StatusBar } from '@capacitor/status-bar';

/**
 * Full screen for PINGO TV on a phone: when the film is sideways, nothing but
 * the film - no player bar, no status bar, no back / home bar.
 *
 * - Android app: `ImmersivePlugin` hides the system bars (and, from the rotate
 *   tap, turns the screen sideways). An APK from before that plugin falls back
 *   to hiding the status bar alone.
 * - Browser: the Fullscreen API, and a landscape lock once in it. A browser
 *   only allows that from a tap, so turning the phone without tapping still
 *   gives the film the whole page, just with the browser's own bars.
 */

interface ImmersiveNative {
  enter(options: { landscape: boolean }): Promise<void>;
  exit(): Promise<void>;
}

const plugin = registerPlugin<ImmersiveNative>('Immersive');
const native = () => Capacitor.isNativePlatform();

/** A phone (or small tablet) held in the hand: where turning it sideways means "full screen". */
export function isHandheld(): boolean {
  if (typeof window === 'undefined') return false;
  const coarse = window.matchMedia?.('(pointer: coarse)').matches ?? false;
  const short = Math.min(window.screen?.width ?? 0, window.screen?.height ?? 0);
  return coarse && short > 0 && short < 820;
}

type Orientable = ScreenOrientation & { lock?: (o: string) => Promise<void>; unlock?: () => void };
const orientation = (): Orientable | undefined =>
  (typeof screen !== 'undefined' ? (screen.orientation as Orientable | undefined) : undefined);

let held = false;

/**
 * Hides everything but the film. `landscape`: also turn the screen sideways
 * (only from a tap - a browser refuses it otherwise).
 */
export async function enterImmersive(target: HTMLElement | null, landscape: boolean): Promise<void> {
  held = true;
  if (native()) {
    try {
      await plugin.enter({ landscape });
    } catch {
      await StatusBar.hide().catch(() => undefined);
    }
    return;
  }
  if (!landscape) return; // No tap: the browser would refuse full screen.
  try {
    if (target && !document.fullscreenElement) {
      await target.requestFullscreen({ navigationUI: 'hide' } as FullscreenOptions);
    }
    await orientation()?.lock?.('landscape');
  } catch {
    /* refused: the film still has the whole page */
  }
}

export async function exitImmersive(): Promise<void> {
  if (!held) return;
  held = false;
  if (native()) {
    try {
      await plugin.exit();
    } catch {
      await StatusBar.show().catch(() => undefined);
    }
    return;
  }
  try {
    orientation()?.unlock?.();
    if (document.fullscreenElement) await document.exitFullscreen();
  } catch {
    /* already out */
  }
}

/**
 * On a computer, pressing Play goes straight to full screen - the whole page,
 * so PINGO's own bar can sit over the film. A source's own full-screen button
 * often does nothing inside its frame, so the film is not left relying on it.
 *
 * Must run inside the click: a browser only allows full screen from a gesture.
 * Phones are left alone (they go full screen by turning sideways).
 */
export function fullscreenOnPlay(): void {
  if (typeof document === 'undefined' || native() || isHandheld()) return;
  if (!document.fullscreenEnabled || document.fullscreenElement) return;
  void document.documentElement
    .requestFullscreen({ navigationUI: 'hide' } as FullscreenOptions)
    .catch(() => undefined);
}
