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
//!   takes the verifier through the bridge. The code is never logged.
//! - `open?path=/…` brings the window forward on a path of the application: a relative path only,
//!   resolved against the application's origin and kept only when it stays on it; never a URL.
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
use crate::target::AppTarget;

/// Configuration key, under `plugins`, of the deep-link plugin.
pub const CONFIG_KEY: &str = "deep-link";

/// Every scheme of a build starts with this name; a configuration cannot claim `https` or `file`.
const SCHEME_PREFIX: &str = "cadenway";

/// The web application's page that redeems a handoff code (cadenway-webapp, `/auth/desktop`).
const COMPLETE_PATH: &str = "/auth/desktop/complete";

/// Longest path an `open` link may ask for, in bytes: far above any page of the application.
const MAX_OPEN_PATH_LENGTH: usize = 2_048;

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
#[derive(Debug, PartialEq, Eq)]
pub enum Link {
    /// The browser hands back a handoff code with the state it was given.
    Callback { code: String, state: String },
    /// A page of the application to show.
    Open { path: String },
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

    fn lock(&self) -> MutexGuard<'_, Option<Url>> {
        self.url.lock().unwrap_or_else(PoisonError::into_inner)
    }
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
    if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
        // A failed navigation leaves the attempt to expire: the page shows nothing to redeem.
        let _ = window.navigate(url);
    }
    crate::focus_main_window(app);
}

/// Shows a page of the application, or keeps it for when the offline page connects.
fn open<R: Runtime>(app: &AppHandle<R>, target: &AppTarget, path: &str) {
    let Some(url) = open_url(target, path) else { return };
    if let Some(window) = app.get_webview_window(crate::MAIN_WINDOW) {
        if window.url().is_ok_and(|current| is_local_page(&current)) {
            // The offline page probes first; it opens this page instead of the application's
            // address once the application answers.
            if let Some(start) = app.try_state::<StartPage>() {
                start.set(url);
            }
        } else {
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
    fn keeps_the_last_page_a_link_asked_for() {
        let start = StartPage::default();
        assert_eq!(start.take(), None);
        start.set(open_url(&target(), "/a").unwrap());
        start.set(open_url(&target(), "/b").unwrap());
        assert_eq!(start.take().unwrap().path(), "/b");
        assert_eq!(start.take(), None);
    }
}
