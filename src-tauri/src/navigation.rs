//! Where a top-level navigation or a new-window request may go.
//!
//! The window only ever shows the application's origin, Stripe Checkout (whose return comes back
//! into the session) and the shell's own local pages. Every other web or mail link opens in the
//! person's browser, and everything else is refused, so a link can never turn the window into a
//! general browser or hand an unknown scheme to the operating system. An address with credentials
//! (`user:password@`) is refused everywhere.
//!
//! What leaves for the system goes through [`external_target`]: a web address as it is, a mail
//! address with only its recipients, subject and body, never longer than the web application's
//! own limit. The bridge's `openExternal` is narrower still ([`external_address`]): absolute
//! `https:` and `mailto:` only, the rules of the web application's `externalUrlOf`
//! (cadenway-webapp, `core/desktop`), checked again here because the page is remote content.

use url::Url;

use crate::target::AppTarget;

/// Hosted checkout pages the application sends a person to, then gets them back from.
const IN_WINDOW_HOSTS: &[&str] = &["checkout.stripe.com"];

/// Longest address handed to the system, in bytes, as `EXTERNAL_URL_MAX_LENGTH` of the web
/// application: a page cannot hand the browser or the mail client an unbounded argument.
const EXTERNAL_URL_MAX_LENGTH: usize = 8_192;

/// The `mailto:` header fields kept (RFC 6068), compared without case. Any other field, such as
/// a mail client's `attach`, could make the client attach a local file, and is dropped.
const MAILTO_FIELDS: &[&str] = &["to", "cc", "bcc", "subject", "body"];

/// What the shell does with a requested URL.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    /// The window loads it.
    Stay,
    /// The system browser or mail client opens it; the window stays where it is.
    External,
    /// Nothing happens.
    Block,
}

/// Decides what happens to a top-level navigation of the main window.
pub fn decide(target: &AppTarget, requested: &Url) -> Decision {
    if has_credentials(requested) {
        return Decision::Block;
    }
    if target.is_same_origin(requested) || is_local_page(requested) || is_in_window_host(requested)
    {
        return Decision::Stay;
    }
    if matches!(requested.as_str(), "about:blank" | "about:srcdoc") {
        return Decision::Stay;
    }
    external_or_block(requested)
}

/// Decides what happens to a `window.open` or `target="_blank"` request: never a second webview.
pub fn decide_new_window(requested: &Url) -> Decision {
    external_or_block(requested)
}

fn external_or_block(requested: &Url) -> Decision {
    if external_target(requested).is_some() { Decision::External } else { Decision::Block }
}

/// The address the system browser or mail client receives for a link that leaves the window: a
/// web address with a host as it is, a `mailto:` address with only [`MAILTO_FIELDS`]; `None` for
/// any other scheme, credentials, or an address longer than [`EXTERNAL_URL_MAX_LENGTH`].
pub fn external_target(url: &Url) -> Option<String> {
    if has_credentials(url) {
        return None;
    }
    let address = match url.scheme() {
        "https" | "http" if url.has_host() => url.as_str().to_owned(),
        "mailto" => mailto_address(url),
        _ => return None,
    };
    (address.len() <= EXTERNAL_URL_MAX_LENGTH).then_some(address)
}

/// What the bridge's `openExternal` may hand to the system: an absolute `https:` or `mailto:`
/// address, normalized as [`external_target`] does, as the web application's `externalUrlOf`.
pub fn external_address(raw: &str) -> Option<String> {
    if raw.len() > EXTERNAL_URL_MAX_LENGTH {
        return None;
    }
    let url = Url::parse(raw).ok()?;
    if !matches!(url.scheme(), "https" | "mailto") {
        return None;
    }
    external_target(&url)
}

/// Tells whether a URL carries a user name or a password.
pub fn has_credentials(url: &Url) -> bool {
    !url.username().is_empty() || url.password().is_some()
}

