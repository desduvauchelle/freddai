//! Thin live view of one thread for a phone call: the last user message, the assistant text since it, the turn
//! status and a change cursor. The phone's call controller speaks the reply from this instead of waiting for a
//! full snapshot. `wait` holds the request inside the host until the cursor moves (or the budget runs out).
use crate::runtime::Session;
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    sync::Mutex,
    time::{Duration, Instant},
};

/// Longest a request may be held.
pub const MAX_WAIT_MS: u64 = 15_000;
/// Backstop for first text and coalescing interval for subsequent deltas.
pub const SLICE_MS: u64 = 40;

fn epoch_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `{thread, status, turn, error, updated, user, assistants, assistant, cursor}` for a loaded session.
/// `turn` is `running` (starting/running/waiting), `error` (failed) or `finished`. `assistants` are the non-empty
/// assistant messages after the last user message, oldest first; `assistant` is the latest of them.
pub fn view(session: &Session) -> Value {
    let last_user = session.messages.iter().rposition(|m| m.role == "user");
    let tail = &session.messages[last_user.map_or(0, |i| i + 1)..];
    let assistants: Vec<Value> = tail
        .iter()
        .filter(|m| m.role == "assistant" && !m.text.trim().is_empty())
        .map(|m| json!({"id": m.id, "text": m.text.as_str()}))
        .collect();
    let user = last_user.map(|i| {
        let m = &session.messages[i];
        json!({"id": m.id, "text": m.text.as_str()})
    });
    let turn = match session.status.as_str() {
        "starting" | "running" | "waiting" => "running",
        "failed" => "error",
        _ => "finished",
    };
    let marks: Vec<String> = assistants
        .iter()
        .map(|a| {
            format!(
                "{}:{}",
                a["id"].as_str().unwrap_or(""),
                a["text"].as_str().map_or(0, str::len)
            )
        })
        .collect();
    let cursor = format!(
        "{}|{}|{}|{}|{}",
        session.updated,
        session.status,
        user.as_ref().and_then(|u| u["id"].as_str()).unwrap_or(""),
        session.error.as_ref().map_or(0, String::len),
        marks.join(",")
    );
    json!({
        "thread": session.id, "status": session.status, "turn": turn, "error": session.error,
        "updated": session.updated, "user": user,
        "assistant": assistants.last().cloned().unwrap_or(Value::Null),
        "assistants": assistants, "cursor": cursor,
    })
}

/// When each of a thread's assistant messages first had text, as this host observed it (epoch ms, Mac clock).
/// Stamps `firstTextAtMs` onto every entry of `state["assistants"]` and returns the latest one's time.
fn stamp_first_text(thread: &str, state: &mut Value) -> Option<u64> {
    static SEEN: Mutex<Option<HashMap<String, HashMap<String, u64>>>> = Mutex::new(None);
    let mut guard = SEEN.lock().unwrap_or_else(|e| e.into_inner());
    let map = guard.get_or_insert_with(HashMap::new);
    if map.len() > 256 && !map.contains_key(thread) {
        map.clear();
    }
    let known = map.entry(thread.to_string()).or_default();
    let ids: Vec<String> = state["assistants"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|m| m["id"].as_str().map(String::from))
                .collect()
        })
        .unwrap_or_default();
    let now = epoch_ms();
    let mut latest = None;
    for id in &ids {
        let at = *known.entry(id.clone()).or_insert_with(|| {
            crate::timing::log(
                "host",
                format_args!(
                    "ev=thread_reply.first_text thread={thread} message={id} mac_ms={now}"
                ),
            );
            now
        });
        latest = Some(at);
    }
    known.retain(|id, _| ids.contains(id));
    if let Some(list) = state["assistants"].as_array_mut() {
        for m in list {
            let at = m["id"].as_str().and_then(|id| known.get(id)).copied();
            m["firstTextAtMs"] = json!(at);
        }
    }
    latest
}

