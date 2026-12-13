# Contributing to cadenway-desktop

Thank you for helping build Cadenway. This guide covers this repository; the rules that people and AI
assistants follow here are in [AGENTS.md](../AGENTS.md).

## Before you start

- **Link your work to a task.** Every change starts from a Cadenway task (`CAD-482`); its id goes in
  the branch name and in the pull request.
- The shell shows the web application and adds no screen of its own except the offline page. A
  change a browser tab would also need belongs to `cadenway-webapp`, not here.
- Routes come from `cadenway-api-contracts`; the shell calls none itself (its only request is the
  reachability probe of the web application's address).
- What this repository owns, and what it must not touch, is in [AGENTS.md](../AGENTS.md).

## Local setup

Follow [Getting started](README.md#getting-started), then run the checks below before you open a pull request.

## Branches

- `main` is the only long-lived branch. It is protected and receives squash-merged pull requests only.
- Work branches come from `main`: `<type>/<lowercase-kebab-description>`, with the task id first when
  there is one.

  ```text
  feat/cad-482-sso-screen
  fix/cad-517-status-flicker
  docs/contributing-guide
  ```

- Types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `build`, `ci`, `chore`, `revert`.

## Commits

Commits follow [Conventional Commits](https://www.conventionalcommits.org/):

```text
type(scope): subject in the imperative, lowercase, no trailing period

Why the change is needed, in a few lines.

Refs: CAD-482
```

- English, at most 100 characters on the first line.
- `!` after the type only for a breaking change (`feat(api)!: …`), with a `BREAKING CHANGE:` footer.
- `Fixes: CAD-482` completes the task when the pull request is merged; `Refs: CAD-482` only links it.

## Pull requests

- Target `main`. Keep a pull request focused on one change; split refactors from behavior changes.
- Title in Conventional Commits form: it becomes the squash commit.
- Fill in the [template](PULL_REQUEST_TEMPLATE.md).
- An approving review from a code owner and green CI are required to merge.
- The author merges, with a squash merge, once approved.

## Changes across several repositories

Each repository ships alone. The desktop sign-in lands in this order, each step only adding to the
previous one: `cadenway-api-contracts`, `cadenway-identity-service`, `cadenway-api-gateway`,
`cadenway-webapp` (its desktop sign-in pages), then this repository. The update feed is served by
`cadenway-ops`, which this repository's Deploy workflow copies each release's manifest into.

Never import another repository's sources and never use a `file:` or `link:` dependency.

## Checks

```bash
pnpm format:check
pnpm lint
pnpm test
pnpm test:fallback
pnpm tauri build --debug --no-bundle
```

The checks run in CI on every pull request; report in the pull request the ones you ran locally.

## Releases and deployment

release-please opens a release pull request from the commits; merging it tags the version and
creates the GitHub release as a draft, which the release workflow fills with the signed installers,
the updater manifests, `SHA256SUMS` and its signature, then publishes once every build succeeded
([release](../docs/release.md)). The Deploy workflow, run by hand from `main` with a released
version and an environment, writes that release's manifest to
`environments/<env>/desktop/update.json` in `cadenway-ops`, which offers the version to installed
applications; an older version rolls back ([deploying](../docs/release.md#deploying-and-rolling-back)).
Never tag, publish or push to `main` by hand.

## GitHub files

Everything under `.github/` belongs to this repository: workflows, templates, code owners and these
guides. The other Cadenway repositories keep their own copies; a change to a shared part (the code of
conduct, the security policy, the templates) is repeated in each of them through its own pull request.

## Security

Never commit a secret, a token or a private key. To report a vulnerability, follow
[SECURITY.md](SECURITY.md); never open a public issue for it.

## Conduct

Everyone taking part follows the [code of conduct](CODE_OF_CONDUCT.md).
