// Runs the compiled init script (bridge/dist, from `pnpm build:bridge`) in a fresh V8 context
// that stands for a page of the window: its origin, whether it is the top frame, and Tauri's
// internals with an `invoke` that records each call and answers what the test says. No browser
// and no shell start; the script under test is the very file the shell embeds.

import { readFile } from 'node:fs/promises';
import { createContext, runInContext } from 'node:vm';

/** The application origin the tests give the script, as the staging build would. */
export const APP_ORIGIN = 'https://app.staging.cadenway.com';

/** The shell version the tests give the script. */
export const VERSION = '1.2.3';

/** The bridge token the tests give the script, as the shell draws one at each launch. */
export const TOKEN = 'dG9rZW4tb2YtdGhpcy1sYXVuY2gtb2YtdGhlLXNoZWxs';

/** The placeholder the shell replaces with the script's configuration (src-tauri/src/bridge.rs). */
export const CONFIG_PLACEHOLDER = '__CADENWAY_DESKTOP_CONFIG__';

/** The compiled script, as the shell embeds it. */
export const SCRIPT_URL = new URL('../../dist/cadenway-desktop.js', import.meta.url);

/** One call the script made to Tauri's `invoke`. */
export interface InvokeCall {
  readonly command: string;
  readonly args: Record<string, unknown> | undefined;
}

/** How the shell answers a command: a value, or a rejection when it throws. */
export type Respond = (command: string, args: Record<string, unknown> | undefined) => unknown;

/** The page a test builds. */
export interface PageOptions {
  /** The page's `location.origin`; the application origin by default. */
  readonly origin?: string;
  /** Whether the page is a frame of another document. */
  readonly framed?: boolean;
  /** Whether Tauri defined its internals before the script. */
  readonly internals?: boolean;
  /** The shell's answers; each command resolves undefined by default. */
  readonly respond?: Respond;
  /** The launch's bridge token, or null for a configuration without one; `TOKEN` by default. */
  readonly token?: string | null;
  /** Whether the shell updates itself, as the release workflow's builds do; false by default. */
  readonly updates?: boolean;
}

/** A page after the script ran. */
export interface Page {
  /** The page's global object, where the script defines `cadenwayDesktop`. */
  readonly window: Record<string, unknown>;
  /** Tauri's internals as the page sees them. */
  readonly internals: { invoke: (command: string, args?: Record<string, unknown>) => unknown };
  /** Every call to `invoke`, in order. */
  readonly calls: InvokeCall[];
  /** Runs a later script of the page, in the page's realm. */
  readonly run: (code: string) => unknown;
}

/** The compiled script with its configuration in place, as the shell builds it. */
export async function bridgeScript(
  version: string = VERSION,
  origin: string = APP_ORIGIN,
  token: string | null = TOKEN,
  updates = false,
) {
  const source = await readFile(SCRIPT_URL, 'utf8');
  const config =
    token === null ? { version, origin, updates } : { version, origin, updates, token };
  return source.replace(CONFIG_PLACEHOLDER, JSON.stringify(config));
}

/** Runs the script in a new page and returns that page. */
export async function loadPage(options: PageOptions = {}): Promise<Page> {
  const calls: InvokeCall[] = [];
  const respond: Respond = options.respond ?? ((): undefined => undefined);
  const internals = {
    invoke: async (command: string, args?: Record<string, unknown>): Promise<unknown> => {
      // Copied into this realm as the IPC serializes them, so tests compare plain objects with
      // the page's arguments, nested ones included.
      calls.push({
        command,
        args: args === undefined ? undefined : JSON.parse(JSON.stringify(args)),
      });
      return respond(command, args);
    },
  };
  const window: Record<string, unknown> = { location: { origin: options.origin ?? APP_ORIGIN } };
  window['window'] = window;
  window['self'] = window;
  window['top'] = options.framed === true ? {} : window;
  if (options.internals !== false) window['__TAURI_INTERNALS__'] = internals;
  const script = await bridgeScript(
    VERSION,
    APP_ORIGIN,
    options.token === undefined ? TOKEN : options.token,
    options.updates === true,
  );
  const context = createContext(window);
  runInContext(script, context);
  return { window, internals, calls, run: (code) => runInContext(code, context) };
}
