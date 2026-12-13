/**
 * Interface DesktopNotification
 *
 * @description
 * A system notification the shell shows (`notify.show`); clicking it brings the window to the
 * front and opens `path` in it.
 */
export interface DesktopNotification {
  // #region Properties
  /**
   * Property title
   *
   * @description
   * The first line, plain text: 1 to 256 characters, no control character.
   *
   * @type {string}
   * @readonly
   */
  readonly title: string;

  /**
   * Property body
   *
   * @description
   * The following lines, plain text: at most 1,024 characters, line breaks allowed, no other
   * control character.
   *
   * @type {string}
   * @readonly
   */
  readonly body: string;

  /**
   * Property path
   *
   * @description
   * The application path to open, below the application's base and without its locale segment
   * (`/atelier-nord?task=CAD-142`): a single leading `/`, no `//`, no `\`, no control character,
   * at most 2,048 characters.
   *
   * @type {string}
   * @readonly
   */
  readonly path: string;
  // #endregion
}