/// Reads the thread with `fetch` until its cursor differs from `cursor` or `wait_ms` (clamped to `MAX_WAIT_MS`)
/// passes, parking up to `slice` between reads. Adds `held` (the request was parked at least once), `waitedMs`,
/// `changed`, `firstTextAtMs` (Mac clock) and `macNowMs`. A `fetch` error ends the wait and is returned as is.
pub fn wait(
    thread: &str,
    cursor: Option<&str>,
    wait_ms: u64,
    slice: Duration,
    mut fetch: impl FnMut() -> Result<(u64, Value), String>,
    mut park: impl FnMut(u64, Duration),
    stop: impl Fn() -> bool,
) -> Result<Value, String> {
    let started = Instant::now();
    let budget = Duration::from_millis(wait_ms.min(MAX_WAIT_MS));
    let mut held = false;
    loop {
        let (revision, mut state) = fetch()?;
        let changed = cursor != state["cursor"].as_str();
        if changed || started.elapsed() >= budget || stop() {
            state["changed"] = json!(changed);
            state["held"] = json!(held);
            state["waitedMs"] = json!(started.elapsed().as_millis() as u64);
            let first = stamp_first_text(thread, &mut state);
            state["firstTextAtMs"] = json!(first);
            state["macNowMs"] = json!(epoch_ms());
            return Ok(state);
        }
        held = true;
        let delay = slice.min(budget.saturating_sub(started.elapsed()));
        // Keep coalescing the rest of a streaming reply. Wake early only while awaiting
        // the first content, including when the opening speech tag arrived on its own.
        let text = state["assistant"]["text"].as_str().unwrap_or("").trim();
        if "<spoken>".starts_with(text) {
            park(revision, delay);
        } else {
            std::thread::sleep(delay);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering};

    fn session(status: &str, assistant: &str) -> Session {
        serde_json::from_value(json!({"id":"t1","project":"p","account":"a","title":"T","status":status,"updated":5,"pending":null,"error":null,
            "messages":[{"id":"u0","role":"user","text":"old"},{"id":"a0","role":"assistant","text":"old reply"},
                {"id":"u1","role":"user","text":"hello"},{"id":"tool1","role":"tool","text":"{}"},{"id":"a1","role":"assistant","text":assistant}]})).unwrap()
    }

    #[test]
    fn view_reports_the_tail_since_the_last_user_message() {
        let v = view(&session("running", "Hi th"));
        assert_eq!(v["turn"], "running");
        assert_eq!(v["user"]["id"], "u1");
        assert_eq!(v["assistant"], json!({"id":"a1","text":"Hi th"}));
        assert_eq!(v["assistants"].as_array().unwrap().len(), 1);
        let empty = view(&session("running", " "));
        assert_eq!(
            empty["assistant"],
            Value::Null,
            "an empty assistant message is not text yet"
        );
        assert_eq!(view(&session("failed", "x"))["turn"], "error");
        assert_eq!(view(&session("done", "x"))["turn"], "finished");
        assert_ne!(
            view(&session("running", "Hi"))["cursor"],
            view(&session("running", "Hi th"))["cursor"]
        );
        assert_ne!(
            view(&session("running", "Hi"))["cursor"],
            view(&session("done", "Hi"))["cursor"]
        );
    }

    #[test]
    fn a_change_wakes_the_held_request() {
        let reads = AtomicU32::new(0);
        let first = view(&session("running", "Hi"))["cursor"]
            .as_str()
            .unwrap()
            .to_string();
        let started = Instant::now();
        let out = wait(
            "wake-thread",
            Some(&first),
            10_000,
            Duration::from_millis(5),
            || {
                // The third read sees streamed text.
                Ok((0, view(&session(
                    "running",
                    if reads.fetch_add(1, Ordering::SeqCst) < 2 {
                        "Hi"
                    } else {
                        "Hi there"
                    },
                ))))
            },
            |_, d| std::thread::sleep(d),
            || false,
        )
        .unwrap();
        assert!(
            started.elapsed() < Duration::from_secs(2),
            "woke on change, not on timeout"
        );
        assert_eq!(out["changed"], true);
        assert_eq!(out["held"], true);
        assert_eq!(out["assistant"]["text"], "Hi there");
        assert!(out["firstTextAtMs"].as_u64().unwrap() > 0);
        assert!(out["macNowMs"].as_u64().unwrap() > 0);
        assert_eq!(out["assistants"][0]["firstTextAtMs"], out["firstTextAtMs"]);
    }

    #[test]
    fn the_payload_holds_only_assistant_text_after_the_last_user_message() {
        let v = view(&session("running", "Hi"));
        let texts: Vec<&str> = v["assistants"]
            .as_array()
            .unwrap()
            .iter()
            .filter_map(|a| a["text"].as_str())
            .collect();
        assert_eq!(
            texts,
            vec!["Hi"],
            "the earlier turn's 'old reply' is not in the payload"
        );
        assert!(!v.to_string().contains("old reply"));
    }

    #[test]
    fn an_unchanged_thread_returns_after_the_wait_budget() {
        let cursor = view(&session("running", "Hi"))["cursor"]
            .as_str()
            .unwrap()
            .to_string();
        let started = Instant::now();
        let out = wait(
            "timeout-thread",
            Some(&cursor),
            60,
            Duration::from_millis(10),
            || Ok((0, view(&session("running", "Hi")))),
            |_, d| std::thread::sleep(d),
            || false,
        )
        .unwrap();
        assert!(
            started.elapsed() >= Duration::from_millis(60)
                && started.elapsed() < Duration::from_secs(2)
        );
        assert_eq!(out["changed"], false);
        assert_eq!(out["held"], true);
        // No wait budget and a stale cursor answer at once.
        let at_once = wait(
            "timeout-thread",
            None,
            0,
            Duration::from_millis(10),
            || Ok((0, view(&session("running", "Hi")))),
            |_, d| std::thread::sleep(d),
            || false,
        )
        .unwrap();
        assert_eq!(at_once["held"], false);
        assert_eq!(at_once["changed"], true);
    }

    #[test]
    fn before_first_content_recheck_the_cursor_on_wake_even_for_unrelated_changes() {
        let first = view(&session("running", "<spoken>"));
        let reads = AtomicU32::new(0);
        let mut parked = vec![];
        let out = wait("tag", first["cursor"].as_str(), 1000, Duration::from_millis(40),
            || {
                let n = reads.fetch_add(1, Ordering::SeqCst);
                Ok((n as u64, if n < 2 { first.clone() } else { view(&session("running", "<spoken>Hi")) }))
            },
            |rev, _| parked.push(rev), || false).unwrap();
        assert_eq!(parked, [0, 1]);
        assert_eq!(out["assistant"]["text"], "<spoken>Hi");
    }

    #[test]
    fn an_unknown_thread_names_the_field() {
        let root = std::env::temp_dir().join(format!(
            "freddai-thread-reply-{}",
            uuid::Uuid::new_v4().simple()
        ));
        let rt = crate::runtime::Runtime::open(root).unwrap();
        let e = rt.thread_reply_state("nope").unwrap_err();
        assert!(
            e.contains("thread_reply.thread") && e.contains("unknown thread") && e.contains("nope"),
            "{e}"
        );
    }
}
