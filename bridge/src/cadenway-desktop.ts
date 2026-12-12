/**
 * The init script of the main window: it defines `window.cadenwayDesktop`, the shell's side of the
 * web application's `DesktopBridge` port (cadenway-webapp, `src/app/core/desktop`, version 1).
 *
 * The shell compiles this file (`pnpm build:bridge`) and runs it before any script of each page
 * the window loads (src-tauri/src/bridge.rs), with the build's version, its application origin
 * and a token drawn at each launch in place of `__CADENWAY_DESKTOP_CONFIG__`. It installs the
 * bridge only in the top frame of that origin; the offline page, Stripe Checkout or a frame get
 * nothing. Each method calls one command of the shell through Tauri's internal `invoke`, captured
 * before the page runs, and sends the token, which only this closure keeps: a frame that reaches
 * the IPC without this script cannot call the commands. The shell checks the token, the caller's
 * window and origin again, and the remote-app capability lets that origin reach these three
 * commands and nothing else.
 *
 * The global is frozen, non-writable and non-configurable, so a later script cannot replace a
 * method. The bridge grows by additions only: a new method comes with its own capability name.
 */

/**
 * What the shell writes in place of the placeholder: its version, the application origin and the
 * launch's bridge token, which the script removes from the object once it holds it.
 */
interface BridgeConfig {
  readonly version: string;
  readonly origin: string;
  token?: string;
}

/** The part of Tauri's internals the bridge calls. */
interface TauriInternals {
  readonly invoke: (command: string, args?: Record<string, unknown>) => Promise<unknown>;
}

/** The answer of `beginSignIn`, as the port's `DesktopSignInStart`. */
interface DesktopSignInStart {
  readonly codeChallenge: string;
  readonly state: string;
}

/** The global this script defines, as the web application reads it. */
interface CadenwayDesktop {
  readonly version: string;
  readonly capabilities: readonly string[];
  readonly beginSignIn: () => Promise<DesktopSignInStart>;
  readonly takeVerifier: () => Promise<string | null>;
  readonly openExternal: (url: unknown) => Promise<void>;
}

/** The window the script runs in, with the internals Tauri defines before it. */
type BridgeWindow = Window & { readonly __TAURI_INTERNALS__?: TauriInternals };

declare const __CADENWAY_DESKTOP_CONFIG__: BridgeConfig;

((config: BridgeConfig, scope: BridgeWindow): void => {
  const token = config.token;
  delete config.token;
  // The page reads `location` before any of its own scripts, so it cannot fake it here.
  if (scope.top !== scope.self || scope.location.origin !== config.origin) return;
  const internals: TauriInternals | undefined = scope.__TAURI_INTERNALS__;
  const invoke: TauriInternals['invoke'] | undefined = internals?.invoke;
  if (internals === undefined || typeof invoke !== 'function' || typeof token !== 'string') return;
  // Captured before the page runs, like `invoke`: a script that replaces `Reflect.apply` or
  // `Function.prototype.call` later does not see the calls.
  const apply = Reflect.apply;

  /** Calls one of the shell's bridge commands with the `invoke` captured at install. */
  const call = (command: string, args: Record<string, unknown> = {}): Promise<unknown> =>
    apply(invoke, internals, [command, { ...args, token }]) as Promise<unknown>;

  /** The capabilities of this version, each backed by the method of the same row. */
  const capabilities: readonly string[] = Object.freeze([
    'auth.begin-sign-in',
    'auth.take-verifier',
    'shell.open-external',
  ]);

  const bridge: CadenwayDesktop = Object.freeze({
    version: config.version,
    capabilities,
    /** Starts a new sign-in, replacing any pending one; resolves its challenge and state. */
    beginSignIn: async (): Promise<DesktopSignInStart> => {
      const answer: unknown = await call('begin_sign_in');
      const { codeChallenge, state } = (answer ?? {}) as Partial<Record<string, unknown>>;
      if (typeof codeChallenge !== 'string' || typeof state !== 'string') {
        throw new Error('The desktop shell did not start the sign-in.');
      }
      return Object.freeze({ codeChallenge, state });
    },
    /** The verifier of the sign-in whose callback the shell accepted, once; null otherwise. */
    takeVerifier: async (): Promise<string | null> => {
      try {
        const verifier: unknown = await call('take_verifier');
        return typeof verifier === 'string' ? verifier : null;
      } catch {
        return null;
      }
    },
    /** Opens an `https:` or `mailto:` address outside; the shell checks it again. */
    openExternal: async (url: unknown): Promise<void> => {
      if (typeof url !== 'string') throw new TypeError('The address must be a string.');
      await call('open_external', { url });
    },
  });

  Object.defineProperty(scope, 'cadenwayDesktop', {
    value: bridge,
    enumerable: false,
    writable: false,
    configurable: false,
  });
})(__CADENWAY_DESKTOP_CONFIG__, window);
