//! The links the system hands the shell: `<scheme>://auth/callback` and `<scheme>://open`.
//!
//! Each build registers its own scheme with `tauri-plugin-deep-link` (`plugins.deep-link` of its
//! configuration): `cadenway` for production, `cadenway-staging` for staging and `cadenway-dev`
//! for `pnpm dev`, so builds installed side by side never take each other's links. On macOS a link
//! reaches the running shell as an event; on Windows and Linux it starts a second process, which
//! the single-instance plugin (its `deep-link` feature) hands to the running one before exiting.
//! A link that started the shell is read once at start-up. Every link goes through [`handle`].
//!
//! - `auth/callback?code=…&state=…` ends a sign-in through the browser (the desktop sign-in
//!   contract, step 3): the code must have the contract's shape and the state must be the one the
//!   shell issued ([`Handoff::accept_callback`]). The window then opens the web application's
//!   completion page with the code in the fragment, which never reaches a server, and the page
//!   takes the verifier through the bridge, which hands it only to that page
//!   ([`is_completion_page`]). If the window cannot open the page, the attempt is cancelled. The
//!   code and the state are never logged, nor printed by `Debug`.
//! - `open?path=/…` brings the window forward on a path of the application: a relative path only,
//!   resolved against the application's origin and kept only when it stays on it; never a URL.
//!   While an accepted callback waits for the completion page, `open` links are ignored, so a
//!   forged link cannot move the window during that time. A link that arrives while the window
//!   shows the offline page is kept ([`StartPage`]) and opened once the application loads, even
//!   when the offline page is connecting at that very moment ([`route_open`], [`pending_after_load`]).
//!
//! A click on a notification and the tray's Inbox and Preferences open pages the same way, by a
//! path below the locale segment ([`open_in_locale`]): in the locale the window shows (`/en/`,
//! `/fr/`), English when it shows no page of the application. One resolver ([`destination`])
//! turns such a path into the page, when a notification is accepted and when it is clicked.
//!
//! Anything else, any extra parameter, a repeated one or another scheme, is ignored. Any program
//! of the computer can send these links, so nothing in them is trusted beyond these checks.

use std::fmt;
use std::sync::{Mutex, MutexGuard, PoisonError};

use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_deep_link::DeepLinkExt;
use url::Url;

use crate::handoff::{Handoff, is_handoff_code, is_state_shaped};
use crate::navigation::{has_credentials, is_local_page};
use crate::notification::is_application_path;
use crate::target::AppTarget;

/// Configuration key, under `plugins`, of the deep-link plugin.
pub const CONFIG_KEY: &str = "deep-link";

/// Every scheme of a build starts with this name; a configuration cannot claim `https` or `file`.
const SCHEME_PREFIX: &str = "cadenway";

/// The web application's page that redeems a handoff code (cadenway-webapp, `auth.routes.ts`,
/// `auth/desktop/complete`). The application may serve it under its locale (`/en/`, `/fr/`).
const COMPLETE_PATH: &str = "/auth/desktop/complete";

/// Longest path an `open` link may ask for, in bytes: far above any page of the application.
const MAX_OPEN_PATH_LENGTH: usize = 2_048;

/// The locales the web application is built for, each served below its own segment.
const LOCALES: [&str; 2] = ["en", "fr"];

/// The locale of a page opened while the window shows no page of the application.
const DEFAULT_LOCALE: &str = "en";

/// The deep-link scheme of this build.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct LinkScheme(String);

/// Why the deep-link configuration of a build cannot be used.
#[derive(Debug, PartialEq, Eq)]
pub enum SchemeError {
    /// `plugins.deep-link.desktop.schemes` is not a list of exactly one string.
    Missing,
    /// The scheme is not a URL scheme starting with `cadenway`.
    Invalid,
}

impl fmt::Display for SchemeError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing => {
                write!(f, "plugins.{CONFIG_KEY}.desktop.schemes must list exactly one scheme")
            }
            Self::Invalid => write!(f, "the deep-link scheme must start with {SCHEME_PREFIX}"),
        }
    }
}

impl std::error::Error for SchemeError {}

