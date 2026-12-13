// The command palette script the global shortcut evaluates, run as the shell embeds it (compiled,
// configuration in place) in a sandboxed page whose address the test chooses.

import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { createContext, runInContext } from 'node:vm';

import { APP_ORIGIN } from './testing/sandbox.ts';

/** The compiled script, as the shell embeds it. */
const SCRIPT_URL = new URL('../dist/command-palette.js', import.meta.url);

/** The placeholder the shell replaces with the script's configuration (src-tauri/src/shortcut.rs). */
const PLACEHOLDER = '__CADENWAY_PALETTE_CONFIG__';

/** The page the script runs in. */
interface PageOptions {
  readonly origin?: string;
  readonly protocol?: string;
  readonly framed?: boolean;
  readonly platform?: string;
}

/** A key event as the page's document receives it. */
interface Dispatched {
  readonly type: string;
  readonly [field: string]: unknown;
}

/** Runs the script in a page and returns the events it sent to the document. */
async function press(options: PageOptions = {}): Promise<Dispatched[]> {
  const source = await readFile(SCRIPT_URL, 'utf8');
  const config = { origin: APP_ORIGIN, protocol: 'https:' };
  const script = source.replace(PLACEHOLDER, JSON.stringify(config));
  const dispatched: Dispatched[] = [];
  class KeyboardEvent {
    readonly type: string;
    readonly init: Record<string, unknown>;
    constructor(type: string, init: Record<string, unknown>) {
      this.type = type;
      this.init = init;
    }
  }
  const window: Record<string, unknown> = {
    location: { origin: options.origin ?? APP_ORIGIN, protocol: options.protocol ?? 'https:' },
    navigator: { platform: options.platform ?? 'Win32' },
    document: {
      dispatchEvent: (event: KeyboardEvent): boolean => {
        dispatched.push({ type: event.type, ...event.init });
        return true;
      },
    },
    KeyboardEvent,
  };
  window['window'] = window;
  window['self'] = window;
  window['top'] = options.framed === true ? {} : window;
  runInContext(script, createContext(window));
  return dispatched;
}

test('sends the palette mod+k to the document of the application', async () => {
  const keys = { type: 'keydown', key: 'k', code: 'KeyK', bubbles: true, cancelable: true };
  assert.deepEqual(await press(), [{ ...keys, ctrlKey: true, metaKey: false }]);
  assert.deepEqual(await press({ platform: 'MacIntel' }), [
    { ...keys, ctrlKey: false, metaKey: true },
  ]);
});

test('sends nothing once the page left the application origin or its protocol', async () => {
  for (const [origin, protocol] of [
    ['https://checkout.stripe.com', 'https:'],
    ['tauri://localhost', 'tauri:'],
    ['http://tauri.localhost', 'http:'],
    ['http://app.staging.cadenway.com', 'http:'],
    ['https://app.cadenway.com', 'https:'],
    ['null', 'about:'],
    // A blob: page created by the application has its origin but not its protocol.
    [APP_ORIGIN, 'blob:'],
  ] as const) {
    assert.deepEqual(await press({ origin, protocol }), [], `${origin} ${protocol}`);
  }
});

test('sends nothing from a frame', async () => {
  assert.deepEqual(await press({ framed: true }), []);
});

test('the compiled script holds one configuration placeholder', async () => {
  const source = await readFile(SCRIPT_URL, 'utf8');
  assert.equal(source.split(PLACEHOLDER).length - 1, 1);
});
