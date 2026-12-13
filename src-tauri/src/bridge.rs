//! The `window.cadenwayDesktop` bridge: its init script and the commands behind it, seven in
//! every build and three more in the builds that update themselves.
//!
//! The web application owns the contract (`DesktopBridge` in cadenway-webapp,
//! `src/app/core/desktop`); the shell implements version 1 of it in `bridge/src` and checks it
//! with `pnpm test:contract`. The script runs before every page of the main window and installs
//! the bridge only in the top frame of the build's application origin. The page is remote content,
//! so the bridge is the one exception to "no capability for remote content", fenced on every side:
//!
//! - the remote-app capability of the build (`capabilities/remote-app*.json`, chosen by the
//!   build's configuration) lets exactly the build's origin call exactly the `bridge` permission
//!   set (`permissions/bridge.toml`): these seven commands, nothing generic, no plugin; the
//!   builds with an updater add `capabilities/remote-app*-updates.json` and its `bridge-updates`
//!   set, the three update commands;
//! - each command requires the launch's [`BridgeToken`], which only the init script of the top
//!   frame holds, in its closure: a frame that reaches the IPC without that script (the Linux webview may
//!   give frames the IPC) cannot call them;
//! - each command checks again that it is called from the main window on that origin, with the
//!   origin's own scheme (not `blob:` or another wrapper of it);
//! - `take_verifier` answers only the completion page ([`is_completion_page`]);
//! - every argument is checked in Rust with the web application's own limits before anything
//!   happens, and anything else is refused: the commands only start or finish a sign-in
//!   ([`Handoff`]), open an `https:` or `mailto:` address after [`external_address`] checked it,
//!   show a notification ([`Notice`]) whose click opens a path of the application, put a count on
//!   the icon ([`parse_count`]), and read or change the shell's own settings ([`Patch`]).
//!
//! The update capabilities of the contract (`update.on-ready`, `update.restart`, `update.check`)
//! are offered only by a build with an updater ([`crate::update`]): the script lists them, and
//! `await_update`, `restart_to_update` and `check_for_updates` answer, only there; elsewhere the
//! commands answer `unavailable` and the web application listens to nothing and hides them. The
//! shell tells the page about a ready update through `await_update`, which the script calls and
//! which answers once an update other than the one the page has seen is ready: like every
//! command, only the token holder in the main window on the application's origin gets it, checked
//! again when it answers, and the script passes only a `major.minor.patch` version on.
//!
//! A debug build pointed elsewhere by `CADENWAY_APP_URL` gets the same capability for that address
//! at start-up ([`override_capability`]); a release build never does.

use serde::Serialize;
use serde_json::Value;
use subtle::ConstantTimeEq;
use tauri::ipc::CapabilityBuilder;
use tauri::{AppHandle, Runtime, State, WebviewWindow};
use tauri_plugin_opener::OpenerExt;
use url::Url;

use crate::badge::{Badge, parse_count};
use crate::deeplink::{self, is_completion_page};
use crate::handoff::{Handoff, SignInStart, random_secret};
use crate::navigation::{external_address, has_credentials};
use crate::notification::{self, Notice, Shown};
use crate::preferences::{self, Answer, Patch, Settings, System, WriteError};
use crate::target::AppTarget;
use crate::update::{self, Announced, Check, Moment, Seen, Updates};

/// The compiled init script, from `bridge/src/cadenway-desktop.ts` (`pnpm build:bridge`).
const SCRIPT: &str = include_str!("../../bridge/dist/cadenway-desktop.js");

/// What the compiled script holds in place of its configuration, once.
const CONFIG_PLACEHOLDER: &str = "__CADENWAY_DESKTOP_CONFIG__";

/// The application's permission set of the bridge commands (`permissions/bridge.toml`).
const PERMISSION_SET: &str = "bridge";

/// The permission set of the update commands, granted only by the builds with an updater.
const UPDATE_PERMISSION_SET: &str = "bridge-updates";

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
    /// An argument fails the web application's own checks, or names a setting this shell does
    /// not offer; the address may not leave the application.
    Refused,
    /// The system could not do it: open the address, show the notification, draw the badge, or
    /// apply or store a setting.
    Failed,
}

/// A secret drawn at each launch that every bridge command requires. Only the init script holds
/// it, in a closure the page cannot read; it is never logged, stored or printed (no `Debug`).
pub struct BridgeToken(String);

