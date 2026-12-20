// The checks of the Deploy workflow (deploy-checks.mjs), on releases and cadenway-ops files made up
// in memory or in a temporary directory: no network. `pnpm test:release`.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  METADATA,
  OPS_FOLDERS,
  checkAssets,
  checkKeys,
  checkManifest,
  checkMetadata,
  checkRelease,
  checkWebapp,
  compareVersions,
  deployedVersion,
  inputs,
  manifestKeyId,
  parseAssets,
  parseSums,
  signatureKeyId,
  webappFloor,
  webappVersion,
} from './deploy-checks.mjs';

const VERSION = '1.4.0';
const REPOSITORY = 'Cadenway/cadenway-desktop';
const COMMIT = 'a'.repeat(40);
const BASE = `https://github.com/${REPOSITORY}/releases/download/v${VERSION}/`;
const SCRIPT = fileURLToPath(new URL('./deploy-checks.mjs', import.meta.url));
/** Updater key IDs: each environment's, and the next one of a rotation. */
const KEY = {
  staging: '1122334455667788',
  production: '99aabbccddeeff00',
  next: '0102030405060708',
};
const PACKAGE = JSON.stringify({ version: VERSION, cadenway: { 'requires-webapp': '0.4.0' } });

const root = mkdtempSync(join(tmpdir(), 'deploy-checks-'));
after(() => rmSync(root, { recursive: true, force: true }));

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** A `.sig` file's content as the manifest carries it, made with the key of that ID. */
function signatureBy(keyId, name) {
  const line = Buffer.concat([
    Buffer.from('ED', 'latin1'),
    Buffer.from(keyId, 'hex'),
    Buffer.alloc(64, 7),
  ]).toString('base64');
  const text = `untrusted comment: signature from tauri secret key\n${line}\ntrusted comment: timestamp:1\tfile:${name}\tversion:${VERSION}\n${Buffer.alloc(64, 9).toString('base64')}\n`;
  return Buffer.from(text).toString('base64');
}

/** The updater packages of one environment, as the release names them. */
const packages = (environment) =>
  [
    ['darwin-aarch64', 'macos-aarch64.app.tar.gz'],
    ['darwin-x86_64', 'macos-x86_64.app.tar.gz'],
    ['windows-x86_64', 'windows-x86_64-setup.exe'],
    ['linux-x86_64', 'linux-x86_64.AppImage'],
  ].map(([platform, part]) => [platform, `cadenway-desktop-${environment}-${VERSION}-${part}`]);

/** An update manifest as release.yml writes it, signed with the environment's key. */
function manifestOf(environment, overrides = {}, keyId = KEY[environment]) {
  const platforms = Object.fromEntries(
    packages(environment).map(([platform, name]) => [
      platform,
      { signature: signatureBy(keyId, name), url: `${BASE}${name}` },
    ]),
  );
  return { version: VERSION, pub_date: '2026-12-13T10:00:00Z', platforms, ...overrides };
}

/** release-metadata.json as release.yml writes it. */
function metadataOf(overrides = {}) {
  return {
    version: VERSION,
    commit: COMMIT,
    requiresWebapp: '0.4.0',
    updaterKeys: {
      staging: { signing: KEY.staging, embedded: [KEY.staging] },
      production: { signing: KEY.production, embedded: [KEY.production] },
    },
    unsigned: [],
    ...overrides,
  };
}

/**
 * A published release: its files, SHA256SUMS over them, and the asset list as the workflow writes
 * it (one JSON object per line).
 */
function release({ manifest = {}, metadata = {}, mutate = (files) => files } = {}) {
  let files = {};
  for (const environment of ['staging', 'production']) {
    for (const [, name] of packages(environment)) {
      files[name] = Buffer.from(`package ${name}`);
      files[`${name}.sig`] = Buffer.from(signatureBy(KEY[environment], name));
    }
    const content = { ...manifestOf(environment), ...(manifest[environment] ?? {}) };
    files[`update-${environment}.json`] = Buffer.from(`${JSON.stringify(content, null, 2)}\n`);
  }
  files[METADATA] = Buffer.from(`${JSON.stringify(metadataOf(metadata), null, 2)}\n`);
  const sums = Object.keys(files)
    .sort()
    .map((name) => `${sha256(files[name])}  ${name}\n`)
    .join('');
  files.SHA256SUMS = Buffer.from(sums);
  files['SHA256SUMS.asc'] = Buffer.from('armored signature');
  files = mutate(files);
  const assets = Object.entries(files)
    .map(([name, data], index) =>
      JSON.stringify({ id: index + 1, name, state: 'uploaded', digest: `sha256:${sha256(data)}` }),
    )
    .join('\n');
  return { files, assets: `${assets}\n` };
}

