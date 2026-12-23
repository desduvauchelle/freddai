//! App-wide interface zoom (View > Actual Size / Zoom In / Zoom Out), like Safari/Chrome page zoom.
//!
//! One level for every Freddai app webview window (dashboard, Master Chief, thread, board and app windows).
//! External-content webviews (in-app browser child views, vault sign-in windows, the recording pill, call
//! overlays) never get it. The level is persisted in `<app data>/ui-zoom.json` and applied to new windows.
//!
//! Menu items emit `ui-zoom-command` to the focused window; the frontend either lets a local zoomable view
//! (the PDF viewer) take it or calls `ui_zoom_command`, which steps the global level.

use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
#[cfg(target_os = "macos")]
use std::sync::Mutex;
use std::sync::OnceLock;
use tauri::{Manager, WebviewWindow};

/// Safari/Chrome steps. First and last are the clamp bounds.
pub(crate) const STEPS: [f64; 11] = [0.5, 0.67, 0.75, 0.8, 0.9, 1.0, 1.1, 1.25, 1.5, 1.75, 2.0];
const EPS: f64 = 1e-6;

static CURRENT: AtomicU64 = AtomicU64::new(0x3FF0_0000_0000_0000); // 1.0f64
static FILE: OnceLock<PathBuf> = OnceLock::new();

#[cfg(target_os = "macos")]
struct Items {
    reset: tauri::menu::MenuItem<tauri::Wry>,
    zoom_in: tauri::menu::MenuItem<tauri::Wry>,
    zoom_out: tauri::menu::MenuItem<tauri::Wry>,
}
#[cfg(target_os = "macos")]
static ITEMS: Mutex<Option<Items>> = Mutex::new(None);

#[derive(Serialize, Deserialize)]
struct Stored {
    level: f64,
}

pub(crate) fn current() -> f64 {
    f64::from_bits(CURRENT.load(Ordering::Relaxed))
}

/// Nearest step; non-finite input is 1.0.
pub(crate) fn snap(level: f64) -> f64 {
    if !level.is_finite() {
        return 1.0;
    }
    STEPS
        .iter()
        .copied()
        .min_by(|a, b| (a - level).abs().total_cmp(&(b - level).abs()))
        .unwrap_or(1.0)
}

/// Next step strictly above (`dir > 0`) or below (`dir < 0`) `level`; stays at the bound.
pub(crate) fn next(level: f64, dir: i32) -> f64 {
    let level = if level.is_finite() { level } else { 1.0 };
    if dir > 0 {
        STEPS
            .iter()
            .copied()
            .find(|s| *s > level + EPS)
            .unwrap_or(STEPS[STEPS.len() - 1])
    } else {
        STEPS
            .iter()
            .rev()
            .copied()
            .find(|s| *s < level - EPS)
            .unwrap_or(STEPS[0])
    }
}

/// Parses the persisted file. Out-of-range or malformed data is rejected, never clamped silently.
pub(crate) fn parse_stored(text: &str) -> Result<f64, String> {
    let stored: Stored = serde_json::from_str(text).map_err(|e| e.to_string())?;
    if !stored.level.is_finite()
        || stored.level < STEPS[0] - EPS
        || stored.level > STEPS[STEPS.len() - 1] + EPS
    {
        return Err(format!("level {} outside 0.5..=2.0", stored.level));
    }
    Ok(snap(stored.level))
}

/// Windows that show Freddai's own UI. Everything else (browser, vault login, pill, call overlay) is external.
pub(crate) fn is_app_label(label: &str) -> bool {
    label == "main"
        || label.starts_with("thread-")
        || label.starts_with("board-")
        || label.starts_with("app-")
}

