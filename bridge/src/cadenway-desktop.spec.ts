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
  readonly notify: (notification: unknown) => Promise<unknown>;
  readonly setBadge: (count: unknown) => Promise<unknown>;
  readonly getPreferences: () => Promise<unknown>;
  readonly setPreferences: (patch: unknown) => Promise<unknown>;
}

const METHODS = [
  'beginSignIn',
  'takeVerifier',
  'openExternal',
  'notify',
  'setBadge',
  'getPreferences',
  'setPreferences',
] as const;

const UPDATE_METHODS = ['onUpdateReady', 'restartToUpdate', 'checkForUpdates'] as const;

/** The bridge of a build that updates itself. */
interface UpdatingBridge extends Bridge {
  readonly onUpdateReady: (listener: unknown) => () => void;
  readonly restartToUpdate: () => Promise<unknown>;
  readonly checkForUpdates: () => Promise<unknown>;
}

/** A pending `await_update` call: what the page has seen, and how the test answers it. */
interface Wait {
  readonly seen: unknown;
  readonly resolve: (answer: unknown) => void;
  readonly reject: (reason: unknown) => void;
}

/** A shell whose `await_update` calls wait until the test answers them, in order. */
function announcing(others: (command: string) => unknown = (): undefined => undefined) {
  const waits: Wait[] = [];
  const respond = (command: string, args: Record<string, unknown> | undefined): unknown =>
    command === 'await_update'
      ? new Promise((resolve, reject) => waits.push({ seen: args?.['seen'], resolve, reject }))
      : others(command);
  return { waits, respond };
}

/** Lets the page's pending promises run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** A listener that keeps a plain copy of each update it hears of. */
function recorder(): { heard: unknown[]; listener: (update: unknown) => void } {
  const heard: unknown[] = [];
  return { heard, listener: (update) => heard.push(JSON.parse(JSON.stringify(update))) };
}

