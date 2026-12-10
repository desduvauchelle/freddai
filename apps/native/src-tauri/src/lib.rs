#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod browser;
mod companion_operations;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod local_preview;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod media_actions;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod project_editor;
#[cfg(target_os = "macos")]
mod routine_notifications;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod vault_session;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod vault_worker;
// OS deep links (freddai://thread/<uuid>): one strict parser + a queue the UI drains when ready.
mod deep_link;
// Sandboxed origin for agent-authored Board HTML; compiled everywhere, never links freddai_core.
mod board_frame;
mod companion_crypto;
#[cfg(target_os = "macos")]
mod native_drag;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod perf_probe;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod window_state;
mod writing_tools;
// Shared with the future phone side, so compiled everywhere.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod app_windows;
#[cfg(target_os = "macos")]
mod awake;
#[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
mod client_diag;
mod companion_enrollment;
#[cfg(target_os = "macos")]
mod companion_pairing;
#[cfg(not(any(target_os = "macos", target_os = "ios", target_os = "android")))]
#[path = "companion_pairing_unsupported.rs"]
mod companion_pairing;
#[cfg(target_os = "macos")]
mod companion_push;
#[cfg(target_os = "macos")]
mod companion_relay;
#[cfg(target_os = "macos")]
mod companion_server;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod desktop;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod git_actions;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod git_history;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod host_changes;
#[cfg(any(target_os = "ios", target_os = "android", target_os = "macos"))]
mod mobile;
mod notifications;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod pasted_files;
#[cfg(any(target_os = "ios", target_os = "android", target_os = "macos"))]
mod preview_device;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod preview_host;
#[allow(dead_code)]
mod preview_tunnel;
mod preview_url;
#[cfg(any(target_os = "ios", target_os = "android", target_os = "macos"))]
mod relay_long_poll;
#[cfg(target_os = "macos")]
mod satellite;
#[cfg(target_os = "macos")]
mod satellite_desktop;
/// Satellite Mac: host-side command dispatcher (`/v1/desktop`) and the satellite GUI runtime.
#[cfg(target_os = "macos")]
mod satellite_host;
#[cfg(target_os = "macos")]
mod satellite_terminals;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod scout_files;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod scout_skills;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod screen_grab;
#[cfg(target_os = "macos")]
mod show_and_tell;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod storage_upgrade;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod terminal;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod board_restore;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod board_windows;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod thread_restore;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod thread_windows;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod updater;
#[cfg(target_os = "macos")]
mod voice;
mod wake;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // generate_context! must be expanded exactly once per crate (it embeds the Info.plist symbol).
    let context = tauri::generate_context!();
    #[cfg(target_os = "macos")]
    refuse_host_cache_gui();
    #[cfg(target_os = "macos")]
    if satellite::enabled() {
        satellite_desktop::run(context);
        return;
    }
    #[cfg(any(target_os = "ios", target_os = "android"))]
    mobile::run(context);
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
    desktop::run(context);
}

/// The GUI must run from the installed bundle: a cached copy shares its bundle id and is stale.
/// Headless modes (--host, --mcp, ...) are dispatched in main.rs before this and may run from the cache.
#[cfg(target_os = "macos")]
fn refuse_host_cache_gui() {
    let Ok(exe) = std::env::current_exe() else {
        return;
    };
    if !exe.components().any(|c| c.as_os_str() == "host-binaries") {
        return;
    }
    eprintln!(
        "{}",
        serde_json::json!({"event":"gui_launched_from_host_cache","path":exe.to_string_lossy(),"action":"opening /Applications/Freddai.app"})
    );
    match std::process::Command::new("/usr/bin/open")
        .arg("/Applications/Freddai.app")
        .status()
    {
        Ok(s) if s.success() => {}
        other => eprintln!(
            "{}",
            serde_json::json!({"event":"gui_launched_from_host_cache.open_failed","result":format!("{other:?}")})
        ),
    }
    std::process::exit(1);
}

/// Starts the keep-awake monitor; called by the long-lived `--host` process.
#[cfg(target_os = "macos")]
pub fn start_awake_monitor(root: std::path::PathBuf) {
    routine_notifications::start(root.clone());
    if let Ok(binary) = std::env::current_exe() {
        companion_server::supervise(root.clone(), binary, "host");
    }
    awake::spawn_monitor(root)
}

#[cfg(target_os = "macos")]
pub fn serve_companion(root: std::path::PathBuf) -> Result<(), String> {
    if !companion_server::start(root)? {
        return Ok(());
    }
    loop {
        std::thread::park();
    }
}

#[cfg(target_os = "macos")]
pub fn configure_companion_relay(root: &std::path::Path, url: &str) -> Result<(), String> {
    companion_pairing::control(root, "relay", url).map(|_| ())
}

#[cfg(windows)]
mod windows_startup;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod thread_list_settings;
