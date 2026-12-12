//! Opens the application once it answers, from the bundled offline page.
//!
//! The window starts on the bundled page, which calls `connect` at once and then on its retry
//! schedule. The probe is a plain GET of the application's address through the system proxy and
//! the operating system's certificate store, as the webview would see it: a network error, a TLS
//! error or a 5xx answer keeps the person on the offline page; anything else sends the window to
//! the application. Redirects are followed only within the application's origin: a redirect to
//! another origin (a sign-in provider, a maintenance page) ends the probe with its 3xx answer, so
//! the state of another site never keeps a healthy application on the offline page. Once loaded,
//! the application handles its own errors.
//!
//! The window goes to the application's address, or to the page of an `open` link that arrived
//! while it showed the offline page ([`StartPage`]). A link that arrives while this navigation
//! is under way is shown once the application has loaded (`deeplink::pending_after_load`).

use std::time::Duration;

use reqwest::redirect::{Attempt, Policy};
use serde::Serialize;
use tauri::{State, WebviewWindow};
use url::Url;

use crate::deeplink::StartPage;
use crate::navigation::is_local_page;
use crate::target::AppTarget;

/// Longest wait for the application's answer before the attempt counts as offline.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

/// Most redirects followed within the application's origin, as reqwest's default limit.
const MAX_REDIRECTS: usize = 10;

/// Why the application could not be opened; the offline page shows the same message for each.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "reason", rename_all = "kebab-case")]
pub enum ConnectError {
    /// No answer: no network, a DNS or TLS failure, or a timeout.
    Unreachable,
    /// The edge answered with a server error.
    Unavailable { status: u16 },
    /// The window could not be sent to the application.
    Navigation,
    /// The call did not come from the bundled page.
    Forbidden,
}

/// Probes the application and, when it answers, navigates the calling window to it.
#[tauri::command]
pub async fn connect(
    window: WebviewWindow,
    target: State<'_, AppTarget>,
    start: State<'_, StartPage>,
) -> Result<(), ConnectError> {
    // The capability already limits the command to the bundled page; this check keeps that true
    // if a later capability widens the scope by mistake.
    if !window.url().is_ok_and(|url| is_local_page(&url)) {
        return Err(ConnectError::Forbidden);
    }
    let status = probe(target.url()).await?;
    classify(status)?;
    let requested = start.take();
    let destination = requested.clone().unwrap_or_else(|| target.url().clone());
    window.navigate(destination).map_err(|_| {
        // The page a link asked for stays for the next attempt, unless a newer link replaced it.
        if let Some(url) = requested {
            start.restore(url);
        }
        ConnectError::Navigation
    })
}

async fn probe(address: &Url) -> Result<u16, ConnectError> {
    let origin = address.clone();
    let client = reqwest::Client::builder()
        .timeout(PROBE_TIMEOUT)
        .redirect(Policy::custom(move |attempt: Attempt<'_>| {
            match redirect_step(&origin, attempt.url(), attempt.previous().len()) {
                RedirectStep::Follow => attempt.follow(),
                RedirectStep::Stop => attempt.stop(),
                RedirectStep::TooMany => attempt.error("too many redirects"),
            }
        }))
        .build()
        .map_err(|_| ConnectError::Unreachable)?;
    let response =
        client.get(address.as_str()).send().await.map_err(|_| ConnectError::Unreachable)?;
    Ok(response.status().as_u16())
}

/// What the probe does with one redirect.
#[derive(Debug, PartialEq, Eq)]
enum RedirectStep {
    /// Same origin as the application: follow it.
    Follow,
    /// Another origin: keep the redirect's own answer as the probe's.
    Stop,
    /// A loop within the origin: count it as unreachable.
    TooMany,
}

/// Decides a redirect from the application's address to `next`, after `followed` redirects.
fn redirect_step(application: &Url, next: &Url, followed: usize) -> RedirectStep {
    if next.origin() != application.origin() {
        RedirectStep::Stop
    } else if followed >= MAX_REDIRECTS {
        RedirectStep::TooMany
    } else {
        RedirectStep::Follow
    }
}

/// Tells whether an answer from the application's entry point means it can be opened.
fn classify(status: u16) -> Result<(), ConnectError> {
    if (500..600).contains(&status) { Err(ConnectError::Unavailable { status }) } else { Ok(()) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn opens_on_any_answer_below_500() {
        for status in [200, 204, 302, 304, 401, 403, 404, 429] {
            assert_eq!(classify(status), Ok(()), "{status}");
        }
    }

    #[test]
    fn stays_offline_on_a_server_error() {
        for status in [500, 502, 503, 504, 599] {
            assert_eq!(classify(status), Err(ConnectError::Unavailable { status }), "{status}");
        }
    }

    #[test]
    fn follows_redirects_only_within_the_application_origin() {
        let application = Url::parse("https://app.cadenway.com/").unwrap();
        let same = Url::parse("https://app.cadenway.com/en/").unwrap();
        assert_eq!(redirect_step(&application, &same, 0), RedirectStep::Follow);
        for other in [
            "https://sso.example.com/login",
            "http://app.cadenway.com/en/",
            "https://app.cadenway.com:8443/en/",
            "https://cadenway.com/",
        ] {
            let other = Url::parse(other).unwrap();
            assert_eq!(redirect_step(&application, &other, 0), RedirectStep::Stop, "{other}");
        }
        assert_eq!(redirect_step(&application, &same, MAX_REDIRECTS), RedirectStep::TooMany);
    }

    #[test]
    fn serializes_a_reason_the_page_can_read() {
        let value = serde_json::to_value(ConnectError::Unavailable { status: 503 }).unwrap();
        assert_eq!(value, serde_json::json!({ "reason": "unavailable", "status": 503 }));
        let value = serde_json::to_value(ConnectError::Unreachable).unwrap();
        assert_eq!(value, serde_json::json!({ "reason": "unreachable" }));
    }
}
