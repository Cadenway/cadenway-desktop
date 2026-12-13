// Assets of a release, for release.yml: dependency-free, it reads and writes files and prints
// names and versions only, never a signature or a key.
//
//   node release-assets.mjs config <out file>
//     Writes the configuration the release adds to a build: the updater's public key
//     (TAURI_UPDATER_PUBKEY) and, on Windows, the sign command of Azure Artifact Signing
//     (SIGNTOOL, ARTIFACT_SIGNING_DLIB, ARTIFACT_SIGNING_METADATA).
//   node release-assets.mjs signing-metadata <out file>
//     Writes the metadata file of the Artifact Signing client (AZURE_ARTIFACT_SIGNING_ENDPOINT,
//     _ACCOUNT, _PROFILE), which authenticates through the Azure CLI session only.
//   node release-assets.mjs collect <bundle dir> <out dir> <environment> <version> <platform>
//     Copies the installers and updater packages one build made, under their release names, and
//     fails unless each expected file is there exactly once.
//   node release-assets.mjs manifest <dir> <environment> <version> <download base URL> <date>
//     Writes update-<environment>.json, the updater manifest the Deploy workflow copies into
//     cadenway-ops, after checking each updater signature names its file and the version.
//   node release-assets.mjs checksums <dir>
//     Writes SHA256SUMS over every asset, in the format of `sha256sum --check`.
//   node release-assets.mjs check <dir> <version>
//     Fails unless the directory holds exactly the assets of a complete release.
//   node release-assets.mjs check-names <version> <file>
//     The same check on the asset names of a release, one per line.
import { createHash } from 'node:crypto';
import { copyFileSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/** The environments built for each release, as the Deploy workflow names them. */
export const ENVIRONMENTS = ['staging', 'production'];

/**
 * What each platform's build produces, by the folder of Tauri's bundle directory it lands in and
 * its suffix, and the release name it takes after `cadenway-desktop-<environment>-<version>-`.
 * `updater` marks the package each platform's updater downloads, with its manifest key.
 */
export const PLATFORMS = {
  'macos-aarch64': [
    { folder: 'dmg', suffix: '.dmg', name: 'macos-aarch64.dmg' },
    {
      folder: 'macos',
      suffix: '.app.tar.gz',
      name: 'macos-aarch64.app.tar.gz',
      updater: 'darwin-aarch64',
    },
  ],
  'macos-x86_64': [
    { folder: 'dmg', suffix: '.dmg', name: 'macos-x86_64.dmg' },
    {
      folder: 'macos',
      suffix: '.app.tar.gz',
      name: 'macos-x86_64.app.tar.gz',
      updater: 'darwin-x86_64',
    },
  ],
  'windows-x86_64': [
    {
      folder: 'nsis',
      suffix: '-setup.exe',
      name: 'windows-x86_64-setup.exe',
      updater: 'windows-x86_64',
    },
    // Signed for the updater too: administrators of managed fleets may check it, though the shell
    // installed from the MSI never updates itself.
    { folder: 'msi', suffix: '.msi', name: 'windows-x86_64.msi', signed: true },
  ],
  'linux-x86_64': [
    {
      folder: 'appimage',
      suffix: '.AppImage',
      name: 'linux-x86_64.AppImage',
      updater: 'linux-x86_64',
    },
    { folder: 'deb', suffix: '.deb', name: 'linux-x86_64.deb' },
    { folder: 'rpm', suffix: '.rpm', name: 'linux-x86_64.rpm' },
  ],
};

const VERSION = /^\d+\.\d+\.\d+$/;

/** Microsoft's RFC 3161 time-stamping service for Artifact Signing. */
export const TIMESTAMP_URL = 'http://timestamp.acs.microsoft.com';

/** The regional endpoints of Azure Artifact Signing. */
const SIGNING_ENDPOINT = /^https:\/\/[a-z0-9]+\.codesigning\.azure\.net\/?$/;

/** Every credential the Artifact Signing client may try, but the Azure CLI session's. */
const EXCLUDED_CREDENTIALS = [
  'EnvironmentCredential',
  'ManagedIdentityCredential',
  'WorkloadIdentityCredential',
  'SharedTokenCacheCredential',
  'VisualStudioCredential',
  'VisualStudioCodeCredential',
  'AzurePowerShellCredential',
  'AzureDeveloperCliCredential',
  'InteractiveBrowserCredential',
];

/**
 * Checks the updater's public key has the shape the Tauri CLI gives it: the base64 of a minisign
 * public key file. The key itself is never printed.
 *
 * @param {string | undefined} pubkey
 * @returns {string} The key, trimmed.
 */
export function updaterPublicKey(pubkey) {
  const key = (pubkey ?? '').trim();
  const lines = Buffer.from(key, 'base64').toString('utf8').split('\n');
  if (key === '' || !lines[0]?.startsWith('untrusted comment: ') || !lines[1]?.startsWith('RW')) {
    throw new Error('TAURI_UPDATER_PUBKEY is not a Tauri updater public key');
  }
  return key;
}

/**
 * The configuration the release merges last into a build: the updater's public key, and on
 * Windows the command that signs each binary through Azure Artifact Signing.
 *
 * @param {{ pubkey?: string, signtool?: string, dlib?: string, metadata?: string }} inputs
 * @returns {object}
 */
export function releaseConfig({ pubkey, signtool, dlib, metadata }) {
  const config = { plugins: { updater: { pubkey: updaterPublicKey(pubkey) } } };
  const windows = [signtool, dlib, metadata];
  if (windows.some((value) => value !== undefined && value !== '')) {
    if (!windows.every((value) => value !== undefined && value !== '')) {
      throw new Error('signing on Windows needs SIGNTOOL, ARTIFACT_SIGNING_DLIB and _METADATA');
    }
    const args = ['sign', '/v', '/fd', 'SHA256', '/tr', TIMESTAMP_URL, '/td', 'SHA256'];
    config.bundle = {
      windows: {
        signCommand: { cmd: signtool, args: [...args, '/dlib', dlib, '/dmdf', metadata, '%1'] },
      },
    };
  }
  return config;
}

/**
 * The metadata file of the Artifact Signing client: the account and certificate profile, and the
 * Azure CLI session of azure/login (OpenID Connect) as the only credential.
 *
 * @param {{ endpoint?: string, account?: string, profile?: string }} inputs
 * @returns {object}
 */
export function signingMetadata({ endpoint, account, profile }) {
  if (!SIGNING_ENDPOINT.test(endpoint ?? '')) {
    throw new Error('AZURE_ARTIFACT_SIGNING_ENDPOINT is not an Artifact Signing endpoint');
  }
  for (const [name, value] of [
    ['AZURE_ARTIFACT_SIGNING_ACCOUNT', account],
    ['AZURE_ARTIFACT_SIGNING_PROFILE', profile],
  ]) {
    if (!/^[A-Za-z0-9-]{3,64}$/.test(value ?? '')) throw new Error(`${name} is not a name`);
  }
  return {
    Endpoint: endpoint,
    CodeSigningAccountName: account,
    CertificateProfileName: profile,
    ExcludeCredentials: EXCLUDED_CREDENTIALS,
  };
}

/**
 * Checks a value is a release version (`major.minor.patch`).
 *
 * @param {string} version
 * @returns {string} The version.
 */
function releaseVersion(version) {
  if (!VERSION.test(version)) throw new Error(`not a release version: ${JSON.stringify(version)}`);
  return version;
}

/**
 * Checks a value names a built environment.
 *
 * @param {string} environment
 * @returns {string} The environment.
 */
function environmentName(environment) {
  if (!ENVIRONMENTS.includes(environment)) {
    throw new Error(`unknown environment: ${JSON.stringify(environment)}`);
  }
  return environment;
}

/**
 * The release name of an asset.
 *
 * @param {string} environment
 * @param {string} version
 * @param {string} name The platform part of the name.
 * @returns {string}
 */
export function assetName(environment, version, name) {
  return `cadenway-desktop-${environmentName(environment)}-${releaseVersion(version)}-${name}`;
}

/**
 * The assets one build makes: each package, then its updater signature when it has one.
 *
 * @param {string} environment
 * @param {string} version
 * @param {string} platform
 * @returns {string[]}
 */
export function buildAssets(environment, version, platform) {
  const files = PLATFORMS[platform];
  if (files === undefined) throw new Error(`unknown platform: ${JSON.stringify(platform)}`);
  return files.flatMap((file) => {
    const name = assetName(environment, version, file.name);
    return file.updater !== undefined || file.signed === true ? [name, `${name}.sig`] : [name];
  });
}

/**
 * Every asset of a complete release, sorted: the builds, the updater manifests, the checksums and
 * their signature.
 *
 * @param {string} version
 * @returns {string[]}
 */
export function releaseAssets(version) {
  const names = ENVIRONMENTS.flatMap((environment) => [
    ...Object.keys(PLATFORMS).flatMap((platform) => buildAssets(environment, version, platform)),
    `update-${environment}.json`,
  ]);
  return [...names, 'SHA256SUMS', 'SHA256SUMS.asc'].sort();
}

/**
 * Copies one build's packages under their release names.
 *
 * @param {string} bundleDir Tauri's `bundle` directory of the build.
 * @param {string} outDir
 * @param {string} environment
 * @param {string} version
 * @param {string} platform
 * @returns {string[]} The names written.
 */
export function collect(bundleDir, outDir, environment, version, platform) {
  const files = PLATFORMS[platform];
  if (files === undefined) throw new Error(`unknown platform: ${JSON.stringify(platform)}`);
  mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const file of files) {
    const folder = join(bundleDir, file.folder);
    let entries;
    try {
      entries = readdirSync(folder);
    } catch {
      throw new Error(`${file.folder}: the build made no such bundle`);
    }
    const found = entries.filter((entry) => entry.endsWith(file.suffix));
    if (found.length !== 1) {
      throw new Error(`${file.folder}: expected one *${file.suffix}, found ${found.length}`);
    }
    const [source] = found;
    const name = assetName(environment, version, file.name);
    copyFileSync(join(folder, source), join(outDir, name));
    written.push(name);
    if (file.updater !== undefined || file.signed === true) {
      if (!entries.includes(`${source}.sig`)) throw new Error(`${source}: no updater signature`);
      copyFileSync(join(folder, `${source}.sig`), join(outDir, `${name}.sig`));
      written.push(`${name}.sig`);
    }
  }
  return written;
}