/** The arguments of checkAssets for a release and an environment. */
function assetInputs({ files, assets }, environment = 'staging') {
  return {
    version: VERSION,
    environment,
    repository: REPOSITORY,
    commit: COMMIT,
    assets,
    sums: files.SHA256SUMS,
    manifest: files[`update-${environment}.json`],
    metadata: files[METADATA],
    packageJson: PACKAGE,
  };
}

const names = new Set(Object.keys(release().files));
test('the inputs are a release version and an environment, named by its cadenway-ops folder', () => {
  assert.equal(inputs('1.4.0', 'staging'), 'staging');
  assert.equal(inputs('0.10.2', 'production'), 'prod');
  assert.deepEqual(OPS_FOLDERS, { staging: 'staging', production: 'prod' });
  assert.throws(() => inputs('1.4.0-rc.1', 'staging'), /is a prerelease/);
  assert.throws(() => inputs('1.4.0-0', 'production'), /is a prerelease/);
  assert.throws(() => inputs('1.4.0+build.1', 'staging'), /not a release version/);
  for (const version of [
    'v1.4.0',
    '1.4',
    '01.4.0',
    '1.4.0 ',
    '1.4.0\n::warning::x',
    '',
    undefined,
  ]) {
    assert.throws(() => inputs(version, 'staging'), /not a release version/, String(version));
  }
  for (const environment of ['prod', 'Production', 'staging ', '../staging', '', undefined]) {
    assert.throws(() => inputs('1.4.0', environment), /not an environment/, String(environment));
  }
});

test('versions compare by SemVer precedence, prereleases before their release', () => {
  const ordered = [
    '0.3.0',
    '0.4.0-alpha',
    '0.4.0-alpha.1',
    '0.4.0-alpha.beta',
    '0.4.0-beta',
    '0.4.0-beta.2',
    '0.4.0-beta.11',
    '0.4.0-rc.1',
    '0.4.0',
    '0.4.1',
    '0.10.0',
    '1.0.0',
  ];
  for (let i = 0; i < ordered.length; i += 1) {
    for (let j = 0; j < ordered.length; j += 1) {
      assert.equal(
        compareVersions(ordered[i], ordered[j]),
        Math.sign(i - j),
        `${ordered[i]} ${ordered[j]}`,
      );
    }
  }
  assert.equal(compareVersions('0.4.0+build.5', '0.4.0'), 0);
  assert.throws(() => compareVersions('0.4', '0.4.0'), /not a version/);
});

