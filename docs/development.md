# Development and verification

## Before making a change

Read the module docs (`//!`) of the Rust file and the rule of the path you change, and the
[architecture](architecture.md). Install Rust (the version of `rust-toolchain.toml`, with `clippy`
and `rustfmt`), Node.js and pnpm (versions in `package.json`) and the
[Tauri system dependencies](https://tauri.app/start/prerequisites/) of your operating system, then:

```bash
pnpm install
pnpm dev                                                   # staging build
CADENWAY_APP_URL=http://app.cadenway.localhost/ pnpm dev   # debug build against the local stack
```

## Minimum checks by change

| Changed                         | Minimum check                                                                                             |
| ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Rust in `src-tauri/src/`        | `pnpm lint`, `pnpm test`                                                                                  |
| Capabilities or configuration   | `pnpm test`, `pnpm tauri build --debug --no-bundle`, with the production config too                       |
| Offline page (`fallback/`)      | `pnpm test:fallback`, then open it with `pnpm dev` while offline                                          |
| Dependencies (Cargo)            | `pnpm lint`, `pnpm test`, `cargo deny --manifest-path src-tauri/Cargo.toml check advisories bans sources` |
| Workflows                       | `actionlint` when installed, and the CI run of the pull request                                           |
| Docs or agent instructions only | Scoped formatting (`pnpm format:check`) and link review                                                   |

## Full local quality gate

Run the commands below from this repository, in order, and stop at the first failure.
`pnpm quality` runs the first four.

```bash
pnpm format:check
pnpm lint
pnpm test
pnpm test:fallback
pnpm tauri build --debug --no-bundle
pnpm tauri build --debug --no-bundle --config src-tauri/tauri.production.conf.json
```

For a focused run, pass a test name filter to Cargo (`pnpm test -- navigation`) or a file to Node
(`node --test fallback/tests/catalog.test.mjs`). Report every command with its result, and say
which checks did not run and why. CI also builds both configurations on Linux, Windows and macOS,
runs `cargo deny` and compares the `.claude` and `.codex` copies of rules and skills.

## Collaboration and release

Branch from `main` (`<type>/<kebab-description>`), commit with Conventional Commits, and open a pull
request that squash-merges after review and green CI. release-please opens the release pull request
and bumps the version in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock`
together; its merge tags the release. Signed installers, the updater and the Deploy workflow come
with the release steps of the plan.
