/**
 * Interface DesktopUpdate
 *
 * @description
 * A new version of the shell, downloaded and ready to install at the next restart.
 */
export interface DesktopUpdate {
  // #region Properties
  /**
   * Property version
   *
   * @description
   * The new version (`major.minor.patch`).
   *
   * @type {string}
   * @readonly
   */
  readonly version: string;
  // #endregion
}

/**
 * Type DesktopUpdateCheck
 *
 * @description
 * The outcome of a check for updates: already the latest version, a newer one downloading, a newer
 * one ready to install (the update notice follows), or no answer (offline, no update channel, any
 * unknown answer).
 *
 * @type {'up-to-date' | 'downloading' | 'ready' | 'unavailable'}
 */
export type DesktopUpdateCheck = 'up-to-date' | 'downloading' | 'ready' | 'unavailable';
