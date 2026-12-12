import type { DesktopCapability } from '../../models/desktop-bridge/desktop-capability.type';

/**
 * Constant DESKTOP_CAPABILITY_METHODS
 *
 * @description
 * The bridge method each capability this version knows backs. A capability counts only when the
 * shell lists it and its method is a function.
 *
 * @type {Readonly<Record<DesktopCapability, string>>}
 */
export const DESKTOP_CAPABILITY_METHODS: Readonly<Record<DesktopCapability, string>> = {
  'auth.begin-sign-in': 'beginSignIn',
  'auth.take-verifier': 'takeVerifier',
  'shell.open-external': 'openExternal',
};

/**
 * Constant DESKTOP_VERSION_PATTERN
 *
 * @description
 * The shape of `window.cadenwayDesktop.version`: three dot-separated whole numbers.
 *
 * @type {RegExp}
 */
export const DESKTOP_VERSION_PATTERN: RegExp = /^\d+\.\d+\.\d+$/u;

/**
 * Constant DESKTOP_GLOBAL
 *
 * @description
 * The name of the global the desktop shell defines on the window before the application starts.
 *
 * @type {string}
 */
export const DESKTOP_GLOBAL: string = 'cadenwayDesktop';