test('the release must be the published, immutable release of the tag', () => {
  const published = {
    id: 42,
    tag_name: 'v1.4.0',
    draft: false,
    prerelease: false,
    immutable: true,
    target_commitish: 'main',
  };
  assert.equal(checkRelease(VERSION, COMMIT, published), 42);
  assert.equal(checkRelease(VERSION, COMMIT, { ...published, target_commitish: COMMIT }), 42);
  assert.throws(() => checkRelease(VERSION, COMMIT, { ...published, draft: true }), /draft/);
  assert.throws(() => checkRelease(VERSION, COMMIT, { ...published, draft: undefined }), /draft/);
  assert.throws(
    () => checkRelease(VERSION, COMMIT, { ...published, prerelease: true }),
    /prerelease/,
  );
  // A release published while immutable releases were off keeps mutable assets: never deployed.
  for (const immutable of [false, undefined, 'true']) {
    assert.throws(
      () => checkRelease(VERSION, COMMIT, { ...published, immutable }),
      /not an immutable release/,
      String(immutable),
    );
  }
  assert.throws(
    () => checkRelease(VERSION, COMMIT, { ...published, tag_name: 'v1.4.1' }),
    /not the release/,
  );
  assert.throws(
    () => checkRelease(VERSION, COMMIT, { ...published, target_commitish: 'b'.repeat(40) }),
    /not the tag's commit/,
  );
  assert.throws(() => checkRelease(VERSION, 'main', published), /names no commit/);
  assert.throws(() => checkRelease(VERSION, COMMIT, { ...published, id: '42' }), /no ID/);
});
test('SHA256SUMS and the asset list are read strictly', () => {
  const digest = 'c'.repeat(64);
  assert.deepEqual(
    [...parseSums(`${digest}  a.json\n${digest}  b.dmg\n`)],
    [
      ['a.json', digest],
      ['b.dmg', digest],
    ],
  );
  assert.throws(() => parseSums(`${digest}  a.json`), /line break/);
  assert.throws(() => parseSums(`${digest} a.json\n`), /not `<sha256>  <name>`/);
  assert.throws(() => parseSums(`${digest}  ../a.json\n`), /not `<sha256>  <name>`/);
  assert.throws(() => parseSums(`${digest}  a.json\n${digest}  a.json\n`), /twice/);

  const line = (asset) =>
    `${JSON.stringify({ id: 1, name: 'a.json', state: 'uploaded', digest: `sha256:${digest}`, ...asset })}\n`;
  assert.deepEqual([...parseAssets(line({}))], [['a.json', { id: 1, digest }]]);
  assert.throws(() => parseAssets(line({}) + line({})), /twice/);
  assert.throws(() => parseAssets(line({ state: 'starter' })), /not uploaded/);
  assert.throws(() => parseAssets(line({ digest: null })), /no SHA-256 digest/);
  assert.throws(() => parseAssets(line({ digest: `sha512:${digest}` })), /no SHA-256 digest/);
  assert.throws(() => parseAssets('[]\n'), /no name/);
  assert.throws(() => parseAssets('not json\n'), /one JSON object per line/);
});

test('a complete release yields its commit, floor and pinned digests', () => {
  const complete = release();
  for (const environment of ['staging', 'production']) {
    assert.deepEqual(checkAssets(assetInputs(complete, environment)), {
      commit: COMMIT,
      floor: '0.4.0',
      sums: sha256(complete.files.SHA256SUMS),
      manifest: sha256(complete.files[`update-${environment}.json`]),
      metadata: sha256(complete.files[METADATA]),
    });
  }
});

test('assets that do not match SHA256SUMS are refused', () => {
  const tampered = release({
    mutate: (files) => ({
      ...files,
      'cadenway-desktop-staging-1.4.0-linux-x86_64.AppImage': Buffer.from('other'),
    }),
  });
  assert.throws(
    () => checkAssets(assetInputs(tampered)),
    /differ from its SHA256SUMS: \[cadenway-desktop-staging-1\.4\.0-linux-x86_64\.AppImage\]/,
  );

  const extra = release({ mutate: (files) => ({ ...files, 'extra.txt': Buffer.from('x') }) });
  assert.throws(() => checkAssets(assetInputs(extra)), /\[extra\.txt\]/);

  const missing = release({
    mutate: ({ 'cadenway-desktop-production-1.4.0-macos-aarch64.app.tar.gz': _, ...files }) =>
      files,
  });
  assert.throws(
    () => checkAssets(assetInputs(missing)),
    /\[cadenway-desktop-production-1\.4\.0-macos-aarch64\.app\.tar\.gz\]/,
  );

  for (const name of ['SHA256SUMS', 'SHA256SUMS.asc', METADATA, 'update-production.json']) {
    const without = release({ mutate: ({ [name]: _, ...files }) => files });
    const { files } = release();
    assert.throws(
      () =>
        checkAssets({
          ...assetInputs(without, 'production'),
          sums: files.SHA256SUMS,
          manifest: files['update-production.json'],
          metadata: files[METADATA],
        }),
      new RegExp(`has no ${name.replaceAll('.', '\\.')}`),
    );
  }
});

