// Crate-local `eprintln!`/`eprint!` that shadow std's. std's versions panic when stderr cannot be
// written (e.g. ENOSPC on a full disk, with stderr redirected to native.log), which aborts the app.
// Logging must never take the process down, so write errors are dropped. Defined at the
// top of lib.rs and main.rs (not via include!, which makes them ambiguous with the prelude), before any `mod`, so every module sees these instead of the prelude's.
#[allow(unused_macros)]
macro_rules! eprintln {
    () => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stderr());
    }};
    ($($arg:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stderr(), $($arg)*);
    }};
}

#[allow(unused_macros)]
macro_rules! eprint {
    ($($arg:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::write!(::std::io::stderr(), $($arg)*);
    }};
}

#[cfg(test)]
mod stderr_macro_tests {
    #[test]
    fn eprint_macros_compile_with_any_arguments() {
        eprintln!();
        eprintln!("plain");
        eprintln!("{} and {}", 1, "two");
        let named = 3;
        eprintln!("inline {named}");
        eprint!("no newline {}", 4);
    }
}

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
// Encrypted, bounded on-disk cache of last-known screen content; compiled everywhere.
mod companion_crypto;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod native_drag;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod perf_probe;
mod view_cache;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod window_state;
// Zoom level is read by browser.rs/native_drag.rs; only the menu and commands are desktop-specific.
#[allow(dead_code)]
mod ui_zoom;
mod writing_tools;
// Shared with the future phone side, so compiled everywhere.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod app_windows;
#[cfg(target_os = "macos")]
mod awake;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod board_restore;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod board_windows;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod call_focus;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod call_presence;
#[cfg(target_os = "macos")]
mod call_window;
#[cfg_attr(not(any(target_os = "ios", target_os = "android")), allow(dead_code))]
mod client_diag;
#[cfg(target_os = "macos")]
mod companion_cloudpush;
mod companion_enrollment;
#[cfg(any(all(test, target_os = "macos"), not(any(target_os = "macos", target_os = "ios", target_os = "android"))))]
mod companion_mdns;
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
mod companion_tailscale;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod dashboard_home;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod ui_error_log;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod desktop;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
mod login_session;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod git_actions;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod git_history;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod host_changes;
mod mobile;
mod notifications;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod pasted_files;
mod preview_device;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod preview_host;
#[allow(dead_code)]
mod preview_tunnel;
mod preview_url;
mod relay_long_poll;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod satellite;
#[cfg(not(any(target_os = "ios", target_os = "android")))]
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
    #[cfg(not(any(target_os = "ios", target_os = "android")))]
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

/// `--companion-tailscale <root> on|off`: opt this Mac in or out of the Tailscale transport. Enabling also reissues the
/// server certificate (same CA) for the Tailscale IP when it can be read; the running listener restarts itself within 30 s.
#[cfg(target_os = "macos")]
pub fn configure_companion_tailscale(
    root: &std::path::Path,
    value: &str,
) -> Result<String, String> {
    let on = match value {
        "on" => true,
        "off" => false,
        _ => return Err("Use 'on' or 'off'".into()),
    };
    companion_pairing::control(root, "tailscale", value)?;
    if !on {
        return Ok(
            "Tailscale transport disabled; phones forget the address on their next call".into(),
        );
    }
    match companion_tailscale::detect_ip()? {
        None => Ok(
            "Tailscale transport enabled, but Tailscale is not installed on this Mac yet".into(),
        ),
        Some(ip) => {
            let reissued = if root.join("companion/server.crt").exists() {
                companion_tailscale::ensure_san(root, ip)?
            } else {
                false
            };
            Ok(format!(
                "Tailscale transport enabled for {} (certificate reissued: {reissued})",
                companion_tailscale::endpoint_for(ip)
            ))
        }
    }
}

#[cfg(windows)]
mod windows_startup;

#[cfg(not(any(target_os = "ios", target_os = "android")))]
mod thread_list_settings;
