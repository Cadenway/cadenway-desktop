//! The Cadenway desktop shell: one window that shows the remote web application.
//!
//! The shell embeds no application screen. It opens the bundled offline page, which asks
//! [`connect::connect`] to probe the application and send the window there; it keeps every
//! top-level navigation on the allowlist of [`navigation`], sends other links to the system
//! browser, keeps a single instance and restores the window's size and position. It gives the
//! application's own origin the `window.cadenwayDesktop` bridge ([`bridge`]) for the sign-in
//! through the system browser ([`handoff`]), whose callback, like the `open` links, arrives as a
//! deep link of the build's scheme ([`deeplink`]).

mod bridge;
mod connect;
mod deeplink;
mod handoff;
mod navigation;
mod target;

use tauri::webview::{NewWindowResponse, PageLoadEvent};
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::bridge::BridgeToken;
use crate::deeplink::{LinkScheme, StartPage};
use crate::handoff::Handoff;
use crate::navigation::Decision;
use crate::target::AppTarget;

/// Label of the only window.
pub(crate) const MAIN_WINDOW: &str = "main";

/// Starts the shell and blocks until it exits.
///
/// # Panics
///
/// Panics when Tauri cannot create the event loop or the window: the process has nothing to
/// show, so it stops with the reason instead of running without a window.
pub fn run() {
    tauri::Builder::default()
        // Registered first, as the plugin requires: a second launch focuses the running window
        // and exits instead of opening another one. With its `deep-link` feature, the link a
        // second launch carries (Windows, Linux) reaches the deep-link plugin's handler first.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| focus_main_window(app)))
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_window_state::Builder::default().build())
        // The plugin's own handling of `target="_blank"` clicks calls its `open_url` command, which
        // remote pages are not allowed to invoke: the click would be lost. Off, the click reaches
        // `on_new_window`, which opens allowed links from Rust without any remote IPC.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .invoke_handler(tauri::generate_handler![
            connect::connect,
            bridge::begin_sign_in,
            bridge::take_verifier,
            bridge::open_external,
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
            // The capability files name the configured address only; a debug build sent elsewhere
            // grants the bridge to that origin instead.
            if cfg!(debug_assertions) && configured.as_ref() != Some(&target) {
                app.add_capability(bridge::override_capability(&target))?;
            }
            let token = BridgeToken::generate().ok_or("the system's random generator failed")?;
            let version = &app.package_info().version;
            let version = (version.major, version.minor, version.patch);
            let script = bridge::init_script(version, &target, &token);
            app.manage(token);
            app.manage(target.clone());
            app.manage(scheme);
            app.manage(Handoff::default());
            app.manage(StartPage::default());
            create_main_window(app.handle(), target, script)?;
            deeplink::listen(app.handle());
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("the Cadenway desktop shell failed to start");
}

fn create_main_window<R: Runtime>(
    app: &AppHandle<R>,
    target: AppTarget,
    bridge_script: String,
) -> tauri::Result<WebviewWindow<R>> {
    let opener = app.clone();
    let window_opener = app.clone();
    let title = app.config().product_name.clone().unwrap_or_else(|| "Cadenway".to_owned());
    WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(1280.0, 800.0)
        .min_inner_size(960.0, 600.0)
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
        .build()
}

fn open_externally<R: Runtime>(app: &AppHandle<R>, url: &Url) {
    // Only what `external_target` keeps leaves: a mail link loses fields such as `attach`.
    if let Some(address) = navigation::external_target(url) {
        // A link the system cannot open is dropped: the window has nothing useful to show instead.
        let _ = app.opener().open_url(address, None::<&str>);
    }
}

/// Brings the main window forward: a second launch, a deep link.
pub(crate) fn focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}