test('downloaded bytes must have GitHub digest', () => {
  const complete = release();
  assert.throws(
    () =>
      checkAssets({
        ...assetInputs(complete),
        sums: Buffer.concat([complete.files.SHA256SUMS, Buffer.from('\n')]),
      }),
    /SHA256SUMS downloaded/,
  );
  assert.throws(
    () =>
      checkAssets({ ...assetInputs(complete), manifest: complete.files['update-production.json'] }),
    /update-staging\.json downloaded/,
  );
  assert.throws(
    () => checkAssets({ ...assetInputs(complete), metadata: Buffer.from('{}') }),
    /release-metadata\.json downloaded/,
  );
  assert.throws(
    () => checkAssets({ ...assetInputs(complete), repository: 'Cadenway' }),
    /not a repository/,
  );
});

test('a release changed after the check is refused against the pinned values', () => {
  const checked = release();
  const pinned = checkAssets(assetInputs(checked));
  const { floor: _, ...pins } = pinned;
  assert.deepEqual(checkAssets({ ...assetInputs(checked), pinned: pins }), pinned);
  // During the approval, an installer and its line of SHA256SUMS are replaced; the manifest, the
  // metadata and every GitHub digest stay consistent, so only the pinned SHA256SUMS tells.
  const swapped = release({
    mutate: (files) => {
      const name = 'cadenway-desktop-staging-1.4.0-windows-x86_64-setup.exe';
      const other = Buffer.from('another installer');
      const sums = files.SHA256SUMS.toString('utf8').replace(sha256(files[name]), sha256(other));
      return { ...files, [name]: other, SHA256SUMS: Buffer.from(sums) };
    },
  });
  checkAssets(assetInputs(swapped));
  assert.equal(
    swapped.files['update-staging.json'].equals(checked.files['update-staging.json']),
    true,
  );
  assert.throws(
    () => checkAssets({ ...assetInputs(swapped), pinned: pins }),
    /sums of v1\.4\.0 changed since the check/,
  );
  const remade = release({ manifest: { staging: { notes: 'Again' } } });
  assert.throws(
    () => checkAssets({ ...assetInputs(remade), pinned: { manifest: pins.manifest } }),
    /manifest of v1\.4\.0 changed/,
  );
  assert.throws(
    () => checkAssets({ ...assetInputs(checked), pinned: { commit: 'b'.repeat(40) } }),
    /commit of v1\.4\.0 changed/,
  );
  const rebuilt = release({ metadata: { requiresWebapp: '0.4.0', extra: 1 } });
  assert.throws(
    () => checkAssets({ ...assetInputs(rebuilt), pinned: { metadata: pins.metadata } }),
    /metadata of v1\.4\.0 changed/,
  );
  assert.throws(
    () => checkAssets({ ...assetInputs(checked), pinned: { floor: '0.4.0' } }),
    /nothing to pin/,
  );
});

test('the metadata binds the release to the tag commit, its floor and its signing key', () => {
  const other = 'b'.repeat(40);
  assert.throws(
    () => checkAssets(assetInputs(release({ metadata: { commit: other } }))),
    /built from b{40}, not from the tag's commit a{40}/,
  );
  assert.throws(
    () => checkAssets(assetInputs(release({ metadata: { version: '1.3.0' } }))),
    /not the metadata of 1\.4\.0/,
  );
  assert.throws(
    () => checkAssets(assetInputs(release({ metadata: { requiresWebapp: '0.5.0' } }))),
    /declares cadenway-webapp 0\.4\.0, its build 0\.5\.0/,
  );
  assert.throws(
    () =>
      checkAssets({
        ...assetInputs(release()),
        packageJson: JSON.stringify({ cadenway: { 'requires-webapp': '0.3.0' } }),
      }),
    /declares cadenway-webapp 0\.3\.0, its build 0\.4\.0/,
  );
  const unsigned = release({
    metadata: {
      updaterKeys: {
        ...metadataOf().updaterKeys,
        staging: { signing: KEY.next, embedded: [KEY.next] },
      },
    },
  });
  assert.throws(
    () => checkAssets(assetInputs(unsigned)),
    /update-staging\.json is signed with key 1122334455667788, not with 0102030405060708/,
  );
  const mixed = manifestOf('staging');
  mixed.platforms['linux-x86_64'].signature = signatureBy(KEY.next, 'x');
  assert.throws(() => manifestKeyId(JSON.stringify(mixed)), /not signed with one key/);

  assert.deepEqual(checkMetadata(JSON.stringify(metadataOf()), VERSION, COMMIT), metadataOf());
  for (const [overrides, error] of [
    [{ requiresWebapp: '0.4.0-rc.1' }, /is a prerelease/],
    [{ requiresWebapp: undefined }, /not a release version/],
    [{ updaterKeys: undefined }, /no updater key IDs for staging/],
    [{ updaterKeys: { staging: metadataOf().updaterKeys.staging } }, /for production/],
    [
      {
        updaterKeys: {
          ...metadataOf().updaterKeys,
          staging: { signing: KEY.staging, embedded: [] },
        },
      },
      /for staging/,
    ],
    [
      {
        updaterKeys: {
          ...metadataOf().updaterKeys,
          production: { signing: 'XYZ', embedded: [KEY.production] },
        },
      },
      /for production/,
    ],
  ]) {
    assert.throws(
      () => checkMetadata(JSON.stringify(metadataOf(overrides)), VERSION, COMMIT),
      error,
      JSON.stringify(overrides),
    );
  }
  assert.throws(() => checkMetadata('[', VERSION, COMMIT), /not JSON/);
  assert.throws(() => checkMetadata('{}', VERSION, 'main'), /names no commit/);
});