impl BridgeToken {
    /// Draws the launch's token from the operating system's random generator.
    pub fn generate() -> Option<Self> {
        random_secret().map(Self)
    }

    /// Compares a presented token in constant time.
    fn matches(&self, presented: &str) -> bool {
        bool::from(self.0.as_bytes().ct_eq(presented.as_bytes()))
    }
}

/// The init script of the main window: the compiled bridge with this build's version, as
/// `major.minor.patch` as the web application expects, its application origin, whether it
/// updates itself and the launch's token.
pub fn init_script(
    (major, minor, patch): (u64, u64, u64),
    target: &AppTarget,
    updates: bool,
    token: &BridgeToken,
) -> String {
    let config = serde_json::json!({
        "version": format!("{major}.{minor}.{patch}"),
        "origin": target.origin(),
        "updates": updates,
        "token": token.0,
    });
    SCRIPT.replacen(CONFIG_PLACEHOLDER, &config.to_string(), 1)
}

/// The remote-app capability for an address that no capability file names: a debug build's
/// `CADENWAY_APP_URL`. Same window, same permission sets, that origin only.
pub fn override_capability(target: &AppTarget, updates: bool) -> CapabilityBuilder {
    let capability = CapabilityBuilder::new(OVERRIDE_CAPABILITY)
        .remote(remote_pattern(target))
        .local(false)
        .window(crate::MAIN_WINDOW)
        .permission(PERMISSION_SET);
    if updates { capability.permission(UPDATE_PERMISSION_SET) } else { capability }
}

/// The URL pattern of every page of the application's origin, as the capability files write it.
fn remote_pattern(target: &AppTarget) -> String {
    format!("{}/*", target.origin())
}

/// Tells whether a call may use the bridge: the main window, showing the application's origin
/// with its own scheme (a `blob:` URL shares the origin of the page that made it).
pub fn is_bridge_caller(label: &str, url: &Url, target: &AppTarget) -> bool {
    label == crate::MAIN_WINDOW
        && url.scheme() == target.url().scheme()
        && target.is_same_origin(url)
        && !has_credentials(url)
}

/// Checks the token, then the window and its address; answers that address.
fn check_caller<R: Runtime>(
    window: &WebviewWindow<R>,
    target: &AppTarget,
    token: &BridgeToken,
    presented: &str,
) -> Result<Url, BridgeError> {
    if !token.matches(presented) {
        return Err(BridgeError::Forbidden);
    }
    // The capability already limits the commands to this origin; this check keeps that true if a
    // later capability widens the scope by mistake.
    let url = window.url().map_err(|_| BridgeError::Forbidden)?;
    let allowed = is_bridge_caller(window.label(), &url, target);
    if allowed { Ok(url) } else { Err(BridgeError::Forbidden) }
}

/// `beginSignIn`: starts a sign-in through the browser, replacing any pending one, and answers
/// the challenge and the state for the web application's sign-in page.
#[tauri::command]
pub fn begin_sign_in(
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    bridge_token: State<'_, BridgeToken>,
    handoff: State<'_, Handoff>,
    token: String,
) -> Result<SignInStart, BridgeError> {
    check_caller(&window, &target, &bridge_token, &token)?;
    handoff.begin().map_err(|_| BridgeError::Unavailable)
}

/// `takeVerifier`: the verifier of the sign-in whose callback the shell accepted, once, and only
/// to the completion page; `None` before that callback, after it was taken, or once the attempt
/// expired. Another page of the application is refused and leaves the attempt as it is.
#[tauri::command]
pub fn take_verifier(
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    bridge_token: State<'_, BridgeToken>,
    handoff: State<'_, Handoff>,
    token: String,
) -> Result<Option<String>, BridgeError> {
    let url = check_caller(&window, &target, &bridge_token, &token)?;
    if !is_completion_page(&url, &target) {
        return Err(BridgeError::Forbidden);
    }
    Ok(handoff.take_verifier())
}

/// `openExternal`: opens an absolute `https:` or `mailto:` address in the system browser or mail
/// client. Run off the main thread, as the operating system may take a moment to answer.
#[tauri::command(async)]
pub fn open_external(
    app: AppHandle,
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    bridge_token: State<'_, BridgeToken>,
    url: String,
    token: String,
) -> Result<(), BridgeError> {
    check_caller(&window, &target, &bridge_token, &token)?;
    let address = external_address(&url).ok_or(BridgeError::Refused)?;
    app.opener().open_url(address, None::<&str>).map_err(|_| BridgeError::Failed)
}

