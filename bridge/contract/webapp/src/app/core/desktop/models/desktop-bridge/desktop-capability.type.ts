/**
 * Type DesktopCapability
 *
 * @description
 * A capability of the desktop shell this version of the application knows. The shell lists the
 * names it supports in `window.cadenwayDesktop.capabilities`; a method of the bridge is used only
 * when its capability is listed. Names this version does not know are ignored, so the list only
 * grows by additions on both sides.
 *
 * @type {'auth.begin-sign-in' | 'auth.take-verifier' | 'shell.open-external' | 'notify.show' | 'badge.set' | 'preferences.read' | 'preferences.write' | 'update.on-ready' | 'update.restart' | 'update.check'}
 */
export type DesktopCapability =
  | 'auth.begin-sign-in'
  | 'auth.take-verifier'
  | 'shell.open-external'
  | 'notify.show'
  | 'badge.set'
  | 'preferences.read'
  | 'preferences.write'
  | 'update.on-ready'
  | 'update.restart'
  | 'update.check';
