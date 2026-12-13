//! Updates of the shell itself, in the builds the release workflow makes.
//!
//! The release workflow adds the updater's configuration to the staging and production builds
//! (`tauri.updater.conf.json`, `tauri.production.updater.conf.json`, and the environment's own
//! public key, from the `TAURI_UPDATER_PUBKEY_<ENV>` repository variables: staging and production
//! never share a key); `pnpm dev`, the debug builds of CI and any local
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
//! ([`install_on_exit`], without starting it again) or when the page asks to restart
//! (`restartToUpdate`), and announced to the page once per version ([`Updates::next_ready`]).
//! The checks go on while it waits: when the feed withdraws it (it announces this shell's own
//! version, or nothing), the package is dropped, `restartToUpdate` is refused and
//! `checkForUpdates` answers `up-to-date`; when the feed announces another version, that one is
//! downloaded in its place ([`Phase::answer`]). The page's waiting call ends with nothing after
//! [`WAIT_LIMIT`], or as soon as a reloaded page waits in its place.

use std::cmp::Ordering;
use std::sync::{Mutex, PoisonError};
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

/// Longest wait of the page's call for a ready update; it then answers nothing and the page asks
/// again if it still listens.
pub const WAIT_LIMIT: Duration = Duration::from_secs(10 * 60);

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

/// What the feed answered a check with.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Feed<'a> {
    /// It could not be read, or its answer was refused.
    Unreadable,
    /// It announces this shell's own version, or nothing to install.
    Nothing,
    /// It announces this other release.
    Offers(&'a str),
}

/// What a check does once the feed answered.
#[derive(Debug, PartialEq, Eq)]
enum Next {
    /// The check is over, with this outcome.
    Done(Check),
    /// Download the version the feed offers.
    Download,
}

/// Where the updater stands; `P` is the downloaded package.
#[derive(Debug)]
struct Phase<P> {
    /// A check, or the download it started, is under way.
    busy: bool,
    /// The package downloaded and verified, with its version.
    ready: Option<(String, P)>,
}

impl<P> Phase<P> {
    const fn new() -> Self {
        Self { busy: false, ready: None }
    }

    /// Starts a check unless one is under way. A waiting package does not stop it: the feed may
    /// have withdrawn or replaced that version since.
    fn start(&mut self) -> bool {
        !std::mem::replace(&mut self.busy, true)
    }

    /// What a check that could not start answers.
    fn under_way(&self) -> Check {
        if self.ready.is_some() { Check::Ready } else { Check::Downloading }
    }

    /// Applies the feed's answer. The feed is the desired state: a package it no longer announces
    /// is dropped, one it still announces is kept, and another version replaces it.
    fn answer(&mut self, feed: Feed<'_>) -> Next {
        match feed {
            Feed::Unreadable => {
                self.busy = false;
                Next::Done(if self.ready.is_some() { Check::Ready } else { Check::Unavailable })
            }
            Feed::Nothing => {
                self.busy = false;
                self.ready = None;
                Next::Done(Check::UpToDate)
            }
            Feed::Offers(version) if self.version() == Some(version) => {
                self.busy = false;
                Next::Done(Check::Ready)
            }
            Feed::Offers(_) => {
                self.ready = None;
                Next::Download
            }
        }
    }

    /// Keeps the package the download under way brought.
    fn downloaded(&mut self, version: String, pending: P) {
        if std::mem::replace(&mut self.busy, false) {
            self.ready = Some((version, pending));
        }
    }

    /// Ends a download that brought nothing.
    fn failed(&mut self) {
        self.busy = false;
    }

    /// Takes the waiting package, once.
    fn take(&mut self) -> Option<P> {
        self.ready.take().map(|(_, pending)| pending)
    }

    /// The version of the waiting package.
    fn version(&self) -> Option<&str> {
        self.ready.as_ref().map(|(version, _)| version.as_str())
    }
}

/// When a downloaded update is installed.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Moment {
    /// The shell quits: the next launch runs the new version, nothing starts now.
    Exit,
    /// The page asked to restart into the new version.
    Restart,
}

impl Moment {
    /// Whether the Windows installer starts the shell again once it is done; on macOS and Linux
    /// the shell restarts itself after a restart only.
    const fn relaunches(self) -> bool {
        matches!(self, Self::Restart)
    }
}

/// A downloaded and verified package.
pub struct Pending {
    update: Update,
    bytes: Vec<u8>,
}

impl Pending {
    /// Installs the package; on Windows the installer then ends the process, and starts the shell
    /// again only for a [`Moment::Restart`]. The updater verifies the bytes against the public key
    /// again first.
    pub fn install(self, moment: Moment) -> bool {
        self.update.restart_after_install(moment.relaunches()).install(&self.bytes).is_ok()
    }
}

