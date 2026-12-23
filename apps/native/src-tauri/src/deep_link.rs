//! OS-level `freddai://thread/<uuid>` and `freddai://board/<id>` deep links (macOS and iOS).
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
    MissingBoardId,
    BadBoardId,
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
            Reject::MissingBoardId => "missing_board_id",
            Reject::BadBoardId => "bad_board_id",
            Reject::ExtraPath => "extra_path",
            Reject::HasQuery => "has_query",
            Reject::HasFragment => "has_fragment",
        }
    }
}

const MAX_URL_LEN: usize = 200;
const SCHEME_PREFIX: &str = "freddai://";

/// A validated link target.
#[derive(Debug, PartialEq, Eq, Clone)]
pub enum Link {
    Thread(String),
    Board(String),
}

/// Accepts `freddai://thread/<uuid>` and `freddai://board/<id>` (plus the legacy `freddai://page/<id>`, which
/// means a board). Scheme and host are case-insensitive, one optional trailing slash is allowed. Thread ids are
/// returned lowercased; board ids are case-sensitive and returned as written. Queries and fragments are rejected,
/// not ignored, so a link that carries extra intent is never half-honoured. No percent-decoding happens: a `%`
/// fails the id check.
pub fn parse_link(raw: &str) -> Result<Link, Reject> {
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
    let is_thread = host.eq_ignore_ascii_case("thread");
    let is_board = host.eq_ignore_ascii_case("board") || host.eq_ignore_ascii_case("page");
    if !is_thread && !is_board {
        return Err(Reject::WrongHost);
    }
    let id = parts
        .next()
        .filter(|id| !id.is_empty())
        .ok_or(if is_thread {
            Reject::MissingThreadId
        } else {
            Reject::MissingBoardId
        })?;
    // One optional trailing slash: `thread/<id>/` leaves exactly one empty tail segment.
    match (parts.next(), parts.next()) {
        (None, _) | (Some(""), None) => {}
        _ => return Err(Reject::ExtraPath),
    }
    if is_thread {
        if !is_uuid(id) {
            return Err(Reject::BadThreadId);
        }
        Ok(Link::Thread(id.to_ascii_lowercase()))
    } else {
        if !is_board_id(id) {
            return Err(Reject::BadBoardId);
        }
        Ok(Link::Board(id.to_owned()))
    }
}

/// Thread-only view of [`parse_link`] (tests): a board link is `WrongHost` here.
#[cfg(test)]
pub fn parse_thread_link(raw: &str) -> Result<String, Reject> {
    match parse_link(raw)? {
        Link::Thread(id) => Ok(id),
        Link::Board(_) => Err(Reject::WrongHost),
    }
}

/// Board-only view of [`parse_link`] (tests): a thread link is `WrongHost` here.
#[cfg(test)]
pub fn parse_board_link(raw: &str) -> Result<String, Reject> {
    match parse_link(raw)? {
        Link::Board(id) => Ok(id),
        Link::Thread(_) => Err(Reject::WrongHost),
    }
}

