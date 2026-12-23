fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("macos") {
        println!("cargo:rerun-if-changed=src/call_window.m");
        println!("cargo:rerun-if-changed=src/mic_permission.m");
        cc::Build::new()
            .file("src/call_window.m")
            .file("src/mic_permission.m")
            .flag("-fobjc-arc")
            .compile("call_window");
        for framework in [
            "ScreenCaptureKit",
            "Carbon",
            "ApplicationServices",
            "AppKit",
            "AVFoundation",
        ] {
            println!("cargo:rustc-link-lib=framework={framework}");
        }
    }
    println!("cargo:rerun-if-env-changed=FREDDAI_COMPANION_PROVISION");
    if matches!(std::env::var("CARGO_CFG_TARGET_OS").as_deref(), Ok("ios")) {
        let output = std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap())
            .join("companion-provision.json");
        // Distributed builds enroll the tester's own Mac at runtime. Keep legacy
        // provisioning only for local debug installs and their saved pairings.
        if std::env::var("PROFILE").as_deref() == Ok("release") {
            std::fs::write(output, "{}").expect("Cannot write empty distribution provision");
            tauri_build::build();
            return;
        }
        // Xcode filters custom environment variables from script build phases.
        let path = std::env::var("FREDDAI_COMPANION_PROVISION").unwrap_or_else(|_| {
            std::path::PathBuf::from(std::env::var("HOME").expect("Missing build home"))
                .join("Library/Application Support/com.freddai.desktop/companion/iphone-provision.json")
                .to_string_lossy().into_owned()
        });
        println!("cargo:rerun-if-changed={path}");
        std::fs::copy(
            path,
            std::path::PathBuf::from(std::env::var("OUT_DIR").unwrap())
                .join("companion-provision.json"),
        )
        .expect("Cannot read companion provision");
    }
    tauri_build::build()
}