/// What the page's waiting call watches: the version of the waiting package, and which call is
/// the latest, since one document waits at a time and a reloaded page replaces the previous one.
#[derive(Debug, Default)]
struct Watched {
    ready: Option<String>,
    wait: u64,
}

/// The updater's state in the application; disabled in builds without an updater.
pub struct Updates<P = Pending> {
    enabled: bool,
    phase: Mutex<Phase<P>>,
    watched: watch::Sender<Watched>,
}

impl<P> Updates<P> {
    /// The state of a build with (`enabled`) or without an updater.
    pub fn new(enabled: bool) -> Self {
        Self { enabled, phase: Mutex::new(Phase::new()), watched: watch::Sender::default() }
    }

    /// Whether this build updates itself.
    pub fn is_enabled(&self) -> bool {
        self.enabled
    }

    /// Changes the phase, then tells the waiting call which package waits now.
    fn change<T>(&self, apply: impl FnOnce(&mut Phase<P>) -> T) -> T {
        let mut phase = self.phase.lock().unwrap_or_else(PoisonError::into_inner);
        let outcome = apply(&mut phase);
        let ready = phase.version().map(str::to_owned);
        drop(phase);
        self.watched.send_if_modified(|watched| {
            let changed = watched.ready != ready;
            watched.ready = ready;
            changed
        });
        outcome
    }

    /// Takes the waiting package to install it, once.
    pub fn take_ready(&self) -> Option<P> {
        self.change(Phase::take)
    }

