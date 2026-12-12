//! The `window.cadenwayDesktop` bridge: its init script and the three commands behind it.
//!
//! The web application owns the contract (`DesktopBridge` in cadenway-webapp,
//! `src/app/core/desktop`); the shell implements version 1 of it in `bridge/src` and checks it
//! with `pnpm test:contract`. The script runs before every page of the main window and installs
//! the bridge only in the top frame of the build's application origin. The page is remote content,
//! so the bridge is the one exception to "no capability for remote content", fenced on every side:
//!
//! - the remote-app capability of the build (`capabilities/remote-app*.json`, chosen by the
//!   build's configuration) lets exactly the build's origin call exactly the `bridge` permission
//!   set (`permissions/bridge.toml`): these three commands, nothing generic, no plugin;
//! - each command checks again that it is called from the main window on that origin;
//! - the commands only start or finish a sign-in ([`Handoff`]) and open an `https:` or `mailto:`
//!   address after [`external_address`] checked it, as the web application already did.
//!
//! A debug build pointed elsewhere by `CADENWAY_APP_URL` gets the same capability for that address
//! at start-up ([`override_capability`]); a release build never does.

use serde::Serialize;
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Runtime, State, WebviewWindow};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::handoff::{Handoff, SignInStart};
use crate::navigation::{external_address, has_credentials};
use crate::target::AppTarget;

/// The compiled init script, from `bridge/src/cadenway-desktop.ts` (`pnpm build:bridge`).
const SCRIPT: &str = include_str!("../../bridge/dist/cadenway-desktop.js");

/// What the compiled script holds in place of its configuration, once.
const CONFIG_PLACEHOLDER: &str = "__CADENWAY_DESKTOP_CONFIG__";

/// The application's permission set of the bridge commands (`permissions/bridge.toml`).
const PERMISSION_SET: &str = "bridge";

/// Identifier of the capability a debug build adds for an overridden address.
const OVERRIDE_CAPABILITY: &str = "remote-app-override";

/// Why a bridge command refused; the bridge rejects with it, the web application shows its own
/// message.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "reason", rename_all = "kebab-case")]
pub enum BridgeError {
    /// The caller is not the main window on the application's origin.
    Forbidden,
    /// The sign-in could not start: the operating system's random generator failed.
    Unavailable,
    /// The address may not leave the application.
    Refused,
    /// The system could not open the address.
    Failed,
}

/// The init script of the main window: the compiled bridge with this build's version, as
/// `major.minor.patch` as the web application expects, and its application origin.
pub fn init_script(major: u64, minor: u64, patch: u64, target: &AppTarget) -> String {
    let config = serde_json::json!({
        "version": format!("{major}.{minor}.{patch}"),
        "origin": target.origin(),
    });
    SCRIPT.replacen(CONFIG_PLACEHOLDER, &config.to_string(), 1)
}

/// The remote-app capability for an address that no capability file names: a debug build's
/// `CADENWAY_APP_URL`. Same window, same permission set, that origin only.
pub fn override_capability(target: &AppTarget) -> CapabilityBuilder {
    CapabilityBuilder::new(OVERRIDE_CAPABILITY)
        .remote(remote_pattern(target))
        .local(false)
        .window(crate::MAIN_WINDOW)
        .permission(PERMISSION_SET)
}

/// The URL pattern of every page of the application's origin, as the capability files write it.
fn remote_pattern(target: &AppTarget) -> String {
    format!("{}/*", target.origin())
}

/// Tells whether a call may use the bridge: the main window, showing the application's origin.
pub fn is_bridge_caller(label: &str, url: &Url, target: &AppTarget) -> bool {
    label == crate::MAIN_WINDOW && target.is_same_origin(url) && !has_credentials(url)
}

fn check_caller<R: Runtime>(
    window: &WebviewWindow<R>,
    target: &AppTarget,
) -> Result<(), BridgeError> {
    // The capability already limits the commands to this origin; this check keeps that true if a
    // later capability widens the scope by mistake.
    let url = window.url().map_err(|_| BridgeError::Forbidden)?;
    let allowed = is_bridge_caller(window.label(), &url, target);
    if allowed { Ok(()) } else { Err(BridgeError::Forbidden) }
}

