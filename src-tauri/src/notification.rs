//! System notifications the web application asks for (`notify.show`), and what a click on one does.
//!
//! The web application announces new inbox notifications while the window is hidden or not focused
//! (cadenway-webapp, `InboxDesktopStore`), with a title, a body and the path of the page to open,
//! below the locale segment (`/atelier-nord?task=CAD-482`). [`Notice::parse`] checks them with the
//! web application's own rules (`desktopNotificationOf`), lengths counted in UTF-16 code units as
//! JavaScript counts them, so nothing else is shown. The `notify` command also refuses a path the
//! one resolver of notification paths ([`crate::deeplink::destination`]) could not open in the
//! window's locale, such as `/../fr/home`; the shared cases mark those. The shell shows nothing
//! while its `notifications` setting is off. On Linux the body is sent as literal text, escaped
//! for a notification server that reads markup ([`markup_escaped`]).
//!
//! A click on a notification brings the window forward and opens its path, through the same
//! resolver, in the locale the window shows ([`crate::deeplink::open_in_locale`]): never during a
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
use tauri::ipc::Invoke;
use tauri::plugin::{PermissionState, Plugin, TauriPlugin};
use tauri::webview::PageLoadPayload;
use tauri::{AppHandle, RunEvent, Runtime, Webview, Window};
use tauri_plugin_notification::NotificationExt;
use url::Url;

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
    #[cfg(target_os = "linux")]
    let body = literal_body(&body);
    let id = shown.remember(path);
    notifications.builder().id(id).title(title).body(body).show().is_ok()
}

/// A body the Linux notification server shows as the literal text it is. The Desktop
/// Notifications Specification lets the body carry markup (`<b>`, `<a href>`, `<img>`) when the
/// server announces `body-markup`, and says markup sent to a server without it shows as typed:
/// the body is escaped for a server that reads markup, or that cannot say, and left as it is for
/// one that does not. The summary (the title) is plain text in the specification.
#[cfg(target_os = "linux")]
fn literal_body(body: &str) -> String {
    static READS_MARKUP: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    let reads_markup = *READS_MARKUP.get_or_init(|| match notify_rust::get_capabilities() {
        Ok(capabilities) => capabilities.iter().any(|capability| capability == "body-markup"),
        Err(_) => true,
    });
    if reads_markup { markup_escaped(body) } else { body.to_owned() }
}

/// Text as the literal content of notification markup: `&`, `<`, `>` and both quotes become
/// entities, as `g_markup_escape_text` of the GNOME library writes them, so no tag, link or entity of the text
/// is read as markup.
#[cfg(any(test, target_os = "linux"))]
pub fn markup_escaped(text: &str) -> String {
    let mut escaped = String::with_capacity(text.len());
    for character in text.chars() {
        match character {
            '&' => escaped.push_str("&amp;"),
            '<' => escaped.push_str("&lt;"),
            '>' => escaped.push_str("&gt;"),
            '"' => escaped.push_str("&quot;"),
            '\'' => escaped.push_str("&#39;"),
            other => escaped.push(other),
        }
    }
    escaped
}

/// The notification plugin, driven from Rust only, without the script it would add to every page.
///
/// `tauri-plugin-notification` always registers an init script that replaces the page's
/// `window.Notification` with a shim calling its own commands; in the application's page, which
/// no capability lets reach them, the shim would only break the browser's API and call denied
/// commands on load. The plugin has no option to leave it out, so [`Scriptless`] registers the
/// plugin with everything but that script.
pub fn plugin<R: Runtime>() -> Scriptless<TauriPlugin<R>> {
    Scriptless(tauri_plugin_notification::init())
}

/// A plugin registered without its page init script; every other hook is the plugin's own.
pub struct Scriptless<P>(P);

