// The assets of a release (release-assets.mjs), on files made up in a temporary directory: no
// build. The updater keys are drawn by the test at run time and never leave it. `pnpm test:release`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, generateKeyPairSync, randomBytes, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  ENVIRONMENTS,
  PLATFORMS,
  assetName,
  buildAssets,
  check,
  checkDigests,
  checkNames,
  checksums,
  collect,
  digests,
  keyVariables,
  manifest,
  METADATA,
  publicKey,
  releaseAssets,
  releaseConfig,
  releaseMetadata,
  signingMetadata,
  releaseNotes,
  TIMESTAMP_URL,
  trustedFields,
  UNSIGNED_NOTES_BEGIN,
  UNSIGNED_NOTES_END,
  UNSIGNED_NOTES_HEADING,
  unsignedNotes,
  unsignedSetting,
  notesFromMetadata,
  unsignedOutputs,
  unsignedPlatforms,
  updaterKeys,
  verifyDigests,
  verifySignature,
} from './release-assets.mjs';

const VERSION = '1.4.0';
const BASE = 'https://github.com/Cadenway/cadenway-desktop/releases/download/v1.4.0/';
const DATE = '2026-12-13T10:00:00Z';
const COMMIT = 'c'.repeat(40);
const PACKAGE = { version: VERSION, cadenway: { 'requires-webapp': '0.4.0' } };

const root = mkdtempSync(join(tmpdir(), 'release-assets-'));
after(() => rmSync(root, { recursive: true, force: true }));

/** A directory of its own under the test's temporary root. */
let count = 0;
function directory() {
  count += 1;
  const dir = join(root, String(count));
  mkdirSync(dir, { recursive: true });
  return dir;
}

const base64 = (text) => Buffer.from(text, 'utf8').toString('base64');

/** An updater key pair drawn for this run, and its public key as Tauri prints it. */
function updaterKey() {
  const { privateKey, publicKey: key } = generateKeyPairSync('ed25519');
  const id = randomBytes(8);
  const raw = Buffer.from(key.export({ format: 'jwk' }).x, 'base64url');
  const line = Buffer.concat([Buffer.from('Ed', 'latin1'), id, raw]).toString('base64');
  return {
    privateKey,
    id,
    text: base64(`untrusted comment: minisign public key: ${id.toString('hex')}\n${line}\n`),
  };
}

const KEYS = { staging: updaterKey(), production: updaterKey() };
const NEXT = updaterKey();

/** The repository variables of the two environments' keys. */
function variables(overrides = {}) {
  return {
    TAURI_UPDATER_PUBKEY_STAGING: KEYS.staging.text,
    TAURI_UPDATER_PUBKEY_PRODUCTION: KEYS.production.text,
    ...overrides,
  };
}

/** A `.sig` file as the Tauri CLI writes it: a prehashed minisign signature with these fields. */
function signature(data, fields, key, algorithm = 'ED') {
  const message = algorithm === 'ED' ? createHash('blake2b512').update(data).digest() : data;
  const signed = sign(null, message, key.privateKey);
  const comment = Object.entries(fields)
    .map(([name, value]) => `${name}:${value}`)
    .join('\t');
  const global = sign(null, Buffer.concat([signed, Buffer.from(comment)]), key.privateKey);
  const line = Buffer.concat([Buffer.from(algorithm, 'latin1'), key.id, signed]).toString('base64');
  return base64(
    `untrusted comment: signature from tauri secret key\n${line}\ntrusted comment: ${comment}\n${global.toString('base64')}\n`,
  );
}

/** A bundle directory as Tauri leaves it for a platform, with the names it gives. */
function bundle(platform, key, version = VERSION, signedVersion = version) {
  const dir = directory();
  const names = {
    dmg: `Cadenway_${version}_aarch64.dmg`,
    macos: 'Cadenway.app.tar.gz',
    nsis: `Cadenway_${version}_x64-setup.exe`,
    msi: `Cadenway_${version}_x64_en-US.msi`,
    appimage: `Cadenway_${version}_amd64.AppImage`,
    deb: `Cadenway_${version}_amd64.deb`,
    rpm: `Cadenway-${version}-1.x86_64.rpm`,
  };
  for (const file of PLATFORMS[platform]) {
    const folder = join(dir, file.folder);
    mkdirSync(folder, { recursive: true });
    const name = names[file.folder];
    const content = Buffer.from(`${platform} ${file.folder} ${randomBytes(4).toString('hex')}`);
    writeFileSync(join(folder, name), content);
    if (file.updater !== undefined || file.signed === true) {
      const fields = { timestamp: '1765620000', file: name, version: signedVersion };
      writeFileSync(join(folder, `${name}.sig`), signature(content, fields, key));
    }
  }
  // What the release leaves out: the macOS application folder and the bundler's extras.
  if (platform.startsWith('macos')) mkdirSync(join(dir, 'macos', 'Cadenway.app'));
  return dir;
}

/** Every build of a release, each environment signed with its own key, in one directory. */
function release(signedVersion = VERSION, keys = KEYS) {
  const dir = directory();
  for (const environment of ENVIRONMENTS) {
    for (const platform of Object.keys(PLATFORMS)) {
      const built = bundle(platform, keys[environment], VERSION, signedVersion);
      collect(built, dir, environment, VERSION, platform);
    }
  }
  return dir;
}

