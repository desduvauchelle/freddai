//! App-side glue for call debug recording (the storage itself is `freddai_core::call_debug`).
//!
//! Debug is the persisted voice preference `callDebug` (default off). A call starts a session through `begin_phone` /
//! `begin_desktop`, which return `None` (and touch nothing) when the preference is off. Every other function is a no-op
//! without a session, so the hooks in the transcription / TTS / call paths cost one cached lookup. Nothing in here can
//! fail a call: problems log `ev=call_debug.write_failed` once (in core) and the call carries on.

use freddai_core::call_debug as core;
use serde_json::{json, Value};
use std::{
    cell::RefCell,
    path::{Path, PathBuf},
    sync::Mutex,
};

/// Data dir of the process that started the session, so deep hooks (TTS, call worker) need no `root` argument.
static ROOT: Mutex<Option<PathBuf>> = Mutex::new(None);
/// Largest batch / event the `call_debug_events` operation accepts.
pub const MAX_EVENTS_PER_BATCH: usize = 500;
pub const MAX_EVENT_BYTES: usize = 64 * 1024;

thread_local! {
    static TRANSPORT: RefCell<&'static str> = const { RefCell::new("lan") };
}

/// Runs `f` with the companion transport ("lan" or "relay") visible to `begin_phone`.
pub fn with_transport<T>(transport: &'static str, f: impl FnOnce() -> T) -> T {
    let previous = TRANSPORT.with(|t| t.replace(transport));
    let out = f();
    TRANSPORT.with(|t| *t.borrow_mut() = previous);
    out
}

fn root() -> Option<PathBuf> {
    ROOT.lock().unwrap_or_else(|p| p.into_inner()).clone()
}
fn set_root(root: Option<&Path>) {
    *ROOT.lock().unwrap_or_else(|p| p.into_inner()) = root.map(Path::to_path_buf);
}

/// The persisted preference. A corrupt settings file counts as off (the settings screen shows that error itself).
pub fn enabled(root: &Path) -> bool {
    super::settings::load(root)
        .map(|s| s.call_debug)
        .unwrap_or(false)
}

fn meta(transport: &str, device: &str, thread: Option<&str>) -> Value {
    json!({
        "transport": transport,
        "device": device,
        "thread": thread,
        "app_version": env!("CARGO_PKG_VERSION"),
        "build": option_env!("FREDDAI_BUILD_SHA").unwrap_or(if cfg!(debug_assertions) { "debug-build" } else { "release-build" }),
        "tts_engine": Value::Null,
    })
}

/// A phone call starts (companion `call_prewarm`). Returns the session id when Debug is on.
pub fn begin_phone(root: &Path, device: &str, thread: Option<&str>) -> Option<String> {
    let transport = TRANSPORT.with(|t| *t.borrow());
    begin(root, meta(transport, device, thread))
}

/// A desktop call starts (`voice::call::start`).
pub fn begin_desktop(root: &Path) -> Option<String> {
    begin(root, meta("desktop", "this Mac", None))
}

fn begin(root: &Path, meta: Value) -> Option<String> {
    let session = core::begin(root, enabled(root), meta)?;
    set_root(Some(root));
    eprintln!("ev=call_debug.session_started id={}", session.id);
    Some(session.id)
}

/// Ends the session (call stop, or the phone's final batch). No-op without one.
pub fn end(reason: &str) {
    if let Some(root) = root() {
        core::end(&root, reason);
        eprintln!("ev=call_debug.session_ended reason={reason}");
    }
}

pub fn is_active() -> bool {
    root().is_some_and(|r| core::active(&r).is_some())
}

/// `{enabled, session}` for the desktop UI (`call_debug_state`).
pub fn state(root: &Path) -> Value {
    json!({"enabled": enabled(root), "session": core::active(root).map(|s| s.id)})
}

/// A Mac-side event of the active session.
pub fn event(name: &str, payload: Value) {
    if let Some(root) = root() {
        core::event(&root, name, payload);
    }
}

/// The phone's upload of one speech segment, exactly as received (original container), before decoding.
pub fn phone_segment(root: &Path, upload_id: &str, audio: &Path, bytes: u64) {
    if core::active(root).is_none() {
        return;
    }
    let ext = audio.extension().and_then(|e| e.to_str()).unwrap_or("m4a");
    let name = core::next_user_name(ext);
    let saved = core::save_audio_file(root, &name, audio);
    core::event(
        root,
        "segment_received",
        json!({"id": upload_id, "source": "phone", "file": saved.unwrap_or(name), "bytes": bytes}),
    );
}

