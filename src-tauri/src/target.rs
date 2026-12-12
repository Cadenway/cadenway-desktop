//! The web application the shell loads, fixed per build.
//!
//! Each environment is a separate build (staging or production) with its own identifier, so the
//! two install side by side and share neither cookies nor preferences. The address comes from
//! `plugins.cadenway.appUrl` in the Tauri configuration of that build. A debug build also accepts
//! `CADENWAY_APP_URL`, for the local stack or `ng serve`; a release build ignores it.

use std::fmt;

use url::Url;

/// Configuration key, under `plugins`, that holds the shell's own settings.
pub const CONFIG_KEY: &str = "cadenway";

/// Environment variable that overrides the address in a debug build only.
pub const OVERRIDE_VARIABLE: &str = "CADENWAY_APP_URL";

/// The origin the shell keeps in its window and the address it opens at start.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct AppTarget {
    url: Url,
}

/// Why a configured address cannot be the shell's target.
///
/// The rejected value is never kept: an address refused for carrying credentials would otherwise
/// print them in the startup error and its logs.
#[derive(Debug, PartialEq, Eq)]
pub enum TargetError {
    /// The configuration has no `plugins.cadenway.appUrl` string.
    Missing,
    /// The value is not an absolute URL.
    Invalid,
    /// The address is not `https`, or plain `http` outside a debug build on a loopback host.
    InsecureScheme,
    /// The address carries a user name, a password, a query or a fragment.
    UnexpectedParts,
}

impl fmt::Display for TargetError {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        match self {
            Self::Missing => write!(f, "plugins.{CONFIG_KEY}.appUrl is missing"),
            Self::Invalid => write!(f, "the application address is not an absolute URL"),
            Self::InsecureScheme => write!(
                f,
                "the application address must use https (http only on a loopback host in a debug build)"
            ),
            Self::UnexpectedParts => write!(
                f,
                "the application address must not carry credentials, a query or a fragment"
            ),
        }
    }
}

impl std::error::Error for TargetError {}

impl AppTarget {
    /// Reads the target from the `plugins.cadenway` configuration value, then applies the debug
    /// override when one is given.
    pub fn resolve(
        plugin_config: Option<&serde_json::Value>,
        debug_override: Option<String>,
    ) -> Result<Self, TargetError> {
        if let Some(value) = debug_override.filter(|value| !value.trim().is_empty()) {
            return Self::parse(value.trim(), true);
        }
        let value = plugin_config
            .and_then(|config| config.get("appUrl"))
            .and_then(serde_json::Value::as_str)
            .ok_or(TargetError::Missing)?;
        Self::parse(value, cfg!(debug_assertions))
    }

    /// Parses and checks an address; `allow_loopback_http` admits `http` on a loopback host.
    pub fn parse(value: &str, allow_loopback_http: bool) -> Result<Self, TargetError> {
        let url = Url::parse(value).map_err(|_| TargetError::Invalid)?;
        let secure = url.scheme() == "https";
        let loopback_http = allow_loopback_http && url.scheme() == "http" && is_loopback(&url);
        if !secure && !loopback_http {
            return Err(TargetError::InsecureScheme);
        }
        if url.host_str().is_none_or(str::is_empty) {
            return Err(TargetError::Invalid);
        }
        if !url.username().is_empty()
            || url.password().is_some()
            || url.query().is_some()
            || url.fragment().is_some()
        {
            return Err(TargetError::UnexpectedParts);
        }
        Ok(Self { url })
    }

    /// The address the window opens once the application answers.
    pub fn url(&self) -> &Url {
        &self.url
    }

    /// Tells whether a URL belongs to the application's origin (scheme, host and port).
    pub fn is_same_origin(&self, other: &Url) -> bool {
        self.url.origin() == other.origin()
    }

    /// The application's origin as a page reads it in `location.origin`: scheme, host and a
    /// non-default port, without a trailing slash.
    pub fn origin(&self) -> String {
        self.url.origin().ascii_serialization()
    }
}

