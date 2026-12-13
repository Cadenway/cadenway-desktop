//! System notifications the web application asks for (`notify.show`), and what a click on one does.
//!
//! The web application announces new inbox notifications while the window is hidden or not focused
//! (cadenway-webapp, `InboxDesktopStore`), with a title, a body and the path of the page to open,
//! below the locale segment (`/atelier-nord?task=CAD-482`). [`Notice::parse`] checks them with the
//! web application's own rules (`desktopNotificationOf`), lengths counted in UTF-16 code units as
//! JavaScript counts them, so a notification the application may send is never refused and nothing
//! else is shown. The shell shows nothing while its `notifications` setting is off.
//!
//! A click on a notification brings the window forward and opens its path in the locale the window
//! shows ([`crate::deeplink::open_in_locale`]), with the rules of an `open` link: never during a
//! sign-in's completion, and kept for later while the offline page connects. The shell keeps the
//! paths of its latest notifications ([`Shown`]); a click on an older one only brings the window
//! forward.
//!
//! `tauri-plugin-notification` reports clicks on all three systems (a `tap` action), as far as the
//! system tells it: on Windows only while the toast is on screen, not from the Action Center; on
//! Linux when the notification server supports actions; on macOS for each notification it shows.
//! Where nothing is reported, the notification is only shown.

use std::collections::VecDeque;
use std::sync::atomic::{AtomicBool, AtomicI32, Ordering};
use std::sync::{Mutex, MutexGuard, PoisonError};

use serde_json::Value;
use tauri::plugin::PermissionState;
use tauri::{AppHandle, Runtime};
use tauri_plugin_notification::NotificationExt;

/// The longest title, in UTF-16 code units (`DESKTOP_NOTIFICATION_LIMITS.title`).
pub const TITLE_LIMIT: usize = 256;

/// The longest body, in UTF-16 code units (`DESKTOP_NOTIFICATION_LIMITS.body`).
pub const BODY_LIMIT: usize = 1_024;

/// The longest path, in UTF-16 code units (`DESKTOP_NOTIFICATION_LIMITS.path`).
pub const PATH_LIMIT: usize = 2_048;

/// How many shown notifications keep their path for a click.
const REMEMBERED: usize = 100;

/// The action the notification plugin reports for a click on the notification itself.
const CLICK: &str = "tap";

/// A notification the web application may show.
#[derive(Debug, PartialEq, Eq)]
pub struct Notice {
    pub title: String,
    pub body: String,
    pub path: String,
}

impl Notice {
    /// Checks a notification as `desktopNotificationOf` does: a title of 1 to 256 characters
    /// without control character, a body of at most 1,024 whose only control character is the
    /// line feed, and an application path ([`is_application_path`]). Anything else is refused.
    pub fn parse(title: &Value, body: &Value, path: &Value) -> Option<Self> {
        let (Value::String(title), Value::String(body), Value::String(path)) = (title, body, path)
        else {
            return None;
        };
        let title_valid =
            (1..=TITLE_LIMIT).contains(&length(title)) && !title.chars().any(char::is_control);
        let body_valid = length(body) <= BODY_LIMIT
            && !body.chars().any(|character| character.is_control() && character != '\n');
        (title_valid && body_valid && is_application_path(path)).then(|| Self {
            title: title.clone(),
            body: body.clone(),
            path: path.clone(),
        })
    }
}

/// Tells whether a path is one a notification may open, as `isApplicationPath` does: at most
/// 2,048 characters, one leading `/` (no scheme, no host), no `\`, no control character.
pub fn is_application_path(path: &str) -> bool {
    length(path) <= PATH_LIMIT
        && path.starts_with('/')
        && !path.starts_with("//")
        && !path.contains('\\')
        && !path.chars().any(char::is_control)
}

/// A length as JavaScript's `String.length` counts it: UTF-16 code units.
fn length(text: &str) -> usize {
    text.encode_utf16().count()
}

/// The paths of the latest notifications shown, by identifier, the newest last.
#[derive(Default)]
pub struct Shown {
    next: AtomicI32,
    paths: Mutex<VecDeque<(i32, String)>>,
    asked: AtomicBool,
}

impl Shown {
    /// Remembers the path of a notification about to be shown and answers its identifier.
    pub fn remember(&self, path: String) -> i32 {
        // Identifiers start at 1 and wrap long after the oldest path was forgotten.
        let id = self.next.fetch_add(1, Ordering::Relaxed).wrapping_add(1);
        let mut paths = self.lock();
        if paths.len() == REMEMBERED {
            paths.pop_front();
        }
        paths.push_back((id, path));
        id
    }

