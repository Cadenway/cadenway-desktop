# cadenway-desktop: agent instructions

Apply these instructions in every assistant. Explicit user instructions take precedence over
procedures, within the hard limits below. Follow the rules for the affected paths and load only
the skills relevant to the task.

## First read

- Read the [architecture](docs/architecture.md) and the module docs (`//!`) of the Rust file you
  change. Use `cw-tech-tauri` for Tauri code, plugins, capabilities and configuration.
- The window shows the remote web application: a screen, a form or a copy change belongs to
  cadenway-webapp, never here. A change of the sign-in handoff starts in cadenway-api-contracts.
- For ownership decisions, consult the desktop section of the repositories document and the
  [desktop application plan](https://claude.ai/artifact/2DDmzqV1WQNzZM9JKhvYRK).
- Get versions and scripts from `package.json`, `src-tauri/Cargo.toml` and `rust-toolchain.toml`.
  Keep version declarations there.

## What this repository is

The Tauri 2 shell of the Cadenway application for macOS, Windows and Linux. Its window loads
`app.<domain>` itself; the shell adds its own window, a single instance, the window state, external
links in the system browser and the bundled offline page. Staging and production are separate
builds that install side by side. See the [target structure](docs/architecture.md#purpose-and-target-structure)
and check the checkout for available files and commands.

```text
fallback/        # the offline page the window opens on, its catalogs and tests
src-tauri/
├─ src/          # lib.rs (window, plugins), target.rs, navigation.rs, connect.rs
├─ capabilities/ # what the bundled page may call (only `connect`)
├─ icons/        # generated from assets/app-icon.svg
├─ tauri.conf.json             # staging build
└─ tauri.production.conf.json  # production build, merged over the staging one
```

## Language

- Everything written in the repository is **English**: code, comments, docs, agent prompts, rules,
  skills, commit messages, branch names, PR titles and descriptions.
- The offline page's copy lives in `fallback/locale/messages.json` (English) and
  `fallback/locale/messages.fr.json` (French), with the same keys and placeholders; no French
  anywhere else.
- Follow the user's language in the conversation only. No emojis.
- Never invent facts about the product, the contracts, the mockup or the tooling: cite the file or
  the document. When something does not exist yet, say so and say which step of the plan brings it.

## Architectural ownership

- `src-tauri/src/target.rs` owns the application address of a build; `navigation.rs` owns where a
  navigation may go; `connect.rs` owns the probe of the offline page; `lib.rs` wires the window and
  the plugins. Keep each decision in its module, with unit tests beside it.
- `fallback/` is the only page bundled with the shell. It calls the shell only through `connect`.
- Release, signing and the update manifest follow the plan: the Deploy workflow of this repository
  writes `environments/<env>/desktop/update.json` in cadenway-ops, which serves it.

## Boundaries (hard rules)

- Remote content gets no capability: no `remote` entry in a capability file, no shell, file system,
  HTTP, process or updater permission for any page.
- No `unsafe` code. No `unwrap` or `expect` outside tests and the start-up of `run`.
- No copy of a web application screen, no second front end, no API call from the shell.
- Navigation stays on the allowlist of `navigation.rs`; other links open in the system browser.
- A release build ignores `CADENWAY_APP_URL`.

## GitHub files (`.github/`)

Use the `github.md` rule for this checkout's [GitHub homepage](.github/README.md), community
files, templates, owners and workflows. Cadenway has no organization `.github` repository.
Keep complete CI and release workflows here, without reusable workflows from siblings.
Keep Renovate local without a shared preset. Apply common changes through a PR in each affected
repository.

## Code quality

- Read the affected entry point, its callers, and its relevant tests before editing.
  Preserve the behavior callers rely on unless the task changes it.
- Keep the diff focused. Use names that express intent and reuse existing code when
  it preserves the required behavior. Extract code when it clarifies a responsibility.
- Keep business decisions with their owning module. Validate external inputs at the
  boundary and use documented public interfaces across modules and repositories.
- For writes that can fail, overlap, or be retried, verify the resulting state.
  Check transaction boundaries, tenant scope, and repeated delivery where relevant.
- For collections and repeated work, check what grows with input size. Measure or
  inspect the bottleneck before adding an index, cache, worker, or replica.
- Run the repository checks that cover the affected behavior. Report the commands
  and their results, including checks that did not run and tests that selected zero cases.

## Commands and quality gates

Use the [minimum checks by change](docs/development.md#minimum-checks-by-change). The
[full local quality gate](docs/development.md#full-local-quality-gate) defines the ordered suite
and the focused test procedure for both assistants.

## Git and branch flow

Use the `git-and-commits.md` rule for work off `main`, branch names and Conventional
Commits. Validate a branch name with `git check-ref-format --branch <name>`. Target `main` with
reviewed PRs and squash-merge after green CI. release-please opens the release PR and bumps
`package.json`, `src-tauri/Cargo.toml` and `src-tauri/Cargo.lock` together. Stage only task files
and preserve existing changes.

## Hard limits (never without the user's explicit request in this conversation)

- Never push to `main`, merge into it locally, create or push Git tags, or bump a version by hand.
- Never run a registry publish (`npm publish`, `pnpm publish`, `cargo publish`): releases are built
  by CI.
- Never force-push, and never amend or rebase commits that are already pushed.
- Never bypass the Git hooks (`--no-verify`, `core.hooksPath` overrides, `ALLOW_MAIN_PUSH=1`,
  `CW_SKIP_PUSH_CHECKS=1`).
- Never write a token, password, signing key or certificate anywhere. Do not read or write secret
  environment files.
- Never edit generated trees (`node_modules/`, `src-tauri/target/`, `src-tauri/gen/`,
  `src-tauri/icons/`) or lockfiles (`pnpm-lock.yaml`, `src-tauri/Cargo.lock`) by hand.
- Never modify a sibling checkout (`../cadenway-*`) from a task in this repository.

The agent hooks enforce most of these mechanically; a refused command is a signal to stop and ask,
not to find another way around it.

## Agent tooling

Use the [Codex](.codex/README.md) and [Claude Code](.claude/README.md) guides for rules,
skills, hooks and the [specialist inventory](.claude/README.md#agents). Builders have
assigned write scopes and reviewers are read-only. Specialists are optional. When delegating,
assign disjoint files and explicit checks, then integrate the results yourself.

## Repository hygiene

- Reuse existing commands, tools and test infrastructure before adding files.
- Prefer inline commands or a task-specific temporary directory for one-off diagnostics; clean up
  disposable files before delivery.
- Keep a permanent script only when it provides a reusable capability that existing tooling cannot.
- Add permanent tests for meaningful behavior or regressions, in the existing test structure.
- Before delivery, inspect untracked files and remove only the disposable artifacts of the current
  task. Report every new permanent tooling file and why it needs to stay.
- Report material failures, skipped checks and limitations, including non-blocking ones. Ask for
  user input only when a missing decision or authorization blocks the dependent work.

## References

- [Desktop application plan](https://claude.ai/artifact/2DDmzqV1WQNzZM9JKhvYRK),
  [integration guide](https://claude.ai/artifact/CpJHVCiFfF9j3KbHQ2S1Et) and
  [repositories and packages](https://claude.ai/artifact/BPinmYxoF3mbK8w9BMB43N) (living documents).
