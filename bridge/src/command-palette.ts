/**
 * The script the shell evaluates in the main window when the global shortcut is pressed
 * (src-tauri/src/shortcut.rs): it opens the web application's command palette by sending the
 * palette's own `mod+k` to the document, as `ShortcutsService` (cadenway-webapp) reads a key press,
 * with Cmd on macOS and Ctrl elsewhere.
 *
 * The shell compiles this file (`pnpm build:bridge`) and writes the build's application origin and
 * its protocol in place of `__CADENWAY_PALETTE_CONFIG__`. The shell checks the window's address
 * before it evaluates the script, but the page may navigate in between: the script checks again,
 * at the moment it dispatches, that it runs in the top frame of that origin with that protocol
 * (not a `blob:` page of it), and does nothing anywhere else.
 */

/** What the shell writes in place of the placeholder. */
interface PaletteConfig {
  readonly origin: string;
  readonly protocol: string;
}

declare const __CADENWAY_PALETTE_CONFIG__: PaletteConfig;

((config: PaletteConfig, scope: Window & typeof globalThis): void => {
  const { location } = scope;
  if (scope.top !== scope.self) return;
  if (location.origin !== config.origin || location.protocol !== config.protocol) return;
  const mac = /mac|iphone|ipad|ipod/i.test(scope.navigator.platform);
  scope.document.dispatchEvent(
    new scope.KeyboardEvent('keydown', {
      key: 'k',
      code: 'KeyK',
      ctrlKey: !mac,
      metaKey: mac,
      bubbles: true,
      cancelable: true,
    }),
  );
})(__CADENWAY_PALETTE_CONFIG__, window);
