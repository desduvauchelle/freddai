//! Which threads currently have a live voice call, so the notification engine can skip the banner/push for a reply
//! that is already being spoken.
//!
//! Two kinds of source feed one registry (keyed by source, TTL 45 s, refreshed by a heartbeat):
//! - `"desktop"`: the Mac's own call, reported by the webview through `call_presence_beat` / `call_presence_end`.
//! - `"phone:<device-id>"`: the iPhone companion, reported through the `call_presence` composer op. That op is
//!   served by the separate `--companion-server` process, so it cannot touch this process's memory: it writes
//!   `<root>/call-presence/<device-id>.json`, and the GUI ticker reconciles those files into the registry.
//!
//! Every change of the active set is logged (`call_presence.start`, `call_presence.end`) and emitted to the
//! webview as `call-presence-changed` `{ "threads": [..] }`.
use serde_json::{json, Value};
use std::collections::{BTreeMap, BTreeSet};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, OnceLock};
use std::time::{Duration, Instant};

/// A call is considered live this long after its last heartbeat.
pub(crate) const CALL_PRESENCE_TTL: Duration = Duration::from_secs(45);
const TICK: Duration = Duration::from_secs(2);
const PHONE_PREFIX: &str = "phone:";

struct Entry {
    thread_id: String,
    expires_at: Instant,
}
#[derive(Default)]
struct Registry {
    entries: BTreeMap<String, Entry>,
    /// The set last emitted to the webview; `None` until the first emit.
    emitted: Option<Vec<String>>,
}
fn registry() -> &'static Mutex<Registry> {
    static R: OnceLock<Mutex<Registry>> = OnceLock::new();
    R.get_or_init(|| Mutex::new(Registry::default()))
}
fn lock() -> std::sync::MutexGuard<'static, Registry> {
    registry().lock().unwrap_or_else(|e| e.into_inner())
}

fn log_start(source: &str, thread_id: &str) {
    eprintln!("call_presence.start source={source} thread={thread_id}");
}
fn log_end(source: &str, thread_id: &str, reason: &str) {
    eprintln!("call_presence.end source={source} thread={thread_id} reason={reason}");
}

impl Registry {
    fn upsert(&mut self, source: &str, thread_id: &str, expires_at: Instant) {
        match self.entries.get_mut(source) {
            Some(e) if e.thread_id == thread_id => e.expires_at = expires_at,
            Some(e) => {
                log_end(source, &e.thread_id, "hangup");
                *e = Entry {
                    thread_id: thread_id.to_string(),
                    expires_at,
                };
                log_start(source, thread_id);
            }
            None => {
                self.entries.insert(
                    source.to_string(),
                    Entry {
                        thread_id: thread_id.to_string(),
                        expires_at,
                    },
                );
                log_start(source, thread_id);
            }
        }
    }
    fn remove(&mut self, source: &str, reason: &str) {
        if let Some(e) = self.entries.remove(source) {
            log_end(source, &e.thread_id, reason);
        }
    }
    fn prune(&mut self, now: Instant) {
        let expired: Vec<String> = self
            .entries
            .iter()
            .filter(|(_, e)| e.expires_at <= now)
            .map(|(s, _)| s.clone())
            .collect();
        for source in expired {
            self.remove(&source, "expired");
        }
    }
    fn threads(&mut self, now: Instant) -> Vec<String> {
        self.prune(now);
        self.entries
            .values()
            .map(|e| e.thread_id.clone())
            .collect::<BTreeSet<_>>()
            .into_iter()
            .collect()
    }
}

pub(crate) fn beat_at(source: &str, thread_id: &str, now: Instant) {
    lock().upsert(source, thread_id, now + CALL_PRESENCE_TTL);
}
pub(crate) fn end_at(source: &str) {
    lock().remove(source, "hangup");
}
pub(crate) fn active_threads_at(now: Instant) -> Vec<String> {
    lock().threads(now)
}
/// Upserts a call for `source`; the call stays live for [`CALL_PRESENCE_TTL`] unless beaten again.
pub(crate) fn beat(source: &str, thread_id: &str) {
    beat_at(source, thread_id, Instant::now());
}
/// Ends the call of `source` at once.
pub(crate) fn end(source: &str) {
    end_at(source);
}
/// Sorted, deduped thread ids of every unexpired call.
pub(crate) fn active_threads() -> Vec<String> {
    active_threads_at(Instant::now())
}

