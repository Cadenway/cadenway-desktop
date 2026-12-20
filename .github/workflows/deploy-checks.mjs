// Checks of the Deploy workflow (deploy.yml, through deploy-release.sh): dependency-free, it reads
// files the workflow fetched and prints names, versions, key IDs and digests only. Each command
// fails with `::error::<reason>`.
//
//   node deploy-checks.mjs inputs <version> <environment>
//     Fails unless the version is a release version (1.4.0; prereleases are refused) and the
//     environment is staging or production. Prints the environment's cadenway-ops folder.
//   node deploy-checks.mjs release <version> <commit> <release file>
//     Fails unless the release (GET /repos/{repo}/releases/tags/v<version>) is that version's
//     published, immutable release, not a draft nor a prerelease, and does not target another
//     commit than the tag's. Prints the release ID.
//   node deploy-checks.mjs asset-id <assets file> <name>
//     Prints the ID of the one uploaded asset of that name.
//   node deploy-checks.mjs assets <version> <environment> <repository> <commit> <assets file> <dir>
//       <package.json> [commit=<sha>] [sums=<sha256>] [manifest=<sha256>] [metadata=<sha256>]
//     Fails unless the release's assets (one JSON object per line: id, name, state, digest as the
//     API lists them) are exactly the files SHA256SUMS lists, with GitHub's digest of each equal to
//     its line; SHA256SUMS, SHA256SUMS.asc, release-metadata.json and update-<environment>.json are
//     among them, and the directory's downloaded copies have GitHub's digest; the metadata names
//     this version and commit, a floor equal to the package.json of the commit and a well-formed
//     list of unsigned systems (any, Deploy does not depend on platform signing); the manifest
//     is one cadenway-ops serves (the checks of its agent) for this version, every installer an
//     asset of this release, every signature made with the key the metadata says signs the
//     environment. Each pinned value given must be equal. Prints `name=value` lines: commit,
//     floor, sums, manifest, metadata.
//   node deploy-checks.mjs webapp <floor> <versions.env>
//     Fails unless the WEBAPP_VERSION of the environment (cadenway-ops versions.env) is at least
//     the floor.
//   node deploy-checks.mjs deployed <update.json>
//     Prints the version the environment's feed offers now, or nothing when it has no manifest.
//   node deploy-checks.mjs keys <environment> <manifest> <deployed release-metadata.json>
//     Fails unless the manifest's packages are signed with a key the shells of the deployed
//     release embed for that environment.
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The environments a release is deployed to, and the folder of each in cadenway-ops. */
export const OPS_FOLDERS = { staging: 'staging', production: 'prod' };

const NUMBER = '(0|[1-9][0-9]*)';
/** A release version: `major.minor.patch`, no leading zero, no prerelease, no build metadata. */
const RELEASE = new RegExp(`^${NUMBER}\\.${NUMBER}\\.${NUMBER}$`);
const IDENTIFIER = '(0|[1-9][0-9]*|[0-9]*[A-Za-z-][0-9A-Za-z-]*)';
/** A SemVer 2.0.0 version, as the cadenway-ops agent reads one. */
const SEMVER = new RegExp(
  `^${NUMBER}\\.${NUMBER}\\.${NUMBER}` +
    `(?:-(${IDENTIFIER}(?:\\.${IDENTIFIER})*))?` +
    '(?:\\+[0-9A-Za-z-]+(?:\\.[0-9A-Za-z-]+)*)?$',
);
const COMMIT = /^[0-9a-f]{40}$/;
const SHA256 = /^[0-9a-f]{64}$/;
const REPOSITORY = /^[A-Za-z0-9-]+\/[A-Za-z0-9._-]+$/;
/** An RFC 3339 date and time, at most nine decimals, as the cadenway-ops agent accepts one. */
const RFC3339 =
  /^(\d{4})-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(\.\d{1,9})?(Z|[+-]([01]\d|2[0-3]):[0-5]\d)$/;