test('a release with unsigned installers deploys like a signed one, its list well formed', () => {
  for (const unsigned of [['macos'], ['windows'], ['macos', 'windows']]) {
    const described = checkMetadata(JSON.stringify(metadataOf({ unsigned })), VERSION, COMMIT);
    assert.deepEqual(described.unsigned, unsigned);
    const result = checkAssets(assetInputs(release({ metadata: { unsigned } })));
    assert.equal(result.commit, COMMIT);
    assert.equal(result.floor, '0.4.0');
  }
  for (const unsigned of [
    undefined,
    null,
    'macos',
    ['windows', 'macos'],
    ['macos', 'macos'],
    ['linux'],
    ['MacOS'],
    [''],
    [1],
  ]) {
    assert.throws(
      () => checkMetadata(JSON.stringify(metadataOf({ unsigned })), VERSION, COMMIT),
      /the unsigned of release-metadata\.json is not a sorted list of macos and windows, each once/,
      JSON.stringify(unsigned),
    );
  }
  // Everything else is refused as before.
  assert.throws(
    () =>
      checkAssets(
        assetInputs(release({ metadata: { unsigned: ['macos'], commit: 'b'.repeat(40) } })),
      ),
    /built from b{40}/,
  );
});

test('reads the key ID of an updater signature', () => {
  assert.equal(signatureKeyId(signatureBy(KEY.production, 'a')), KEY.production);
  for (const signature of [
    '',
    'garbage',
    5,
    Buffer.from('untrusted comment: x\nRWQ=\n').toString('base64'),
  ]) {
    assert.throws(() => signatureKeyId(signature), /not an updater signature/, String(signature));
  }
});
test('the manifest must offer the version, with installers of this release only', () => {
  const offered = release({ manifest: { staging: { version: '1.3.0' } } });
  assert.throws(() => checkAssets(assetInputs(offered)), /offers 1\.3\.0, not 1\.4\.0/);

  const elsewhere = manifestOf('staging');
  elsewhere.platforms['linux-x86_64'].url = 'https://example.com/cadenway.AppImage';
  assert.throws(
    () => checkManifest(JSON.stringify(elsewhere), VERSION, REPOSITORY, names),
    /linux-x86_64: the installer is not an asset/,
  );

  const older = manifestOf('staging');
  older.platforms['darwin-aarch64'].url = older.platforms['darwin-aarch64'].url.replace(
    '/v1.4.0/',
    '/v1.3.0/',
  );
  assert.throws(
    () => checkManifest(JSON.stringify(older), VERSION, REPOSITORY, names),
    /darwin-aarch64: the installer is not an asset/,
  );

  const unknown = manifestOf('staging');
  unknown.platforms['windows-x86_64'].url =
    `${BASE}cadenway-desktop-staging-1.4.0-windows-x86_64.zip`;
  assert.throws(
    () => checkManifest(JSON.stringify(unknown), VERSION, REPOSITORY, names),
    /windows-x86_64: the installer is not an asset/,
  );
});

