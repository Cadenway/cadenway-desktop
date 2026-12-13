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
  'notify.show': 'notify',
  'badge.set': 'setBadge',
  'preferences.read': 'getPreferences',
  'preferences.write': 'setPreferences',
  'update.on-ready': 'onUpdateReady',
  'update.restart': 'restartToUpdate',
  'update.check': 'checkForUpdates',
};

/**
 * Constant DESKTOP_NOTIFICATION_LIMITS
 *
 * @description
 * The longest title, body and application path a system notification may carry, in characters.
 *
 * @type {Readonly<{ title: number; body: number; path: number }>}
 */
export const DESKTOP_NOTIFICATION_LIMITS: Readonly<{ title: number; body: number; path: number }> =
  { title: 256, body: 1_024, path: 2_048 };

/**
 * Constant DESKTOP_UPDATE_CHECKS
 *
 * @description
 * The answers of `checkForUpdates` the application knows; any other reads as `unavailable`.
 *
 * @type {readonly string[]}
 */
export const DESKTOP_UPDATE_CHECKS: readonly string[] = [
  'up-to-date',
  'downloading',
  'ready',
  'unavailable',
];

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