const LABEL = '[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?';
/** An installer address the updater accepts: https, a domain name, an optional port and path. */
const INSTALLER = new RegExp(
  `^https://(?:${LABEL}\\.)*(?<last>${LABEL})(?::(?<port>[0-9]{1,5}))?(?:/\\S*)?$`,
);

/**
 * Checks the workflow's inputs.
 *
 * @param {string | undefined} version
 * @param {string | undefined} environment
 * @returns {string} The environment's folder in cadenway-ops.
 */
export function inputs(version, environment) {
  releaseVersion(version, 'the version to deploy');
  if (!Object.hasOwn(OPS_FOLDERS, environment ?? '')) {
    throw new Error(`${JSON.stringify(environment)} is not an environment (staging or production)`);
  }
  return OPS_FOLDERS[environment];
}

/**
 * Checks a value is a release version.
 *
 * @param {string | undefined} version
 * @param {string} what What the value is, for the error.
 * @returns {string} The version.
 */
function releaseVersion(version, what) {
  if (typeof version === 'string' && RELEASE.test(version)) return version;
  if (typeof version === 'string' && (parse(version)?.pre.length ?? 0) > 0) {
    throw new Error(`${what}, ${version}, is a prerelease: only release versions (1.4.0) deploy`);
  }
  throw new Error(`${what} is not a release version (1.4.0): ${JSON.stringify(version)}`);
}

/**
 * Parses a SemVer 2.0.0 version.
 *
 * @param {string} version
 * @returns {{ core: number[], pre: string[] } | null} Null when the text is not a version.
 */
function parse(version) {
  const match = SEMVER.exec(version);
  if (match === null) return null;
  return {
    core: [match[1], match[2], match[3]].map(Number),
    pre: match[4] === undefined ? [] : match[4].split('.'),
  };
}

/**
 * Compares two versions by SemVer precedence: a prerelease comes before its release, numeric
 * identifiers before alphanumeric ones, and build metadata is ignored.
 *
 * @param {string} left
 * @param {string} right
 * @returns {number} Negative when left comes first, zero when equal, positive when after.
 */
export function compareVersions(left, right) {
  const a = parse(left);
  const b = parse(right);
  if (a === null || b === null) throw new Error('not a version');
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return Math.sign(a.core[i] - b.core[i]);
  }
  if (a.pre.length === 0 || b.pre.length === 0) return Math.sign(b.pre.length - a.pre.length);
  for (let i = 0; i < Math.min(a.pre.length, b.pre.length); i += 1) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === y) continue;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return Math.sign(Number(x) - Number(y));
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x < y ? -1 : 1;
  }
  return Math.sign(a.pre.length - b.pre.length);
}

/**
 * Checks the published release of a version, as GET /repos/{repo}/releases/tags/v<version> answers.
 *
 * @param {string} version
 * @param {string} commit The commit the tag names.
 * @param {Record<string, unknown>} release
 * @returns {number} The release ID.
 */
export function checkRelease(version, commit, release) {
  releaseVersion(version, 'the version to deploy');
  if (!COMMIT.test(commit ?? '')) throw new Error(`tag v${version} names no commit`);
  if (release === null || typeof release !== 'object') throw new Error('not a release');
  if (release.tag_name !== `v${version}`) {
    throw new Error(`the release found is not the release of v${version}`);
  }
  if (release.draft !== false) throw new Error(`v${version} is a draft release, not published`);
  if (release.prerelease !== false) throw new Error(`v${version} is a prerelease`);
  // Immutable releases lock the tag and the assets at publication: what the check saw stays.
  if (release.immutable !== true) {
    throw new Error(
      `v${version} is not an immutable release: its assets could change after the check; enable immutable releases and release a new version`,
    );
  }
  // release-please names the branch or the commit; a commit must be the tag's.
  const target = release.target_commitish;
  if (typeof target === 'string' && /^[0-9a-f]{40}$/.test(target) && target !== commit) {
    throw new Error(`the release of v${version} targets ${target}, not the tag's commit ${commit}`);
  }
  if (!Number.isSafeInteger(release.id) || release.id <= 0)
    throw new Error('the release has no ID');
  return release.id;
}

