//! The shell's settings (`preferences.read`, `preferences.write`): what Account › Preferences shows
//! in the desktop window (cadenway-webapp, `DesktopPreferencesStore`).
//!
//! | Setting | Default | Kept in |
//! | --- | --- | --- |
//! | `notifications` | on | the store |
//! | `badge` | on | the store |
//! | `closeToTray` | on | the store |
//! | `launchAtLogin` | off | the system's login items (`tauri-plugin-autostart`) |
//! | `globalShortcut` | off | the store, and the system while registered |
//!
//! The store is `preferences.json` in the build's application data folder
//! (`tauri-plugin-store`), so each build keeps its own. An unreadable value reads as its default.
//! The answer always reflects what is in effect: `launchAtLogin` is the system's own state, read
//! each time, and is left out when the system cannot say; `globalShortcut` is whether the
//! combination is registered, and is left out where the shell cannot offer it
//! ([`crate::shortcut`]).
//!
//! A change ([`Patch::parse`]) names at least one known setting, each with a boolean, and nothing
//! else, as the web application's `desktopPreferencesPatchOf` checks; a setting the shell does not
//! offer is refused. Each change takes effect at once: the login item is added or removed, the
//! combination registered or released, the icon's badge cleared or drawn again, the window's
//! close button follows `closeToTray`. Writes run one at a time; what the main thread reads (the
//! close button, notifications, the badge) never waits for one.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, PoisonError};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_autostart::{AutoLaunchManager, ManagerExt};
use tauri_plugin_store::StoreExt;

use crate::badge::Badge;
use crate::shortcut::{self, Availability};

/// The store's file, in the application data folder of the build.
const STORE_FILE: &str = "preferences.json";

/// A setting, by the name the web application gives it.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Key {
    Notifications,
    Badge,
    CloseToTray,
    LaunchAtLogin,
    GlobalShortcut,
}

impl Key {
    /// Every setting.
    const ALL: [Self; 5] = [
        Self::Notifications,
        Self::Badge,
        Self::CloseToTray,
        Self::LaunchAtLogin,
        Self::GlobalShortcut,
    ];

    /// The setting's name in the web application and in the store.
    pub fn name(self) -> &'static str {
        match self {
            Self::Notifications => "notifications",
            Self::Badge => "badge",
            Self::CloseToTray => "closeToTray",
            Self::LaunchAtLogin => "launchAtLogin",
            Self::GlobalShortcut => "globalShortcut",
        }
    }

    fn of(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|key| key.name() == name)
    }
}

/// The settings the store keeps; the login item is the system's.
// Independent switches, as the web application shows them: no state machine hides in them.
#[allow(clippy::struct_excessive_bools)]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Stored {
    pub notifications: bool,
    pub badge: bool,
    pub close_to_tray: bool,
    pub global_shortcut: bool,
}

impl Default for Stored {
    fn default() -> Self {
        Self { notifications: true, badge: true, close_to_tray: true, global_shortcut: false }
    }
}

impl Stored {
    /// Reads the store: each setting that holds a boolean, the default for any other.
    pub fn read(value: impl Fn(&str) -> Option<Value>) -> Self {
        let defaults = Self::default();
        let read = |key: Key, default: bool| {
            value(key.name()).and_then(|value| value.as_bool()).unwrap_or(default)
        };
        Self {
            notifications: read(Key::Notifications, defaults.notifications),
            badge: read(Key::Badge, defaults.badge),
            close_to_tray: read(Key::CloseToTray, defaults.close_to_tray),
            global_shortcut: read(Key::GlobalShortcut, defaults.global_shortcut),
        }
    }
}

/// A checked change of settings, in the order the web application gave them.
#[derive(Debug, PartialEq, Eq)]
pub struct Patch(Vec<(Key, bool)>);

impl Patch {
    /// Checks a change as `desktopPreferencesPatchOf` does: an object with at least one key,
    /// every key a known setting, every value a boolean.
    pub fn parse(value: &Value) -> Option<Self> {
        let Value::Object(fields) = value else { return None };
        if fields.is_empty() {
            return None;
        }
        let changes = fields
            .iter()
            .map(|(name, value)| Some((Key::of(name)?, value.as_bool()?)))
            .collect::<Option<Vec<_>>>()?;
        Some(Self(changes))
    }