/** The current public key of an environment, as the release reads it. */
const currentKey = (environment) => updaterKeys(variables())[environment].current;
test('names each asset after its environment, version and platform', () => {
  assert.equal(
    assetName('production', VERSION, 'windows-x86_64-setup.exe'),
    'cadenway-desktop-production-1.4.0-windows-x86_64-setup.exe',
  );
  assert.throws(() => assetName('preview', VERSION, 'x'), /environment/);
  for (const version of ['1.4', 'v1.4.0', '1.4.0-rc.1', '1.4.0 ']) {
    assert.throws(() => assetName('staging', version, 'x'), /version/, version);
  }
  assert.deepEqual(buildAssets('staging', VERSION, 'linux-x86_64'), [
    'cadenway-desktop-staging-1.4.0-linux-x86_64.AppImage',
    'cadenway-desktop-staging-1.4.0-linux-x86_64.AppImage.sig',
    'cadenway-desktop-staging-1.4.0-linux-x86_64.deb',
    'cadenway-desktop-staging-1.4.0-linux-x86_64.rpm',
  ]);
});

test('a release holds every package of both environments, the manifests and the checksums', () => {
  const assets = releaseAssets(VERSION);
  // Per environment: 2 x (dmg, app.tar.gz + sig), exe + sig, msi + sig, AppImage + sig, deb,
  // rpm, and the manifest; then the release metadata, the sums and their signature.
  assert.equal(assets.length, 2 * (2 * 3 + 4 + 4 + 1) + 3);
  assert.equal(assets.length, 33);
  assert.ok(assets.includes('release-metadata.json'));
  assert.equal(new Set(assets).size, assets.length);
  assert.ok(assets.includes('update-staging.json'));
  assert.ok(assets.includes('SHA256SUMS.asc'));
});

test('collects one build under the release names, and only what it expects', () => {
  const out = directory();
  const written = collect(
    bundle('macos-aarch64', KEYS.staging),
    out,
    'staging',
    VERSION,
    'macos-aarch64',
  );
  assert.deepEqual(written, buildAssets('staging', VERSION, 'macos-aarch64'));
  assert.deepEqual(readdirSync(out).sort(), [...written].sort());
});

test('refuses a build that misses a package or a signature, or made two', () => {
  const missing = bundle('linux-x86_64', KEYS.staging);
  rmSync(join(missing, 'rpm'), { recursive: true });
  assert.throws(
    () => collect(missing, directory(), 'staging', VERSION, 'linux-x86_64'),
    /rpm: the build made no such bundle/,
  );
  const unsigned = bundle('windows-x86_64', KEYS.staging);
  rmSync(join(unsigned, 'nsis', `Cadenway_${VERSION}_x64-setup.exe.sig`));
  assert.throws(
    () => collect(unsigned, directory(), 'staging', VERSION, 'windows-x86_64'),
    /no updater signature/,
  );
  const twice = bundle('linux-x86_64', KEYS.staging);
  writeFileSync(join(twice, 'deb', 'Cadenway_1.3.0_amd64.deb'), 'stale');
  assert.throws(
    () => collect(twice, directory(), 'staging', VERSION, 'linux-x86_64'),
    /expected one \*\.deb, found 2/,
  );
  assert.throws(() =>
    collect(bundle('linux-x86_64', KEYS.staging), directory(), 'staging', VERSION, 'linux'),
  );
});

test('writes each environment manifest from signatures verified against its own key', () => {
  const dir = release();
  const production = manifest(dir, 'production', VERSION, BASE, DATE, currentKey('production'));
  assert.equal(production.version, VERSION);
  assert.equal(production.pub_date, DATE);
  assert.deepEqual(Object.keys(production.platforms).sort(), [
    'darwin-aarch64',
    'darwin-x86_64',
    'linux-x86_64',
    'windows-x86_64',
  ]);
  const windows = production.platforms['windows-x86_64'];
  assert.equal(windows.url, `${BASE}cadenway-desktop-production-1.4.0-windows-x86_64-setup.exe`);
  assert.equal(trustedFields(windows.signature).version, VERSION);
  const staging = manifest(dir, 'staging', VERSION, BASE, DATE, currentKey('staging'));
  assert.ok(staging.platforms['linux-x86_64'].url.endsWith('staging-1.4.0-linux-x86_64.AppImage'));
  // A staging package is not a production one: the other environment's key refuses it.
  assert.throws(
    () => manifest(dir, 'production', VERSION, BASE, DATE, currentKey('staging')),
    /signed with another key/,
  );
  assert.throws(
    () => manifest(release('1.3.0'), 'staging', VERSION, BASE, DATE, currentKey('staging')),
    /version 1\.4\.0/,
  );
  const key = currentKey('staging');
  assert.throws(() => manifest(dir, 'staging', VERSION, 'http://example.com/', DATE, key), /https/);
  assert.throws(() => manifest(dir, 'staging', VERSION, BASE, 'yesterday', key), /date/);
});

