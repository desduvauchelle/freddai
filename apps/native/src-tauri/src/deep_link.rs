//! OS-level `freddai://thread/<uuid>` deep links (macOS and iOS).
//!
//! Every URL from outside the app (Safari/Chrome, `open freddai://...`, a link in the in-app Preview web
//! view) is untrusted input and enters through [`handle`], the one place that parses it. A valid link is
//! queued as a thread id and the UI is pinged; the UI drains the queue with `deep_link_take` once it is
//! ready (cold start included: the queue outlives the window). An invalid link is logged as the named event
//! `deep_link.rejected` and queued as a rejection so the UI can tell the user. The URL text is never
//! interpolated into a command, path or HTML: only the validated, lowercased UUID leaves this module.
use serde::Serialize;
use std::{
    collections::VecDeque,
    sync::{Mutex, OnceLock},
};

/// Why a URL was refused. `code()` is the stable name used in logs and the UI event.
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub enum Reject {
    Empty,
    TooLong,
    WrongScheme,
    WrongHost,
    MissingThreadId,
    BadThreadId,
    ExtraPath,
    HasQuery,
    HasFragment,
}

impl Reject {
    pub fn code(self) -> &'static str {
        match self {
            Reject::Empty => "empty",
            Reject::TooLong => "too_long",
            Reject::WrongScheme => "wrong_scheme",
            Reject::WrongHost => "wrong_host",
            Reject::MissingThreadId => "missing_thread_id",
            Reject::BadThreadId => "bad_thread_id",
            Reject::ExtraPath => "extra_path",
            Reject::HasQuery => "has_query",
            Reject::HasFragment => "has_fragment",
        }
    }
}

const MAX_URL_LEN: usize = 200;
const SCHEME_PREFIX: &str = "freddai://";

/// Accepts only `freddai://thread/<uuid>` (scheme and host case-insensitive, one optional trailing slash)
/// and returns the lowercased UUID. Queries and fragments are rejected, not ignored, so a link that
/// carries extra intent is never half-honoured. No percent-decoding happens: a `%` fails the UUID check.
pub fn parse_thread_link(raw: &str) -> Result<String, Reject> {
    if raw.is_empty() {
        return Err(Reject::Empty);
    }
    if raw.len() > MAX_URL_LEN {
        return Err(Reject::TooLong);
    }
    let prefix = raw.get(..SCHEME_PREFIX.len()).ok_or(Reject::WrongScheme)?;
    if !prefix.eq_ignore_ascii_case(SCHEME_PREFIX) {
        return Err(Reject::WrongScheme);
    }
    let rest = &raw[SCHEME_PREFIX.len()..];
    if rest.contains('#') {
        return Err(Reject::HasFragment);
    }
    if rest.contains('?') {
        return Err(Reject::HasQuery);
    }
    let mut parts = rest.split('/');
    let host = parts.next().unwrap_or("");
    if !host.eq_ignore_ascii_case("thread") {
        return Err(Reject::WrongHost);
    }
    let id = parts
        .next()
        .filter(|id| !id.is_empty())
        .ok_or(Reject::MissingThreadId)?;
    // One optional trailing slash: `thread/<id>/` leaves exactly one empty tail segment.
    match (parts.next(), parts.next()) {
        (None, _) | (Some(""), None) => {}
        _ => return Err(Reject::ExtraPath),
    }
    if !is_uuid(id) {
        return Err(Reject::BadThreadId);
    }
    Ok(id.to_ascii_lowercase())
}

/// 8-4-4-4-12 hex digits, either case.
fn is_uuid(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() == 36
        && b.iter().enumerate().all(|(i, c)| {
            if matches!(i, 8 | 13 | 18 | 23) {
                *c == b'-'
            } else {
                c.is_ascii_hexdigit()
            }
        })
}

/// One queued outcome for the UI.
#[derive(Serialize, Debug, PartialEq, Eq, Clone)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Delivery {
    Thread { id: String },
    Rejected { reason: String },
}

const QUEUE_LIMIT: usize = 16;
fn queue() -> &'static Mutex<VecDeque<Delivery>> {
    static Q: OnceLock<Mutex<VecDeque<Delivery>>> = OnceLock::new();
    Q.get_or_init(Default::default)
}

fn log(event: &str, detail: serde_json::Value) {
    eprintln!("{}", serde_json::json!({"event": event, "detail": detail}));
}

/// The untrusted text for a log line: truncated on a char boundary; serde_json escapes control characters.
fn loggable(raw: &str) -> String {
    raw.chars().take(120).collect()
}

fn push(delivery: Delivery) {
    let mut q = queue().lock().unwrap_or_else(|e| e.into_inner());
    if q.len() >= QUEUE_LIMIT {
        q.pop_front();
        log(
            "deep_link.queue_overflow",
            serde_json::json!({"limit": QUEUE_LIMIT}),
        );
    }
    q.push_back(delivery);
}

/// Parses and queues one URL from any source, then wakes the UI. Never fails silently.
pub fn handle(app: &tauri::AppHandle, raw: &str) {
    use tauri::Emitter;
    log(
        "deep_link.received",
        serde_json::json!({"url": loggable(raw), "len": raw.len()}),
    );
    match parse_thread_link(raw) {
        Ok(id) => {
            log("deep_link.queued", serde_json::json!({"thread": id}));
            push(Delivery::Thread { id });
        }
        Err(reason) => {
            log(
                "deep_link.rejected",
                serde_json::json!({"reason": reason.code(), "url": loggable(raw)}),
            );
            push(Delivery::Rejected {
                reason: reason.code().into(),
            });
        }
    }
    #[cfg(target_os = "macos")]
    if let Err(e) = show_main_window(app) {
        log("deep_link.focus_failed", serde_json::json!({"error": e}));
    }
    // Only the main window consumes links; if it does not exist yet (cold start) the queue is drained on mount.
    if let Err(e) = app.emit_to("main", "deep-link", ()) {
        log(
            "deep_link.notify_failed",
            serde_json::json!({"error": e.to_string()}),
        );
    }
}