/**
 * Reads SHA256SUMS: one `<sha256>  <name>` line per file, each name once.
 *
 * @param {string} text
 * @returns {Map<string, string>} The digest of each name.
 */
export function parseSums(text) {
  const sums = new Map();
  if (!text.endsWith('\n')) throw new Error('SHA256SUMS does not end with a line break');
  for (const line of text.slice(0, -1).split('\n')) {
    const match = /^([0-9a-f]{64}) {2}([A-Za-z0-9._-]+)$/.exec(line);
    if (match === null) throw new Error('SHA256SUMS has a line that is not `<sha256>  <name>`');
    const [, digest, name] = match;
    if (sums.has(name)) throw new Error(`SHA256SUMS lists ${name} twice`);
    sums.set(name, digest);
  }
  return sums;
}

/**
 * Reads the asset list the workflow wrote: one JSON object per line, `id`, `name`, `state` and
 * `digest` (`sha256:<hex>`) as the API gives them.
 *
 * @param {string} text
 * @returns {Map<string, { id: number, digest: string }>} Each uploaded asset by name, its bare digest.
 */
export function parseAssets(text) {
  const assets = new Map();
  for (const line of text.split('\n').filter((entry) => entry.trim() !== '')) {
    let asset;
    try {
      asset = JSON.parse(line);
    } catch {
      throw new Error('the asset list is not one JSON object per line');
    }
    const name = asset?.name;
    if (typeof name !== 'string' || name === '') throw new Error('an asset has no name');
    if (assets.has(name)) throw new Error(`the release holds ${name} twice`);
    if (asset.state !== 'uploaded') throw new Error(`${name} is not uploaded (${asset.state})`);
    const digest = typeof asset.digest === 'string' ? asset.digest : '';
    if (!digest.startsWith('sha256:') || !SHA256.test(digest.slice(7))) {
      throw new Error(`GitHub gives no SHA-256 digest of ${name}`);
    }
    assets.set(name, { id: asset.id, digest: digest.slice(7) });
  }
  return assets;
}

/**
 * Checks a date and time is RFC 3339 and exists: no 31 February, no leap second.
 *
 * @param {string} text
 * @returns {boolean}
 */
function realDate(text) {
  const match = RFC3339.exec(text);
  if (match === null) return false;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
  const days = month === 2 ? (leap ? 29 : 28) : [4, 6, 9, 11].includes(month) ? 30 : 31;
  return Number(match[3]) <= days;
}

/**
 * Checks an installer address as the cadenway-ops agent does: https, a host that is a domain name
 * (its last label neither decimal nor hexadecimal, which the updater reads as an IPv4 address), a
 * port up to 65535.
 *
 * @param {unknown} url
 * @returns {boolean}
 */
function installerUrl(url) {
  if (typeof url !== 'string') return false;
  const match = INSTALLER.exec(url);
  if (match === null) return false;
  const { last, port } = match.groups;
  return (
    !/^([0-9]+|0[xX][0-9A-Fa-f]*)$/.test(last) && (port === undefined || Number(port) <= 65535)
  );
}

/**
 * Checks an updater manifest is one cadenway-ops publishes (the checks of its agent) and the one of
 * this release: its version, and each platform's installer an asset of this very release.
 *
 * @param {string} text The manifest, as published.
 * @param {string} version
 * @param {string} repository `owner/name`.
 * @param {Set<string>} names The release's assets.
 */