impl<R: Runtime, P: Plugin<R>> Plugin<R> for Scriptless<P> {
    fn name(&self) -> &'static str {
        self.0.name()
    }

    fn initialize(
        &mut self,
        app: &AppHandle<R>,
        config: Value,
    ) -> Result<(), Box<dyn std::error::Error>> {
        self.0.initialize(app, config)
    }

    // `initialization_script_2`, which Tauri reads, defaults to this one: no script either.
    fn initialization_script(&self) -> Option<String> {
        None
    }

    fn window_created(&mut self, window: Window<R>) {
        self.0.window_created(window);
    }

    fn webview_created(&mut self, webview: Webview<R>) {
        self.0.webview_created(webview);
    }

    fn on_navigation(&mut self, webview: &Webview<R>, url: &Url) -> bool {
        self.0.on_navigation(webview, url)
    }

    fn on_page_load(&mut self, webview: &Webview<R>, payload: &PageLoadPayload<'_>) {
        self.0.on_page_load(webview, payload);
    }

    fn on_event(&mut self, app: &AppHandle<R>, event: &RunEvent) {
        self.0.on_event(app, event);
    }

    fn extend_api(&mut self, invoke: Invoke<R>) -> bool {
        self.0.extend_api(invoke)
    }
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
    use crate::deeplink::destination;
    use crate::target::AppTarget;

    /// The shared cases of `bridge/contract/desktop-arguments.json`, which `pnpm test:contract`
    /// also runs against the web application's own checks.
    #[derive(Deserialize)]
    struct Cases {
        notifications: Vec<NotificationCase>,
        lengths: Vec<LengthCase>,
    }

    /// `accepted` is the web application's answer; `shell`, when present, the shell's where it
    /// refuses a notification whose path it could not open.
    #[derive(Deserialize)]
    struct NotificationCase {
        title: Value,
        body: Value,
        path: Value,
        accepted: bool,
        shell: Option<bool>,
    }

    fn target() -> AppTarget {
        AppTarget::parse("https://app.staging.cadenway.com/", false).unwrap()
    }

    /// What the `notify` command takes: a notification the web application may send, whose path
    /// the one resolver opens in the locale.
    fn opens(title: &Value, body: &Value, path: &Value, locale: &str) -> bool {
        Notice::parse(title, body, path)
            .and_then(|notice| destination(&target(), locale, &notice.path))
            .is_some()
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
            for locale in ["en", "fr"] {
                let opened = opens(&fields["title"], &fields["body"], &fields["path"], locale);
                assert_eq!(opened, case.accepted, "{} x {} in {locale}", case.unit, case.times);
            }
        }
    }

    #[test]
    fn opens_every_notification_it_accepts_in_either_locale() {
        let cases = cases();
        assert!(cases.notifications.iter().any(|case| case.shell == Some(false)));
        for case in cases.notifications {
            let shell = case.shell.unwrap_or(case.accepted);
            assert!(case.accepted || !shell, "the shell takes no more than the web application");
            for locale in ["en", "fr"] {
                let opened = opens(&case.title, &case.body, &case.path, locale);
                assert_eq!(opened, shell, "{} in {locale}", case.path);
                // At click time the same resolver lands on the chosen locale.
                if let Some(url) =
                    case.path.as_str().and_then(|path| destination(&target(), locale, path))
                {
                    assert!(url.path().starts_with(&format!("/{locale}/")), "{url}");
                    assert_eq!(url.origin(), target().url().origin());
                }
            }
        }
    }

    #[test]
    fn registers_the_notification_plugin_without_its_page_script() {
        let raw = tauri_plugin_notification::init::<tauri::Wry>();
        assert!(raw.initialization_script().is_some(), "the plugin's own script exists");
        assert!(raw.initialization_script_2().is_some());
        let registered = plugin::<tauri::Wry>();
        assert_eq!(registered.name(), "notification");
        assert!(registered.initialization_script().is_none());
        assert!(registered.initialization_script_2().is_none(), "Tauri reads this one");
        // The shell registers this one, never the plugin's own `init`.
        let start_up = include_str!("lib.rs");
        assert!(start_up.contains(".plugin(notification::plugin())"));
        assert!(!start_up.contains("tauri_plugin_notification::init"));
    }

    #[test]
    fn escapes_a_body_as_literal_markup_text() {
        assert_eq!(
            markup_escaped("Plain text, déjà vu\nline two"),
            "Plain text, déjà vu\nline two"
        );
        assert_eq!(
            markup_escaped(r#"<a href="https://evil.example/">here</a> & <b>'bold'</b>"#),
            "&lt;a href=&quot;https://evil.example/&quot;&gt;here&lt;/a&gt; &amp; \
             &lt;b&gt;&#39;bold&#39;&lt;/b&gt;"
        );
        // An entity typed in the text stays the text it is, not the character it names.
        assert_eq!(markup_escaped("&lt;img src=x&gt;"), "&amp;lt;img src=x&amp;gt;");
        assert_eq!(markup_escaped(""), "");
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