#[cfg(target_os = "macos")]
fn show_main_window(app: &tauri::AppHandle) -> Result<(), String> {
    use tauri::Manager;
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    window.unminimize().map_err(|e| e.to_string())?;
    window.show().map_err(|e| e.to_string())?;
    window.set_focus().map_err(|e| e.to_string())
}

/// Routes `RunEvent::Opened` URLs (macOS Apple Event / iOS `application:openURL:`).
pub fn on_opened(app: &tauri::AppHandle, urls: &[tauri::Url]) {
    for url in urls {
        handle(app, url.as_str());
    }
}

/// Drains everything queued so far. The UI calls this after registering its `deep-link` listener.
#[tauri::command]
pub fn deep_link_take() -> Vec<Delivery> {
    let drained: Vec<Delivery> = queue()
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .drain(..)
        .collect();
    if !drained.is_empty() {
        log(
            "deep_link.delivered",
            serde_json::json!({"count": drained.len()}),
        );
    }
    drained
}

#[cfg(test)]
mod tests {
    use super::*;
    const ID: &str = "3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b";

    #[test]
    fn accepts_a_valid_link_and_its_variants() {
        assert_eq!(
            parse_thread_link(&format!("freddai://thread/{ID}")).as_deref(),
            Ok(ID)
        );
        assert_eq!(
            parse_thread_link(&format!("freddai://thread/{ID}/")).as_deref(),
            Ok(ID)
        );
        assert_eq!(
            parse_thread_link(&format!("FREDDAI://Thread/{ID}")).as_deref(),
            Ok(ID)
        );
        // An uppercase id is accepted and normalised to the lowercase form the host stores.
        assert_eq!(
            parse_thread_link(&format!("freddai://thread/{}", ID.to_uppercase())).as_deref(),
            Ok(ID)
        );
    }

    #[test]
    fn rejects_everything_else_with_a_named_reason() {
        let cases: &[(&str, Reject)] = &[
            ("", Reject::Empty),
            (
                "https://thread/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b",
                Reject::WrongScheme,
            ),
            (
                "freddai:/thread/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b",
                Reject::WrongScheme,
            ),
            ("fred", Reject::WrongScheme),
            // Board links (and the legacy freddai://page/ form) are not thread links: this router only opens threads.
            (
                "freddai://board/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b",
                Reject::WrongHost,
            ),
            (
                "freddai://page/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b",
                Reject::WrongHost,
            ),
            ("freddai://", Reject::WrongHost),
            ("freddai://thread", Reject::MissingThreadId),
            ("freddai://thread/", Reject::MissingThreadId),
            ("freddai://thread//", Reject::MissingThreadId),
            ("freddai://thread/abc", Reject::BadThreadId),
            (
                "freddai://thread/3f2b8c1e9a4d4e6f8b7a1c2d3e4f5a6b",
                Reject::BadThreadId,
            ),
            (
                "freddai://thread/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6g",
                Reject::BadThreadId,
            ),
            (
                "freddai://thread/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b%20",
                Reject::BadThreadId,
            ),
            ("freddai://thread/..%2f..", Reject::BadThreadId),
            (
                "freddai://thread/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b/extra",
                Reject::ExtraPath,
            ),
            (
                "freddai://thread/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b//",
                Reject::ExtraPath,
            ),
            (
                "freddai://thread/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b?x=1",
                Reject::HasQuery,
            ),
            (
                "freddai://thread/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b#frag",
                Reject::HasFragment,
            ),
            (
                " freddai://thread/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b",
                Reject::WrongScheme,
            ),
            (
                "freddai://thread/3f2b8c1e-9a4d-4e6f-8b7a-1c2d3e4f5a6b\n",
                Reject::BadThreadId,
            ),
            ("freddaé://thread/x", Reject::WrongScheme),
        ];
        for (raw, want) in cases {
            assert_eq!(parse_thread_link(raw), Err(*want), "{raw:?}");
        }
        assert_eq!(
            parse_thread_link(&format!("freddai://thread/{}", "a".repeat(300))),
            Err(Reject::TooLong)
        );
    }

    #[test]
    fn queue_holds_links_until_taken_then_empties() {
        // Cold start: links arrive before any UI exists; the UI drains them once, in order.
        // (Serialised with the other queue test through this single test body.)
        let _ = deep_link_take();
        push(Delivery::Thread { id: ID.into() });
        push(Delivery::Rejected {
            reason: "wrong_host".into(),
        });
        let first = deep_link_take();
        assert_eq!(
            first,
            vec![
                Delivery::Thread { id: ID.into() },
                Delivery::Rejected {
                    reason: "wrong_host".into()
                }
            ]
        );
        assert!(deep_link_take().is_empty());
        for _ in 0..QUEUE_LIMIT + 3 {
            push(Delivery::Thread { id: ID.into() });
        }
        assert_eq!(deep_link_take().len(), QUEUE_LIMIT);
        assert_eq!(
            serde_json::to_value(Delivery::Thread { id: ID.into() }).unwrap(),
            serde_json::json!({"kind": "thread", "id": ID})
        );
        assert_eq!(
            serde_json::to_value(Delivery::Rejected { reason: "x".into() }).unwrap(),
            serde_json::json!({"kind": "rejected", "reason": "x"})
        );
    }
}