impl LinkScheme {
    /// Reads the one scheme of `plugins.deep-link.desktop.schemes`.
    pub fn resolve(plugin_config: Option<&serde_json::Value>) -> Result<Self, SchemeError> {
        let schemes = plugin_config
            .and_then(|config| config.pointer("/desktop/schemes"))
            .and_then(serde_json::Value::as_array)
            .ok_or(SchemeError::Missing)?;
        let [scheme] = schemes.as_slice() else { return Err(SchemeError::Missing) };
        let scheme = scheme.as_str().ok_or(SchemeError::Missing)?;
        let valid = scheme.starts_with(SCHEME_PREFIX) && scheme.bytes().all(is_scheme_byte);
        if valid { Ok(Self(scheme.to_owned())) } else { Err(SchemeError::Invalid) }
    }

    fn as_str(&self) -> &str {
        &self.0
    }
}

/// The characters of a URL scheme after its first letter, lower case only (RFC 3986, 3.1).
fn is_scheme_byte(byte: u8) -> bool {
    byte.is_ascii_lowercase() || byte.is_ascii_digit() || b"+-.".contains(&byte)
}

/// A link of this build's scheme, checked.
#[derive(PartialEq, Eq)]
pub enum Link {
    /// The browser hands back a handoff code with the state it was given.
    Callback { code: String, state: String },
    /// A page of the application to show.
    Open { path: String },
}

impl fmt::Debug for Link {
    /// Never prints the code nor the state: a debug line or a test failure must not leak them.
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Callback { .. } => f
                .debug_struct("Callback")
                .field("code", &"<redacted>")
                .field("state", &"<redacted>")
                .finish(),
            Self::Open { path } => f.debug_struct("Open").field("path", path).finish(),
        }
    }
}

/// Reads a link: `None` for another scheme, another form, or a value that fails its check.
pub fn parse(url: &Url, scheme: &LinkScheme) -> Option<Link> {
    if url.scheme() != scheme.as_str()
        || has_credentials(url)
        || url.port().is_some()
        || url.fragment().is_some()
    {
        return None;
    }
    match (url.host_str()?, url.path()) {
        ("auth", "/callback") => {
            let [code, state] = single_parameters(url, ["code", "state"])?;
            let valid = is_handoff_code(&code) && is_state_shaped(&state);
            valid.then_some(Link::Callback { code, state })
        }
        ("open", "" | "/") => {
            let [path] = single_parameters(url, ["path"])?;
            is_open_path(&path).then_some(Link::Open { path })
        }
        _ => None,
    }
}

/// The values of exactly these query parameters, each present once, and of no other.
fn single_parameters<const N: usize>(url: &Url, names: [&str; N]) -> Option<[String; N]> {
    let mut values: [Option<String>; N] = std::array::from_fn(|_| None);
    for (name, value) in url.query_pairs() {
        let index = names.iter().position(|expected| *expected == name)?;
        let slot = values.get_mut(index)?;
        if slot.replace(value.into_owned()).is_some() {
            return None;
        }
    }
    let values: Vec<String> = values.into_iter().collect::<Option<_>>()?;
    values.try_into().ok()
}

/// Tells whether an `open` link's path is a plain path of the application: one leading `/`, no
/// `//` anywhere, no `\`, no whitespace or control character, and bounded in length.
fn is_open_path(path: &str) -> bool {
    path.len() <= MAX_OPEN_PATH_LENGTH
        && path.starts_with('/')
        && !path.contains("//")
        && !path.contains('\\')
        && !path.chars().any(|character| character.is_control() || character.is_whitespace())
}

/// The application page of an `open` link, kept only when it stays on the application's origin.
pub fn open_url(target: &AppTarget, path: &str) -> Option<Url> {
    if !is_open_path(path) {
        return None;
    }
    let url = target.url().join(path).ok()?;
    (target.is_same_origin(&url) && !has_credentials(&url)).then_some(url)
}

/// The completion page that redeems a handoff code: the code rides in the fragment.
pub fn complete_url(target: &AppTarget, code: &str) -> Option<Url> {
    if !is_handoff_code(code) {
        return None;
    }
    let mut url = target.url().join(COMPLETE_PATH).ok()?;
    url.set_fragment(Some(&format!("code={code}")));
    Some(url)
}

