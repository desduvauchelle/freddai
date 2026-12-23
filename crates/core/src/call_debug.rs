//! Call debug recording: one folder per voice call under `<root>/call-debug/` that keeps the user's audio segments, the
//! synthesized reply audio, every event of both sides (`events.jsonl`) and a `session.json`, so a call can be analysed
//! afterwards (`scripts/call-debug/analyze.mjs`).
//!
//! Shared by the app process and the background host process (the agent turn runs in the host and logs `call_turn.phase`),
//! so the active session is announced through a marker file `<root>/call-debug/ACTIVE`; each process caches the lookup
//! for under a second. With Debug off no marker exists and every function below returns after one cache lookup.
//!
//! Nothing here can break a call: a write failure logs `ev=call_debug.write_failed` once per session (with the reason)
//! and the call continues. Append-only event lines are written with a single `write_all` on an `O_APPEND` handle, so the
//! two processes never interleave inside a line.

use serde_json::{json, Map, Value};
use std::{
    collections::HashMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicUsize, Ordering},
        Mutex,
    },
    time::{Duration, Instant},
};

/// Sessions kept (including the one being started) and the total size cap; the smaller limit wins.
pub const KEEP_SESSIONS: usize = 30;
pub const MAX_TOTAL_BYTES: u64 = 2 * 1024 * 1024 * 1024;
/// A marker older than this is a leftover of a crashed call and is ignored.
const MARKER_TTL_MS: u128 = 3 * 60 * 60 * 1000;
/// How long a process trusts its last look at the marker.
const CACHE_TTL: Duration = Duration::from_millis(750);

#[derive(Debug, Clone, PartialEq)]
pub struct Session {
    pub id: String,
    pub dir: PathBuf,
}

struct Slot {
    checked: Instant,
    session: Option<Session>,
}

static CACHE: Mutex<Option<HashMap<PathBuf, Slot>>> = Mutex::new(None);
static WRITE_LOCK: Mutex<()> = Mutex::new(());
static WARNED: AtomicBool = AtomicBool::new(false);
static USER_SEQ: AtomicUsize = AtomicUsize::new(0);
/// Last accepted `seq` per (session, src): a retried batch must not duplicate events.
static LAST_SEQ: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

pub fn wall_ms() -> u128 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0)
}

pub fn base_dir(root: &Path) -> PathBuf {
    root.join("call-debug")
}
fn marker_path(root: &Path) -> PathBuf {
    base_dir(root).join("ACTIVE")
}

/// Logs the first write failure of the session loudly (structured, with the reason); later ones stay quiet.
fn write_failed(what: &str, error: &str) {
    if !WARNED.swap(true, Ordering::SeqCst) {
        eprintln!(
            "ev=call_debug.write_failed level=warn what={what} error=\"{}\" (further failures of this session are not logged)",
            error.replace(['\n', '\r', '"'], " ")
        );
    }
}

fn set_cache(root: &Path, session: Option<Session>) {
    let mut g = CACHE.lock().unwrap_or_else(|p| p.into_inner());
    g.get_or_insert_with(HashMap::new).insert(
        root.to_path_buf(),
        Slot {
            checked: Instant::now(),
            session,
        },
    );
}

/// The active session of this data dir, if Debug recording is running a call. Cheap: a cached lookup.
pub fn active(root: &Path) -> Option<Session> {
    {
        let g = CACHE.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(slot) = g.as_ref().and_then(|m| m.get(root)) {
            if slot.checked.elapsed() < CACHE_TTL {
                return slot.session.clone();
            }
        }
    }
    let found = read_marker(root);
    set_cache(root, found.clone());
    found
}

fn read_marker(root: &Path) -> Option<Session> {
    let raw = fs::read_to_string(marker_path(root)).ok()?;
    let v: Value = serde_json::from_str(&raw).ok()?;
    let started = v["started_ms"].as_u64()? as u128;
    if wall_ms().saturating_sub(started) > MARKER_TTL_MS {
        return None;
    }
    let id = v["id"].as_str()?.to_string();
    let dir = base_dir(root).join(&id);
    dir.is_dir().then_some(Session { id, dir })
}

fn append_line(path: &Path, value: &Value) -> Result<(), String> {
    let mut line = serde_json::to_string(value).map_err(|e| e.to_string())?;
    line.push('\n');
    let _g = WRITE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut f = fs::OpenOptions::new()
        .create(true)
        .append(true)
        .open(path)
        .map_err(|e| e.to_string())?;
    f.write_all(line.as_bytes()).map_err(|e| e.to_string())
}

