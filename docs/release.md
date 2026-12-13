# Release

How a version of the desktop application is released, signed and published, what the release
workflow needs, and how its keys are rotated. The
[desktop application plan](https://claude.ai/artifact/2DDmzqV1WQNzZM9JKhvYRK) is the source of the
decisions. A release only publishes: installed applications receive a version once the Deploy
workflow writes it into cadenway-ops, by hand.

## Flow

`.github/workflows/release.yml` runs on every push to `main`, one run at a time:

1. **Release prerequisites** (`preflight`). When a merged release pull request is waiting for its
   release (label `autorelease: pending`), it checks that every secret and variable below is
   present and well formed, and prints only the names of those that are not. It stops the run
   before any tag, release or build exists. On any other push it checks nothing.
2. **Release pull request** (`release-please`). release-please keeps the release pull request open
   with the next version written into `package.json`, `src-tauri/Cargo.toml` and
   `src-tauri/Cargo.lock`. Once that pull request is merged, it tags `vX.Y.Z` and creates the GitHub
   release as a **draft** (`release-please-config.json`: `draft`, `force-tag-creation`).
3. **Build** (`build`), only when a release was created: 8 jobs, staging and production for each
   platform, from the tag, after checking it names the released commit. No dependency cache is
   restored into a release build.

   | Platform         | Runner                       | Packages                                      | Signing                                                               |
   | ---------------- | ---------------------------- | --------------------------------------------- | --------------------------------------------------------------------- |
   | `macos-aarch64`  | `macos-15`                   | `.dmg`, `.app.tar.gz` (updater)               | Developer ID, hardened runtime, notarized and stapled; updater        |
   | `macos-x86_64`   | `macos-15` (cross-compiled)  | `.dmg`, `.app.tar.gz` (updater)               | The same                                                              |
   | `windows-x86_64` | `windows-2025`               | NSIS `-setup.exe` (per user, updater), `.msi` | Azure Artifact Signing on the executable and both installers; updater |
   | `linux-x86_64`   | `ubuntu-22.04` (older glibc) | `.AppImage` (updater), `.deb`, `.rpm`         | Updater signature; `SHA256SUMS.asc` covers every package              |

   One package per Mac architecture rather than a universal one: each user and each update
   downloads half as much, the updater manifest has a `darwin-aarch64` and a `darwin-x86_64` entry,
   and both build on the Apple silicon runner. Each build checks its signatures (`codesign`,
   `stapler validate` and `spctl` on macOS, Authenticode on Windows), then uploads its packages
   under their release names, `cadenway-desktop-<environment>-<version>-<platform>.<extension>`.

4. **Checksums, signature, provenance and upload** (`assemble`), once every build succeeded. It
   writes `update-staging.json` and `update-production.json`, the updater manifests whose URLs are
   this release's assets and whose signatures must name the version; `SHA256SUMS` over every asset;
   `SHA256SUMS.asc` with the GPG release key, in a keyring made for the step and removed after it;
   checks the release is complete (32 assets); attests the provenance of every asset
   (`actions/attest-build-provenance`); and uploads them to the draft. A re-run keeps an asset
   already uploaded with the same bytes and fails on one that differs.
5. **Publish the release** (`publish`), once every job above succeeded: it checks the draft holds
   exactly the expected assets and that the tag still names the released commit, then publishes
   it. A failed job leaves the draft unpublished; re-run the failed jobs, or delete the draft and
   its tag and release again with a new commit.

The release offers nothing to installed applications. The Deploy workflow (next step of the plan)
copies a release's `update-<environment>.json` into `environments/<environment>/desktop/update.json`
of cadenway-ops, which serves it on `https://updates.<domain>/desktop/update.json`. It will check
`cadenway.requires-webapp` of `package.json` against the environment's web application.

## The `release` environment

Create the environment **release** in the repository settings, with deployment branches limited to
`main` (Selected branches and tags: `main`) and no other branch or tag rule. Every job that reads a
secret below runs in it, so no pull request and no other branch can read one. Do not add a
required reviewer: the preflight and release-please jobs run in it on every push to `main`, which a
reviewer would hold; the release pull request's review is the approval.

| Name                                 | Kind     | Holds                                                                                                         | Created by                                                   |
| ------------------------------------ | -------- | ------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `CADENWAY_DEPLOY_APP_CLIENT_ID`      | variable | Client ID of the Cadenway deploy GitHub App, which opens the release pull request                             | Organization owner (already used by the other repositories)  |
| `CADENWAY_DEPLOY_APP_PRIVATE_KEY`    | secret   | Private key of that app                                                                                       | Organization owner                                           |
| `APPLE_CERTIFICATE`                  | secret   | The Developer ID Application certificate and its private key, as a base64 `.p12`                              | Apple Developer Program account holder                       |
| `APPLE_CERTIFICATE_PASSWORD`         | secret   | Password of that `.p12`                                                                                       | The same                                                     |
| `APPLE_SIGNING_IDENTITY`             | variable | `Developer ID Application: <name> (<team ID>)`                                                                | The same                                                     |
| `APPLE_API_ISSUER`                   | variable | Issuer ID of the App Store Connect API key used to notarize                                                   | The same (App Store Connect, Users and Access, Integrations) |
| `APPLE_API_KEY`                      | variable | Key ID of that API key (10 characters)                                                                        | The same                                                     |
| `APPLE_API_PRIVATE_KEY`              | secret   | Content of that key's `AuthKey_<key ID>.p8`; the build writes it to a temporary file for `APPLE_API_KEY_PATH` | The same                                                     |
| `AZURE_CLIENT_ID`                    | variable | Application (client) ID of the Entra app registration that signs                                              | Azure subscription owner                                     |
| `AZURE_TENANT_ID`                    | variable | Directory (tenant) ID                                                                                         | The same                                                     |
| `AZURE_ARTIFACT_SIGNING_ENDPOINT`    | variable | Endpoint of the account's region, `https://<region>.codesigning.azure.net`                                    | The same                                                     |
| `AZURE_ARTIFACT_SIGNING_ACCOUNT`     | variable | Artifact Signing account name                                                                                 | The same                                                     |
| `AZURE_ARTIFACT_SIGNING_PROFILE`     | variable | Certificate profile name (public trust)                                                                       | The same                                                     |
| `TAURI_UPDATER_PUBKEY`               | variable | The updater's public key, as `tauri signer generate` prints it (base64), built into the release shells        | Release manager, from the updater key pair                   |
| `TAURI_SIGNING_PRIVATE_KEY`          | secret   | The updater's private key (the content of the file `tauri signer generate` writes)                            | Release manager                                              |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` | secret   | Its password                                                                                                  | Release manager                                              |
| `GPG_RELEASE_KEY_FINGERPRINT`        | variable | Fingerprint of the Cadenway release signing key, 40 uppercase hexadecimal digits                              | Release manager                                              |
| `GPG_PRIVATE_KEY`                    | secret   | That key's secret key, ASCII-armored (a signing subkey only is enough)                                        | Release manager                                              |
| `GPG_PASSPHRASE`                     | secret   | Its passphrase                                                                                                | Release manager                                              |

Store variables and secrets in the `release` environment, not at the repository level, so only
`main` reads them (a repository variable `TAURI_UPDATER_PUBKEY` also works: it is public). No secret
is printed, uploaded or passed to another job; each reaches the steps that need it through `env:`.

### Choices

- **Notarization with an App Store Connect API key** rather than an Apple ID: it belongs to the
  team rather than a person, needs no app-specific password nor two-factor session, has a narrow
  role (Developer) and is revoked on its own.
- **Azure Artifact Signing through OpenID Connect**: `azure/login` exchanges the job's GitHub token
  for an Entra token, so no client secret exists. Signing runs `signtool` with Microsoft's
  `Microsoft.ArtifactSigning.Client` library (`bundle.windows.signCommand`, written at build time
  by `release-assets.mjs config`), which uses that Azure CLI session; the `artifact-signing-cli`
  tool accepts only a client secret. In the app registration, add a federated credential for
  GitHub Actions with the entity type Environment: organization `Cadenway`, repository
  `cadenway-desktop`, environment `release` (subject
  `repo:Cadenway/cadenway-desktop:environment:release`), and grant it the role **Artifact Signing
  Certificate Profile Signer** on the certificate profile only.
- **Linux**: no platform signing; the AppImage carries the updater signature, and every package is
  in `SHA256SUMS`, signed with the release key.

## Cutting a release

1. Merge pull requests into `main` with Conventional Commits; release-please keeps the release
   pull request current.
2. Check the release pull request (version, changelog) and its CI, then merge it.
3. The release workflow runs: preflight, tag and draft, 8 builds, assembly, publication. Follow it
   in Actions; a failure leaves the draft unpublished (see Flow, step 5).
4. Verify a download: `sha256sum --check --ignore-missing SHA256SUMS`, then
   `gpg --verify SHA256SUMS.asc SHA256SUMS` with the published release key, or
   `gh attestation verify <file> --repo Cadenway/cadenway-desktop`.
5. Offer the version with the Deploy workflow, staging first.

Never tag, publish, or edit a published release's assets by hand; a published asset is never
replaced. A bad release is followed by a new one, or rolled back by deploying an older version,
which the shells install too.

## Rotating keys

- **Updater key**: installed shells trust only the public key they were built with. Release a
  version signed with the current key that carries the new public key, wait until the installed
  base has updated to it, then switch `TAURI_SIGNING_PRIVATE_KEY`, its password and
  `TAURI_UPDATER_PUBKEY` to the new pair. A lost or leaked private key without that transition
  leaves shells to be reinstalled by hand: keep an offline copy of the pair with its password.
- **Apple**: a new Developer ID certificate replaces `APPLE_CERTIFICATE`, its password and
  `APPLE_SIGNING_IDENTITY`; revoke the old one only if it leaked (a revocation also invalidates
  what it signed). A new App Store Connect key replaces `APPLE_API_KEY`, `APPLE_API_PRIVATE_KEY` and,
  if it changes, `APPLE_API_ISSUER`; revoke the old key afterwards.
- **Azure Artifact Signing**: certificates are short-lived and renewed by the service; nothing to
  rotate in GitHub. Changing the account or profile changes its variables; the federated
  credential holds no secret.
- **GPG release key**: publish the new public key and its fingerprint where users verify
  releases, sign it with the old key, then replace `GPG_PRIVATE_KEY`, `GPG_PASSPHRASE` and
  `GPG_RELEASE_KEY_FINGERPRINT`. Revoke the old key if it leaked.
- **Deploy app key**: generate a new private key in the app's settings, replace
  `CADENWAY_DEPLOY_APP_PRIVATE_KEY` in every repository that uses it, then delete the old key.

A secret that leaked is rotated at once, then the leak investigated (`SECURITY.md`).
