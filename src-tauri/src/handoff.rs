//! The PKCE attempt of the sign-in through the system browser, held in memory only.
//!
//! The desktop sign-in contract (cadenway-api-contracts, `openapi/public/auth.yaml`, "Desktop
//! application sign-in") follows RFC 8252 with PKCE (RFC 7636, `S256`). Asked by the web
//! application through the bridge, the shell draws a fresh `code_verifier` and `state` from the
//! operating system's random generator and answers the verifier's `S256` challenge and the state.
//! The browser only ever sees those two. When the browser hands back `auth/callback` with a code
//! and that exact state, the shell accepts the callback and shows the completion page, which then
//! takes the verifier once to redeem the code.
//!
//! There is at most one attempt: a new one replaces the previous one, which is how the web
//! application cancels a sign-in. An attempt waits [`ATTEMPT_LIFETIME`] for its callback, then
//! [`REDEEM_WINDOW`] for the completion page. The verifier is never logged, persisted or put in a
//! URL, and never handed out before the callback with the issued state was accepted. After that,
//! the bridge hands it once, and only to the main window showing the completion page of the
//! application's origin (`bridge::take_verifier`); while it waits, the shell ignores `open` links
//! (`deeplink`), and a completion page that fails to load cancels the attempt. Any script of the
//! application's own origin that reaches the completion page within those 120 seconds could still
//! take it: the shell trusts the application's origin, not each of its scripts.

use std::sync::{Mutex, MutexGuard, PoisonError};
use std::time::{Duration, Instant};

use serde::Serialize;
use sha2::{Digest, Sha256};
use subtle::ConstantTimeEq;

/// How long a started sign-in waits for the browser's callback: long enough to sign in with a
/// second factor or a company SSO, short enough that a forgotten attempt does not linger.
const ATTEMPT_LIFETIME: Duration = Duration::from_secs(10 * 60);

/// How long the completion page has to take the verifier once the callback is accepted: the
/// handoff code's own validity (120 seconds in the contract), after which it is worthless.
const REDEEM_WINDOW: Duration = Duration::from_secs(120);

/// Random bytes of a verifier: 256 bits, 43 base64url characters, the shortest verifier RFC 7636
/// allows and the contract's `^[A-Za-z0-9._~-]{43,128}$` accepts.
const VERIFIER_BYTES: usize = 32;

/// Random bytes of a state: 43 base64url characters, within the web application's 16 to 128.
const STATE_BYTES: usize = 32;

/// Length of a handoff code and of an `S256` challenge: base64url of 32 bytes, unpadded.
const HANDOFF_VALUE_LENGTH: usize = 43;

/// The base64url alphabet of RFC 4648, section 5.
const BASE64URL_ALPHABET: &[u8; 64] =
    b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";

/// What `beginSignIn` answers: neither value is a secret.
#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct SignInStart {
    /// The base64url `S256` challenge of the verifier.
    pub code_challenge: String,
    /// The value the callback must carry back.
    pub state: String,
}

/// Why a sign-in could not start.
#[derive(Debug, PartialEq, Eq)]
pub enum HandoffError {
    /// The operating system's random generator failed; no attempt is kept.
    Entropy,
}

/// One sign-in in progress. Deliberately not `Debug`: it holds the verifier.
struct Attempt {
    verifier: String,
    state: String,
    started: Instant,
    /// When the callback with this attempt's state was accepted, if it was.
    accepted: Option<Instant>,
}

impl Attempt {
    fn has_expired(&self, now: Instant) -> bool {
        match self.accepted {
            Some(accepted) => now.saturating_duration_since(accepted) >= REDEEM_WINDOW,
            None => now.saturating_duration_since(self.started) >= ATTEMPT_LIFETIME,
        }
    }
}

/// The attempt's lifecycle, without the lock or the random generator, so tests drive the clock.
#[derive(Default)]
struct Attempts {
    current: Option<Attempt>,
}

impl Attempts {
    /// Replaces any attempt with one built from fresh random bytes.
    fn begin(&mut self, verifier_bytes: &[u8], state_bytes: &[u8], now: Instant) -> SignInStart {
        let verifier = base64url(verifier_bytes);
        let state = base64url(state_bytes);
        let start = SignInStart { code_challenge: challenge_of(&verifier), state: state.clone() };
        self.current = Some(Attempt { verifier, state, started: now, accepted: None });
        start
    }

    /// Forgets the attempt.
    fn cancel(&mut self) {
        self.current = None;
    }

    /// Tells whether an accepted attempt still waits for the completion page to take its verifier.
    fn is_redeeming(&mut self, now: Instant) -> bool {
        self.forget_expired(now);
        self.current.as_ref().is_some_and(|attempt| attempt.accepted.is_some())
    }

