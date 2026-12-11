---
paths:
  - 'src-tauri/**'
---

# Shell code (src-tauri)

- The shell is thin: it opens the web application, keeps navigation inside its origin, sends every
  other link to the system browser, and remembers the window. Product behavior belongs to the web
  application; a feature that needs the shell is added to the plan before any code.
- `AppTarget` (target.rs) is the only source of the application URL: the staging and production
  builds differ by configuration (`tauri.production.conf.json`), never by `cfg` branches spread in
  the code. A debug build alone may read `CADENWAY_APP_URL`.
- Navigation decisions live in `navigation.rs` as pure functions with unit tests. A new allowed
  origin, scheme or path is a security change: test the refused neighbours too.
- No `unsafe` (`lints.rust.unsafe_code = "forbid"`), no `unwrap()` or `expect()` outside tests and the start-up in `run`, no
  blocking call on the main thread; probes and I/O are async with an explicit timeout.
- Dependencies: Tauri crates and `@tauri-apps/cli` move together on the same minor version. A new
  crate needs a reason in the pull request, a maintained upstream and a clean `cargo deny` check.
- Run `pnpm lint` (clippy, pedantic, warnings denied) and `pnpm test` before delivery; `cargo fmt`
  formats with `src-tauri/rustfmt.toml`.
