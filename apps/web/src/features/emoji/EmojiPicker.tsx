import { useEffect, useRef } from 'react';

import { EmojiPackBar } from '../chat/animated-emoji/EmojiPackBar.js';
import { useAppearance } from '../settings/SettingsContext.js';

/**
 * The emoji picker - emoji-mart (MIT).
 *
 * ## Why the vanilla build rather than `@emoji-mart/react`
 *
 * The React wrapper declares `react@"^16.8 || ^17 || ^18"` and PINGO is on 19,
 * so installing it warns and pins the project to an unmaintained bound. The
 * wrapper is also barely more than what is below - it mounts the vanilla Picker
 * into a ref on mount. Using the core directly removes the peer conflict and
 * the dependency at the same time.
 *
 * ## Data is fetched, not bundled
 *
 * `@emoji-mart/data` is ~1 MB of names, keywords and skin-tone variants for
 * every Unicode emoji. Imported statically it lands in the main bundle for
 * everyone; imported dynamically it arrives the first time somebody opens the
 * picker, which is the only moment it is useful.
 */

export interface EmojiPickerProps {
  onSelect: (emoji: string) => void;
  onClose?: () => void;
}

export function EmojiPicker({ onSelect, onClose }: EmojiPickerProps) {
  const host = useRef<HTMLDivElement>(null);
  const { resolvedTheme } = useAppearance();
  /*
   * The callbacks, read through refs.
   *
   * They used to be effect dependencies, and the composer passes fresh arrow
   * functions on every render - which, in a live chat, is every keystroke,
   * every typing indicator, every message arriving. Each render tore the
   * picker down and built it again, which is what made the panel flicker
   * open and shut until a tab was tapped. Now it is built once per theme.
   */
  const select = useRef(onSelect);
  const close = useRef(onClose);
  select.current = onSelect;
  close.current = onClose;

  useEffect(() => {
    let picker: { remove?: () => void } | undefined;
    let cancelled = false;

    void (async () => {
      const [{ Picker }, data] = await Promise.all([
        import('emoji-mart'),
        import('@emoji-mart/data').then((module) => module.default),
      ]);

      if (cancelled || !host.current) return;

      picker = new Picker({
        data,
        parent: host.current,
        // Follows the app's theme rather than the OS, so it matches the screen
        // it is sitting on when the two disagree.
        theme: resolvedTheme,
        previewPosition: 'none',
        skinTonePosition: 'search',
        navPosition: 'bottom',
        perLine: 8,
        onEmojiSelect: (emoji: { native?: string }) => {
          if (emoji.native) select.current(emoji.native);
        },
        onClickOutside: (event?: Event) => {
          // The button that toggles the panel is not "outside": it closes it itself.
          const inside = '[data-picker-toggle], [data-picker-panel]';
          const target = event?.target as Element | null | undefined;
          if (target?.closest?.(inside)) return;
          /*
           * The path the click took, fixed when it was dispatched. Needed for a
           * button that re-renders away under the click - the animated emoji
           * "Get" becomes a progress bar before this runs, so its detached
           * target is inside nothing and the picker shut on every download.
           */
          const path = event?.composedPath?.() ?? [];
          if (path.some((node) => node instanceof Element && node.matches(inside))) return;
          close.current?.();
        },
      }) as { remove?: () => void };
    })();

    return () => {
      cancelled = true;
      // The Picker appends a custom element; removing the host's children is
      // what actually detaches it.
      if (host.current) host.current.innerHTML = '';
      picker?.remove?.();
    };
    // Rebuilt on theme change - emoji-mart bakes the theme in at construction.
  }, [resolvedTheme]);

  return (
    <div className="flex h-full w-full flex-col">
      {/* Download the animated emoji for offline - above the grid, out of its way. */}
      <EmojiPackBar />
      <div ref={host} className="emoji-picker-host min-h-0 w-full flex-1" />
    </div>
  );
}
