import type { DesktopNotification } from '../desktop-notification/desktop-notification.interface';
import type { DesktopPreferences } from '../desktop-preferences/desktop-preferences.interface';
import type { DesktopUpdate, DesktopUpdateCheck } from '../desktop-update/desktop-update.interface';
import type { DesktopCapability } from './desktop-capability.type';

/**
 * Interface DesktopSignInStart
 *
 * @description
 * What the shell answers when it starts a sign-in through the browser: the `S256` challenge of
 * the fresh PKCE verifier it keeps in memory, and the `state` it will accept on
 * `cadenway://auth/callback`. Neither is a secret; the verifier never leaves the shell this way.
 */
export interface DesktopSignInStart {
  // #region Properties
  /**
   * Property codeChallenge
   *
   * @description
   * The base64url `S256` challenge of the verifier (43 characters), unchecked here: the caller
   * validates it before using it.
   *
   * @type {string}
   * @readonly
   */
  readonly codeChallenge: string;

  /**
   * Property state
   *
   * @description
   * The opaque value the shell expects back with the handoff code, unchecked here.
   *
   * @type {string}
   * @readonly
   */
  readonly state: string;
  // #endregion
}

/**
 * Interface DesktopBridge
 *
 * @description
 * The application's port to the desktop shell (`cadenway-desktop`), owned by this application:
 * it only grows by additions, each new method guarded by its own capability, so an older shell
 * keeps working with a newer application and the reverse. In a browser the port is a no-op
 * (`isDesktop` false, no capability). Every method resolves or rejects, never throws; a method
 * whose capability is absent rejects, except `takeVerifier`, which resolves null, and
 * `onUpdateReady`, which then listens to nothing. Arguments are checked before they reach the
 * shell and answers before they reach the application.
 */
export interface DesktopBridge {
  // #region Properties
  /**
   * Property isDesktop
   *
   * @description
   * Whether the application runs in the window of a desktop shell that exposed a well-formed
   * bridge. False in a browser and when the global is malformed.
   *
   * @type {boolean}
   * @readonly
   */
  readonly isDesktop: boolean;

  /**
   * Property version
   *
   * @description
   * The shell version (`major.minor.patch`), or null in a browser.
   *
   * @type {string | null}
   * @readonly
   */
  readonly version: string | null;

  /**
   * Property capabilities
   *
   * @description
   * The capabilities this application knows that the shell listed and backs with a function.
   * Names this version does not know are left out.
   *
   * @type {ReadonlySet<string>}
   * @readonly
   */
  readonly capabilities: ReadonlySet<string>;
  // #endregion

  // #region Methods
  /**
   * Method supports
   *
   * @description
   * Whether the shell offers a capability.
   *
   * @param {DesktopCapability} capability - The capability.
   * @returns {boolean} True when it is listed and backed by a function.
   */
  supports(capability: DesktopCapability): boolean;

  /**
   * Method beginSignIn
   *
   * @description
   * Asks the shell for a fresh verifier and state and returns their challenge and state
   * (`auth.begin-sign-in`). A new attempt replaces any pending one: the shell forgets the earlier
   * verifier and state, so a late `cadenway://auth/callback` carrying the earlier state is never
   * redeemed. Calling it and discarding the answer is how a sign-in is cancelled.
   *
   * @returns {Promise<DesktopSignInStart>} The challenge and state; rejects without the capability
   * or on a malformed answer.
   */
  beginSignIn(): Promise<DesktopSignInStart>;

  /**
   * Method takeVerifier
   *
   * @description
   * Takes the verifier of the sign-in in progress (`auth.take-verifier`): the shell gives it once,
   * then null.
   *
   * @returns {Promise<string | null>} The verifier, or null without one, without the capability or
   * on a malformed answer.
   */
  takeVerifier(): Promise<string | null>;

  /**
   * Method openExternal
   *
   * @description
   * Opens an `https:` or `mailto:` address in the person's browser or mail application
   * (`shell.open-external`; in a browser, a new tab without opener). Any other address (another
   * scheme, a relative address, one with credentials) is refused without reaching the shell.
   *
   * @param {string} url - The absolute address.
   * @returns {Promise<void>} Resolves once handed over; rejects for a refused address or without
   * the capability.
   */
  openExternal(url: string): Promise<void>;

  /**
   * Method notify
   *
   * @description
   * Shows a system notification (`notify.show`). A notification whose title, body or path breaks
   * the rules of `DesktopNotification` is refused without reaching the shell.
   *
   * @param {DesktopNotification} notification - The title, body and application path.
   * @returns {Promise<void>} Resolves once handed over; rejects for a refused notification or
   * without the capability.
   */
  notify(notification: DesktopNotification): Promise<void>;

  /**
   * Method setBadge
   *
   * @description
   * Shows a count on the application icon (`badge.set`); 0 clears it.
   *
   * @param {number} count - A non-negative safe integer.
   * @returns {Promise<void>} Resolves once handed over; rejects for any other number or without the
   * capability.
   */
  setBadge(count: number): Promise<void>;

  /**
   * Method getPreferences
   *
   * @description
   * Reads the shell's settings (`preferences.read`). The answer is checked: the three required
   * settings must be booleans, and an optional one too when present; unknown keys are dropped.
   *
   * @returns {Promise<DesktopPreferences>} The settings; rejects on a malformed answer or without
   * the capability.
   */
  getPreferences(): Promise<DesktopPreferences>;

  /**
   * Method setPreferences
   *
   * @description
   * Changes some of the shell's settings (`preferences.write`) and returns all of them as the shell
   * now holds them, checked as `getPreferences` does. Only known keys with a boolean reach the
   * shell; an empty or malformed change is refused.
   *
   * @param {Partial<DesktopPreferences>} patch - The settings to change.
   * @returns {Promise<DesktopPreferences>} The settings after the change; rejects on a refused
   * change, a malformed answer or without the capability.
   */
  setPreferences(patch: Partial<DesktopPreferences>): Promise<DesktopPreferences>;

  /**
   * Method onUpdateReady
   *
   * @description
   * Listens for a downloaded update (`update.on-ready`). The listener only receives a well-formed
   * version (`major.minor.patch`), and nothing once unsubscribed. The returned function
   * unsubscribes; it may be called more than once and never throws, even when the shell's does.
   * Without the capability, or when the shell refuses the listener, nothing is ever received.
   *
   * @param {(update: DesktopUpdate) => void} listener - Called with each ready update.
   * @returns {() => void} The unsubscribe function.
   */
  onUpdateReady(listener: (update: DesktopUpdate) => void): () => void;

  /**
   * Method restartToUpdate
   *
   * @description
   * Restarts the application to install the downloaded update (`update.restart`).
   *
   * @returns {Promise<void>} Resolves once handed over; rejects without the capability.
   */
  restartToUpdate(): Promise<void>;

  /**
   * Method checkForUpdates
   *
   * @description
   * Asks the shell to look for a newer version (`update.check`). A shell failure or any answer but
   * the four known ones reads as `unavailable`.
   *
   * @returns {Promise<DesktopUpdateCheck>} The outcome; rejects only without the capability.
   */
  checkForUpdates(): Promise<DesktopUpdateCheck>;
  // #endregion
}