test('the manifest must pass the checks of the cadenway-ops agent', () => {
  const valid = (overrides) => JSON.stringify({ ...manifestOf('staging'), ...overrides });
  const refused = [
    ['{} {}', /not one JSON document/],
    ['[]', /not a JSON object/],
    ['null', /not a JSON object/],
    [valid({ version: 1 }), /no SemVer version/],
    [valid({ version: '01.4.0' }), /no SemVer version/],
    [valid({ pub_date: '2026-02-31T10:00:00Z' }), /pub_date/],
    [valid({ pub_date: '2025-02-29T10:00:00Z' }), /pub_date/],
    [valid({ pub_date: '2026-12-13T23:59:60Z' }), /pub_date/],
    [valid({ pub_date: '2026-12-13T10:00:00.1234567890Z' }), /pub_date/],
    [valid({ pub_date: '2026-12-13 10:00:00Z' }), /pub_date/],
    [valid({ pub_date: null }), /pub_date/],
    [valid({ notes: 3 }), /notes/],
    [valid({ platforms: {} }), /names no platform/],
    [valid({ platforms: [] }), /names no platform/],
    [valid({ platforms: { 'linux-x86_64': 'x' } }), /linux-x86_64: not an object/],
  ];
  for (const [text, error] of refused) {
    assert.throws(() => checkManifest(text, VERSION, REPOSITORY, names), error, text.slice(0, 60));
  }
  for (const pub_date of ['2024-02-29T10:00:00Z', '2026-12-13T10:00:00.123456789+01:00']) {
    checkManifest(valid({ pub_date, notes: 'Fixes' }), VERSION, REPOSITORY, names);
  }
  const { pub_date: _, ...undated } = manifestOf('staging');
  checkManifest(JSON.stringify(undated), VERSION, REPOSITORY, names);

  const name = packages('staging')[3][1];
  for (const url of [
    `http://github.com/${REPOSITORY}/releases/download/v1.4.0/${name}`,
    `https://10.0.0.1/${name}`,
    `https://0x7f/${name}`,
    `https://github.com:70000/${name}`,
    `https://-github.com/${name}`,
    `https://github.com/a b`,
    7,
  ]) {
    const manifest = manifestOf('staging');
    manifest.platforms['linux-x86_64'].url = url;
    assert.throws(
      () => checkManifest(JSON.stringify(manifest), VERSION, REPOSITORY, names),
      /linux-x86_64: not an https installer address/,
      String(url),
    );
  }
  for (const signature of ['', undefined, 5]) {
    const manifest = manifestOf('staging');
    manifest.platforms['linux-x86_64'].signature = signature;
    assert.throws(
      () => checkManifest(JSON.stringify(manifest), VERSION, REPOSITORY, names),
      /linux-x86_64: no signature/,
    );
  }
});

test('the floor is the release version its package.json declares', () => {
  assert.equal(webappFloor(JSON.stringify({ cadenway: { 'requires-webapp': '0.4.0' } })), '0.4.0');
  assert.throws(() => webappFloor('{}'), /declares no cadenway\.requires-webapp/);
  assert.throws(() => webappFloor('{'), /not JSON/);
  assert.throws(
    () => webappFloor(JSON.stringify({ cadenway: { 'requires-webapp': '0.4.0-rc.1' } })),
    /is a prerelease/,
  );
  assert.throws(
    () => webappFloor(JSON.stringify({ cadenway: { 'requires-webapp': '>=0.4.0' } })),
    /not a release version/,
  );
  assert.throws(
    () => webappFloor(JSON.stringify({ cadenway: { 'requires-webapp': 4 } })),
    /not a release version/,
  );
});