/// `notify`: shows a system notification `{ title, body, path }`; a click opens its path in the
/// window. Nothing is shown while the `notifications` setting is off. Run off the main thread, as
/// the system's notification service may take a moment to answer.
// A command receives each state and argument on its own; grouping them would hide what it reads.
#[tauri::command(async)]
#[allow(clippy::too_many_arguments)]
pub fn notify(
    app: AppHandle,
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    bridge_token: State<'_, BridgeToken>,
    settings: State<'_, Settings>,
    shown: State<'_, Shown>,
    title: Value,
    body: Value,
    path: Value,
    token: String,
) -> Result<(), BridgeError> {
    let page = check_caller(&window, &target, &bridge_token, &token)?;
    let notice = Notice::parse(&title, &body, &path).ok_or(BridgeError::Refused)?;
    // The same resolver opens the path at click time: a notification it could not open is refused.
    let locale = deeplink::locale_of(Some(&page), &target);
    deeplink::destination(&target, locale, &notice.path).ok_or(BridgeError::Refused)?;
    if !settings.notifies() || notification::show(&app, &shown, notice) {
        Ok(())
    } else {
        Err(BridgeError::Failed)
    }
}

/// `setBadge`: puts an unread count on the application icon; 0 clears it. Kept but not shown
/// while the `badge` setting is off.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub fn set_badge(
    app: AppHandle,
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    bridge_token: State<'_, BridgeToken>,
    settings: State<'_, Settings>,
    badge: State<'_, Badge>,
    count: Value,
    token: String,
) -> Result<(), BridgeError> {
    check_caller(&window, &target, &bridge_token, &token)?;
    let count = parse_count(&count).ok_or(BridgeError::Refused)?;
    if badge.set(&app, count, settings.shows_badge()) { Ok(()) } else { Err(BridgeError::Failed) }
}

/// `getPreferences`: the settings in effect. Run off the main thread, as reading the login item
/// asks the system.
#[tauri::command(async)]
pub fn get_preferences(
    app: AppHandle,
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    bridge_token: State<'_, BridgeToken>,
    settings: State<'_, Settings>,
    token: String,
) -> Result<Answer, BridgeError> {
    check_caller(&window, &target, &bridge_token, &token)?;
    Ok(preferences::read(&System::new(&app), &settings))
}

/// `setPreferences`: puts a change of settings in effect, stores it and answers the settings
/// then in effect. Run off the main thread: on macOS the shortcut plugin waits for the main
/// thread to register the combination.
#[tauri::command(async)]
pub fn set_preferences(
    app: AppHandle,
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    bridge_token: State<'_, BridgeToken>,
    settings: State<'_, Settings>,
    patch: Value,
    token: String,
) -> Result<Answer, BridgeError> {
    check_caller(&window, &target, &bridge_token, &token)?;
    let patch = Patch::parse(&patch).ok_or(BridgeError::Refused)?;
    let system = System::new(&app);
    preferences::write(&system, &settings, &patch).map_err(|error| match error {
        WriteError::Unavailable => BridgeError::Refused,
        WriteError::Failed => BridgeError::Failed,
    })?;
    Ok(preferences::read(&system, &settings))
}

/// The update state of a build that updates itself; `unavailable` in any other build.
fn enabled_updates<'a>(updates: &'a State<'_, Updates>) -> Result<&'a Updates, BridgeError> {
    if updates.is_enabled() { Ok(updates.inner()) } else { Err(BridgeError::Unavailable) }
}

/// `checkForUpdates`: asks the feed now and answers `up-to-date`, `downloading`, `ready` or
/// `unavailable`; a different version downloads in the background.
#[tauri::command]
pub async fn check_for_updates(
    app: AppHandle,
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    bridge_token: State<'_, BridgeToken>,
    updates: State<'_, Updates>,
    token: String,
) -> Result<Check, BridgeError> {
    check_caller(&window, &target, &bridge_token, &token)?;
    enabled_updates(&updates)?;
    Ok(update::check(&app).await)
}