/// Tells whether the main window shows the completion page of the application: its origin, and
/// the completion path, alone or under a locale segment such as `/fr`. The query and the fragment
/// do not count: the page clears the fragment before it asks for the verifier.
pub fn is_completion_page(url: &Url, target: &AppTarget) -> bool {
    if url.scheme() != target.url().scheme() || !target.is_same_origin(url) || has_credentials(url)
    {
        return false;
    }
    let Some(rest) = url.path().strip_suffix(COMPLETE_PATH) else { return false };
    rest.is_empty() || rest.strip_prefix('/').is_some_and(is_locale_segment)
}

/// A locale segment of the web application's addresses: `en`, `fr`, `pt-BR`, `zh-Hant`.
fn is_locale_segment(segment: &str) -> bool {
    let mut parts = segment.split('-');
    let language = parts.next().unwrap_or_default();
    (2..=3).contains(&language.len())
        && language.bytes().all(|byte| byte.is_ascii_lowercase())
        && parts.all(|part| {
            (2..=8).contains(&part.len()) && part.bytes().all(|byte| byte.is_ascii_alphanumeric())
        })
}

/// The page the window opens instead of the application's address once the offline page
/// connects: an `open` link that arrived while the window showed the offline page.
#[derive(Default)]
pub struct StartPage {
    url: Mutex<Option<Url>>,
}

impl StartPage {
    /// Takes the page a link asked for, if any.
    pub fn take(&self) -> Option<Url> {
        self.lock().take()
    }

    /// Remembers a page to open once the application answers; a later link replaces it.
    pub fn set(&self, url: Url) {
        *self.lock() = Some(url);
    }

    /// Puts back a page whose navigation failed, unless a newer link was kept meanwhile.
    pub fn restore(&self, url: Url) {
        self.lock().get_or_insert(url);
    }

