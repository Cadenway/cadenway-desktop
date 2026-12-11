//! Opens the application once it answers, from the bundled offline page.
//!
//! The window starts on the bundled page, which calls `connect` at once and then on its retry
//! schedule. The probe is a plain GET of the application's address through the system proxy and
//! the operating system's certificate store, as the webview would see it: a network error, a TLS
//! error or a 5xx answer keeps the person on the offline page; anything else sends the window to
//! the application. Once loaded, the application handles its own errors.

use std::time::Duration;

use serde::Serialize;
use tauri::{State, WebviewWindow};

use crate::navigation::is_local_page;
use crate::target::AppTarget;

/// Longest wait for the application's answer before the attempt counts as offline.
const PROBE_TIMEOUT: Duration = Duration::from_secs(10);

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
) -> Result<(), ConnectError> {
    // The capability already limits the command to the bundled page; this check keeps that true
    // if a later capability widens the scope by mistake.
    if !window.url().is_ok_and(|url| is_local_page(&url)) {
        return Err(ConnectError::Forbidden);
    }
    let status = probe(target.url().as_str()).await?;
    classify(status)?;
    window.navigate(target.url().clone()).map_err(|_| ConnectError::Navigation)
}

async fn probe(address: &str) -> Result<u16, ConnectError> {
    let client = reqwest::Client::builder()
        .timeout(PROBE_TIMEOUT)
        .build()
        .map_err(|_| ConnectError::Unreachable)?;
    let response = client.get(address).send().await.map_err(|_| ConnectError::Unreachable)?;
    Ok(response.status().as_u16())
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
    fn serializes_a_reason_the_page_can_read() {
        let value = serde_json::to_value(ConnectError::Unavailable { status: 503 }).unwrap();
        assert_eq!(value, serde_json::json!({ "reason": "unavailable", "status": 503 }));
        let value = serde_json::to_value(ConnectError::Unreachable).unwrap();
        assert_eq!(value, serde_json::json!({ "reason": "unreachable" }));
    }
}