test('refuses a package whose bytes, signature or trusted comment changed', () => {
  const key = currentKey('staging');
  const data = Buffer.from('the package');
  const fields = { timestamp: '1765620000', file: 'package', version: VERSION };
  const good = signature(data, fields, KEYS.staging);
  assert.deepEqual(verifySignature(data, good, key), fields);
  // The legacy algorithm signs the file itself; the updater accepts both.
  assert.deepEqual(verifySignature(data, signature(data, fields, KEYS.staging, 'Ed'), key), fields);
  assert.throws(() => verifySignature(Buffer.from('another package'), good, key), /does not match/);
  // The same signature with another version in its trusted comment.
  const lines = Buffer.from(good, 'base64').toString('utf8').split('\n');
  lines[2] = lines[2].replace(`version:${VERSION}`, 'version:9.9.9');
  assert.throws(
    () => verifySignature(data, base64(lines.join('\n')), key),
    /trusted comment is not signed/,
  );
  // Signed by another key that claims the expected key ID.
  const forged = signature(data, fields, { ...KEYS.production, id: KEYS.staging.id });
  assert.throws(() => verifySignature(data, forged, key), /does not match/);
  assert.throws(() => verifySignature(data, base64('hello'), key), /signature/);
});

test('reads the trusted comment of an updater signature', () => {
  const fields = { timestamp: '1', file: 'a b', version: '2.0.0' };
  assert.deepEqual(trustedFields(signature(Buffer.from('x'), fields, KEYS.staging)), fields);
  assert.throws(() => trustedFields(base64('hello')), /signature/);
});

test('sums every asset but the sums themselves, as sha256sum checks them', () => {
  const dir = directory();
  writeFileSync(join(dir, 'b.deb'), 'b');
  writeFileSync(join(dir, 'a.dmg'), 'a');
  writeFileSync(join(dir, 'SHA256SUMS.asc'), 'signature');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  assert.equal(checksums(dir), `${sha('a')}  a.dmg\n${sha('b')}  b.deb\n`);
});

/** A complete release directory: builds, manifests, sums and a stand-in for their signature. */
function completeRelease() {
  const dir = release();
  for (const environment of ENVIRONMENTS) {
    const content = manifest(dir, environment, VERSION, BASE, DATE, currentKey(environment));
    writeFileSync(join(dir, `update-${environment}.json`), JSON.stringify(content));
  }
  const metadata = releaseMetadata({
    version: VERSION,
    commit: COMMIT,
    packageJson: PACKAGE,
    keys: updaterKeys(variables()),
    unsigned: ['macos', 'windows'],
  });
  writeFileSync(join(dir, METADATA), JSON.stringify(metadata));
  writeFileSync(join(dir, 'SHA256SUMS'), checksums(dir));
  writeFileSync(join(dir, 'SHA256SUMS.asc'), 'signature');
  return dir;
}

test('a release is complete only with exactly its assets', () => {
  const dir = completeRelease();
  check(dir, VERSION);
  rmSync(join(dir, 'SHA256SUMS.asc'));
  assert.throws(() => check(dir, VERSION), /missing \[SHA256SUMS\.asc\]/);
  writeFileSync(join(dir, 'SHA256SUMS.asc'), 'signature');
  writeFileSync(join(dir, 'notes.txt'), 'extra');
  assert.throws(() => check(dir, VERSION), /extra \[notes\.txt\]/);
});

test('each build embeds its own environment key, the next one during a rotation', () => {
  const keys = updaterKeys(variables());
  const staging = releaseConfig({ environment: 'staging', keys });
  const production = releaseConfig({ environment: 'production', keys });
  assert.deepEqual(staging, { plugins: { updater: { pubkey: KEYS.staging.text } } });
  assert.deepEqual(production, { plugins: { updater: { pubkey: KEYS.production.text } } });
  assert.ok(!JSON.stringify(production).includes(KEYS.staging.text));
  assert.ok(!JSON.stringify(staging).includes(KEYS.production.text));
  // A rotation: the shells embed the next key, the packages are still signed with the current.
  const rotating = updaterKeys(variables({ TAURI_UPDATER_NEXT_PUBKEY_PRODUCTION: NEXT.text }));
  const next = releaseConfig({ environment: 'production', keys: rotating });
  assert.equal(next.plugins.updater.pubkey, NEXT.text);
  assert.equal(rotating.production.current.text, KEYS.production.text);
  assert.equal(
    releaseConfig({ environment: 'staging', keys: rotating }).plugins.updater.pubkey,
    KEYS.staging.text,
  );
  assert.throws(() => releaseConfig({ environment: 'preview', keys }), /environment/);
  assert.deepEqual(keyVariables('production'), {
    current: 'TAURI_UPDATER_PUBKEY_PRODUCTION',
    next: 'TAURI_UPDATER_NEXT_PUBKEY_PRODUCTION',
  });
});

