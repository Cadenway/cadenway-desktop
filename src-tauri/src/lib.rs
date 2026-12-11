//! The Cadenway desktop shell: one window that shows the remote web application.
//!
//! The shell embeds no application screen. It opens the bundled offline page, which asks
//! [`connect::connect`] to probe the application and send the window there; it keeps every
//! top-level navigation on the allowlist of [`navigation`], sends other links to the system
//! browser, keeps a single instance and restores the window's size and position.

mod connect;
mod navigation;
mod target;

use tauri::webview::NewWindowResponse;
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindow, WebviewWindowBuilder};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::navigation::Decision;
use crate::target::AppTarget;

/// Label of the only window.
const MAIN_WINDOW: &str = "main";

/// Starts the shell and blocks until it exits.
///
/// # Panics
///
/// Panics when Tauri cannot create the event loop or the window: the process has nothing to
/// show, so it stops with the reason instead of running without a window.
pub fn run() {
    tauri::Builder::default()
        // Registered first, as the plugin requires: a second launch focuses the running window
        // and exits instead of opening another one.
        .plugin(tauri_plugin_single_instance::init(|app, _args, _cwd| focus_main_window(app)))
        .plugin(tauri_plugin_window_state::Builder::default().build())
        // The plugin's own handling of `target="_blank"` clicks calls its `open_url` command, which
        // remote pages are not allowed to invoke: the click would be lost. Off, the click reaches
        // `on_new_window`, which opens allowed links from Rust without any remote IPC.
        .plugin(tauri_plugin_opener::Builder::new().open_js_links_on_click(false).build())
        .invoke_handler(tauri::generate_handler![connect::connect])
        .setup(|app| {
            let override_url = if cfg!(debug_assertions) {
                std::env::var(target::OVERRIDE_VARIABLE).ok()
            } else {
                None
            };
            let target =
                AppTarget::resolve(app.config().plugins.0.get(target::CONFIG_KEY), override_url)?;
            create_main_window(app.handle(), target.clone())?;
            app.manage(target);
            Ok(())
        })
        .run(tauri::generate_context!())
        .expect("the Cadenway desktop shell failed to start");
}

fn create_main_window<R: Runtime>(
    app: &AppHandle<R>,
    target: AppTarget,
) -> tauri::Result<WebviewWindow<R>> {
    let opener = app.clone();
    let window_opener = app.clone();
    let title = app.config().product_name.clone().unwrap_or_else(|| "Cadenway".to_owned());
    WebviewWindowBuilder::new(app, MAIN_WINDOW, WebviewUrl::App("index.html".into()))
        .title(title)
        .inner_size(1280.0, 800.0)
        .min_inner_size(960.0, 600.0)
        .on_navigation(move |requested| match navigation::decide(&target, requested) {
            Decision::Stay => true,
            Decision::External => {
                open_externally(&opener, requested);
                false
            }
            Decision::Block => false,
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
    // A link the system cannot open is dropped: the window has nothing useful to show instead.
    let _ = app.opener().open_url(url.as_str(), None::<&str>);
}

fn focus_main_window<R: Runtime>(app: &AppHandle<R>) {
    if let Some(window) = app.get_webview_window(MAIN_WINDOW) {
        let _ = window.unminimize();
        let _ = window.show();
        let _ = window.set_focus();
    }
}
