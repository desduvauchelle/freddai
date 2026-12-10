//! Remembers which board windows are open so the next launch reopens them.
use crate::board_windows::{label_for, list_params, title_in};
use crate::desktop::{call_with_recovery, Host};
use crate::window_state::{
    apply, areas, geometry, is_geometry_event, recover, register, schedule, Rect,
};
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc, Mutex,
    },
};
use tauri::{AppHandle, Manager};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Saved {
    board: String,
    #[serde(flatten)]
    rect: Rect,
}

#[derive(Default)]
struct Inner {
    open: HashMap<String, String>,
    rects: HashMap<String, Rect>,
    written: Option<Vec<Saved>>,
}

pub(crate) struct BoardWindows {
    inner: Mutex<Inner>,
    path: PathBuf,
    writes_enabled: AtomicBool,
    dirty: AtomicBool,
}

const HUB_KEY: &str = "board-restore";

fn merge(open: &HashMap<String, String>, rects: &HashMap<String, Rect>) -> Vec<Saved> {
    let mut list: Vec<Saved> = open
        .iter()
        .filter_map(|(label, board)| {
            Some(Saved {
                board: board.clone(),
                rect: *rects.get(label)?,
            })
        })
        .collect();
    list.sort_by(|a, b| a.board.cmp(&b.board));
    list
}

fn log(event: &str, fields: serde_json::Value) {
    let mut line = serde_json::json!({"event": event});
    if let (Some(line), Some(fields)) = (line.as_object_mut(), fields.as_object()) {
        line.extend(fields.clone());
    }
    eprintln!("{line}");
}

impl BoardWindows {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self {
            inner: Mutex::default(),
            path: root.join("board-windows.json"),
            writes_enabled: AtomicBool::new(false),
            dirty: AtomicBool::new(false),
        }
    }

    fn load(&self) -> Vec<Saved> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return vec![],
            Err(e) => {
                log(
                    "board_windows.restore_load_failed",
                    serde_json::json!({"error": e.to_string()}),
                );
                return vec![];
            }
        };
        serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            log(
                "board_windows.restore_load_failed",
                serde_json::json!({"error": e.to_string()}),
            );
            vec![]
        })
    }

    /// Writes the current list when it changed; a no-op until the startup restore has finished.
    fn flush(&self) {
        if !self.writes_enabled.load(Ordering::SeqCst) {
            return;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let list = merge(&inner.open, &inner.rects);
        if inner.written.as_ref() == Some(&list) {
            return;
        }
        let temporary = self.path.with_extension("json.tmp");
        let written = serde_json::to_vec(&list)
            .map_err(std::io::Error::from)
            .and_then(|bytes| fs::write(&temporary, bytes))
            .and_then(|()| fs::rename(&temporary, &self.path));
        match written {
            Ok(()) => inner.written = Some(list),
            Err(e) => log(
                "board_windows.save_failed",
                serde_json::json!({"error": e.to_string()}),
            ),
        }
    }

    fn enable_writes(&self) {
        self.writes_enabled.store(true, Ordering::SeqCst);
        self.flush();
    }

    fn track(&self, label: String, board: String, rect: Rect) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.rects.insert(label.clone(), rect);
        inner.open.insert(label, board);
        drop(inner);
        self.flush();
    }

    /// Records a window's latest geometry; only marks the list dirty when it actually moved.
    fn record(&self, label: &str, rect: Rect) -> bool {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        if !inner.open.contains_key(label) || inner.rects.get(label) == Some(&rect) {
            return false;
        }
        inner.rects.insert(label.to_owned(), rect);
        self.dirty.store(true, Ordering::SeqCst);
        true
    }

    fn flush_if_dirty(&self) {
        if self.dirty.swap(false, Ordering::SeqCst) {
            self.flush();
        }
    }

    /// The user closed the window. Quitting the app only destroys windows (no close request),
    /// so open boards stay in the list and come back on the next launch.
    fn closed(&self, label: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.open.remove(label);
        inner.rects.remove(label);
        drop(inner);
        self.flush();
    }
}