/// Real board ids are `board_` (legacy `page_`) plus 12 hex digits, but the UI-side link grammar
/// (`boards/board-links.ts`) accepts `[A-Za-z0-9_-]+`; match that charset exactly, capped at 64 bytes.
fn is_board_id(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 64
        && s.bytes()
            .all(|c| c.is_ascii_alphanumeric() || c == b'_' || c == b'-')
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
    Board { id: String },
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
    match parse_link(raw) {
        Ok(Link::Thread(id)) => {
            log("deep_link.queued", serde_json::json!({"thread": id}));
            push(Delivery::Thread { id });
        }
        Ok(Link::Board(id)) => {
            log("deep_link.queued", serde_json::json!({"board": id}));
            push(Delivery::Board { id });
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
/// Diagnostic for the cold-start link investigation: logs the first run events (everything except the noisy
/// per-frame ones) so a log shows whether `Opened` ever reaches the run loop and whether it precedes `Ready`.
/// grep: `deep_link.run_event`. Remove once the cold-launch path is proven.
#[cfg(target_os = "ios")]
pub fn trace_run_event(event: &tauri::RunEvent) {
    use std::sync::atomic::{AtomicUsize, Ordering};
    static SEEN: AtomicUsize = AtomicUsize::new(0);
    let text = format!("{event:?}");
    if text.starts_with("MainEventsCleared") || text.starts_with("WindowEvent") {
        return;
    }
    let n = SEEN.fetch_add(1, Ordering::Relaxed);
    if n < 40 {
        log(
            "deep_link.run_event",
            serde_json::json!({"n": n, "event": text.chars().take(100).collect::<String>()}),
        );
    }
}

pub fn on_opened(app: &tauri::AppHandle, urls: &[tauri::Url]) {
    log(
        "deep_link.on_opened",
        serde_json::json!({"count": urls.len()}),
    );
    for url in urls {
        #[cfg(target_os = "ios")]
        if ios_launch::seen_recently(url.as_str()) {
            log(
                "deep_link.duplicate_skipped",
                serde_json::json!({"url": loggable(url.as_str()), "source": "opened"}),
            );
            continue;
        }
        handle(app, url.as_str());
    }
}

/// Handles the URLs captured from the cold-launch scene options / launch options. Call on `RunEvent::Ready`.
#[cfg(target_os = "ios")]
pub fn drain_launch_urls(app: &tauri::AppHandle) {
    // `Ready` can fire before the first scene connects (seen on iOS 27: Ready, then capture). Keep the handle so
    // the scene hook can drain as soon as it has captured the URL; whichever comes second does the work.
    let _ = ios_launch::APP.set(app.clone());
    let urls = ios_launch::take();
    if urls.is_empty() {
        return;
    }
    log(
        "deep_link.launch_drain",
        serde_json::json!({"count": urls.len()}),
    );
    for raw in urls {
        if ios_launch::seen_recently(&raw) {
            log(
                "deep_link.duplicate_skipped",
                serde_json::json!({"url": loggable(&raw), "source": "launch"}),
            );
            continue;
        }
        handle(app, &raw);
    }
}

#[cfg(target_os = "ios")]
pub use ios_launch::install_launch_url_capture;

/// iOS cold-start capture. On the UIScene lifecycle iOS delivers the launch URL only inside the scene connection
/// options (`scene:willConnectToSession:options:` -> `options.URLContexts`), which tao's `TaoSceneDelegate` ignores,
/// so no `RunEvent::Opened` is ever emitted for a cold launch. We wrap that method to copy the URLs out first.
#[cfg(target_os = "ios")]
mod ios_launch {
    use super::log;
    use objc2::{
        class,
        ffi::{class_getInstanceMethod, method_setImplementation, objc_getClass},
        msg_send,
        runtime::{AnyObject, Imp, Sel},
        sel,
    };
    use std::{
        ffi::{c_char, CStr},
        sync::{Mutex, OnceLock},
        time::{Duration, Instant},
    };

    static CAPTURED: Mutex<Vec<String>> = Mutex::new(Vec::new());
    static RECENT: Mutex<Vec<(String, Instant)>> = Mutex::new(Vec::new());
    static ORIGINAL: OnceLock<usize> = OnceLock::new();
    pub static APP: OnceLock<tauri::AppHandle> = OnceLock::new();
    const WINDOW: Duration = Duration::from_secs(5);

    pub fn take() -> Vec<String> {
        std::mem::take(&mut *CAPTURED.lock().unwrap_or_else(|e| e.into_inner()))
    }

    /// True when `url` was already handled in the last 5 seconds; otherwise records it as handled now.
    pub fn seen_recently(url: &str) -> bool {
        let mut recent = RECENT.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        recent.retain(|(_, at)| now.duration_since(*at) < WINDOW);
        if recent.iter().any(|(u, _)| u == url) {
            return true;
        }
        recent.push((url.to_owned(), now));
        false
    }

    fn push(url: String) {
        let mut captured = CAPTURED.lock().unwrap_or_else(|e| e.into_inner());
        if !captured.contains(&url) {
            captured.push(url);
        }
    }

    unsafe fn nsstring(s: &CStr) -> *mut AnyObject {
        msg_send![class!(NSString), stringWithUTF8String: s.as_ptr()]
    }

    unsafe fn url_text(url: *mut AnyObject) -> Option<String> {
        if url.is_null() {
            return None;
        }
        let s: *mut AnyObject = msg_send![url, absoluteString];
        if s.is_null() {
            return None;
        }
        let c: *const c_char = msg_send![s, UTF8String];
        if c.is_null() {
            return None;
        }
        Some(CStr::from_ptr(c).to_string_lossy().into_owned())
    }

    extern "C-unwind" fn will_connect(
        this: *mut AnyObject,
        cmd: Sel,
        scene: *mut AnyObject,
        session: *mut AnyObject,
        options: *mut AnyObject,
    ) {
        unsafe {
            let mut count = 0usize;
            if !options.is_null() {
                let contexts: *mut AnyObject = msg_send![options, URLContexts];
                let all: *mut AnyObject = if contexts.is_null() {
                    std::ptr::null_mut()
                } else {
                    msg_send![contexts, allObjects]
                };
                let n: usize = if all.is_null() {
                    0
                } else {
                    msg_send![all, count]
                };
                for i in 0..n {
                    let ctx: *mut AnyObject = msg_send![all, objectAtIndex: i];
                    if ctx.is_null() {
                        continue;
                    }
                    let url: *mut AnyObject = msg_send![ctx, URL];
                    if let Some(text) = url_text(url) {
                        push(text);
                        count += 1;
                    }
                }
            }
            log(
                "deep_link.launch_url_captured",
                serde_json::json!({"count": count, "source": "scene_options"}),
            );
            match ORIGINAL.get() {
                Some(&imp) => {
                    let f: extern "C-unwind" fn(
                        *mut AnyObject,
                        Sel,
                        *mut AnyObject,
                        *mut AnyObject,
                        *mut AnyObject,
                    ) = std::mem::transmute(imp);
                    f(this, cmd, scene, session, options);
                }
                None => log(
                    "deep_link.launch_capture_unavailable",
                    serde_json::json!({"reason": "original_imp_missing"}),
                ),
            }
            match APP.get() {
                Some(app) => super::drain_launch_urls(app),
                None => log(
                    "deep_link.launch_drain_deferred",
                    serde_json::json!({"count": count}),
                ),
            }
        }
    }

    /// Hooks `TaoSceneDelegate` once the app has finished launching (the class is registered by then, before the
    /// first scene connects). Call before the Tauri builder starts the app.
    pub fn install_launch_url_capture() {
        let name = unsafe { nsstring(c"UIApplicationDidFinishLaunchingNotification") };
        let block = block2::RcBlock::new(|note: *mut AnyObject| unsafe {
            // Non-scene path: the launch URL is in the notification's userInfo.
            let info: *mut AnyObject = msg_send![note, userInfo];
            if !info.is_null() {
                let key = nsstring(c"UIApplicationLaunchOptionsURLKey");
                let url: *mut AnyObject = msg_send![info, objectForKey: key];
                if let Some(text) = url_text(url) {
                    log(
                        "deep_link.launch_url_captured",
                        serde_json::json!({"count": 1, "source": "launch_options"}),
                    );
                    push(text);
                }
            }
            hook_scene_delegate();
        });
        unsafe {
            let center: *mut AnyObject = msg_send![class!(NSNotificationCenter), defaultCenter];
            let null: *mut AnyObject = std::ptr::null_mut();
            let _token: *mut AnyObject = msg_send![
                center,
                addObserverForName: name,
                object: null,
                queue: null,
                usingBlock: &*block
            ];
        }
        // The center copies the block; keep ours alive for the process lifetime too.
        std::mem::forget(block);
    }

    unsafe fn hook_scene_delegate() {
        if ORIGINAL.get().is_some() {
            return;
        }
        let class = objc_getClass(c"TaoSceneDelegate".as_ptr());
        if class.is_null() {
            log(
                "deep_link.launch_capture_unavailable",
                serde_json::json!({"reason": "TaoSceneDelegate class not found"}),
            );
            return;
        }
        let selector = sel!(scene:willConnectToSession:options:);
        let method = class_getInstanceMethod(class.cast(), selector);
        if method.is_null() {
            log(
                "deep_link.launch_capture_unavailable",
                serde_json::json!({"reason": "scene:willConnectToSession:options: not found"}),
            );
            return;
        }
        let new_imp: Imp = std::mem::transmute(
            will_connect
                as extern "C-unwind" fn(
                    *mut AnyObject,
                    Sel,
                    *mut AnyObject,
                    *mut AnyObject,
                    *mut AnyObject,
                ),
        );
        let old = method_setImplementation(method.cast_mut(), new_imp);
        match old {
            Some(old) => {
                let _ = ORIGINAL.set(old as usize);
                log("deep_link.launch_capture_installed", serde_json::json!({}));
            }
            None => log(
                "deep_link.launch_capture_unavailable",
                serde_json::json!({"reason": "method_setImplementation returned null"}),
            ),
        }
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
            ("freddai://settings/x", Reject::WrongHost),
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
    fn thread_parser_refuses_board_links() {
        assert_eq!(
            parse_thread_link("freddai://board/board_0123456789ab"),
            Err(Reject::WrongHost)
        );
        assert_eq!(
            parse_board_link(&format!("freddai://thread/{ID}")),
            Err(Reject::WrongHost)
        );
    }

    #[test]
    fn accepts_a_valid_board_link_and_its_variants() {
        let want = Ok(Link::Board("board_0123456789ab".into()));
        assert_eq!(parse_link("freddai://board/board_0123456789ab"), want);
        assert_eq!(parse_link("freddai://board/board_0123456789ab/"), want);
        assert_eq!(parse_link("FREDDAI://Board/board_0123456789ab"), want);
        // Legacy `page_` ids and the legacy host both still mean a board; ids keep their case.
        assert_eq!(
            parse_link("freddai://page/page_0123456789ab"),
            Ok(Link::Board("page_0123456789ab".into()))
        );
        assert_eq!(
            parse_board_link("freddai://board/Abc-12_x").as_deref(),
            Ok("Abc-12_x")
        );
    }

    #[test]
    fn rejects_bad_board_links_with_a_named_reason() {
        let cases: &[(&str, Reject)] = &[
            ("freddai://board", Reject::MissingBoardId),
            ("freddai://board/", Reject::MissingBoardId),
            ("freddai://board//", Reject::MissingBoardId),
            ("freddai://page/", Reject::MissingBoardId),
            ("freddai://board/board_01%2f", Reject::BadBoardId),
            ("freddai://board/board 01", Reject::BadBoardId),
            ("freddai://board/board.01", Reject::BadBoardId),
            ("freddai://board/..", Reject::BadBoardId),
            ("freddai://board/board_0123456789ab\n", Reject::BadBoardId),
            (
                "freddai://board/board_0123456789ab/extra",
                Reject::ExtraPath,
            ),
            ("freddai://board/board_0123456789ab//", Reject::ExtraPath),
            ("freddai://board/board_0123456789ab?x=1", Reject::HasQuery),
            ("freddai://board/board_0123456789ab#f", Reject::HasFragment),
            ("freddai://user@board/board_0123456789ab", Reject::WrongHost),
            ("freddai://board:80/board_0123456789ab", Reject::WrongHost),
        ];
        for (raw, want) in cases {
            assert_eq!(parse_link(raw), Err(*want), "{raw:?}");
        }
        let long = format!("freddai://board/{}", "a".repeat(65));
        assert_eq!(parse_link(&long), Err(Reject::BadBoardId));
        let max = format!("freddai://board/{}", "a".repeat(64));
        assert!(parse_link(&max).is_ok());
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
            serde_json::to_value(Delivery::Board {
                id: "board_0123456789ab".into()
            })
            .unwrap(),
            serde_json::json!({"kind": "board", "id": "board_0123456789ab"})
        );
        assert_eq!(
            serde_json::to_value(Delivery::Rejected { reason: "x".into() }).unwrap(),
            serde_json::json!({"kind": "rejected", "reason": "x"})
        );
    }
}
