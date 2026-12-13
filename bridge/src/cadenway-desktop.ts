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
 * window and origin again, and the remote-app capabilities let that origin reach these commands
 * and nothing else.
 *
 * The methods pass only the fields the contract names, as plain data, and answer frozen copies of
 * what the shell returns once its shape is checked; the shell checks every argument again with
 * the web application's own limits.
 *
 * The update capabilities (`update.on-ready`, `update.restart`, `update.check`) and their methods
 * exist only when the shell says it updates itself (`updates`, the release workflow's builds).
 * `onUpdateReady` listens through `await_update`, which the shell answers once an update other
 * than the last one announced is ready, at once when one already is, or with `null` at its
 * deadline: each listener hears of each ready version once, a listener added after the
 * announcement included, and only a `major.minor.patch` version is passed on. The script waits
 * only while a listener is subscribed, one call at a time.
 *
 * The global is frozen, non-writable and non-configurable, so a later script cannot replace a
 * method. The bridge grows by additions only: a new method comes with its own capability name.
 */

/**
 * What the shell writes in place of the placeholder: its version, the application origin, whether
 * it updates itself and the launch's bridge token, which the script removes from the object once
 * it holds it.
 */
interface BridgeConfig {
  readonly version: string;
  readonly origin: string;
  readonly updates?: boolean;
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

/** The settings of the shell, as the port's `DesktopPreferences`. */
interface DesktopPreferences {
  readonly notifications: boolean;
  readonly badge: boolean;
  readonly closeToTray: boolean;
  readonly launchAtLogin?: boolean;
  readonly globalShortcut?: boolean;
}

/** The global this script defines, as the web application reads it. */
interface CadenwayDesktop {
  readonly version: string;
  readonly capabilities: readonly string[];
  readonly beginSignIn: () => Promise<DesktopSignInStart>;
  readonly takeVerifier: () => Promise<string | null>;
  readonly openExternal: (url: unknown) => Promise<void>;
  readonly notify: (notification: unknown) => Promise<void>;
  readonly setBadge: (count: unknown) => Promise<void>;
  readonly getPreferences: () => Promise<DesktopPreferences>;
  readonly setPreferences: (patch: unknown) => Promise<DesktopPreferences>;
  readonly onUpdateReady?: (listener: unknown) => () => void;
  readonly restartToUpdate?: () => Promise<void>;
  readonly checkForUpdates?: () => Promise<DesktopUpdateCheck>;
}

/** A downloaded update, as the port's `DesktopUpdate`. */
interface DesktopUpdate {
  readonly version: string;
}

/** The outcome of a check for updates, as the port's `DesktopUpdateCheck`. */
type DesktopUpdateCheck = 'up-to-date' | 'downloading' | 'ready' | 'unavailable';

/** A listener of `onUpdateReady` and the last version it heard of. */
interface UpdateListener {
  readonly listener: (update: DesktopUpdate) => unknown;
  active: boolean;
  heard: string | null;
}

/** The settings every answer carries, then those the shell may leave out. */
const REQUIRED_SETTINGS = ['notifications', 'badge', 'closeToTray'] as const;
const OPTIONAL_SETTINGS = ['launchAtLogin', 'globalShortcut'] as const;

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
  const { entries, freeze, fromEntries } = Object;
  const exec = RegExp.prototype.exec;
  // In the closure, out of the page's reach: a classic script's top-level constants are globals.
  /** The answers of `check_for_updates` the port knows; any other reads as `unavailable`. */
  const UPDATE_CHECKS: readonly DesktopUpdateCheck[] = freeze([
    'up-to-date',
    'downloading',
    'ready',
    'unavailable',
  ]);
  /** A version as the port reads it, and the longest the script passes on. */
  const RELEASE_VERSION = /^\d+\.\d+\.\d+$/u;
  const VERSION_LENGTH = 32;

  /** Calls one of the shell's bridge commands with the `invoke` captured at install. */
  const call = (command: string, args: Record<string, unknown> = {}): Promise<unknown> =>
    apply(invoke, internals, [command, { ...args, token }]) as Promise<unknown>;

  /** Reads one field of a value the page gave, or undefined for anything but an object. */
  const field = (value: unknown, name: string): unknown =>
    typeof value === 'object' && value !== null
      ? (value as Partial<Record<string, unknown>>)[name]
      : undefined;

  /** A frozen copy of the settings the shell answered, or an error when one is not a boolean. */
  const settingsOf = (answer: unknown): DesktopPreferences => {
    const settings: Record<string, boolean> = {};
    for (const name of [...REQUIRED_SETTINGS, ...OPTIONAL_SETTINGS]) {
      const value = field(answer, name);
      const optional = (OPTIONAL_SETTINGS as readonly string[]).includes(name);
      if (typeof value === 'boolean') settings[name] = value;
      else if (!optional || value !== undefined) {
        throw new Error('The desktop shell did not answer its settings.');
      }
    }
    return freeze(settings) as unknown as DesktopPreferences;
  };

  /** The version of a ready update the shell announced, when it is `major.minor.patch`. */
  const versionOf = (answer: unknown): string | null => {
    const version = field(answer, 'version');
    return typeof version === 'string' &&
      version.length <= VERSION_LENGTH &&
      apply(exec, RELEASE_VERSION, [version]) !== null
      ? version
      : null;
  };

  /** The listeners of `onUpdateReady`, the version last announced and whether a wait runs. */
  const listeners: UpdateListener[] = [];
  let announced: string | null = null;
  let waiting = false;

  /** Drops an unsubscribed listener; written without the page's `Array.prototype`. */
  const remove = (entry: UpdateListener): void => {
    let kept = 0;
    for (let index = 0; index < listeners.length; index += 1) {
      const other = listeners[index];
      if (other !== undefined && other !== entry) {
        listeners[kept] = other;
        kept += 1;
      }
    }
    listeners.length = kept;
  };

  /** Tells a listener about the version announced, once. */
  const tell = (entry: UpdateListener): void => {
    if (!entry.active || announced === null || entry.heard === announced) return;
    entry.heard = announced;
    try {
      apply(entry.listener, undefined, [freeze({ version: announced })]);
    } catch {
      // A listener's own failure stays its own.
    }
  };

  /**
   * Waits for each update the shell announces while someone listens. The shell answers `null` when
   * nothing new is ready before its deadline, and the script then asks again only if a listener is
   * left; it stops when the shell refuses or answers out of shape.
   */
  const waitForUpdates = async (): Promise<void> => {
    waiting = true;
    while (listeners.length > 0) {
      let answer: unknown;
      try {
        answer = await call('await_update', { seen: announced });
      } catch {
        break;
      }
      if (answer === null) continue;
      const version = versionOf(answer);
      if (version === null || version === announced) break;
      announced = version;
      for (let index = 0; index < listeners.length; index += 1) {
        const entry = listeners[index];
        if (entry !== undefined) tell(entry);
      }
    }
    waiting = false;
  };

  /** The update methods, in the builds that update themselves. */
  const updateMethods = {
    /** Calls the listener with each update the shell downloaded; answers the unsubscribe. */
    onUpdateReady: (listener: unknown): (() => void) => {
      if (typeof listener !== 'function') throw new TypeError('The listener must be a function.');
      const entry: UpdateListener = {
        listener: listener as UpdateListener['listener'],
        active: true,
        heard: null,
      };
      listeners[listeners.length] = entry;
      // An update announced before this listener: told after this call returns.
      if (announced !== null) {
        void (async (): Promise<void> => {
          await undefined;
          tell(entry);
        })();
      }
      if (!waiting) void waitForUpdates();
      return (): void => {
        entry.active = false;
        remove(entry);
      };
    },
    /** Installs the downloaded update and restarts the shell. */
    restartToUpdate: async (): Promise<void> => {
      await call('restart_to_update');
    },
    /** Asks the shell to look for an update now. */
    checkForUpdates: async (): Promise<DesktopUpdateCheck> => {
      const answer: unknown = await call('check_for_updates');
      for (let index = 0; index < UPDATE_CHECKS.length; index += 1) {
        if (answer === UPDATE_CHECKS[index]) return answer as DesktopUpdateCheck;
      }
      return 'unavailable';
    },
  };
  const updates = config.updates === true;

  /** The capabilities of this version, each backed by the method of the same row. */
  const capabilities: readonly string[] = freeze([
    'auth.begin-sign-in',
    'auth.take-verifier',
    'shell.open-external',
    'notify.show',
    'badge.set',
    'preferences.read',
    'preferences.write',
    ...(updates ? ['update.on-ready', 'update.restart', 'update.check'] : []),
  ]);

  const bridge: CadenwayDesktop = freeze({
    version: config.version,
    capabilities,
    /** Starts a new sign-in, replacing any pending one; resolves its challenge and state. */
    beginSignIn: async (): Promise<DesktopSignInStart> => {
      const answer: unknown = await call('begin_sign_in');
      const { codeChallenge, state } = (answer ?? {}) as Partial<Record<string, unknown>>;
      if (typeof codeChallenge !== 'string' || typeof state !== 'string') {
        throw new Error('The desktop shell did not start the sign-in.');
      }
      return freeze({ codeChallenge, state });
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
    /** Shows a system notification `{ title, body, path }`; a click opens the path. */
    notify: async (notification: unknown): Promise<void> => {
      const title = field(notification, 'title');
      const body = field(notification, 'body');
      const path = field(notification, 'path');
      if (typeof title !== 'string' || typeof body !== 'string' || typeof path !== 'string') {
        throw new TypeError('A notification has a title, a body and a path, all strings.');
      }
      await call('notify', { title, body, path });
    },
    /** Puts the unread count on the application icon; 0 clears it. */
    setBadge: async (count: unknown): Promise<void> => {
      if (typeof count !== 'number') throw new TypeError('The count must be a number.');
      await call('set_badge', { count });
    },
    /** The settings in effect. */
    getPreferences: async (): Promise<DesktopPreferences> =>
      settingsOf(await call('get_preferences')),
    /** Changes some settings; resolves the settings then in effect. */
    setPreferences: async (patch: unknown): Promise<DesktopPreferences> => {
      if (typeof patch !== 'object' || patch === null || Array.isArray(patch)) {
        throw new TypeError('A change of settings is an object.');
      }
      // Own enumerable fields only, copied as plain data; the shell refuses anything unknown.
      return settingsOf(await call('set_preferences', { patch: fromEntries(entries(patch)) }));
    },
    ...(updates ? updateMethods : {}),
  });

  Object.defineProperty(scope, 'cadenwayDesktop', {
    value: bridge,
    enumerable: false,
    writable: false,
    configurable: false,
  });
})(__CADENWAY_DESKTOP_CONFIG__, window);