/// Emits `call-presence-changed` when the active set differs from the one last emitted.
fn emit_if_changed(app: &tauri::AppHandle, now: Instant) {
    let threads = {
        let mut r = lock();
        let threads = r.threads(now);
        if r.emitted.as_ref() == Some(&threads) || (r.emitted.is_none() && threads.is_empty()) {
            r.emitted = Some(threads);
            return;
        }
        r.emitted = Some(threads.clone());
        threads
    };
    if let Err(e) =
        tauri::Emitter::emit(app, "call-presence-changed", json!({ "threads": threads }))
    {
        eprintln!("call_presence.emit.failed error={e}");
    }
}
pub(crate) fn beat_and_emit(app: &tauri::AppHandle, source: &str, thread_id: &str) {
    beat(source, thread_id);
    emit_if_changed(app, Instant::now());
}
pub(crate) fn end_and_emit(app: &tauri::AppHandle, source: &str) {
    end(source);
    emit_if_changed(app, Instant::now());
}

// ---- phone presence files (written by the companion-server process, read by the GUI ticker) ----

fn dir(root: &Path) -> PathBuf {
    root.join("call-presence")
}
fn safe_id(id: &str) -> String {
    id.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '_'
            }
        })
        .collect()
}
fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
/// Phone heartbeat (companion-server process): records the call of `device_id` on disk for the GUI to pick up.
pub(crate) fn phone_beat(root: &Path, device_id: &str, thread_id: &str) -> Result<(), String> {
    phone_beat_at(root, device_id, thread_id, epoch_ms())
}
fn phone_beat_at(root: &Path, device_id: &str, thread_id: &str, now_ms: u64) -> Result<(), String> {
    let dir = dir(root);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("call_presence: cannot create {}: {e}", dir.display()))?;
    let name = safe_id(device_id);
    let tmp = dir.join(format!("{name}.json.tmp"));
    let body = json!({"device": device_id, "thread_id": thread_id, "expires_at_ms": now_ms + CALL_PRESENCE_TTL.as_millis() as u64});
    std::fs::write(&tmp, body.to_string())
        .map_err(|e| format!("call_presence: cannot write {}: {e}", tmp.display()))?;
    std::fs::rename(&tmp, dir.join(format!("{name}.json")))
        .map_err(|e| format!("call_presence: cannot publish presence for {device_id}: {e}"))
}
/// Phone hangup (companion-server process).
pub(crate) fn phone_end(root: &Path, device_id: &str) -> Result<(), String> {
    match std::fs::remove_file(dir(root).join(format!("{}.json", safe_id(device_id)))) {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!(
            "call_presence: cannot end presence for {device_id}: {e}"
        )),
    }
}
/// Folds the phone presence files into the registry (GUI ticker): live files beat their source, vanished ones end it.
fn reconcile_phones(root: &Path, now: Instant, now_ms: u64) {
    let mut seen = BTreeSet::new();
    if let Ok(read) = std::fs::read_dir(dir(root)) {
        for file in read.flatten() {
            let path = file.path();
            if path.extension().and_then(|e| e.to_str()) != Some("json") {
                continue;
            }
            let parsed: Option<Value> = std::fs::read_to_string(&path)
                .ok()
                .and_then(|s| serde_json::from_str(&s).ok());
            let Some(v) = parsed else {
                eprintln!("call_presence.file.unreadable path={}", path.display());
                continue;
            };
            let (Some(device), Some(thread), Some(exp)) = (
                v["device"].as_str(),
                v["thread_id"].as_str(),
                v["expires_at_ms"].as_u64(),
            ) else {
                eprintln!("call_presence.file.invalid path={}", path.display());
                continue;
            };
            if device == "desktop" {
                continue;
            }
            let source = format!("{PHONE_PREFIX}{device}");
            if exp <= now_ms {
                let _ = std::fs::remove_file(&path);
                continue; // its registry entry (if any) expires through prune
            }
            lock().upsert(&source, thread, now + Duration::from_millis(exp - now_ms));
            seen.insert(source);
        }
    }
    let mut r = lock();
    let gone: Vec<String> = r
        .entries
        .keys()
        .filter(|s| s.starts_with(PHONE_PREFIX) && !seen.contains(*s))
        .cloned()
        .collect();
    for source in gone {
        let expired = r.entries.get(&source).is_some_and(|e| e.expires_at <= now);
        r.remove(&source, if expired { "expired" } else { "hangup" });
    }
}
/// Checks local and cross-process heartbeats, including when the call debug recorder is disabled.
pub(crate) fn any_active(root: &Path) -> bool {
    let now = epoch_ms();
    !active_threads().is_empty()
        || std::fs::read_dir(dir(root))
            .ok()
            .into_iter()
            .flatten()
            .flatten()
            .any(|file| {
                let path = file.path();
                path.extension().and_then(|e| e.to_str()) == Some("json")
                    && std::fs::read(&path)
                        .ok()
                        .and_then(|bytes| serde_json::from_slice::<Value>(&bytes).ok())
                        .and_then(|v| v["expires_at_ms"].as_u64())
                        .is_some_and(|expiry| expiry > now)
            })
}