    /// Accepts the callback of the current attempt once, when it carries the issued state.
    fn accept(&mut self, state: &str, now: Instant) -> bool {
        self.forget_expired(now);
        let Some(attempt) = self.current.as_mut() else { return false };
        // Constant time: the comparison must not tell a caller how much of the state it guessed.
        let issued = bool::from(attempt.state.as_bytes().ct_eq(state.as_bytes()));
        if attempt.accepted.is_some() || !issued {
            return false;
        }
        attempt.accepted = Some(now);
        true
    }

    /// Hands out the verifier of an accepted attempt once, and forgets the attempt.
    fn take(&mut self, now: Instant) -> Option<String> {
        self.forget_expired(now);
        // Before the callback, nothing is handed out and the attempt stays.
        self.current.as_ref()?.accepted?;
        self.current.take().map(|attempt| attempt.verifier)
    }

    fn forget_expired(&mut self, now: Instant) {
        if self.current.as_ref().is_some_and(|attempt| attempt.has_expired(now)) {
            self.current = None;
        }
    }
}

/// The shell's sign-in state, managed by Tauri and shared by the bridge and the deep links.
#[derive(Default)]
pub struct Handoff {
    attempts: Mutex<Attempts>,
}

impl Handoff {
    /// Starts a new attempt, replacing any previous one.
    ///
    /// Fails, and keeps no attempt, when the operating system's random generator fails.
    pub fn begin(&self) -> Result<SignInStart, HandoffError> {
        let mut verifier = [0_u8; VERIFIER_BYTES];
        let mut state = [0_u8; STATE_BYTES];
        let mut attempts = self.lock();
        if getrandom::fill(&mut verifier).is_err() || getrandom::fill(&mut state).is_err() {
            attempts.cancel();
            return Err(HandoffError::Entropy);
        }
        Ok(attempts.begin(&verifier, &state, Instant::now()))
    }

    /// Accepts the browser's callback when it carries the state of the attempt in progress, once.
    pub fn accept_callback(&self, state: &str) -> bool {
        self.lock().accept(state, Instant::now())
    }

    /// The verifier of the attempt whose callback was accepted, once; `None` otherwise.
    pub fn take_verifier(&self) -> Option<String> {
        self.lock().take(Instant::now())
    }

    /// Whether an accepted callback waits for the completion page to take the verifier.
    pub fn is_redeeming(&self) -> bool {
        self.lock().is_redeeming(Instant::now())
    }

    /// Forgets the attempt, accepted or not: the completion page could not be shown.
    pub fn cancel(&self) {
        self.lock().cancel();
    }

    fn lock(&self) -> MutexGuard<'_, Attempts> {
        // Nothing panics while the lock is held; a poisoned lock still holds a consistent value.
        self.attempts.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

/// Tells whether a value has the shape of a handoff code (and of an `S256` challenge): 43
/// base64url characters whose last one carries the 4 remaining bits of a 32-byte value, as the
/// contract's `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`.
pub fn is_handoff_code(value: &str) -> bool {
    let bytes = value.as_bytes();
    let Some((last, rest)) = bytes.split_last() else { return false };
    bytes.len() == HANDOFF_VALUE_LENGTH
        && rest.iter().all(|&byte| BASE64URL_ALPHABET.contains(&byte))
        && b"AEIMQUYcgkosw048".contains(last)
}

/// Tells whether a value has the shape of a state the shell issues, before any comparison.
pub fn is_state_shaped(value: &str) -> bool {
    (16..=128).contains(&value.len())
        && value.bytes().all(|byte| BASE64URL_ALPHABET.contains(&byte))
}

/// The `S256` challenge of a verifier: base64url, unpadded, of its SHA-256 (RFC 7636, 4.2).
fn challenge_of(verifier: &str) -> String {
    base64url(Sha256::digest(verifier.as_bytes()).as_slice())
}

/// 32 bytes from the operating system's random generator in base64url: a secret of this launch,
/// such as the bridge's token. `None` when the generator fails.
pub fn random_secret() -> Option<String> {
    let mut bytes = [0_u8; 32];
    getrandom::fill(&mut bytes).ok()?;
    Some(base64url(&bytes))
}

/// Encodes bytes in base64url without padding (RFC 4648, section 5).
fn base64url(bytes: &[u8]) -> String {
    let mut encoded = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let byte = |index: usize| usize::from(chunk.get(index).copied().unwrap_or(0));
        let group = (byte(0) << 16) | (byte(1) << 8) | byte(2);
        // One more character than bytes in the chunk: 1 byte is 2 characters, 2 are 3, 3 are 4.
        for position in 0..=chunk.len() {
            let index = (group >> (18 - 6 * position)) & 0x3f;
            encoded.push(char::from(BASE64URL_ALPHABET[index]));
        }
    }
    encoded
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The verifier bytes and values of RFC 7636, appendix B.
    const RFC_VERIFIER_BYTES: [u8; 32] = [
        116, 24, 223, 180, 151, 153, 224, 37, 79, 250, 96, 125, 216, 173, 187, 186, 22, 212, 37,
        77, 105, 214, 191, 240, 91, 88, 5, 88, 83, 132, 141, 121,
    ];
    const RFC_VERIFIER: &str = "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk";
    const RFC_CHALLENGE: &str = "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM";