/// Loopback hosts the local stack and `ng serve` use: `localhost`, `*.localhost` and loopback IPs.
fn is_loopback(url: &Url) -> bool {
    match url.host() {
        Some(url::Host::Domain(host)) => host == "localhost" || host.ends_with(".localhost"),
        Some(url::Host::Ipv4(address)) => address.is_loopback(),
        Some(url::Host::Ipv6(address)) => address.is_loopback(),
        None => false,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_configured_address() {
        let config = json!({ "appUrl": "https://app.staging.cadenway.com/" });
        let target = AppTarget::resolve(Some(&config), None).unwrap();
        assert_eq!(target.url().as_str(), "https://app.staging.cadenway.com/");
    }

    #[test]
    fn prefers_a_non_empty_override() {
        let config = json!({ "appUrl": "https://app.staging.cadenway.com/" });
        let target =
            AppTarget::resolve(Some(&config), Some("http://app.cadenway.localhost".into()))
                .unwrap();
        assert_eq!(target.url().as_str(), "http://app.cadenway.localhost/");
        let blank = AppTarget::resolve(Some(&config), Some("  ".into())).unwrap();
        assert_eq!(blank.url().as_str(), "https://app.staging.cadenway.com/");
    }

    #[test]
    fn refuses_a_missing_address() {
        assert_eq!(AppTarget::resolve(None, None), Err(TargetError::Missing));
        let config = json!({ "appUrl": 3 });
        assert_eq!(AppTarget::resolve(Some(&config), None), Err(TargetError::Missing));
    }

    #[test]
    fn admits_plain_http_only_on_loopback_hosts_when_allowed() {
        assert!(AppTarget::parse("http://localhost:4200", true).is_ok());
        assert!(AppTarget::parse("http://app.cadenway.localhost", true).is_ok());
        assert!(AppTarget::parse("http://127.0.0.1:4200", true).is_ok());
        assert!(AppTarget::parse("http://[::1]:4200", true).is_ok());
        assert!(matches!(
            AppTarget::parse("http://localhost:4200", false),
            Err(TargetError::InsecureScheme)
        ));
        assert!(matches!(
            AppTarget::parse("http://app.cadenway.com", true),
            Err(TargetError::InsecureScheme)
        ));
        assert!(matches!(
            AppTarget::parse("http://localhost.evil.example", true),
            Err(TargetError::InsecureScheme)
        ));
    }

    #[test]
    fn refuses_other_schemes_and_extra_parts() {
        assert!(matches!(
            AppTarget::parse("file:///etc/passwd", true),
            Err(TargetError::InsecureScheme)
        ));
        assert!(matches!(AppTarget::parse("app.cadenway.com", true), Err(TargetError::Invalid)));
        for value in [
            "https://user@app.cadenway.com/",
            "https://user:secret@app.cadenway.com/",
            "https://app.cadenway.com/?next=/",
            "https://app.cadenway.com/#top",
        ] {
            assert!(
                matches!(AppTarget::parse(value, true), Err(TargetError::UnexpectedParts)),
                "{value}"
            );
        }
    }

    #[test]
    fn never_reports_the_rejected_address() {
        let error = AppTarget::parse("https://user:secret@app.cadenway.com/", true).unwrap_err();
        let report = format!("{error} {error:?}");
        assert!(!report.contains("secret") && !report.contains("user"), "{report}");
    }

    #[test]
    fn compares_origins_with_scheme_host_and_port() {
        let target = AppTarget::parse("https://app.cadenway.com/", false).unwrap();
        let same = Url::parse("https://app.cadenway.com/en/spaces?x=1").unwrap();
        let port = Url::parse("https://app.cadenway.com:8443/").unwrap();
        let scheme = Url::parse("http://app.cadenway.com/").unwrap();
        let sub = Url::parse("https://evil.app.cadenway.com/").unwrap();
        assert!(target.is_same_origin(&same));
        assert!(!target.is_same_origin(&port));
        assert!(!target.is_same_origin(&scheme));
        assert!(!target.is_same_origin(&sub));
    }

    #[test]
    fn serializes_the_origin_as_location_origin() {
        let target = AppTarget::parse("https://app.cadenway.com/", false).unwrap();
        assert_eq!(target.origin(), "https://app.cadenway.com");
        let local = AppTarget::parse("http://localhost:4200/", true).unwrap();
        assert_eq!(local.origin(), "http://localhost:4200");
        let default_port = AppTarget::parse("https://app.cadenway.com:443/", false).unwrap();
        assert_eq!(default_port.origin(), "https://app.cadenway.com");
    }
}
