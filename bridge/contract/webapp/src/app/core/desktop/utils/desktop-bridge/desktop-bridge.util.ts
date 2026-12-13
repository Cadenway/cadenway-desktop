import {
  DESKTOP_CAPABILITY_METHODS,
  DESKTOP_GLOBAL,
  DESKTOP_VERSION_PATTERN,
} from '../../constants/desktop-capabilities/desktop-capabilities.constants';
import type {
  DesktopBridge,
  DesktopSignInStart,
} from '../../models/desktop-bridge/desktop-bridge.interface';
import type { DesktopCapability } from '../../models/desktop-bridge/desktop-capability.type';
import type { DesktopNotification } from '../../models/desktop-notification/desktop-notification.interface';
import type { DesktopPreferences } from '../../models/desktop-preferences/desktop-preferences.interface';
import type {
  DesktopUpdate,
  DesktopUpdateCheck,
} from '../../models/desktop-update/desktop-update.interface';
import {
  desktopNotificationOf,
  desktopPreferencesOf,
  desktopPreferencesPatchOf,
  desktopUpdateCheckOf,
  desktopUpdateVersionOf,
  isBadgeCount,
  readProperty,
} from '../desktop-answers/desktop-answers.util';
import { externalUrlOf } from '../external-url/external-url.util';

/**
 * Type ShellMethod
 *
 * @description
 * A function the shell exposed, called with the shell's global as `this`.
 *
 * @type {(...args: unknown[]) => unknown}
 */
type ShellMethod = (...args: unknown[]) => unknown;

/**
 * Function unsupported
 *
 * @description
 * The rejection of a method whose capability the shell does not offer.
 *
 * @param {DesktopCapability} capability - The missing capability.
 * @returns {Promise<never>} A rejected promise.
 */
function unsupported(capability: DesktopCapability): Promise<never> {
  return Promise.reject(new Error(`The desktop shell does not offer ${capability}.`));
}

/**
 * Function refusedAddress
 *
 * @description
 * The rejection of an address that may not leave the application.
 *
 * @returns {Promise<never>} A rejected promise.
 */
function refusedAddress(): Promise<never> {
  return Promise.reject(new Error('This address cannot be opened outside the application.'));
}

/**
 * Function refused
 *
 * @description
 * The rejection of an argument that may not reach the shell, or of a malformed answer.
 *
 * @param {string} message - What was refused.
 * @returns {Error} The error.
 */
function refused(message: string): Error {
  return new Error(message);
}

/**
 * Function listenNowhere
 *
 * @description
 * The unsubscribe function of a listener that never receives anything.
 */
function listenNowhere(): void {
  // Nothing was subscribed.
}

/**
 * Function shellUpdateListener
 *
 * @description
 * Hands a listener to the shell's `onUpdateReady`. The shell only sees a wrapper that checks each
 * version and stops passing anything once unsubscribed. The returned function unsubscribes once,
 * whatever the number of calls, and swallows a throwing shell unsubscribe; a shell that throws
 * or answers anything but a function leaves nothing subscribed.
 *
 * @param {object} shell - The shell's global, the `this` of the call.
 * @param {ShellMethod} method - The shell's `onUpdateReady`.
 * @param {(update: DesktopUpdate) => void} listener - The application's listener.
 * @returns {() => void} The unsubscribe function.
 */
function shellUpdateListener(
  shell: object,
  method: ShellMethod,
  listener: (update: DesktopUpdate) => void,
): () => void {
  let active: boolean = true;
  const relay: (update: unknown) => void = (update: unknown): void => {
    if (!active) return;
    const version: string | null = desktopUpdateVersionOf(update);
    if (version !== null) listener({ version });
  };
  let stop: unknown;
  try {
    stop = method.call(shell, relay);
  } catch {
    stop = undefined;
  }
  return (): void => {
    if (!active) return;
    active = false;
    if (typeof stop !== 'function') return;
    try {
      (stop as () => unknown).call(undefined);
    } catch {
      // The shell's failure to unsubscribe changes nothing: the relay passes nothing more.
    }
  };
}

