# Architecture and ownership

The desktop application's structure, what each part owns and where its limits are. The
[desktop application plan](https://claude.ai/artifact/2DDmzqV1WQNzZM9JKhvYRK) is the source of the
decisions; this page says how the repository applies them.

## Purpose and target structure

cadenway-desktop is a Tauri 2 shell around the web application. Its window shows `app.<domain>`
itself, never a copy of it: the session cookie, the cross-site rules, every screen and its copy stay
those of cadenway-webapp. The shell adds its own window and icon, a single instance, the window's
size and position kept between launches, links to other sites opened in the system browser, and
the bundled offline page that tries again on its own.

```text
fallback/        # the offline page the window opens on: index.html, offline.js, offline.css,
                 # locale/messages.json (English) and messages.fr.json (French), tests/
src-tauri/
├─ src/
│  ├─ lib.rs        # start-up: plugins, the main window, navigation handlers
│  ├─ target.rs     # the application address of the build
│  ├─ navigation.rs # where a navigation or a new window may go
│  └─ connect.rs    # the probe the offline page calls before opening the application
├─ capabilities/ # offline-page.json: the bundled page may call `connect`, nothing else
├─ icons/        # generated from assets/app-icon.svg (`pnpm tauri icon`)
├─ tauri.conf.json             # staging: "Cadenway Staging", com.cadenway.desktop.staging
└─ tauri.production.conf.json  # production: "Cadenway", com.cadenway.desktop, merged over it
```

Still to come, in the order of the plan: the system-browser sign-in (its contracts are in
cadenway-api-contracts, the pages in cadenway-webapp), signed builds and the release artifacts, the
updater and the Deploy workflow that writes the update manifest into cadenway-ops, which serves it
on `updates.<domain>`.

## Architectural ownership

- `target.rs` owns the address: `plugins.cadenway.appUrl` of the build, `https` only (plain `http`
  only for a loopback host in a debug build), no credentials, query or fragment.
  `CADENWAY_APP_URL` overrides it in a debug build only.
- `navigation.rs` owns the allowlist: the application's origin, Stripe Checkout and the shell's
  local pages stay in the window; other web and mail links open in the system browser; everything
  else is refused.
- `connect.rs` owns the probe: a GET of the application's address through the system proxy and
  certificate store; a network error, a TLS error or a `5xx` keeps the offline page, anything else
  opens the application. It returns an error kind, never a message: the page owns its copy.
- `lib.rs` wires the plugins (single instance, window state, opener) and the main window. It holds
  no decision of its own.
- `fallback/` owns the offline page and its two catalogs, with the same keys and placeholders.

## Boundaries

- Remote content gets no capability: the only capability file names the bundled page and allows
  `connect`. No `remote` entry, and no shell, file system, HTTP, process or updater permission.
- The shell makes no API call and holds no account data; the web application does.
- Staging and production are separate builds with separate identifiers, so they install side by
  side and share neither cookies nor preferences.
- A release build never reads `CADENWAY_APP_URL`.

## Cross-repository changes

A change that the window shows is a cadenway-webapp change. A change of the sign-in handoff starts
in cadenway-api-contracts, then identity-service, the API gateway and the webapp pages. The update
feed's serving belongs to cadenway-ops; the manifest it serves is written by this repository's
Deploy workflow. Each repository ships through its own pull request.
