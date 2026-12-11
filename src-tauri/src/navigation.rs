//! Where a top-level navigation or a new-window request may go.
//!
//! The window only ever shows the application's origin, Stripe Checkout (whose return comes back
//! into the session) and the shell's own local pages. Every other web or mail link opens in the
//! person's browser, and everything else is refused, so a link can never turn the window into a
//! general browser or hand an unknown scheme to the operating system.

use url::Url;

use crate::target::AppTarget;

/// Hosted checkout pages the application sends a person to, then gets them back from.
const IN_WINDOW_HOSTS: &[&str] = &["checkout.stripe.com"];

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
    match requested.scheme() {
        "https" | "http" if requested.has_host() => Decision::External,
        "mailto" => Decision::External,
        _ => Decision::Block,
    }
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
}