/// A `mailto:` address rebuilt with only the kept fields, each as written so its encoding stays.
fn mailto_address(url: &Url) -> String {
    let kept: Vec<&str> = url
        .query()
        .unwrap_or_default()
        .split('&')
        .filter(|field| {
            mailto_field_name(field).is_some_and(|name| MAILTO_FIELDS.contains(&name.as_str()))
        })
        .collect();
    if kept.is_empty() {
        format!("mailto:{}", url.path())
    } else {
        format!("mailto:{}?{}", url.path(), kept.join("&"))
    }
}

/// The lower-case, percent-decoded name of one `name=value` field; `None` when it does not
/// decode, as `decodeURIComponent` throws.
fn mailto_field_name(field: &str) -> Option<String> {
    let raw = field.split('=').next().unwrap_or_default();
    percent_decoded(raw).map(|name| name.to_lowercase())
}

/// Strict percent-decoding: a `%` not followed by two hex digits, or bytes that are not UTF-8,
/// fail.
fn percent_decoded(raw: &str) -> Option<String> {
    let bytes = raw.as_bytes();
    let mut decoded = Vec::with_capacity(bytes.len());
    let mut index = 0;
    while let Some(&byte) = bytes.get(index) {
        if byte == b'%' {
            let high = hex_value(*bytes.get(index + 1)?)?;
            let low = hex_value(*bytes.get(index + 2)?)?;
            decoded.push((high << 4) | low);
            index += 3;
        } else {
            decoded.push(byte);
            index += 1;
        }
    }
    String::from_utf8(decoded).ok()
}

fn hex_value(digit: u8) -> Option<u8> {
    char::from(digit).to_digit(16).and_then(|value| u8::try_from(value).ok())
}

/// The shell's bundled pages: `tauri://localhost` on macOS and Linux, `http://tauri.localhost` on
/// Windows.
pub fn is_local_page(url: &Url) -> bool {
    match url.scheme() {
        "tauri" => url.host_str() == Some("localhost"),
        "http" | "https" => url.host_str() == Some("tauri.localhost") && url.port().is_none(),
        _ => false,
    }
}

