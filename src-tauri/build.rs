use std::path::Path;

/// The bridge's init script, compiled from `bridge/src` and embedded by `src/bridge.rs`.
const BRIDGE_SCRIPT: &str = "../bridge/dist/cadenway-desktop.js";

/// The shell's own commands, declared so a capability can grant them one by one; nothing is
/// granted unless a file in capabilities/ names it: `connect` for the offline page, the bridge
/// commands (permissions/bridge.toml) for the build's application origin.
const COMMANDS: &[&str] = &[
    "connect",
    "begin_sign_in",
    "take_verifier",
    "open_external",
    "notify",
    "set_badge",
    "get_preferences",
    "set_preferences",
];

fn main() {
    // `pnpm build:bridge` writes the script; `pnpm lint`, `pnpm test` and the Tauri commands run it
    // first. A plain `cargo` command without it fails here with the fix instead of deep in rustc.
    println!("cargo:rerun-if-changed={BRIDGE_SCRIPT}");
    assert!(
        Path::new(BRIDGE_SCRIPT).is_file(),
        "{BRIDGE_SCRIPT} is missing: run `pnpm build:bridge` from the repository root first"
    );
    let manifest = tauri_build::AppManifest::new().commands(COMMANDS);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to build the Tauri context");
}
