---
name: cw-tech-tauri
description: "Build or review the Tauri 2 shell of cadenway-desktop: windows, navigation, commands, capabilities, plugins, configuration and builds."
---

# Tauri 2 for Cadenway

cadenway-desktop is a thin Tauri 2 shell around the remote web application. Read the
[desktop app plan](https://claude.ai/artifact/2DDmzqV1WQNzZM9JKhvYRK) before changing what the shell
does; the plan settles the remote-webapp model, the system-browser sign-in, the update feed and the
side-by-side staging and production builds.

## Where things live

| Concern | File |
| --- | --- |
| Builder, plugins, window events | `src-tauri/src/lib.rs` |
| Application URL per build, debug override | `src-tauri/src/target.rs` |
| Which navigation stays, opens outside or is blocked | `src-tauri/src/navigation.rs` |
| Probe and `connect` command of the offline page | `src-tauri/src/connect.rs` |
| PKCE attempt of the sign-in | `src-tauri/src/handoff.rs` |
| Links of the build's scheme | `src-tauri/src/deeplink.rs` |
| `window.cadenwayDesktop`: init script, commands | `bridge/src/`, `src-tauri/src/bridge.rs` |
| Notifications and their clicks | `src-tauri/src/notification.rs` |
| Unread count on the icon, Windows overlay | `src-tauri/src/badge.rs` |
| Desktop settings, login item | `src-tauri/src/preferences.rs` |
| Global shortcut, the palette script it runs | `src-tauri/src/shortcut.rs`, `bridge/src/command-palette.ts` |
| Tray icon and menu, its labels | `src-tauri/src/tray.rs`, `src-tauri/src/locale.rs`, `src-tauri/locale/` |
| Arguments both sides check alike | `bridge/contract/desktop-arguments.json`, `bridge/contract/external-urls.json` |
| What a page may call | `src-tauri/capabilities/*.json`, `src-tauri/permissions/bridge.toml` |
| Staging build, production overrides | `src-tauri/tauri.conf.json`, `src-tauri/tauri.production.conf.json` |
| Offline page | `fallback/` |

## Practices

- The web application is remote content. It gets no capability but the `bridge` permission set
  (`window.cadenwayDesktop`, `capabilities/remote-app*.json`), for its own origin only. Prefer a
  Rust-side behavior (navigation handler, menu, deep link) to a new bridge command; a new one
  follows the web application's `DesktopBridge` contract and checks its caller's origin.
- Register `tauri-plugin-single-instance` first. Every plugin gets the least permission set in a
  capability scoped to the window and the local page; a plugin the shell drives from Rust only
  (notification, store, autostart, global shortcut) gets none, and a page script such a plugin
  would add is left out (`notification::plugin`). A script the shell evaluates in the page checks
  its frame, origin and protocol itself when it acts, not only before `eval`.
- A change of settings lands whole or not at all; undo the system's part at the first failure.
- A plugin call that waits for the main thread (the global shortcut on macOS) runs in an `async`
  command or a spawned task, never while holding a lock the main thread takes.
- Platform code stays behind the smallest `cfg`; the branches the local system does not compile
  are listed in the pull request.
- Configuration merges: `tauri build --config src-tauri/tauri.production.conf.json` overlays the
  production identifier, product name, executable name (`mainBinaryName`), scheme and URL on the
  base file; `tauri.dev.conf.json` gives `pnpm dev` its own identifier, name and scheme. Keep the base file the staging
  build so a plain `pnpm build` never produces an application that signs in to production.
- `version` in `tauri.conf.json` points to `../package.json`; release-please writes the version
  there and in `Cargo.toml`. Never set it by hand.
- Check behavior on Linux (WebKitGTK), Windows (WebView2) and macOS (WKWebView): engines differ in
  cookie, storage and media behavior. The CI matrix compiles all three; the pull request reports
  what was run by hand and where.

Consult the official documentation for the version in `Cargo.toml` and `package.json`:
https://v2.tauri.app/.
