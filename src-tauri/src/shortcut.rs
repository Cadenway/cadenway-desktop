//! The global shortcut: Ctrl+Shift+Space (Cmd+Shift+Space on macOS) brings Cadenway forward from
//! any application and opens its command palette.
//!
//! It is off by default and registered only while the `globalShortcut` setting is on
//! ([`crate::preferences`]). `tauri-plugin-global-shortcut` registers it with the system on
//! Windows, macOS and Linux under X11; under Wayland the plugin can only see X11 windows, so the
//! shell does not offer it there ([`is_offered`]). When the system refuses the combination,
//! another application holding it for instance, the shell stops offering the setting until the
//! next launch.
//!
//! The web application opens its palette on `mod+k` (cadenway-webapp, `CommandPalette` through
//! `ShortcutsService`, a `keydown` listener on the document that reads the key and its
//! modifiers). The shell sends that same key to the document ([`palette_script`], compiled from
//! `bridge/src/command-palette.ts`), with Cmd on macOS and Ctrl elsewhere as the service expects,
//! and only to the main window when it shows the application's origin: the shell checks the
//! window's address, and the script checks again when it dispatches, in the top frame, that the
//! page is still on that origin with its protocol, since the page may navigate in between. The
//! page needs no hook of its own, and a screen without the palette (sign-in) ignores the key.

use std::sync::atomic::{AtomicBool, Ordering};

use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_global_shortcut::{Code, GlobalShortcutExt, Modifiers, Shortcut, ShortcutState};

use crate::bridge::is_bridge_caller;
use crate::target::AppTarget;

/// The compiled palette script, from `bridge/src/command-palette.ts` (`pnpm build:bridge`).
const PALETTE_SCRIPT: &str = include_str!("../../bridge/dist/command-palette.js");

/// What the compiled script holds in place of its configuration, once.
const PALETTE_PLACEHOLDER: &str = "__CADENWAY_PALETTE_CONFIG__";

/// The palette script for the build's application origin: it sends the palette's `mod+k` to the
/// page's document only while the top frame shows that origin with its protocol.
pub fn palette_script(target: &AppTarget) -> String {
    let config = serde_json::json!({
        "origin": target.origin(),
        "protocol": format!("{}:", target.url().scheme()),
    });
    PALETTE_SCRIPT.replacen(PALETTE_PLACEHOLDER, &config.to_string(), 1)
}

/// The combination: Cmd+Shift+Space on macOS, Ctrl+Shift+Space elsewhere.
pub fn combination() -> Shortcut {
    let primary = if cfg!(target_os = "macos") { Modifiers::SUPER } else { Modifiers::CONTROL };
    Shortcut::new(Some(primary | Modifiers::SHIFT), Code::Space)
}

/// Tells whether this system can hold a global shortcut: not a Linux session under Wayland.
pub fn is_offered(linux: bool, variable: impl Fn(&str) -> Option<String>) -> bool {
    let wayland = variable("XDG_SESSION_TYPE").is_some_and(|kind| kind == "wayland")
        || variable("WAYLAND_DISPLAY").is_some_and(|display| !display.is_empty());
    !(linux && wayland)
}

/// Whether the shell offers the shortcut in this session.
pub struct Availability(AtomicBool);

impl Availability {
    /// The availability on this system at start-up.
    pub fn detect() -> Self {
        let linux = cfg!(target_os = "linux");
        Self(AtomicBool::new(is_offered(linux, |name| std::env::var(name).ok())))
    }

    /// Whether the setting is offered.
    pub fn is_offered(&self) -> bool {
        self.0.load(Ordering::Relaxed)
    }

    /// Stops offering it: the system refused the combination.
    fn withdraw(&self) {
        self.0.store(false, Ordering::Relaxed);
    }
}

/// Registers the combination, or withdraws the setting when the system refuses it. Answers
/// whether it is registered.
pub fn register<R: Runtime>(app: &AppHandle<R>, availability: &Availability) -> bool {
    if !availability.is_offered() {
        return false;
    }
    let shortcuts = app.global_shortcut();
    if shortcuts.is_registered(combination()) || shortcuts.register(combination()).is_ok() {
        return true;
    }
    availability.withdraw();
    false
}