test('refuses missing, malformed or shared updater keys', () => {
  for (const value of [
    undefined,
    '',
    '   ',
    'not base64 of a key',
    base64('untrusted comment: x\nRW\n'),
  ]) {
    assert.throws(
      () => updaterKeys(variables({ TAURI_UPDATER_PUBKEY_STAGING: value })),
      /TAURI_UPDATER_PUBKEY_STAGING is not/,
      String(value),
    );
  }
  assert.throws(
    () => updaterKeys(variables({ TAURI_UPDATER_PUBKEY_PRODUCTION: KEYS.staging.text })),
    /must not share/,
  );
  assert.throws(
    () => updaterKeys(variables({ TAURI_UPDATER_NEXT_PUBKEY_STAGING: KEYS.production.text })),
    /must not share/,
  );
  assert.throws(
    () => updaterKeys(variables({ TAURI_UPDATER_NEXT_PUBKEY_STAGING: KEYS.staging.text })),
    /leave it empty/,
  );
  assert.throws(
    () => updaterKeys(variables({ TAURI_UPDATER_NEXT_PUBKEY_STAGING: 'garbage' })),
    /TAURI_UPDATER_NEXT_PUBKEY_STAGING is not/,
  );
  assert.equal(publicKey(` ${KEYS.staging.text}\n`, 'KEY').text, KEYS.staging.text);
});

test('adds the Windows sign command of Artifact Signing where asked', () => {
  const keys = updaterKeys(variables());
  const windows = releaseConfig({
    environment: 'production',
    keys,
    signtool: 'C:\\Program Files (x86)\\Windows Kits\\10\\bin\\10.0.26100.0\\x64\\signtool.exe',
    dlib: 'D:\\a\\_temp\\signing\\bin\\x64\\Azure.CodeSigning.Dlib.dll',
    metadata: 'D:\\a\\_temp\\signing\\metadata.json',
  });
  assert.deepEqual(windows.bundle.windows.signCommand.args, [
    'sign',
    '/v',
    '/fd',
    'SHA256',
    '/tr',
    TIMESTAMP_URL,
    '/td',
    'SHA256',
    '/dlib',
    'D:\\a\\_temp\\signing\\bin\\x64\\Azure.CodeSigning.Dlib.dll',
    '/dmdf',
    'D:\\a\\_temp\\signing\\metadata.json',
    '%1',
  ]);
  assert.throws(
    () => releaseConfig({ environment: 'production', keys, signtool: 'signtool.exe' }),
    /Windows/,
  );
});

test('lets the Artifact Signing client use the Azure CLI session only', () => {
  const metadata = signingMetadata({
    endpoint: 'https://weu.codesigning.azure.net',
    account: 'cadenway',
    profile: 'cadenway-desktop',
  });
  assert.equal(metadata.Endpoint, 'https://weu.codesigning.azure.net');
  assert.ok(!metadata.ExcludeCredentials.includes('AzureCliCredential'));
  assert.ok(metadata.ExcludeCredentials.includes('EnvironmentCredential'));
  for (const endpoint of ['http://weu.codesigning.azure.net', 'https://evil.example', undefined]) {
    assert.throws(
      () => signingMetadata({ endpoint, account: 'cadenway', profile: 'desktop' }),
      /ENDPOINT/,
    );
  }
  assert.throws(
    () =>
      signingMetadata({
        endpoint: 'https://weu.codesigning.azure.net',
        account: 'a b',
        profile: 'desktop',
      }),
    /ACCOUNT/,
  );
});

test('checks the asset names of a release', () => {
  const names = releaseAssets(VERSION);
  checkNames(names, VERSION);
  assert.throws(() => checkNames([...names, names[0]], VERSION), /duplicated/);
  assert.throws(() => checkNames(names.slice(1), VERSION), /missing/);
});

test('uploads and publishes only the bytes the assembly signed', () => {
  const dir = completeRelease();
  const expected = digests(dir);
  assert.equal(
    expected['SHA256SUMS'],
    createHash('sha256')
      .update(readFileSync(join(dir, 'SHA256SUMS')))
      .digest('hex'),
  );
  verifyDigests(dir, expected);
  // The release as the GitHub API lists it, each digest as `sha256:<hex>`.
  const listed = Object.entries(expected).map(([name, digest]) => ({
    name,
    digest: `sha256:${digest}`,
  }));
  checkDigests(VERSION, expected, listed);
  const [first] = listed;
  const altered = [{ ...first, digest: `sha256:${'0'.repeat(64)}` }, ...listed.slice(1)];
  assert.throws(() => checkDigests(VERSION, expected, altered), /differs/);
  const unknown = [{ ...first, digest: null }, ...listed.slice(1)];
  assert.throws(() => checkDigests(VERSION, expected, unknown), /differs/);
  assert.throws(() => checkDigests(VERSION, expected, listed.slice(1)), /missing/);
  // A file regenerated with other bytes is not the assembled one.
  writeFileSync(join(dir, 'SHA256SUMS.asc'), 'another signature');
  assert.throws(() => verifyDigests(dir, expected), /SHA256SUMS\.asc/);
});