    /// Waits for a ready update other than the one the page has seen, and answers its version; at
    /// once when one is already ready, so a page that subscribes late still hears of it. Answers
    /// `None` at the `limit`, or as soon as a newer call (a reloaded page) replaces this one.
    pub async fn next_ready(&self, seen: &Seen, limit: Duration) -> Option<String> {
        let mut wait = 0;
        self.watched.send_modify(|watched| {
            watched.wait = watched.wait.wrapping_add(1);
            wait = watched.wait;
        });
        let mut receiver = self.watched.subscribe();
        let seen = seen.version();
        let found = tokio::time::timeout(
            limit,
            receiver.wait_for(|watched| {
                watched.wait != wait
                    || watched.ready.as_deref().is_some_and(|version| Some(version) != seen)
            }),
        )
        .await
        .ok()?
        .ok()?;
        if found.wait == wait { found.ready.clone() } else { None }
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

/// Asks the feed for the desired version, a package already waiting included; when it differs
/// from this shell's and from the waiting one, downloads it in the background.
pub async fn check<R: Runtime>(app: &AppHandle<R>) -> Check {
    let Some(updates) = app.try_state::<Updates>() else { return Check::Unavailable };
    if !updates.is_enabled() {
        return Check::Unavailable;
    }
    if let Some(under_way) = updates.change(|phase| (!phase.start()).then(|| phase.under_way())) {
        return under_way;
    }
    let found = find(app).await;
    let feed = match &found {
        None => Feed::Unreadable,
        Some(None) => Feed::Nothing,
        Some(Some(update)) => Feed::Offers(&update.version),
    };
    match updates.change(|phase| phase.answer(feed)) {
        Next::Done(outcome) => outcome,
        Next::Download => {
            if let Some(Some(update)) = found {
                let app = app.clone();
                tauri::async_runtime::spawn(async move { download(&app, update).await });
            }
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
            updates.change(|phase| phase.downloaded(version, Pending { update, bytes }));
        }
        _ => updates.change(Phase::failed),
    }
}

/// Installs a waiting package as the shell exits: the next launch runs the new version, and
/// nothing starts the shell again now.
pub fn install_on_exit<R: Runtime>(app: &AppHandle<R>) {
    if let Some(updates) = app.try_state::<Updates>()
        && let Some(pending) = updates.take_ready()
    {
        // Nothing is left to tell anyone: a package that does not install waits for the next check.
        let _ = pending.install(Moment::Exit);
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

    /// A phase whose check downloaded `version`.
    fn ready(version: &str) -> Phase<&'static str> {
        let mut phase = Phase::new();
        assert!(phase.start());
        assert_eq!(phase.answer(Feed::Offers(version)), Next::Download);
        phase.downloaded(version.to_owned(), "package");
        phase
    }

    #[test]
    fn checks_and_downloads_one_at_a_time() {
        let mut phase: Phase<&str> = Phase::new();
        assert!(phase.start());
        assert!(!phase.start(), "a second check waits for the first");
        assert_eq!(phase.under_way(), Check::Downloading);
        assert_eq!(phase.answer(Feed::Nothing), Next::Done(Check::UpToDate));
        assert!(phase.start(), "a check that found nothing frees the next one");
        assert_eq!(phase.answer(Feed::Offers("2.0.0")), Next::Download);
        assert!(!phase.start(), "the download keeps the check's turn");
        assert_eq!(phase.take(), None, "nothing installs before the download ends");
        phase.downloaded("2.0.0".into(), "package");
        assert_eq!(phase.version(), Some("2.0.0"));
        assert!(phase.start(), "a waiting package does not stop the next check");
        assert_eq!(phase.under_way(), Check::Ready);
        assert_eq!(phase.answer(Feed::Offers("2.0.0")), Next::Done(Check::Ready));
        assert!(phase.start());
        assert_eq!(phase.answer(Feed::Unreadable), Next::Done(Check::Ready), "kept offline");
        assert_eq!(phase.take(), Some("package"));
        assert_eq!(phase.take(), None, "a package installs once");
        assert!(phase.start());
        assert_eq!(phase.answer(Feed::Unreadable), Next::Done(Check::Unavailable));
    }

    #[test]
    fn drops_or_replaces_a_package_the_feed_no_longer_announces() {
        // Withdrawn: the feed announces this shell's version again, or nothing.
        let mut phase = ready("2.0.0");
        assert!(phase.start());
        assert_eq!(phase.answer(Feed::Nothing), Next::Done(Check::UpToDate));
        assert_eq!(phase.version(), None);
        assert_eq!(phase.take(), None, "a withdrawn package never installs");
        // Replaced: another version is downloaded instead, and nothing waits meanwhile.
        let mut phase = ready("2.0.0");
        assert!(phase.start());
        assert_eq!(phase.answer(Feed::Offers("1.9.0")), Next::Download);
        assert_eq!(phase.version(), None);
        phase.downloaded("1.9.0".into(), "older");
        assert_eq!(phase.version(), Some("1.9.0"));
        assert_eq!(phase.take(), Some("older"));
        // A replacement that fails to download leaves nothing waiting.
        let mut phase = ready("2.0.0");
        assert!(phase.start());
        assert_eq!(phase.answer(Feed::Offers("2.0.1")), Next::Download);
        phase.failed();
        assert_eq!(phase.version(), None);
        assert!(phase.start());
    }

    #[test]
    fn keeps_a_package_only_from_a_download_under_way() {
        let mut phase: Phase<&str> = Phase::new();
        phase.downloaded("2.0.0".into(), "stray");
        assert_eq!(phase.take(), None);
        assert!(phase.start());
    }

    #[test]
    fn restarts_the_shell_only_when_the_page_asks() {
        assert!(!Moment::Exit.relaunches(), "quitting with a ready update does not relaunch");
        assert!(Moment::Restart.relaunches());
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
        const SHORT: Duration = Duration::from_millis(20);
        const LONG: Duration = Duration::from_secs(60);
        let updates: Updates<&str> = Updates::new(true);
        let download = |version: &str| {
            updates.change(|phase| {
                assert!(phase.start());
                assert_eq!(phase.answer(Feed::Offers(version)), Next::Download);
                phase.downloaded(version.to_owned(), "package");
            });
        };
        tauri::async_runtime::block_on(async {
            // Nothing ready: the page's call ends at its limit with nothing.
            assert_eq!(updates.next_ready(&Seen::Nothing, SHORT).await, None);
            download("2.0.0");
            // A page that subscribes after the announcement still hears of it.
            assert_eq!(updates.next_ready(&Seen::Nothing, LONG).await.as_deref(), Some("2.0.0"));
            // A page that has seen it waits for another one.
            let seen = Seen::Version("2.0.0".into());
            assert_eq!(updates.next_ready(&seen, SHORT).await, None);
            download("1.9.0");
            assert_eq!(updates.next_ready(&seen, LONG).await.as_deref(), Some("1.9.0"));
            // Withdrawn: nothing is announced any more.
            updates.change(|phase| {
                assert!(phase.start());
                phase.answer(Feed::Nothing)
            });
            assert_eq!(updates.next_ready(&Seen::Nothing, SHORT).await, None);
        });
    }

    #[test]
    fn a_reloaded_page_replaces_the_previous_wait() {
        let updates = std::sync::Arc::new(Updates::<&str>::new(true));
        tauri::async_runtime::block_on(async {
            let previous = tauri::async_runtime::spawn({
                let updates = updates.clone();
                async move { updates.next_ready(&Seen::Nothing, Duration::from_secs(60)).await }
            });
            tokio::time::sleep(Duration::from_millis(50)).await;
            // The new document's call ends the previous document's at once, with nothing.
            assert_eq!(updates.next_ready(&Seen::Nothing, Duration::from_millis(20)).await, None);
            let ended = tokio::time::timeout(Duration::from_secs(5), previous).await;
            assert!(matches!(ended, Ok(Ok(None))), "{ended:?}");
        });
    }
}