/// Starts the app-lifetime ticker: reconciles phone files, prunes expired calls and emits when the set changed.
pub(crate) fn start_ticker(app: tauri::AppHandle, root: PathBuf) {
    std::thread::spawn(move || loop {
        std::thread::sleep(TICK);
        reconcile_phones(&root, Instant::now(), epoch_ms());
        emit_if_changed(&app, Instant::now());
    });
}

/// Composer op `call_presence` input `{thread_id: string, active: bool}` (served by the companion-server process).
pub(crate) fn phone_op(root: &Path, device_id: &str, input: &Value) -> Result<Value, String> {
    let o = input
        .as_object()
        .ok_or("call_presence input must be an object")?;
    let active = o
        .get("active")
        .and_then(Value::as_bool)
        .ok_or("call_presence.active must be true or false")?;
    let thread = match o.get("thread_id") {
        Some(Value::String(t)) if !t.is_empty() && t.len() <= 200 => Some(t.as_str()),
        Some(Value::String(_)) => {
            return Err(
                "call_presence.thread_id must be a thread id of at most 200 characters".into(),
            )
        }
        None | Some(Value::Null) if !active => None,
        _ => {
            return Err(
                "call_presence.thread_id is required: the id of the thread being called".into(),
            )
        }
    };
    if active {
        phone_beat(root, device_id, thread.unwrap_or_default())?;
    } else {
        phone_end(root, device_id)?;
    }
    Ok(json!({"ok": true}))
}

#[cfg(test)]
mod tests {
    use super::*;

