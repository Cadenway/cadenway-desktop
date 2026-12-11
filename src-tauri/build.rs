fn main() {
    // Declares the shell's own commands so a capability can grant them one by one; nothing is
    // granted unless a file in capabilities/ names it.
    let manifest = tauri_build::AppManifest::new().commands(&["connect"]);
    tauri_build::try_build(tauri_build::Attributes::new().app_manifest(manifest))
        .expect("failed to build the Tauri context");
}