test('WEBAPP_VERSION is read from versions.env', () => {
  const versions = (webapp) =>
    `# Versions running in staging: one <DEPLOYABLE>_VERSION per line.\n${webapp}API_GATEWAY_VERSION=0.5.0\n`;
  assert.equal(webappVersion(versions('WEBAPP_VERSION=0.4.0\n')), '0.4.0');
  assert.equal(webappVersion(versions('WEBAPP_VERSION=0.4.0\r\n')), '0.4.0');
  assert.equal(webappVersion(versions('WEBAPP_VERSION=0.4.0-rc.1\n')), '0.4.0-rc.1');
  assert.equal(webappVersion(versions('# WEBAPP_VERSION=0.9.0\n')), null);
  assert.equal(webappVersion(''), null);
  assert.throws(
    () => webappVersion(versions('WEBAPP_VERSION=0.4.0\nWEBAPP_VERSION=0.5.0\n')),
    /more than once/,
  );
  assert.throws(() => webappVersion(versions('WEBAPP_VERSION=latest\n')), /not a version/);
  assert.throws(() => webappVersion(versions('WEBAPP_VERSION=\n')), /not a version/);
});

test('the environment must run a web application at least as recent as the floor', () => {
  const versions = (webapp) => `WEBAPP_VERSION=${webapp}\nWEBSITE_VERSION=0.3.0\n`;
  assert.equal(checkWebapp('0.4.0', versions('0.4.0')), '0.4.0');
  assert.equal(checkWebapp('0.4.0', versions('0.10.0')), '0.10.0');
  assert.equal(checkWebapp('0.4.0', versions('0.4.1-rc.1')), '0.4.1-rc.1');
  assert.throws(
    () => checkWebapp('0.4.0', versions('0.3.0')),
    /runs cadenway-webapp 0\.3\.0, older than 0\.4\.0/,
  );
  assert.throws(() => checkWebapp('0.4.0', versions('0.4.0-rc.2')), /older than 0\.4\.0/);
  assert.throws(() => checkWebapp('0.4.0', 'WEBSITE_VERSION=0.3.0\n'), /runs no web application/);
  assert.throws(() => checkWebapp('0.4', versions('0.4.0')), /not a release version/);
});

test('the version the environment offers now is read from its manifest', () => {
  assert.equal(deployedVersion(null), null);
  assert.equal(deployedVersion(JSON.stringify(manifestOf('staging'))), VERSION);
  assert.throws(() => deployedVersion('{'), /not JSON/);
  assert.throws(() => deployedVersion('{"version":"1.4.0-rc.1"}'), /is a prerelease/);
  assert.throws(() => deployedVersion('{}'), /not a release version/);
});

test('a release must be signed with a key the shells offered now embed', () => {
  const deployed = (embedded, environment = 'production') =>
    JSON.stringify(
      metadataOf({
        version: '1.3.0',
        updaterKeys: {
          ...metadataOf().updaterKeys,
          [environment]: { signing: KEY[environment], embedded },
        },
      }),
    );
  const target = JSON.stringify(manifestOf('production'));
  assert.equal(checkKeys('production', target, deployed([KEY.production])), KEY.production);
  // The release offered now started a rotation: its shells embed the next key only, so a release
  // still signed with the current key would be refused by every one of them.
  assert.throws(
    () => checkKeys('production', target, deployed([KEY.next])),
    /signed with key 99aabbccddeeff00, but the shells of 1\.3\.0, which production offers now, embed only \[0102030405060708\]/,
  );
  // After the rotation, releases signed with the next key are installed.
  const rotated = JSON.stringify(manifestOf('production', {}, KEY.next));
  assert.equal(checkKeys('production', rotated, deployed([KEY.next])), KEY.next);
  // Each environment has its own keys.
  assert.throws(
    () => checkKeys('staging', target, deployed([KEY.production])),
    /embed only \[1122334455667788\]/,
  );
  assert.throws(() => checkKeys('preview', target, deployed([KEY.production])), /environment/);
  assert.throws(() => checkKeys('production', target, '{'), /not JSON/);
  assert.throws(
    () => checkKeys('production', target, JSON.stringify({ version: '1.3.0' })),
    /names no commit/,
  );
});

