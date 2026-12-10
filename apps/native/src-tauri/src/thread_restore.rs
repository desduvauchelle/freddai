//! Remembers which thread windows are open so the next launch reopens them.
//! Kept out of `thread_windows.rs`: that file is compiled standalone by tests/thread_windows.rs.
use crate::desktop::{call_with_recovery, Host};
use crate::thread_windows::{label_for, summary_snapshot_params, title_in};
use crate::window_state::{
    apply, areas, geometry, is_geometry_event, recover, register, schedule, Rect, Wake,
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
    session: String,
    #[serde(flatten)]
    rect: Rect,
}

#[derive(Default)]
struct Inner {
    open: HashMap<String, String>,
    rects: HashMap<String, Rect>,
    written: Option<Vec<Saved>>,
}

pub(crate) struct ThreadWindows {
    inner: Mutex<Inner>,
    path: PathBuf,
    writes_enabled: AtomicBool,
    dirty: AtomicBool,
    exiting: AtomicBool,
}

/// Hub key of the single handler that flushes the list and recovers windows after display changes.
const HUB_KEY: &str = "thread-restore";

/// Current windows as a stable list; windows without a known geometry are dropped.
fn merge(open: &HashMap<String, String>, rects: &HashMap<String, Rect>) -> Vec<Saved> {
    let mut list: Vec<Saved> = open
        .iter()
        .filter_map(|(label, session)| {
            Some(Saved {
                session: session.clone(),
                rect: *rects.get(label)?,
            })
        })
        .collect();
    list.sort_by(|a, b| a.session.cmp(&b.session));
    list
}

fn log(event: &str, fields: serde_json::Value) {
    let mut line = serde_json::json!({"event": event});
    if let (Some(line), Some(fields)) = (line.as_object_mut(), fields.as_object()) {
        line.extend(fields.clone());
    }
    eprintln!("{line}");
}

fn write_list(path: &std::path::Path, list: &[Saved]) -> std::io::Result<()> {
    let temporary = path.with_extension("json.tmp");
    fs::write(&temporary, serde_json::to_vec(list)?)?;
    fs::rename(&temporary, path)
}

impl ThreadWindows {
    pub(crate) fn new(root: PathBuf) -> Self {
        Self {
            inner: Mutex::default(),
            path: root.join("thread-windows.json"),
            writes_enabled: AtomicBool::new(false),
            dirty: AtomicBool::new(false),
            exiting: AtomicBool::new(false),
        }
    }

