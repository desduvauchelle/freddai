//! Reader for `<root>/storage-upgrade.json`, the heartbeat a host writes while it imports or
//! migrates storage before opening its socket. A file not refreshed within `LIVE_WINDOW_MS` is stale.
use serde::{Deserialize, Serialize};
use serde_json::json;
use std::{
    path::Path,
    sync::Mutex,
    time::{Instant, SystemTime, UNIX_EPOCH},
};

pub(crate) const LIVE_WINDOW_MS: u64 = 15_000;
const FILE: &str = "storage-upgrade.json";

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Status {
    pub pid: u32,
    pub phase: String,
    pub done: u64,
    pub total: u64,
    pub unit: String,
    pub started_at_ms: u64,
    pub updated_at_ms: u64,
}

impl Status {
    pub(crate) fn is_live(&self, now_ms: u64) -> bool {
        now_ms.saturating_sub(self.updated_at_ms) <= LIVE_WINDOW_MS
    }
    pub(crate) fn describe(&self) -> String {
        format!("{} {}/{}", self.phase, self.done, self.total)
    }
}

pub(crate) fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0, |d| d.as_millis() as u64)
}

/// Parse the file contents. Err is a human reason.
pub(crate) fn parse(bytes: &[u8]) -> Result<Status, String> {
    serde_json::from_slice(bytes).map_err(|e| e.to_string())
}

static LAST_UNREADABLE: Mutex<Option<String>> = Mutex::new(None);

/// The file as written, live or stale. Missing = None. Unreadable = logged once per reason, None.
pub(crate) fn read_raw(root: &Path) -> Option<Status> {
    let reason = match std::fs::read(root.join(FILE)) {
        Ok(bytes) => match parse(&bytes) {
            Ok(status) => {
                *LAST_UNREADABLE.lock().unwrap() = None;
                return Some(status);
            }
            Err(e) => format!("parse: {e}"),
        },
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => format!("read: {e}"),
    };
    let mut last = LAST_UNREADABLE.lock().unwrap();
    if last.as_deref() != Some(reason.as_str()) {
        eprintln!(
            "{}",
            json!({"event": "storage_upgrade.status_unreadable", "reason": reason})
        );
        *last = Some(reason);
    }
    None
}

/// The status only if the host refreshed it within the last 15 s.
pub(crate) fn storage_upgrade_status(root: &Path) -> Option<Status> {
    read_raw(root).filter(|s| s.is_live(now_ms()))
}

pub(crate) fn pid_alive(pid: u32) -> bool {
    #[cfg(unix)]
    unsafe {
        libc::kill(pid as i32, 0) == 0
            || std::io::Error::last_os_error().raw_os_error() == Some(libc::EPERM)
    }
    #[cfg(not(unix))]
    {
        let _ = pid;
        true
    } // no cheap check: trust the heartbeat's freshness
}

/// File the host writes just before exiting with a `storage.*` error, so the desktop can show the named code.
pub(crate) const START_ERROR_FILE: &str = "storage-error.txt";

/// A host start attempt that ended in a named storage error.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub(crate) struct StartFailure {
    pub code: String,
    pub message: String,
}

impl StartFailure {
    /// Splits `storage.open_failed: reason (path=...)` into code and full message.
    pub(crate) fn from_error(text: &str) -> Self {
        let text = text.trim();
        let code = text
            .split(':')
            .next()
            .filter(|c| c.starts_with("storage.") && !c.contains(char::is_whitespace));
        Self {
            code: code.unwrap_or("storage.unknown").to_string(),
            message: text.to_string(),
        }
    }
    /// Text returned to every poll while the latch holds. `PAUSED_MARKER` lets the UI recognise it.
    pub(crate) fn paused_text(&self) -> String {
        format!("{PAUSED_MARKER} {}: {}", self.code, self.message)
    }
}

/// Prefix of the error returned while automatic host restarts are suppressed after a storage error.
pub(crate) const PAUSED_MARKER: &str = "Host start paused after a storage error.";

/// After a start attempt ends in a storage error, further automatic starts would re-run the failing
/// import or migration on every poll. The latch blocks them until an explicit retry clears it.
#[derive(Default, Debug)]
pub(crate) struct StartLatch {
    failure: Option<StartFailure>,
    suppressed: u64,
}

impl StartLatch {
    pub(crate) fn record(&mut self, failure: StartFailure) {
        self.failure = Some(failure);
        self.suppressed = 0;
    }
    /// `Ok` when a start may proceed; otherwise the latched failure and how many starts it has blocked so far.
    pub(crate) fn guard(&mut self) -> Result<(), (StartFailure, u64)> {
        match &self.failure {
            Some(f) => {
                self.suppressed += 1;
                Err((f.clone(), self.suppressed))
            }
            None => Ok(()),
        }
    }
    pub(crate) fn current(&self) -> Option<StartFailure> {
        self.failure.clone()
    }
    /// Explicit user retry: returns the failure that was cleared.
    pub(crate) fn clear(&mut self) -> Option<StartFailure> {
        self.suppressed = 0;
        self.failure.take()
    }
}

/// Reads and removes the error the host recorded before exiting with code 3. A missing file is
/// reported as `storage.unknown` rather than hidden.
pub(crate) fn take_host_storage_error(root: &Path) -> StartFailure {
    let path = root.join(START_ERROR_FILE);
    match std::fs::read_to_string(&path) {
        Ok(text) if !text.trim().is_empty() => { let _ = std::fs::remove_file(&path); StartFailure::from_error(&text) }
        Ok(_) | Err(_) => StartFailure {
            code: "storage.unknown".into(),
            message: "The host exited with a storage error (exit code 3) but did not record the reason. See ~/Library/Logs/Freddai/native.log.".into(),
        },
    }
}