test('the workflow commands read the keys and files they are given, and print no key', () => {
  const script = fileURLToPath(new URL('./release-assets.mjs', import.meta.url));
  const run = (args, env = {}) =>
    spawnSync(process.execPath, [script, ...args], {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env },
    });
  const keys = run(['check-keys'], variables());
  assert.equal(keys.status, 0, keys.stderr);
  assert.ok(
    !keys.stdout.includes(KEYS.staging.text) && !keys.stdout.includes(KEYS.production.text),
  );
  const shared = run(
    ['check-keys'],
    variables({ TAURI_UPDATER_PUBKEY_PRODUCTION: KEYS.staging.text }),
  );
  assert.equal(shared.status, 1);
  assert.match(shared.stderr, /^::error::staging and production must not share/);
  const out = join(directory(), 'release.conf.json');
  const config = run(['config', out, 'production'], variables());
  assert.equal(config.status, 0, config.stderr);
  assert.deepEqual(JSON.parse(readFileSync(out, 'utf8')), {
    plugins: { updater: { pubkey: KEYS.production.text } },
  });
  const dir = completeRelease();
  const file = join(directory(), 'release-digests.json');
  assert.equal(run(['digests', dir, file]).status, 0);
  assert.equal(run(['verify-digests', dir, file]).status, 0);
  const listed = join(directory(), 'assets.json');
  const assets = Object.entries(JSON.parse(readFileSync(file, 'utf8'))).map(([name, digest]) => ({
    name,
    digest: `sha256:${digest}`,
  }));
  writeFileSync(listed, JSON.stringify(assets));
  assert.equal(run(['check-digests', VERSION, file, listed]).status, 0);
  writeFileSync(listed, JSON.stringify(assets.slice(1)));
  assert.equal(run(['check-digests', VERSION, file, listed]).status, 1);
});

test('the release metadata binds the version, commit, web application floor and updater keys', () => {
  const hex = (key) => key.id.toString('hex');
  assert.deepEqual(
    releaseMetadata({
      version: VERSION,
      commit: COMMIT,
      packageJson: PACKAGE,
      keys: updaterKeys(variables()),
      unsigned: [],
    }),
    {
      version: VERSION,
      commit: COMMIT,
      requiresWebapp: '0.4.0',
      updaterKeys: {
        staging: { signing: hex(KEYS.staging), embedded: [hex(KEYS.staging)] },
        production: { signing: hex(KEYS.production), embedded: [hex(KEYS.production)] },
      },
      unsigned: [],
    },
  );
  // During a rotation the packages are signed with the current key, the shells embed the next.
  const rotating = releaseMetadata({
    version: VERSION,
    commit: COMMIT,
    packageJson: PACKAGE,
    keys: updaterKeys(variables({ TAURI_UPDATER_NEXT_PUBKEY_PRODUCTION: NEXT.text })),
    unsigned: [],
  });
  assert.deepEqual(rotating.updaterKeys.production, {
    signing: hex(KEYS.production),
    embedded: [hex(NEXT)],
  });
  assert.deepEqual(rotating.updaterKeys.staging.embedded, [hex(KEYS.staging)]);
  const keys = updaterKeys(variables());
  const make = (overrides) =>
    releaseMetadata({
      version: VERSION,
      commit: COMMIT,
      packageJson: PACKAGE,
      keys,
      unsigned: [],
      ...overrides,
    });
  assert.throws(() => make({ commit: 'main' }), /not a SHA/);
  assert.throws(
    () => make({ packageJson: { ...PACKAGE, version: '1.3.0' } }),
    /not version 1\.4\.0/,
  );
  for (const floor of [undefined, '0.4', '0.4.0-rc.1', '>=0.4.0', 4]) {
    assert.throws(
      () => make({ packageJson: { version: VERSION, cadenway: { 'requires-webapp': floor } } }),
      /requires-webapp/,
      String(floor),
    );
  }
});

test('the metadata command writes release-metadata.json and prints no key', () => {
  const script = fileURLToPath(new URL('./release-assets.mjs', import.meta.url));
  const dir = directory();
  const packageFile = join(dir, 'package.json');
  writeFileSync(packageFile, JSON.stringify(PACKAGE));
  const result = spawnSync(
    process.execPath,
    [script, 'metadata', dir, VERSION, COMMIT, packageFile],
    {
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...variables(), DESKTOP_UNSIGNED_PLATFORMS: '' },
    },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stdout.includes(KEYS.staging.text));
  const written = JSON.parse(readFileSync(join(dir, METADATA), 'utf8'));
  assert.equal(written.commit, COMMIT);
  assert.equal(written.updaterKeys.staging.signing, KEYS.staging.id.toString('hex'));
  // An empty DESKTOP_UNSIGNED_PLATFORMS: every installer is signed.
  assert.deepEqual(written.unsigned, []);
  // Not given at all is a workflow mistake, not a default.
  const missing = spawnSync(
    process.execPath,
    [script, 'metadata', directory(), VERSION, COMMIT, packageFile],
    { encoding: 'utf8', env: { PATH: process.env.PATH, ...variables() } },
  );
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /^::error::DESKTOP_UNSIGNED_PLATFORMS is not given/);
});