/// `restartToUpdate`: installs the downloaded update and restarts the shell; refused when none is
/// ready, the feed having withdrawn it included.
#[tauri::command(async)]
pub fn restart_to_update(
    app: AppHandle,
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    bridge_token: State<'_, BridgeToken>,
    updates: State<'_, Updates>,
    token: String,
) -> Result<(), BridgeError> {
    check_caller(&window, &target, &bridge_token, &token)?;
    let pending = enabled_updates(&updates)?.take_ready().ok_or(BridgeError::Refused)?;
    if !pending.install(Moment::Restart) {
        return Err(BridgeError::Failed);
    }
    app.restart()
}

/// What `onUpdateReady` listens with: answers `{ version }` once an update other than `seen` (the
/// version the page already announced, or `null`) is ready, at once when one already is; `null`
/// after [`update::WAIT_LIMIT`], or once a reloaded page waits in its place, so the script asks
/// again only while it has listeners. The caller is checked again when it answers: a window that
/// left the application gets nothing.
#[tauri::command]
pub async fn await_update(
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    bridge_token: State<'_, BridgeToken>,
    updates: State<'_, Updates>,
    seen: Value,
    token: String,
) -> Result<Option<Announced>, BridgeError> {
    check_caller(&window, &target, &bridge_token, &token)?;
    let seen = Seen::parse(&seen).ok_or(BridgeError::Refused)?;
    let ready = enabled_updates(&updates)?.next_ready(&seen, update::WAIT_LIMIT).await;
    check_caller(&window, &target, &bridge_token, &token)?;
    Ok(ready.map(|version| Announced { version }))
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    /// The bridge's commands in every build, in the order of `permissions/bridge.toml`.
    const COMMANDS: [&str; 7] = [
        "begin_sign_in",
        "take_verifier",
        "open_external",
        "notify",
        "set_badge",
        "get_preferences",
        "set_preferences",
    ];

    /// The update commands of the builds with an updater, in the order of their set.
    const UPDATE_COMMANDS: [&str; 3] = ["await_update", "restart_to_update", "check_for_updates"];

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

    /// The configuration of each build: staging, production and `pnpm dev`, then the staging and
    /// production builds of the release workflow, before it adds the updater's public key.
    fn builds() -> [(&'static str, Value); 5] {
        let staging = parsed(include_str!("../tauri.conf.json"));
        let mut production = staging.clone();
        merge(&mut production, &parsed(include_str!("../tauri.production.conf.json")));
        let mut dev = staging.clone();
        merge(&mut dev, &parsed(include_str!("../tauri.dev.conf.json")));
        let mut staging_release = staging.clone();
        merge(&mut staging_release, &parsed(include_str!("../tauri.updater.conf.json")));
        let mut production_release = production.clone();
        merge(
            &mut production_release,
            &parsed(include_str!("../tauri.production.updater.conf.json")),
        );
        [
            ("staging", staging),
            ("production", production),
            ("dev", dev),
            ("staging release", staging_release),
            ("production release", production_release),
        ]
    }

    fn capability_files() -> Vec<Value> {
        vec![
            parsed(include_str!("../capabilities/offline-page.json")),
            parsed(include_str!("../capabilities/remote-app.json")),
            parsed(include_str!("../capabilities/remote-app-production.json")),
            parsed(include_str!("../capabilities/remote-app-updates.json")),
            parsed(include_str!("../capabilities/remote-app-production-updates.json")),
        ]
    }

    /// The `permissions = [...]` line of each set of `permissions/bridge.toml`, in order.
    fn granted_sets() -> Vec<&'static str> {
        include_str!("../permissions/bridge.toml")
            .lines()
            .filter(|line| line.starts_with("permissions = "))
            .collect()
    }

    fn permission_line(commands: &[&str]) -> String {
        let names: Vec<String> =
            commands.iter().map(|command| format!("allow-{}", command.replace('_', "-"))).collect();
        format!("permissions = {}", json!(names)).replace(',', ", ")
    }

    #[test]
    fn requires_the_launch_token() {
        let token = BridgeToken::generate().unwrap();
        let presented = token.0.clone();
        assert!(token.matches(&presented));
        for other in [String::new(), presented[1..].to_owned(), format!("{presented}x")] {
            assert!(!token.matches(&other), "{other}");
        }
        let another = BridgeToken::generate().unwrap();
        assert!(!token.matches(&another.0), "each launch draws its own token");
    }

    #[test]
    fn configures_the_script_with_the_version_and_the_origin() {
        let token = BridgeToken("dG9rZW4".into());
        let script = init_script((1, 2, 3), &target(), false, &token);
        assert!(script.contains(r#""token":"dG9rZW4""#), "{script}");
        assert!(!script.contains(CONFIG_PLACEHOLDER));
        // Key order depends on serde_json's features; each pair is checked on its own.
        assert!(script.contains(r#""version":"1.2.3""#), "{script}");
        assert!(script.contains(r#""origin":"https://app.staging.cadenway.com""#), "{script}");
        assert!(script.contains(r#""updates":false"#), "{script}");
        assert_eq!(SCRIPT.matches(CONFIG_PLACEHOLDER).count(), 1);
        let updating = init_script((1, 2, 3), &target(), true, &token);
        assert!(updating.contains(r#""updates":true"#), "{updating}");
    }

    #[test]
    fn the_script_checks_its_origin_and_calls_only_the_bridge_commands() {
        assert!(SCRIPT.contains("location.origin !== config.origin"));
        assert!(SCRIPT.contains("delete config.token"));
        for command in COMMANDS.iter().chain(&UPDATE_COMMANDS) {
            assert!(SCRIPT.contains(&format!("call('{command}'")), "{command}");
        }
        assert_eq!(SCRIPT.matches("call('").count(), COMMANDS.len() + UPDATE_COMMANDS.len());
        // The update capabilities are listed only when the shell says it updates itself.
        assert!(SCRIPT.contains("config.updates === true"));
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
            "blob:https://app.staging.cadenway.com/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0",
        ] {
            assert!(!is_bridge_caller("main", &url(value), &target()), "{value}");
        }
        let app = url("https://app.staging.cadenway.com/");
        assert!(!is_bridge_caller("other", &app, &target()));
        // Why the scheme counts: a blob URL carries the origin of the page that created it.
        let blob =
            url("blob:https://app.staging.cadenway.com/0b1c2d3e-4f50-6172-8394-a5b6c7d8e9f0");
        assert!(target().is_same_origin(&blob));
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
            let updates = build.ends_with("release");
            assert_eq!(enabled.len(), if updates { 3 } else { 2 }, "{build}");
            assert_eq!(remote.len(), enabled.len() - 1, "{build}");
            for file in &remote {
                assert_eq!(file["remote"], json!({ "urls": [format!("{origin}/*")] }), "{build}");
                assert_eq!(file["local"], json!(false), "{build}");
                assert_eq!(file["windows"], json!([crate::MAIN_WINDOW]), "{build}");
            }
            assert_eq!(remote[0]["permissions"], json!([PERMISSION_SET]), "{build}");
            if updates {
                assert_eq!(remote[1]["permissions"], json!([UPDATE_PERMISSION_SET]), "{build}");
            }
        }
    }

    #[test]
    fn the_merged_configurations_enable_each_build_own_capabilities() {
        // An overlay replaces the list it overrides instead of adding to it.
        let expected = [
            ("staging", json!(["offline-page", "remote-app"]), "cadenway-staging"),
            ("production", json!(["offline-page", "remote-app-production"]), "cadenway"),
            ("dev", json!(["offline-page", "remote-app"]), "cadenway-dev"),
            (
                "staging release",
                json!(["offline-page", "remote-app", "remote-app-updates"]),
                "cadenway-staging",
            ),
            (
                "production release",
                json!(["offline-page", "remote-app-production", "remote-app-production-updates"]),
                "cadenway",
            ),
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
    }

    #[test]
    fn each_build_installs_as_its_own_application() {
        // Builds installed side by side keep their own data, their own links and, on Linux, their
        // own link handler, which the deep-link plugin names after the executable.
        let expected = [
            (
                "staging",
                "com.cadenway.desktop.staging",
                "cadenway-desktop-staging",
                "Cadenway Staging",
            ),
            ("production", "com.cadenway.desktop", "cadenway-desktop", "Cadenway"),
            ("dev", "com.cadenway.desktop.dev", "cadenway-desktop-dev", "Cadenway Dev"),
            (
                "staging release",
                "com.cadenway.desktop.staging",
                "cadenway-desktop-staging",
                "Cadenway Staging",
            ),
            ("production release", "com.cadenway.desktop", "cadenway-desktop", "Cadenway"),
        ];
        let builds = builds();
        for ((build, config), (name, identifier, binary, product)) in builds.iter().zip(expected) {
            assert_eq!(*build, name);
            assert_eq!(config["identifier"], json!(identifier), "{build}");
            assert_eq!(config["mainBinaryName"], json!(binary), "{build}");
            assert_eq!(config["productName"], json!(product), "{build}");
        }
        // A release build is the build it updates; the three others never share an installation.
        for field in ["/identifier", "/mainBinaryName", "/productName", "/plugins/deep-link"] {
            let values: Vec<&Value> =
                builds[..3].iter().map(|(_, config)| config.pointer(field).unwrap()).collect();
            for (index, value) in values.iter().enumerate() {
                assert!(!values[index + 1..].contains(value), "{field} is shared: {value}");
            }
        }
    }

    #[test]
    fn only_the_release_builds_update_themselves_from_their_own_feed() {
        let key =
            json!({ "plugins": { "updater": { "pubkey": "added by the release workflow" } } });
        for (build, config) in builds() {
            let updater = config.pointer("/plugins/updater");
            if !build.ends_with("release") {
                assert_eq!(updater, None, "{build} has no updater");
                assert_eq!(config.pointer("/bundle/createUpdaterArtifacts"), None, "{build}");
                continue;
            }
            // The domain of the build's application: app.<domain> → updates.<domain>.
            let app_url = config.pointer("/plugins/cadenway/appUrl").unwrap().as_str().unwrap();
            let host = Url::parse(app_url).unwrap().host_str().unwrap().to_owned();
            let domain = host.strip_prefix("app.").unwrap();
            let feed = format!("https://updates.{domain}/desktop/update.json");
            let updater = updater.unwrap();
            assert_eq!(updater["endpoints"], json!([feed]), "{build}");
            assert_eq!(updater["requireSignedVersion"], json!(true), "{build}");
            assert_eq!(updater["windows"], json!({ "installMode": "passive" }), "{build}");
            assert_eq!(config.pointer("/bundle/createUpdaterArtifacts"), Some(&json!(true)));
            // The repository holds no key: without the workflow's, the build has no updater.
            assert_eq!(updater.get("pubkey"), None, "{build}");
            assert!(!update::is_configured(Some(updater)), "{build}");
            let mut released = config.clone();
            merge(&mut released, &key);
            assert!(update::is_configured(released.pointer("/plugins/updater")), "{build}");
        }
    }

    #[test]
    fn merges_like_json_merge_patch() {
        let mut list = json!({ "a": [1, 2], "b": { "c": 1, "d": 2 } });
        merge(&mut list, &json!({ "a": [3], "b": { "d": null } }));
        assert_eq!(list, json!({ "a": [3], "b": { "c": 1 } }));
    }

    #[test]
    fn only_the_bridge_sets_reach_remote_content() {
        for file in capability_files() {
            if file.get("remote").is_some() {
                let identifier = file["identifier"].as_str().unwrap();
                let set = if identifier.ends_with("-updates") {
                    UPDATE_PERMISSION_SET
                } else {
                    PERMISSION_SET
                };
                assert_eq!(file["permissions"], json!([set]), "{file}");
                assert_eq!(file["local"], json!(false), "{file}");
            } else {
                assert_eq!(file["permissions"], json!(["allow-connect"]), "{file}");
            }
        }
        assert_eq!(granted_sets(), [permission_line(&COMMANDS), permission_line(&UPDATE_COMMANDS)]);
        let sets = include_str!("../permissions/bridge.toml");
        assert!(sets.contains(&format!("identifier = \"{PERMISSION_SET}\"")));
        assert!(sets.contains(&format!("identifier = \"{UPDATE_PERMISSION_SET}\"")));
    }

    #[test]
    fn refuses_with_a_reason_the_bridge_can_read() {
        let value = serde_json::to_value(BridgeError::Refused).unwrap();
        assert_eq!(value, json!({ "reason": "refused" }));
        let value = serde_json::to_value(BridgeError::Failed).unwrap();
        assert_eq!(value, json!({ "reason": "failed" }));
    }

    #[test]
    fn serializes_a_reason_the_bridge_can_read() {
        let value = serde_json::to_value(BridgeError::Forbidden).unwrap();
        assert_eq!(value, json!({ "reason": "forbidden" }));
        let value = serde_json::to_value(BridgeError::Unavailable).unwrap();
        assert_eq!(value, json!({ "reason": "unavailable" }));
    }
}
