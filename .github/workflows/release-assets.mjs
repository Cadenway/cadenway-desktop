// Assets of a release, for release.yml: dependency-free, it reads and writes files and prints
// names and versions only, never a signature or a key.
//
//   node release-assets.mjs check-keys
//     Fails unless both environments' updater public keys (TAURI_UPDATER_PUBKEY_<ENV>, and
//     TAURI_UPDATER_NEXT_PUBKEY_<ENV> when set) are well formed and none is shared.
//   node release-assets.mjs config <out file> <environment>
//     Writes the configuration the release adds to a build of an environment: its updater public
//     key (TAURI_UPDATER_PUBKEY_<ENV>, or TAURI_UPDATER_NEXT_PUBKEY_<ENV> during a rotation; both
//     environments' keys are read, and they must differ) and, on Windows, the sign command of
//     Azure Artifact Signing (SIGNTOOL, ARTIFACT_SIGNING_DLIB, ARTIFACT_SIGNING_METADATA).
//   node release-assets.mjs signing-metadata <out file>
//     Writes the metadata file of the Artifact Signing client (AZURE_ARTIFACT_SIGNING_ENDPOINT,
//     _ACCOUNT, _PROFILE), which authenticates through the Azure CLI session only.
//   node release-assets.mjs collect <bundle dir> <out dir> <environment> <version> <platform>
//     Copies the installers and updater packages one build made, under their release names, and
//     fails unless each expected file is there exactly once.
//   node release-assets.mjs manifest <dir> <environment> <version> <download base URL> <date>
//     Writes update-<environment>.json, the updater manifest the Deploy workflow copies into
//     cadenway-ops, after verifying each updater signature of the environment against its
//     current key (TAURI_UPDATER_PUBKEY_<ENV>) and that it names the version.
//   node release-assets.mjs metadata <dir> <version> <commit> <package.json>
//     Writes release-metadata.json: the version, the built commit, the oldest web application the
//     release works with (`cadenway.requires-webapp`) and, per environment, the ID of the updater
//     key that signs its packages and of the key its shells embed (TAURI_UPDATER_PUBKEY_<ENV>,
//     TAURI_UPDATER_NEXT_PUBKEY_<ENV>). The Deploy workflow reads it.
//   node release-assets.mjs checksums <dir>
//     Writes SHA256SUMS over every asset, in the format of `sha256sum --check`.
//   node release-assets.mjs check <dir> <version>
//     Fails unless the directory holds exactly the assets of a complete release.
//   node release-assets.mjs digests <dir> <out file>
//     Writes the SHA-256 of every asset by name, which the upload and the publication compare.
//   node release-assets.mjs verify-digests <dir> <digests file>
//     Fails unless the directory holds exactly those files, byte for byte.
//   node release-assets.mjs check-digests <version> <digests file> <assets file>
//     Fails unless a release's assets, as the GitHub API lists them with their digest, are
//     exactly those files.
import { createHash, createPublicKey, verify } from 'node:crypto';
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

/** The release's own description, for the Deploy workflow. */
export const METADATA = 'release-metadata.json';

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

/** The signature algorithms of minisign: `Ed` signs the file, `ED` its BLAKE2b-512 hash. */
const SIGNATURE_ALGORITHMS = ['Ed', 'ED'];

/**
 * The repository variables of an environment's updater keys: the public key of the key that signs
 * its packages, and the next key a rotation embeds in the shells before signing with it.
 *
 * @param {string} environment
 * @returns {{ current: string, next: string }}
 */
export function keyVariables(environment) {
  const suffix = environmentName(environment).toUpperCase();
  return { current: `TAURI_UPDATER_PUBKEY_${suffix}`, next: `TAURI_UPDATER_NEXT_PUBKEY_${suffix}` };
}

/**
 * Reads a Tauri updater public key: the base64 of a minisign public key file, whose second line is
 * the base64 of `Ed`, the 8-byte key ID and the 32-byte Ed25519 key. The key is never printed.
 *
 * @param {string | undefined} text
 * @param {string} name The variable it comes from, for the error.
 * @returns {{ text: string, id: Buffer, raw: Buffer, key: import('node:crypto').KeyObject }}
 */