export function checkManifest(text, version, repository, names) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error('the update manifest is not one JSON document');
  }
  if (manifest === null || typeof manifest !== 'object' || Array.isArray(manifest)) {
    throw new Error('the update manifest is not a JSON object');
  }
  if (typeof manifest.version !== 'string' || !SEMVER.test(manifest.version)) {
    throw new Error('the update manifest has no SemVer version');
  }
  if (manifest.version !== version) {
    throw new Error(`the update manifest offers ${manifest.version}, not ${version}`);
  }
  if (
    Object.hasOwn(manifest, 'pub_date') &&
    (typeof manifest.pub_date !== 'string' || !realDate(manifest.pub_date))
  ) {
    throw new Error('the pub_date of the update manifest is not an RFC 3339 date that exists');
  }
  if (Object.hasOwn(manifest, 'notes') && typeof manifest.notes !== 'string') {
    throw new Error('the notes of the update manifest are not a string');
  }
  const { platforms } = manifest;
  if (
    platforms === null ||
    typeof platforms !== 'object' ||
    Array.isArray(platforms) ||
    Object.keys(platforms).length === 0
  ) {
    throw new Error('the update manifest names no platform');
  }
  const base = `https://github.com/${repository}/releases/download/v${version}/`;
  for (const [platform, entry] of Object.entries(platforms)) {
    if (entry === null || typeof entry !== 'object' || Array.isArray(entry)) {
      throw new Error(`${platform}: not an object`);
    }
    if (!installerUrl(entry.url)) throw new Error(`${platform}: not an https installer address`);
    if (typeof entry.signature !== 'string' || entry.signature === '') {
      throw new Error(`${platform}: no signature`);
    }
    const name = entry.url.startsWith(base) ? entry.url.slice(base.length) : '';
    if (!names.has(name)) {
      throw new Error(`${platform}: the installer is not an asset of the release of v${version}`);
    }
  }
}

/**
 * The SHA-256 of bytes, in hexadecimal.
 *
 * @param {Buffer} data
 * @returns {string}
 */
function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/** The release's own description, written by release.yml. */
export const METADATA = 'release-metadata.json';
const KEY_ID = /^[0-9a-f]{16}$/;

/**
 * The ID of the updater key that made a signature (a `.sig` file's content, as the manifest
 * carries it): the 8 bytes after the algorithm in a minisign signature, in hexadecimal.
 *
 * @param {unknown} signature
 * @returns {string}
 */
export function signatureKeyId(signature) {
  const lines =
    typeof signature === 'string'
      ? Buffer.from(signature.trim(), 'base64').toString('utf8').split('\n')
      : [];
  const raw = Buffer.from((lines[1] ?? '').replace(/\r$/, ''), 'base64');
  const algorithm = raw.subarray(0, 2).toString('latin1');
  if (
    !lines[0]?.startsWith('untrusted comment: ') ||
    raw.length !== 74 ||
    !['Ed', 'ED'].includes(algorithm)
  ) {
    throw new Error('not an updater signature');
  }
  return raw.subarray(2, 10).toString('hex');
}

/**
 * The ID of the key that signed every package of a manifest: one key for all platforms.
 *
 * @param {string} text The manifest.
 * @returns {string}
 */
export function manifestKeyId(text) {
  const ids = new Set();
  for (const [platform, entry] of Object.entries(JSON.parse(text).platforms ?? {})) {
    try {
      ids.add(signatureKeyId(entry?.signature));
    } catch {
      throw new Error(`${platform}: not an updater signature`);
    }
  }
  if (ids.size !== 1) throw new Error('the packages of the manifest are not signed with one key');
  return [...ids][0];
}

/**
 * Reads release-metadata.json and checks it describes this release: its version, the commit the
 * tag names, a release version as the web application floor, for each environment the key ID
 * that signs and the key IDs the shells embed, and the systems whose installers are unsigned.
 *
 * @param {string} text
 * @param {string} version
 * @param {string} commit
 * @returns {{ version: string, commit: string, requiresWebapp: string, updaterKeys: Record<string, { signing: string, embedded: string[] }>, unsigned: string[] }}
 */
