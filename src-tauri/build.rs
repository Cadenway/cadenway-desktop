use std::path::Path;

/// The scripts compiled from `bridge/src`: the bridge's init script, embedded by `src/bridge.rs`,
/// and the command palette's, embedded by `src/shortcut.rs`.
const SCRIPTS: &[&str] =
    &["../bridge/dist/cadenway-desktop.js", "../bridge/dist/command-palette.js"];

/// The shell's own commands, declared so a capability can grant them one by one; nothing is
/// granted unless a file in capabilities/ names it: `connect` for the offline page, the bridge
/// commands (permissions/bridge.toml) for the build's application origin, the update commands
/// only in the builds that update themselves.
const COMMANDS: &[&str] = &[
    "connect",
    "begin_sign_in",
    "take_verifier",
    "open_external",
    "notify",
    "set_badge",
    "get_preferences",
    "set_preferences",
    "await_update",
    "restart_to_update",
    "check_for_updates",
];

fn main() {
    // `pnpm build:bridge` writes the script; `pnpm lint`, `pnpm test` and the Tauri commands run it
    // first. A plain `cargo` command without it fails here with the fix instead of deep in rustc.
    for script in SCRIPTS {
        println!("cargo:rerun-if-changed={script}");
        assert!(
            Path::new(script).is_file(),
            "{script} is missing: run `pnpm build:bridge` from the repository root first"
        );
    }
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to build the Tauri context");
}
