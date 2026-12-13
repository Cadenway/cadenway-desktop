---
paths:
  - 'src-tauri/capabilities/**'
  - 'src-tauri/permissions/**'
  - 'src-tauri/tauri*.conf.json'
  - 'src-tauri/src/lib.rs'
  - 'src-tauri/src/bridge.rs'
  - 'bridge/**'
---

# Capabilities and the IPC bridge

- The bundled offline page reaches the shell only through its own `connect` command
  (`capabilities/offline-page.json`).
- The web application is remote content and gets no capability, with one exception: the build's
  application origin, and only it, may call the shell's own bridge commands (`begin_sign_in`,
  `take_verifier`, `open_external`, `notify`, `set_badge`, `get_preferences`, `set_preferences`),
  grouped in the `bridge` set of `permissions/bridge.toml`. The release builds, whose updater is
  configured, also let it call the update commands (`await_update`, `restart_to_update`,
  `check_for_updates`), the `bridge-updates` set, through `remote-app*-updates.json`, which only
  the updater configurations (`tauri*.updater.conf.json`) enable.
  Only `capabilities/remote-app*.json` declare `remote` URLs: exactly the build's origin, the main
  window, `"local": false` and the `bridge` set alone (`bridge-updates` alone in
  `remote-app*-updates.json`); `app.security.capabilities` of each build
  enables its own file. No core or plugin permission reaches the page.
- Each bridge command requires the launch's bridge token, which only the init script of the top
  frame holds, and checks again that the main window shows the application's origin with its own
  scheme; no command relies on the page origin as its sole protection, and none takes a URL, path
  or command it passes on unchecked. `take_verifier` answers the completion page only. Every
  argument is checked in Rust with the web application's own limits, and the shared cases of
  `bridge/contract/desktop-arguments.json` or `external-urls.json` run against both sides. A new
  bridge method is a new command, added to the set, with the contract of the web application first.
- The notification, store, autostart, global shortcut and updater plugins are driven from Rust only: no
  capability grants any of their permissions, to any page. No plugin script runs in a page: the
  notification plugin is registered through `notification::plugin`, without its
  `window.Notification` shim, and a Rust test keeps it that way.
- Never grant a `shell`, `fs`, `http`, `process` or `updater` permission to a page. Updates run from
  Rust; links open through the opener plugin from Rust, after the navigation decision.
- Keep the content security policy of the bundled page strict (`'self'`, the IPC origins); a new
  source in `connect-src` or `script-src` needs a reason in the pull request.
- Plugins are registered in `lib.rs` with their least capability. Review each plugin's default
  permission set before adding it, and list what the change grants in the pull request.
- The guard hook checks each capability file as the whole file a write leaves: the forbidden
  permissions, `remote` outside `remote-app*.json`, and in them anything but one capability for
  the `main` window with `"local": false`, permissions `["bridge"]` (`["bridge-updates"]` in
  `remote-app*-updates.json`) and one `https://<host>/*` URL.
  That does not replace a review with `/cw-security-review`.