export function checkMetadata(text, version, commit) {
  let metadata;
  try {
    metadata = JSON.parse(text);
  } catch {
    throw new Error(`${METADATA} is not JSON`);
  }
  if (metadata === null || typeof metadata !== 'object')
    throw new Error(`${METADATA} is not an object`);
  releaseVersion(version, 'the version of the release');
  if (!COMMIT.test(commit ?? '')) throw new Error(`${METADATA} names no commit`);
  if (metadata.version !== version)
    throw new Error(`${METADATA} is not the metadata of ${version}`);
  if (metadata.commit !== commit) {
    throw new Error(
      `${METADATA} was built from ${metadata.commit}, not from the tag's commit ${commit}`,
    );
  }
  releaseVersion(metadata.requiresWebapp, `the requiresWebapp of ${METADATA}`);
  for (const environment of Object.keys(OPS_FOLDERS)) {
    const keys = metadata.updaterKeys?.[environment];
    if (
      !KEY_ID.test(keys?.signing ?? '') ||
      !Array.isArray(keys.embedded) ||
      keys.embedded.length === 0 ||
      !keys.embedded.every((id) => typeof id === 'string' && KEY_ID.test(id))
    ) {
      throw new Error(`${METADATA} has no updater key IDs for ${environment}`);
    }
  }
  unsignedSystems(metadata.unsigned);
  return metadata;
}

/** The systems whose platform signing a release may leave out (`DESKTOP_UNSIGNED_PLATFORMS`). */
const UNSIGNED_SYSTEMS = ['macos', 'windows'];

/**
 * Checks the `unsigned` list of release-metadata.json: the systems whose installers carry no
 * Developer ID and notarization (macOS) or Authenticode signature (Windows), sorted, each once,
 * empty when every installer is signed. Deploy accepts either; the updater signatures it checks are
 * the same.
 *
 * @param {unknown} unsigned
 * @returns {string[]}
 */
function unsignedSystems(unsigned) {
  if (
    !Array.isArray(unsigned) ||
    !unsigned.every(
      (system, index) =>
        UNSIGNED_SYSTEMS.includes(system) &&
        (index === 0 ||
          UNSIGNED_SYSTEMS.indexOf(unsigned[index - 1]) < UNSIGNED_SYSTEMS.indexOf(system)),
    )
  ) {
    throw new Error(
      `the unsigned of ${METADATA} is not a sorted list of ${UNSIGNED_SYSTEMS.join(' and ')}, each once`,
    );
  }
  return unsigned;
}

/**
 * Checks a release's assets, its metadata and the update manifest of an environment.
 *
 * @param {{ version: string, environment: string, repository: string, commit: string, assets: string, sums: Buffer, manifest: Buffer, metadata: Buffer, packageJson: string, pinned?: Record<string, string> }} inputs
 *   The asset list the workflow wrote; the bytes of SHA256SUMS, update-<environment>.json and
 *   release-metadata.json it downloaded; the package.json of the commit; and the values an
 *   earlier check of the same run pinned (commit, sums, manifest, metadata), each optional.
 * @returns {{ commit: string, floor: string, sums: string, manifest: string, metadata: string }}
 */
export function checkAssets({
  version,
  environment,
  repository,
  commit,
  assets,
  sums,
  manifest,
  metadata,
  packageJson,
  pinned = {},
}) {
  inputs(version, environment);
  if (!REPOSITORY.test(repository ?? '')) throw new Error('not a repository (owner/name)');
  if (!COMMIT.test(commit ?? '')) throw new Error(`tag v${version} names no commit`);
  const listed = parseAssets(assets);
  const manifestName = `update-${environment}.json`;
  for (const name of ['SHA256SUMS', 'SHA256SUMS.asc', METADATA, manifestName]) {
    if (!listed.has(name)) throw new Error(`the release of v${version} has no ${name}`);
  }
  const digests = { sums: sha256(sums), manifest: sha256(manifest), metadata: sha256(metadata) };
  for (const [key, name] of [
    ['sums', 'SHA256SUMS'],
    ['manifest', manifestName],
    ['metadata', METADATA],
  ]) {
    if (digests[key] !== listed.get(name).digest) {
      throw new Error(`the ${name} downloaded does not have its GitHub digest`);
    }
  }
  const expected = parseSums(sums.toString('utf8'));
  const names = [...new Set([...listed.keys(), ...expected.keys()])]
    .filter((name) => name !== 'SHA256SUMS' && name !== 'SHA256SUMS.asc')
    .sort();
  const differing = names.filter((name) => listed.get(name)?.digest !== expected.get(name));
  if (differing.length > 0) {
    throw new Error(`the release's assets differ from its SHA256SUMS: [${differing.join(', ')}]`);
  }
  const described = checkMetadata(metadata.toString('utf8'), version, commit);
  const declared = webappFloor(packageJson);
  if (declared !== described.requiresWebapp) {
    throw new Error(
      `the package.json of v${version} declares cadenway-webapp ${declared}, its build ${described.requiresWebapp}`,
    );
  }
  const manifestText = manifest.toString('utf8');
  checkManifest(manifestText, version, repository, new Set(names));
  const signing = manifestKeyId(manifestText);
  if (signing !== described.updaterKeys[environment].signing) {
    throw new Error(
      `${manifestName} is signed with key ${signing}, not with ${described.updaterKeys[environment].signing}, the key of ${METADATA}`,
    );
  }
  const result = { commit, floor: described.requiresWebapp, ...digests };
  for (const [key, value] of Object.entries(pinned)) {
    if (!Object.hasOwn(result, key) || key === 'floor') throw new Error(`nothing to pin as ${key}`);
    if (result[key] !== value) {
      throw new Error(
        `${key} of v${version} changed since the check: ${result[key]}, not ${value}`,
      );
    }
  }
  return result;
}

