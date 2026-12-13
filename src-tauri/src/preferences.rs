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
//! offer is refused before anything changes. A change lands whole or not at all ([`write`]): the
//! system's part is applied first, the login item then the combination, and the first failure
//! undoes what was already applied, checking it is back; only then is the store written, and a store
//! that cannot save undoes the system's part too. The settings the rest of the shell reads (the
//! close button, notifications, the badge) change last, once everything landed.
//!
//! Writes run one at a time, and so does the start-up restoration of the combination
//! ([`restore_shortcut`]), which reads the latest wish under the same lock: a change that turned
//! the shortcut off first is never undone by it. What the main thread reads never waits for a
//! write. [`Effects`] is the seam to the system and the store, so these rules are tested without
//! a running application.

use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_autostart::{AutoLaunchManager, ManagerExt};
use tauri_plugin_store::{Store, StoreExt};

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

    /// Whether the store keeps the setting; the login item is the system's alone.
    fn is_stored(self) -> bool {
        self != Self::LaunchAtLogin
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

/// Why a change of settings did not land.
#[derive(Debug, PartialEq, Eq)]
pub enum WriteError {
    /// The change names a setting this shell does not offer here; nothing changed.
    Unavailable,
    /// The system or the store refused part of the change; what had landed was undone.
    Failed,
}

/// What a write reaches outside the settings in memory: the system and the store.
pub trait Effects {
    /// Whether the login item is set; `None` when the system cannot say.
    fn login_item(&self) -> Option<bool>;
    /// Sets or removes the login item; answers whether it is now as asked.
    fn set_login_item(&self, enabled: bool) -> bool;
    /// Whether the combination is registered; `None` when the shell does not offer it.
    fn shortcut(&self) -> Option<bool>;
    /// Registers or releases the combination; answers whether it is now as asked.
    fn set_shortcut(&self, enabled: bool) -> bool;
    /// Shows the icon's count, or clears it.
    fn show_badge(&self, shown: bool);
    /// A value of the store.
    fn stored(&self, key: &str) -> Option<Value>;
    /// Sets a value of the store in memory, or removes it.
    fn keep(&self, key: &str, value: Option<Value>);
    /// Writes the store to its file; answers whether it did.
    fn save(&self) -> bool;
}

/// The settings in effect, as the rest of the shell reads them.
pub struct Settings {
    notifications: AtomicBool,
    badge: AtomicBool,
    close_to_tray: AtomicBool,
    /// Whether the combination is wanted, as last stored.
    shortcut: AtomicBool,
    /// Held by a write, or the start-up restoration, from its first check to its last effect.
    writes: Mutex<()>,
}

impl Settings {
    /// Settings with the stored values.
    pub fn new(stored: Stored) -> Self {
        Self {
            notifications: AtomicBool::new(stored.notifications),
            badge: AtomicBool::new(stored.badge),
            close_to_tray: AtomicBool::new(stored.close_to_tray),
            shortcut: AtomicBool::new(stored.global_shortcut),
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

    /// Whether the global shortcut is wanted.
    pub fn wants_shortcut(&self) -> bool {
        self.shortcut.load(Ordering::Relaxed)
    }

    fn lock(&self) -> MutexGuard<'_, ()> {
        self.writes.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Puts a landed change in effect for the rest of the shell.
    fn apply(&self, effects: &impl Effects, key: Key, value: bool) {
        match key {
            Key::Notifications => self.notifications.store(value, Ordering::Relaxed),
            Key::Badge => {
                self.badge.store(value, Ordering::Relaxed);
                effects.show_badge(value);
            }
            Key::CloseToTray => self.close_to_tray.store(value, Ordering::Relaxed),
            Key::GlobalShortcut => self.shortcut.store(value, Ordering::Relaxed),
            Key::LaunchAtLogin => {}
        }
    }
}

/// The settings in effect.
pub fn read(effects: &impl Effects, settings: &Settings) -> Answer {
    Answer {
        notifications: settings.notifies(),
        badge: settings.shows_badge(),
        close_to_tray: settings.closes_to_tray(),
        launch_at_login: effects.login_item(),
        global_shortcut: effects.shortcut(),
    }
}

/// Puts a change in effect and stores it, whole or not at all.
pub fn write(effects: &impl Effects, settings: &Settings, patch: &Patch) -> Result<(), WriteError> {
    let _write = settings.lock();
    let login_before = effects.login_item();
    let shortcut_before = effects.shortcut();
    let unavailable = (patch.get(Key::LaunchAtLogin).is_some() && login_before.is_none())
        || (patch.get(Key::GlobalShortcut).is_some() && shortcut_before.is_none());
    if unavailable {
        return Err(WriteError::Unavailable);
    }
    // The system's part, the login item first; the first failure undoes what landed before it.
    let mut applied: Vec<(Key, bool)> = Vec::new();
    for key in [Key::LaunchAtLogin, Key::GlobalShortcut] {
        let Some(value) = patch.get(key) else { continue };
        let (before, landed) = match key {
            Key::LaunchAtLogin => (login_before, effects.set_login_item(value)),
            _ => (shortcut_before, effects.set_shortcut(value)),
        };
        if let Some(before) = before {
            applied.push((key, before));
        }
        if !landed {
            undo(effects, &applied);
            return Err(WriteError::Failed);
        }
    }
    // The store, only once the system's part landed; a failed save puts the values back.
    let previous: Vec<(Key, Option<Value>)> = patch
        .0
        .iter()
        .filter(|(key, _)| key.is_stored())
        .map(|&(key, value)| {
            let before = effects.stored(key.name());
            effects.keep(key.name(), Some(Value::Bool(value)));
            (key, before)
        })
        .collect();
    if !previous.is_empty() && !effects.save() {
        for (key, before) in previous.into_iter().rev() {
            effects.keep(key.name(), before);
        }
        undo(effects, &applied);
        return Err(WriteError::Failed);
    }
    for &(key, value) in &patch.0 {
        settings.apply(effects, key, value);
    }
    Ok(())
}

/// Puts the system's settings back as they were, latest first; answers whether each one is back.
fn undo(effects: &impl Effects, applied: &[(Key, bool)]) -> bool {
    applied.iter().rev().fold(true, |restored, &(key, before)| {
        let back = match key {
            Key::LaunchAtLogin => {
                effects.set_login_item(before) && effects.login_item() == Some(before)
            }
            Key::GlobalShortcut => {
                effects.set_shortcut(before) && effects.shortcut().unwrap_or(false) == before
            }
            _ => true,
        };
        restored && back
    })
}

/// Registers the combination at start-up when it is still wanted, under the writes' lock, so a
/// change that turned it off meanwhile wins. Answers whether it registered.
pub fn restore_shortcut(effects: &impl Effects, settings: &Settings) -> bool {
    let _write = settings.lock();
    settings.wants_shortcut() && effects.shortcut().is_some() && effects.set_shortcut(true)
}

/// Reads the store at start-up.
pub fn load<R: Runtime>(app: &AppHandle<R>) -> Settings {
    let system = System::new(app);
    Settings::new(Stored::read(|key| system.stored(key)))
}

/// Restores the combination when it is wanted, off the main thread, as the plugin waits for the
/// main thread on macOS. Call once [`Settings`] is managed.
pub fn restore<R: Runtime>(app: &AppHandle<R>) {
    let wanted = app.try_state::<Settings>().is_some_and(|settings| settings.wants_shortcut());
    if !wanted {
        return;
    }
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        if let Some(settings) = handle.try_state::<Settings>() {
            restore_shortcut(&System::new(&handle), &settings);
        }
    });
}

/// The system and the store of the running application.
pub struct System<'a, R: Runtime> {
    app: &'a AppHandle<R>,
    store: Option<Arc<Store<R>>>,
}

