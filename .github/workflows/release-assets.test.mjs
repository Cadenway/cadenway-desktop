// The assets of a release (release-assets.mjs), on files made up in a temporary directory: no
// build, no key. `pnpm test:release`.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

import {
  ENVIRONMENTS,
  PLATFORMS,
  assetName,
  buildAssets,
  check,
  checkNames,
  checksums,
  collect,
  manifest,
  releaseAssets,
  releaseConfig,
  signingMetadata,
  TIMESTAMP_URL,
  trustedFields,
} from './release-assets.mjs';

const VERSION = '1.4.0';
const BASE = 'https://github.com/Cadenway/cadenway-desktop/releases/download/v1.4.0/';
const DATE = '2026-12-13T10:00:00Z';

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

/** The content of a `.sig` file whose trusted comment carries these fields; no real signature. */
function signature(fields) {
  const comment = Object.entries(fields)
    .map(([key, value]) => `${key}:${value}`)
    .join('\t');
  const text = `untrusted comment: signature from tauri secret key\nRUQ=\ntrusted comment: ${comment}\nAAA=\n`;
  return Buffer.from(text, 'utf8').toString('base64');
}

/** A bundle directory as Tauri leaves it for a platform, with the names it gives. */
function bundle(platform, version = VERSION, signedVersion = version) {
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
    writeFileSync(join(folder, name), `${platform} ${file.folder}`);
    if (file.updater !== undefined || file.signed === true) {
      writeFileSync(
        join(folder, `${name}.sig`),
        signature({ timestamp: '1765620000', file: name, version: signedVersion }),
      );
    }
  }
  // What the release leaves out: the macOS application folder and the bundler's extras.
  if (platform.startsWith('macos')) mkdirSync(join(dir, 'macos', 'Cadenway.app'));
  return dir;
}

/** Every build of a release, collected into one directory. */
function release(signedVersion = VERSION) {
  const dir = directory();
  for (const environment of ENVIRONMENTS) {
    for (const platform of Object.keys(PLATFORMS)) {
      collect(bundle(platform, VERSION, signedVersion), dir, environment, VERSION, platform);
    }
  }
  return dir;
}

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
  // rpm, and the manifest; then the sums and their signature.
  assert.equal(assets.length, 2 * (2 * 3 + 4 + 4 + 1) + 2);
  assert.equal(new Set(assets).size, assets.length);
  assert.ok(assets.includes('update-staging.json'));
  assert.ok(assets.includes('SHA256SUMS.asc'));
});

test('collects one build under the release names, and only what it expects', () => {
  const out = directory();
  const written = collect(bundle('macos-aarch64'), out, 'staging', VERSION, 'macos-aarch64');
  assert.deepEqual(written, buildAssets('staging', VERSION, 'macos-aarch64'));
  assert.deepEqual(readdirSync(out).sort(), [...written].sort());
});

test('refuses a build that misses a package or a signature, or made two', () => {
  const missing = bundle('linux-x86_64');
  rmSync(join(missing, 'rpm'), { recursive: true });
  assert.throws(
    () => collect(missing, directory(), 'staging', VERSION, 'linux-x86_64'),
    /rpm: the build made no such bundle/,
  );
  const unsigned = bundle('windows-x86_64');
  rmSync(join(unsigned, 'nsis', `Cadenway_${VERSION}_x64-setup.exe.sig`));
  assert.throws(
    () => collect(unsigned, directory(), 'staging', VERSION, 'windows-x86_64'),
    /no updater signature/,
  );
  const twice = bundle('linux-x86_64');
  writeFileSync(join(twice, 'deb', 'Cadenway_1.3.0_amd64.deb'), 'stale');
  assert.throws(
    () => collect(twice, directory(), 'staging', VERSION, 'linux-x86_64'),
    /expected one \*\.deb, found 2/,
  );
  assert.throws(() => collect(bundle('linux-x86_64'), directory(), 'staging', VERSION, 'linux'));
});

test('writes each environment manifest from the signatures, which must name the version', () => {
  const dir = release();
  const production = manifest(dir, 'production', VERSION, BASE, DATE);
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
  const staging = manifest(dir, 'staging', VERSION, BASE, DATE);
  assert.ok(staging.platforms['linux-x86_64'].url.endsWith('staging-1.4.0-linux-x86_64.AppImage'));
  assert.throws(
    () => manifest(release('1.3.0'), 'staging', VERSION, BASE, DATE),
    /version 1\.4\.0/,
  );
  assert.throws(() => manifest(dir, 'staging', VERSION, 'http://example.com/', DATE), /https/);
  assert.throws(() => manifest(dir, 'staging', VERSION, BASE, 'yesterday'), /date/);
});

test('reads only updater signatures', () => {
  assert.throws(() => trustedFields(Buffer.from('hello').toString('base64')), /signature/);
  assert.deepEqual(trustedFields(signature({ timestamp: '1', file: 'a b', version: '2.0.0' })), {
    timestamp: '1',
    file: 'a b',
    version: '2.0.0',
  });
});

test('sums every asset but the sums themselves, as sha256sum checks them', () => {
  const dir = directory();
  writeFileSync(join(dir, 'b.deb'), 'b');
  writeFileSync(join(dir, 'a.dmg'), 'a');
  writeFileSync(join(dir, 'SHA256SUMS.asc'), 'signature');
  const sha = (text) => createHash('sha256').update(text).digest('hex');
  assert.equal(checksums(dir), `${sha('a')}  a.dmg\n${sha('b')}  b.deb\n`);
});

test('a release is complete only with exactly its assets', () => {
  const dir = release();
  for (const environment of ENVIRONMENTS) {
    writeFileSync(
      join(dir, `update-${environment}.json`),
      JSON.stringify(manifest(dir, environment, VERSION, BASE, DATE)),
    );
  }
  writeFileSync(join(dir, 'SHA256SUMS'), checksums(dir));
  assert.throws(() => check(dir, VERSION), /missing \[SHA256SUMS\.asc\]/);
  writeFileSync(join(dir, 'SHA256SUMS.asc'), 'signature');
  check(dir, VERSION);
  writeFileSync(join(dir, 'notes.txt'), 'extra');
  assert.throws(() => check(dir, VERSION), /extra \[notes\.txt\]/);
});

/** Text shaped like a Tauri updater public key, as the checks read it; not a key. */
const PUBKEY = Buffer.from(
  'untrusted comment: minisign public key: TEST\nRWTEST-placeholder-not-a-key\n',
  'utf8',
).toString('base64');

test('adds the updater public key to every build, and Windows signing where asked', () => {
  assert.deepEqual(releaseConfig({ pubkey: ` ${PUBKEY}\n` }), {
    plugins: { updater: { pubkey: PUBKEY } },
  });
  const windows = releaseConfig({
    pubkey: PUBKEY,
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
  for (const pubkey of [
    undefined,
    '',
    '   ',
    'not base64 of a key',
    Buffer.from('RW').toString('base64'),
  ]) {
    assert.throws(() => releaseConfig({ pubkey }), /TAURI_UPDATER_PUBKEY/, String(pubkey));
  }
  assert.throws(() => releaseConfig({ pubkey: PUBKEY, signtool: 'signtool.exe' }), /Windows/);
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

test('checks the asset names of a published release the same way', () => {
  const names = releaseAssets(VERSION);
  checkNames(names, VERSION);
  assert.throws(() => checkNames([...names, names[0]], VERSION), /duplicated/);
  assert.throws(() => checkNames(names.slice(1), VERSION), /missing/);
});