    /// The value the change gives a setting, if it names it.
    pub fn get(&self, key: Key) -> Option<bool> {
        self.0.iter().find(|(named, _)| *named == key).map(|(_, value)| *value)
    }
}

/// The settings as the web application reads them; an optional one the shell cannot offer is
/// left out.
#[derive(Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Answer {
    pub notifications: bool,
    pub badge: bool,
    pub close_to_tray: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub launch_at_login: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub global_shortcut: Option<bool>,
}

/// Why a change of settings did not land, or not entirely.
#[derive(Debug, PartialEq, Eq)]
pub enum WriteError {
    /// The change names a setting this shell does not offer here.
    Unavailable,
    /// The system or the store refused part of the change; the rest may have landed.
    Failed,
}

/// The settings in effect, as the rest of the shell reads them.
pub struct Settings {
    notifications: AtomicBool,
    badge: AtomicBool,
    close_to_tray: AtomicBool,
    /// Held by a write from its first check to its last effect.
    writes: Mutex<()>,
}

impl Settings {
    /// Settings with the stored values.
    pub fn new(stored: Stored) -> Self {
        Self {
            notifications: AtomicBool::new(stored.notifications),
            badge: AtomicBool::new(stored.badge),
            close_to_tray: AtomicBool::new(stored.close_to_tray),
            writes: Mutex::new(()),
        }
    }

    /// Whether system notifications are shown.
    pub fn notifies(&self) -> bool {
        self.notifications.load(Ordering::Relaxed)
    }

    /// Whether the icon shows the unread count.
    pub fn shows_badge(&self) -> bool {
        self.badge.load(Ordering::Relaxed)
    }

    /// Whether closing the window hides it in the tray instead of quitting.
    pub fn closes_to_tray(&self) -> bool {
        self.close_to_tray.load(Ordering::Relaxed)
    }
}

/// Reads the store at start-up and puts its settings in effect: the shortcut is registered when
/// its setting is on, off the main thread, as the plugin waits for the main thread on macOS.
pub fn load<R: Runtime>(app: &AppHandle<R>) -> Settings {
    let stored =
        app.store(STORE_FILE).map(|store| Stored::read(|key| store.get(key))).unwrap_or_default();
    if stored.global_shortcut {
        let handle = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Some(availability) = handle.try_state::<Availability>() {
                shortcut::register(&handle, &availability);
            }
        });
    }
    Settings::new(stored)
}

/// The settings in effect.
pub fn read<R: Runtime>(app: &AppHandle<R>, settings: &Settings) -> Answer {
    let shortcut_offered =
        app.try_state::<Availability>().is_some_and(|availability| availability.is_offered());
    Answer {
        notifications: settings.notifies(),
        badge: settings.shows_badge(),
        close_to_tray: settings.closes_to_tray(),
        launch_at_login: app
            .try_state::<AutoLaunchManager>()
            .and_then(|_| app.autolaunch().is_enabled().ok()),
        global_shortcut: shortcut_offered.then(|| shortcut::is_registered(app)),
    }
}