impl<'a, R: Runtime> System<'a, R> {
    /// The application's system and its settings store.
    pub fn new(app: &'a AppHandle<R>) -> Self {
        Self { app, store: app.store(STORE_FILE).ok() }
    }
}

impl<R: Runtime> Effects for System<'_, R> {
    fn login_item(&self) -> Option<bool> {
        self.app.try_state::<AutoLaunchManager>()?;
        self.app.autolaunch().is_enabled().ok()
    }

    fn set_login_item(&self, enabled: bool) -> bool {
        let login = self.app.autolaunch();
        let done = if enabled { login.enable() } else { login.disable() };
        done.is_ok() && self.login_item() == Some(enabled)
    }

    fn shortcut(&self) -> Option<bool> {
        let availability = self.app.try_state::<Availability>()?;
        availability.is_offered().then(|| shortcut::is_registered(self.app))
    }

    fn set_shortcut(&self, enabled: bool) -> bool {
        if !enabled {
            return shortcut::unregister(self.app);
        }
        self.app
            .try_state::<Availability>()
            .is_some_and(|availability| shortcut::register(self.app, &availability))
    }

    fn show_badge(&self, shown: bool) {
        if let Some(badge) = self.app.try_state::<Badge>() {
            badge.refresh(self.app, shown);
        }
    }

    fn stored(&self, key: &str) -> Option<Value> {
        self.store.as_ref()?.get(key)
    }

    fn keep(&self, key: &str, value: Option<Value>) {
        let Some(store) = &self.store else { return };
        match value {
            Some(value) => store.set(key, value),
            None => {
                store.delete(key);
            }
        }
    }

    fn save(&self) -> bool {
        self.store.as_ref().is_some_and(|store| store.save().is_ok())
    }
}