    fn started(attempts: &mut Attempts, now: Instant) -> SignInStart {
        attempts.begin(&RFC_VERIFIER_BYTES, &[7; STATE_BYTES], now)
    }

    #[test]
    fn encodes_base64url_without_padding() {
        assert_eq!(base64url(b""), "");
        assert_eq!(base64url(b"f"), "Zg");
        assert_eq!(base64url(b"fo"), "Zm8");
        assert_eq!(base64url(b"foo"), "Zm9v");
        assert_eq!(base64url(b"foob"), "Zm9vYg");
        assert_eq!(base64url(&[0xfb, 0xff, 0xfe]), "-__-");
        assert_eq!(base64url(&RFC_VERIFIER_BYTES), RFC_VERIFIER);
    }

    #[test]
    fn answers_the_s256_challenge_of_the_rfc_example() {
        assert_eq!(challenge_of(RFC_VERIFIER), RFC_CHALLENGE);
        let start = started(&mut Attempts::default(), Instant::now());
        assert_eq!(start.code_challenge, RFC_CHALLENGE);
        assert!(is_handoff_code(&start.code_challenge));
        assert!(is_state_shaped(&start.state));
    }

    #[test]
    fn draws_verifiers_and_states_the_contract_accepts() {
        let handoff = Handoff::default();
        let first = handoff.begin().unwrap();
        let second = handoff.begin().unwrap();
        assert_ne!(first.state, second.state);
        assert_ne!(first.code_challenge, second.code_challenge);
        for start in [&first, &second] {
            assert!(is_handoff_code(&start.code_challenge), "{}", start.code_challenge);
            assert_eq!(start.state.len(), 43);
            assert!(is_state_shaped(&start.state));
        }
        assert!(handoff.accept_callback(&second.state));
        let verifier = handoff.take_verifier().unwrap();
        assert_eq!(verifier.len(), 43);
        assert!(verifier.bytes().all(|byte| BASE64URL_ALPHABET.contains(&byte)));
        assert_eq!(challenge_of(&verifier), second.code_challenge);
    }

    #[test]
    fn serializes_the_start_as_the_bridge_expects() {
        let start = SignInStart { code_challenge: "c".into(), state: "s".into() };
        let value = serde_json::to_value(start).unwrap();
        assert_eq!(value, serde_json::json!({ "codeChallenge": "c", "state": "s" }));
    }

