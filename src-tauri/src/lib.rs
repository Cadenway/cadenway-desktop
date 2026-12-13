//! The Cadenway desktop shell: one window that shows the remote web application.
//!
//! The shell embeds no application screen. It opens the bundled offline page, which asks
//! [`connect::connect`] to probe the application and send the window there; it keeps every
//! top-level navigation on the allowlist of [`navigation`], sends other links to the system
//! browser, keeps a single instance and restores the window's size and position. It gives the
//! application's own origin the `window.cadenwayDesktop` bridge ([`bridge`]) for the sign-in
//! through the system browser ([`handoff`]), whose callback, like the `open` links, arrives as a
//! deep link of the build's scheme ([`deeplink`]), and for the desktop's own features: system
//! notifications ([`notification`]), the unread count on the icon ([`badge`]) and the shell's
//! settings ([`preferences`]). A tray icon ([`tray`]) keeps the shell at hand once the window is
//! closed to it, and an optional global shortcut ([`shortcut`]) brings it forward. The builds of
//! the release workflow update themselves from the environment's feed ([`update`]).

mod badge;
mod bridge;
mod connect;
mod deeplink;
mod handoff;
mod locale;
mod navigation;
mod notification;
mod preferences;
mod shortcut;
mod target;
mod tray;
mod update;

use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{
    AppHandle, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent,
};
use tauri_plugin_opener::OpenerExt;
use tauri_plugin_window_state::StateFlags;
use url::Url;

use crate::badge::Badge;
use crate::bridge::BridgeToken;
use crate::deeplink::{LinkScheme, StartPage};
use crate::handoff::Handoff;
use crate::navigation::Decision;
use crate::notification::Shown;
use crate::preferences::Settings;
use crate::shortcut::Availability;
use crate::target::AppTarget;
use crate::update::Updates;

/// Label of the only window.
pub(crate) const MAIN_WINDOW: &str = "main";

/// The argument the login item starts the shell with: it then starts in the tray, its window
/// hidden, as the setting "Launch at login" promises.
const LOGIN_ARGUMENT: &str = "--login";

