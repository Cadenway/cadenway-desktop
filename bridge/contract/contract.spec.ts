// The bridge against the web application's own port: `pnpm test:contract`.
//
// The web application owns the `DesktopBridge` contract (cadenway-webapp, `src/app/core/desktop`).
// `webapp/` holds its port byte for byte at the commit `webapp/source.json` pins; the first test
// proves the copy by its Git blob ids. The other tests install the compiled bridge in a sandboxed
// page and read it with the web application's own `detectDesktopBridge`, as the application does
// at start-up, then run each method through the port; the last ones run the cases of
// `desktop-arguments.json`, which the shell's Rust tests share, against the port's own checks of
// notifications, badge counts and changes of settings. To follow a newer web application, copy the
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

/**
 * The arguments of the new methods and whether each side takes them (`desktop-arguments.json`);
 * the shell's Rust tests run the same cases against its own checks.
 */
interface ArgumentCases {
  readonly notifications: readonly {
    readonly title: unknown;
    readonly body: unknown;
    readonly path: unknown;
    readonly accepted: boolean;
    /** The shell's answer where it differs: it refuses a path it could not open. */
    readonly shell?: boolean;
  }[];
  readonly lengths: readonly {
    readonly field: 'title' | 'body' | 'path';
    readonly unit: string;
    readonly times: number;
    readonly accepted: boolean;
  }[];
  readonly badges: readonly {
    readonly count: unknown;
    readonly webapp: boolean;
    readonly shell: boolean;
  }[];
  readonly patches: readonly { readonly patch: unknown; readonly accepted: boolean }[];
}

/** The capabilities every build offers. */
const OFFERED = [
  'auth.begin-sign-in',
  'auth.take-verifier',
  'badge.set',
  'notify.show',
  'preferences.read',
  'preferences.write',
  'shell.open-external',
];

/** The capabilities only the builds that update themselves add. */
const UPDATES = ['update.check', 'update.on-ready', 'update.restart'];

/** Lets the page's pending promises run. */
const settle = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** The settings a shell answers, as the Rust `preferences` module serializes them. */
const SETTINGS = { notifications: true, badge: true, closeToTray: true, launchAtLogin: false };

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
  answers: './webapp/src/app/core/desktop/utils/desktop-answers/desktop-answers.util.ts',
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
const { desktopNotificationOf, desktopPreferencesPatchOf, isBadgeCount } = (await import(
  port.answers
)) as {
  desktopNotificationOf: (notification: unknown) => unknown;
  desktopPreferencesPatchOf: (patch: unknown) => unknown;
  isBadgeCount: (count: unknown) => boolean;
};
const argumentCases = JSON.parse(
  await readFile(new URL('desktop-arguments.json', import.meta.url), 'utf8'),
) as ArgumentCases;

const CHALLENGE = 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM';
const VERIFIER = 'dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk';
const STATE = 'c3RhdGUtb2YtdGhlLWF0dGVtcHQtaW4tcHJvZ3Jlc3M';

test('the copied port is the pinned commit of the web application, byte for byte', async () => {
  const source = JSON.parse(await readFile(new URL('source.json', webapp), 'utf8')) as Source;
  assert.equal(source.repository, 'Cadenway/cadenway-webapp');
  assert.match(source.commit, /^[0-9a-f]{40}$/);
  const paths = Object.keys(source.files);
  assert.ok(paths.length >= 9);
  for (const path of paths) {
    // The repository stores text with LF (.gitattributes); Git hashes what it stores.
    const content = (await readFile(new URL(path, webapp), 'utf8')).replaceAll('\r\n', '\n');
    const bytes = Buffer.from(content, 'utf8');
    const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
    assert.equal(blob, source.files[path], path);
  }
});

test('a build without an updater offers no update capability', async () => {
  const page = await loadPage();
  assert.equal(DESKTOP_GLOBAL, 'cadenwayDesktop');
  const bridge = detectDesktopBridge(page.window);
  assert.equal(bridge.isDesktop, true);
  assert.equal(bridge.version, VERSION);
  // Each capability offered is one the web application knows, backed by its method; the shell
  // lists no other.
  const known = Object.keys(DESKTOP_CAPABILITY_METHODS);
  assert.ok(OFFERED.every((capability) => known.includes(capability)));
  assert.deepEqual([...bridge.capabilities].sort(), OFFERED);
  const listed = (page.window['cadenwayDesktop'] as { capabilities: readonly string[] })
    .capabilities;
  assert.deepEqual([...listed].sort(), OFFERED);
  for (const capability of ['update.on-ready', 'update.restart', 'update.check']) {
    assert.equal(bridge.supports(capability as never), false, capability);
  }
  // The port's update methods then reject or listen to nothing, and never reach the shell.
  await assert.rejects(bridge.checkForUpdates());
  assert.equal(typeof bridge.onUpdateReady(() => undefined), 'function');
  await assert.rejects(bridge.restartToUpdate());
  assert.equal(page.calls.length, 0);
});

