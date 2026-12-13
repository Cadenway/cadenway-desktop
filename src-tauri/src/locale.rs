//! The language of the shell's own labels: English, or French when the system's preferred
//! language is French.
//!
//! The shell draws one piece of interface itself, the tray menu ([`crate::tray`]); everything
//! else is the web application's, which has its own locales. The labels live in two catalogs,
//! `locale/messages.json` (English, the source) and `locale/messages.fr.json`, embedded at build
//! time and looked up by key, like the offline page's `fallback/locale`.
//!
//! The system's preferred language comes from the platform, without a new crate: the user's
//! language list of Windows (`GlobalizationPreferences.Languages`) and macOS
//! (`NSLocale.preferredLanguages`), through the `windows` and `objc2-foundation` bindings Tauri
//! already builds on, and the usual environment variables elsewhere (`LANGUAGE`, `LC_ALL`,
//! `LC_MESSAGES`, `LANG`). Anything unreadable reads as English.

use std::collections::HashMap;

/// The English catalog, the source of every key.
const ENGLISH: &str = include_str!("../locale/messages.json");

/// The French catalog.
const FRENCH: &str = include_str!("../locale/messages.fr.json");

/// A language the shell's labels exist in.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Language {
    English,
    French,
}

impl Language {
    /// The language of a tag such as `fr`, `fr-CA`, `fr_FR.UTF-8` or `en-US`: French for any
    /// French tag, English for anything else.
    pub fn of_tag(tag: &str) -> Self {
        let primary = tag.split(['-', '_', '.', '@']).next().unwrap_or_default();
        if primary.eq_ignore_ascii_case("fr") { Self::French } else { Self::English }
    }

    /// The system's preferred language, English when the system does not say.
    pub fn system() -> Self {
        system_tag().map_or(Self::English, |tag| Self::of_tag(&tag))
    }
}

/// The labels of one language, by key; a key the French catalog lacks reads in English.
pub struct Catalog(HashMap<String, String>);

impl Catalog {
    /// The labels of a language.
    pub fn of(language: Language) -> Self {
        let mut messages = parse(ENGLISH);
        if language == Language::French {
            messages.extend(parse(FRENCH));
        }
        Self(messages)
    }

    /// The label of a key; the key itself if no catalog has it, which the tests rule out.
    pub fn text<'a>(&'a self, key: &'a str) -> &'a str {
        self.0.get(key).map_or(key, String::as_str)
    }
}

/// A catalog's messages; empty if it does not parse, which the tests rule out.
fn parse(catalog: &str) -> HashMap<String, String> {
    serde_json::from_str(catalog).unwrap_or_default()
}

/// The first language of the user's list in Windows' settings.
#[cfg(windows)]
fn system_tag() -> Option<String> {
    use windows::System::UserProfile::GlobalizationPreferences;
    let languages = GlobalizationPreferences::Languages().ok()?;
    languages.GetAt(0).ok().map(|tag| tag.to_string())
}

/// The first language of the user's list in macOS' settings.
#[cfg(target_os = "macos")]
fn system_tag() -> Option<String> {
    let languages = objc2_foundation::NSLocale::preferredLanguages();
    languages.firstObject().map(|tag| tag.to_string())
}

/// The language the environment of the session names.
#[cfg(not(any(windows, target_os = "macos")))]
fn system_tag() -> Option<String> {
    tag_from_environment(|name| std::env::var(name).ok())
}

/// The first language the environment names, in gettext's order of precedence. `C` and `POSIX`
/// name no language.
#[cfg(any(test, not(any(windows, target_os = "macos"))))]
fn tag_from_environment(variable: impl Fn(&str) -> Option<String>) -> Option<String> {
    ["LANGUAGE", "LC_ALL", "LC_MESSAGES", "LANG"].into_iter().find_map(|name| {
        let value = variable(name)?;
        let first = value.split(':').next().unwrap_or_default().trim();
        let named = !first.is_empty() && first != "C" && first != "POSIX";
        named.then(|| first.to_owned())
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_french_from_any_french_tag() {
        for tag in ["fr", "FR", "fr-FR", "fr-CA", "fr_BE.UTF-8", "fr@euro", "fr-Latn-FR"] {
            assert_eq!(Language::of_tag(tag), Language::French, "{tag}");
        }
        for tag in ["en", "en-US", "de-DE", "frr", "fy", "", "C", "es_FR.UTF-8"] {
            assert_eq!(Language::of_tag(tag), Language::English, "{tag}");
        }
    }

    #[test]
    fn reads_the_environment_in_order_of_precedence() {
        let environment = |pairs: &'static [(&'static str, &'static str)]| {
            move |name: &str| {
                pairs.iter().find(|(key, _)| *key == name).map(|(_, value)| (*value).to_owned())
            }
        };
        let tag = tag_from_environment(environment(&[("LANG", "fr_FR.UTF-8")]));
        assert_eq!(tag.as_deref(), Some("fr_FR.UTF-8"));
        let tag = tag_from_environment(environment(&[("LANG", "en_US"), ("LC_ALL", "fr_FR")]));
        assert_eq!(tag.as_deref(), Some("fr_FR"));
        let tag = tag_from_environment(environment(&[("LANGUAGE", "fr:en"), ("LANG", "en_US")]));
        assert_eq!(tag.as_deref(), Some("fr"));
        let tag = tag_from_environment(environment(&[("LC_ALL", "C"), ("LANG", "fr_FR")]));
        assert_eq!(tag.as_deref(), Some("fr_FR"));
        assert_eq!(tag_from_environment(environment(&[("LANG", "")])), None);
        assert_eq!(tag_from_environment(environment(&[])), None);
    }

    #[test]
    fn the_catalogs_hold_the_same_keys_and_no_blank_label() {
        let english = parse(ENGLISH);
        let french = parse(FRENCH);
        assert!(!english.is_empty());
        let mut keys: Vec<&String> = english.keys().collect();
        let mut translated: Vec<&String> = french.keys().collect();
        keys.sort();
        translated.sort();
        assert_eq!(keys, translated);
        for label in english.values().chain(french.values()) {
            assert!(!label.trim().is_empty());
        }
    }

    #[test]
    fn looks_labels_up_by_key_in_the_language() {
        let english = Catalog::of(Language::English);
        let french = Catalog::of(Language::French);
        assert_eq!(english.text("trayInbox"), "Inbox");
        assert_ne!(french.text("trayInbox"), english.text("trayInbox"));
        assert_eq!(english.text("missing"), "missing");
    }
}