/**
 * Reads the version the environment's feed offers now, from its manifest in cadenway-ops.
 *
 * @param {string | null} text The manifest, or null when the environment has none.
 * @returns {string | null}
 */
export function deployedVersion(text) {
  if (text === null) return null;
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error('the update.json the environment offers now is not JSON');
  }
  const version = manifest?.version;
  return releaseVersion(version, 'the version the environment offers now');
}

/**
 * Checks the shells of the deployed release can install a manifest's packages: its signing key
 * must be one they embed for the environment. Across an updater key rotation, an older release
 * signed with a retired key would pass every other check, then be refused by every shell.
 *
 * @param {string} environment
 * @param {string} manifestText The manifest about to be written.
 * @param {string} deployedMetadata release-metadata.json of the release the feed offers now.
 * @returns {string} The signing key ID.
 */
export function checkKeys(environment, manifestText, deployedMetadata) {
  if (!Object.hasOwn(OPS_FOLDERS, environment ?? '')) throw new Error('not an environment');
  const signing = manifestKeyId(manifestText);
  let metadata;
  try {
    metadata = JSON.parse(deployedMetadata);
  } catch {
    throw new Error(`the ${METADATA} of the deployed release is not JSON`);
  }
  checkMetadata(deployedMetadata, metadata?.version, metadata?.commit);
  const embedded = metadata.updaterKeys[environment].embedded;
  if (!embedded.includes(signing)) {
    throw new Error(
      `the packages are signed with key ${signing}, but the shells of ${metadata.version}, which ${environment} offers now, embed only [${embedded.join(', ')}]: they would refuse it; release a new version signed with a key they embed`,
    );
  }
  return signing;
}

/**
 * Reads the oldest web application a release works with: `cadenway.requires-webapp` of its
 * package.json. Every release declares one.
 *
 * @param {string} text The package.json of the released commit.
 * @returns {string}
 */
export function webappFloor(text) {
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw new Error('the package.json of the release is not JSON');
  }
  const floor = manifest?.cadenway?.['requires-webapp'];
  if (floor === undefined) {
    throw new Error('the package.json of the release declares no cadenway.requires-webapp');
  }
  return releaseVersion(floor, 'cadenway.requires-webapp');
}

/**
 * Reads WEBAPP_VERSION from an environment's versions.env (`NAME=value` lines, comments, blank
 * lines).
 *
 * @param {string} text
 * @returns {string | null} The version, or null when the environment runs no web application.
 */
export function webappVersion(text) {
  const values = text
    .split('\n')
    .map((line) => line.replace(/\r$/, ''))
    .filter((line) => /^WEBAPP_VERSION=/.test(line))
    .map((line) => line.slice('WEBAPP_VERSION='.length));
  if (values.length > 1) throw new Error('versions.env sets WEBAPP_VERSION more than once');
  if (values.length === 0) return null;
  if (!SEMVER.test(values[0]))
    throw new Error('the WEBAPP_VERSION of versions.env is not a version');
  return values[0];
}