/**
 * Reads an updater signature (the base64 of a minisign signature file) and the fields of its
 * trusted comment, which the signature covers.
 *
 * @param {string} signature The content of a `.sig` file.
 * @returns {Record<string, string>} The trusted comment's fields.
 */
export function trustedFields(signature) {
  const text = Buffer.from(signature.trim(), 'base64').toString('utf8');
  const lines = text.split('\n');
  const comment = lines.find((line) => line.startsWith('trusted comment: '));
  if (!lines[0]?.startsWith('untrusted comment: ') || comment === undefined || lines.length < 4) {
    throw new Error('not an updater signature');
  }
  return Object.fromEntries(
    comment
      .slice('trusted comment: '.length)
      .split('\t')
      .map((field) => {
        const colon = field.indexOf(':');
        return colon < 0 ? [field, ''] : [field.slice(0, colon), field.slice(colon + 1)];
      }),
  );
}

/**
 * The updater manifest of an environment, with each platform's package URL and signature. Each
 * signature must name the version: the shell requires it (`requireSignedVersion`).
 *
 * @param {string} dir The release assets.
 * @param {string} environment
 * @param {string} version
 * @param {string} baseUrl The release's download URL, ending with `/`.
 * @param {string} date The publication date, RFC 3339.
 * @returns {object} The manifest.
 */