/// The result of one gated phone transcription.
#[allow(clippy::too_many_arguments)]
pub fn phone_transcript(
    root: &Path,
    id: &str,
    text: &str,
    turn_score: Option<f32>,
    audio_ms: u64,
    decode_ms: u64,
    silero_ms: u64,
    parakeet_ms: u64,
    smart_turn_ms: u64,
    total_ms: u64,
) {
    // Silero rejection returns before Parakeet ever runs; an empty transcript after Parakeet ran is the transcript gate.
    let gate = if !text.is_empty() {
        "ok"
    } else if parakeet_ms == 0 {
        "not_voice"
    } else {
        "junk_transcript"
    };
    core::event(
        root,
        "transcript_ready",
        json!({
            "id": id, "source": "phone", "text": text, "empty": text.is_empty(), "gate_result": gate,
            "turn_score": turn_score, "audio_ms": audio_ms, "decode_ms": decode_ms, "silero_ms": silero_ms,
            "parakeet_ms": parakeet_ms, "smart_turn_ms": smart_turn_ms, "total_ms": total_ms,
        }),
    );
}

pub fn phone_transcript_failed(root: &Path, id: &str, error: &str) {
    core::event(
        root,
        "transcript_ready",
        json!({"id": id, "source": "phone", "text": "", "empty": true, "gate_result": "error", "error": error}),
    );
}

/// A desktop call segment (16 kHz mono samples) as the worker received it, including ones the gates reject.
pub fn desktop_segment(id: u64, samples: &[f32], duration_ms: u64, end_reason: &str) {
    let Some(root) = root() else { return };
    if core::active(&root).is_none() {
        return;
    }
    let name = core::next_user_name("wav");
    let wav = core::wav_from_f32_mono(samples, 16_000);
    let saved = core::save_audio(&root, &name, &wav);
    core::event(
        &root,
        "segment_received",
        json!({"id": id.to_string(), "source": "desktop", "file": saved.unwrap_or(name), "bytes": wav.len(), "audio_ms": duration_ms, "end_reason": end_reason}),
    );
}

/// One synthesized TTS chunk (any caller of the local TTS supervisor).
pub fn tts_synth(
    text: &str,
    reply: Option<&str>,
    seq: Option<u32>,
    wav: &[u8],
    audio_ms: u64,
    gen_ms: u64,
    queue_wait_ms: u64,
) {
    let Some(root) = root() else { return };
    if core::active(&root).is_none() {
        return;
    }
    let reply_part: String = reply
        .unwrap_or("x")
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
        .take(60)
        .collect();
    let name = format!(
        "reply-{reply_part}-{}.wav",
        seq.map(|s| s.to_string()).unwrap_or_else(|| "0".into())
    );
    let saved = core::save_audio(&root, &name, wav);
    core::update_session(&root, json!({"tts_engine": "local_tts"}));
    core::event(
        &root,
        "tts_synth",
        json!({
            "reply": reply, "seq": seq, "text": text, "queue_wait_ms": queue_wait_ms, "gen_ms": gen_ms, "audio_ms": audio_ms,
            "bytes": wav.len(), "file": saved.unwrap_or(name), "mac_done_ms": core::wall_ms() as u64,
        }),
    );
}

/// The Mac got a turn for the agent from a voice call (full prompt text).
pub fn turn_received(thread: &str, text: &str) {
    if let Some(root) = root() {
        core::update_session(&root, json!({"thread": thread}));
    }
    event("turn_received", json!({"thread": thread, "text": text}));
}

