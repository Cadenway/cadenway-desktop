// The bridge against the web application's own port: `pnpm test:contract`.
//
// The web application owns the `DesktopBridge` contract (cadenway-webapp, `src/app/core/desktop`).
// `webapp/` holds its port byte for byte at the commit `webapp/source.json` pins; the first test
// proves the copy by its Git blob ids. The other tests install the compiled bridge in a sandboxed
// page and read it with the web application's own `detectDesktopBridge`, as the application does
// at start-up, then run each method through the port. To follow a newer web application, copy the
// files at its commit (`gh api repos/Cadenway/cadenway-webapp/contents/<path>?ref=<commit>` with
// `Accept: application/vnd.github.raw`), update `source.json`, and run this test.

import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { registerHooks } from 'node:module';
import { test } from 'node:test';

import { APP_ORIGIN, loadPage, TOKEN, VERSION } from '../src/testing/sandbox.ts';
import type { DesktopBridge } from './webapp/src/app/core/desktop/models/desktop-bridge/desktop-bridge.interface.ts';

/** The provenance of the copied port. */
interface Source {
  readonly repository: string;
  readonly commit: string;
  readonly files: Readonly<Record<string, string>>;
}

/** One address and what `externalUrlOf` makes of it; the shell's Rust tests use the same list. */
interface ExternalUrlCase {
  readonly url: string;
  readonly expected: string | null;
}

const webapp = new URL('./webapp/', import.meta.url);

// The copied files import each other without extension, as the web application's bundler
// allows; Node resolves them to their `.ts` file.
registerHooks({
  resolve(specifier, context, nextResolve) {
    const relative = specifier.startsWith('./') || specifier.startsWith('../');
    if (relative && !/\.[cm]?[jt]s$/.test(specifier)) {
      return nextResolve(`${specifier}.ts`, context);
    }
    return nextResolve(specifier, context);
  },
});

const port = {
  util: './webapp/src/app/core/desktop/utils/desktop-bridge/desktop-bridge.util.ts',
  constants:
    './webapp/src/app/core/desktop/constants/desktop-capabilities/desktop-capabilities.constants.ts',
  externalUrl: './webapp/src/app/core/desktop/utils/external-url/external-url.util.ts',
};

const { detectDesktopBridge } = (await import(port.util)) as {
  detectDesktopBridge: (view: unknown) => DesktopBridge;
};
const { DESKTOP_CAPABILITY_METHODS, DESKTOP_GLOBAL } = (await import(port.constants)) as {
  DESKTOP_CAPABILITY_METHODS: Readonly<Record<string, string>>;
  DESKTOP_GLOBAL: string;
};
const { externalUrlOf } = (await import(port.externalUrl)) as {
  externalUrlOf: (url: unknown) => string | null;
};

const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const STATE = 'c3RhdGUtb2YtdGhlLWF0dGVtcHQtaW4tcHJvZ3Jlc3M';

test('the copied port is the pinned commit of the web application, byte for byte', async () => {
  const source = JSON.parse(await readFile(new URL('source.json', webapp), 'utf8')) as Source;
  assert.equal(source.repository, 'Cadenway/cadenway-webapp');
  assert.match(source.commit, /^[0-9a-f]{40}$/);
  const paths = Object.keys(source.files);
  assert.ok(paths.length >= 5);
  for (const path of paths) {
    // The repository stores text with LF (.gitattributes); Git hashes what it stores.
    const content = (await readFile(new URL(path, webapp), 'utf8')).replaceAll('\r\n', '\n');
    const bytes = Buffer.from(content, 'utf8');
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    assert.equal(blob, source.files[path], path);
  }
});

test('the web application detects the bridge, its version and every capability', async () => {
  const page = await loadPage();
  assert.equal(DESKTOP_GLOBAL, 'cadenwayDesktop');
  const bridge = detectDesktopBridge(page.window);
  assert.equal(bridge.isDesktop, true);
  assert.equal(bridge.version, VERSION);
  // Every capability the web application knows is offered, and the shell lists no other.
  const known = Object.keys(DESKTOP_CAPABILITY_METHODS).sort();
  assert.deepEqual([...bridge.capabilities].sort(), known);
  const listed = (page.window['cadenwayDesktop'] as { capabilities: readonly string[] })
    .capabilities;
  assert.deepEqual([...listed].sort(), known);
});

test('the web application sees no bridge on another origin', async () => {
  for (const origin of ['tauri://localhost', 'https://checkout.stripe.com', `${APP_ORIGIN}:8443`]) {
    const page = await loadPage({ origin });
    assert.equal(detectDesktopBridge(page.window).isDesktop, false, origin);
  }
});

test('beginSignIn reaches the shell and answers what the sign-in page needs', async () => {
  const page = await loadPage({
    respond: (command) =>
      command === 'begin_sign_in' ? { codeChallenge: CHALLENGE, state: STATE } : undefined,
  });
  const bridge = detectDesktopBridge(page.window);
  assert.deepEqual(await bridge.beginSignIn(), { codeChallenge: CHALLENGE, state: STATE });
  assert.deepEqual(page.calls, [{ command: 'begin_sign_in', args: { token: TOKEN } }]);
});

test('beginSignIn rejects through the port when the shell refuses', async () => {
  const page = await loadPage({
    respond: () => {
      throw new Error('forbidden');
    },
  });
  await assert.rejects(detectDesktopBridge(page.window).beginSignIn());
});

test('takeVerifier hands the verifier once, then null, through the port', async () => {
  const answers: unknown[] = [VERIFIER, null];
  const page = await loadPage({ respond: () => answers.shift() });
  const bridge = detectDesktopBridge(page.window);
  assert.equal(await bridge.takeVerifier(), VERIFIER);
  assert.equal(await bridge.takeVerifier(), null);
});

test('openExternal hands the shell the address the port allowed, and only that', async () => {
  const page = await loadPage();
  const bridge = detectDesktopBridge(page.window);
  await bridge.openExternal('mailto:support@cadenway.example?attach=/etc/passwd&subject=Hi');
  await assert.rejects(bridge.openExternal('http://cadenway.example/'));
  assert.deepEqual(page.calls, [
    {
      command: 'open_external',
      args: { url: 'mailto:support@cadenway.example?subject=Hi', token: TOKEN },
    },
  ]);
});

test('the shell filters addresses as the web application does', async () => {
  const cases = JSON.parse(
    await readFile(new URL('external-urls.json', import.meta.url), 'utf8'),
  ) as ExternalUrlCase[];
  assert.ok(cases.length >= 20);
  for (const { url, expected } of cases) {
    assert.equal(externalUrlOf(url), expected, JSON.stringify(url));
  }
});