/// `board_windows::open`, then registers the window and applies an optional saved geometry.
pub(crate) async fn open_tracked(
    app: AppHandle,
    base: tauri::utils::config::WindowConfig,
    board: String,
    title: &str,
    saved: Option<Rect>,
) -> Result<(), String> {
    let label = label_for(&board);
    crate::board_windows::open(app.clone(), base, board.clone(), title).await?;
    let window = app
        .get_webview_window(&label)
        .ok_or("Board window closed while opening")?;
    if let Some(rect) = saved {
        if let Some((areas, primary)) = areas(&window) {
            apply(&window, recover(rect, &areas, primary));
        }
    }
    let Some(state) = app.try_state::<BoardWindows>() else {
        return Ok(());
    };
    // Already tracked: the window existed and was only focused.
    if state
        .inner
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .open
        .contains_key(&label)
    {
        return Ok(());
    }
    if let Some(rect) = geometry(&window) {
        state.track(label.clone(), board, rect);
    }
    let handle = app.clone();
    window.on_window_event(move |event| {
        let Some(state) = handle.try_state::<BoardWindows>() else {
            return;
        };
        if matches!(event, tauri::WindowEvent::CloseRequested { .. }) {
            state.closed(&label);
        } else if is_geometry_event(event) {
            let Some(window) = handle.get_webview_window(&label) else {
                return;
            };
            if window.is_minimized().unwrap_or(true)
                || window.is_maximized().unwrap_or(true)
                || window.is_fullscreen().unwrap_or(true)
            {
                return;
            }
            if let Some(rect) = geometry(&window) {
                if state.record(&label, rect) {
                    schedule(HUB_KEY);
                }
            }
        }
    });
    Ok(())
}

/// One board-list call serves the open command and every restored window.
pub(crate) fn list(host: &Host) -> Result<serde_json::Value, String> {
    call_with_recovery(host, "boards_list", list_params())
}

/// Called once the main window and host exist. Reopens last session's board windows without asking.
pub(crate) fn restore_on_launch(app: AppHandle) {
    let state = app.state::<BoardWindows>();
    let saved = state.load();
    let handle = app.clone();
    register(
        HUB_KEY,
        Arc::new(move |_wake| {
            if let Some(state) = handle.try_state::<BoardWindows>() {
                state.flush_if_dirty();
            }
        }),
    );
    if saved.is_empty() {
        state.enable_writes();
        return;
    }
    log(
        "board_windows.restore_started",
        serde_json::json!({"count": saved.len()}),
    );
    tauri::async_runtime::spawn(restore(app, saved));
}

async fn restore(app: AppHandle, saved: Vec<Saved>) {
    let host = app.state::<Host>().inner().clone();
    let boards = tauri::async_runtime::spawn_blocking(move || list(&host))
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);
    let base = app.config().app.windows.first().cloned();
    for entry in saved {
        let result = match (&boards, &base) {
            (Ok(list), Some(base)) => match title_in(list, &entry.board) {
                Ok(title) => open_tracked(
                    app.clone(),
                    base.clone(),
                    entry.board.clone(),
                    &title,
                    Some(entry.rect),
                )
                .await
                .map_err(|e| ("board_windows.restore_failed", e)),
                Err(e) => Err(("board_windows.restore_skipped", e)),
            },
            (Err(e), _) => Err(("board_windows.restore_failed", e.clone())),
            (_, None) => Err((
                "board_windows.restore_failed",
                "Missing window configuration".into(),
            )),
        };
        if let Err((event, error)) = result {
            log(
                event,
                serde_json::json!({"board": entry.board, "error": error}),
            );
        }
    }
    // Enabled only now: writing earlier would drop not-yet-reopened windows from the file.
    app.state::<BoardWindows>().enable_writes();
}

#[cfg(test)]
mod tests {
    use super::*;
    const R: Rect = Rect {
        x: -10,
        y: 20,
        width: 520,
        height: 760,
    };

    fn state(name: &str) -> (BoardWindows, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "freddai-board-restore-{name}-{}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        (BoardWindows::new(dir.clone()), dir)
    }

    #[test]
    fn saved_list_round_trips_flat() {
        let list = vec![Saved {
            board: "a".into(),
            rect: R,
        }];
        let json = serde_json::to_value(&list).unwrap();
        assert_eq!(
            json,
            serde_json::json!([{"board": "a", "x": -10, "y": 20, "width": 520, "height": 760}])
        );
        assert_eq!(serde_json::from_value::<Vec<Saved>>(json).unwrap(), list);
    }

    #[test]
    fn flush_waits_for_enable_close_removes_and_load_survives_garbage() {
        let (state, dir) = state("flush");
        state.track("l".into(), "a".into(), R);
        assert!(state.load().is_empty(), "no writes before restore finished");
        state.enable_writes();
        assert_eq!(state.load().len(), 1);
        state.closed("l");
        assert!(state.load().is_empty());
        fs::write(&state.path, b"not json").unwrap();
        assert!(state.load().is_empty());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn record_marks_dirty_only_on_change() {
        let (state, dir) = state("record");
        state.enable_writes();
        state.track("l".into(), "a".into(), R);
        assert!(!state.record("l", R));
        let moved = Rect { x: 5, ..R };
        assert!(state.record("l", moved));
        assert!(!state.record("unknown", moved));
        state.flush_if_dirty();
        assert_eq!(state.load()[0].rect, moved);
        let _ = fs::remove_dir_all(dir);
    }
}