test('DESKTOP_UNSIGNED_PLATFORMS lists macos, windows or both, strictly', () => {
  assert.deepEqual(unsignedPlatforms(undefined), []);
  assert.deepEqual(unsignedPlatforms(''), []);
  assert.deepEqual(unsignedPlatforms('macos'), ['macos']);
  assert.deepEqual(unsignedPlatforms('windows'), ['windows']);
  assert.deepEqual(unsignedPlatforms('macos,windows'), ['macos', 'windows']);
  assert.deepEqual(unsignedPlatforms('windows,macos'), ['macos', 'windows']);
  for (const [value, reason] of [
    [' ', /contains a space/],
    ['macos, windows', /contains a space/],
    ['macos ', /contains a space/],
    ['macos\twindows', /contains a space/],
    ['macos\n', /contains a space/],
    [',', /empty entry/],
    ['macos,', /empty entry/],
    [',windows', /empty entry/],
    ['macos,,windows', /empty entry/],
    ['linux', /names "linux"/],
    ['MacOS', /names "MacOS"/],
    ['mac', /names "mac"/],
    ['macos;windows', /names "macos;windows"/],
    ['all', /names "all"/],
    ['macos,macos', /names a system twice/],
    ['windows,macos,windows', /names a system twice/],
  ]) {
    assert.throws(
      () => unsignedPlatforms(value),
      (error) =>
        error.message.startsWith(
          'DESKTOP_UNSIGNED_PLATFORMS must be empty, or macos, windows or both separated by a comma, without spaces: ',
        ) && reason.test(error.message),
      JSON.stringify(value),
    );
  }
});

test('the preflight outputs say which systems are unsigned', () => {
  assert.equal(unsignedOutputs([]), 'unsigned=\nmacos_unsigned=false\nwindows_unsigned=false\n');
  assert.equal(
    unsignedOutputs(['macos']),
    'unsigned=macos\nmacos_unsigned=true\nwindows_unsigned=false\n',
  );
  assert.equal(
    unsignedOutputs(['macos', 'windows']),
    'unsigned=macos,windows\nmacos_unsigned=true\nwindows_unsigned=true\n',
  );
});

test('the release metadata records the unsigned systems, sorted', () => {
  const make = (unsigned) =>
    releaseMetadata({
      version: VERSION,
      commit: COMMIT,
      packageJson: PACKAGE,
      keys: updaterKeys(variables()),
      unsigned,
    });
  assert.deepEqual(make([]).unsigned, []);
  assert.deepEqual(make(['windows']).unsigned, ['windows']);
  assert.deepEqual(make(['windows', 'macos']).unsigned, ['macos', 'windows']);
  assert.deepEqual(Object.keys(make(['macos'])), [
    'version',
    'commit',
    'requiresWebapp',
    'updaterKeys',
    'unsigned',
  ]);
  assert.throws(() => make(undefined), /not a list/);
  assert.throws(() => make(['linux']), /names "linux"/);
  assert.throws(() => make(['macos', 'macos']), /twice/);
});

test('the read of DESKTOP_UNSIGNED_PLATFORMS ignores and refuses an environment-level value', () => {
  assert.deepEqual(unsignedSetting({ repository: '', release: '' }), []);
  assert.deepEqual(unsignedSetting({ repository: 'windows,macos', release: 'windows,macos' }), [
    'macos',
    'windows',
  ]);
  // The release environment sees another value: an environment-level variable overrides it.
  for (const [repository, release] of [
    ['', 'macos'],
    ['macos', ''],
    ['macos', 'windows'],
    ['macos,windows', 'windows,macos'],
  ]) {
    assert.throws(
      () => unsignedSetting({ repository, release }),
      /DESKTOP_UNSIGNED_PLATFORMS of the release environment differs from the repository's/,
      `${repository} / ${release}`,
    );
  }
  assert.throws(() => unsignedSetting({ repository: '', release: undefined }), /both reads/);
  assert.throws(() => unsignedSetting({ repository: undefined, release: '' }), /both reads/);
  assert.throws(() => unsignedSetting({ repository: 'all', release: 'all' }), /names "all"/);
});

test('the release notes block lists the unsigned installers and how to open them', () => {
  assert.equal(unsignedNotes([], VERSION), '');
  const macos = unsignedNotes(['macos'], VERSION);
  assert.ok(macos.startsWith(`${UNSIGNED_NOTES_BEGIN}\n${UNSIGNED_NOTES_HEADING}\n\n`));
  assert.ok(macos.endsWith(`\n${UNSIGNED_NOTES_END}\n`));
  assert.match(macos, /the macOS installers of this release are not signed/);
  for (const environment of ENVIRONMENTS) {
    for (const name of ['macos-aarch64.dmg', 'macos-x86_64.dmg']) {
      assert.ok(macos.includes(`- \`${assetName(environment, VERSION, name)}\``), name);
    }
  }
  assert.ok(!macos.includes('.app.tar.gz'), 'updater packages are not installers');
  assert.match(macos, /Privacy & Security, select \*\*Open Anyway\*\*/);
  assert.match(
    macos,
    /Control-click \(or right-click\) Cadenway in Applications, choose \*\*Open\*\*/,
  );
  assert.ok(!macos.includes('Windows'));

  const windows = unsignedNotes(['windows'], VERSION);
  assert.match(windows, /the Windows installers/);
  for (const environment of ENVIRONMENTS) {
    for (const name of ['windows-x86_64-setup.exe', 'windows-x86_64.msi']) {
      assert.ok(windows.includes(`- \`${assetName(environment, VERSION, name)}\``), name);
    }
  }
  assert.match(windows, /Select \*\*More info\*\*, then \*\*Run anyway\*\*/);
  assert.ok(!windows.includes('macOS'));

  const both = unsignedNotes(['windows', 'macos'], VERSION);
  assert.match(both, /the macOS and Windows installers/);
  assert.ok(both.indexOf('### macOS') < both.indexOf('### Windows'));
  assert.ok(!both.includes('linux'));
  assert.throws(() => unsignedNotes(['linux'], VERSION), /names "linux"/);
});