fn write_event(session: &Session, obj: Map<String, Value>) -> bool {
    match append_line(&session.dir.join("events.jsonl"), &Value::Object(obj)) {
        Ok(()) => true,
        Err(e) => {
            write_failed("events.jsonl", &e);
            false
        }
    }
}

/// A Mac-side event (`src: "mac"`). `payload` must be a JSON object (anything else is stored under `value`).
/// No-op without an active session.
pub fn event(root: &Path, name: &str, payload: Value) -> bool {
    let Some(session) = active(root) else {
        return false;
    };
    let mut obj = Map::new();
    obj.insert("src".into(), json!("mac"));
    obj.insert("t_ms".into(), json!(wall_ms() as u64));
    obj.insert("event".into(), json!(name));
    match payload {
        Value::Object(fields) => {
            for (k, v) in fields {
                if !matches!(k.as_str(), "src" | "t_ms" | "event") {
                    obj.insert(k, v);
                }
            }
        }
        Value::Null => {}
        other => {
            obj.insert("value".into(), other);
        }
    }
    write_event(&session, obj)
}

/// Phone / desktop-UI events arriving in a batch: stamps `src` and `mac_rx_ms`, keeps the sender's `t_ms`, drops events
/// whose `seq` was already accepted for this (session, src). Returns how many were written. The caller validates the shape.
pub fn ingest(root: &Path, session_id: &str, src: &str, events: &[Value]) -> Option<usize> {
    let session = active(root)?;
    if session.id != session_id {
        return None;
    }
    let rx = wall_ms() as u64;
    let key = format!("{}|{src}", session.id);
    let mut written = 0;
    for ev in events {
        let Some(map) = ev.as_object() else { continue };
        let seq = map.get("seq").and_then(Value::as_u64);
        if let Some(seq) = seq {
            let mut g = LAST_SEQ.lock().unwrap_or_else(|p| p.into_inner());
            let last = g
                .get_or_insert_with(HashMap::new)
                .entry(key.clone())
                .or_insert(0);
            if seq <= *last {
                continue;
            }
            *last = seq;
        }
        let mut obj = map.clone();
        obj.insert("src".into(), json!(src));
        obj.insert("mac_rx_ms".into(), json!(rx));
        if write_event(&session, obj) {
            written += 1;
        }
    }
    Some(written)
}

fn safe_name(name: &str) -> bool {
    !name.is_empty()
        && name.len() <= 120
        && !name.contains(['/', '\\'])
        && !name.starts_with('.')
        && !name.contains("..")
}

/// Saves audio bytes as `audio/<name>` of the active session. Returns the file name on success.
pub fn save_audio(root: &Path, name: &str, bytes: &[u8]) -> Option<String> {
    let session = active(root)?;
    if !safe_name(name) {
        write_failed("audio", &format!("unsafe file name {name:?}"));
        return None;
    }
    let dir = session.dir.join("audio");
    let result = fs::create_dir_all(&dir).and_then(|_| fs::write(dir.join(name), bytes));
    match result {
        Ok(()) => {
            #[cfg(target_os = "macos")]
            if let Err(e) = crate::recording_retention::register(root, &dir.join(name)) {
                write_failed("recording_origin", &e.to_string());
            }
            Some(name.to_string())
        },
        Err(e) => {
            write_failed("audio", &e.to_string());
            None
        }
    }
}

/// Copies an existing file (a phone upload in its original container) into the session's `audio/`.
pub fn save_audio_file(root: &Path, name: &str, from: &Path) -> Option<String> {
    active(root)?;
    match fs::read(from) {
        Ok(bytes) => save_audio(root, name, &bytes),
        Err(e) => {
            write_failed("audio", &format!("read {}: {e}", from.display()));
            None
        }
    }
}

/// `user-001.<ext>`, `user-002.<ext>`... in arrival order for the session.
pub fn next_user_name(ext: &str) -> String {
    let ext: String = ext
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(8)
        .collect();
    let ext = if ext.is_empty() {
        "bin".to_string()
    } else {
        ext.to_ascii_lowercase()
    };
    format!(
        "user-{:03}.{ext}",
        USER_SEQ.fetch_add(1, Ordering::SeqCst) + 1
    )
}