const SETTINGS = { notifications: true, badge: false, closeToTray: true };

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
    [
      'auth.begin-sign-in',
      'auth.take-verifier',
      'shell.open-external',
      'notify.show',
      'badge.set',
      'preferences.read',
      'preferences.write',
    ],
  );
  for (const method of METHODS) {
    assert.equal(typeof bridge[method], 'function', method);
  }
  // A build without an updater has no update method at all.
  for (const method of UPDATE_METHODS) {
    assert.equal(method in bridge, false, method);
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

test('notify hands the shell the three fields of the notification, and only them', async () => {
  const page = await loadPage({
    respond: answering({ notify: [undefined, new Error('refused')] }),
  });
  const bridge = bridgeOf(page);
  const notification = { title: 'Mention', body: 'In CAD-482', path: '/atelier-nord' };
  assert.equal(await bridge.notify({ ...notification, icon: 'https://evil.example/' }), undefined);
  await assert.rejects(bridge.notify(notification));
  assert.deepEqual(page.calls, [
    { command: 'notify', args: { ...notification, token: TOKEN } },
    { command: 'notify', args: { ...notification, token: TOKEN } },
  ]);
});

test('notify refuses what is not a notification of strings without calling the shell', async () => {
  const page = await loadPage();
  const bridge = bridgeOf(page);
  for (const value of [
    undefined,
    null,
    'Mention',
    { title: 'Mention', body: 'Body' },
    { title: 42, body: '', path: '/a' },
    { title: 'Mention', body: null, path: '/a' },
  ]) {
    await assert.rejects(bridge.notify(value), { name: 'TypeError' }, JSON.stringify(value));
  }
  assert.equal(page.calls.length, 0);
});

test('setBadge hands the shell a number and refuses anything else', async () => {
  const page = await loadPage({ respond: answering({ set_badge: [undefined, new Error('x')] }) });
  const bridge = bridgeOf(page);
  assert.equal(await bridge.setBadge(3), undefined);
  await assert.rejects(bridge.setBadge(-1));
  for (const value of ['3', null, undefined, { valueOf: () => 3 }]) {
    await assert.rejects(bridge.setBadge(value), { name: 'TypeError' });
  }
  assert.deepEqual(page.calls, [
    { command: 'set_badge', args: { count: 3, token: TOKEN } },
    { command: 'set_badge', args: { count: -1, token: TOKEN } },
  ]);
});

test('getPreferences answers a frozen copy of the settings the shell gives', async () => {
  const page = await loadPage({
    respond: answering({
      get_preferences: [
        { ...SETTINGS, launchAtLogin: false, extra: 1 },
        { ...SETTINGS, globalShortcut: 'on' },
        { notifications: true, badge: true },
        null,
        new Error('forbidden'),
      ],
    }),
  });
  const bridge = bridgeOf(page);
  const settings = await bridge.getPreferences();
  assert.deepEqual({ ...(settings as object) }, { ...SETTINGS, launchAtLogin: false });
  assert.ok(Object.isFrozen(settings));
  for (let attempt = 0; attempt < 4; attempt += 1) {
    await assert.rejects(bridge.getPreferences(), `answer ${attempt}`);
  }
  assert.deepEqual(page.calls[0], { command: 'get_preferences', args: { token: TOKEN } });
});

test('setPreferences hands the shell a plain copy of the change', async () => {
  const page = await loadPage({
    respond: answering({ set_preferences: [{ ...SETTINGS, globalShortcut: true }, null] }),
  });
  const bridge = bridgeOf(page);
  const change = Object.create({ inherited: true }) as Record<string, unknown>;
  change['globalShortcut'] = true;
  const settings = await bridge.setPreferences(change);
  assert.deepEqual({ ...(settings as object) }, { ...SETTINGS, globalShortcut: true });
  await assert.rejects(bridge.setPreferences({ badge: true }), 'a malformed answer');
  for (const value of [undefined, null, true, 'badge', ['badge']]) {
    await assert.rejects(bridge.setPreferences(value), { name: 'TypeError' });
  }
  assert.deepEqual(page.calls, [
    { command: 'set_preferences', args: { patch: { globalShortcut: true }, token: TOKEN } },
    { command: 'set_preferences', args: { patch: { badge: true }, token: TOKEN } },
  ]);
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
  for (const method of METHODS) {
    assert.ok(!String(bridge[method]).includes(TOKEN), 'the source of a method does not hold it');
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
  assert.deepEqual(commands.sort(), [
    'await_update',
    'begin_sign_in',
    'check_for_updates',
    'get_preferences',
    'notify',
    'open_external',
    'restart_to_update',
    'set_badge',
    'set_preferences',
    'take_verifier',
  ]);
  const build = await readRepository('src-tauri/build.rs');
  const lib = await readRepository('src-tauri/src/lib.rs');
  const permissions = await readRepository('src-tauri/permissions/bridge.toml');
  // Both sets: the bridge's own and the update commands of the builds that update themselves.
  const granted = [...permissions.matchAll(/^permissions = \[([^\]]*)\]/gm)].map(
    ([, list]) => list ?? '',
  );
  assert.equal(granted.length, 2);
  const grantedNames = granted.flatMap((list) =>
    [...list.matchAll(/"([\w-]+)"/g)].map(([, name]) => name ?? ''),
  );
  assert.deepEqual(
    grantedNames.sort(),
    commands.map((name) => `allow-${name.replaceAll('_', '-')}`),
  );
  for (const command of commands) {
    assert.match(build, new RegExp(`"${command}"`), `build.rs declares ${command}`);
    assert.match(lib, new RegExp(`bridge::${command}\\b`), `lib.rs registers ${command}`);
  }
});

test('a build that updates itself lists the update capabilities and their methods', async () => {
  const page = await loadPage({ updates: true });
  const bridge = bridgeOf(page) as UpdatingBridge;
  assert.deepEqual([...bridge.capabilities].slice(-3), [
    'update.on-ready',
    'update.restart',
    'update.check',
  ]);
  assert.equal(bridge.capabilities.length, 10);
  for (const method of UPDATE_METHODS) {
    assert.equal(typeof bridge[method], 'function', method);
  }
  assert.ok(Object.isFrozen(bridge));
  assert.equal(page.calls.length, 0, 'installing calls no command');
});

test('onUpdateReady tells each listener about each ready update once, late ones included', async () => {
  const shell = announcing();
  const page = await loadPage({ updates: true, respond: shell.respond });
  const bridge = bridgeOf(page) as UpdatingBridge;
  const first = recorder();
  const stopFirst = bridge.onUpdateReady(first.listener);
  await settle();
  assert.equal(shell.waits.length, 1);
  assert.equal(shell.waits[0]?.seen, null);
  shell.waits[0]?.resolve({ version: '2.0.0' });
  await settle();
  assert.deepEqual(first.heard, [{ version: '2.0.0' }]);
  // A listener added after the announcement hears of it once, after the call returns.
  const late = recorder();
  bridge.onUpdateReady(late.listener);
  assert.deepEqual(late.heard, []);
  await settle();
  assert.deepEqual(late.heard, [{ version: '2.0.0' }]);
  // One wait at a time, for a version other than the one announced.
  assert.equal(shell.waits.length, 2);
  assert.equal(shell.waits[1]?.seen, '2.0.0');
  stopFirst();
  shell.waits[1]?.resolve({ version: '1.9.0' });
  await settle();
  assert.deepEqual(first.heard, [{ version: '2.0.0' }], 'an unsubscribed listener hears nothing');
  assert.deepEqual(late.heard, [{ version: '2.0.0' }, { version: '1.9.0' }]);
  assert.deepEqual(page.calls.slice(0, 2), [
    { command: 'await_update', args: { seen: null, token: TOKEN } },
    { command: 'await_update', args: { seen: '2.0.0', token: TOKEN } },
  ]);
});

test('onUpdateReady passes on only a major.minor.patch version and stops on a refusal', async () => {
  for (const answer of [
    { version: '2.0' },
    { version: '2.0.0-rc.1' },
    { version: ' 2.0.0' },
    { version: 2 },
    { version: `2.0.${'1'.repeat(40)}` },
    '2.0.0',
  ]) {
    const shell = announcing();
    const page = await loadPage({ updates: true, respond: shell.respond });
    const listener = recorder();
    (bridgeOf(page) as UpdatingBridge).onUpdateReady(listener.listener);
    await settle();
    shell.waits[0]?.resolve(answer);
    await settle();
    assert.deepEqual(listener.heard, [], JSON.stringify(answer));
    assert.equal(shell.waits.length, 1, `no new wait after ${JSON.stringify(answer)}`);
  }
  const shell = announcing();
  const page = await loadPage({ updates: true, respond: shell.respond });
  const bridge = bridgeOf(page) as UpdatingBridge;
  bridge.onUpdateReady(() => undefined);
  await settle();
  shell.waits[0]?.reject({ reason: 'forbidden' });
  await settle();
  assert.equal(shell.waits.length, 1);
  // A later listener asks again.
  bridge.onUpdateReady(() => undefined);
  await settle();
  assert.equal(shell.waits.length, 2);
});

test('onUpdateReady asks again after the deadline of the shell only while someone listens', async () => {
  const shell = announcing();
  const page = await loadPage({ updates: true, respond: shell.respond });
  const bridge = bridgeOf(page) as UpdatingBridge;
  const stop = bridge.onUpdateReady(() => undefined);
  await settle();
  // `null`: nothing new before the deadline; the listener is still there, so it asks again.
  shell.waits[0]?.resolve(null);
  await settle();
  assert.equal(shell.waits.length, 2);
  assert.equal(shell.waits[1]?.seen, null);
  // Nobody listens any more: the wait under way ends the loop.
  stop();
  shell.waits[1]?.resolve(null);
  await settle();
  assert.equal(shell.waits.length, 2);
});

test('onUpdateReady keeps one wait for any number of subscriptions and drops the old ones', async () => {
  const shell = announcing();
  const page = await loadPage({ updates: true, respond: shell.respond });
  const bridge = bridgeOf(page) as UpdatingBridge;
  const dropped = recorder();
  for (let round = 0; round < 50; round += 1) {
    const stop = bridge.onUpdateReady(dropped.listener);
    stop();
    stop();
  }
  await settle();
  assert.equal(shell.waits.length, 1, 'a single wait for every subscription');
  // A listener that subscribes while that wait is under way is served by it.
  const kept = recorder();
  bridge.onUpdateReady(kept.listener);
  await settle();
  assert.equal(shell.waits.length, 1);
  shell.waits[0]?.resolve({ version: '2.1.0' });
  await settle();
  assert.deepEqual(dropped.heard, [], 'an unsubscribed listener hears nothing');
  assert.deepEqual(kept.heard, [{ version: '2.1.0' }]);
  assert.equal(shell.waits.length, 2);
  assert.equal(shell.waits[1]?.seen, '2.1.0');
});

test('a reloaded page hears of an update already ready once, and waits on with the feed unchanged', async () => {
  // The first document heard of 2.0.0, then the page reloads: a new document, a new script.
  const before = announcing();
  const first = await loadPage({ updates: true, respond: before.respond });
  (bridgeOf(first) as UpdatingBridge).onUpdateReady(() => undefined);
  await settle();
  before.waits[0]?.resolve({ version: '2.0.0' });
  await settle();
  const shell = announcing();
  const page = await loadPage({ updates: true, respond: shell.respond });
  const listener = recorder();
  (bridgeOf(page) as UpdatingBridge).onUpdateReady(listener.listener);
  await settle();
  // The new document has seen nothing: the shell answers the ready update at once.
  assert.equal(shell.waits[0]?.seen, null);
  shell.waits[0]?.resolve({ version: '2.0.0' });
  await settle();
  // The feed has not changed: the deadline passes, the script asks again, nobody hears twice.
  shell.waits[1]?.resolve(null);
  await settle();
  assert.deepEqual(listener.heard, [{ version: '2.0.0' }]);
  assert.deepEqual(
    shell.waits.map((wait) => wait.seen),
    [null, '2.0.0', '2.0.0'],
  );
});
test('onUpdateReady refuses what is not a listener and survives a throwing one', async () => {
  const shell = announcing();
  const page = await loadPage({ updates: true, respond: shell.respond });
  const bridge = bridgeOf(page) as UpdatingBridge;
  // The page's own TypeError: another realm than this test's.
  assert.throws(() => bridge.onUpdateReady('listener'), { name: 'TypeError' });
  assert.equal(page.calls.length, 0);
  const after = recorder();
  bridge.onUpdateReady(() => {
    throw new Error('the listener failed');
  });
  bridge.onUpdateReady(after.listener);
  await settle();
  shell.waits[0]?.resolve({ version: '3.1.4' });
  await settle();
  assert.deepEqual(after.heard, [{ version: '3.1.4' }]);
});

test('checkForUpdates answers the outcome the shell gives, anything else as unavailable', async () => {
  const answers = ['up-to-date', 'downloading', 'ready', 'unavailable', 'later', 1, null];
  const page = await loadPage({
    updates: true,
    respond: answering({ check_for_updates: answers }),
  });
  const bridge = bridgeOf(page) as UpdatingBridge;
  const outcomes: unknown[] = [];
  for (let index = 0; index < 7; index += 1) outcomes.push(await bridge.checkForUpdates());
  assert.deepEqual(outcomes, [
    'up-to-date',
    'downloading',
    'ready',
    'unavailable',
    'unavailable',
    'unavailable',
    'unavailable',
  ]);
  assert.deepEqual(page.calls[0], { command: 'check_for_updates', args: { token: TOKEN } });
});

test('restartToUpdate asks the shell to install and rejects its refusal', async () => {
  const page = await loadPage({
    updates: true,
    respond: answering({ restart_to_update: [undefined, new Error('refused')] }),
  });
  const bridge = bridgeOf(page) as UpdatingBridge;
  await bridge.restartToUpdate();
  await assert.rejects(bridge.restartToUpdate());
  assert.deepEqual(page.calls, [
    { command: 'restart_to_update', args: { token: TOKEN } },
    { command: 'restart_to_update', args: { token: TOKEN } },
  ]);
});