    // The registry is process-global and `active_threads_at` prunes every entry expired at its `now`, so a test that looks far into the future would wipe another parallel test's entries. Serialise the tests.
    fn serial() -> std::sync::MutexGuard<'static, ()> {
        static L: Mutex<()> = Mutex::new(());
        L.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn has(threads: &[String], t: &str) -> bool {
        threads.iter().any(|x| x == t)
    }
    #[test]
    fn beat_makes_thread_active_and_end_clears_it() {
        let _serial = serial();
        let t0 = Instant::now();
        beat_at("test-a", "thr-a", t0);
        assert!(has(&active_threads_at(t0), "thr-a"));
        end_at("test-a");
        assert!(!has(&active_threads_at(t0), "thr-a"));
    }
    #[test]
    fn second_beat_refreshes_ttl_and_expiry_clears() {
        let _serial = serial();
        let t0 = Instant::now();
        beat_at("test-b", "thr-b", t0);
        beat_at("test-b", "thr-b", t0 + Duration::from_secs(40));
        assert!(
            has(&active_threads_at(t0 + Duration::from_secs(80)), "thr-b"),
            "refreshed beat outlives the first TTL"
        );
        assert!(
            !has(
                &active_threads_at(t0 + Duration::from_secs(40) + CALL_PRESENCE_TTL),
                "thr-b"
            ),
            "expires after TTL from last beat"
        );
    }
    #[test]
    fn two_sources_same_thread_stay_active_until_both_end() {
        let _serial = serial();
        let t0 = Instant::now();
        beat_at("test-c1", "thr-c", t0);
        beat_at("test-c2", "thr-c", t0);
        end_at("test-c1");
        assert!(has(&active_threads_at(t0), "thr-c"));
        end_at("test-c2");
        assert!(!has(&active_threads_at(t0), "thr-c"));
    }
    #[test]
    fn active_threads_are_sorted_and_deduped() {
        let _serial = serial();
        let t0 = Instant::now();
        beat_at("test-d1", "thr-d2", t0);
        beat_at("test-d2", "thr-d1", t0);
        beat_at("test-d3", "thr-d1", t0);
        let mine: Vec<String> = active_threads_at(t0)
            .into_iter()
            .filter(|t| t.starts_with("thr-d"))
            .collect();
        assert_eq!(mine, vec!["thr-d1", "thr-d2"]);
        for s in ["test-d1", "test-d2", "test-d3"] {
            end_at(s);
        }
    }
    #[test]
    fn thread_change_on_same_source_replaces_the_old_thread() {
        let _serial = serial();
        let t0 = Instant::now();
        beat_at("test-e", "thr-e1", t0);
        beat_at("test-e", "thr-e2", t0);
        let now = active_threads_at(t0);
        assert!(has(&now, "thr-e2") && !has(&now, "thr-e1"));
        end_at("test-e");
    }
    fn tmp_root(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "freddai-call-presence-{name}-{}",
            std::process::id()
        ));
        let _ = std::fs::remove_dir_all(&p);
        p
    }
    #[test]
    fn phone_files_reconcile_into_the_registry_and_end_on_removal_or_expiry() {
        let _serial = serial();
        let root = tmp_root("files");
        let (now, now_ms) = (Instant::now(), 1_000_000u64);
        phone_beat_at(&root, "dev-f", "thr-f", now_ms).unwrap();
        reconcile_phones(&root, now, now_ms);
        assert!(has(&active_threads_at(now), "thr-f"));
        phone_end(&root, "dev-f").unwrap();
        reconcile_phones(&root, now, now_ms);
        assert!(
            !has(&active_threads_at(now), "thr-f"),
            "removed file = hangup"
        );
        phone_beat_at(&root, "dev-g", "thr-g", now_ms).unwrap();
        reconcile_phones(&root, now, now_ms);
        assert!(has(&active_threads_at(now), "thr-g"));
        reconcile_phones(
            &root,
            now + CALL_PRESENCE_TTL,
            now_ms + CALL_PRESENCE_TTL.as_millis() as u64,
        );
        assert!(
            !has(&active_threads_at(now + CALL_PRESENCE_TTL), "thr-g"),
            "stale file = expired"
        );
        let _ = std::fs::remove_dir_all(&root);
    }
    #[test]
    fn phone_op_validates_and_names_the_bad_field() {
        let _serial = serial();
        let root = tmp_root("op");
        for (bad, field) in [
            (json!("x"), "call_presence input"),
            (json!({"thread_id":"t"}), "call_presence.active"),
            (
                json!({"thread_id":"t","active":"yes"}),
                "call_presence.active",
            ),
            (json!({"active":true}), "call_presence.thread_id"),
            (
                json!({"thread_id":"","active":true}),
                "call_presence.thread_id",
            ),
            (
                json!({"thread_id":5,"active":true}),
                "call_presence.thread_id",
            ),
            (
                json!({"thread_id":"x".repeat(201),"active":false}),
                "call_presence.thread_id",
            ),
        ] {
            let e = phone_op(&root, "dev-h", &bad).unwrap_err();
            assert!(e.starts_with(field), "{bad}: {e}");
        }
        assert!(
            !root.join("call-presence").exists(),
            "invalid input writes nothing"
        );
        assert_eq!(
            phone_op(&root, "dev-h", &json!({"thread_id":"thr-h","active":true})).unwrap(),
            json!({"ok":true})
        );
        assert!(root.join("call-presence/dev-h.json").exists());
        assert_eq!(
            phone_op(&root, "dev-h", &json!({"thread_id":"thr-h","active":false})).unwrap(),
            json!({"ok":true})
        );
        assert!(!root.join("call-presence/dev-h.json").exists());
        let _ = std::fs::remove_dir_all(&root);
    }
}
