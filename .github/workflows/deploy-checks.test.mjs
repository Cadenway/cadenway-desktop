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
  OPS_FOLDERS,
  checkAssets,
  checkManifest,
  checkRelease,
  checkWebapp,
  compareVersions,
  inputs,
  parseAssets,
  parseSums,
  webappFloor,
  webappVersion,
} from './deploy-checks.mjs';

const VERSION = '1.4.0';
const REPOSITORY = 'Cadenway/cadenway-desktop';
const COMMIT = 'a'.repeat(40);
const BASE = `https://github.com/${REPOSITORY}/releases/download/v${VERSION}/`;
const SCRIPT = fileURLToPath(new URL('./deploy-checks.mjs', import.meta.url));

const root = mkdtempSync(join(tmpdir(), 'deploy-checks-'));
after(() => rmSync(root, { recursive: true, force: true }));

const sha256 = (data) => createHash('sha256').update(data).digest('hex');

/** The updater packages of one environment, as the release names them. */
const packages = (environment) =>
  [
    ['darwin-aarch64', 'macos-aarch64.app.tar.gz'],
    ['darwin-x86_64', 'macos-x86_64.app.tar.gz'],
    ['windows-x86_64', 'windows-x86_64-setup.exe'],
    ['linux-x86_64', 'linux-x86_64.AppImage'],
  ].map(([platform, part]) => [platform, `cadenway-desktop-${environment}-${VERSION}-${part}`]);

/** An update manifest as release.yml writes it. */
function manifestOf(environment, overrides = {}) {
  const platforms = Object.fromEntries(
    packages(environment).map(([platform, name]) => [
      platform,
      { signature: `signature of ${name}`, url: `${BASE}${name}` },
    ]),
  );
  return { version: VERSION, pub_date: '2026-12-13T10:00:00Z', platforms, ...overrides };
}

/**
 * A published release: its files, SHA256SUMS over them, and the asset list as the workflow writes
 * it (one JSON object per line).
 */
function release({ manifest = {}, mutate = (files) => files } = {}) {
  let files = {};
  for (const environment of ['staging', 'production']) {
    for (const [, name] of packages(environment)) {
      files[name] = Buffer.from(`package ${name}`);
      files[`${name}.sig`] = Buffer.from(`signature of ${name}`);
    }
    const content = { ...manifestOf(environment), ...(manifest[environment] ?? {}) };
    files[`update-${environment}.json`] = Buffer.from(`${JSON.stringify(content, null, 2)}\n`);
  }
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
    assets,
    sums: files.SHA256SUMS,
    manifest: files[`update-${environment}.json`],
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

test('the release must be the published release of the tag', () => {
  const published = {
    id: 42,
    tag_name: 'v1.4.0',
    draft: false,
    prerelease: false,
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

test('a complete release yields the SHA-256 of its manifest', () => {
  const complete = release();
  for (const environment of ['staging', 'production']) {
    assert.equal(
      checkAssets(assetInputs(complete, environment)),
      sha256(complete.files[`update-${environment}.json`]),
    );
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

  for (const name of ['SHA256SUMS', 'SHA256SUMS.asc', 'update-production.json']) {
    const without = release({ mutate: ({ [name]: _, ...files }) => files });
    assert.throws(
      () =>
        checkAssets({
          ...assetInputs(without, 'production'),
          sums: release().files.SHA256SUMS,
          manifest: release().files['update-production.json'],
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
    () => checkAssets({ ...assetInputs(complete), repository: 'Cadenway' }),
    /not a repository/,
  );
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
  for (const name of ['SHA256SUMS', 'update-staging.json'])
    writeFileSync(join(dir, name), complete.files[name]);
  writeFileSync(join(root, 'assets.jsonl'), complete.assets);
  result = run('assets', VERSION, 'staging', REPOSITORY, join(root, 'assets.jsonl'), dir);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, `${sha256(complete.files['update-staging.json'])}\n`);
  result = run('assets', VERSION, '../staging', REPOSITORY, join(root, 'assets.jsonl'), dir);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /not an environment/);

  writeFileSync(
    join(root, 'release.json'),
    JSON.stringify({
      id: 7,
      tag_name: 'v1.4.0',
      draft: false,
      prerelease: false,
      target_commitish: 'main',
    }),
  );
  result = run('release', VERSION, COMMIT, join(root, 'release.json'));
  assert.equal(result.stdout, '7\n');

  writeFileSync(
    join(root, 'package.json'),
    JSON.stringify({ cadenway: { 'requires-webapp': '0.4.0' } }),
  );
  result = run('floor', join(root, 'package.json'));
  assert.equal(result.stdout, '0.4.0\n');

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
