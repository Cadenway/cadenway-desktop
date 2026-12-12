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
 * whose capability is absent rejects, except `takeVerifier`, which resolves null. Later
 * deliveries add notifications, the badge and the update notice the same way.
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
  // #endregion
}