    fn load(&self) -> Vec<Saved> {
        let bytes = match fs::read(&self.path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return vec![],
            Err(e) => {
                log(
                    "thread_windows.restore_load_failed",
                    serde_json::json!({"error": e.to_string()}),
                );
                return vec![];
            }
        };
        serde_json::from_slice(&bytes).unwrap_or_else(|e| {
            log(
                "thread_windows.restore_load_failed",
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
        match write_list(&self.path, &list) {
            Ok(()) => inner.written = Some(list),
            Err(e) => log(
                "thread_windows.save_failed",
                serde_json::json!({"error": e.to_string()}),
            ),
        }
    }

    fn enable_writes(&self) {
        self.writes_enabled.store(true, Ordering::SeqCst);
        self.flush();
    }

    fn track(&self, label: String, session: String, rect: Rect) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.rects.insert(label.clone(), rect);
        inner.open.insert(label, session);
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

    /// Writes only when something changed since the last write.
    fn flush_if_dirty(&self) {
        if self.dirty.swap(false, Ordering::SeqCst) {
            self.flush();
        }
    }

    /// The app is quitting: windows are destroyed one by one and must not be forgotten.
    pub(crate) fn begin_exit(&self) {
        self.exiting.store(true, Ordering::SeqCst);
    }

    /// A window was destroyed without a close request (programmatically); the write is debounced.
    fn destroyed(&self, label: &str) -> bool {
        if self.exiting.load(Ordering::SeqCst) {
            return false;
        }
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        let was_open = inner.open.remove(label).is_some();
        inner.rects.remove(label);
        if was_open {
            self.dirty.store(true, Ordering::SeqCst);
        }
        was_open
    }

    pub(crate) fn closed(&self, label: &str) {
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.open.remove(label);
        inner.rects.remove(label);
        drop(inner);
        self.flush();
    }
}

/// `thread_windows::open`, then registers the window and applies an optional saved geometry.
pub(crate) async fn open_tracked(
    app: AppHandle,
    base: tauri::utils::config::WindowConfig,
    session: String,
    title: &str,
    saved: Option<Rect>,
) -> Result<(), String> {
    let label = label_for(&session);
    crate::thread_windows::open(app.clone(), base, session.clone(), title).await?;
    let window = app
        .get_webview_window(&label)
        .ok_or("Thread window closed while opening")?;
    if let Some(rect) = saved {
        if let Some((areas, primary)) = areas(&window) {
            apply(&window, recover(rect, &areas, primary));
        }
    }
    if let (Some(rect), Some(state)) = (geometry(&window), app.try_state::<ThreadWindows>()) {
        state.track(label.clone(), session, rect);
    }
    let handle = app.clone();
    window.on_window_event(move |event| {
        let Some(state) = handle.try_state::<ThreadWindows>() else {
            return;
        };
        if is_geometry_event(event) {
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
        } else if matches!(event, tauri::WindowEvent::Destroyed) && state.destroyed(&label) {
            schedule(HUB_KEY);
        }
    });
    Ok(())
}

/// Same title lookup the `open_thread_window` command uses; one call serves any number of sessions.
pub(crate) fn summaries(host: &Host) -> Result<serde_json::Value, String> {
    call_with_recovery(host, "snapshot_since", summary_snapshot_params())
}

/// Keeps thread windows on a visible work area and mirrors their geometry to disk. Event driven:
/// window events (see `open_tracked`) mark the list dirty and wake this handler after a debounce;
/// display changes wake it for every window. Nothing runs while idle.
pub(crate) fn start(app: AppHandle) {
    let previous_areas: Mutex<Option<(Vec<Rect>, usize)>> = Mutex::new(None);
    register(
        HUB_KEY,
        Arc::new(move |wake| {
            let Some(state) = app.try_state::<ThreadWindows>() else {
                return;
            };
            if wake == Wake::Displays {
                let labels: Vec<String> = state
                    .inner
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .open
                    .keys()
                    .cloned()
                    .collect();
                let mut previous = previous_areas.lock().unwrap_or_else(|e| e.into_inner());
                let mut current = previous.clone();
                for label in labels {
                    let Some(window) = app.get_webview_window(&label) else {
                        continue;
                    };
                    if window.is_minimized().unwrap_or(true)
                        || window.is_maximized().unwrap_or(true)
                        || window.is_fullscreen().unwrap_or(true)
                    {
                        continue;
                    }
                    let (Some(mut rect), Some(window_areas)) = (geometry(&window), areas(&window))
                    else {
                        continue;
                    };
                    if previous.as_ref().is_none_or(|p| *p != window_areas) {
                        rect = recover(rect, &window_areas.0, window_areas.1);
                        apply(&window, rect);
                    }
                    current = Some(window_areas);
                    state.record(&label, rect);
                }
                *previous = current;
            }
            state.flush_if_dirty();
        }),
    );
}

/// Called once the main window and host exist. Reopens last session's thread windows without asking.
pub(crate) fn restore_on_launch(app: AppHandle) {
    let state = app.state::<ThreadWindows>();
    let saved = state.load();
    start(app.clone());
    if saved.is_empty() {
        state.enable_writes();
        return;
    }
    log(
        "thread_windows.restore_started",
        serde_json::json!({"count": saved.len()}),
    );
    tauri::async_runtime::spawn(restore(app, saved));
}

async fn restore(app: AppHandle, saved: Vec<Saved>) {
    let host = app.state::<Host>().inner().clone();
    let summaries = tauri::async_runtime::spawn_blocking(move || summaries(&host))
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);
    let base = app.config().app.windows.first().cloned();
    for entry in saved {
        let result = match (&summaries, &base) {
            (Ok(snapshot), Some(base)) => match title_in(snapshot, &entry.session) {
                Ok(title) => open_tracked(
                    app.clone(),
                    base.clone(),
                    entry.session.clone(),
                    &title,
                    Some(entry.rect),
                )
                .await
                .map_err(|e| ("thread_windows.restore_failed", e)),
                Err(e) => Err(("thread_windows.restore_skipped", e)),
            },
            (Err(e), _) => Err(("thread_windows.restore_failed", e.clone())),
            (_, None) => Err((
                "thread_windows.restore_failed",
                "Missing window configuration".into(),
            )),
        };
        if let Err((event, error)) = result {
            log(
                event,
                serde_json::json!({"session": entry.session, "error": error}),
            );
        }
    }
    // Enabled only now: writing earlier would drop not-yet-reopened windows from the file.
    app.state::<ThreadWindows>().enable_writes();
}

#[cfg(test)]
mod tests {
    use super::*;
    const R: Rect = Rect {
        x: -10,
        y: 20,
        width: 900,
        height: 700,
    };

    #[test]
    fn saved_list_round_trips_flat() {
        let list = vec![Saved {
            session: "a".into(),
            rect: R,
        }];
        let json = serde_json::to_value(&list).unwrap();
        assert_eq!(
            json,
            serde_json::json!([{"session": "a", "x": -10, "y": 20, "width": 900, "height": 700}])
        );
        assert_eq!(serde_json::from_value::<Vec<Saved>>(json).unwrap(), list);
    }

    #[test]
    fn merge_is_sorted_and_drops_windows_without_geometry() {
        let open: HashMap<String, String> = [("l2", "b"), ("l1", "a"), ("l3", "c")]
            .map(|(l, s)| (l.into(), s.into()))
            .into();
        let rects: HashMap<String, Rect> = [("l1".to_string(), R), ("l2".to_string(), R)].into();
        let sessions: Vec<_> = merge(&open, &rects)
            .into_iter()
            .map(|s| s.session)
            .collect();
        assert_eq!(sessions, ["a", "b"]);
    }

    #[test]
    fn flush_waits_for_enable_and_load_survives_garbage() {
        let dir =
            std::env::temp_dir().join(format!("freddai-thread-restore-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let state = ThreadWindows::new(dir.clone());
        state.track("l".into(), "a".into(), R);
        assert!(state.load().is_empty());
        state.enable_writes();
        assert_eq!(
            state.load(),
            vec![Saved {
                session: "a".into(),
                rect: R
            }]
        );
        state.closed("l");
        assert!(state.load().is_empty());
        fs::write(&state.path, b"not json").unwrap();
        assert!(state.load().is_empty());
        let _ = fs::remove_dir_all(dir);
    }
}

#[cfg(test)]
mod dirty_tests {
    use super::*;
    const R: Rect = Rect {
        x: 0,
        y: 0,
        width: 800,
        height: 600,
    };

    fn state(name: &str) -> (ThreadWindows, PathBuf) {
        let dir = std::env::temp_dir().join(format!(
            "freddai-thread-dirty-{name}-{}",
            std::process::id()
        ));
        fs::create_dir_all(&dir).unwrap();
        let state = ThreadWindows::new(dir.clone());
        state.enable_writes();
        (state, dir)
    }

    #[test]
    fn record_marks_dirty_only_on_change_and_flush_writes_once() {
        let (state, dir) = state("record");
        state.track("l".into(), "a".into(), R);
        assert!(!state.record("l", R), "same geometry is not a change");
        assert!(!state.dirty.load(Ordering::SeqCst));
        let moved = Rect { x: 5, ..R };
        assert!(state.record("l", moved));
        assert!(
            !state.record("unknown", moved),
            "untracked windows are ignored"
        );
        state.flush_if_dirty();
        assert_eq!(
            state.load(),
            vec![Saved {
                session: "a".into(),
                rect: moved
            }]
        );
        fs::remove_file(&state.path).unwrap();
        state.flush_if_dirty(); // not dirty: no disk write
        assert!(!state.path.exists());
        let _ = fs::remove_dir_all(dir);
    }

    #[test]
    fn destroy_is_deferred_but_ignored_while_quitting() {
        let (state, dir) = state("destroy");
        state.track("l".into(), "a".into(), R);
        state.track("m".into(), "b".into(), R);
        assert!(state.destroyed("l"));
        assert_eq!(
            state.load().len(),
            2,
            "write is deferred to the debounced flush"
        );
        state.flush_if_dirty();
        assert_eq!(state.load().len(), 1);
        state.begin_exit();
        assert!(!state.destroyed("m"));
        state.flush_if_dirty();
        assert_eq!(
            state.load().len(),
            1,
            "quit keeps the remaining windows saved"
        );
        let _ = fs::remove_dir_all(dir);
    }
}