test('a build that updates itself offers the three update capabilities the port knows', async () => {
  const page = await loadPage({ updates: true });
  const bridge = detectDesktopBridge(page.window);
  const known = Object.keys(DESKTOP_CAPABILITY_METHODS);
  const offered = [...OFFERED, ...UPDATES].sort();
  assert.ok(offered.every((capability) => known.includes(capability)));
  assert.deepEqual([...bridge.capabilities].sort(), offered);
  for (const capability of UPDATES) {
    assert.equal(bridge.supports(capability as never), true, capability);
  }
  assert.equal(page.calls.length, 0);
});

test('onUpdateReady reaches the port listener once per ready update, late listeners included', async () => {
  const waits: { seen: unknown; resolve: (answer: unknown) => void }[] = [];
  const page = await loadPage({
    updates: true,
    respond: (command, args) =>
      command === 'await_update'
        ? new Promise((resolve) => waits.push({ seen: args?.['seen'], resolve }))
        : undefined,
  });
  const bridge = detectDesktopBridge(page.window);
  const heard: string[] = [];
  const stop = bridge.onUpdateReady(({ version }) => heard.push(version));
  assert.equal(typeof stop, 'function');
  await settle();
  waits[0]?.resolve({ version: '1.4.0' });
  await settle();
  assert.deepEqual(heard, ['1.4.0']);
  const late: string[] = [];
  bridge.onUpdateReady(({ version }) => late.push(version));
  await settle();
  assert.deepEqual(late, ['1.4.0']);
  // Unsubscribing through the port stops the listener; the port's relay checks the version too.
  stop();
  stop();
  waits[1]?.resolve({ version: '1.3.9' });
  await settle();
  assert.deepEqual(heard, ['1.4.0']);
  assert.deepEqual(late, ['1.4.0', '1.3.9']);
  assert.deepEqual(
    page.calls.map(({ command, args }) => [command, args?.['seen']]),
    [
      ['await_update', null],
      ['await_update', '1.4.0'],
      ['await_update', '1.3.9'],
    ],
  );
});

test('checkForUpdates and restartToUpdate reach the shell through the port', async () => {
  const checks: unknown[] = ['ready', 'later'];
  const page = await loadPage({
    updates: true,
    respond: (command) => {
      if (command === 'check_for_updates') {
        const answer = checks.shift();
        if (answer === undefined) throw { reason: 'unavailable' };
        return answer;
      }
      if (command === 'restart_to_update' && checks.length === 0) throw { reason: 'refused' };
      return undefined;
    },
  });
  const bridge = detectDesktopBridge(page.window);
  await bridge.restartToUpdate();
  assert.equal(await bridge.checkForUpdates(), 'ready');
  assert.equal(await bridge.checkForUpdates(), 'unavailable');
  // A refusal of the shell reads as unavailable; a refused restart rejects.
  assert.equal(await bridge.checkForUpdates(), 'unavailable');
  await assert.rejects(bridge.restartToUpdate());
  assert.deepEqual(
    page.calls.map(({ command, args }) => [command, args]),
    [
      ['restart_to_update', { token: TOKEN }],
      ['check_for_updates', { token: TOKEN }],
      ['check_for_updates', { token: TOKEN }],
      ['check_for_updates', { token: TOKEN }],
      ['restart_to_update', { token: TOKEN }],
    ],
  );
});

