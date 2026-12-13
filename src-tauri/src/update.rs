//! Updates of the shell itself, in the builds the release workflow makes.
//!
//! The release workflow adds the updater's configuration to the staging and production builds
//! (`tauri.updater.conf.json`, `tauri.production.updater.conf.json`, and the public key of the
//! `TAURI_UPDATER_PUBKEY` repository variable); `pnpm dev`, the debug builds of CI and any local
//! build have none, so they register no updater and offer no update capability ([`is_configured`]).
//! A package that a system manager or an administrator updates (`.deb`, `.rpm`, MSI) has none
//! either ([`replaces`]).
//!
//! The feed (`https://updates.<domain>/desktop/update.json`, served by cadenway-ops) is the
//! desired state: the shell installs any version it announces that differs from its own, older
//! ones included, so a deploy of an older version rolls installed shells back ([`is_wanted`]).
//! It checks at start-up and every six hours ([`start`]), or when the page asks
//! (`checkForUpdates`), one check or download at a time ([`Phase`]). The updater verifies the
//! download against the public key built into the shell, and the signature must carry the version
//! the feed announces (`requireSignedVersion`): a feed cannot pair a version number with another
//! release's package. A downloaded update waits: it is installed when the shell exits
//! ([`install_on_exit`]) or when the page asks to restart (`restartToUpdate`), and announced to the
//! page once per version ([`Updates::next_ready`]).

use std::cmp::Ordering;
use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use semver::Version;
use serde::Serialize;
use serde_json::Value;
use tauri::utils::config::BundleType;
use tauri::{AppHandle, Manager, Runtime};
use tauri_plugin_updater::{Update, UpdaterExt};
use tokio::sync::watch;
use url::Url;

/// The key of the updater's configuration under `plugins`.
pub const CONFIG_KEY: &str = "updater";

/// Time between two scheduled checks.
const INTERVAL: Duration = Duration::from_secs(6 * 60 * 60);

/// Longest wait for the feed's answer.
const CHECK_TIMEOUT: Duration = Duration::from_secs(60);

/// Longest download of a package, on a slow connection.
const DOWNLOAD_TIMEOUT: Duration = Duration::from_secs(30 * 60);

/// Longest version text the page may send back (`999999999.999999999.999999999` is 29).
const VERSION_LENGTH: usize = 32;

/// The configuration flags that would weaken the updater's checks; none may be on.
const DANGEROUS_FLAGS: [&str; 3] = [
    "dangerousInsecureTransportProtocol",
    "dangerousAcceptInvalidCerts",
    "dangerousAcceptInvalidHostnames",
];

/// Tells whether the build's configuration sets the updater up completely: a public key, `https:`
/// endpoints, signatures bound to their version, and none of the flags that weaken the checks.
/// Anything less leaves the build without an updater.
pub fn is_configured(config: Option<&Value>) -> bool {
    let Some(config) = config else { return false };
    let has_key =
        config.get("pubkey").and_then(Value::as_str).is_some_and(|key| !key.trim().is_empty());
    let endpoints = config.get("endpoints").and_then(Value::as_array);
    let secure_endpoints = endpoints.is_some_and(|endpoints| {
        !endpoints.is_empty()
            && endpoints.iter().all(|endpoint| {
                endpoint.as_str().and_then(|text| Url::parse(text).ok()).is_some_and(|url| {
                    url.scheme() == "https"
                        && url.host_str().is_some()
                        && url.username().is_empty()
                        && url.password().is_none()
                })
            })
    });
    let signed_version = config.get("requireSignedVersion") == Some(&Value::Bool(true));
    let weakened = DANGEROUS_FLAGS
        .iter()
        .any(|flag| config.get(*flag).is_some_and(|value| *value != Value::Bool(false)));
    has_key && secure_endpoints && signed_version && !weakened
}

/// Tells whether the updater replaces this package: the NSIS installer on Windows, the
/// application on macOS, the `AppImage` on Linux. The `.deb` and `.rpm` packages follow the system's
/// package manager and the MSI the administrator who deployed it; an unbundled executable (a
/// `--no-bundle` build) has nothing to replace.
pub fn replaces(bundle: Option<BundleType>) -> bool {
    matches!(bundle, Some(BundleType::Nsis | BundleType::App | BundleType::AppImage))
}

/// Tells whether a version is a release `major.minor.patch`, without pre-release or build parts.
fn is_release(version: &Version) -> bool {
    version.pre.is_empty() && version.build.is_empty()
}

/// The comparator: the feed's version is wanted when it is a release and differs from the
/// running one, newer or older. The feed is the desired state.
pub fn is_wanted(current: &Version, offered: &Version) -> bool {
    is_release(offered) && offered.cmp_precedence(current) != Ordering::Equal
}

