# Development and verification

## Before making a change

Read the module docs (`//!`) of the Rust file and the rule of the path you change, and the
[architecture](architecture.md). Install Rust (the version of `rust-toolchain.toml`, with `clippy`
and `rustfmt`), Node.js and pnpm (versions in `package.json`) and the
[Tauri system dependencies](https://tauri.app/start/prerequisites/) of your operating system, then:

```bash
pnpm install
pnpm dev                                                   # staging site, Cadenway Dev app, cadenway-dev:// links
CADENWAY_APP_URL=http://app.cadenway.localhost/ pnpm dev   # debug build against the local stack
```

`pnpm dev` registers the `cadenway-dev` scheme for the debug build on Windows and Linux, so a link
such as `cadenway-dev://open?path=/` reaches it. The desktop settings of a debug build live in its
own application data folder (`preferences.json`); turning "Launch at login" on in a debug build
registers the debug executable, so turn it off again before deleting `target/`. On Windows a
debug build's notifications show under PowerShell's name, and on macOS under Terminal's: the
installed builds show their own. Every cargo and Tauri command needs the compiled
bridge script: `pnpm lint`, `pnpm test` and the Tauri commands run `pnpm build:bridge` first; a
plain `cargo` command without it stops with that instruction.

## Minimum checks by change

| Changed                         | Minimum check                                                                                             |
| ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| Rust in `src-tauri/src/`        | `pnpm lint`, `pnpm test`                                                                                  |
| Bridge (`bridge/`)              | `pnpm lint:bridge`, `pnpm test:bridge`, `pnpm test:contract`, `pnpm test`                                 |
| Platform code (`cfg`)           | `pnpm lint`, `pnpm test`; the other systems compile in CI only                                            |
| Capabilities or configuration   | `pnpm test`, `pnpm tauri build --debug --no-bundle`, with the production config too                       |
| Offline page (`fallback/`)      | `pnpm test:fallback`, then open it with `pnpm dev` while offline                                          |
| Dependencies (Cargo)            | `pnpm lint`, `pnpm test`, `cargo deny --manifest-path src-tauri/Cargo.toml check advisories bans sources` |
| Workflows                       | `pnpm test:release`, `actionlint` and `zizmor` when installed, and the CI run of the pull request         |
| Docs or agent instructions only | Scoped formatting (`pnpm format:check`) and link review                                                   |

## Full local quality gate

Run the commands below from this repository, in order, and stop at the first failure.
`pnpm quality` runs the first seven.

```bash
pnpm format:check
pnpm lint            # the bridge's type check and build, then clippy
pnpm test            # the bridge's build, then cargo test
pnpm test:fallback
pnpm test:bridge     # the init script in a sandboxed page
pnpm test:contract   # the init script against the web application's DesktopBridge port
pnpm test:release    # release.yml's assets, manifests, checksums, signing; deploy.yml's checks
pnpm tauri build --debug --no-bundle
pnpm tauri build --debug --no-bundle --config src-tauri/tauri.production.conf.json
pnpm tauri build --debug --no-bundle --config src-tauri/tauri.dev.conf.json
```

For a focused run, pass a test name filter to Cargo (`pnpm test -- navigation`) or a file to Node
(`node --test fallback/tests/catalog.test.mjs`, `node --test bridge/src/cadenway-desktop.spec.ts`
after `pnpm build:bridge`).

`pnpm test:contract` runs against the web application's port as copied in
`bridge/contract/webapp/`, at the commit `source.json` pins, and checks each copy against its Git
blob id. To follow a newer web application, copy each listed file at the new commit
(`gh api "repos/Cadenway/cadenway-webapp/contents/<path>?ref=<commit>" -H "Accept: application/vnd.github.raw"`),
record the commit and the blob ids (`git hash-object <file>`) in `source.json`, and run the test.
`bridge/contract/external-urls.json` holds the addresses both the web application's
`externalUrlOf` and the shell's `external_address` must treat alike, and
`bridge/contract/desktop-arguments.json` the notifications, badge counts and changes of settings
both sides take or refuse (a badge case says what each side does, the shell's bound being lower,
and a notification case marked `"shell": false` is one the shell refuses because its path climbs
out of the locale segment);
the Rust tests read both. Report every command with its result, and say
which checks did not run and why. CI also builds both configurations on Linux, Windows and macOS,
runs `cargo deny` and compares the `.claude` and `.codex` copies of rules and skills.

## Collaboration and release

Branch from `main` (`<type>/<kebab-description>`), commit with Conventional Commits, and open a pull
request that squash-merges after review and green CI. release-please opens the release pull request
and bumps the version in `package.json`, `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock`
together; its merge tags the release, and the release workflow builds, signs and publishes it:
see [release](release.md). The Deploy workflow, run by hand, offers a released version to the
installed applications of one environment ([deploying](release.md#deploying-and-rolling-back)).

No local build has an updater: the updater's configuration and public key come from the release
workflow alone (`tauri.updater.conf.json`, `tauri.production.updater.conf.json` and the
`TAURI_UPDATER_PUBKEY_<ENV>` variables). Building with those overlays locally needs the updater's private
key to sign the packages; do not. A change of the updater or of the update commands is checked by
`pnpm test` (`update.rs`, the merged configurations) and `pnpm test:bridge`/`test:contract` (the
script with `updates` on).