test('the shell declares the web application its bridge needs', async () => {
  const manifest = JSON.parse(
    await readFile(new URL('../../package.json', import.meta.url), 'utf8'),
  ) as { cadenway?: Record<string, unknown> };
  // The first release of the web application with the update port (cadenway-webapp 0.4.0, which
  // ships the commit source.json pins); the Deploy workflow refuses an older one beside it.
  assert.deepEqual(manifest.cadenway, { 'requires-webapp': '0.4.0' });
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

test('notify hands the shell the notification the port checked, and only that', async () => {
  const page = await loadPage();
  const bridge = detectDesktopBridge(page.window);
  const notification = {
    title: 'Camille mentioned you',
    body: 'In CAD-482\nCan you check?',
    path: '/atelier-nord?task=CAD-482',
  };
  await bridge.notify({ ...notification, extra: 'dropped' } as typeof notification);
  await assert.rejects(bridge.notify({ ...notification, path: '//evil.example/' }));
  assert.deepEqual(page.calls, [{ command: 'notify', args: { ...notification, token: TOKEN } }]);
});

test('setBadge hands the shell a whole count and rejects what it refuses', async () => {
  const page = await loadPage({
    respond: (command, args) => {
      if (command === 'set_badge' && args?.['count'] === 100_000) throw { reason: 'refused' };
      return undefined;
    },
  });
  const bridge = detectDesktopBridge(page.window);
  await bridge.setBadge(3);
  await bridge.setBadge(0);
  await assert.rejects(bridge.setBadge(1.5));
  await assert.rejects(bridge.setBadge(100_000));
  assert.deepEqual(page.calls, [
    { command: 'set_badge', args: { count: 3, token: TOKEN } },
    { command: 'set_badge', args: { count: 0, token: TOKEN } },
    { command: 'set_badge', args: { count: 100_000, token: TOKEN } },
  ]);
});

test('getPreferences reads the settings the shell answers', async () => {
  const answers: unknown[] = [SETTINGS, { ...SETTINGS, badge: 'yes' }];
  const page = await loadPage({ respond: () => answers.shift() });
  const bridge = detectDesktopBridge(page.window);
  assert.deepEqual(await bridge.getPreferences(), SETTINGS);
  await assert.rejects(bridge.getPreferences());
  assert.deepEqual(page.calls[0], { command: 'get_preferences', args: { token: TOKEN } });
});

test('setPreferences hands the shell the change and resolves the settings it confirms', async () => {
  const page = await loadPage({
    respond: (command, args) =>
      command === 'set_preferences' ? { ...SETTINGS, ...(args?.['patch'] as object) } : undefined,
  });
  const bridge = detectDesktopBridge(page.window);
  const settings = await bridge.setPreferences({ closeToTray: false, launchAtLogin: true });
  assert.deepEqual(settings, { ...SETTINGS, closeToTray: false, launchAtLogin: true });
  await assert.rejects(bridge.setPreferences({}));
  await assert.rejects(bridge.setPreferences({ unknown: true } as never));
  assert.deepEqual(page.calls, [
    {
      command: 'set_preferences',
      args: { patch: { closeToTray: false, launchAtLogin: true }, token: TOKEN },
    },
  ]);
});

test('the shell checks notifications as the web application does', () => {
  assert.ok(argumentCases.notifications.length >= 20);
  for (const { title, body, path, accepted, shell } of argumentCases.notifications) {
    const checked = desktopNotificationOf({ title, body, path });
    assert.equal(checked !== null, accepted, JSON.stringify({ title, body, path }));
    // The shell also refuses a path whose dot segments leave the locale; never the reverse.
    assert.ok(accepted || shell !== true, JSON.stringify(path));
  }
  assert.ok(argumentCases.lengths.length >= 6);
  for (const { field, unit, times, accepted } of argumentCases.lengths) {
    const notification: Record<string, string> = {
      title: 'Mention',
      body: '',
      path: '/atelier-nord',
    };
    notification[field] = unit.repeat(times);
    assert.equal(desktopNotificationOf(notification) !== null, accepted, `${unit} x ${times}`);
  }
});

test('the shell takes the badge counts the web application sends, up to its bound', () => {
  assert.ok(argumentCases.badges.length >= 10);
  for (const { count, webapp: expected, shell } of argumentCases.badges) {
    assert.equal(isBadgeCount(count), expected, JSON.stringify(count));
    // The shell's bound is lower: it refuses only counts the port takes, never the reverse.
    assert.ok(!shell || expected, JSON.stringify(count));
  }
});

test('the shell checks changes of settings as the web application does', () => {
  assert.ok(argumentCases.patches.length >= 15);
  for (const { patch, accepted } of argumentCases.patches) {
    assert.equal(desktopPreferencesPatchOf(patch) !== null, accepted, JSON.stringify(patch));
  }
});
