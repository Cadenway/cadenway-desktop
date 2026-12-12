// The init script that defines `window.cadenwayDesktop`, run as the shell embeds it (compiled,
// configuration in place) in a sandboxed page. The contract with the web application's own port
// is checked apart, by `pnpm test:contract` (bridge/contract/).

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

import {
  APP_ORIGIN,
  CONFIG_PLACEHOLDER,
  loadPage,
  type Page,
  SCRIPT_URL,
  TOKEN,
  VERSION,
} from './testing/sandbox.ts';

/** The shape of the global the tests read. */
interface Bridge {
  readonly version: string;
  readonly capabilities: readonly string[];
  readonly beginSignIn: () => Promise<unknown>;
  readonly takeVerifier: () => Promise<unknown>;
  readonly openExternal: (url: unknown) => Promise<unknown>;
}

const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const STATE = 'c3RhdGUtb2YtdGhlLWF0dGVtcHQtaW4tcHJvZ3Jlc3M';

const repository = new URL('../../', import.meta.url);
const readRepository = (path: string): Promise<string> =>
  readFile(new URL(path, repository), 'utf8');

/** The bridge a page holds; fails the test when there is none. */
function bridgeOf(page: Page): Bridge {
  const bridge = page.window['cadenwayDesktop'];
  assert.ok(bridge !== undefined, 'the page has no bridge');
  return bridge as Bridge;
}

/** A shell whose commands answer, in order, the values given for each. */
function answering(answers: Record<string, unknown[]>) {
  return (command: string): unknown => {
    const next = answers[command]?.shift();
    if (next instanceof Error) throw next;
    return next;
  };
}

test('defines a frozen bridge with the version and the capabilities of this shell', async () => {
  const page = await loadPage();
  const bridge = bridgeOf(page);
  assert.equal(bridge.version, VERSION);
  assert.deepEqual(
    [...bridge.capabilities],
    ['auth.begin-sign-in', 'auth.take-verifier', 'shell.open-external'],
  );
  for (const method of ['beginSignIn', 'takeVerifier', 'openExternal'] as const) {
    assert.equal(typeof bridge[method], 'function', method);
  }
  assert.ok(Object.isFrozen(bridge));
  assert.ok(Object.isFrozen(bridge.capabilities));
  const descriptor = Object.getOwnPropertyDescriptor(page.window, 'cadenwayDesktop');
  assert.equal(descriptor?.writable, false);
  assert.equal(descriptor?.configurable, false);
  assert.equal(descriptor?.enumerable, false);
  assert.throws(() => {
    page.window['cadenwayDesktop'] = {};
  }, TypeError);
  assert.throws(() => {
    delete page.window['cadenwayDesktop'];
  }, TypeError);
  assert.throws(() => {
    (bridge as { takeVerifier: unknown }).takeVerifier = () => Promise.resolve('stolen');
  }, TypeError);
  assert.equal(page.calls.length, 0, 'installing calls no command');
});

test('installs nothing outside the top frame of the application origin', async () => {
  for (const origin of [
    'tauri://localhost',
    'http://tauri.localhost',
    'https://checkout.stripe.com',
    'https://app.cadenway.com',
    'http://app.staging.cadenway.com',
    'https://app.staging.cadenway.com:8443',
    'https://evil.app.staging.cadenway.com',
    'null',
  ]) {
    const page = await loadPage({ origin });
    assert.equal(page.window['cadenwayDesktop'], undefined, origin);
  }
  const framed = await loadPage({ framed: true });
  assert.equal(framed.window['cadenwayDesktop'], undefined, 'a frame');
  const bare = await loadPage({ internals: false });
  assert.equal(bare.window['cadenwayDesktop'], undefined, 'no Tauri internals');
});

test('beginSignIn asks the shell for an attempt and answers its challenge and state', async () => {
  const page = await loadPage({
    respond: answering({ begin_sign_in: [{ codeChallenge: CHALLENGE, state: STATE, extra: 1 }] }),
  });
  const start = await bridgeOf(page).beginSignIn();
  assert.deepEqual({ ...(start as object) }, { codeChallenge: CHALLENGE, state: STATE });
  assert.deepEqual(page.calls, [{ command: 'begin_sign_in', args: { token: TOKEN } }]);
});

test('beginSignIn rejects a refusal or a malformed answer, and never throws', async () => {
  const page = await loadPage({
    respond: answering({
      begin_sign_in: [
        new Error('forbidden'),
        null,
        { codeChallenge: 42, state: STATE },
        { codeChallenge: CHALLENGE },
        'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      ],
    }),
  });
  const bridge = bridgeOf(page);
  for (let attempt = 0; attempt < 5; attempt += 1) {
    let pending: Promise<unknown> | undefined;
    assert.doesNotThrow(() => {
      pending = bridge.beginSignIn();
    });
    await assert.rejects(pending as Promise<unknown>, `answer ${attempt}`);
  }
});

test('takeVerifier answers what the shell gives, a string or null', async () => {
  const page = await loadPage({ respond: answering({ take_verifier: [VERIFIER, null] }) });
  const bridge = bridgeOf(page);
  assert.equal(await bridge.takeVerifier(), VERIFIER);
  assert.equal(await bridge.takeVerifier(), null);
  assert.deepEqual(page.calls, [
    { command: 'take_verifier', args: { token: TOKEN } },
    { command: 'take_verifier', args: { token: TOKEN } },
  ]);
});

test('takeVerifier reads a refusal or a malformed answer as null', async () => {
  const page = await loadPage({
    respond: answering({ take_verifier: [new Error('forbidden'), 42, { verifier: VERIFIER }] }),
  });
  const bridge = bridgeOf(page);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    assert.equal(await bridge.takeVerifier(), null, `answer ${attempt}`);
  }
});