test('the release notes get the block regenerated, the rest kept', () => {
  const body =
    '## [1.4.0](https://github.com/Cadenway/cadenway-desktop/compare/v1.3.0...v1.4.0)\n\n- a change\n';
  const macos = unsignedNotes(['macos'], VERSION);
  const both = unsignedNotes(['macos', 'windows'], VERSION);
  // Signed, no block: the notes are returned byte for byte, CRLF included.
  assert.equal(releaseNotes(body, [], VERSION), body);
  assert.equal(releaseNotes('a\r\nb', [], VERSION), 'a\r\nb');
  assert.equal(releaseNotes('', [], VERSION), '');

  const notes = releaseNotes(body, ['macos'], VERSION);
  assert.equal(notes, `${body.trimEnd()}\n\n${macos}`);
  // A re-run regenerates the same block: nothing changes.
  assert.equal(releaseNotes(notes, ['macos'], VERSION), notes);
  // Another list replaces the block; an empty one removes it.
  assert.equal(releaseNotes(notes, ['macos', 'windows'], VERSION), `${body.trimEnd()}\n\n${both}`);
  assert.equal(releaseNotes(notes, [], VERSION), body);
  assert.equal(releaseNotes('', ['windows'], VERSION), unsignedNotes(['windows'], VERSION));

  // A bare heading without the markers is someone's text: kept, and the block still added.
  const bare = `${body}\n## Unsigned installers\n\nSee the website.\n`;
  assert.equal(releaseNotes(bare, ['macos'], VERSION), `${bare.trimEnd()}\n\n${macos}`);
  // A block edited by hand, truncated or from another run is replaced whole, the notes around it
  // kept in place.
  const partial = `${body}\n${UNSIGNED_NOTES_BEGIN}\n## Unsigned installers\n\nhalf\n${UNSIGNED_NOTES_END}\n\n## Thanks\n`;
  assert.equal(releaseNotes(partial, ['macos'], VERSION), `${body}\n## Thanks\n\n${macos}`);
  const twice = `${macos}\nmiddle\n${both}`;
  assert.equal(
    releaseNotes(twice, ['windows'], VERSION),
    `middle\n\n${unsignedNotes(['windows'], VERSION)}`,
  );
  // CRLF notes, as an editor may save them: made LF, the block not duplicated.
  const crlf = notes.replace(/\n/g, '\r\n');
  assert.equal(releaseNotes(crlf, ['macos'], VERSION), notes);
  assert.equal(releaseNotes(releaseNotes(crlf, ['macos'], VERSION), ['macos'], VERSION), notes);
  // Unbalanced markers are not guessed at.
  for (const broken of [
    `${body}${UNSIGNED_NOTES_BEGIN}\nhalf\n`,
    `${body}half\n${UNSIGNED_NOTES_END}\n`,
    `${UNSIGNED_NOTES_END}\n${UNSIGNED_NOTES_BEGIN}\n`,
    `${UNSIGNED_NOTES_BEGIN}\n${UNSIGNED_NOTES_BEGIN}\n${UNSIGNED_NOTES_END}\n`,
  ]) {
    assert.throws(() => releaseNotes(broken, ['macos'], VERSION), /unbalanced/, broken);
    assert.throws(() => releaseNotes(broken, [], VERSION), /unbalanced/, broken);
  }
});

test('the notes come from the assembled metadata, checked against its digest', () => {
  const metadata = (unsigned, version = VERSION) =>
    Buffer.from(
      `${JSON.stringify(
        releaseMetadata({
          version,
          commit: COMMIT,
          packageJson: { ...PACKAGE, version },
          keys: updaterKeys(variables()),
          unsigned,
        }),
        null,
        2,
      )}\n`,
    );
  const digestsOf = (bytes) => ({
    [METADATA]: createHash('sha256').update(bytes).digest('hex'),
  });
  const bytes = metadata(['windows']);
  assert.equal(
    notesFromMetadata({
      version: VERSION,
      body: '- a change\n',
      metadata: bytes,
      digests: digestsOf(bytes),
    }),
    `- a change\n\n${unsignedNotes(['windows'], VERSION)}`,
  );
  const signed = metadata([]);
  assert.equal(
    notesFromMetadata({
      version: VERSION,
      body: 'x',
      metadata: signed,
      digests: digestsOf(signed),
    }),
    'x',
  );
  assert.throws(
    () =>
      notesFromMetadata({
        version: VERSION,
        body: '',
        metadata: bytes,
        digests: digestsOf(signed),
      }),
    /not the assembled one/,
  );
  assert.throws(
    () => notesFromMetadata({ version: VERSION, body: '', metadata: bytes, digests: {} }),
    /not the assembled one/,
  );
  const other = metadata(['macos'], '1.5.0');
  assert.throws(
    () =>
      notesFromMetadata({ version: VERSION, body: '', metadata: other, digests: digestsOf(other) }),
    /not the metadata of 1\.4\.0/,
  );
  for (const unsigned of [undefined, ['windows', 'macos'], ['linux']]) {
    const forged = Buffer.from(JSON.stringify({ version: VERSION, unsigned }));
    assert.throws(
      () =>
        notesFromMetadata({
          version: VERSION,
          body: '',
          metadata: forged,
          digests: digestsOf(forged),
        }),
      /unsigned|names "linux"/,
      JSON.stringify(unsigned),
    );
  }
});