/// `call_debug_events` (phone companion op and desktop command): validates the batch, names the offending field in the
/// error, writes the events. `src` is "phone" or "desktop-ui". `{accepted, active}`; a batch for a session that is no
/// longer the active one is answered `active: false` (the sender stops recording).
pub fn ingest_batch(root: &Path, src: &str, input: &Value) -> Result<Value, String> {
    let obj = input
        .as_object()
        .ok_or("call_debug_events input must be an object")?;
    let session = obj
        .get("session")
        .and_then(Value::as_str)
        .filter(|s| !s.is_empty() && s.len() <= 120 && !s.contains(['/', '\\']))
        .ok_or("call_debug_events.session must be the debug session id returned by call_prewarm")?;
    let events = obj
        .get("events")
        .and_then(Value::as_array)
        .ok_or("call_debug_events.events must be an array of event objects")?;
    if events.len() > MAX_EVENTS_PER_BATCH {
        return Err(format!(
            "call_debug_events.events has {} entries (max {MAX_EVENTS_PER_BATCH})",
            events.len()
        ));
    }
    match obj.get("final") {
        None | Some(Value::Null) | Some(Value::Bool(_)) => {}
        Some(_) => return Err("call_debug_events.final must be true or false".into()),
    }
    for (i, ev) in events.iter().enumerate() {
        let e = ev
            .as_object()
            .ok_or_else(|| format!("call_debug_events.events[{i}] must be an object"))?;
        if !e
            .get("event")
            .and_then(Value::as_str)
            .is_some_and(|n| !n.is_empty() && n.len() <= 120)
        {
            return Err(format!(
                "call_debug_events.events[{i}].event must be a non-empty event name"
            ));
        }
        if !e.get("t_ms").is_some_and(Value::is_number) {
            return Err(format!(
                "call_debug_events.events[{i}].t_ms must be a number (epoch ms)"
            ));
        }
        if !matches!(e.get("seq"), None | Some(Value::Number(_))) {
            return Err(format!(
                "call_debug_events.events[{i}].seq must be a number"
            ));
        }
        if ev.to_string().len() > MAX_EVENT_BYTES {
            return Err(format!(
                "call_debug_events.events[{i}] is larger than {MAX_EVENT_BYTES} bytes"
            ));
        }
    }
    let accepted = core::ingest(root, session, src, events);
    if obj.get("final").and_then(Value::as_bool).unwrap_or(false)
        && accepted.is_some()
        && src == "phone"
    {
        core::end(root, "phone_final_batch");
    }
    Ok(
        json!({"accepted": accepted.unwrap_or(0), "active": accepted.is_some() && !(obj.get("final").and_then(Value::as_bool).unwrap_or(false))}),
    )
}

/// `call_debug_set` (phone companion op): the phone's in-call Debug toggle. Input `{enabled: bool, thread?: string<=200}`.
/// On: persists `callDebug=true` and starts a session for the current call unless one is already active (then that id is
/// returned). Off: persists `callDebug=false` and ends the active session now. Returns `{debug, debugSession}`.
pub fn set_from_phone(root: &Path, device: &str, input: &Value) -> Result<Value, String> {
    let result = set_inner(root, device, input);
    if let Err(e) = &result {
        eprintln!("ev=call_debug.set_failed reason={e}");
    }
    result
}

fn set_inner(root: &Path, device: &str, input: &Value) -> Result<Value, String> {
    let obj = input
        .as_object()
        .ok_or("call_debug_set input must be an object")?;
    let enabled = obj
        .get("enabled")
        .and_then(Value::as_bool)
        .ok_or("call_debug_set.enabled must be true or false")?;
    let thread = match obj.get("thread") {
        None | Some(Value::Null) => None,
        Some(Value::String(t)) if t.len() <= 200 => Some(t.as_str()),
        Some(_) => {
            return Err(
                "call_debug_set.thread must be a thread id of at most 200 characters".into(),
            )
        }
    };
    super::settings::modify(root, |s| {
        s.call_debug = enabled;
        Ok(())
    })
    .map_err(|e| format!("call_debug_set could not save the Debug preference: {e}"))?;
    let session = if enabled {
        match core::active(root) {
            Some(existing) => {
                set_root(Some(root));
                Some(existing.id)
            }
            None => {
                let started = begin_phone(root, device, thread);
                if started.is_none() {
                    return Err("call_debug_set could not start a debug session (see ev=call_debug.write_failed)".into());
                }
                started
            }
        }
    } else {
        if core::active(root).is_some() {
            set_root(Some(root));
            end("phone_toggle_off");
        }
        None
    };
    eprintln!(
        "ev=call_debug.set enabled={enabled} session={}",
        session.as_deref().unwrap_or("-")
    );
    Ok(json!({"debug": enabled, "debugSession": session}))
}