export function publicKey(text, name) {
  const encoded = (text ?? '').trim();
  const lines = Buffer.from(encoded, 'base64')
    .toString('utf8')
    .split('\n')
    .map((line) => line.replace(/\r$/, ''));
  const raw = Buffer.from(lines[1] ?? '', 'base64');
  if (
    encoded === '' ||
    !lines[0]?.startsWith('untrusted comment: ') ||
    raw.length !== 42 ||
    raw.subarray(0, 2).toString('latin1') !== 'Ed'
  ) {
    throw new Error(`${name} is not a Tauri updater public key`);
  }
  const x = raw.subarray(10).toString('base64url');
  const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x }, format: 'jwk' });
  return { text: encoded, id: raw.subarray(2, 10), raw: raw.subarray(10), key };
}

/**
 * The updater keys of both environments, from the repository variables: each environment's
 * current key and, during a rotation, its next one. The environments never share a key, so a
 * production shell never installs a package signed for staging.
 *
 * @param {Record<string, string | undefined>} variables
 * @returns {Record<string, { current: ReturnType<typeof publicKey>, next?: ReturnType<typeof publicKey> }>}
 */
export function updaterKeys(variables) {
  const keys = {};
  for (const environment of ENVIRONMENTS) {
    const names = keyVariables(environment);
    const current = publicKey(variables[names.current], names.current);
    const nextText = (variables[names.next] ?? '').trim();
    const next = nextText === '' ? undefined : publicKey(nextText, names.next);
    if (next !== undefined && next.raw.equals(current.raw)) {
      throw new Error(`${names.next} is the current key; leave it empty outside a rotation`);
    }
    keys[environment] = next === undefined ? { current } : { current, next };
  }
  const [staging, production] = ENVIRONMENTS.map((environment) =>
    Object.values(keys[environment]).map((key) => key.raw),
  );
  if (staging.some((key) => production.some((other) => other.equals(key)))) {
    throw new Error('staging and production must not share an updater key');
  }
  return keys;
}

/**
 * The configuration the release merges last into a build: the updater public key of its
 * environment (the next key during a rotation, so the following release may be signed with it),
 * and on Windows the command that signs each binary through Azure Artifact Signing.
 *
 * @param {{ environment: string, keys: ReturnType<typeof updaterKeys>, signtool?: string, dlib?: string, metadata?: string }} inputs
 * @returns {object}
 */