/// `beginSignIn`: starts a sign-in through the browser, replacing any pending one, and answers
/// the challenge and the state for the web application's sign-in page.
#[tauri::command]
pub fn begin_sign_in(
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    handoff: State<'_, Handoff>,
) -> Result<SignInStart, BridgeError> {
    check_caller(&window, &target)?;
    handoff.begin().map_err(|_| BridgeError::Unavailable)
}

/// `takeVerifier`: the verifier of the sign-in whose callback the shell accepted, once; `None`
/// before that callback, after it was taken, or once the attempt expired.
#[tauri::command]
pub fn take_verifier(
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    handoff: State<'_, Handoff>,
) -> Result<Option<String>, BridgeError> {
    check_caller(&window, &target)?;
    Ok(handoff.take_verifier())
}

/// `openExternal`: opens an absolute `https:` or `mailto:` address in the system browser or mail
/// client. Run off the main thread, as the operating system may take a moment to answer.
#[tauri::command(async)]
pub fn open_external(
    app: AppHandle,
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    url: String,
) -> Result<(), BridgeError> {
    check_caller(&window, &target)?;
    let address = external_address(&url).ok_or(BridgeError::Refused)?;
    app.opener().open_url(address, None::<&str>).map_err(|_| BridgeError::Failed)
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    fn target() -> AppTarget {
        AppTarget::parse("https://app.staging.cadenway.com/", false).unwrap()
    }

    fn parsed(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }

    /// Applies a `--config` file the way the Tauri CLI and tauri-build do (`json_patch::merge`,
    /// RFC 7396): objects merge key by key, anything else, arrays included, replaces.
    fn merge(base: &mut Value, patch: &Value) {
        let (Value::Object(base), Value::Object(patch)) = (&mut *base, patch) else {
            *base = patch.clone();
            return;
        };
        for (key, value) in patch {
            if value.is_null() {
                base.remove(key);
            } else {
                merge(base.entry(key.as_str()).or_insert(Value::Null), value);
            }
        }
    }

    /// The configuration of each build: staging, production, and `pnpm dev`.
    fn builds() -> [(&'static str, Value); 3] {
        let staging = parsed(include_str!("../tauri.conf.json"));
        let mut production = staging.clone();
        merge(&mut production, &parsed(include_str!("../tauri.production.conf.json")));
        let mut dev = staging.clone();
        merge(&mut dev, &parsed(include_str!("../tauri.dev.conf.json")));
        [("staging", staging), ("production", production), ("dev", dev)]
    }

    fn capability_files() -> Vec<Value> {
        vec![
            parsed(include_str!("../capabilities/offline-page.json")),
            parsed(include_str!("../capabilities/remote-app.json")),
            parsed(include_str!("../capabilities/remote-app-production.json")),
        ]
    }

    #[test]
    fn configures_the_script_with_the_version_and_the_origin() {
        let script = init_script(1, 2, 3, &target());
        assert!(!script.contains(CONFIG_PLACEHOLDER));
        // Key order depends on serde_json's features; each pair is checked on its own.
        assert!(script.contains(r#""version":"1.2.3""#), "{script}");
        assert!(script.contains(r#""origin":"https://app.staging.cadenway.com""#), "{script}");
        assert_eq!(SCRIPT.matches(CONFIG_PLACEHOLDER).count(), 1);
    }

    #[test]
    fn the_script_checks_its_origin_and_calls_only_the_bridge_commands() {
        assert!(SCRIPT.contains("location.origin !== config.origin"));
        for command in ["'begin_sign_in'", "'take_verifier'", "'open_external'"] {
            assert!(SCRIPT.contains(command), "{command}");
        }
        assert_eq!(SCRIPT.matches("call('").count(), 3);
    }

    #[test]
    fn serves_the_main_window_on_the_application_origin_only() {
        let url = |value: &str| Url::parse(value).unwrap();
        assert!(is_bridge_caller("main", &url("https://app.staging.cadenway.com/en/"), &target()));
        for value in [
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "https://checkout.stripe.com/c/pay/cs_test",
            "https://app.cadenway.com/",
            "http://app.staging.cadenway.com/",
            "https://app.staging.cadenway.com:8443/",
            "https://evil.app.staging.cadenway.com/",
            "https://user:secret@app.staging.cadenway.com/",
            "about:blank",
        ] {
            assert!(!is_bridge_caller("main", &url(value), &target()), "{value}");
        }
        let app = url("https://app.staging.cadenway.com/");
        assert!(!is_bridge_caller("other", &app, &target()));
    }

    #[test]
    fn grants_an_overridden_address_its_own_origin() {
        let local = AppTarget::parse("http://app.cadenway.localhost/", true).unwrap();
        assert_eq!(remote_pattern(&local), "http://app.cadenway.localhost/*");
        assert_eq!(remote_pattern(&target()), "https://app.staging.cadenway.com/*");
    }

    #[test]
    fn each_build_grants_the_bridge_to_its_own_origin_only() {
        let files = capability_files();
        for (build, config) in builds() {
            let app_url = config.pointer("/plugins/cadenway/appUrl").unwrap().as_str().unwrap();
            let origin = AppTarget::parse(app_url, false).unwrap().origin();
            let enabled = config.pointer("/app/security/capabilities").unwrap().as_array().unwrap();
            let enabled: Vec<&Value> = enabled
                .iter()
                .map(|identifier| {
                    files.iter().find(|file| file["identifier"] == *identifier).unwrap()
                })
                .collect();
            let remote: Vec<&Value> =
                enabled.iter().copied().filter(|file| file.get("remote").is_some()).collect();
            assert_eq!(enabled.len(), 2, "{build}");
            assert_eq!(remote.len(), 1, "{build}");
            assert_eq!(remote[0]["remote"], json!({ "urls": [format!("{origin}/*")] }), "{build}");
            assert_eq!(remote[0]["local"], json!(false), "{build}");
            assert_eq!(remote[0]["windows"], json!([crate::MAIN_WINDOW]), "{build}");
            assert_eq!(remote[0]["permissions"], json!([PERMISSION_SET]), "{build}");
        }
    }

    #[test]
    fn the_merged_configurations_enable_each_build_own_capabilities() {
        // The production overlay replaces the staging list instead of adding to it.
        let expected = [
            ("staging", json!(["offline-page", "remote-app"]), "cadenway-staging"),
            ("production", json!(["offline-page", "remote-app-production"]), "cadenway"),
            ("dev", json!(["offline-page", "remote-app"]), "cadenway-dev"),
        ];
        for ((build, config), (name, capabilities, scheme)) in builds().into_iter().zip(expected) {
            assert_eq!(build, name);
            assert_eq!(
                config.pointer("/app/security/capabilities"),
                Some(&capabilities),
                "{build}"
            );
            let schemes = config.pointer("/plugins/deep-link/desktop/schemes");
            assert_eq!(schemes, Some(&json!([scheme])), "{build}");
        }
        let mut list = json!({ "a": [1, 2], "b": { "c": 1, "d": 2 } });
        merge(&mut list, &json!({ "a": [3], "b": { "d": null } }));
        assert_eq!(list, json!({ "a": [3], "b": { "c": 1 } }));
    }

    #[test]
    fn only_the_bridge_set_reaches_remote_content() {
        for file in capability_files() {
            if file.get("remote").is_some() {
                assert_eq!(file["permissions"], json!([PERMISSION_SET]), "{file}");
                assert_eq!(file["local"], json!(false), "{file}");
            } else {
                assert_eq!(file["permissions"], json!(["allow-connect"]), "{file}");
            }
        }
        let set = include_str!("../permissions/bridge.toml");
        let granted = set.lines().find(|line| line.starts_with("permissions = ")).unwrap();
        let expected = ["allow-begin-sign-in", "allow-take-verifier", "allow-open-external"];
        assert_eq!(granted, format!("permissions = {}", json!(expected)).replace(',', ", "));
    }

    #[test]
    fn serializes_a_reason_the_bridge_can_read() {
        let value = serde_json::to_value(BridgeError::Forbidden).unwrap();
        assert_eq!(value, json!({ "reason": "forbidden" }));
        let value = serde_json::to_value(BridgeError::Unavailable).unwrap();
        assert_eq!(value, json!({ "reason": "unavailable" }));
    }
}