/// A release version written as the web application reads it (`major.minor.patch`).
pub fn release_version(text: &str) -> Option<Version> {
    if text.len() > VERSION_LENGTH {
        return None;
    }
    let version = Version::parse(text).ok()?;
    (is_release(&version) && version.to_string() == text).then_some(version)
}

/// The version the page already announced, which it sends back when it waits for the next one.
#[derive(Debug, PartialEq, Eq)]
pub enum Seen {
    /// The page has seen no update yet (`null`).
    Nothing,
    /// The page has seen this one.
    Version(String),
}

impl Seen {
    /// Reads what the page sent: `null` or a release version; anything else is refused.
    pub fn parse(value: &Value) -> Option<Self> {
        match value {
            Value::Null => Some(Self::Nothing),
            Value::String(text) => release_version(text).map(|_| Self::Version(text.clone())),
            _ => None,
        }
    }

    fn version(&self) -> Option<&str> {
        match self {
            Self::Nothing => None,
            Self::Version(version) => Some(version),
        }
    }
}

/// The answer of `checkForUpdates`, as the web application names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Check {
    /// The feed announces this version, or nothing.
    UpToDate,
    /// Another version is downloading, or a check is under way.
    Downloading,
    /// Another version is downloaded and waits for a restart.
    Ready,
    /// The feed could not be read or its answer was refused.
    Unavailable,
}

/// What the page receives once an update is ready: its version.
#[derive(Debug, Serialize, PartialEq, Eq)]
pub struct Announced {
    pub version: String,
}

/// Where the updater stands; `P` is the downloaded package.
#[derive(Debug)]
enum Phase<P> {
    /// Nothing under way.
    Idle,
    /// A check or a download is under way.
    Busy,
    /// A package is downloaded and verified.
    Ready { pending: P },
}

/// What a check may do when it starts.
#[derive(Debug, PartialEq, Eq)]
enum Start {
    /// Ask the feed.
    Check,
    /// Another check or a download is under way.
    Busy,
    /// A package already waits for a restart.
    Ready,
}

impl<P> Phase<P> {
    /// Starts a check unless one is under way or a package waits.
    fn start(&mut self) -> Start {
        match self {
            Self::Idle => {
                *self = Self::Busy;
                Start::Check
            }
            Self::Busy => Start::Busy,
            Self::Ready { .. } => Start::Ready,
        }
    }

    /// Ends a check or a download that brought nothing to install.
    fn settle(&mut self) {
        if matches!(self, Self::Busy) {
            *self = Self::Idle;
        }
    }

    /// Keeps the package a download brought.
    fn ready(&mut self, pending: P) {
        if matches!(self, Self::Busy) {
            *self = Self::Ready { pending };
        }
    }

    /// Takes the waiting package, once.
    fn take(&mut self) -> Option<P> {
        match std::mem::replace(self, Self::Idle) {
            Self::Ready { pending } => Some(pending),
            other => {
                *self = other;
                None
            }
        }
    }
}

/// A downloaded and verified package.
pub struct Pending {
    update: Update,
    bytes: Vec<u8>,
}

impl Pending {
    /// Installs the package; on Windows the installer then ends the process. The updater verifies
    /// the bytes against the public key again first.
    pub fn install(self) -> bool {
        self.update.install(&self.bytes).is_ok()
    }
}

/// The updater's state in the application; disabled in builds without an updater.
pub struct Updates {
    enabled: bool,
    phase: Mutex<Phase<Pending>>,
    announced: watch::Sender<Option<String>>,
}

impl Updates {
    /// The state of a build with (`enabled`) or without an updater.
    pub fn new(enabled: bool) -> Self {
        Self { enabled, phase: Mutex::new(Phase::Idle), announced: watch::Sender::new(None) }
    }

    /// Whether this build updates itself.
    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    fn lock(&self) -> MutexGuard<'_, Phase<Pending>> {
        self.phase.lock().unwrap_or_else(PoisonError::into_inner)
    }

    /// Takes the waiting package to install it, once.
    pub fn take_ready(&self) -> Option<Pending> {
        self.lock().take()
    }

    /// Waits for a ready update other than the one the page has seen, and answers its version;
    /// answers at once when one is already ready, so a page that subscribes late still hears of it.
    pub async fn next_ready(&self, seen: &Seen) -> Option<String> {
        let mut receiver = self.announced.subscribe();
        let seen = seen.version();
        let found = receiver
            .wait_for(|ready| ready.as_deref().is_some_and(|version| Some(version) != seen))
            .await
            .ok()?;
        found.clone()
    }
}