    fn lock(&self) -> MutexGuard<'_, Option<Url>> {
        self.url.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Where an `open` link goes: the page to show now, or `None` when it is kept for later.
///
/// `shows_local_page` reads whether the window shows the offline page. It is read again once the
/// link is kept: if the window left the offline page in between, its page-load handler
/// ([`pending_after_load`]) may already have run, so the link is taken back and shown now.
pub fn route_open(start: &StartPage, url: Url, shows_local_page: impl Fn() -> bool) -> Option<Url> {
    if !shows_local_page() {
        return Some(url);
    }
    start.set(url);
    if shows_local_page() { None } else { start.take() }
}

/// The kept page to show once a page of the window has loaded: only when that page is the
/// application (the offline page connected) and no sign-in waits for its completion page.
pub fn pending_after_load(start: &StartPage, loaded: &Url, redeeming: bool) -> Option<Url> {
    if redeeming || is_local_page(loaded) { None } else { start.take() }
}

/// Registers the handler of new links and handles a link that started the shell.
///
/// Called from `setup`, once the window and the state of [`handle`] exist.
pub fn listen<R: Runtime>(app: &AppHandle<R>) {
    // Installers register the scheme on Windows and macOS, and the .deb and .rpm packages on
    // Linux; a debug build and an AppImage register it for themselves. macOS has no runtime
    // registration.
    #[cfg(any(windows, target_os = "linux"))]
    {
        if cfg!(debug_assertions) || std::env::var_os("APPIMAGE").is_some() {
            // Without the registration, links simply do not reach this build.
            let _ = app.deep_link().register_all();
        }
    }
    let handler = app.clone();
    let _ = app.deep_link().on_open_url(move |event| handle(&handler, &event.urls()));
    if let Ok(Some(urls)) = app.deep_link().get_current() {
        handle(app, &urls);
    }
}

/// Acts on links the system handed over; anything that fails a check is ignored.
pub fn handle<R: Runtime>(app: &AppHandle<R>, urls: &[Url]) {
    let Some(scheme) = app.try_state::<LinkScheme>() else { return };
    let Some(target) = app.try_state::<AppTarget>() else { return };
    for url in urls {
        match parse(url, &scheme) {
            Some(Link::Callback { code, state }) => complete_sign_in(app, &target, &code, &state),
            Some(Link::Open { path }) => open(app, &target, &path),
            None => {}
        }
    }
}

/// Shows the completion page for an accepted callback.
fn complete_sign_in<R: Runtime>(app: &AppHandle<R>, target: &AppTarget, code: &str, state: &str) {
    let Some(handoff) = app.try_state::<Handoff>() else { return };
    let Some(url) = complete_url(target, code) else { return };
    if !handoff.accept_callback(state) {
        return;
    }
    // A page an earlier `open` link asked for must not replace the completion page.
    if let Some(start) = app.try_state::<StartPage>() {
        start.take();
    }
    let shown = app
        .get_webview_window(crate::MAIN_WINDOW)
        .is_some_and(|window| window.navigate(url).is_ok());
    if !shown {
        // Nothing can redeem the code: the attempt ends here instead of waiting to expire.
        handoff.cancel();
        return;
    }
    crate::focus_main_window(app);
}

/// Shows a page of the application, or keeps it for when the offline page connects.
fn open<R: Runtime>(app: &AppHandle<R>, target: &AppTarget, path: &str) {
    if let Some(url) = open_url(target, path) {
        show_page(app, url);
    }
}

/// Shows a page of the application given by its path below the locale segment, in the locale the
/// window shows: a notification's or the tray's, resolved by [`destination`]. A path it refuses
/// only brings the window forward.
pub fn open_in_locale<R: Runtime>(app: &AppHandle<R>, path: &str) {
    let Some(target) = app.try_state::<AppTarget>() else { return };
    let current = app.get_webview_window(crate::MAIN_WINDOW).and_then(|window| window.url().ok());
    match destination(&target, locale_of(current.as_ref(), &target), path) {
        Some(url) => show_page(app, url),
        None => crate::focus_main_window(app),
    }
}

/// The locale segment of the page the window shows: its first segment when it is one of the
/// web application's locales on the application's origin, [`DEFAULT_LOCALE`] otherwise (the
/// offline page, another site).
pub fn locale_of(current: Option<&Url>, target: &AppTarget) -> &'static str {
    let segment = current
        .filter(|url| url.scheme() == target.url().scheme() && target.is_same_origin(url))
        .and_then(|url| url.path_segments()?.next().map(str::to_owned));
    LOCALES.into_iter().find(|locale| segment.as_deref() == Some(*locale)).unwrap_or(DEFAULT_LOCALE)
}

/// The page of an application path below a locale segment: the one resolver of a notification's
/// path, when the shell accepts the notification and when it is clicked, and of the tray's pages.
///
/// The path is one the web application may send ([`is_application_path`]): its text is parsed as
/// a URL path with its query (`/atelier-nord?task=CAD-482`), the parser percent-encoding spaces
/// and other characters a URL cannot hold, after `/<locale>`. The result must stay on the
/// application's origin, with its scheme and no credentials, and its normalized path must be
/// `/<locale>` followed by the path's own normalized path: dot segments (`/../fr/home`,
/// `/%2e%2e/`) that climb out of the path, and so out of the chosen locale, are refused whatever
/// the locale, so a notification accepted in one locale opens in the other too.
pub fn destination(target: &AppTarget, locale: &str, path: &str) -> Option<Url> {
    if !is_application_path(path) || !LOCALES.contains(&locale) {
        return None;
    }
    let own = target.url().join(path).ok()?;
    let url = target.url().join(&format!("/{locale}{path}")).ok()?;
    let in_locale = url.path() == format!("/{locale}{}", own.path());
    let on_origin = url.scheme() == target.url().scheme() && target.is_same_origin(&url);
    (on_origin && in_locale && !has_credentials(&url)).then_some(url)
}

/// Shows a checked page of the application, or keeps it for when the offline page connects;
/// nothing while a sign-in waits for its completion page.
fn show_page<R: Runtime>(app: &AppHandle<R>, url: Url) {
    if app.try_state::<Handoff>().is_some_and(|handoff| handoff.is_redeeming()) {
        return;
    }
    let Some(start) = app.try_state::<StartPage>() else { return };
    if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
        let shows_local_page = || window.url().is_ok_and(|current| is_local_page(&current));
        if let Some(url) = route_open(&start, url, shows_local_page) {
            let _ = window.navigate(url);
        }
    }
    crate::focus_main_window(app);
}