/// Folder of all sessions (created when missing) for "Open debug folder".
pub fn folder(root: &Path) -> Result<PathBuf, String> {
    let dir = core::base_dir(root);
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Could not create {}: {e}", dir.display()))?;
    Ok(dir)
}

pub fn delete_all(root: &Path) -> Result<Value, String> {
    core::delete_all(root).map(|n| json!({"deleted": n}))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `ROOT` is process-wide: tests that start sessions run one at a time.
    static SERIAL: Mutex<()> = Mutex::new(());
    fn data_dir(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "call-debug-app-{name}-{}-{}",
            std::process::id(),
            core::wall_ms()
        ));
        std::fs::create_dir_all(&p).unwrap();
        p
    }
    fn turn_on(root: &Path) {
        let mut s = super::super::settings::VoiceSettings::default();
        s.call_debug = true;
        super::super::settings::save(root, &s).unwrap();
    }

    #[test]
    fn off_by_default_writes_nothing() {
        let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        let r = data_dir("off");
        assert!(begin_phone(&r, "iPhone", Some("t")).is_none());
        phone_segment(&r, "u1", Path::new("/nonexistent.m4a"), 1);
        tts_synth("hi", Some("r"), Some(1), b"x", 1, 1, 0);
        assert!(!core::base_dir(&r).exists());
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn phone_flow_saves_audio_and_events() {
        let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        let r = data_dir("phone");
        turn_on(&r);
        let id = with_transport("relay", || begin_phone(&r, "Denis iPhone", Some("th1"))).unwrap();
        let up = r.join("audio.m4a");
        std::fs::write(&up, b"RIFFxxxx").unwrap();
        phone_segment(&r, "abc12345", &up, 8);
        phone_transcript(
            &r,
            "abc12345",
            "hello",
            Some(0.9),
            1200,
            5,
            10,
            200,
            30,
            260,
        );
        phone_transcript(&r, "def", "", None, 500, 5, 10, 0, 0, 20);
        tts_synth(
            "Hi there.",
            Some("call-1"),
            Some(2),
            b"WAVDATA",
            900,
            400,
            0,
        );
        let dir = core::base_dir(&r).join(&id);
        // `ROOT` is process-wide, so other tests' hooks (call worker, TTS) may add their own events: look only at ours.
        let mut events: Vec<Value> = std::fs::read_to_string(dir.join("events.jsonl"))
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str(l).unwrap())
            .collect();
        events.retain(|e| {
            e["source"] != "desktop" && !(e["event"] == "tts_synth" && e["reply"] != "call-1")
        });
        let names: Vec<&str> = events
            .iter()
            .map(|e| e["event"].as_str().unwrap())
            .collect();
        assert_eq!(
            names,
            [
                "call_start",
                "segment_received",
                "transcript_ready",
                "transcript_ready",
                "tts_synth"
            ]
        );
        assert_eq!(events[0]["transport"], "relay");
        assert_eq!(events[3]["gate_result"], "not_voice");
        let file = events[1]["file"].as_str().unwrap();
        assert!(
            file.starts_with("user-") && file.ends_with(".m4a"),
            "{file}"
        );
        assert!(dir.join("audio").join(file).is_file());
        assert!(dir.join("audio/reply-call-1-2.wav").is_file());
        end("test");
        assert!(!is_active());
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn ingest_batch_validates_and_names_the_bad_field() {
        let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        let r = data_dir("ingest");
        turn_on(&r);
        let id = begin_desktop(&r).unwrap();
        let ok = json!({"session": id, "events": [{"t_ms": 1, "seq": 1, "event": "voice_send"}], "final": false});
        assert_eq!(
            ingest_batch(&r, "phone", &ok).unwrap(),
            json!({"accepted": 1, "active": true})
        );
        for (bad, field) in [
            (json!([]), "input"),
            (json!({"events": []}), "session"),
            (json!({"session": id}), "events"),
            (json!({"session": id, "events": [1]}), "events[0]"),
            (
                json!({"session": id, "events": [{"t_ms": 1}]}),
                "events[0].event",
            ),
            (
                json!({"session": id, "events": [{"event": "x"}]}),
                "events[0].t_ms",
            ),
            (
                json!({"session": id, "events": [{"event": "x", "t_ms": 1, "seq": "a"}]}),
                "events[0].seq",
            ),
            (
                json!({"session": id, "events": [], "final": "yes"}),
                "final",
            ),
        ] {
            let e = ingest_batch(&r, "phone", &bad).unwrap_err();
            assert!(
                e.starts_with("call_debug_events") && e.contains(field),
                "{e} should name {field}"
            );
        }
        let stale = json!({"session": "old-session", "events": [{"t_ms": 1, "event": "x"}]});
        assert_eq!(
            ingest_batch(&r, "phone", &stale).unwrap(),
            json!({"accepted": 0, "active": false})
        );
        let fin = json!({"session": id, "events": [], "final": true});
        assert_eq!(ingest_batch(&r, "phone", &fin).unwrap()["active"], false);
        assert!(
            core::active(&r).is_none(),
            "the phone's final batch ends the session"
        );
        let _ = std::fs::remove_dir_all(&r);
    }

    #[test]
    fn set_from_phone_validates_and_toggles_mid_call() {
        let _serial = SERIAL.lock().unwrap_or_else(|p| p.into_inner());
        let r = data_dir("set");
        for (bad, msg) in [
            (json!([]), "call_debug_set input must be an object"),
            (json!({}), "call_debug_set.enabled must be true or false"),
            (
                json!({"enabled": "yes"}),
                "call_debug_set.enabled must be true or false",
            ),
            (
                json!({"enabled": true, "thread": 5}),
                "call_debug_set.thread",
            ),
        ] {
            let e = set_from_phone(&r, "iPhone", &bad).unwrap_err();
            assert!(e.contains(msg), "{e}");
        }
        assert!(!enabled(&r) && !core::base_dir(&r).exists());
        // ON mid-call
        let on = with_transport("relay", || {
            set_from_phone(&r, "iPhone", &json!({"enabled": true, "thread": "t1"}))
        })
        .unwrap();
        assert_eq!(on["debug"], true);
        let id = on["debugSession"].as_str().unwrap().to_string();
        assert!(enabled(&r));
        let dir = core::base_dir(&r).join(&id);
        assert!(dir.is_dir());
        let up = r.join("audio.m4a");
        std::fs::write(&up, b"RIFFxxxx").unwrap();
        phone_segment(&r, "seg1", &up, 8);
        tts_synth("Hi.", Some("set-1"), Some(1), b"WAV", 10, 1, 0);
        assert!(std::fs::read_dir(dir.join("audio"))
            .unwrap()
            .flatten()
            .any(|e| e.file_name().to_string_lossy().starts_with("user-")));
        assert!(dir.join("audio/reply-set-1-1.wav").is_file());
        // ON twice: same session, no second folder
        let again = set_from_phone(&r, "iPhone", &json!({"enabled": true})).unwrap();
        assert_eq!(again["debugSession"], json!(id));
        assert_eq!(
            std::fs::read_dir(core::base_dir(&r))
                .unwrap()
                .flatten()
                .filter(|e| e.path().is_dir())
                .count(),
            1
        );
        // OFF: ended, persisted, later batches ignored quietly
        let off = set_from_phone(&r, "iPhone", &json!({"enabled": false})).unwrap();
        assert_eq!(off, json!({"debug": false, "debugSession": null}));
        assert!(!enabled(&r));
        assert!(core::active(&r).is_none());
        let meta: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("session.json")).unwrap())
                .unwrap();
        assert!(meta["ended_ms"].as_u64().is_some(), "{meta}");
        assert_eq!(meta["end_reason"], "phone_toggle_off");
        let late = json!({"session": id, "events": [{"t_ms": 1, "seq": 99, "event": "x"}]});
        assert_eq!(
            ingest_batch(&r, "phone", &late).unwrap(),
            json!({"accepted": 0, "active": false})
        );
        phone_segment(&r, "seg2", &up, 8);
        assert_eq!(
            std::fs::read_dir(dir.join("audio"))
                .unwrap()
                .flatten()
                .filter(|e| e.file_name().to_string_lossy().starts_with("user-"))
                .count(),
            1
        );
        // OFF with nothing active is fine
        assert_eq!(
            set_from_phone(&r, "iPhone", &json!({"enabled": false})).unwrap()["debug"],
            false
        );
        let _ = std::fs::remove_dir_all(&r);
    }
}
