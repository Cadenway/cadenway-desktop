---
paths:
  - '.github/**'
---

# GitHub files

- Own this checkout's GitHub README, community files, templates, code owners and workflows.
  Cadenway has no organization `.github` repository or cross-repository reusable workflows.
  Keep workflows complete here. Duplication is deliberate, as for Prettier and commitlint.
- Every job declares minimal `permissions:`; third-party actions are pinned to a full commit SHA with
  the version in a comment; event data reaches `run:` only through `env:`; no `pull_request_target`.
- The build matrix covers Linux, Windows and macOS: a change that compiles on one system only is
  not done. Debug builds without bundles run on pull requests; installers, signing and publication
  belong to the release workflow alone.
- Signing material (Apple certificates, each environment's updater key) lives in the `release`
  environment, and the Windows signing (the Azure federated credential, which only its jobs may
  use with `id-token: write`) in `release-windows-signing`; it reaches a step only through `env:`.
  A workflow never prints or uploads it.
- Platform signing is the default. Only the repository variable `DESKTOP_UNSIGNED_PLATFORMS`
  (`macos`, `windows`, read strictly by the preflight) releases those installers without it, until
  the accounts exist: macOS then signs ad hoc without any Apple material, and Windows builds in
  `release` without `id-token: write`. It never relaxes the updater keys, the GPG signature, the
  attestations, the completeness checks or Deploy (docs/release.md).
- A workflow that writes to another repository (offering a version through `cadenway-ops`) uses the
  organization GitHub App token inside a protected environment, never a personal token: Deploy
  (`deploy.yml`, run by hand only) reads `CADENWAY_DEPLOY_KEY` in `staging` and `production`, and
  deploys only immutable releases, bound to their `release-metadata.json`.
- Keep the code of conduct, security policy and issue and PR templates aligned by submitting
  changes through each affected repository's own PR.
