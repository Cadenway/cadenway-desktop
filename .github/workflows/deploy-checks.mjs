// Checks of the Deploy workflow (deploy.yml): dependency-free, it reads files the workflow fetched
// and prints names, versions and digests only. Each command fails with `::error::<reason>`.
//
//   node deploy-checks.mjs inputs <version> <environment>
//     Fails unless the version is a release version (1.4.0; prereleases are refused) and the
//     environment is staging or production. Prints the environment's cadenway-ops folder.
//   node deploy-checks.mjs release <version> <commit> <release file>
//     Fails unless the release (GET /repos/{repo}/releases/tags/v<version>) is that version's
//     published release, not a draft nor a prerelease, and does not target another commit than
//     the tag's. Prints the release ID.
//   node deploy-checks.mjs assets <version> <environment> <repository> <assets file> <dir>
//     Fails unless the release's assets (one JSON object per line: id, name, state, digest as the
//     API lists them) are exactly the files SHA256SUMS lists, with GitHub's digest of each equal to
//     its line, and SHA256SUMS, SHA256SUMS.asc and update-<environment>.json are among them; the
//     directory holds the downloaded SHA256SUMS and update-<environment>.json, whose bytes must
//     have GitHub's digest, and the manifest must be one cadenway-ops serves (the checks of its
//     agent) for this version, every installer an asset of this release. Prints the manifest's
//     SHA-256.
//   node deploy-checks.mjs floor <package.json>
//     Prints `cadenway.requires-webapp`, the oldest web application the release works with.
//   node deploy-checks.mjs webapp <floor> <versions.env>
//     Fails unless the WEBAPP_VERSION of the environment (cadenway-ops versions.env) is at least
//     the floor.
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

/**
 * Checks a release's assets and the update manifest of an environment.
 *
 * @param {{ version: string, environment: string, repository: string, assets: string, sums: Buffer, manifest: Buffer }} inputs
 *   The asset list the workflow wrote, and the bytes of SHA256SUMS and update-<environment>.json
 *   it downloaded.
 * @returns {string} The SHA-256 of the manifest.
 */
export function checkAssets({ version, environment, repository, assets, sums, manifest }) {
  inputs(version, environment);
  if (!REPOSITORY.test(repository ?? '')) throw new Error('not a repository (owner/name)');
  const listed = parseAssets(assets);
  const manifestName = `update-${environment}.json`;
  for (const name of ['SHA256SUMS', 'SHA256SUMS.asc', manifestName]) {
    if (!listed.has(name)) throw new Error(`the release of v${version} has no ${name}`);
  }
  if (sha256(sums) !== listed.get('SHA256SUMS').digest) {
    throw new Error('the SHA256SUMS downloaded does not have its GitHub digest');
  }
  const expected = parseSums(sums.toString('utf8'));
  const names = [...new Set([...listed.keys(), ...expected.keys()])]
    .filter((name) => name !== 'SHA256SUMS' && name !== 'SHA256SUMS.asc')
    .sort();
  const differing = names.filter((name) => listed.get(name)?.digest !== expected.get(name));
  if (differing.length > 0) {
    throw new Error(`the release's assets differ from its SHA256SUMS: [${differing.join(', ')}]`);
  }
  const digest = sha256(manifest);
  if (digest !== listed.get(manifestName).digest) {
    throw new Error(`the ${manifestName} downloaded does not have its GitHub digest`);
  }
  checkManifest(manifest.toString('utf8'), version, repository, new Set(names));
  return digest;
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
    case 'assets': {
      const [version, environment, repository, assetsFile, dir] = args;
      // Checked before it names a file.
      inputs(version, environment);
      const digest = checkAssets({
        version,
        environment,
        repository,
        assets: readFileSync(assetsFile, 'utf8'),
        sums: readFileSync(join(dir, 'SHA256SUMS')),
        manifest: readFileSync(join(dir, `update-${environment}.json`)),
      });
      console.log(digest);
      break;
    }
    case 'floor': {
      const [file] = args;
      console.log(webappFloor(readFileSync(file, 'utf8')));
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
      throw new Error('usage: deploy-checks.mjs inputs|release|assets|floor|webapp ...');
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