/**
 * Function callShell
 *
 * @description
 * Calls a shell function on the next microtask, so a synchronous throw becomes a rejection.
 *
 * @param {object} shell - The shell's global, the `this` of the call.
 * @param {ShellMethod} method - The function.
 * @param {...unknown[]} args - Its arguments.
 * @returns {Promise<unknown>} What the function returned, awaited.
 */
async function callShell(shell: object, method: ShellMethod, ...args: unknown[]): Promise<unknown> {
  await Promise.resolve();
  return method.apply(shell, args);
}

/**
 * Function browserBridge
 *
 * @description
 * The port in a browser: no capability, `takeVerifier` resolves null, `onUpdateReady` listens to
 * nothing, `openExternal` opens an allowed address in a new tab without opener or referrer, and
 * every other method rejects.
 *
 * @param {Window | null} view - The window that opens new tabs, or null without one.
 * @returns {DesktopBridge} The browser port.
 */
export function browserBridge(view: Window | null): DesktopBridge {
  return Object.freeze({
    isDesktop: false,
    version: null,
    capabilities: new Set<string>(),
    supports: (): boolean => false,
    beginSignIn: (): Promise<DesktopSignInStart> => unsupported('auth.begin-sign-in'),
    takeVerifier: (): Promise<string | null> => Promise.resolve(null),
    openExternal: (url: string): Promise<void> => {
      const allowed: string | null = externalUrlOf(url);
      if (allowed === null) return refusedAddress();
      view?.open(allowed, '_blank', 'noopener,noreferrer');
      return Promise.resolve();
    },
    notify: (): Promise<void> => unsupported('notify.show'),
    setBadge: (): Promise<void> => unsupported('badge.set'),
    getPreferences: (): Promise<DesktopPreferences> => unsupported('preferences.read'),
    setPreferences: (): Promise<DesktopPreferences> => unsupported('preferences.write'),
    onUpdateReady: (): (() => void) => listenNowhere,
    restartToUpdate: (): Promise<void> => unsupported('update.restart'),
    checkForUpdates: (): Promise<DesktopUpdateCheck> => unsupported('update.check'),
  });
}

/**
 * Function desktopBridgeOf
 *
 * @description
 * Reads the global a desktop shell exposed: an object whose `version` is `major.minor.patch` and
 * whose `capabilities` is an array of strings. Anything else is no bridge. A capability counts
 * when this version knows it and its method is a function, captured once, so later changes to the
 * global change nothing; unknown names are ignored. The returned port never hands the global out,
 * checks what it passes to each method and what each answers, and never calls anything but the
 * methods of `DESKTOP_CAPABILITY_METHODS`.
 *
 * @param {unknown} candidate - The value of `window.cadenwayDesktop`.
 * @returns {DesktopBridge | null} The port, or null when the value is not a well-formed bridge.
 */
