//! Execution role of this desktop app: local, or a satellite of a host Mac. Switching never terminates detached agent hosts.
use tauri::Manager;
fn mode_path() -> Option<std::path::PathBuf> {
    // Read before Tauri exists, so this mirrors its `app_data_dir()` for our bundle identifier.
    data_dir().map(|dir| dir.join("com.freddai.desktop").join("satellite-mode"))
}
#[cfg(target_os = "macos")]
fn data_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("HOME")
        .map(|home| std::path::PathBuf::from(home).join("Library/Application Support"))
}
#[cfg(windows)]
fn data_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("APPDATA").map(std::path::PathBuf::from)
}
#[cfg(not(any(target_os = "macos", windows)))]
fn data_dir() -> Option<std::path::PathBuf> {
    std::env::var_os("XDG_DATA_HOME")
        .map(std::path::PathBuf::from)
        .filter(|dir| dir.is_absolute())
        .or_else(|| {
            std::env::var_os("HOME").map(|home| std::path::PathBuf::from(home).join(".local/share"))
        })
}
pub fn enabled() -> bool {
    mode_path().is_some_and(|path| path.is_file())
}
#[tauri::command]
pub fn satellite_mode() -> bool {
    enabled()
}
#[tauri::command]
pub fn satellite_set_mode(app: tauri::AppHandle, enabled: bool) -> Result<(), String> {
    let path = app
        .path()
        .app_data_dir()
        .map_err(|e| e.to_string())?
        .join("satellite-mode");
    if enabled {
        std::fs::create_dir_all(path.parent().unwrap()).map_err(|e| e.to_string())?;
        std::fs::write(&path, b"satellite\n").map_err(|e| e.to_string())?;
    } else if path.exists() {
        std::fs::remove_file(path).map_err(|e| e.to_string())?;
    }
    std::fs::write(
        app.path()
            .app_data_dir()
            .map_err(|e| e.to_string())?
            .join("execution-role-chosen"),
        b"chosen\n",
    )
    .map_err(|e| e.to_string())?;
    app.restart();
}

// Existing workspaces keep their role; only an unused installation offers onboarding.
#[tauri::command]
pub fn satellite_onboarding_needed(app: tauri::AppHandle) -> Result<bool, String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    if root.join("execution-role-chosen").exists() {
        return Ok(false);
    }
    // workspace.db when present, else a not-yet-imported workspace.json.
    match freddai_core::workspace_store::read_overview(&root)? {
        Some(value) => Ok(!has_local_work(&value)),
        None => Ok(true),
    }
}
#[tauri::command]
pub fn satellite_finish_onboarding(app: tauri::AppHandle) -> Result<(), String> {
    let root = app.path().app_data_dir().map_err(|e| e.to_string())?;
    std::fs::create_dir_all(&root).map_err(|e| e.to_string())?;
    std::fs::write(root.join("execution-role-chosen"), b"local\n").map_err(|e| e.to_string())
}

fn has_local_work(value: &serde_json::Value) -> bool {
    ["accounts", "sessions"].iter().any(|key| {
        value[*key]
            .as_array()
            .is_some_and(|items| !items.is_empty())
    }) || value["projects"].as_array().is_some_and(|items| {
        items
            .iter()
            .any(|p| p["kind"] != "commander" && p["kind"] != "manager")
    })
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn onboarding_preserves_existing_work_and_ignores_empty_commander() {
        use serde_json::json;
        assert!(!has_local_work(&json!({})));
        assert!(!has_local_work(&json!({"projects":[{"kind":"commander"}]})));
        assert!(!has_local_work(
            &json!({"projects":[{"kind":"manager","manages":"p1"}]})
        ));
        for value in [
            json!({"projects":[{"name":"Existing"}]}),
            json!({"accounts":[{"id":"existing"}]}),
            json!({"sessions":[{"id":"existing"}]}),
        ] {
            assert!(has_local_work(&value));
        }
    }
}