/// Puts a change in effect and stores it. A change naming a setting the shell does not offer is
/// refused before anything changes.
pub fn write<R: Runtime>(
    app: &AppHandle<R>,
    settings: &Settings,
    patch: &Patch,
) -> Result<Answer, WriteError> {
    let _write = settings.writes.lock().unwrap_or_else(PoisonError::into_inner);
    let offered = read(app, settings);
    let unavailable = (patch.get(Key::LaunchAtLogin).is_some()
        && offered.launch_at_login.is_none())
        || (patch.get(Key::GlobalShortcut).is_some() && offered.global_shortcut.is_none());
    if unavailable {
        return Err(WriteError::Unavailable);
    }
    let store = app.store(STORE_FILE).ok();
    let mut landed = true;
    for &(key, value) in &patch.0 {
        // What the store keeps for the setting; the login item is the system's alone.
        let kept = match key {
            Key::Notifications => {
                settings.notifications.store(value, Ordering::Relaxed);
                Some(value)
            }
            Key::Badge => {
                settings.badge.store(value, Ordering::Relaxed);
                if let Some(badge) = app.try_state::<Badge>() {
                    badge.refresh(app, value);
                }
                Some(value)
            }
            Key::CloseToTray => {
                settings.close_to_tray.store(value, Ordering::Relaxed);
                Some(value)
            }
            Key::LaunchAtLogin => {
                let login = app.autolaunch();
                landed &= if value { login.enable() } else { login.disable() }.is_ok();
                None
            }
            Key::GlobalShortcut => {
                let registered = match app.try_state::<Availability>() {
                    Some(availability) if value => shortcut::register(app, &availability),
                    _ => !shortcut::unregister(app),
                };
                landed &= registered == value;
                Some(registered)
            }
        };
        match (&store, kept) {
            (Some(store), Some(kept)) => store.set(key.name(), kept),
            (None, Some(_)) => landed = false,
            (_, None) => {}
        }
    }
    if let Some(store) = &store {
        landed &= store.save().is_ok();
    }
    if landed { Ok(read(app, settings)) } else { Err(WriteError::Failed) }
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::json;

    use super::*;

    /// The shared cases of `bridge/contract/desktop-arguments.json`, which `pnpm test:contract`
    /// also runs against the web application's `desktopPreferencesPatchOf`.
    #[derive(Deserialize)]
    struct Cases {
        patches: Vec<PatchCase>,
    }

    #[derive(Deserialize)]
    struct PatchCase {
        patch: Value,
        accepted: bool,
    }

    #[test]
    fn checks_changes_as_the_web_application_does() {
        let cases: Cases =
            serde_json::from_str(include_str!("../../bridge/contract/desktop-arguments.json"))
                .unwrap();
        assert!(cases.patches.len() >= 15);
        for case in cases.patches {
            assert_eq!(Patch::parse(&case.patch).is_some(), case.accepted, "{}", case.patch);
        }
    }

    #[test]
    fn keeps_each_change_with_its_setting() {
        let patch = Patch::parse(&json!({ "badge": false, "launchAtLogin": true })).unwrap();
        assert_eq!(patch.get(Key::Badge), Some(false));
        assert_eq!(patch.get(Key::LaunchAtLogin), Some(true));
        assert_eq!(patch.get(Key::Notifications), None);
        for key in Key::ALL {
            assert_eq!(Key::of(key.name()), Some(key));
        }
    }

    #[test]
    fn defaults_to_notifications_badge_and_tray_on_and_the_shortcut_off() {
        let stored = Stored::read(|_| None);
        assert_eq!(stored, Stored::default());
        assert!(stored.notifications && stored.badge && stored.close_to_tray);
        assert!(!stored.global_shortcut);
    }

    #[test]
    fn reads_stored_booleans_and_defaults_anything_else() {
        let file = json!({
            "notifications": false,
            "badge": "false",
            "closeToTray": null,
            "globalShortcut": true,
            "launchAtLogin": true,
        });
        let stored = Stored::read(|key| file.get(key).cloned());
        assert_eq!(
            stored,
            Stored {
                notifications: false,
                badge: true,
                close_to_tray: true,
                global_shortcut: true
            }
        );
    }

    #[test]
    fn answers_the_web_application_shape_and_leaves_out_what_is_not_offered() {
        let answer = Answer {
            notifications: true,
            badge: false,
            close_to_tray: true,
            launch_at_login: Some(false),
            global_shortcut: None,
        };
        assert_eq!(
            serde_json::to_value(&answer).unwrap(),
            json!({ "notifications": true, "badge": false, "closeToTray": true, "launchAtLogin": false })
        );
    }

    #[test]
    fn the_settings_in_effect_start_from_the_store() {
        let settings = Settings::new(Stored { close_to_tray: false, ..Stored::default() });
        assert!(settings.notifies());
        assert!(settings.shows_badge());
        assert!(!settings.closes_to_tray());
    }
}
