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
  `take_verifier`, `open_external`), grouped in the `bridge` set of `permissions/bridge.toml`.
  Only `capabilities/remote-app*.json` declare `remote` URLs: exactly the build's origin, the main
  window, `"local": false` and the `bridge` set alone; `app.security.capabilities` of each build
  enables its own file. No core or plugin permission reaches the page.
- Each bridge command checks again that the main window shows the application's origin; no command
  relies on the page origin as its sole protection, and none takes a URL, path or command it
  passes on unchecked. A new bridge method is a new command, added to the set, with the contract
  of the web application first.
- Never grant a `shell`, `fs`, `http`, `process` or `updater` permission to a page. Updates run from
  Rust; links open through the opener plugin from Rust, after the navigation decision.
- Keep the content security policy of the bundled page strict (`'self'`, the IPC origins); a new
  source in `connect-src` or `script-src` needs a reason in the pull request.
- Plugins are registered in `lib.rs` with their least capability. Review each plugin's default
  permission set before adding it, and list what the change grants in the pull request.
- The guard hook refuses the forbidden permissions, `remote` URLs outside `remote-app*.json` and
  any other grant in them mechanically; that does not
  replace a review with `/cw-security-review`.