/// Releases the combination; it is no longer the shell's.
pub fn unregister<R: Runtime>(app: &AppHandle<R>) -> bool {
    let shortcuts = app.global_shortcut();
    !shortcuts.is_registered(combination()) || shortcuts.unregister(combination()).is_ok()
}

/// Tells whether the combination is registered.
pub fn is_registered<R: Runtime>(app: &AppHandle<R>) -> bool {
    app.global_shortcut().is_registered(combination())
}

/// The plugin's handler: a press of the combination brings the window forward and opens the
/// palette; its release does nothing.
pub fn handle<R: Runtime>(app: &AppHandle<R>, shortcut: &Shortcut, state: ShortcutState) {
    if state != ShortcutState::Pressed || *shortcut != combination() {
        return;
    }
    crate::focus_main_window(app);
    let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) else { return };
    let Some(target) = app.try_state::<AppTarget>() else { return };
    let shows_application =
        window.url().is_ok_and(|url| is_bridge_caller(window.label(), &url, &target));
    if shows_application {
        let _ = window.eval(palette_script(&target));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn uses_the_primary_modifier_of_the_system_with_shift_and_space() {
        let shortcut = combination();
        let primary = if cfg!(target_os = "macos") { Modifiers::SUPER } else { Modifiers::CONTROL };
        assert_eq!(shortcut.mods, primary | Modifiers::SHIFT);
        assert_eq!(shortcut.key, Code::Space);
        assert_ne!(shortcut, Shortcut::new(Some(Modifiers::SHIFT), Code::Space));
    }

    #[test]
    fn is_not_offered_under_wayland_on_linux() {
        let session = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| (*value).to_owned())
            }
        };
        assert!(is_offered(true, session(&[("XDG_SESSION_TYPE", "x11"), ("DISPLAY", ":0")])));
        assert!(is_offered(true, session(&[])));
        assert!(!is_offered(true, session(&[("XDG_SESSION_TYPE", "wayland")])));
        assert!(!is_offered(true, session(&[("WAYLAND_DISPLAY", "wayland-0")])));
        assert!(is_offered(true, session(&[("WAYLAND_DISPLAY", "")])));
        // Windows and macOS have no such session variables to trust.
        assert!(is_offered(false, session(&[("XDG_SESSION_TYPE", "wayland")])));
    }

    #[test]
    fn availability_is_withdrawn_for_the_session() {
        let availability = Availability(AtomicBool::new(true));
        assert!(availability.is_offered());
        availability.withdraw();
        assert!(!availability.is_offered());
    }

    #[test]
    fn the_palette_script_sends_the_web_application_mod_k() {
        for part in ["'keydown'", "key: 'k'", "code: 'KeyK'", "ctrlKey: !mac", "metaKey: mac"] {
            assert!(PALETTE_SCRIPT.contains(part), "{part}");
        }
        assert!(PALETTE_SCRIPT.contains("dispatchEvent"));
        assert!(!PALETTE_SCRIPT.contains("shiftKey"), "the service wants mod+k without Shift");
    }

    #[test]
    fn the_palette_script_checks_its_frame_origin_and_protocol_before_dispatching() {
        assert_eq!(PALETTE_SCRIPT.matches(PALETTE_PLACEHOLDER).count(), 1);
        let guard = PALETTE_SCRIPT.find("location.origin !== config.origin").unwrap();
        assert!(PALETTE_SCRIPT.contains("location.protocol !== config.protocol"));
        let frame = PALETTE_SCRIPT.find("scope.top !== scope.self").unwrap();
        let dispatch = PALETTE_SCRIPT.find("dispatchEvent").unwrap();
        assert!(guard < dispatch && frame < dispatch, "checked before it dispatches");
        let target = AppTarget::parse("https://app.staging.cadenway.com/", false).unwrap();
        let script = palette_script(&target);
        assert!(!script.contains(PALETTE_PLACEHOLDER));
        assert!(
            script.contains(r#"{"origin":"https://app.staging.cadenway.com","protocol":"https:"}"#)
        );
    }
}
