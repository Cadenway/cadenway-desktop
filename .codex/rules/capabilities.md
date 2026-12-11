---
paths:
  - 'src-tauri/capabilities/**'
  - 'src-tauri/tauri*.conf.json'
  - 'src-tauri/src/lib.rs'
---

# Capabilities and the IPC bridge

- Only the bundled offline page reaches the shell, and only through its own `connect` command
  (`capabilities/offline-page.json`). The web application is remote content: no capability declares
  `remote` URLs, and no command checks the page origin as its sole protection.
- Never grant a `shell`, `fs`, `http`, `process` or `updater` permission to a page. Updates run from
  Rust; links open through the opener plugin from Rust, after the navigation decision.
- Keep the content security policy of the bundled page strict (`'self'`, the IPC origins); a new
  source in `connect-src` or `script-src` needs a reason in the pull request.
- Plugins are registered in `lib.rs` with their least capability. Review each plugin's default
  permission set before adding it, and list what the change grants in the pull request.
- The guard hook refuses the forbidden permissions and `remote` URLs mechanically; that does not
  replace a review with `/cw-security-review`.