/// 16 kHz mono f32 samples as a 16-bit PCM WAV (desktop call segments).
pub fn wav_from_f32_mono(samples: &[f32], sample_rate: u32) -> Vec<u8> {
    let data_len = (samples.len() * 2) as u32;
    let mut out = Vec::with_capacity(44 + samples.len() * 2);
    out.extend_from_slice(b"RIFF");
    out.extend_from_slice(&(36 + data_len).to_le_bytes());
    out.extend_from_slice(b"WAVEfmt ");
    out.extend_from_slice(&16u32.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&1u16.to_le_bytes());
    out.extend_from_slice(&sample_rate.to_le_bytes());
    out.extend_from_slice(&(sample_rate * 2).to_le_bytes());
    out.extend_from_slice(&2u16.to_le_bytes());
    out.extend_from_slice(&16u16.to_le_bytes());
    out.extend_from_slice(b"data");
    out.extend_from_slice(&data_len.to_le_bytes());
    for s in samples {
        out.extend_from_slice(&((s.clamp(-1.0, 1.0) * 32767.0) as i16).to_le_bytes());
    }
    out
}

fn stamp() -> String {
    chrono::Local::now().format("%Y-%m-%d_%H-%M-%S").to_string()
}

/// Starts a session when `enabled` (the persisted preference, read by the caller). Ends a still-open earlier one,
/// prunes old sessions, creates the folder, `session.json`, the marker and the `call_start` event. `meta` is a JSON object
/// of descriptive fields (transport, device, thread, app_version, build...). Never fails the call: `None` on any problem.
pub fn begin(root: &Path, enabled: bool, meta: Value) -> Option<Session> {
    if !enabled {
        return None;
    }
    if active(root).is_some() {
        end(root, "superseded");
    }
    // Once review has been configured, never silently revert to destructive rotation.
    if matches!(root.join("recording-retention.json").try_exists(), Ok(false)) {
        prune(root, KEEP_SESSIONS - 1, MAX_TOTAL_BYTES);
    }
    WARNED.store(false, Ordering::SeqCst);
    USER_SEQ.store(0, Ordering::SeqCst);
    let short: String = uuid::Uuid::new_v4()
        .simple()
        .to_string()
        .chars()
        .take(6)
        .collect();
    let id = format!("{}_{short}", stamp());
    let dir = base_dir(root).join(&id);
    if let Err(e) = fs::create_dir_all(dir.join("audio")) {
        write_failed("create_dir", &e.to_string());
        return None;
    }
    let mut session_json = match meta.clone() {
        Value::Object(m) => m,
        _ => Map::new(),
    };
    session_json.insert("id".into(), json!(id));
    session_json.insert("started_ms".into(), json!(wall_ms() as u64));
    session_json.insert(
        "started_at".into(),
        json!(chrono::Local::now().to_rfc3339()),
    );
    if let Err(e) = write_json(&dir.join("session.json"), &Value::Object(session_json)) {
        write_failed("session.json", &e);
    }
    let marker = json!({"id": id, "started_ms": wall_ms() as u64});
    if let Err(e) = write_json(&marker_path(root), &marker) {
        write_failed("marker", &e);
        return None;
    }
    let session = Session { id, dir };
    set_cache(root, Some(session.clone()));
    event(root, "call_start", meta);
    Some(session)
}

fn write_json(path: &Path, value: &Value) -> Result<(), String> {
    let bytes = serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?;
    let tmp = path.with_extension(format!("tmp-{}", std::process::id()));
    fs::write(&tmp, bytes).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())
}

/// Merges fields into `session.json` (the model that answered, the TTS engine...). No-op without a session.
pub fn update_session(root: &Path, patch: Value) {
    let Some(session) = active(root) else { return };
    let path = session.dir.join("session.json");
    let _g = WRITE_LOCK.lock().unwrap_or_else(|p| p.into_inner());
    let mut current: Map<String, Value> = fs::read_to_string(&path)
        .ok()
        .and_then(|s| serde_json::from_str(&s).ok())
        .unwrap_or_default();
    if let Value::Object(p) = patch {
        for (k, v) in p {
            current.insert(k, v);
        }
    }
    if let Err(e) = write_json(&path, &Value::Object(current)) {
        write_failed("session.json", &e);
    }
}

/// Ends the active session: `call_stop`, end time in `session.json`, marker removed. Safe to call twice.
pub fn end(root: &Path, reason: &str) {
    if active(root).is_none() {
        return;
    }
    event(root, "call_stop", json!({ "reason": reason }));
    update_session(
        root,
        json!({"ended_ms": wall_ms() as u64, "ended_at": chrono::Local::now().to_rfc3339(), "end_reason": reason}),
    );
    let _ = fs::remove_file(marker_path(root));
    set_cache(root, None);
}