test('openExternal hands the address to the shell and settles with it', async () => {
  const page = await loadPage({
    respond: answering({ open_external: [undefined, new Error('refused')] }),
  });
  const bridge = bridgeOf(page);
  assert.equal(await bridge.openExternal('https://cadenway.example/'), undefined);
  await assert.rejects(bridge.openExternal('mailto:support@cadenway.example'));
  assert.deepEqual(page.calls, [
    { command: 'open_external', args: { url: 'https://cadenway.example/', token: TOKEN } },
    { command: 'open_external', args: { url: 'mailto:support@cadenway.example', token: TOKEN } },
  ]);
});

test('openExternal refuses what is not a string without calling the shell', async () => {
  const page = await loadPage();
  const bridge = bridgeOf(page);
  for (const value of [undefined, null, 42, { toString: () => 'https://cadenway.example/' }]) {
    // The page's own TypeError: another realm than this test's.
    await assert.rejects(bridge.openExternal(value), { name: 'TypeError' });
  }
  assert.equal(page.calls.length, 0);
});

test('keeps the invoke it captured when the page replaces it later', async () => {
  const page = await loadPage({ respond: answering({ take_verifier: [VERIFIER] }) });
  const replaced: string[] = [];
  page.internals.invoke = (command: string) => {
    replaced.push(command);
    return Promise.resolve('replaced');
  };
  assert.equal(await bridgeOf(page).takeVerifier(), VERIFIER);
  assert.deepEqual(replaced, []);
});

test('keeps the launch token in its closure, out of reach of the page', async () => {
  const page = await loadPage({ respond: answering({ take_verifier: [VERIFIER] }) });
  const bridge = bridgeOf(page);
  const reachable = JSON.stringify(
    Object.getOwnPropertyNames(page.window).map((name) => {
      try {
        return [name, String(page.window[name])];
      } catch {
        return [name];
      }
    }),
  );
  assert.ok(!reachable.includes(TOKEN), 'no global holds the token');
  assert.ok(!JSON.stringify(bridge).includes(TOKEN), 'the bridge does not expose it');
  for (const method of [bridge.beginSignIn, bridge.takeVerifier, bridge.openExternal]) {
    assert.ok(!String(method).includes(TOKEN), 'the source of a method does not hold it');
  }
  // A later script that hooks the call machinery sees nothing of the bridge's calls.
  page.run(`
    globalThis.seen = [];
    Reflect.apply = (...args) => seen.push(args);
    Object.defineProperty(Function.prototype, 'call', { value: (...args) => seen.push(args) });
  `);
  assert.equal(await bridge.takeVerifier(), VERIFIER);
  assert.equal(page.run('seen.length'), 0);
});

test('installs nothing without a token', async () => {
  const page = await loadPage({ token: null });
  assert.equal(page.window['cadenwayDesktop'], undefined);
});

test('the compiled script holds one configuration placeholder', async () => {
  const script = await readFile(SCRIPT_URL, 'utf8');
  assert.equal(script.split(CONFIG_PLACEHOLDER).length - 1, 1);
  assert.ok(APP_ORIGIN.startsWith('https://'));
});

test('calls only commands the shell declares, registers and grants to the remote page', async () => {
  const script = await readFile(SCRIPT_URL, 'utf8');
  const commands = [...script.matchAll(/\bcall\('(\w+)'/g)].map(([, name]) => name ?? '');
  assert.deepEqual(commands.sort(), ['begin_sign_in', 'open_external', 'take_verifier']);
  const build = await readRepository('src-tauri/build.rs');
  const lib = await readRepository('src-tauri/src/lib.rs');
  const permissions = await readRepository('src-tauri/permissions/bridge.toml');
  const granted = permissions.match(/^permissions = \[([^\]]*)\]/m)?.[1] ?? '';
  const grantedNames = [...granted.matchAll(/"([\w-]+)"/g)].map(([, name]) => name ?? '');
  assert.deepEqual(
    grantedNames.sort(),
    commands.map((name) => `allow-${name.replaceAll('_', '-')}`),
  );
  for (const command of commands) {
    assert.match(build, new RegExp(`"${command}"`), `build.rs declares ${command}`);
    assert.match(lib, new RegExp(`bridge::${command}\\b`), `lib.rs registers ${command}`);
  }
});