export function desktopBridgeOf(candidate: unknown): DesktopBridge | null {
  if (typeof candidate !== 'object' || candidate === null) return null;
  const shell: object = candidate;
  const version: unknown = readProperty(shell, 'version');
  const listed: unknown = readProperty(shell, 'capabilities');
  if (typeof version !== 'string' || !DESKTOP_VERSION_PATTERN.test(version)) return null;
  if (!Array.isArray(listed) || !listed.every((name: unknown) => typeof name === 'string')) {
    return null;
  }
  const methods: Map<DesktopCapability, ShellMethod> = new Map<DesktopCapability, ShellMethod>();
  for (const [capability, name] of Object.entries(DESKTOP_CAPABILITY_METHODS) as [
    DesktopCapability,
    string,
  ][]) {
    const method: unknown = readProperty(shell, name);
    if (listed.includes(capability) && typeof method === 'function') {
      methods.set(capability, method as ShellMethod);
    }
  }
  const call: (capability: DesktopCapability, ...args: unknown[]) => Promise<unknown> = (
    capability: DesktopCapability,
    ...args: unknown[]
  ): Promise<unknown> => {
    const method: ShellMethod | undefined = methods.get(capability);
    return method === undefined ? unsupported(capability) : callShell(shell, method, ...args);
  };
  return Object.freeze({
    isDesktop: true,
    version,
    capabilities: new Set<string>(methods.keys()),
    supports: (capability: DesktopCapability): boolean => methods.has(capability),
    beginSignIn: async (): Promise<DesktopSignInStart> => {
      const answer: unknown = await call('auth.begin-sign-in');
      const codeChallenge: unknown =
        typeof answer === 'object' && answer !== null
          ? readProperty(answer, 'codeChallenge')
          : undefined;
      const state: unknown =
        typeof answer === 'object' && answer !== null ? readProperty(answer, 'state') : undefined;
      if (typeof codeChallenge !== 'string' || typeof state !== 'string') {
        throw new Error('The desktop shell did not start the sign-in.');
      }
      return { codeChallenge, state };
    },
    takeVerifier: async (): Promise<string | null> => {
      if (!methods.has('auth.take-verifier')) return null;
      try {
        const verifier: unknown = await call('auth.take-verifier');
        return typeof verifier === 'string' ? verifier : null;
      } catch {
        return null;
      }
    },
    openExternal: async (url: string): Promise<void> => {
      const allowed: string | null = externalUrlOf(url);
      if (allowed === null) return refusedAddress();
      await call('shell.open-external', allowed);
      return undefined;
    },
    notify: async (notification: DesktopNotification): Promise<void> => {
      if (!methods.has('notify.show')) return unsupported('notify.show');
      const checked: DesktopNotification | null = desktopNotificationOf(notification);
      if (checked === null) throw refused('This notification cannot be shown.');
      await call('notify.show', checked);
      return undefined;
    },
    setBadge: async (count: number): Promise<void> => {
      if (!methods.has('badge.set')) return unsupported('badge.set');
      if (!isBadgeCount(count)) throw refused('The badge only shows a whole count.');
      await call('badge.set', count);
      return undefined;
    },
    getPreferences: async (): Promise<DesktopPreferences> => {
      const preferences: DesktopPreferences | null = desktopPreferencesOf(
        await call('preferences.read'),
      );
      if (preferences === null) throw refused('The desktop shell did not read its settings.');
      return preferences;
    },
    setPreferences: async (patch: Partial<DesktopPreferences>): Promise<DesktopPreferences> => {
      if (!methods.has('preferences.write')) return unsupported('preferences.write');
      const change: Partial<DesktopPreferences> | null = desktopPreferencesPatchOf(patch);
      if (change === null) throw refused('This change of settings cannot be sent.');
      const preferences: DesktopPreferences | null = desktopPreferencesOf(
        await call('preferences.write', change),
      );
      if (preferences === null) throw refused('The desktop shell did not confirm its settings.');
      return preferences;
    },
    onUpdateReady: (listener: (update: DesktopUpdate) => void): (() => void) => {
      const method: ShellMethod | undefined = methods.get('update.on-ready');
      return method === undefined ? listenNowhere : shellUpdateListener(shell, method, listener);
    },
    restartToUpdate: async (): Promise<void> => {
      await call('update.restart');
      return undefined;
    },
    checkForUpdates: async (): Promise<DesktopUpdateCheck> => {
      if (!methods.has('update.check')) return unsupported('update.check');
      try {
        return desktopUpdateCheckOf(await call('update.check'));
      } catch {
        return 'unavailable';
      }
    },
  });
}

/**
 * Function detectDesktopBridge
 *
 * @description
 * The port of a window: the desktop shell's when `window.cadenwayDesktop` is a well-formed
 * bridge, else the browser's. A global that cannot be read counts as absent.
 *
 * @param {Window | null} view - The window, or null without one.
 * @returns {DesktopBridge} The port.
 */
export function detectDesktopBridge(view: Window | null): DesktopBridge {
  const candidate: unknown = view === null ? undefined : readProperty(view, DESKTOP_GLOBAL);
  return desktopBridgeOf(candidate) ?? browserBridge(view);
}