#[cfg(test)]
mod tests {
    use std::cell::{Cell, RefCell};
    use std::collections::HashMap;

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

    /// A system and a store in memory, each of which can be told to fail.
    #[derive(Default)]
    struct Fake {
        login: Cell<Option<bool>>,
        shortcut: Cell<Option<bool>>,
        badge: Cell<Option<bool>>,
        /// The store in memory, and the file it saves to.
        memory: RefCell<HashMap<String, Value>>,
        file: RefCell<HashMap<String, Value>>,
        login_fails: bool,
        shortcut_fails: bool,
        save_fails: bool,
    }

    impl Fake {
        fn offering(login: bool, shortcut: bool) -> Self {
            Self {
                login: Cell::new(Some(login)),
                shortcut: Cell::new(Some(shortcut)),
                ..Self::default()
            }
        }
    }

    impl Effects for Fake {
        fn login_item(&self) -> Option<bool> {
            self.login.get()
        }

        fn set_login_item(&self, enabled: bool) -> bool {
            if self.login_fails {
                return false;
            }
            self.login.set(Some(enabled));
            true
        }

        fn shortcut(&self) -> Option<bool> {
            self.shortcut.get()
        }

        fn set_shortcut(&self, enabled: bool) -> bool {
            if enabled && self.shortcut_fails {
                return false;
            }
            self.shortcut.set(Some(enabled));
            true
        }

        fn show_badge(&self, shown: bool) {
            self.badge.set(Some(shown));
        }

        fn stored(&self, key: &str) -> Option<Value> {
            self.memory.borrow().get(key).cloned()
        }

        fn keep(&self, key: &str, value: Option<Value>) {
            let mut memory = self.memory.borrow_mut();
            match value {
                Some(value) => memory.insert(key.to_owned(), value),
                None => memory.remove(key),
            };
        }

        fn save(&self) -> bool {
            if self.save_fails {
                return false;
            }
            self.file.replace(self.memory.borrow().clone());
            true
        }
    }

    fn patch(value: &Value) -> Patch {
        Patch::parse(value).unwrap()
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
        let patch = patch(&json!({ "badge": false, "launchAtLogin": true }));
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
        assert!(!settings.wants_shortcut());
    }

    #[test]
    fn puts_a_change_in_effect_stores_it_and_answers_the_settings() {
        let system = Fake::offering(false, false);
        let settings = Settings::new(Stored::default());
        let change = json!({ "badge": false, "launchAtLogin": true, "globalShortcut": true });
        assert_eq!(write(&system, &settings, &patch(&change)), Ok(()));
        assert_eq!(system.login.get(), Some(true));
        assert_eq!(system.shortcut.get(), Some(true));
        assert_eq!(system.badge.get(), Some(false));
        let saved = system.file.borrow().clone();
        assert_eq!(saved.get("badge"), Some(&json!(false)));
        assert_eq!(saved.get("globalShortcut"), Some(&json!(true)));
        assert_eq!(saved.get("launchAtLogin"), None, "the login item is the system's");
        assert_eq!(
            read(&system, &settings),
            Answer {
                notifications: true,
                badge: false,
                close_to_tray: true,
                launch_at_login: Some(true),
                global_shortcut: Some(true),
            }
        );
    }