/// Checks at start-up, then every six hours.
pub fn start<R: Runtime>(app: &AppHandle<R>) {
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        loop {
            check(&app).await;
            tokio::time::sleep(INTERVAL).await;
        }
    });
}

/// Asks the feed for the desired version; when it differs, downloads it in the background.
pub async fn check<R: Runtime>(app: &AppHandle<R>) -> Check {
    let Some(updates) = app.try_state::<Updates>() else { return Check::Unavailable };
    if !updates.is_enabled() {
        return Check::Unavailable;
    }
    match updates.lock().start() {
        Start::Check => {}
        Start::Busy => return Check::Downloading,
        Start::Ready => return Check::Ready,
    }
    match find(app).await {
        None => {
            updates.lock().settle();
            Check::Unavailable
        }
        Some(None) => {
            updates.lock().settle();
            Check::UpToDate
        }
        Some(Some(update)) => {
            let app = app.clone();
            tauri::async_runtime::spawn(async move { download(&app, update).await });
            Check::Downloading
        }
    }
}

/// The feed's answer: `None` when it could not be read or was refused, `Some(None)` when it
/// announces nothing to install.
async fn find<R: Runtime>(app: &AppHandle<R>) -> Option<Option<Update>> {
    let updater = app
        .updater_builder()
        .version_comparator(|current, offered| is_wanted(&current, &offered.version))
        .build()
        .ok()?;
    tokio::time::timeout(CHECK_TIMEOUT, updater.check()).await.ok()?.ok()
}

/// Downloads and verifies the package, then announces it to the page.
async fn download<R: Runtime>(app: &AppHandle<R>, update: Update) {
    let Some(updates) = app.try_state::<Updates>() else { return };
    let version = update.version.clone();
    let bytes = if release_version(&version).is_some() {
        tokio::time::timeout(DOWNLOAD_TIMEOUT, update.download(|_, _| {}, || {})).await.ok()
    } else {
        None
    };
    match bytes {
        Some(Ok(bytes)) => {
            updates.lock().ready(Pending { update, bytes });
            updates.announced.send_replace(Some(version));
        }
        _ => updates.lock().settle(),
    }
}

