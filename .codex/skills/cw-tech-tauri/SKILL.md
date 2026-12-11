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
| What a page may call | `src-tauri/capabilities/*.json` |
| Staging build, production overrides | `src-tauri/tauri.conf.json`, `src-tauri/tauri.production.conf.json` |
| Offline page | `fallback/` |

## Practices

- The web application is remote content. It gets no capability; the IPC bridge serves the bundled
  page only. Prefer a Rust-side behavior (navigation handler, menu, deep link) to a command the
  remote page would call.
- Register `tauri-plugin-single-instance` first. Every plugin gets the least permission set in a
  capability scoped to the window and the local page.
- Configuration merges: `tauri build --config src-tauri/tauri.production.conf.json` overlays the
  production identifier, product name and URL on the base file. Keep the base file the staging
  build so a plain `pnpm build` never produces an application that signs in to production.
- `version` in `tauri.conf.json` points to `../package.json`; release-please writes the version
  there and in `Cargo.toml`. Never set it by hand.
- Check behavior on Linux (WebKitGTK), Windows (WebView2) and macOS (WKWebView): engines differ in
  cookie, storage and media behavior. The CI matrix compiles all three; the pull request reports
  what was run by hand and where.

Consult the official documentation for the version in `Cargo.toml` and `package.json`:
https://v2.tauri.app/.
