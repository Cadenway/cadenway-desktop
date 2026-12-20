# Release

How a version of the desktop application is released, signed, published and deployed, what the
release and deploy workflows need, and how their keys are rotated. The
[desktop application plan](https://claude.ai/artifact/2DDmzqV1WQNzZM9JKhvYRK) is the source of the
decisions. A release only publishes: installed applications receive a version once the Deploy
workflow writes it into cadenway-ops, by hand.

## Flow

`.github/workflows/release.yml` runs on every push to `main`, one run at a time:

1. **Release prerequisites** (`settings`, no environment; `preflight`, environment `release`;
   `preflight-windows`, environment `release-windows-signing`). `settings` reads
   `DESKTOP_UNSIGNED_PLATFORMS` outside any environment. When a merged release pull request is
   waiting for its release (label `autorelease: pending`), `preflight` validates that value once
   for the run (see [Releasing without platform signing](#releasing-without-platform-signing));
   then they check that every secret and variable below is present and well formed (the updater
   public keys with `release-assets.mjs check-keys`), and print only the names of those that are
   not. The Apple values are checked, and bound to a step at all, only while macOS is signed, and
   `preflight-windows` is skipped while Windows is not. On any other push they check nothing.
2. **Release pull request** (`release-please`). release-please keeps the release pull request open
   with the next version written into `package.json`, `src-tauri/Cargo.toml` and
   `src-tauri/Cargo.lock`. It creates a GitHub release only when step 1 found a release due and both
   checks passed (`preflight` alone while Windows is released without signing); otherwise it runs with `skip-github-release` and only maintains the pull request,
   so a release pull request merged meanwhile is released by the run its own merge starts. A
   failed check stops the run before any tag, release or build exists. The release is a **draft**
   with its tag (`release-please-config.json`: `draft`, `force-tag-creation`).
3. **Build**, only when a release was created: 8 jobs, staging and production for each platform,
   from the released commit (`sha`), not the tag. No dependency cache is restored into a release
   build. Each build embeds its environment's updater public key and signs its updater packages
   with that environment's key, which alone reaches it.

   | Job             | Platform         | Runner                       | Packages                                      | Signing                                                                |
   | --------------- | ---------------- | ---------------------------- | --------------------------------------------- | ---------------------------------------------------------------------- |
   | `build`         | `macos-aarch64`  | `macos-15`                   | `.dmg`, `.app.tar.gz` (updater)               | Developer ID, hardened runtime, notarized and stapled; updater         |
   | `build`         | `macos-x86_64`   | `macos-15` (cross-compiled)  | `.dmg`, `.app.tar.gz` (updater)               | The same                                                               |
   | `build`         | `linux-x86_64`   | `ubuntu-22.04` (older glibc) | `.AppImage` (updater), `.deb`, `.rpm`         | Updater signature; `SHA256SUMS.asc` covers every package               |
   | `build-windows` | `windows-x86_64` | `windows-2025`               | NSIS `-setup.exe` (per user, updater), `.msi` | Azure Artifact Signing of the application and both installers; updater |

   One package per Mac architecture rather than a universal one: each user and each update
   downloads half as much, the updater manifest has a `darwin-aarch64` and a `darwin-x86_64` entry,
   and both build on the Apple silicon runner. The macOS builds check `codesign`,
   `stapler validate` and `spctl`. The Windows builds check, with
   `.github/workflows/windows-installers.ps1`, that there is exactly one NSIS installer and one MSI,
   each holding exactly one executable of the environment (`cadenway-desktop-staging.exe` or
   `cadenway-desktop.exe`; the MSI unpacked by an administrative installation, `msiexec /a`, the
   NSIS installer by the runner's 7-Zip), and the Authenticode status of these four files: `Valid`
   when signed, `NotSigned` while Windows is released without signing. The executable left in the
   Cargo output is not the one shipped. Each build then uploads its packages under their release
   names, `cadenway-desktop-<environment>-<version>-<platform>.<extension>`.

   Only `build-windows` runs in `release-windows-signing` and holds `id-token: write`, so only it
   can obtain the Azure token that signs; the other builds have `contents: read` only. While
   Windows is released without signing, `build-windows-unsigned` replaces it: the same packages,
   built in `release` with `contents: read` only, no Azure sign-in and no sign command, checked to
   carry no Authenticode signature. While macOS is, the macOS builds sign ad hoc instead (see
   [Releasing without platform signing](#releasing-without-platform-signing)).

4. **Manifests, checksums, signature and provenance** (`assemble`), once every build succeeded
   (`build`, and `build-windows` or `build-windows-unsigned` as the preflight decided). It
   verifies every updater signature (the minisign Ed25519 signature of the file and of its trusted
   comment) against the environment's current public key, `TAURI_UPDATER_PUBKEY_<ENV>`, and that
   it names the version; writes `update-staging.json` and `update-production.json`, the updater
   manifests whose URLs are this release's assets; `release-metadata.json` (below);
   `SHA256SUMS` over every asset; `SHA256SUMS.asc` with the GPG release key, in a keyring made for
   the step and removed after it; checks the release is complete (33 assets); records the SHA-256
   of each asset (`release-digests.json`);
   attests the provenance of every asset (`actions/attest-build-provenance`); and keeps the assets
   and their digests as workflow artifacts (`release-assets`, `release-digests`, 30 days).
5. **Upload to the draft release** (`upload`): it checks the `release-assets` artifact against the
   recorded digests and attaches each asset to the draft only. A re-run uses the same artifact,
   keeps an asset already attached with the same bytes, and fails on one that differs.
6. **Publish the release** (`publish`), once every job above succeeded: it compares GitHub's digest
   of each asset of the draft (or the asset downloaded again when GitHub gives none) with the
   recorded digests; prepares the notes: those of the draft, with the block on unsigned
   installers regenerated from the draft's `release-metadata.json`, whose bytes must have the
   recorded digest (between the markers `<!-- cadenway:unsigned-installers -->` and
   `<!-- /cadenway:unsigned-installers -->`: any earlier block replaced, the rest of the notes kept,
   line endings made LF; no block when every installer is signed); then, immediately before
   publication, checks that the tag still names the released commit and that the draft's notes are
   still the ones it read, and publishes, sending the prepared notes in the same request when they
   differ. The workflow is the only writer of a draft's notes: an edit made by hand meanwhile fails
   the job instead of being overwritten (re-run it), and published notes are never written. With
   immutable releases on (see below), publication locks the
   tag and the assets; the job then fails if the published release is not immutable, which Deploy
   would refuse. A failed job before publication leaves the draft unpublished: re-run the failed
   jobs (the upload and the publication reuse the assembled bytes), or delete the draft and its tag
   and release again with a new commit.

`release-metadata.json` binds a deploy to what was built:

```json
{
  "version": "1.4.0",
  "commit": "<the commit the builds and the assembly checked out>",
  "requiresWebapp": "0.4.0",
  "updaterKeys": {
    "staging": { "signing": "<key ID>", "embedded": ["<key ID>"] },
    "production": { "signing": "<key ID>", "embedded": ["<key ID>"] }
  },
  "unsigned": []
}
```

`requiresWebapp` is `cadenway.requires-webapp` of `package.json` at that commit, whose `version`
must be the released one. A key ID is the 8-byte minisign key ID, in hexadecimal, as it appears in
the public key and in each signature: `signing` is the key that signed the environment's packages
(`TAURI_UPDATER_PUBKEY_<ENV>`), `embedded` the one key its shells embed and so trust for their next
update (`TAURI_UPDATER_NEXT_PUBKEY_<ENV>` during a rotation, otherwise the same key; Tauri's
updater takes a single public key, so the list has one entry). `unsigned` lists the systems whose
installers the release ships without platform signing, sorted (`["macos"]`, `["windows"]` or
`["macos", "windows"]`); it is empty when every installer is signed.

The builds and the assembly check out the released commit for the application, its
`package.json` and the commit recorded in the metadata. The release helpers
(`release-assets.mjs`, `windows-installers.ps1`) always come from the workflow's own commit
(`github.sha`), in a sparse checkout, `release-tools/`: a release pull request merged before a
change of the helpers is released, later, by a run with the newer helpers, which then match the
workflow. `upload` and `publish` check out only those helpers. The jobs that may write (`upload`,
`publish`) hold no other secret than their `GITHUB_TOKEN`.

The release offers nothing to installed applications: the Deploy workflow does, by hand (see
[Deploying and rolling back](#deploying-and-rolling-back)).

## Environments, secrets and variables

Create four environments in the repository settings, each with deployment branches limited to
`main` (Selected branches and tags: `main`) and no other branch or tag rule: **release**,
**release-windows-signing**, **staging** and **production**. Every job that reads a secret runs in
one of them, so no pull request and no other branch can read one. Do not add a required reviewer to
`release` nor `release-windows-signing`: the preflight and release-please jobs run in `release` on
every push to `main`, which a reviewer would hold; the review of the release pull request is the
approval. Add **required reviewers to `production`**, as in the other repositories: they approve
each production deploy. `staging` has no reviewer.

Turn on **immutable releases** (the repository's release immutability setting, or the
organization's policy) **before the first release**: Deploy refuses a release that is not immutable, so its tag
and assets cannot change after the check. A draft stays editable, which the release workflow needs
to attach the assets; publication makes it immutable. Enabling the setting does not convert a
release already published: a release published without it can never be deployed, only followed by
a new one. No release of this repository exists yet, and the setting is off today.

These settings cannot be set from the repository's files.

| Name                                            | Kind     | Where                                                                                                    | Holds                                                                                                                        | Created by                                                   |
| ----------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------ |
| `CADENWAY_DEPLOY_APP_CLIENT_ID`                 | variable | organization (read by `release`, `staging` and `production`)                                             | Client ID of the Cadenway deploy GitHub App, which opens the release pull request and writes cadenway-ops                    | Organization owner (already used by the other repositories)  |
| `CADENWAY_DEPLOY_APP_PRIVATE_KEY`               | secret   | `release`                                                                                                | Private key of that app, for the release pull request                                                                        | Organization owner                                           |
| `CADENWAY_DEPLOY_KEY`                           | secret   | `staging` and `production`, never the repository or the organization                                     | Private key of the same app, for the Deploy workflow (the name the services' Deploy reads)                                   | Organization owner                                           |
| `APPLE_CERTIFICATE`                             | secret   | `release`                                                                                                | The Developer ID Application certificate and its private key, as a base64 `.p12`                                             | Apple Developer Program account holder                       |
| `APPLE_CERTIFICATE_PASSWORD`                    | secret   | `release`                                                                                                | Password of that `.p12`                                                                                                      | The same                                                     |
| `APPLE_SIGNING_IDENTITY`                        | variable | `release`                                                                                                | `Developer ID Application: <name> (<team ID>)`                                                                               | The same                                                     |
| `APPLE_API_ISSUER`                              | variable | `release`                                                                                                | Issuer ID of the App Store Connect API key used to notarize                                                                  | The same (App Store Connect, Users and Access, Integrations) |
| `APPLE_API_KEY`                                 | variable | `release`                                                                                                | Key ID of that API key (10 characters)                                                                                       | The same                                                     |
| `APPLE_API_PRIVATE_KEY`                         | secret   | `release`                                                                                                | Content of that key's `AuthKey_<key ID>.p8`; the build writes it to a temporary file for `APPLE_API_KEY_PATH`                | The same                                                     |
| `GPG_RELEASE_KEY_FINGERPRINT`                   | variable | `release`                                                                                                | Fingerprint of the Cadenway release signing key, 40 uppercase hexadecimal digits                                             | Release manager                                              |
| `GPG_PRIVATE_KEY`                               | secret   | `release`                                                                                                | That key's secret key, ASCII-armored (a signing subkey only is enough)                                                       | Release manager                                              |
| `GPG_PASSPHRASE`                                | secret   | `release`                                                                                                | Its passphrase                                                                                                               | Release manager                                              |
| `AZURE_CLIENT_ID`                               | variable | `release-windows-signing`                                                                                | Application (client) ID of the Entra app registration that signs                                                             | Azure subscription owner                                     |
| `AZURE_TENANT_ID`                               | variable | `release-windows-signing`                                                                                | Directory (tenant) ID                                                                                                        | The same                                                     |
| `AZURE_ARTIFACT_SIGNING_ENDPOINT`               | variable | `release-windows-signing`                                                                                | Endpoint of the account's region, `https://<region>.codesigning.azure.net`                                                   | The same                                                     |
| `AZURE_ARTIFACT_SIGNING_ACCOUNT`                | variable | `release-windows-signing`                                                                                | Artifact Signing account name                                                                                                | The same                                                     |
| `AZURE_ARTIFACT_SIGNING_PROFILE`                | variable | `release-windows-signing`                                                                                | Certificate profile name (public trust)                                                                                      | The same                                                     |
| `TAURI_SIGNING_PRIVATE_KEY_STAGING`             | secret   | `release` and `release-windows-signing`                                                                  | The staging updater private key (the content of the file `tauri signer generate` writes)                                     | Release manager                                              |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD_STAGING`    | secret   | `release` and `release-windows-signing`                                                                  | Its password                                                                                                                 | Release manager                                              |
| `TAURI_SIGNING_PRIVATE_KEY_PRODUCTION`          | secret   | `release` and `release-windows-signing`                                                                  | The production updater private key, another key pair than staging's                                                          | Release manager                                              |
| `TAURI_SIGNING_PRIVATE_KEY_PASSWORD_PRODUCTION` | secret   | `release` and `release-windows-signing`                                                                  | Its password                                                                                                                 | Release manager                                              |
| `TAURI_UPDATER_PUBKEY_STAGING`                  | variable | repository                                                                                               | Public key of the staging signing key, as `tauri signer generate` prints it (base64)                                         | Release manager                                              |
| `TAURI_UPDATER_PUBKEY_PRODUCTION`               | variable | repository                                                                                               | Public key of the production signing key                                                                                     | Release manager                                              |
| `TAURI_UPDATER_NEXT_PUBKEY_STAGING`             | variable | repository, optional (during a rotation only)                                                            | Public key of the next staging key, which the staging shells then embed                                                      | Release manager                                              |
| `TAURI_UPDATER_NEXT_PUBKEY_PRODUCTION`          | variable | repository, optional (during a rotation only)                                                            | Public key of the next production key, which the production shells then embed                                                | Release manager                                              |
| `DESKTOP_UNSIGNED_PLATFORMS`                    | variable | repository only, optional (until the Apple and Azure accounts exist); never organization nor environment | Systems released without platform signing: `macos`, `windows` or `macos,windows`; empty or absent, every installer is signed | Release manager                                              |

The updater private keys and passwords are set in both environments, with the same values: the
signed Windows builds run in `release-windows-signing`, the others (unsigned Windows builds
included) in `release`. The public keys are
repository variables, read by both; they are public. Staging and production each have their own
key pair, and the release refuses keys they share, so a production shell never installs a
package signed for staging.

`TAURI_UPDATER_PUBKEY_<ENV>` is always the public key of the private key that signs the packages
(`TAURI_SIGNING_PRIVATE_KEY_<ENV>`): the release verifies every signature against it. The shells
embed it too, except during a rotation, when `TAURI_UPDATER_NEXT_PUBKEY_<ENV>` is set: they then
embed the next key, while the packages are still signed with the current one.

No secret is printed, uploaded or passed to another job; each reaches the steps that need it
through `env:`, and a build receives only its own environment's updater key.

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
  `cadenway-desktop`, environment `release-windows-signing` (subject
  `repo:Cadenway/cadenway-desktop:environment:release-windows-signing`), and grant it the role
  **Artifact Signing Certificate Profile Signer** on the certificate profile only. No other job
  runs in that environment with `id-token: write`; the provenance attestation (`assemble`) mints
  its token in `release`, which the credential does not trust.
- **Linux**: no platform signing; the AppImage carries the updater signature, and every package is
  in `SHA256SUMS`, signed with the release key.

## Releasing without platform signing

Until the Apple Developer Program and Azure Artifact Signing accounts exist, a release can ship
the macOS or Windows installers without their platform signature. Set the repository variable
**`DESKTOP_UNSIGNED_PLATFORMS`** (Settings > Secrets and variables > Actions > Variables):

| Value                                | macOS                      | Windows                   |
| ------------------------------------ | -------------------------- | ------------------------- |
| absent or empty                      | Developer ID and notarized | Authenticode (Azure)      |
| `macos`                              | Ad-hoc signature only      | Authenticode (Azure)      |
| `windows`                            | Developer ID and notarized | No Authenticode signature |
| `macos,windows` (or `windows,macos`) | Ad-hoc signature only      | No Authenticode signature |

The value is read strictly (`release-assets.mjs unsigned`): lower-case names separated by one
comma, each once, no space anywhere (not even around the comma or at the end), no empty entry,
one line. Anything else, `MacOS`, `macos, windows`, `linux` or `all` for example, fails the
preflight with
`::error::DESKTOP_UNSIGNED_PLATFORMS must be empty, or macos, windows or both separated by a comma, without spaces: <reason>`
before any tag exists, rather than being read loosely. It is read once per run; every later job
uses the preflight's outputs, so changing the variable during a run changes nothing in that run.

**Where it is read.** The `vars` context of a workflow merges the variables of the environment,
the repository and the organization, the lowest level winning, and no workflow token can read the
repository level alone: `GITHUB_TOKEN` has no Variables permission, and
`actions/create-github-app-token` cannot request one. So the `settings` job reads it without any
environment (the repository's value), and `preflight` refuses the release when the `release`
environment sees another value (an environment-level variable of that name):
`::error::DESKTOP_UNSIGNED_PLATFORMS of the release environment differs from the repository's`.
**Never create `DESKTOP_UNSIGNED_PLATFORMS` as an organization variable, nor as an environment
variable**: an organization value would apply whenever the repository has none, which no check of
this workflow can tell apart, so deleting the repository variable would not sign again. The
preflight's warning, in each release run, names the systems it releases unsigned.

What changes:

- **`macos`**: the Apple secrets and variables are not required nor checked, and reach no step:
  the preflight's Apple check is skipped. The macOS builds get only `APPLE_SIGNING_IDENTITY=-`,
  with which Tauri signs ad hoc (`codesign -s -`, hardened runtime): an Apple silicon Mac does not
  launch an unsigned application at all. Without `APPLE_CERTIFICATE` nothing is imported, and
  without `APPLE_API_*` Tauri skips notarization. The build checks the signature
  (`codesign --verify --deep --strict`) and that it is ad hoc; `stapler` and `spctl` are not run,
  since Gatekeeper rejects such an application by design until the user allows it.
- **`windows`**: `preflight-windows` and `build-windows` are skipped, so nothing runs in
  `release-windows-signing`, no Azure value is read and no job holds `id-token: write` for Azure;
  `build-windows-unsigned` builds the same NSIS and MSI packages in `release` (which holds the
  updater keys), without a sign command, and runs the same installer checks as the signed build,
  expecting `NotSigned` for both installers and the executable inside each.
- Always required and unchanged: `CADENWAY_DEPLOY_APP_*`, the updater key pairs of both
  environments and their checks, the GPG release key, the updater signatures and their
  verification, `SHA256SUMS` and `SHA256SUMS.asc`, the provenance attestation of every asset, the
  33 assets and their digests, the immutable publication, and Deploy.
- `release-metadata.json` records the list in `unsigned`, and the release notes get an **Unsigned
  installers** block, between its markers, sent with the publication: the installers concerned
  (both environments), then how to open them. A heading of that name written by hand, outside the
  markers, is left alone; markers left unbalanced by a hand edit fail the publication, to be fixed
  in the draft.

What users see the first time they open an unsigned installer or application:

- **macOS**: a warning that Apple cannot verify the application. On macOS 15 Sequoia and later:
  open it once, close the warning, then System Settings > Privacy & Security > **Open Anyway** and
  confirm. On macOS 14 and earlier: Control-click (or right-click) the application > **Open** >
  **Open**. Once allowed, it opens normally, and updates install as usual (the updater checks the
  updater signature, not the platform one). A permission macOS ties to the signature may be asked
  again after an update, since an ad-hoc signature changes with each build.
- **Windows**: Microsoft Defender SmartScreen shows "Windows protected your PC" for the installer:
  **More info** > **Run anyway**. The installer shows an unknown publisher. Updates downloaded by
  the application install as usual.

**When the accounts exist**, add their secrets and variables (above), then remove the system from
the repository variable, or delete it (with no organization variable of that name): the next release is signed and notarized as before, and
checked as before (`stapler`, `spctl`, Authenticode). Releases published unsigned stay unsigned
(they are immutable); users who installed one receive the signed version through the updater, as
any update. The website's download page should then stop mentioning the warnings.

## Cutting a release

1. Merge pull requests into `main` with Conventional Commits; release-please keeps the release
   pull request current.
2. Check the release pull request (version, changelog) and its CI, then merge it.
3. The release workflow runs: prerequisites, tag and draft, 8 builds, assembly, upload,
   publication. Follow it in Actions; a failure leaves the draft unpublished (see Flow, step 6).
4. Verify a download: `sha256sum --check --ignore-missing SHA256SUMS`, then
   `gpg --verify SHA256SUMS.asc SHA256SUMS` with the published release key, or
   `gh attestation verify <file> --repo Cadenway/cadenway-desktop`.
5. Offer the version with the Deploy workflow, staging first (see below).

Never tag, publish, or edit a published release's assets by hand; a published asset is never
replaced. A bad release is followed by a new one, or rolled back by deploying an older version,
which the shells install too. Withdrawing a deployed version (deploying the previous one, or
removing the manifest) also drops it from the shells that downloaded it but have not installed it
yet.

## Deploying and rolling back

`.github/workflows/deploy.yml` offers a released version to the installed applications of one
environment. Run it by hand: Actions > Deploy > Run workflow, from `main`, with `version` (`X.Y.Z`,
without the `v`) and `environment` (`staging` or `production`). It writes one file into
cadenway-ops, `environments/<folder>/desktop/update.json` (`staging`, or `prod` for production),
which the GitOps agent of the environment's host checks and publishes on
`https://updates.<domain>/desktop/update.json`; the shells read it at start-up and every six
hours. Nothing reaches a server from this repository.

1. **Check the release** (`check`, no secret, before any approval). With
   `.github/workflows/deploy-release.sh` and the checks of `deploy-checks.mjs`, both taken from
   the workflow's own commit so that a rollback to a release older than them is checked too, it
   refuses:
   - a run from another branch than `main`, a version that is not `X.Y.Z` (prereleases and build
     metadata included), an environment other than `staging` or `production`;
   - a tag `vX.Y.Z` that does not exist, a release of it that is missing, a draft, a prerelease,
     not immutable, or that targets another commit than the tag's;
   - a release whose assets differ from its `SHA256SUMS`: every asset but `SHA256SUMS` and
     `SHA256SUMS.asc` must be listed there with GitHub's own digest of the asset, every line must
     be an asset, and `SHA256SUMS`, `SHA256SUMS.asc`, `release-metadata.json` and
     `update-<environment>.json` must be there. The downloaded `SHA256SUMS`, metadata and manifest
     must have their GitHub digest;
   - a `release-metadata.json` of another version, built from another commit than the one the tag
     names, whose `requiresWebapp` differs from `cadenway.requires-webapp` of `package.json` at
     that commit (only a cross-check: the floor used is the metadata's, bound to the build), or
     whose `unsigned` is not a sorted list of `macos` and `windows`, each once. Any such list is
     accepted: nothing in Deploy depends on Developer ID, notarization or Authenticode, and the
     updater signatures it checks are the same either way;
   - a manifest that the cadenway-ops agent would refuse (one JSON object, a SemVer `version`, an
     RFC 3339 `pub_date` that exists, string `notes`, per platform an `https://` address on a
     domain name and a signature), that offers another version, whose installers are not assets
     of this very release, or whose packages are not all signed with the key the metadata names
     for the environment;
   - a `SHA256SUMS`, metadata or manifest without a provenance attestation of `release.yml` on
     `main` (`gh attestation verify`): the bytes were built by the release workflow, not uploaded
     by hand.

   It pins the tag's commit and the SHA-256 of the attested `SHA256SUMS`, metadata and manifest
   for the deploy job.

   `release-digests.json` is a workflow artifact of the release run, kept 30 days, not a release
   asset: the deploy relies on `SHA256SUMS`, GitHub's digests and the attestations, which stay with
   the release. It does not verify `SHA256SUMS.asc`, whose public key the deploy environments do not
   hold; the attestation covers the same bytes.

2. **Approval**: a reviewer of the `production` environment approves a production deploy. Several
   requests can wait at once; approve the one you want.
3. **Write** (`deploy`, environment `staging` or `production`). Before any token for cadenway-ops
   exists, it runs every check again and requires the tag's commit and the digests of
   `SHA256SUMS`, the metadata and the manifest to be the pinned ones, every asset still matching
   that `SHA256SUMS`: an installer and its line of `SHA256SUMS` replaced during the approval are
   refused. Then, with a token of the Cadenway deploy app (`CADENWAY_DEPLOY_APP_CLIENT_ID`,
   `CADENWAY_DEPLOY_KEY`) limited to the contents of cadenway-ops, it checks out cadenway-ops
   `main` and, up to five times:
   - starts again from the latest `main`;
   - refuses to land after a later run of this workflow for the same environment, read from the
     `Deploy-Run: cadenway-desktop <folder> <run number>` trailers, so an earlier request never
     undoes a later one, a rollback included;
   - refuses when `WEBAPP_VERSION` of `environments/<folder>/versions.env` is missing or older
     than the release's `requiresWebapp` (SemVer order: `0.4.0-rc.1` is older than `0.4.0`),
     since the window would show a web application without the bridge's contract;
   - reads the version the environment offers now (`environments/<folder>/desktop/update.json`),
     fetches and verifies that release the same way (immutable, assets, metadata, attestations),
     and refuses when the key that signed the packages to deploy is not among the keys its shells
     embed for the environment (`updaterKeys.<environment>.embedded`): those shells would refuse
     the update. With no manifest yet (the first deploy) it says so and skips this check; when the
     environment already offers this version, its shells have nothing to install and the check is
     skipped too;
   - copies the manifest's bytes, checked against the digest once more, to
     `environments/<folder>/desktop/update.json`, and commits as `cadenway-deploy[bot]`
     `chore(deploy): desktop <version> to <folder>` with the `Deploy-Run` trailer, the shape of the
     services' deploy commits, then pushes to `main`.

   A retry of a run whose commit already landed, with the same bytes in place, changes nothing.
   Another run that finds the same bytes in place still commits, empty, to record its run number,
   as the services do. The workflow writes no `DESKTOP_VERSION`: cadenway-ops defines none, the
   manifest is the only record of the version. There is no GitHub concurrency group, as in the
   services' Deploy: a group keeps only the newest pending run, so a slow older request could evict
   a queued rollback; the trailers order the requests where they land instead.

**Roll back** by running the workflow with an older released version: it goes through the same
checks and the shells install the version the feed offers, lower included. Removing the manifest
(no update offered at all) is a pull request in cadenway-ops, not a Deploy.

A rollback across an updater key rotation is refused: once the environment offers a release whose
shells embed the next key, an older release signed with the retired key cannot be installed by
them. Recover with a new release signed with a key they embed: revert the faulty change on `main`
(or cherry-pick the old code), release it as a new version (signed with the environment's current
`TAURI_SIGNING_PRIVATE_KEY_<ENV>`, which must be the key those shells embed), and deploy that
version. A version the environment offers whose release cannot be verified (a manifest written by
hand in cadenway-ops, for example) blocks every deploy of that environment until a cadenway-ops pull
request restores a released manifest.

A deploy of the web application does not read the desktop's floor: before rolling the web
application of an environment back below the `cadenway.requires-webapp` of the desktop version it
offers, deploy a desktop version whose floor allows it.

## Rotating keys

- **Updater keys**, one environment at a time: installed shells trust only the public key they
  were built with.
  1. Draw the next key pair (`tauri signer generate`, on the release manager's own machine) and
     set `TAURI_UPDATER_NEXT_PUBKEY_<ENV>` to its public key. Keep the current private key,
     password and `TAURI_UPDATER_PUBKEY_<ENV>` unchanged.
  2. Release and deploy: that version is signed with the current key and embeds the next one.
  3. Once the installed base has updated to it, set `TAURI_SIGNING_PRIVATE_KEY_<ENV>` and its
     password (in both environments) to the next pair, `TAURI_UPDATER_PUBKEY_<ENV>` to its public
     key, and empty `TAURI_UPDATER_NEXT_PUBKEY_<ENV>`. The following releases are signed with it.

  While the environment offers the release of step 2, Deploy accepts only releases signed with the
  next key, the one its shells embed: do step 3 before the next release of that environment, and
  roll back below step 2 only as a new release (see Deploying and rolling back).

  A shell older than step 2 cannot install a release signed with the new key: it must be
  reinstalled by hand. A lost or leaked private key without that transition leaves every shell
  of the environment to be reinstalled: keep an offline copy of each pair with its password.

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
  `CADENWAY_DEPLOY_APP_PRIVATE_KEY` (environment `release`) and `CADENWAY_DEPLOY_KEY` (environments
  `staging` and `production`) in every repository that uses them, then delete the old key.

A secret that leaked is rotated at once, then the leak investigated (`SECURITY.md`).
