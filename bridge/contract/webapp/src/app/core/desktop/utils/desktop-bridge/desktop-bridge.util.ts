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
 * Function readProperty
 *
 * @description
 * Reads a property of an untrusted object; a throwing getter reads as absent.
 *
 * @param {object} source - The object.
 * @param {string} name - The property name.
 * @returns {unknown} The value, or undefined.
 */
function readProperty(source: object, name: string): unknown {
  try {
    return (source as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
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
 * The port in a browser: no capability, `beginSignIn` rejects, `takeVerifier` resolves null, and
 * `openExternal` opens an allowed address in a new tab without opener or referrer.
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
 * checks what each method answers and never calls anything but the three known methods.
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