fn session_dirs(root: &Path) -> Vec<PathBuf> {
    let mut dirs: Vec<PathBuf> = fs::read_dir(base_dir(root))
        .map(|rd| {
            rd.flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect()
        })
        .unwrap_or_default();
    dirs.sort();
    dirs
}

fn dir_size(path: &Path) -> u64 {
    fs::read_dir(path)
        .map(|rd| {
            rd.flatten()
                .map(|e| match e.metadata() {
                    Ok(m) if m.is_dir() => dir_size(&e.path()),
                    Ok(m) => m.len(),
                    Err(_) => 0,
                })
                .sum()
        })
        .unwrap_or(0)
}

/// Removes the oldest session folders until at most `keep` remain and their total size is at most `max_bytes`
/// (the active session is never removed). Returns how many were removed. Names start with a timestamp, so name order is age order.
pub fn prune(root: &Path, keep: usize, max_bytes: u64) -> usize {
    let current = read_marker(root).map(|s| s.dir);
    let mut dirs: Vec<(PathBuf, u64)> = session_dirs(root)
        .into_iter()
        .map(|d| {
            let n = dir_size(&d);
            (d, n)
        })
        .collect();
    let mut total: u64 = dirs.iter().map(|(_, n)| n).sum();
    let mut removed = 0;
    let mut i = 0;
    while i < dirs.len() && (dirs.len() - i > keep || total > max_bytes) {
        let (dir, size) = &dirs[i];
        i += 1;
        if current.as_ref() == Some(dir) {
            continue;
        }
        match fs::remove_dir_all(dir) {
            Ok(()) => {
                total = total.saturating_sub(*size);
                removed += 1;
            }
            Err(e) => write_failed("prune", &e.to_string()),
        }
    }
    dirs.clear();
    removed
}