export function manifest(dir, environment, version, baseUrl, date) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' || !base.pathname.endsWith('/')) {
    throw new Error('the download base must be an https URL ending with /');
  }
  if (Number.isNaN(Date.parse(date))) throw new Error('not a date');
  const platforms = {};
  for (const files of Object.values(PLATFORMS)) {
    for (const file of files) {
      if (file.updater === undefined) continue;
      const name = assetName(environment, version, file.name);
      const signature = readFileSync(join(dir, `${name}.sig`), 'utf8').trim();
      const fields = trustedFields(signature);
      if (fields.version !== version) {
        throw new Error(`${name}: the signature does not name version ${version}`);
      }
      platforms[file.updater] = { signature, url: new URL(name, base).href };
    }
  }
  return { version: releaseVersion(version), pub_date: date, platforms };
}

/**
 * The SHA256SUMS of the files of a directory, sorted by name, without the sums and their
 * signature.
 *
 * @param {string} dir
 * @returns {string}
 */
export function checksums(dir) {
  return readdirSync(dir)
    .filter((name) => name !== 'SHA256SUMS' && name !== 'SHA256SUMS.asc')
    .sort()
    .map((name) => {
      const digest = createHash('sha256')
        .update(readFileSync(join(dir, name)))
        .digest('hex');
      return `${digest}  ${name}\n`;
    })
    .join('');
}