/// Loads the saved level. Call once at startup, before any window is built.
pub(crate) fn init(root: &Path) {
    let file = root.join("ui-zoom.json");
    let _ = FILE.set(file.clone());
    match std::fs::read_to_string(&file) {
        Ok(text) => match parse_stored(&text) {
            Ok(level) => CURRENT.store(level.to_bits(), Ordering::Relaxed),
            Err(error) => eprintln!("ev=ui_zoom.load_failed path={file:?} error={error}"),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => eprintln!("ev=ui_zoom.load_failed path={file:?} error={e}"),
    }
}

fn save(level: f64) -> Result<(), String> {
    let file = FILE.get().ok_or("ui zoom store not initialised")?;
    let temporary = file.with_extension("json.tmp");
    let body = serde_json::to_vec(&Stored { level }).map_err(|e| e.to_string())?;
    std::fs::write(&temporary, body).map_err(|e| e.to_string())?;
    std::fs::rename(&temporary, file).map_err(|e| e.to_string())
}

/// Applies the current level to one window. Returns whether it was applied; failures are logged loudly.
pub(crate) fn apply(window: &WebviewWindow) -> bool {
    if !is_app_label(window.label()) {
        return false;
    }
    match window.set_zoom(current()) {
        Ok(()) => true,
        Err(error) => {
            eprintln!(
                "ev=ui_zoom.apply_failed label={} error={error}",
                window.label()
            );
            false
        }
    }
}

#[cfg(target_os = "macos")]
fn refresh_menu() {
    let level = current();
    let guard = ITEMS.lock().unwrap_or_else(|p| p.into_inner());
    if let Some(items) = guard.as_ref() {
        for (item, enabled) in [
            (&items.reset, (level - 1.0).abs() > EPS),
            (&items.zoom_in, level < STEPS[STEPS.len() - 1] - EPS),
            (&items.zoom_out, level > STEPS[0] + EPS),
        ] {
            if let Err(error) = item.set_enabled(enabled) {
                eprintln!("ev=ui_zoom.menu_update_failed error={error}");
            }
        }
    }
}

/// Sets the global level (snapped to a step), persists it and applies it to every app window.
pub(crate) fn set_level(app: &tauri::AppHandle, level: f64) -> Result<f64, String> {
    let level = snap(level);
    if (level - current()).abs() < EPS {
        return Ok(level); // Already there (a bound): no-op.
    }
    CURRENT.store(level.to_bits(), Ordering::Relaxed);
    let saved = save(level);
    if let Err(error) = &saved {
        eprintln!("ev=ui_zoom.save_failed level={level} error={error}");
    }
    let windows = app.webview_windows().values().filter(|w| apply(w)).count();
    eprintln!("ev=ui_zoom.changed level={level} windows={windows}");
    #[cfg(target_os = "macos")]
    refresh_menu();
    saved.map(|()| level)
}

pub(crate) fn step(app: &tauri::AppHandle, dir: i32) -> Result<f64, String> {
    set_level(app, next(current(), dir))
}

/// `action`: "in" | "out" | "reset". Returns the level now in effect.
#[tauri::command]
pub(crate) fn ui_zoom_command(app: tauri::AppHandle, action: String) -> Result<f64, String> {
    match action.as_str() {
        "in" => step(&app, 1),
        "out" => step(&app, -1),
        "reset" => set_level(&app, 1.0),
        other => Err(format!("unknown zoom action: {other}")),
    }
}

#[tauri::command]
pub(crate) fn ui_zoom_level() -> f64 {
    current()
}

/// Adds Actual Size / Zoom In / Zoom Out (with a separator) at the top of the View menu.
#[cfg(target_os = "macos")]
pub(crate) fn install_menu(app: &tauri::App) -> tauri::Result<()> {
    use tauri::menu::{MenuItem, PredefinedMenuItem};
    use tauri::Emitter;
    let view = app
        .menu()
        .and_then(|menu| menu.items().ok())
        .and_then(|items| {
            items.into_iter().find_map(|item| {
                let sub = item.as_submenu()?.clone();
                (sub.text().ok()?.as_str() == "View").then_some(sub)
            })
        })
        .ok_or_else(|| std::io::Error::other("View menu missing"))?;
    let handle = app.handle();
    let reset = MenuItem::with_id(
        handle,
        "ui_zoom_reset",
        "Actual Size",
        true,
        Some("CmdOrCtrl+0"),
    )?;
    let zoom_in = MenuItem::with_id(handle, "ui_zoom_in", "Zoom In", true, Some("CmdOrCtrl+="))?;
    let zoom_out = MenuItem::with_id(handle, "ui_zoom_out", "Zoom Out", true, Some("CmdOrCtrl+-"))?;
    view.insert(&reset, 0)?;
    view.insert(&zoom_in, 1)?;
    view.insert(&zoom_out, 2)?;
    view.insert(&PredefinedMenuItem::separator(handle)?, 3)?;
    *ITEMS.lock().unwrap_or_else(|p| p.into_inner()) = Some(Items {
        reset,
        zoom_in,
        zoom_out,
    });
    refresh_menu();
    app.on_menu_event(|app, event| {
        let action = match event.id().as_ref() {
            "ui_zoom_reset" => "reset",
            "ui_zoom_in" => "in",
            "ui_zoom_out" => "out",
            _ => return,
        };
        // The key window decides: a PDF viewer may keep its own zoom. With no focused app window, change the level directly.
        let focused = app
            .webview_windows()
            .into_iter()
            .find(|(label, w)| is_app_label(label) && w.is_focused().unwrap_or(false));
        let result = match focused {
            Some((label, _)) => app
                .emit_to(label.as_str(), "ui-zoom-command", action)
                .map_err(|e| e.to_string()),
            None => ui_zoom_command(app.clone(), action.to_string()).map(|_| ()),
        };
        if let Err(error) = result {
            eprintln!("ev=ui_zoom.command_failed action={action} error={error}");
        }
    });
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn steps_up_and_down_from_grid() {
        assert_eq!(next(1.0, 1), 1.1);
        assert_eq!(next(1.0, -1), 0.9);
        assert_eq!(next(0.5, 1), 0.67);
        assert_eq!(next(1.75, 1), 2.0);
        assert_eq!(next(0.67, -1), 0.5);
    }

    #[test]
    fn bounds_are_no_ops() {
        assert_eq!(next(2.0, 1), 2.0);
        assert_eq!(next(0.5, -1), 0.5);
    }

    #[test]
    fn off_grid_values_step_to_neighbouring_steps() {
        assert_eq!(next(0.95, 1), 1.0);
        assert_eq!(next(0.95, -1), 0.9);
        assert_eq!(next(3.0, -1), 2.0);
    }

    #[test]
    fn snap_picks_nearest_step() {
        assert_eq!(snap(1.12), 1.1);
        assert_eq!(snap(9.0), 2.0);
        assert_eq!(snap(0.0), 0.5);
        assert_eq!(snap(f64::NAN), 1.0);
        assert_eq!(snap(1.0), 1.0);
    }

    #[test]
    fn parses_stored_level_and_rejects_bad_data() {
        assert_eq!(parse_stored(r#"{"level":1.25}"#), Ok(1.25));
        assert_eq!(parse_stored(r#"{"level":1.26}"#), Ok(1.25));
        assert!(parse_stored(r#"{"level":5}"#).is_err());
        assert!(parse_stored(r#"{"level":0.1}"#).is_err());
        assert!(parse_stored("nonsense").is_err());
        assert!(parse_stored("{}").is_err());
    }

    #[test]
    fn only_app_windows_are_zoomed() {
        for label in ["main", "thread-ab12", "board-ff", "app-master-chief"] {
            assert!(is_app_label(label), "{label}");
        }
        for label in [
            "show-and-tell-pill",
            "vault-login-x",
            "call-overlay",
            "browser-1",
        ] {
            assert!(!is_app_label(label), "{label}");
        }
    }
}