/**
 * Checks the environment's web application is at least the release's floor.
 *
 * @param {string} floor
 * @param {string} versionsEnv The environment's versions.env.
 * @returns {string} The environment's web application version.
 */
export function checkWebapp(floor, versionsEnv) {
  releaseVersion(floor, 'cadenway.requires-webapp');
  const webapp = webappVersion(versionsEnv);
  if (webapp === null) {
    throw new Error(
      `the environment runs no web application (no WEBAPP_VERSION); this release needs cadenway-webapp ${floor} or later`,
    );
  }
  if (compareVersions(webapp, floor) < 0) {
    throw new Error(
      `the environment runs cadenway-webapp ${webapp}, older than ${floor}, which this release needs: deploy cadenway-webapp ${floor} or later first`,
    );
  }
  return webapp;
}

/**
 * Runs one command.
 *
 * @param {string[]} args
 */
function main([command, ...args]) {
  switch (command) {
    case 'inputs': {
      const [version, environment] = args;
      console.log(inputs(version, environment));
      break;
    }
    case 'release': {
      const [version, commit, file] = args;
      let release;
      try {
        release = JSON.parse(readFileSync(file, 'utf8'));
      } catch {
        throw new Error('the release cannot be read');
      }
      console.log(checkRelease(version, commit, release));
      break;
    }
    case 'asset-id': {
      const [file, name] = args;
      const asset = parseAssets(readFileSync(file, 'utf8')).get(name);
      if (!Number.isSafeInteger(asset?.id) || asset.id <= 0) {
        throw new Error(`the release has no ${name}`);
      }
      console.log(asset.id);
      break;
    }
    case 'assets': {
      const [version, environment, repository, commit, assetsFile, dir, packageFile, ...rest] =
        args;
      // Checked before it names a file.
      inputs(version, environment);
      const pinned = {};
      for (const pin of rest) {
        const match = /^(commit|sums|manifest|metadata)=([0-9a-f]+)$/.exec(pin);
        if (match === null) throw new Error('a pinned value is not name=<hex>');
        pinned[match[1]] = match[2];
      }
      const result = checkAssets({
        version,
        environment,
        repository,
        commit,
        assets: readFileSync(assetsFile, 'utf8'),
        sums: readFileSync(join(dir, 'SHA256SUMS')),
        manifest: readFileSync(join(dir, `update-${environment}.json`)),
        metadata: readFileSync(join(dir, METADATA)),
        packageJson: readFileSync(packageFile, 'utf8'),
        pinned,
      });
      for (const [name, value] of Object.entries(result)) console.log(`${name}=${value}`);
      break;
    }
    case 'deployed': {
      const [file] = args;
      let text = null;
      try {
        text = readFileSync(file, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT')
          throw new Error('the update.json of the environment cannot be read');
      }
      const version = deployedVersion(text);
      if (version !== null) console.log(version);
      break;
    }
    case 'keys': {
      const [environment, manifestFile, metadataFile] = args;
      const signing = checkKeys(
        environment,
        readFileSync(manifestFile, 'utf8'),
        readFileSync(metadataFile, 'utf8'),
      );
      console.log(
        `the shells ${environment} offers now embed key ${signing}, which signs this release`,
      );
      break;
    }
    case 'webapp': {
      const [floor, file] = args;
      let text = '';
      try {
        text = readFileSync(file, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT')
          throw new Error('the versions.env of the environment cannot be read');
      }
      const webapp = checkWebapp(floor, text);
      console.log(`cadenway-webapp ${webapp} is at least ${floor}, which this release needs`);
      break;
    }
    default:
      throw new Error(
        'usage: deploy-checks.mjs inputs|release|asset-id|assets|webapp|deployed|keys ...',
      );
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  try {
    main(process.argv.slice(2));
  } catch (error) {
    console.error(`::error::${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