/**
 * Fails unless a directory holds exactly the assets of a complete release.
 *
 * @param {string} dir
 * @param {string} version
 */
export function check(dir, version) {
  checkNames(readdirSync(dir), version);
}

/**
 * Fails unless the names are exactly the assets of a complete release.
 *
 * @param {string[]} names
 * @param {string} version
 */
export function checkNames(names, version) {
  const expected = releaseAssets(version);
  const present = [...names].sort();
  const duplicated = present.filter((name, index) => present.indexOf(name) !== index);
  if (duplicated.length > 0) throw new Error(`duplicated assets [${duplicated.join(', ')}]`);
  const missing = expected.filter((name) => !present.includes(name));
  const extra = present.filter((name) => !expected.includes(name));
  if (missing.length > 0 || extra.length > 0) {
    throw new Error(
      `incomplete release: missing [${missing.join(', ')}], extra [${extra.join(', ')}]`,
    );
  }
}

/**
 * Runs one command.
 *
 * @param {string[]} args
 */
function main([command, ...args]) {
  switch (command) {
    case 'config': {
      const [out] = args;
      const config = releaseConfig({
        pubkey: process.env.TAURI_UPDATER_PUBKEY,
        signtool: process.env.SIGNTOOL,
        dlib: process.env.ARTIFACT_SIGNING_DLIB,
        metadata: process.env.ARTIFACT_SIGNING_METADATA,
      });
      writeFileSync(out, `${JSON.stringify(config, null, 2)}\n`);
      console.log(
        `release configuration${config.bundle === undefined ? '' : ' with Windows signing'}`,
      );
      break;
    }
    case 'signing-metadata': {
      const [out] = args;
      const metadata = signingMetadata({
        endpoint: process.env.AZURE_ARTIFACT_SIGNING_ENDPOINT,
        account: process.env.AZURE_ARTIFACT_SIGNING_ACCOUNT,
        profile: process.env.AZURE_ARTIFACT_SIGNING_PROFILE,
      });
      writeFileSync(out, `${JSON.stringify(metadata, null, 2)}\n`);
      console.log('Artifact Signing metadata');
      break;
    }
    case 'check-names': {
      const [version, file] = args;
      const names = readFileSync(file, 'utf8')
        .split('\n')
        .filter((name) => name !== '');
      checkNames(names, version);
      console.log(`complete release ${version}`);
      break;
    }
    case 'collect': {
      const [bundleDir, outDir, environment, version, platform] = args;
      for (const name of collect(bundleDir, outDir, environment, version, platform)) {
        console.log(name);
      }
      break;
    }
    case 'manifest': {
      const [dir, environment, version, baseUrl, date] = args;
      const content = manifest(dir, environment, version, baseUrl, date);
      writeFileSync(
        join(dir, `update-${environment}.json`),
        `${JSON.stringify(content, null, 2)}\n`,
      );
      console.log(`update-${environment}.json: ${version}`);
      break;
    }
    case 'checksums': {
      const [dir] = args;
      writeFileSync(join(dir, 'SHA256SUMS'), checksums(dir));
      console.log('SHA256SUMS');
      break;
    }
    case 'check': {
      const [dir, version] = args;
      check(dir, version);
      console.log(`complete release ${version}`);
      break;
    }
    default:
      throw new Error(
        'usage: release-assets.mjs config|signing-metadata|collect|manifest|checksums|check|check-names ...',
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