test('the unsigned, notes and metadata commands, run from another checkout than the release', () => {
  // release.yml runs this script from the workflow's own commit (release-tools/), with the
  // release's files given by path: copy it elsewhere and run it from a third directory.
  const tools = directory();
  const script = join(tools, 'release-assets.mjs');
  writeFileSync(
    script,
    readFileSync(fileURLToPath(new URL('./release-assets.mjs', import.meta.url))),
  );
  const cwd = directory();
  const run = (args, env = {}) =>
    spawnSync(process.execPath, [script, ...args], {
      cwd,
      encoding: 'utf8',
      env: { PATH: process.env.PATH, ...env },
    });
  const dir = directory();
  const outputs = join(dir, 'outputs');
  writeFileSync(outputs, 'due=true\n');
  const views = (repository, release = repository) => ({
    DESKTOP_UNSIGNED_PLATFORMS: repository,
    DESKTOP_UNSIGNED_PLATFORMS_IN_RELEASE: release,
  });
  const signed = run(['unsigned', outputs], views(''));
  assert.equal(signed.status, 0, signed.stderr);
  assert.match(signed.stdout, /Every installer is signed/);
  const unsigned = run(['unsigned', outputs], views('windows,macos'));
  assert.equal(unsigned.status, 0, unsigned.stderr);
  assert.match(unsigned.stdout, /^::warning::DESKTOP_UNSIGNED_PLATFORMS: the macOS and Windows/);
  assert.equal(
    readFileSync(outputs, 'utf8'),
    'due=true\nunsigned=\nmacos_unsigned=false\nwindows_unsigned=false\n' +
      'unsigned=macos,windows\nmacos_unsigned=true\nwindows_unsigned=true\n',
  );
  for (const [env, error] of [
    [views('macos, windows'), /^::error::DESKTOP_UNSIGNED_PLATFORMS must be empty/],
    [views('', 'macos'), /^::error::DESKTOP_UNSIGNED_PLATFORMS of the release environment differs/],
    [{ DESKTOP_UNSIGNED_PLATFORMS: 'macos' }, /^::error::both reads/],
  ]) {
    const wrong = run(['unsigned', join(dir, 'wrong')], env);
    assert.equal(wrong.status, 1);
    assert.match(wrong.stderr, error);
    assert.throws(() => readFileSync(join(dir, 'wrong')), /ENOENT/);
  }

  // The release's package.json and commit, not the tools' checkout.
  const release = directory();
  const packageFile = join(release, 'package.json');
  writeFileSync(packageFile, JSON.stringify(PACKAGE));
  const assets = directory();
  const other = 'd'.repeat(40);
  const metadata = run(['metadata', assets, VERSION, other, packageFile], {
    ...variables(),
    DESKTOP_UNSIGNED_PLATFORMS: 'macos',
  });
  assert.equal(metadata.status, 0, metadata.stderr);
  assert.match(
    metadata.stdout,
    new RegExp(`at ${other}, needs cadenway-webapp 0\\.4\\.0, unsigned macos$`, 'm'),
  );
  const written = readFileSync(join(assets, METADATA));
  assert.equal(JSON.parse(written.toString('utf8')).commit, other);
  assert.deepEqual(JSON.parse(written.toString('utf8')).unsigned, ['macos']);

  const digestsFile = join(dir, 'release-digests.json');
  writeFileSync(
    digestsFile,
    JSON.stringify({ [METADATA]: createHash('sha256').update(written).digest('hex') }),
  );
  const body = join(dir, 'body.md');
  const out = join(dir, 'notes.md');
  writeFileSync(body, '- a change\r\n');
  const notes = run(['notes', VERSION, body, join(assets, METADATA), digestsFile, out]);
  assert.equal(notes.status, 0, notes.stderr);
  assert.match(notes.stdout, /regenerated/);
  const regenerated = readFileSync(out, 'utf8');
  assert.equal(regenerated, `- a change\n\n${unsignedNotes(['macos'], VERSION)}`);
  writeFileSync(body, regenerated);
  const again = run(['notes', VERSION, body, join(assets, METADATA), digestsFile, out]);
  assert.match(again.stdout, /stay as they are/);
  assert.equal(readFileSync(out, 'utf8'), regenerated);
  assert.equal(run(['notes', 'v1.4.0', body, join(assets, METADATA), digestsFile, out]).status, 1);
});