    #[test]
    fn gives_the_verifier_once_after_the_callback() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        let start = started(&mut attempts, now);
        assert_eq!(attempts.take(now), None, "no verifier before the callback");
        assert!(attempts.accept(&start.state, now));
        assert_eq!(attempts.take(now).as_deref(), Some(RFC_VERIFIER));
        assert_eq!(attempts.take(now), None, "the verifier is given once");
        assert!(!attempts.accept(&start.state, now), "the attempt is forgotten");
    }

    #[test]
    fn keeps_the_attempt_when_the_verifier_is_asked_too_early() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        let start = started(&mut attempts, now);
        assert_eq!(attempts.take(now), None);
        assert!(attempts.accept(&start.state, now));
        assert_eq!(attempts.take(now).as_deref(), Some(RFC_VERIFIER));
    }

    #[test]
    fn refuses_a_state_it_did_not_issue() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        let start = started(&mut attempts, now);
        let mut other = start.state.clone();
        other.replace_range(0..1, if other.starts_with('A') { "B" } else { "A" });
        let longer = format!("{}x", start.state);
        let refused = [other, String::new(), start.state[1..].to_owned(), longer];
        for state in &refused {
            assert!(!attempts.accept(state, now), "{state}");
        }
        assert_eq!(attempts.take(now), None);
        assert!(attempts.accept(&start.state, now), "a refused callback leaves the attempt");
    }

    #[test]
    fn accepts_a_callback_once() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        let start = started(&mut attempts, now);
        assert!(attempts.accept(&start.state, now));
        assert!(!attempts.accept(&start.state, now));
    }

    #[test]
    fn refuses_everything_without_an_attempt() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        assert!(!attempts.accept("AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA", now));
        assert_eq!(attempts.take(now), None);
        assert_eq!(Handoff::default().take_verifier(), None);
    }

    #[test]
    fn a_new_attempt_replaces_the_pending_one() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        let first = attempts.begin(&[1; VERIFIER_BYTES], &[1; STATE_BYTES], now);
        let second = attempts.begin(&[2; VERIFIER_BYTES], &[2; STATE_BYTES], now);
        assert!(!attempts.accept(&first.state, now), "the earlier state is forgotten");
        assert!(attempts.accept(&second.state, now));
        assert_eq!(attempts.take(now), Some(base64url(&[2; VERIFIER_BYTES])));
    }

    #[test]
    fn a_new_attempt_replaces_an_accepted_one() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        let first = attempts.begin(&[1; VERIFIER_BYTES], &[1; STATE_BYTES], now);
        assert!(attempts.accept(&first.state, now));
        attempts.begin(&[2; VERIFIER_BYTES], &[2; STATE_BYTES], now);
        assert_eq!(attempts.take(now), None, "the new attempt has no callback yet");
    }

    #[test]
    fn expires_an_attempt_without_callback() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        let start = started(&mut attempts, now);
        assert!(!attempts.accept(&start.state, now + ATTEMPT_LIFETIME));
        assert!(attempts.current.is_none(), "an expired attempt is forgotten");

        let start = started(&mut attempts, now);
        let almost = now + ATTEMPT_LIFETIME.saturating_sub(Duration::from_secs(1));
        assert!(attempts.accept(&start.state, almost));
    }

    #[test]
    fn expires_an_accepted_attempt_after_the_code_lifetime() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        let start = started(&mut attempts, now);
        assert!(attempts.accept(&start.state, now));
        assert_eq!(attempts.take(now + REDEEM_WINDOW), None);
        assert!(attempts.current.is_none());

        let start = started(&mut attempts, now);
        assert!(attempts.accept(&start.state, now));
        let almost = now + REDEEM_WINDOW.saturating_sub(Duration::from_secs(1));
        assert_eq!(attempts.take(almost).as_deref(), Some(RFC_VERIFIER));
    }

    #[test]
    fn redeems_only_between_the_callback_and_the_verifier() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        assert!(!attempts.is_redeeming(now));
        let start = started(&mut attempts, now);
        assert!(!attempts.is_redeeming(now), "no callback yet");
        assert!(attempts.accept(&start.state, now));
        assert!(attempts.is_redeeming(now));
        assert!(!attempts.is_redeeming(now + REDEEM_WINDOW), "the code expired");

        let start = started(&mut attempts, now);
        assert!(attempts.accept(&start.state, now));
        assert!(attempts.take(now).is_some());
        assert!(!attempts.is_redeeming(now), "the verifier was taken");
    }

    #[test]
    fn cancels_an_accepted_attempt() {
        let handoff = Handoff::default();
        let start = handoff.begin().unwrap();
        assert!(handoff.accept_callback(&start.state));
        assert!(handoff.is_redeeming());
        handoff.cancel();
        assert!(!handoff.is_redeeming());
        assert_eq!(handoff.take_verifier(), None);
    }

    #[test]
    fn draws_distinct_secrets() {
        let first = random_secret().unwrap();
        let second = random_secret().unwrap();
        assert_ne!(first, second);
        assert_eq!(first.len(), 43);
        assert!(first.bytes().all(|byte| BASE64URL_ALPHABET.contains(&byte)));
    }

    #[test]
    fn cancelling_forgets_the_attempt() {
        let now = Instant::now();
        let mut attempts = Attempts::default();
        let start = started(&mut attempts, now);
        attempts.cancel();
        assert!(!attempts.accept(&start.state, now));
    }

    #[test]
    fn checks_the_shape_of_handoff_codes() {
        assert!(is_handoff_code(RFC_CHALLENGE));
        assert!(is_handoff_code(&format!("{}A", "_".repeat(42))));
        let refused = [
            String::new(),
            RFC_CHALLENGE[1..].to_owned(),
            format!("{RFC_CHALLENGE}A"),
            // The last character carries 4 bits only.
            format!("{}B", &RFC_CHALLENGE[..42]),
            format!("{}+M", &RFC_CHALLENGE[..41]),
            format!("{}=M", &RFC_CHALLENGE[..41]),
            format!("{}éM", &RFC_CHALLENGE[..40]),
        ];
        for value in &refused {
            assert!(!is_handoff_code(value), "{value}");
        }
    }

    #[test]
    fn checks_the_shape_of_states() {
        assert!(is_state_shaped(&"a".repeat(16)));
        assert!(is_state_shaped(&"-_".repeat(64)));
        assert!(!is_state_shaped(&"a".repeat(15)));
        assert!(!is_state_shaped(&"a".repeat(129)));
        assert!(!is_state_shaped("aaaaaaaaaaaaaaa/"));
        assert!(!is_state_shaped("aaaaaaaaaaaaaaa "));
    }
}
