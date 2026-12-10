//! Frontend render-loop probe plumbing: a flag file turns the probe on, one command writes its JSON summary to native.log.
use tauri::Manager;

const FLAG: &str = "perf-probe.flag";
const MAX_LINE: usize = 64 * 1024;

/// True when `<app root>/perf-probe.flag` exists (root honours `FREDDAI_ROOT`, like the host).
#[tauri::command]
pub(crate) fn perf_probe_enabled(app: tauri::AppHandle) -> bool {
    let root = match std::env::var_os("FREDDAI_ROOT") {
        Some(dir) if !dir.is_empty() => std::path::PathBuf::from(dir),
        _ => match app.path().app_data_dir() {
            Ok(dir) => dir,
            Err(_) => return false,
        },
    };
    root.join(FLAG).exists()
}

/// Writes one `ev=perf_probe <json>` line to stderr (-> ~/Library/Logs/Freddai/native.log).
#[tauri::command]
pub(crate) fn perf_probe_log(json: String) {
    eprintln!(
        "ev=perf_probe {}",
        json.chars().take(MAX_LINE).collect::<String>()
    );
}