static APP: std::sync::OnceLock<tauri::AppHandle> = std::sync::OnceLock::new();
pub(crate) fn set_app(app: tauri::AppHandle) {
    let _ = APP.set(app);
}
fn emit(payload: serde_json::Value) {
    if let Some(app) = APP.get() {
        if let Err(e) = tauri::Emitter::emit(app, "storage-upgrade", payload) {
            eprintln!(
                "{}",
                json!({"event": "storage_upgrade.emit_failed", "error": e.to_string()})
            );
        }
    }
}

/// Tracks one wait on a storage upgrade: logs and emits `waiting` once, `finished` once.
pub(crate) struct Watch {
    started: Option<Instant>,
    last: Option<Status>,
}

impl Watch {
    pub(crate) fn new() -> Self {
        Self {
            started: None,
            last: None,
        }
    }
    pub(crate) fn last(&self) -> Option<&Status> {
        self.last.as_ref()
    }
    pub(crate) fn active(&self) -> bool {
        self.started.is_some()
    }
    pub(crate) fn live(&mut self, status: Status) {
        if self.started.is_none() {
            self.started = Some(Instant::now());
            eprintln!(
                "{}",
                json!({"event": "storage_upgrade.waiting", "phase": status.phase, "done": status.done, "total": status.total})
            );
        }
        if self.last.as_ref() != Some(&status) {
            emit(
                json!({"phase": status.phase, "done": status.done, "total": status.total, "unit": status.unit, "started_at_ms": status.started_at_ms}),
            );
        }
        self.last = Some(status);
    }
    /// The wait is over. `error` None = the host came up (or the file vanished cleanly).
    pub(crate) fn finish(&mut self, error: Option<&str>) {
        let Some(started) = self.started.take() else {
            return;
        };
        eprintln!(
            "{}",
            json!({"event": "storage_upgrade.finished", "duration_ms": started.elapsed().as_millis() as u64, "error": error})
        );
        emit(match error {
            None => json!({"done": true}),
            Some(e) => json!({"done": true, "error": e}),
        });
        self.last = None;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn temp() -> std::path::PathBuf {
        static N: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
        let d = std::env::temp_dir().join(format!(
            "freddai-su-{}-{}-{}",
            std::process::id(),
            now_ms(),
            N.fetch_add(1, std::sync::atomic::Ordering::SeqCst)
        ));
        std::fs::create_dir_all(&d).unwrap();
        d
    }
    fn body(updated: u64) -> String {
        json!({"pid": 7, "phase": "import", "done": 12, "total": 50, "unit": "threads", "started_at_ms": 1, "updated_at_ms": updated}).to_string()
    }
    #[test]
    fn start_failure_parses_named_code() {
        let f = StartFailure::from_error("storage.migration_failed: boom (path=/x)\n");
        assert_eq!(f.code, "storage.migration_failed");
        assert!(f.message.starts_with("storage.migration_failed: boom"));
        assert_eq!(StartFailure::from_error("weird").code, "storage.unknown");
        assert!(f.paused_text().starts_with(PAUSED_MARKER));
    }
    #[test]
    fn storage_error_latch_blocks_starts_until_explicit_retry() {
        let mut latch = StartLatch::default();
        assert!(latch.guard().is_ok(), "no failure yet: start allowed");
        latch.record(StartFailure::from_error(
            "storage.open_failed: bad (path=/x)",
        ));
        let (f, n) = latch.guard().unwrap_err();
        assert_eq!((f.code.as_str(), n), ("storage.open_failed", 1));
        assert_eq!(
            latch.guard().unwrap_err().1,
            2,
            "every poll stays suppressed and is counted"
        );
        assert!(latch.current().is_some());
        let cleared = latch.clear().expect("retry clears the latch");
        assert_eq!(cleared.code, "storage.open_failed");
        assert!(
            latch.guard().is_ok(),
            "after explicit retry a start may proceed"
        );
        assert!(latch.current().is_none());
    }
    #[test]
    fn host_storage_error_file_is_read_once_or_reported_unknown() {
        let d = temp();
        assert_eq!(take_host_storage_error(&d).code, "storage.unknown");
        std::fs::write(
            d.join(START_ERROR_FILE),
            "storage.import_failed: nope (path=/y)",
        )
        .unwrap();
        assert_eq!(take_host_storage_error(&d).code, "storage.import_failed");
        assert!(!d.join(START_ERROR_FILE).exists());
        let _ = std::fs::remove_dir_all(&d);
    }
    #[test]
    fn storage_upgrade_fresh_stale_garbage_missing() {
        let d = temp();
        assert!(storage_upgrade_status(&d).is_none());
        std::fs::write(d.join(FILE), body(now_ms())).unwrap();
        let s = storage_upgrade_status(&d).expect("fresh is live");
        assert_eq!(
            (s.pid, s.phase.as_str(), s.done, s.total),
            (7, "import", 12, 50)
        );
        std::fs::write(d.join(FILE), body(now_ms() - 16_000)).unwrap();
        assert!(storage_upgrade_status(&d).is_none());
        assert!(read_raw(&d).is_some());
        std::fs::write(d.join(FILE), "not json{").unwrap();
        assert!(storage_upgrade_status(&d).is_none());
        std::fs::write(d.join(FILE), "{\"pid\": 1}").unwrap();
        assert!(storage_upgrade_status(&d).is_none());
        let _ = std::fs::remove_dir_all(&d);
    }
}