    /// The path of a notification still remembered.
    pub fn path_of(&self, id: i32) -> Option<String> {
        self.lock().iter().find(|(shown, _)| *shown == id).map(|(_, path)| path.clone())
    }

    fn lock(&self) -> MutexGuard<'_, VecDeque<(i32, String)>> {
        self.paths.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Shows a checked notification. Its permission is asked once, before the first one: the plugin
/// grants it on every desktop system, where the system itself asks the person when needed.
pub fn show<R: Runtime>(app: &AppHandle<R>, shown: &Shown, notice: Notice) -> bool {
    let notifications = app.notification();
    if !shown.asked.swap(true, Ordering::Relaxed)
        && notifications.permission_state().ok() != Some(PermissionState::Granted)
    {
        let _ = notifications.request_permission();
    }
    let Notice { title, body, path } = notice;
    let id = shown.remember(path);
    notifications.builder().id(id).title(title).body(body).show().is_ok()
}

/// Opens the page of a notification the person clicks. Registered at start-up, before any
/// notification, as the plugin reports clicks only while a handler exists.
pub fn listen<R: Runtime>(app: &AppHandle<R>) {
    let handle = app.clone();
    let _ = app.notification().on_action(move |performed| {
        if performed.action_id() != CLICK {
            return;
        }
        let path = performed.notification().and_then(|notification| {
            tauri::Manager::try_state::<Shown>(&handle)?.path_of(notification.id())
        });
        match path {
            Some(path) => crate::deeplink::open_in_locale(&handle, &path),
            None => crate::focus_main_window(&handle),
        }
    });
}

#[cfg(test)]
mod tests {
    use serde::Deserialize;
    use serde_json::json;

    use super::*;

    /// The shared cases of `bridge/contract/desktop-arguments.json`, which `pnpm test:contract`
    /// also runs against the web application's own checks.
    #[derive(Deserialize)]
    struct Cases {
        notifications: Vec<NotificationCase>,
        lengths: Vec<LengthCase>,
    }

    #[derive(Deserialize)]
    struct NotificationCase {
        title: Value,
        body: Value,
        path: Value,
        accepted: bool,
    }

    /// A notification whose one field repeats `unit` `times` times, the others valid.
    #[derive(Deserialize)]
    struct LengthCase {
        field: String,
        unit: String,
        times: usize,
        accepted: bool,
    }

    fn cases() -> Cases {
        serde_json::from_str(include_str!("../../bridge/contract/desktop-arguments.json")).unwrap()
    }

    #[test]
    fn checks_notifications_as_the_web_application_does() {
        let cases = cases();
        assert!(cases.notifications.len() >= 20);
        for case in cases.notifications {
            let parsed = Notice::parse(&case.title, &case.body, &case.path);
            assert_eq!(
                parsed.is_some(),
                case.accepted,
                "{} {} {}",
                case.title,
                case.body,
                case.path
            );
        }
    }

    #[test]
    fn counts_lengths_in_utf16_code_units_as_the_web_application_does() {
        let cases = cases();
        assert!(cases.lengths.len() >= 6);
        for case in cases.lengths {
            let mut fields = json!({ "title": "Mention", "body": "", "path": "/atelier-nord" });
            fields[case.field.as_str()] = json!(case.unit.repeat(case.times));
            let parsed = Notice::parse(&fields["title"], &fields["body"], &fields["path"]);
            assert_eq!(parsed.is_some(), case.accepted, "{} x {}", case.unit, case.times);
        }
    }

    #[test]
    fn keeps_the_fields_it_checked() {
        let notice = Notice::parse(
            &json!("Camille mentioned you"),
            &json!("In CAD-482\nCan you check?"),
            &json!("/atelier-nord?task=CAD-482"),
        );
        assert_eq!(
            notice,
            Some(Notice {
                title: "Camille mentioned you".into(),
                body: "In CAD-482\nCan you check?".into(),
                path: "/atelier-nord?task=CAD-482".into(),
            })
        );
    }

    #[test]
    fn remembers_the_paths_of_the_latest_notifications() {
        let shown = Shown::default();
        let first = shown.remember("/first".into());
        let second = shown.remember("/second".into());
        assert_ne!(first, second);
        assert_eq!(shown.path_of(first).as_deref(), Some("/first"));
        assert_eq!(shown.path_of(second).as_deref(), Some("/second"));
        for index in 0..REMEMBERED {
            shown.remember(format!("/later/{index}"));
        }
        assert_eq!(shown.path_of(first), None, "the oldest are forgotten");
        assert_eq!(shown.path_of(0), None);
        assert_eq!(shown.lock().len(), REMEMBERED);
    }
}