test('the command line prints the results and fails with a workflow error', () => {
  const run = (...args) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8' });

  let result = run('inputs', '1.4.0', 'production');
  assert.equal(result.status, 0);
  assert.equal(result.stdout, 'prod\n');
  result = run('inputs', '1.4.0', '../prod');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^::error::"\.\.\/prod" is not an environment/);

  const dir = join(root, 'release');
  mkdirSync(dir, { recursive: true });
  const complete = release();
  for (const name of ['SHA256SUMS', METADATA, 'update-staging.json']) {
    writeFileSync(join(dir, name), complete.files[name]);
  }
  const assetsFile = join(root, 'assets.jsonl');
  const packageFile = join(root, 'package.json');
  writeFileSync(assetsFile, complete.assets);
  writeFileSync(packageFile, PACKAGE);
  const args = [VERSION, 'staging', REPOSITORY, COMMIT, assetsFile, dir, packageFile];
  result = run('assets', ...args);
  assert.equal(result.status, 0, result.stderr);
  const lines = [
    `commit=${COMMIT}`,
    'floor=0.4.0',
    `sums=${sha256(complete.files.SHA256SUMS)}`,
    `manifest=${sha256(complete.files['update-staging.json'])}`,
    `metadata=${sha256(complete.files[METADATA])}`,
  ];
  assert.equal(result.stdout, `${lines.join('\n')}\n`);
  result = run('assets', ...args, lines[0], lines[2], lines[3], lines[4]);
  assert.equal(result.status, 0, result.stderr);
  result = run('assets', ...args, `sums=${'0'.repeat(64)}`);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^::error::sums of v1\.4\.0 changed since the check/);
  result = run('assets', ...args, 'floor=0.4.0');
  assert.match(result.stderr, /name=<hex>/);
  result = run('assets', VERSION, '../staging', REPOSITORY, COMMIT, assetsFile, dir, packageFile);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not an environment/);

  result = run('asset-id', assetsFile, METADATA);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /^\d+\n$/);
  result = run('asset-id', assetsFile, 'absent.json');
  assert.equal(result.status, 1);

  const published = { id: 7, tag_name: 'v1.4.0', draft: false, prerelease: false, immutable: true };
  writeFileSync(join(root, 'release.json'), JSON.stringify(published));
  result = run('release', VERSION, COMMIT, join(root, 'release.json'));
  assert.equal(result.stdout, '7\n');
  writeFileSync(join(root, 'release.json'), JSON.stringify({ ...published, immutable: false }));
  result = run('release', VERSION, COMMIT, join(root, 'release.json'));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not an immutable release/);

  result = run('deployed', join(root, 'absent.json'));
  assert.equal(result.status, 0);
  assert.equal(result.stdout, '');
  result = run('deployed', join(dir, 'update-staging.json'));
  assert.equal(result.stdout, `${VERSION}\n`);

  result = run('keys', 'staging', join(dir, 'update-staging.json'), join(dir, METADATA));
  assert.equal(result.status, 0, result.stderr);
  const rotated = JSON.stringify(
    metadataOf({
      updaterKeys: {
        ...metadataOf().updaterKeys,
        staging: { signing: KEY.staging, embedded: [KEY.next] },
      },
    }),
  );
  writeFileSync(join(root, 'deployed.json'), rotated);
  result = run('keys', 'staging', join(dir, 'update-staging.json'), join(root, 'deployed.json'));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^::error::the packages are signed with key 1122334455667788/);

  writeFileSync(join(root, 'versions.env'), 'WEBAPP_VERSION=0.3.0\n');
  result = run('webapp', '0.4.0', join(root, 'versions.env'));
  assert.equal(result.status, 1);
  assert.match(
    result.stderr,
    /^::error::the environment runs cadenway-webapp 0\.3\.0, older than 0\.4\.0/,
  );
  result = run('webapp', '0.4.0', join(root, 'absent.env'));
  assert.equal(result.status, 1);
  assert.match(result.stderr, /runs no web application/);
  writeFileSync(join(root, 'versions.env'), 'WEBAPP_VERSION=0.4.0\n');
  result = run('webapp', '0.4.0', join(root, 'versions.env'));
  assert.equal(result.status, 0);
  assert.equal(
    result.stdout,
    'cadenway-webapp 0.4.0 is at least 0.4.0, which this release needs\n',
  );

  result = run('deploy');
  assert.equal(result.status, 1);
  assert.match(result.stderr, /usage/);
});