fn is_in_window_host(url: &Url) -> bool {
    url.scheme() == "https"
        && url.port().is_none()
        && url.host_str().is_some_and(|host| IN_WINDOW_HOSTS.contains(&host))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn target() -> AppTarget {
        AppTarget::parse("https://app.staging.cadenway.com/", false).unwrap()
    }

    fn url(value: &str) -> Url {
        Url::parse(value).unwrap()
    }

    #[test]
    fn keeps_the_application_and_the_local_pages_in_the_window() {
        for value in [
            "https://app.staging.cadenway.com/",
            "https://app.staging.cadenway.com/fr/spaces/sprint-14?view=board#task-12",
            "tauri://localhost/index.html",
            "http://tauri.localhost/index.html",
            "https://tauri.localhost/index.html",
            "https://checkout.stripe.com/c/pay/cs_test_123",
            "about:blank",
            "about:srcdoc",
            // A blob the application created carries the application's origin.
            "blob:https://app.staging.cadenway.com/0c5d",
        ] {
            assert_eq!(decide(&target(), &url(value)), Decision::Stay, "{value}");
        }
    }

    #[test]
    fn sends_other_web_and_mail_links_to_the_browser() {
        for value in [
            "https://app.cadenway.com/",
            "https://evil.app.staging.cadenway.com/",
            "https://app.staging.cadenway.com:8443/",
            "http://app.staging.cadenway.com/",
            "https://accounts.google.com/o/oauth2/v2/auth",
            "https://github.com/cadenway",
            "http://checkout.stripe.com/c/pay",
            "https://checkout.stripe.com:444/",
            "https://checkout.stripe.com.evil.example/",
            "http://tauri.localhost:8080/",
            "mailto:support@cadenway.com",
        ] {
            assert_eq!(decide(&target(), &url(value)), Decision::External, "{value}");
        }
    }

    #[test]
    fn blocks_every_other_scheme() {
        for value in [
            "file:///etc/passwd",
            "javascript:alert(1)",
            "data:text/html,hello",
            "blob:https://evil.example/0c5d",
            "tauri://evil/index.html",
            "ms-settings:privacy",
            "smb://server/share",
            "about:config",
            "tel:+33100000000",
        ] {
            assert_eq!(decide(&target(), &url(value)), Decision::Block, "{value}");
        }
    }

    #[test]
    fn opens_every_new_window_outside() {
        assert_eq!(
            decide_new_window(&url("https://app.staging.cadenway.com/en/")),
            Decision::External
        );
        assert_eq!(decide_new_window(&url("https://docs.cadenway.com/")), Decision::External);
        assert_eq!(decide_new_window(&url("mailto:a@b.example")), Decision::External);
        assert_eq!(decide_new_window(&url("about:blank")), Decision::Block);
        assert_eq!(decide_new_window(&url("file:///tmp/x")), Decision::Block);
    }

    #[test]
    fn blocks_user_info_everywhere() {
        for value in [
            "https://user@app.staging.cadenway.com/",
            "https://user:secret@app.staging.cadenway.com/en/",
            "https://app.staging.cadenway.com@evil.example/",
            "https://user:secret@checkout.stripe.com/c/pay",
            "https://user:secret@github.com/cadenway",
        ] {
            assert_eq!(decide(&target(), &url(value)), Decision::Block, "{value}");
            assert_eq!(decide_new_window(&url(value)), Decision::Block, "{value}");
        }
    }

    #[test]
    fn hands_the_system_only_the_kept_parts_of_an_address() {
        assert_eq!(
            external_target(&url("https://github.com/cadenway?tab=repositories#top")).as_deref(),
            Some("https://github.com/cadenway?tab=repositories#top")
        );
        assert_eq!(
            external_target(&url("http://example.com/")).as_deref(),
            Some("http://example.com/")
        );
        assert_eq!(
            external_target(&url("mailto:a@b.example?attach=/etc/passwd&subject=Hi")).as_deref(),
            Some("mailto:a@b.example?subject=Hi")
        );
        let long = url(&format!("https://example.com/{}", "a".repeat(EXTERNAL_URL_MAX_LENGTH)));
        assert_eq!(external_target(&long), None);
        assert_eq!(decide_new_window(&long), Decision::Block);
        assert_eq!(decide(&target(), &long), Decision::Block);
    }

    #[test]
    fn opens_from_the_bridge_only_absolute_https_and_mailto() {
        for value in ["http://cadenway.example/", "ftp://cadenway.example/", "about:blank"] {
            assert_eq!(external_address(value), None, "{value}");
        }
        let at_limit = format!("https://cadenway.example/{}", "a".repeat(8_192 - 25));
        assert_eq!(at_limit.len(), EXTERNAL_URL_MAX_LENGTH);
        assert_eq!(external_address(&at_limit).as_deref(), Some(at_limit.as_str()));
        let over = format!("{at_limit}a");
        assert_eq!(external_address(&over), None);
        // Short before parsing, too long once percent-encoded.
        let accented = format!("https://cadenway.example/{}", "é".repeat(2_000));
        assert!(accented.len() < EXTERNAL_URL_MAX_LENGTH);
        assert_eq!(external_address(&accented), None);
    }

    /// One address the bridge may receive and what both `externalUrlOf` and the shell make of it.
    #[derive(serde::Deserialize)]
    struct ExternalUrlCase {
        url: String,
        expected: Option<String>,
    }

    #[test]
    fn filters_addresses_as_the_web_application_does() {
        // The same cases run against the web application's own `externalUrlOf` in
        // `pnpm test:contract`, so the two filters cannot drift apart.
        let cases: Vec<ExternalUrlCase> =
            serde_json::from_str(include_str!("../../bridge/contract/external-urls.json")).unwrap();
        assert!(cases.len() >= 20);
        for case in cases {
            assert_eq!(external_address(&case.url), case.expected, "{}", case.url);
        }
    }

    #[test]
    fn decodes_mailto_field_names_strictly() {
        assert_eq!(mailto_field_name("%74o=x").as_deref(), Some("to"));
        assert_eq!(mailto_field_name("SUBJECT").as_deref(), Some("subject"));
        assert_eq!(mailto_field_name("%zz=x"), None);
        assert_eq!(mailto_field_name("to%"), None);
        assert_eq!(mailto_field_name("%C3"), None, "not UTF-8");
        assert_eq!(mailto_field_name("").as_deref(), Some(""));
    }
}