/// Installs a waiting package as the shell exits: the next launch runs the new version.
pub fn install_on_exit<R: Runtime>(app: &AppHandle<R>) {
    if let Some(updates) = app.try_state::<Updates>()
        && let Some(pending) = updates.take_ready()
    {
        // Nothing is left to tell anyone: a package that does not install waits for the next check.
        let _ = pending.install();
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn version(text: &str) -> Version {
        Version::parse(text).unwrap()
    }

    fn configured() -> Value {
        json!({
            "pubkey": "a public key from the release workflow",
            "endpoints": ["https://updates.cadenway.com/desktop/update.json"],
            "requireSignedVersion": true,
            "windows": { "installMode": "passive" }
        })
    }

    #[test]
    fn needs_a_complete_and_strict_configuration() {
        assert!(is_configured(Some(&configured())));
        assert!(!is_configured(None));
        let changes = [
            ("pubkey", Value::Null),
            ("pubkey", json!("  ")),
            ("pubkey", json!(1)),
            ("endpoints", Value::Null),
            ("endpoints", json!([])),
            ("endpoints", json!(["http://updates.cadenway.com/desktop/update.json"])),
            ("endpoints", json!(["https://user:secret@updates.cadenway.com/desktop/update.json"])),
            ("endpoints", json!(["https://updates.cadenway.com/", "file:///tmp/update.json"])),
            ("endpoints", json!(["not a url"])),
            ("requireSignedVersion", Value::Null),
            ("requireSignedVersion", json!(false)),
            ("dangerousInsecureTransportProtocol", json!(true)),
            ("dangerousAcceptInvalidCerts", json!(true)),
            ("dangerousAcceptInvalidHostnames", json!("yes")),
        ];
        for (key, value) in changes {
            let mut config = configured();
            if value.is_null() {
                config.as_object_mut().unwrap().remove(key);
            } else {
                config[key] = value.clone();
            }
            assert!(!is_configured(Some(&config)), "{key}: {value}");
        }
        let mut explicit = configured();
        explicit["dangerousInsecureTransportProtocol"] = json!(false);
        assert!(is_configured(Some(&explicit)));
    }

    #[test]
    fn replaces_only_the_packages_it_owns() {
        for bundle in [BundleType::Nsis, BundleType::App, BundleType::AppImage] {
            let label = format!("{bundle:?}");
            assert!(replaces(Some(bundle)), "{label}");
        }
        for bundle in [BundleType::Msi, BundleType::Deb, BundleType::Rpm, BundleType::Dmg] {
            let label = format!("{bundle:?}");
            assert!(!replaces(Some(bundle)), "{label}");
        }
        assert!(!replaces(None));
    }

    #[test]
    fn installs_any_other_release_older_ones_included() {
        let current = version("1.4.2");
        for offered in ["1.4.3", "2.0.0", "1.4.1", "0.9.0"] {
            assert!(is_wanted(&current, &version(offered)), "{offered}");
        }
        for offered in ["1.4.2", "1.4.2+build.7", "1.5.0-rc.1", "1.4.3+build.1"] {
            assert!(!is_wanted(&current, &version(offered)), "{offered}");
        }
        // A pre-release shell still moves to the release the feed names.
        assert!(is_wanted(&version("1.5.0-rc.1"), &version("1.5.0")));
    }

    #[test]
    fn reads_release_versions_as_the_web_application_writes_them() {
        assert_eq!(release_version("1.2.3"), Some(version("1.2.3")));
        assert_eq!(
            release_version("999999999.999999999.999999999"),
            Some(version("999999999.999999999.999999999"))
        );
        for text in ["", "1.2", "v1.2.3", "01.2.3", "1.2.3-rc.1", "1.2.3+7", " 1.2.3", "1.2.3\n"] {
            assert_eq!(release_version(text), None, "{text:?}");
        }
        assert_eq!(release_version(&format!("1.2.{}", "9".repeat(40))), None);
    }

    #[test]
    fn reads_the_version_the_page_has_seen() {
        assert_eq!(Seen::parse(&Value::Null), Some(Seen::Nothing));
        assert_eq!(Seen::parse(&json!("2.0.1")), Some(Seen::Version("2.0.1".into())));
        for value in [json!("2.0"), json!(2), json!({ "version": "2.0.1" }), json!(["2.0.1"])] {
            assert_eq!(Seen::parse(&value), None, "{value}");
        }
    }

    #[test]
    fn checks_and_downloads_one_at_a_time() {
        let mut phase: Phase<&str> = Phase::Idle;
        assert_eq!(phase.start(), Start::Check);
        assert_eq!(phase.start(), Start::Busy, "a second check waits for the first");
        assert_eq!(phase.take(), None);
        phase.settle();
        assert_eq!(phase.start(), Start::Check, "a check that found nothing frees the next one");
        phase.ready("package");
        assert_eq!(phase.start(), Start::Ready, "a ready package is not downloaded again");
        phase.settle();
        assert_eq!(phase.start(), Start::Ready, "a late failure does not drop the package");
        assert_eq!(phase.take(), Some("package"));
        assert_eq!(phase.take(), None, "a package installs once");
        assert_eq!(phase.start(), Start::Check);
    }

    #[test]
    fn keeps_a_package_only_from_a_download_under_way() {
        let mut phase: Phase<&str> = Phase::Idle;
        phase.ready("stray");
        assert_eq!(phase.take(), None);
        assert!(matches!(phase, Phase::Idle));
    }

    #[test]
    fn answers_as_the_web_application_names_the_outcomes() {
        let answers: Vec<Value> =
            [Check::UpToDate, Check::Downloading, Check::Ready, Check::Unavailable]
                .iter()
                .map(|check| serde_json::to_value(check).unwrap())
                .collect();
        assert_eq!(
            answers,
            [json!("up-to-date"), json!("downloading"), json!("ready"), json!("unavailable")]
        );
        let announced = serde_json::to_value(Announced { version: "1.2.3".into() }).unwrap();
        assert_eq!(announced, json!({ "version": "1.2.3" }));
    }

    #[test]
    fn announces_each_ready_version_once_to_each_waiting_page() {
        let updates = Updates::new(true);
        tauri::async_runtime::block_on(async {
            // Nothing ready: a page waits.
            let waiting =
                tokio::time::timeout(Duration::from_millis(20), updates.next_ready(&Seen::Nothing));
            assert!(waiting.await.is_err());
            updates.announced.send_replace(Some("2.0.0".into()));
            // A page that subscribes after the announcement still hears of it.
            assert_eq!(updates.next_ready(&Seen::Nothing).await.as_deref(), Some("2.0.0"));
            // A page that has seen it waits for another one.
            let seen = Seen::Version("2.0.0".into());
            let again = tokio::time::timeout(Duration::from_millis(20), updates.next_ready(&seen));
            assert!(again.await.is_err());
            updates.announced.send_replace(Some("1.9.0".into()));
            assert_eq!(updates.next_ready(&seen).await.as_deref(), Some("1.9.0"));
        });
    }
}
