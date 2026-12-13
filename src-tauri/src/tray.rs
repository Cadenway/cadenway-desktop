//! The tray icon and its menu: Open, Inbox, Preferences, Quit (mockup `Bureau.dc.html`, screen
//! "barre système").
//!
//! The icon is the window's own; its menu speaks the system's language ([`crate::locale`]).
//! - **Open** brings the window forward, shown again if closed to the tray.
//! - **Inbox** opens the organization's home, whose `Mentions and activity` lists the inbox: the
//!   web application has no inbox page, only the rail's popover. It opens `/home` in the window's
//!   locale, which the application sends to the session's current organization.
//! - **Preferences** opens Account › Preferences (`/account/preferences`, sent to the current
//!   organization the same way), where the desktop settings are.
//! - **Quit** quits, whatever `closeToTray` says.
//!
//! Inbox and Preferences follow the rules of an `open` link ([`crate::deeplink::open_in_locale`]).
//! A left click on the icon opens the window on Windows; macOS opens the menu, as its menu bar
//! does; Linux trays only have the menu.

use tauri::menu::{Menu, MenuEvent, MenuItem, PredefinedMenuItem};
use tauri::tray::{MouseButton, MouseButtonState, TrayIcon, TrayIconBuilder, TrayIconEvent};
use tauri::{AppHandle, Runtime};

use crate::locale::{Catalog, Language};

/// The tray icon's identifier.
const TRAY: &str = "main";

/// What a menu item does.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Action {
    Open,
    Inbox,
    Preferences,
    Quit,
}

impl Action {
    /// Every item, in the menu's order; a separator comes before Quit.
    const ALL: [Self; 4] = [Self::Open, Self::Inbox, Self::Preferences, Self::Quit];

    /// The item's identifier in the menu.
    fn id(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Inbox => "inbox",
            Self::Preferences => "preferences",
            Self::Quit => "quit",
        }
    }

    /// The key of the item's label in the catalogs.
    fn label(self) -> &'static str {
        match self {
            Self::Open => "trayOpen",
            Self::Inbox => "trayInbox",
            Self::Preferences => "trayPreferences",
            Self::Quit => "trayQuit",
        }
    }

    /// The action of a menu item, if it is one of the tray's.
    pub fn of(id: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|action| action.id() == id)
    }

    /// The application page the item opens, below the locale segment.
    pub fn path(self) -> Option<&'static str> {
        match self {
            Self::Inbox => Some("/home"),
            Self::Preferences => Some("/account/preferences"),
            Self::Open | Self::Quit => None,
        }
    }
}

/// Adds the tray icon with its menu in the system's language.
pub fn create<R: Runtime>(app: &AppHandle<R>) -> tauri::Result<TrayIcon<R>> {
    let catalog = Catalog::of(Language::system());
    let item = |action: Action| {
        MenuItem::with_id(app, action.id(), catalog.text(action.label()), true, None::<&str>)
    };
    let menu = Menu::with_items(
        app,
        &[
            &item(Action::Open)?,
            &item(Action::Inbox)?,
            &item(Action::Preferences)?,
            &PredefinedMenuItem::separator(app)?,
            &item(Action::Quit)?,
        ],
    )?;
    let mut tray = TrayIconBuilder::with_id(TRAY)
        .menu(&menu)
        .show_menu_on_left_click(cfg!(target_os = "macos"))
        .on_menu_event(|app, event: MenuEvent| {
            if let Some(action) = Action::of(event.id().as_ref()) {
                act(app, action);
            }
        })
        .on_tray_icon_event(|tray, event| {
            let opened = matches!(
                event,
                TrayIconEvent::Click {
                    button: MouseButton::Left,
                    button_state: MouseButtonState::Up,
                    ..
                }
            );
            if opened && !cfg!(target_os = "macos") {
                crate::focus_main_window(tray.app_handle());
            }
        });
    if let Some(icon) = app.default_window_icon() {
        tray = tray.icon(icon.clone());
    }
    if let Some(name) = &app.config().product_name {
        tray = tray.tooltip(name);
    }
    tray.build(app)
}

/// Does what a menu item says.
fn act<R: Runtime>(app: &AppHandle<R>, action: Action) {
    match (action, action.path()) {
        (Action::Quit, _) => app.exit(0),
        (_, Some(path)) => crate::deeplink::open_in_locale(app, path),
        (_, None) => crate::focus_main_window(app),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::locale::{Catalog, Language};

    #[test]
    fn reads_its_own_menu_items_only() {
        for action in Action::ALL {
            assert_eq!(Action::of(action.id()), Some(action));
        }
        assert_eq!(Action::of("close"), None);
        assert_eq!(Action::of(""), None);
    }

    #[test]
    fn opens_the_inbox_and_the_preferences_below_the_locale() {
        assert_eq!(Action::Inbox.path(), Some("/home"));
        assert_eq!(Action::Preferences.path(), Some("/account/preferences"));
        assert_eq!(Action::Open.path(), None);
        assert_eq!(Action::Quit.path(), None);
        for action in Action::ALL {
            if let Some(path) = action.path() {
                assert!(crate::notification::is_application_path(path), "{path}");
            }
        }
    }

    #[test]
    fn labels_every_item_in_both_languages() {
        for language in [Language::English, Language::French] {
            let catalog = Catalog::of(language);
            for action in Action::ALL {
                assert_ne!(catalog.text(action.label()), action.label(), "{action:?}");
            }
        }
    }
}