/// Starts the shell and blocks until it exits.
///
/// # Panics
///
/// Panics when Tauri cannot create the event loop or the window: the process has nothing to
/// show, so it stops with the reason instead of running without a window.
pub fn run() {
    let app = tauri::Builder::default()
        // Registered first, as the plugin requires: a second launch focuses the running window
        // and exits instead of opening another one. With its `deep-link` feature, the link a
        // second launch carries (Windows, Linux) reaches the deep-link plugin's handler first.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| focus_main_window(app)))
        .plugin(tauri_plugin_deep_link::init())
        // The window's visibility is the shell's: it starts hidden when launched at login and
        // hides when closed to the tray, which a restored state must not undo.
        .plugin(
            tauri_plugin_window_state::Builder::default()
                .with_state_flags(StateFlags::all() - StateFlags::VISIBLE)
                .build(),
        )
        // The plugin's own handling of `target="_blank"` clicks calls its `open_url` command, which
        // remote pages are not allowed to invoke: the click would be lost. Off, the click reaches
        // `on_new_window`, which opens allowed links from Rust without any remote IPC.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        // Driven from Rust only; no capability grants a page any of their commands. The
        // notification plugin comes without the `window.Notification` shim it adds to pages.
        .plugin(notification::plugin())
        .plugin(tauri_plugin_store::Builder::default().build())
        .plugin(tauri_plugin_autostart::Builder::new().arg(LOGIN_ARGUMENT).build())
        .plugin(
            tauri_plugin_global_shortcut::Builder::new()
                .with_handler(|app, pressed, event| shortcut::handle(app, pressed, event.state))
                .build(),
        )
        .invoke_handler(tauri::generate_handler![
            connect::connect,
            bridge::begin_sign_in,
            bridge::take_verifier,
            bridge::open_external,
            bridge::notify,
            bridge::set_badge,
            bridge::get_preferences,
            bridge::set_preferences,
            bridge::await_update,
            bridge::restart_to_update,
            bridge::check_for_updates,
        ])
        .setup(|app| {
            let override_url = if cfg!(debug_assertions) {
                std::env::var(target::OVERRIDE_VARIABLE).ok()
            } else {
                None
            };
            let plugins = &app.config().plugins.0;
            let configured = AppTarget::resolve(plugins.get(target::CONFIG_KEY), None).ok();
            let target = AppTarget::resolve(plugins.get(target::CONFIG_KEY), override_url)?;
            let scheme = LinkScheme::resolve(plugins.get(deeplink::CONFIG_KEY))?;
            // Only the release workflow's builds configure the updater, and only a package the
            // updater may replace uses it; any other build registers no updater at all.
            let updates = update::is_configured(plugins.get(update::CONFIG_KEY))
                && update::replaces(tauri::utils::platform::bundle_type());
            if updates {
                app.handle().plugin(tauri_plugin_updater::Builder::new().build())?;
            }
            // The capability files name the configured address only; a debug build sent elsewhere
            // grants the bridge to that origin instead.
            if cfg!(debug_assertions) && configured.as_ref() != Some(&target) {
                app.add_capability(bridge::override_capability(&target, updates))?;
            }
            let token = BridgeToken::generate().ok_or("the system's random generator failed")?;
            let version = &app.package_info().version;
            let version = (version.major, version.minor, version.patch);
            let script = bridge::init_script(version, &target, updates, &token);
            app.manage::<Updates>(Updates::new(updates));
            app.manage(token);
            app.manage(target.clone());
            app.manage(scheme);
            app.manage(Handoff::default());
            app.manage(StartPage::default());
            app.manage(Badge::default());
            app.manage(Shown::default());
            app.manage(Availability::detect());
            let settings = preferences::load(app.handle());
            app.manage(settings);
            preferences::restore(app.handle());
            let at_login = std::env::args().any(|argument| argument == LOGIN_ARGUMENT);
            create_main_window(app.handle(), target, script, !at_login)?;
            notification::listen(app.handle());
            tray::create(app.handle())?;
            deeplink::listen(app.handle());
            if updates {
                update::start(app.handle());
            }
            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("the Cadenway desktop shell failed to start");
    app.run(|app, event| {
        // macOS: a click on the Dock icon shows the window closed to the tray.
        #[cfg(target_os = "macos")]
        if let tauri::RunEvent::Reopen { has_visible_windows: false, .. } = event {
            focus_main_window(app);
        }
        // A downloaded update is installed as the shell exits; the next launch runs it.
        if let tauri::RunEvent::Exit = event {
            update::install_on_exit(app);
        }
    });
}

fn create_main_window<R: Runtime>(
    app: &AppHandle<R>,
    target: AppTarget,
    bridge_script: String,
    visible: bool,
) -> tauri::Result<WebviewWindow<R>> {
    let opener = app.clone();
    let window_opener = app.clone();
    let title = app.config().product_name.clone().unwrap_or_else(|| "Cadenway".to_owned());
    let window = WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(1280.0, 800.0)
        .min_inner_size(960.0, 600.0)
        .visible(visible)
        // Runs before every page's own scripts; it installs the bridge only in the top frame of
        // the application's origin and does nothing anywhere else.
        .initialization_script(bridge_script)
        .on_navigation(move |requested| match navigation::decide(&target, requested) {
            Decision::Stay => true,
            Decision::External => {
                open_externally(&opener, requested);
                false
            }
            Decision::Block => false,
        })
        // An `open` link kept while the offline page connected is shown once the application
        // has loaded, even if it arrived after `connect` took the previous one.
        .on_page_load(|window, payload| {
            if payload.event() != PageLoadEvent::Finished {
                return;
            }
            let (Some(start), Some(handoff)) =
                (window.try_state::<StartPage>(), window.try_state::<Handoff>())
            else {
                return;
            };
            let pending =
                deeplink::pending_after_load(&start, payload.url(), handoff.is_redeeming());
            if let Some(url) = pending {
                let _ = window.navigate(url);
            }
        })
        .on_new_window(move |requested, _features| {
            if navigation::decide_new_window(&requested) == Decision::External {
                open_externally(&window_opener, &requested);
            }
            NewWindowResponse::Deny
        })
        .build()?;
    // Closing the window hides it in the tray while `closeToTray` is on; Quit, in the tray or the
    // application menu, still quits.
    let closing = window.clone();
    window.on_window_event(move |event| {
        if let WindowEvent::CloseRequested { api, .. } = event {
            let to_tray =
                closing.try_state::<Settings>().is_some_and(|settings| settings.closes_to_tray());
            if to_tray {
                api.prevent_close();
                let _ = closing.hide();
            }
        }
    });
    Ok(window)
}

fn open_externally<R: Runtime>(app: &AppHandle<R>, url: &Url) {
    // Only what `external_target` keeps leaves: a mail link loses fields such as `attach`.
    if let Some(address) = navigation::external_target(url) {
        // A link the system cannot open is dropped: the window has nothing useful to show instead.
        let _ = app.opener().open_url(address, None::<&str>);
    }
}

/// Brings the main window forward, shown again if it was closed to the tray: a second launch, a
/// deep link, a notification, the tray, the global shortcut.
pub(crate) fn focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    let Some(window) = app.get_webview_window(MAIN_WINDOW) else { return };
    let hidden = !window.is_visible().unwrap_or(true);
    let _ = window.unminimize();
    let _ = window.show();
    let _ = window.set_focus();
    // Windows drops the taskbar overlay with the hidden window's button; it is drawn again.
    if hidden
        && let (Some(badge), Some(settings)) =
            (app.try_state::<Badge>(), app.try_state::<Settings>())
    {
        badge.refresh(app, settings.shows_badge());
    }
}
