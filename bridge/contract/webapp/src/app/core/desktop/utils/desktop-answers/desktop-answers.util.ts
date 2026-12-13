import {
  DESKTOP_NOTIFICATION_LIMITS,
  DESKTOP_UPDATE_CHECKS,
  DESKTOP_VERSION_PATTERN,
} from '../../constants/desktop-capabilities/desktop-capabilities.constants';
import type { DesktopNotification } from '../../models/desktop-notification/desktop-notification.interface';
import type {
  DesktopPreferenceKey,
  DesktopPreferences,
} from '../../models/desktop-preferences/desktop-preferences.interface';
import type { DesktopUpdateCheck } from '../../models/desktop-update/desktop-update.interface';

/**
 * Constant REQUIRED_PREFERENCES
 *
 * @description
 * The settings every shell that offers `preferences.read` holds.
 *
 * @type {readonly DesktopPreferenceKey[]}
 */
const REQUIRED_PREFERENCES: readonly DesktopPreferenceKey[] = [
  'notifications',
  'badge',
  'closeToTray',
];

/**
 * Constant OPTIONAL_PREFERENCES
 *
 * @description
 * The settings a shell holds only where the system allows them.
 *
 * @type {readonly DesktopPreferenceKey[]}
 */
const OPTIONAL_PREFERENCES: readonly DesktopPreferenceKey[] = ['launchAtLogin', 'globalShortcut'];

/**
 * Constant CONTROL_CHARACTERS
 *
 * @description
 * Any C0 or C1 control character, DEL included.
 *
 * @type {RegExp}
 */
const CONTROL_CHARACTERS: RegExp = /\p{Cc}/u;

/**
 * Constant BODY_CONTROL_CHARACTERS
 *
 * @description
 * A control character other than the line feed.
 *
 * @type {RegExp}
 */
const BODY_CONTROL_CHARACTERS: RegExp = /(?!\n)\p{Cc}/u;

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
export function readProperty(source: object, name: string): unknown {
  try {
    return (source as Record<string, unknown>)[name];
  } catch {
    return undefined;
  }
}

/**
 * Function desktopPreferencesOf
 *
 * @description
 * Checks the shell's settings: `notifications`, `badge` and `closeToTray` must be booleans, and
 * `launchAtLogin` and `globalShortcut`, when present, too. Unknown keys are dropped.
 *
 * @param {unknown} answer - What the shell answered.
 * @returns {DesktopPreferences | null} The settings, or null when the answer is malformed.
 */
export function desktopPreferencesOf(answer: unknown): DesktopPreferences | null {
  if (typeof answer !== 'object' || answer === null) return null;
  const preferences: Partial<Record<DesktopPreferenceKey, boolean>> = {};
  for (const key of REQUIRED_PREFERENCES) {
    const value: unknown = readProperty(answer, key);
    if (typeof value !== 'boolean') return null;
    preferences[key] = value;
  }
  for (const key of OPTIONAL_PREFERENCES) {
    const value: unknown = readProperty(answer, key);
    if (value === undefined) continue;
    if (typeof value !== 'boolean') return null;
    preferences[key] = value;
  }
  return preferences as DesktopPreferences;
}

/**
 * Function desktopPreferencesPatchOf
 *
 * @description
 * Checks a change of settings before it reaches the shell: at least one known key, each with a
 * boolean, and no other key.
 *
 * @param {unknown} patch - The change.
 * @returns {Partial<DesktopPreferences> | null} A plain copy of the change, or null when refused.
 */
export function desktopPreferencesPatchOf(patch: unknown): Partial<DesktopPreferences> | null {
  if (typeof patch !== 'object' || patch === null) return null;
  const known: ReadonlySet<string> = new Set<string>([
    ...REQUIRED_PREFERENCES,
    ...OPTIONAL_PREFERENCES,
  ]);
  const keys: string[] = Object.keys(patch);
  if (keys.length === 0 || keys.some((key: string) => !known.has(key))) return null;
  const change: Partial<Record<DesktopPreferenceKey, boolean>> = {};
  for (const key of keys as DesktopPreferenceKey[]) {
    const value: unknown = readProperty(patch, key);
    if (typeof value !== 'boolean') return null;
    change[key] = value;
  }
  return change;
}

/**
 * Function isApplicationPath
 *
 * @description
 * Whether a value is an application path a notification may open: a string of at most 2,048
 * characters that starts with a single `/` (so it carries no scheme nor host), without `\` or
 * control character.
 *
 * @param {unknown} path - The value.
 * @returns {boolean} Whether it is such a path.
 */
export function isApplicationPath(path: unknown): path is string {
  return (
    typeof path === 'string' &&
    path.length <= DESKTOP_NOTIFICATION_LIMITS.path &&
    path.startsWith('/') &&
    !path.startsWith('//') &&
    !path.includes('\\') &&
    !CONTROL_CHARACTERS.test(path)
  );
}

/**
 * Function desktopNotificationOf
 *
 * @description
 * Checks a notification before it reaches the shell: a title of 1 to 256 characters without
 * control character, a body of at most 1,024 characters whose only control character is the line
 * feed, and an application path (`isApplicationPath`).
 *
 * @param {unknown} notification - The notification.
 * @returns {DesktopNotification | null} A plain copy, or null when refused.
 */
export function desktopNotificationOf(notification: unknown): DesktopNotification | null {
  if (typeof notification !== 'object' || notification === null) return null;
  const title: unknown = readProperty(notification, 'title');
  const body: unknown = readProperty(notification, 'body');
  const path: unknown = readProperty(notification, 'path');
  if (
    typeof title !== 'string' ||
    title.length === 0 ||
    title.length > DESKTOP_NOTIFICATION_LIMITS.title ||
    CONTROL_CHARACTERS.test(title)
  ) {
    return null;
  }
  if (
    typeof body !== 'string' ||
    body.length > DESKTOP_NOTIFICATION_LIMITS.body ||
    BODY_CONTROL_CHARACTERS.test(body)
  ) {
    return null;
  }
  if (!isApplicationPath(path)) return null;
  return { title, body, path };
}

/**
 * Function isBadgeCount
 *
 * @description
 * Whether a value is a count the application icon may carry: a non-negative safe integer.
 *
 * @param {unknown} count - The value.
 * @returns {boolean} Whether it is such a count.
 */
export function isBadgeCount(count: unknown): count is number {
  return typeof count === 'number' && Number.isSafeInteger(count) && count >= 0;
}

/**
 * Function desktopUpdateVersionOf
 *
 * @description
 * The version of a ready update the shell announced, when it is `major.minor.patch`.
 *
 * @param {unknown} update - What the shell passed to the listener.
 * @returns {string | null} The version, or null when malformed.
 */
export function desktopUpdateVersionOf(update: unknown): string | null {
  if (typeof update !== 'object' || update === null) return null;
  const version: unknown = readProperty(update, 'version');
  return typeof version === 'string' && DESKTOP_VERSION_PATTERN.test(version) ? version : null;
}

/**
 * Function desktopUpdateCheckOf
 *
 * @description
 * The outcome of a check for updates; any answer but the four known ones reads as `unavailable`.
 *
 * @param {unknown} answer - What the shell answered.
 * @returns {DesktopUpdateCheck} The outcome.
 */
export function desktopUpdateCheckOf(answer: unknown): DesktopUpdateCheck {
  return typeof answer === 'string' && DESKTOP_UPDATE_CHECKS.includes(answer)
    ? (answer as DesktopUpdateCheck)
    : 'unavailable';
}