#[cfg(test)]
mod tests {
    use serde_json::{Value, json};

    use super::*;

    const CODE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";
    const STATE: &str = "c3RhdGUtb2YtdGhlLWF0dGVtcHQtaW4tcHJvZ3Jlc3M";

    fn scheme() -> LinkScheme {
        LinkScheme::resolve(Some(&json!({ "desktop": { "schemes": ["cadenway-staging"] } })))
            .unwrap()
    }

    fn target() -> AppTarget {
        AppTarget::parse("https://app.staging.cadenway.com/", false).unwrap()
    }

    fn config(text: &str) -> Value {
        serde_json::from_str(text).unwrap()
    }

    fn link(value: &str) -> Option<Link> {
        parse(&Url::parse(value).unwrap(), &scheme())
    }

    fn page(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    fn callback() -> Link {
        Link::Callback { code: CODE.into(), state: STATE.into() }
    }

    #[test]
    fn reads_the_scheme_of_each_build() {
        let builds = [
            ("cadenway-staging", config(include_str!("../tauri.conf.json"))),
            ("cadenway", config(include_str!("../tauri.production.conf.json"))),
            ("cadenway-dev", config(include_str!("../tauri.dev.conf.json"))),
        ];
        for (expected, build) in builds {
            let plugin = build.pointer("/plugins/deep-link");
            assert_eq!(LinkScheme::resolve(plugin), Ok(LinkScheme(expected.into())), "{expected}");
        }
    }

    #[test]
    fn refuses_a_scheme_that_is_not_the_shell_own() {
        for schemes in
            [json!([]), json!(["cadenway", "cadenway-staging"]), json!([3]), json!("cadenway")]
        {
            let config = json!({ "desktop": { "schemes": schemes } });
            assert_eq!(LinkScheme::resolve(Some(&config)), Err(SchemeError::Missing), "{config}");
        }
        assert_eq!(LinkScheme::resolve(None), Err(SchemeError::Missing));
        for scheme in ["https", "file", "Cadenway", "cadenway staging", "cadenway:"] {
            let config = json!({ "desktop": { "schemes": [scheme] } });
            assert_eq!(LinkScheme::resolve(Some(&config)), Err(SchemeError::Invalid), "{scheme}");
        }
    }

    #[test]
    fn reads_a_callback_with_a_code_and_a_state() {
        let value = format!("cadenway-staging://auth/callback?code={CODE}&state={STATE}");
        assert_eq!(link(&value), Some(callback()));
        let reversed = format!("cadenway-staging://auth/callback?state={STATE}&code={CODE}");
        assert_eq!(link(&reversed), Some(callback()));
    }

    #[test]
    fn refuses_a_malformed_callback() {
        for value in [
            // Another build's scheme, another scheme.
            format!("cadenway://auth/callback?code={CODE}&state={STATE}"),
            format!("https://auth/callback?code={CODE}&state={STATE}"),
            // Another form of the link.
            format!("cadenway-staging://auth/callback/?code={CODE}&state={STATE}"),
            format!("cadenway-staging://auth/other?code={CODE}&state={STATE}"),
            format!("cadenway-staging:auth/callback?code={CODE}&state={STATE}"),
            format!("cadenway-staging://user@auth/callback?code={CODE}&state={STATE}"),
            format!("cadenway-staging://auth:1/callback?code={CODE}&state={STATE}"),
            format!("cadenway-staging://auth/callback?code={CODE}&state={STATE}#x"),
            // Missing, repeated or extra parameters.
            format!("cadenway-staging://auth/callback?code={CODE}"),
            format!("cadenway-staging://auth/callback?state={STATE}"),
            format!("cadenway-staging://auth/callback?code={CODE}&code={CODE}&state={STATE}"),
            format!("cadenway-staging://auth/callback?code={CODE}&state={STATE}&state={STATE}"),
            format!("cadenway-staging://auth/callback?code={CODE}&state={STATE}&next=/x"),
            // A code or a state of the wrong shape.
            format!("cadenway-staging://auth/callback?code={}&state={STATE}", &CODE[1..]),
            format!("cadenway-staging://auth/callback?code={CODE}x&state={STATE}"),
            format!("cadenway-staging://auth/callback?code={CODE}&state=short"),
            format!("cadenway-staging://auth/callback?code={CODE}&state={STATE}%2F"),
        ] {
            assert_eq!(link(&value), None, "{value}");
        }
    }

    #[test]
    fn reads_an_open_link_with_a_relative_path() {
        for (value, path) in [
            ("cadenway-staging://open?path=/acme/t/CAD-482", "/acme/t/CAD-482"),
            ("cadenway-staging://open/?path=%2Facme%2Ft%2FCAD-482", "/acme/t/CAD-482"),
            ("cadenway-staging://open?path=/", "/"),
            ("cadenway-staging://open?path=/acme/spaces%3Fview%3Dboard", "/acme/spaces?view=board"),
        ] {
            assert_eq!(link(value), Some(Link::Open { path: path.into() }), "{value}");
        }
    }

    #[test]
    fn refuses_an_open_link_that_is_not_a_plain_path() {
        let long = format!("cadenway-staging://open?path=/{}", "a".repeat(MAX_OPEN_PATH_LENGTH));
        for value in [
            "cadenway-staging://open?path=https://evil.example/",
            "cadenway-staging://open?path=//evil.example/",
            "cadenway-staging://open?path=/%2Fevil.example/",
            "cadenway-staging://open?path=/acme//t",
            "cadenway-staging://open?path=%2F%5Cevil.example",
            "cadenway-staging://open?path=/acme%5Ct",
            "cadenway-staging://open?path=javascript:alert(1)",
            "cadenway-staging://open?path=acme/t/CAD-482",
            "cadenway-staging://open?path=",
            "cadenway-staging://open?path=/a%0Ab",
            "cadenway-staging://open?path=/a%09b",
            "cadenway-staging://open?path=/a+b",
            "cadenway-staging://open?path=/a&path=/b",
            "cadenway-staging://open?path=/a&next=/b",
            "cadenway-staging://open",
            "cadenway-staging://open/acme?path=/a",
            "cadenway://open?path=/acme",
            long.as_str(),
        ] {
            assert_eq!(link(value), None, "{value}");
        }
    }

    #[test]
    fn resolves_an_open_path_on_the_application_origin_only() {
        assert_eq!(
            open_url(&target(), "/acme/t/CAD-482?tab=activity#comment-3").unwrap().as_str(),
            "https://app.staging.cadenway.com/acme/t/CAD-482?tab=activity#comment-3"
        );
        assert_eq!(
            open_url(&target(), "/../../acme").unwrap().as_str(),
            "https://app.staging.cadenway.com/acme"
        );
        assert_eq!(
            open_url(&target(), "/@evil.example/").unwrap().as_str(),
            "https://app.staging.cadenway.com/@evil.example/"
        );
        for path in ["//evil.example/", "/\\evil.example", "https://evil.example/", "acme", ""] {
            assert_eq!(open_url(&target(), path), None, "{path}");
        }
    }

    #[test]
    fn opens_the_completion_page_with_the_code_in_the_fragment() {
        let url = complete_url(&target(), CODE).unwrap();
        assert_eq!(
            url.as_str(),
            format!("https://app.staging.cadenway.com/auth/desktop/complete#code={CODE}")
        );
        assert_eq!(url.query(), None, "the code never travels in the query");
        assert_eq!(complete_url(&target(), "not-a-code"), None);
    }

    #[test]
    fn accepts_a_callback_only_for_the_issued_state() {
        // The deep-link path end to end, without a window: parse, then the handoff decides.
        let handoff = Handoff::default();
        let start = handoff.begin().unwrap();
        let other = format!("cadenway-staging://auth/callback?code={CODE}&state={STATE}");
        let Some(Link::Callback { state, .. }) = link(&other) else { panic!("{other}") };
        assert!(!handoff.accept_callback(&state));
        assert_eq!(handoff.take_verifier(), None);
        let issued = format!("cadenway-staging://auth/callback?code={CODE}&state={}", start.state);
        let Some(Link::Callback { state, .. }) = link(&issued) else { panic!("{issued}") };
        assert!(handoff.accept_callback(&state));
        assert!(handoff.take_verifier().is_some());
    }

    #[test]
    fn never_prints_the_code_or_the_state() {
        let printed = format!("{:?}", callback());
        assert!(!printed.contains(CODE) && !printed.contains(STATE), "{printed}");
        assert_eq!(printed, r#"Callback { code: "<redacted>", state: "<redacted>" }"#);
        let open = Link::Open { path: "/acme".into() };
        assert_eq!(format!("{open:?}"), r#"Open { path: "/acme" }"#);
    }

    #[test]
    fn recognizes_the_completion_page_with_or_without_a_locale() {
        for value in [
            "https://app.staging.cadenway.com/auth/desktop/complete",
            "https://app.staging.cadenway.com/en/auth/desktop/complete",
            "https://app.staging.cadenway.com/fr/auth/desktop/complete",
            "https://app.staging.cadenway.com/pt-BR/auth/desktop/complete?x=1",
            "https://app.staging.cadenway.com/fr/auth/desktop/complete#code=x",
        ] {
            assert!(is_completion_page(&page(value), &target()), "{value}");
        }
        for value in [
            "https://app.staging.cadenway.com/",
            "https://app.staging.cadenway.com/en/login",
            "https://app.staging.cadenway.com/auth/desktop/complete/",
            "https://app.staging.cadenway.com/auth/desktop/complete/x",
            "https://app.staging.cadenway.com/auth/desktop/sign-in",
            "https://app.staging.cadenway.com/acme/auth/desktop/complete",
            "https://app.staging.cadenway.com/en/fr/auth/desktop/complete",
            "https://app.staging.cadenway.com/EN/auth/desktop/complete",
            "https://app.staging.cadenway.com//auth/desktop/complete",
            "https://app.staging.cadenway.com/xauth/desktop/complete",
            "https://app.cadenway.com/auth/desktop/complete",
            "http://app.staging.cadenway.com/auth/desktop/complete",
            "https://user:x@app.staging.cadenway.com/auth/desktop/complete",
            "blob:https://app.staging.cadenway.com/auth/desktop/complete",
            "tauri://localhost/auth/desktop/complete",
        ] {
            assert!(!is_completion_page(&page(value), &target()), "{value}");
        }
    }

    #[test]
    fn routes_an_open_link_now_or_for_later() {
        let start = StartPage::default();
        let url = open_url(&target(), "/a").unwrap();
        assert_eq!(route_open(&start, url.clone(), || false), Some(url.clone()));
        assert_eq!(start.take(), None, "nothing kept when the application shows");
        assert_eq!(route_open(&start, url.clone(), || true), None);
        assert_eq!(start.take(), Some(url), "kept while the offline page shows");
    }

    #[test]
    fn shows_a_link_kept_while_the_window_left_the_offline_page() {
        // The window shows the offline page when the link arrives, and the application by the
        // time it is kept: the page-load handler may have run already, so the link is shown now.
        let start = StartPage::default();
        let url = open_url(&target(), "/b").unwrap();
        let reads = std::cell::Cell::new(0);
        let shows_local_page = || {
            reads.set(reads.get() + 1);
            reads.get() == 1
        };
        assert_eq!(route_open(&start, url.clone(), shows_local_page), Some(url));
        assert_eq!(start.take(), None);
    }

    #[test]
    fn shows_the_newest_link_once_the_connecting_page_loads() {
        // The offline page connects: it takes the first link and navigates. A second link arrives
        // before that navigation commits: it is kept, and shown once the application loads.
        let start = StartPage::default();
        let first = open_url(&target(), "/first").unwrap();
        let second = open_url(&target(), "/second").unwrap();
        assert_eq!(route_open(&start, first.clone(), || true), None);
        assert_eq!(start.take(), Some(first.clone()), "connect takes the first link");
        assert_eq!(route_open(&start, second.clone(), || true), None, "the second is kept");
        let local = page("http://tauri.localhost/index.html");
        assert_eq!(pending_after_load(&start, &local, false), None, "not on the offline page");
        assert_eq!(pending_after_load(&start, &first, true), None, "not during a sign-in");
        assert_eq!(pending_after_load(&start, &first, false), Some(second.clone()));
        assert_eq!(pending_after_load(&start, &second, false), None, "shown once");
        // A failed navigation puts its page back, unless a newer link was kept meanwhile.
        start.restore(first.clone());
        assert_eq!(start.take(), Some(first.clone()));
        start.set(second.clone());
        start.restore(first);
        assert_eq!(start.take(), Some(second));
    }

    #[test]
    fn reads_the_locale_the_window_shows() {
        let locale = |value: &str| locale_of(Some(&page(value)), &target());
        assert_eq!(locale("https://app.staging.cadenway.com/fr/atelier-nord"), "fr");
        assert_eq!(locale("https://app.staging.cadenway.com/en/"), "en");
        assert_eq!(locale("https://app.staging.cadenway.com/fr"), "fr");
        // Anything but a locale of the application on its origin reads as the default.
        for value in [
            "https://app.staging.cadenway.com/",
            "https://app.staging.cadenway.com/de/atelier-nord",
            "https://app.staging.cadenway.com/french/",
            "https://app.staging.cadenway.com/FR/",
            "https://app.cadenway.com/fr/",
            "http://app.staging.cadenway.com/fr/",
            "tauri://localhost/index.html",
            "http://tauri.localhost/fr/index.html",
        ] {
            assert_eq!(locale(value), "en", "{value}");
        }
        assert_eq!(locale_of(None, &target()), "en");
    }

    #[test]
    fn opens_a_path_below_the_locale_segment() {
        let resolved = |locale: &str, path: &str| {
            destination(&target(), locale, path).map(|url| url.as_str().to_owned())
        };
        let app = "https://app.staging.cadenway.com";
        let opened = [
            ("fr", "/atelier-nord?task=CAD-482", "/fr/atelier-nord?task=CAD-482"),
            ("en", "/home", "/en/home"),
            ("en", "/", "/en/"),
            ("en", "/?task=CAD-1", "/en/?task=CAD-1"),
            // Spaces and other characters a URL cannot hold are percent-encoded, in the path and
            // in the query; existing escapes are kept as they are.
            ("en", "/space here?q=a b", "/en/space%20here?q=a%20b"),
            ("fr", "/café/équipe", "/fr/caf%C3%A9/%C3%A9quipe"),
            ("en", "/a//b", "/en/a//b"),
            ("en", "/%2F%2Fevil.example", "/en/%2F%2Fevil.example"),
            ("en", "/a#section", "/en/a#section"),
            ("en", "/a/./b/../c", "/en/a/c"),
            ("fr", "/a/..", "/fr/"),
        ];
        for (locale, path, expected) in opened {
            assert_eq!(resolved(locale, path), Some(format!("{app}{expected}")), "{path:?}");
        }
        // Not an application path, not a locale of the application, or a path whose dot segments
        // leave the chosen locale.
        for (locale, path) in [
            ("en", ""),
            ("en", "home"),
            ("en", "//evil.example/"),
            ("en", "/a\\b"),
            ("en", "/a\nb"),
            ("de", "/home"),
            ("", "/home"),
            ("en", "/../../fr/home"),
            ("fr", "/../fr/home"),
            ("en", "/.."),
            ("fr", "/%2e%2e/en/home"),
            ("en", "/./../evil"),
        ] {
            assert_eq!(resolved(locale, path), None, "{locale} {path:?}");
        }
    }

    #[test]
    fn keeps_the_last_page_a_link_asked_for() {
        let start = StartPage::default();
        assert_eq!(start.take(), None);
        start.set(open_url(&target(), "/a").unwrap());
        start.set(open_url(&target(), "/b").unwrap());
        assert_eq!(start.take().unwrap().path(), "/b");
        assert_eq!(start.take(), None);
    }
}