    #[test]
    fn a_failed_shortcut_undoes_the_login_item_and_stores_nothing() {
        let system = Fake { shortcut_fails: true, ..Fake::offering(false, false) };
        let settings = Settings::new(Stored::default());
        let change = json!({ "launchAtLogin": true, "globalShortcut": true, "badge": false });
        assert_eq!(write(&system, &settings, &patch(&change)), Err(WriteError::Failed));
        assert_eq!(system.login.get(), Some(false), "the login item is back");
        assert_eq!(system.shortcut.get(), Some(false));
        assert!(system.memory.borrow().is_empty(), "nothing kept in memory");
        assert!(system.file.borrow().is_empty(), "nothing saved");
        assert_eq!(system.badge.get(), None, "the badge was not touched");
        assert!(settings.shows_badge(), "the settings in effect are unchanged");
    }

    #[test]
    fn a_failed_login_item_stops_before_the_shortcut() {
        let system = Fake { login_fails: true, ..Fake::offering(false, false) };
        let settings = Settings::new(Stored::default());
        let change = json!({ "globalShortcut": true, "launchAtLogin": true });
        assert_eq!(write(&system, &settings, &patch(&change)), Err(WriteError::Failed));
        assert_eq!(system.shortcut.get(), Some(false), "the shortcut is never registered");
        assert_eq!(system.login.get(), Some(false));
        assert!(system.file.borrow().is_empty());
        assert!(!settings.wants_shortcut());
    }

    #[test]
    fn checks_that_what_it_undoes_is_back() {
        let system = Fake::offering(true, true);
        assert!(undo(&system, &[(Key::LaunchAtLogin, false), (Key::GlobalShortcut, false)]));
        assert_eq!((system.login.get(), system.shortcut.get()), (Some(false), Some(false)));
        let stuck = Fake { login_fails: true, ..Fake::offering(true, false) };
        assert!(
            !undo(&stuck, &[(Key::LaunchAtLogin, false)]),
            "a login item that stays is reported"
        );
    }

    #[test]
    fn a_store_that_cannot_save_undoes_the_whole_change() {
        let system = Fake { save_fails: true, ..Fake::offering(true, false) };
        system.keep("notifications", Some(json!(true)));
        let settings = Settings::new(Stored::default());
        let change =
            json!({ "notifications": false, "closeToTray": false, "launchAtLogin": false });
        assert_eq!(write(&system, &settings, &patch(&change)), Err(WriteError::Failed));
        assert_eq!(system.login.get(), Some(true), "the login item is back");
        let memory = system.memory.borrow().clone();
        assert_eq!(memory.get("notifications"), Some(&json!(true)), "the old value is back");
        assert_eq!(memory.get("closeToTray"), None, "a new key is removed again");
        assert!(settings.notifies() && settings.closes_to_tray());
    }

    #[test]
    fn refuses_a_setting_it_does_not_offer_before_anything_changes() {
        let system = Fake { login: Cell::new(Some(false)), ..Fake::default() };
        let settings = Settings::new(Stored::default());
        let change = json!({ "launchAtLogin": true, "globalShortcut": true });
        assert_eq!(write(&system, &settings, &patch(&change)), Err(WriteError::Unavailable));
        assert_eq!(system.login.get(), Some(false));
        assert!(system.memory.borrow().is_empty());
    }

    #[test]
    fn restores_the_shortcut_only_while_it_is_still_wanted() {
        // A restoration delayed past a change that turned the shortcut off registers nothing.
        let system = Fake::offering(false, false);
        let settings = Settings::new(Stored { global_shortcut: true, ..Stored::default() });
        assert_eq!(write(&system, &settings, &patch(&json!({ "globalShortcut": false }))), Ok(()));
        assert!(!restore_shortcut(&system, &settings));
        assert_eq!(system.shortcut.get(), Some(false));
        // A restoration that ran first is undone by the later change.
        let system = Fake::offering(false, false);
        let settings = Settings::new(Stored { global_shortcut: true, ..Stored::default() });
        assert!(restore_shortcut(&system, &settings));
        assert_eq!(system.shortcut.get(), Some(true));
        assert_eq!(write(&system, &settings, &patch(&json!({ "globalShortcut": false }))), Ok(()));
        assert_eq!(system.shortcut.get(), Some(false));
        // Nothing is restored where the shortcut is not offered.
        let system = Fake { login: Cell::new(Some(false)), ..Fake::default() };
        assert!(!restore_shortcut(
            &system,
            &Settings::new(Stored { global_shortcut: true, ..Stored::default() })
        ));
    }
}
