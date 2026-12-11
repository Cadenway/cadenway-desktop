---
paths:
  - 'fallback/**'
---

# Offline page (fallback/)

- The page the window opens on before the web application answers, and whenever it cannot be
  reached. It is static HTML, CSS and an ES module with no build step and no dependency.
- It calls one command, `connect`, through `window.__TAURI_INTERNALS__`; the shell decides what
  opens. The page never stores data, never reads the user's files and never shows remote content.
- Copy lives in `locale/messages.json` (English) and `locale/messages.fr.json`; markup refers to it
  with `data-message`, the script with `text(key)`. A new refusal reason of the shell needs its
  message here, or falls back to `failed`.
- The live region (`role="status"`) announces state changes only; the countdown stays outside it.
  Colors follow the system theme; focus stays visible on the retry button.
- `pnpm test:fallback` checks catalog parity, used keys, the reasons of `ConnectError` and that no
  French text leaves the French catalog.
