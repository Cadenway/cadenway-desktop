# cadenway-desktop

cadenway-desktop is the Cadenway application for macOS, Windows and Linux: a Tauri 2 shell around
the web application. The window shows `app.<domain>` itself, never a copy of it, so the session
cookie, the cross-site rules and every screen stay those of the web application. The shell adds what
a browser tab cannot: its own window and icon, a single instance, the window's size and position
kept between launches, links to other sites opened in the system browser, and an offline page that
tries again on its own.

```text
fallback/        ← the offline page the window opens on, and its English and French catalogs
src-tauri/
├─ src/          ← the shell: target address, navigation allowlist, the `connect` command
├─ capabilities/ ← what the bundled page may call (only `connect`)
├─ icons/        ← generated from assets/app-icon.svg
├─ tauri.conf.json             ← staging build: "Cadenway Staging", app.staging.cadenway.com
└─ tauri.production.conf.json  ← production build: "Cadenway", app.cadenway.com
```

## Getting started

Requirements: Rust (the version in `rust-toolchain.toml`), Node.js LTS and pnpm (versions in
`package.json`), and the [Tauri system dependencies](https://tauri.app/start/prerequisites/) of your
operating system.

```bash
pnpm install
pnpm dev                                  # the staging build, against app.staging.cadenway.com
CADENWAY_APP_URL=http://app.cadenway.localhost/ pnpm dev   # debug builds only: the local stack
```

## Checks

Run the narrowest check first; CI runs them all on every pull request, and builds the shell on
Linux, Windows and macOS.

```bash
pnpm format:check
pnpm lint            # cargo clippy, warnings refused
pnpm test            # cargo test
pnpm test:fallback   # the offline page
pnpm tauri build --debug --no-bundle
```

## Contributing

- [Contributing guide](CONTRIBUTING.md): branches, commits, pull requests, releases.
- [Code of conduct](CODE_OF_CONDUCT.md), [security policy](SECURITY.md), [getting help](SUPPORT.md).
- AI assistants follow [AGENTS.md](../AGENTS.md); Claude Code also reads [CLAUDE.md](../CLAUDE.md) and the
  tooling described in [.claude/README.md](../.claude/README.md).

## License

This repository is proprietary. See [LICENSE](../LICENSE) for the rights and restrictions that apply.
