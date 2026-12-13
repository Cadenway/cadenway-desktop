/**
 * Interface DesktopPreferences
 *
 * @description
 * The settings of the desktop shell, kept by the shell on the device (never on the account). An
 * optional setting the shell leaves out is one it cannot offer on this system; its switch is
 * hidden.
 */
export interface DesktopPreferences {
  // #region Properties
  /**
   * Property notifications
   *
   * @description
   * Whether new inbox notifications show as system notifications while the window is not in front.
   *
   * @type {boolean}
   * @readonly
   */
  readonly notifications: boolean;

  /**
   * Property badge
   *
   * @description
   * Whether the application icon carries the inbox's unread count.
   *
   * @type {boolean}
   * @readonly
   */
  readonly badge: boolean;

  /**
   * Property closeToTray
   *
   * @description
   * Whether closing the window leaves the application running in the system tray.
   *
   * @type {boolean}
   * @readonly
   */
  readonly closeToTray: boolean;

  /**
   * Property launchAtLogin
   *
   * @description
   * Whether the application starts in the tray when the person opens a session; absent when the
   * shell cannot offer it.
   *
   * @type {boolean | undefined}
   * @readonly
   */
  readonly launchAtLogin?: boolean;

  /**
   * Property globalShortcut
   *
   * @description
   * Whether `Ctrl+Shift+Space` brings the window to the front from any application; absent when
   * the shell cannot offer it.
   *
   * @type {boolean | undefined}
   * @readonly
   */
  readonly globalShortcut?: boolean;
  // #endregion
}

/**
 * Type DesktopPreferenceKey
 *
 * @description
 * The name of one desktop setting.
 *
 * @type {keyof DesktopPreferences}
 */
export type DesktopPreferenceKey = keyof DesktopPreferences;
