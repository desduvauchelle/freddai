//! Persistent structured events for Scout. `event(&json!({"event": "scout.x", ...}))` keeps the `eprintln!` (stderr is
//! lost on Finder launches) and also appends one JSON line with a `ts` (unix ms) to `<root>/scout-v6/logs/scout-events.log`.
//! At ~5 MB the file is rotated to `scout-events.log.1` (one old file kept). Never panics, never fails the caller:
//! a write failure is reported once-per-call on stderr only.
//!
//! The root is a process-global set once by `Runtime::open` ([`set_root`]); before that (or in tools without a
//! runtime) events go to stderr only. From another module: `crate::scout_log::event(&json!({"event": "scout.sync.x", ...}))`.
use serde_json::{json, Value};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

pub const LOG_FILE: &str = "scout-events.log";
pub const ROTATE_BYTES: u64 = 5 * 1024 * 1024;

static ROOT: Mutex<Option<PathBuf>> = Mutex::new(None);
static WRITE: Mutex<()> = Mutex::new(());

#[cfg(test)]
thread_local! {
    static CAPTURE: std::cell::RefCell<Option<Vec<Value>>> = const { std::cell::RefCell::new(None) };
}
/// Test helper: starts recording this thread's events (tests run on their own thread, so parallel tests never mix).
#[cfg(test)]
pub(crate) fn capture_start() {
    CAPTURE.with(|c| *c.borrow_mut() = Some(vec![]));
}
/// Test helper: the events recorded on this thread since `capture_start`.
#[cfg(test)]
pub(crate) fn captured() -> Vec<Value> {
    CAPTURE.with(|c| c.borrow().clone().unwrap_or_default())
}

/// Sets the app data root whose `logs/` directory receives the events.
pub fn set_root(root: &Path) {
    *ROOT.lock().unwrap_or_else(|e| e.into_inner()) = Some(root.to_path_buf());
}

/// Prints the event to stderr and appends it to the log file (when a root is set).
pub fn event(v: &Value) {
    eprintln!("{v}");
    #[cfg(test)]
    CAPTURE.with(|c| {
        if let Some(buf) = c.borrow_mut().as_mut() {
            buf.push(v.clone());
        }
    });
    let root = ROOT.lock().unwrap_or_else(|e| e.into_inner()).clone();
    if let Some(root) = root {
        append(&root, v, ROTATE_BYTES);
    }
}

pub(crate) fn append(root: &Path, v: &Value, rotate_at: u64) {
    let mut line = v.clone();
    if let Some(o) = line.as_object_mut() {
        o.insert(
            "ts".into(),
            json!(std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_millis() as i64)
                .unwrap_or(0)),
        );
    }
    let _g = WRITE.lock().unwrap_or_else(|e| e.into_inner());
    let dir = root.join("scout-v6").join("logs");
    let path = dir.join(LOG_FILE);
    let res = (|| -> std::io::Result<()> {
        fs::create_dir_all(&dir)?;
        if fs::metadata(&path)
            .map(|m| m.len() >= rotate_at)
            .unwrap_or(false)
        {
            fs::rename(&path, dir.join(format!("{LOG_FILE}.1")))?;
        }
        let mut f = fs::OpenOptions::new()
            .create(true)
            .append(true)
            .open(&path)?;
        writeln!(f, "{line}")
    })();
    if let Err(e) = res {
        eprintln!(
            "{}",
            json!({"event": "scout.log.write_failed", "file": path.display().to_string(), "error": e.to_string()})
        );
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn appends_one_json_line_with_a_timestamp() {
        let root = std::env::temp_dir().join(format!("scout-log-{}-a", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        append(&root, &json!({"event": "scout.test", "n": 1}), ROTATE_BYTES);
        append(&root, &json!({"event": "scout.test", "n": 2}), ROTATE_BYTES);
        let text = fs::read_to_string(root.join("scout-v6").join("logs").join(LOG_FILE)).unwrap();
        let lines: Vec<Value> = text
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        assert_eq!(lines.len(), 2);
        assert_eq!(lines[0]["event"], "scout.test");
        assert_eq!(lines[1]["n"], 2);
        assert!(lines[0]["ts"].as_i64().unwrap() > 0);
    }

    #[test]
    fn rotates_and_keeps_one_old_file() {
        let root = std::env::temp_dir().join(format!("scout-log-{}-b", std::process::id()));
        let _ = fs::remove_dir_all(&root);
        for n in 0..6 {
            append(
                &root,
                &json!({"event": "scout.test", "n": n, "pad": "x".repeat(100)}),
                300,
            );
        }
        let dir = root.join("scout-v6").join("logs");
        let cur = fs::read_to_string(dir.join(LOG_FILE)).unwrap();
        let old = fs::read_to_string(dir.join(format!("{LOG_FILE}.1"))).unwrap();
        assert!(!cur.is_empty() && !old.is_empty());
        assert!(!dir.join(format!("{LOG_FILE}.2")).exists());
        assert!(cur.lines().count() + old.lines().count() <= 6);
    }

    #[test]
    fn an_unwritable_root_does_not_panic() {
        append(
            Path::new("/dev/null/nope"),
            &json!({"event": "scout.test"}),
            ROTATE_BYTES,
        );
    }
}