export function releaseConfig({ environment, keys, signtool, dlib, metadata }) {
  const own = keys[environmentName(environment)];
  const config = { plugins: { updater: { pubkey: (own.next ?? own.current).text } } };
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
 * Every asset of a complete release, sorted: the builds, the updater manifests, the release
 * metadata, the checksums and their signature.
 *
 * @param {string} version
 * @returns {string[]}
 */
export function releaseAssets(version) {
  const names = ENVIRONMENTS.flatMap((environment) => [
    ...Object.keys(PLATFORMS).flatMap((platform) => buildAssets(environment, version, platform)),
    `update-${environment}.json`,
  ]);
  return [...names, METADATA, 'SHA256SUMS', 'SHA256SUMS.asc'].sort();
}

/**
 * The release metadata the Deploy workflow binds a deploy to: the version, the commit its builds
 * checked out, the oldest web application it works with, and per environment the ID (the 8 bytes
 * of the minisign key ID, in hexadecimal, as they appear in a key and its signatures) of the
 * updater key that signs its packages and of the one key its shells embed (the next key during a
 * rotation, otherwise the same).
 *
 * @param {{ version: string, commit: string, packageJson: Record<string, any>, keys: ReturnType<typeof updaterKeys> }} inputs
 * @returns {object}
 */
export function releaseMetadata({ version, commit, packageJson, keys }) {
  releaseVersion(version);
  if (!/^[0-9a-f]{40}$/.test(commit ?? '')) throw new Error('the released commit is not a SHA');
  if (packageJson?.version !== version) {
    throw new Error(`package.json is not version ${version}`);
  }
  const requiresWebapp = packageJson?.cadenway?.['requires-webapp'];
  if (
    typeof requiresWebapp !== 'string' ||
    !/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(requiresWebapp)
  ) {
    throw new Error('cadenway.requires-webapp of package.json is not a release version');
  }
  const updater = Object.fromEntries(
    ENVIRONMENTS.map((environment) => {
      const own = keys[environment];
      return [
        environment,
        {
          signing: own.current.id.toString('hex'),
          embedded: [(own.next ?? own.current).id.toString('hex')],
        },
      ];
    }),
  );
  return { version, commit, requiresWebapp, updaterKeys: updater };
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
 * Reads the lines of an updater signature: the base64 of a minisign signature file.
 *
 * @param {string} signature The content of a `.sig` file.
 * @returns {{ encoded: string, comment: string, encodedGlobal: string }}
 */
function signatureLines(signature) {
  const prefix = 'trusted comment: ';
  const [untrusted, encoded, trusted, encodedGlobal] = Buffer.from(signature.trim(), 'base64')
    .toString('utf8')
    .split('\n')
    .map((line) => line.replace(/\r$/, ''));
  if (
    !untrusted?.startsWith('untrusted comment: ') ||
    encoded === undefined ||
    !trusted?.startsWith(prefix) ||
    encodedGlobal === undefined
  ) {
    throw new Error('not an updater signature');
  }
  return { encoded, comment: trusted.slice(prefix.length), encodedGlobal };
}

/**
 * The fields of a trusted comment (`timestamp:…\tfile:…\tversion:…`).
 *
 * @param {string} comment
 * @returns {Record<string, string>}
 */
function fieldsOf(comment) {
  return Object.fromEntries(
    comment.split('\t').map((field) => {
      const colon = field.indexOf(':');
      return colon < 0 ? [field, ''] : [field.slice(0, colon), field.slice(colon + 1)];
    }),
  );
}

/**
 * Reads the fields of an updater signature's trusted comment, without verifying it.
 *
 * @param {string} signature The content of a `.sig` file.
 * @returns {Record<string, string>}
 */
export function trustedFields(signature) {
  return fieldsOf(signatureLines(signature).comment);
}

/**
 * Verifies an updater signature of a file as the updater does: the key ID, the Ed25519 signature
 * of the file (of its BLAKE2b-512 hash for an `ED` signature), then the global signature over that
 * signature and the trusted comment. Answers the trusted comment's fields.
 *
 * @param {Buffer} data The signed file.
 * @param {string} signature The content of its `.sig` file.
 * @param {ReturnType<typeof publicKey>} key
 * @returns {Record<string, string>}
 */
export function verifySignature(data, signature, key) {
  const { encoded, comment, encodedGlobal } = signatureLines(signature);
  const raw = Buffer.from(encoded, 'base64');
  const global = Buffer.from(encodedGlobal, 'base64');
  const algorithm = raw.subarray(0, 2).toString('latin1');
  if (raw.length !== 74 || global.length !== 64 || !SIGNATURE_ALGORITHMS.includes(algorithm)) {
    throw new Error('not an updater signature');
  }
  if (!raw.subarray(2, 10).equals(key.id)) throw new Error('signed with another key');
  const signed = raw.subarray(10);
  const message = algorithm === 'ED' ? createHash('blake2b512').update(data).digest() : data;
  if (!verify(null, message, key.key, signed)) {
    throw new Error('the signature does not match the file');
  }
  if (!verify(null, Buffer.concat([signed, Buffer.from(comment, 'utf8')]), key.key, global)) {
    throw new Error('the trusted comment is not signed');
  }
  return fieldsOf(comment);
}

/**
 * The updater manifest of an environment, with each platform's package URL and signature. Every
 * updater signature of the environment is verified against the public key of the key that signs
 * it, and must name the version: the shell requires it (`requireSignedVersion`).
 *
 * @param {string} dir The release assets.
 * @param {string} environment
 * @param {string} version
 * @param {string} baseUrl The release's download URL, ending with `/`.
 * @param {string} date The publication date, RFC 3339.
 * @param {ReturnType<typeof publicKey>} key The environment's current key.
 * @returns {object} The manifest.
 */
export function manifest(dir, environment, version, baseUrl, date, key) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' || !base.pathname.endsWith('/')) {
    throw new Error('the download base must be an https URL ending with /');
  }
  if (Number.isNaN(Date.parse(date))) throw new Error('not a date');
  const platforms = {};
  for (const files of Object.values(PLATFORMS)) {
    for (const file of files) {
      if (file.updater === undefined && file.signed !== true) continue;
      const name = assetName(environment, version, file.name);
      const signature = readFileSync(join(dir, `${name}.sig`), 'utf8').trim();
      let fields;
      try {
        fields = verifySignature(readFileSync(join(dir, name)), signature, key);
      } catch (error) {
        throw new Error(`${name}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (fields.version !== version) {
        throw new Error(`${name}: the signature does not name version ${version}`);
      }
      if (file.updater !== undefined) {
        platforms[file.updater] = { signature, url: new URL(name, base).href };
      }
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
 * The SHA-256 of every file of a directory, by name: what the release must hold, byte for byte.
 *
 * @param {string} dir
 * @returns {Record<string, string>}
 */
export function digests(dir) {
  return Object.fromEntries(
    readdirSync(dir)
      .sort()
      .map((name) => [
        name,
        createHash('sha256')
          .update(readFileSync(join(dir, name)))
          .digest('hex'),
      ]),
  );
}

/**
 * Fails unless two digest maps name the same files with the same digests.
 *
 * @param {Record<string, string>} actual
 * @param {Record<string, string>} expected
 * @param {string} where What `actual` describes, for the error.
 */
function sameDigests(actual, expected, where) {
  const names = [...new Set([...Object.keys(actual), ...Object.keys(expected)])].sort();
  const differing = names.filter((name) => actual[name] !== expected[name]);
  if (differing.length > 0) {
    throw new Error(`${where} differs from the assembled release: [${differing.join(', ')}]`);
  }
}

/**
 * Fails unless a directory holds exactly the files of a digest map, byte for byte.
 *
 * @param {string} dir
 * @param {Record<string, string>} expected
 */
export function verifyDigests(dir, expected) {
  sameDigests(digests(dir), expected, 'the directory');
}

/**
 * Fails unless a GitHub release holds exactly the assembled assets: its assets as the API lists
 * them (`name`, and `digest` as `sha256:<hex>`) against the digest map of the assembly.
 *
 * @param {string} version
 * @param {Record<string, string>} expected
 * @param {{ name: string, digest: string }[]} assets
 */
export function checkDigests(version, expected, assets) {
  checkNames(Object.keys(expected), version);
  checkNames(
    assets.map((asset) => asset.name),
    version,
  );
  const actual = Object.fromEntries(
    assets.map(({ name, digest }) => [
      name,
      typeof digest === 'string' && digest.startsWith('sha256:') ? digest.slice(7) : '',
    ]),
  );
  sameDigests(actual, expected, 'the release');
}

/**
 * Runs one command.
 *
 * @param {string[]} args
 */
function main([command, ...args]) {
  const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
  switch (command) {
    case 'config': {
      const [out, environment] = args;
      const config = releaseConfig({
        environment,
        keys: updaterKeys(process.env),
        signtool: process.env.SIGNTOOL,
        dlib: process.env.ARTIFACT_SIGNING_DLIB,
        metadata: process.env.ARTIFACT_SIGNING_METADATA,
      });
      writeFileSync(out, `${JSON.stringify(config, null, 2)}\n`);
      console.log(
        `${environment} release configuration${config.bundle === undefined ? '' : ' with Windows signing'}`,
      );
      break;
    }
    case 'check-keys': {
      const keys = updaterKeys(process.env);
      for (const environment of ENVIRONMENTS) {
        const rotation = keys[environment].next === undefined ? '' : ', rotating to its next key';
        console.log(`${environment}: updater key present${rotation}`);
      }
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
    case 'collect': {
      const [bundleDir, outDir, environment, version, platform] = args;
      for (const name of collect(bundleDir, outDir, environment, version, platform)) {
        console.log(name);
      }
      break;
    }
    case 'manifest': {
      const [dir, environment, version, baseUrl, date] = args;
      const key = updaterKeys(process.env)[environmentName(environment)].current;
      const content = manifest(dir, environment, version, baseUrl, date, key);
      writeFileSync(
        join(dir, `update-${environment}.json`),
        `${JSON.stringify(content, null, 2)}\n`,
      );
      console.log(`update-${environment}.json: ${version}, signatures verified`);
      break;
    }
    case 'metadata': {
      const [dir, version, commit, packageFile] = args;
      const metadata = releaseMetadata({
        version,
        commit,
        packageJson: readJson(packageFile),
        keys: updaterKeys(process.env),
      });
      writeFileSync(join(dir, METADATA), `${JSON.stringify(metadata, null, 2)}\n`);
      console.log(
        `${METADATA}: ${version} at ${commit}, needs cadenway-webapp ${metadata.requiresWebapp}`,
      );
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
    case 'digests': {
      const [dir, out] = args;
      writeFileSync(out, `${JSON.stringify(digests(dir), null, 2)}\n`);
      console.log('release digests');
      break;
    }
    case 'verify-digests': {
      const [dir, file] = args;
      verifyDigests(dir, readJson(file));
      console.log('the assets are the assembled ones');
      break;
    }
    case 'check-digests': {
      const [version, expected, assets] = args;
      checkDigests(version, readJson(expected), readJson(assets));
      console.log(`release ${version} holds exactly the assembled assets`);
      break;
    }
    default:
      throw new Error(
        'usage: release-assets.mjs check-keys|config|signing-metadata|collect|manifest|metadata|checksums|check|digests|verify-digests|check-digests ...',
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