/// "Delete all recordings": every session folder except one that is recording right now. Returns how many were removed.
pub fn delete_all(root: &Path) -> Result<usize, String> {
    let current = read_marker(root).map(|s| s.dir);
    let mut removed = 0;
    for dir in session_dirs(root) {
        if current.as_ref() == Some(&dir) {
            continue;
        }
        fs::remove_dir_all(&dir).map_err(|e| format!("Could not delete {}: {e}", dir.display()))?;
        removed += 1;
    }
    Ok(removed)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn root(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "call-debug-test-{name}-{}-{}",
            std::process::id(),
            wall_ms()
        ));
        fs::create_dir_all(&p).unwrap();
        p
    }
    fn lines(s: &Session) -> Vec<Value> {
        fs::read_to_string(s.dir.join("events.jsonl"))
            .unwrap_or_default()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect()
    }

    #[test]
    fn off_creates_no_files_and_events_are_no_ops() {
        let r = root("off");
        assert!(begin(&r, false, json!({})).is_none());
        assert!(!event(&r, "x", json!({})));
        assert!(save_audio(&r, "user-001.wav", b"abc").is_none());
        assert!(!base_dir(&r).exists());
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn on_writes_session_events_and_audio() {
        let r = root("on");
        let s = begin(
            &r,
            true,
            json!({"transport":"lan","device":"iPhone","thread":"t1"}),
        )
        .unwrap();
        assert!(s.dir.join("session.json").is_file());
        assert!(event(
            &r,
            "segment_received",
            json!({"id":"a","bytes":3,"t_ms":1,"src":"phone"})
        ));
        assert_eq!(
            save_audio(&r, "user-001.wav", b"abc").as_deref(),
            Some("user-001.wav")
        );
        assert_eq!(fs::read(s.dir.join("audio/user-001.wav")).unwrap(), b"abc");
        // Reserved keys of a payload cannot override the envelope.
        let ev = lines(&s);
        assert_eq!(ev[0]["event"], "call_start");
        assert_eq!(ev[1]["event"], "segment_received");
        assert_eq!(ev[1]["src"], "mac");
        assert_ne!(ev[1]["t_ms"], 1);
        update_session(&r, json!({"model":"m1"}));
        end(&r, "stopped");
        let sj: Value =
            serde_json::from_str(&fs::read_to_string(s.dir.join("session.json")).unwrap()).unwrap();
        assert_eq!(sj["model"], "m1");
        assert_eq!(sj["transport"], "lan");
        assert_eq!(sj["end_reason"], "stopped");
        assert!(
            !event(&r, "late", json!({})),
            "no events after the call ended"
        );
        assert_eq!(lines(&s).last().unwrap()["event"], "call_stop");
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn ingest_stamps_src_and_rx_and_dedupes_retried_batches() {
        let r = root("ingest");
        let s = begin(&r, true, json!({})).unwrap();
        let batch = vec![
            json!({"t_ms":5,"seq":1,"event":"voice_send"}),
            json!({"t_ms":6,"seq":2,"event":"voice_chunk"}),
        ];
        assert_eq!(ingest(&r, &s.id, "phone", &batch), Some(2));
        assert_eq!(
            ingest(&r, &s.id, "phone", &batch),
            Some(0),
            "retry of an accepted batch adds nothing"
        );
        assert_eq!(ingest(&r, "other-session", "phone", &batch), None);
        let ev = lines(&s);
        let phone: Vec<_> = ev.iter().filter(|e| e["src"] == "phone").collect();
        assert_eq!(phone.len(), 2);
        assert_eq!(phone[0]["t_ms"], 5);
        assert!(phone[0]["mac_rx_ms"].as_u64().unwrap() > 0);
        end(&r, "x");
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn write_failure_never_propagates() {
        let r = root("fail");
        let s = begin(&r, true, json!({})).unwrap();
        // events.jsonl is a directory: every append fails, nothing panics, the call goes on.
        fs::remove_file(s.dir.join("events.jsonl")).unwrap();
        fs::create_dir(s.dir.join("events.jsonl")).unwrap();
        assert!(!event(&r, "a", json!({})));
        assert!(!event(&r, "b", json!({})));
        assert_eq!(
            ingest(&r, &s.id, "phone", &[json!({"seq":1,"t_ms":1,"event":"x"})]),
            Some(0)
        );
        fs::remove_dir_all(s.dir.join("audio")).unwrap();
        fs::write(s.dir.join("audio"), b"a file where a folder should be").unwrap();
        assert!(save_audio(&r, "user-001.wav", b"x").is_none());
        assert!(save_audio(&r, "../escape.wav", b"x").is_none());
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn prune_keeps_newest_sessions_and_respects_size() {
        let r = root("prune");
        let base = base_dir(&r);
        for i in 0..35 {
            let d = base.join(format!("2026-01-{:02}_00-00-00_{i:06}", i + 1));
            fs::create_dir_all(d.join("audio")).unwrap();
            fs::write(d.join("audio/a.wav"), vec![0u8; 1000]).unwrap();
        }
        assert_eq!(prune(&r, 29, u64::MAX), 6);
        let left = session_dirs(&r);
        assert_eq!(left.len(), 29);
        assert!(
            left[0]
                .file_name()
                .unwrap()
                .to_str()
                .unwrap()
                .starts_with("2026-01-07"),
            "oldest were removed"
        );
        // Size cap: 29 x 1000 bytes, allow 10_000 -> 10 newest remain.
        prune(&r, 29, 10_000);
        assert_eq!(session_dirs(&r).len(), 10);
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn begin_prunes_and_delete_all_spares_the_active_session() {
        let r = root("begin-prune");
        let base = base_dir(&r);
        for i in 0..40 {
            fs::create_dir_all(base.join(format!("2025-01-{:02}_00-00-00_{i:06}", (i % 28) + 1)))
                .unwrap();
        }
        let s = begin(&r, true, json!({})).unwrap();
        assert_eq!(session_dirs(&r).len(), KEEP_SESSIONS);
        assert!(s.dir.is_dir());
        let removed = delete_all(&r).unwrap();
        assert_eq!(removed, KEEP_SESSIONS - 1);
        assert!(s.dir.is_dir(), "a recording call is not deleted");
        end(&r, "x");
        assert_eq!(delete_all(&r).unwrap(), 1);
        let _ = fs::remove_dir_all(&r);
    }

    #[test]
    fn wav_has_a_valid_header() {
        let w = wav_from_f32_mono(&[0.0, 1.0, -1.0], 16_000);
        assert_eq!(&w[0..4], b"RIFF");
        assert_eq!(w.len(), 44 + 6);
        assert_eq!(i16::from_le_bytes([w[46], w[47]]), 32767);
        assert_eq!(next_user_name("M4A").ends_with(".m4a"), true);
    }
}
