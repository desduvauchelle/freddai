//! Which Freddai thread the user is looking at on this Mac, for focus-aware voice calls ("this one").
//!
//! Every webview window reports what it shows (`call_focus_report`); Rust tracks which Freddai window is key
//! (`WindowEvent::Focused`) and whether Freddai is the active app at all. `Registry` is the pure core (timestamps
//! are passed in, no windows touched); the glue at the bottom wires it to Tauri, the 400 ms deactivation debounce
//! and the frontmost-application probe.
//!
//! Commands: `call_focus_report(focus)`, `call_focus_current() -> Focus`, `call_focus_clear()`.
//! Event: `call-focus://changed` with the new `Focus` whenever it changes (ignoring `captured_at_ms`).
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::sync::Mutex;
use tauri::{Emitter, Manager};

/// `Focused(false)` on the key window only counts as "left Freddai" if nothing in Freddai takes focus this fast.
pub(crate) const DEACTIVATE_DEBOUNCE_MS: u64 = 400;
const MAX_ID: usize = 128;
const MAX_TEXT: usize = 200;
const MAX_ALSO_VISIBLE: usize = 3;
const STATES: [&str; 3] = ["thread", "project", "none"];
const REASONS: [&str; 6] = [
    "home",
    "app_inactive",
    "board",
    "commander",
    "no_window",
    "unknown",
];
/// Freddai's own apps: the desktop app and its helper apps (`scripts/build-computer-use.sh`,
/// `scripts/build-show-and-tell.sh`; signed with these identifiers in `scripts/install-macos.sh`).
const OWN_BUNDLE_IDS: [&str; 3] = [
    "com.freddai.desktop",
    "com.freddai.computer",
    "com.freddai.showandtell",
];
/// Windows that never own focus and never clear it: the show-and-tell pill, vault login windows, call overlays.
const NEUTRAL_PREFIXES: [&str; 3] = ["show-and-tell-pill", "vault-login-", "call-"];

pub(crate) fn is_focus_neutral(label: &str) -> bool {
    NEUTRAL_PREFIXES.iter().any(|p| label.starts_with(p))
}
pub(crate) fn is_own_bundle(bundle_id: &str) -> bool {
    OWN_BUNDLE_IDS.contains(&bundle_id)
}
/// Frontmost app is Freddai itself or one of its helpers; `exe_path` is the fallback for a helper without a bundle id.
pub(crate) fn is_own_app(bundle_id: Option<&str>, exe_path: Option<&str>) -> bool {
    match bundle_id {
        Some(id) => is_own_bundle(id),
        None => exe_path.is_some_and(|p| p.contains("/Freddai.app/")),
    }
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Visible {
    pub thread_id: String,
    pub thread_title: String,
}

/// What one window says it shows. `state`/`reason` stay strings so a bad value can be rejected by name.
#[derive(Serialize, Deserialize, Clone, Debug, PartialEq, Default)]
pub struct Report {
    pub state: String,
    #[serde(default)]
    pub reason: Option<String>,
    #[serde(default)]
    pub thread_id: Option<String>,
    #[serde(default)]
    pub thread_title: Option<String>,
    #[serde(default)]
    pub project_id: Option<String>,
    #[serde(default)]
    pub project_name: Option<String>,
    #[serde(default)]
    pub also_visible: Vec<Visible>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct Focus {
    pub state: String,
    pub reason: Option<String>,
    pub thread_id: Option<String>,
    pub thread_title: Option<String>,
    pub project_id: Option<String>,
    pub project_name: Option<String>,
    pub also_visible: Vec<Visible>,
    pub surface: String,
    pub captured_at_ms: u64,
}

fn clip(s: &str, max_chars: usize) -> String {
    s.chars().take(max_chars).collect()
}
fn clip_opt(field: &str, v: &Option<String>, max: usize) -> Result<Option<String>, String> {
    match v {
        Some(s) if s.is_empty() => Err(format!(
            "call_focus_report.{field} must not be an empty string (use null)"
        )),
        Some(s) => Ok(Some(clip(s, max))),
        None => Ok(None),
    }
}

/// Bounds and checks a report from a webview. Errors name the invalid field.
pub(crate) fn validate(r: &Report) -> Result<Report, String> {
    if !STATES.contains(&r.state.as_str()) {
        return Err(format!(
            "call_focus_report.state must be one of {STATES:?}, got {:?}",
            clip(&r.state, 40)
        ));
    }
    if let Some(reason) = &r.reason {
        if !REASONS.contains(&reason.as_str()) {
            return Err(format!(
                "call_focus_report.reason must be null or one of {REASONS:?}, got {:?}",
                clip(reason, 40)
            ));
        }
    }
    let thread_id = clip_opt("thread_id", &r.thread_id, MAX_ID)?;
    if r.state == "thread" && thread_id.is_none() {
        return Err("call_focus_report.thread_id is required when state is \"thread\"".into());
    }
    let mut also = Vec::new();
    for (i, v) in r.also_visible.iter().take(MAX_ALSO_VISIBLE).enumerate() {
        if v.thread_id.is_empty() {
            return Err(format!(
                "call_focus_report.also_visible[{i}].thread_id must not be empty"
            ));
        }
        also.push(Visible {
            thread_id: clip(&v.thread_id, MAX_ID),
            thread_title: clip(&v.thread_title, MAX_TEXT),
        });
    }
    Ok(Report {
        state: r.state.clone(),
        reason: r.reason.clone(),
        thread_id,
        thread_title: clip_opt("thread_title", &r.thread_title, MAX_TEXT)?,
        project_id: clip_opt("project_id", &r.project_id, MAX_ID)?,
        project_name: clip_opt("project_name", &r.project_name, MAX_TEXT)?,
        also_visible: also,
    })
}

fn surface_for(label: Option<&str>, satellite: bool) -> &'static str {
    match label {
        Some(l) if l.starts_with("thread-") => "mac-popout",
        _ if satellite => "satellite",
        _ => "mac-main",
    }
}

fn none_focus(reason: &str, surface: &str, now_ms: u64) -> Focus {
    Focus {
        state: "none".into(),
        reason: Some(reason.into()),
        thread_id: None,
        thread_title: None,
        project_id: None,
        project_name: None,
        also_visible: vec![],
        surface: surface.into(),
        captured_at_ms: now_ms,
    }
}

/// What the debounce watcher should do next.
#[derive(Debug, PartialEq, Clone, Copy)]
pub(crate) enum Tick {
    /// Nothing pending; the watcher exits.
    Idle,
    /// Not due yet; sleep this many ms and tick again.
    Wait(u64),
    /// Debounce elapsed and the frontmost app is not Freddai's: `app_active` is now false; the watcher exits.
    Deactivated,
    /// Debounce elapsed but a Freddai helper app is frontmost: focus kept, tick again after the debounce.
    KeptForHelper,
}

#[derive(Default)]
pub(crate) struct Registry {
    reports: HashMap<String, Report>,
    key: Option<String>,
    app_active: bool,
    /// Monotonic ms at which the key (or a neutral) window lost focus, awaiting the debounce.
    pending_deactivation: Option<u64>,
    watching: bool,
    satellite: bool,
    emitted: Option<Focus>,
}

fn log_transition(event: &str, from: &str, to: &str, reason: &str) {
    eprintln!(
        "{}",
        serde_json::json!({"event": event, "from": from, "to": to, "reason": reason})
    );
}

impl Registry {
    pub(crate) fn new(satellite: bool) -> Self {
        Registry {
            satellite,
            ..Default::default()
        }
    }

    fn set_key(&mut self, key: Option<String>, reason: &str) {
        if self.key != key {
            log_transition(
                "call_focus_key_changed",
                self.key.as_deref().unwrap_or("-"),
                key.as_deref().unwrap_or("-"),
                reason,
            );
            self.key = key;
        }
    }
    fn set_active(&mut self, active: bool, reason: &str) {
        if self.app_active != active {
            log_transition(
                "call_focus_app_active_changed",
                &self.app_active.to_string(),
                &active.to_string(),
                reason,
            );
            self.app_active = active;
        }
    }

    /// A window gained or lost key focus. Returns true when the caller must start the debounce watcher.
    pub(crate) fn on_focus(&mut self, label: &str, focused: bool, now_ms: u64) -> bool {
        if focused {
            // Focus landed somewhere in Freddai: any pending deactivation is moot.
            self.pending_deactivation = None;
            if !is_focus_neutral(label) {
                self.set_key(Some(label.to_string()), "focused");
                self.set_active(true, "focused");
            }
            return false;
        }
        let is_key = self.key.as_deref() == Some(label);
        if (is_key || is_focus_neutral(label))
            && self.app_active
            && self.pending_deactivation.is_none()
        {
            self.pending_deactivation = Some(now_ms);
            if !self.watching {
                self.watching = true;
                return true;
            }
        }
        false
    }

    /// Advances the debounce. `frontmost_is_own` is only evaluated when the debounce has elapsed.
    pub(crate) fn tick(&mut self, now_ms: u64, frontmost_is_own: impl FnOnce() -> bool) -> Tick {
        let Some(since) = self.pending_deactivation else {
            self.watching = false;
            return Tick::Idle;
        };
        let due = since.saturating_add(DEACTIVATE_DEBOUNCE_MS);
        if now_ms < due {
            return Tick::Wait(due - now_ms);
        }
        if frontmost_is_own() {
            self.pending_deactivation = Some(now_ms);
            return Tick::KeptForHelper;
        }
        self.pending_deactivation = None;
        self.watching = false;
        self.set_active(false, "deactivated");
        Tick::Deactivated
    }

    pub(crate) fn window_destroyed(&mut self, label: &str) {
        self.reports.remove(label);
        if self.key.as_deref() == Some(label) {
            self.set_key(None, "destroyed");
        }
    }

    pub(crate) fn report(&mut self, label: &str, report: Report) {
        self.reports.insert(label.to_string(), report);
    }

    // Each webview independently loads accounts and deduplicates its own reports.
    // Clearing a sibling here can lose its selection until its next navigation.
    fn clear_window(&mut self, label: &str) {
        self.reports.remove(label);
        eprintln!(
            "{}",
            serde_json::json!({"event": "call_focus_cleared", "window": label, "remaining": self.reports.len()})
        );
    }

    pub(crate) fn current(&self, now_ms: u64) -> Focus {
        let surface = surface_for(self.key.as_deref(), self.satellite);
        if !self.app_active {
            return none_focus("app_inactive", surface, now_ms);
        }
        let Some(key) = self.key.as_deref() else {
            return none_focus("no_window", surface, now_ms);
        };
        if key.starts_with("board-") || key.starts_with("app-") {
            return none_focus("board", surface, now_ms);
        }
        match self.reports.get(key) {
            Some(r) => Focus {
                state: r.state.clone(),
                reason: r.reason.clone(),
                thread_id: r.thread_id.clone(),
                thread_title: r.thread_title.clone(),
                project_id: r.project_id.clone(),
                project_name: r.project_name.clone(),
                also_visible: r.also_visible.clone(),
                surface: surface.into(),
                captured_at_ms: now_ms,
            },
            None => none_focus("unknown", surface, now_ms),
        }
    }

    /// The new focus if it differs (ignoring `captured_at_ms`) from the one last emitted. The first call emits.
    pub(crate) fn take_change(&mut self, now_ms: u64) -> Option<Focus> {
        let now = self.current(now_ms);
        let same = self.emitted.as_ref().is_some_and(|e| {
            Focus {
                captured_at_ms: 0,
                ..e.clone()
            } == Focus {
                captured_at_ms: 0,
                ..now.clone()
            }
        });
        if same {
            return None;
        }
        self.emitted = Some(now.clone());
        Some(now)
    }
}

// ---------------------------------------------------------------- Tauri glue

pub(crate) struct FocusState(Mutex<Registry>);
impl FocusState {
    pub(crate) fn new(satellite: bool) -> Self {
        FocusState(Mutex::new(Registry::new(satellite)))
    }
    fn lock(&self) -> std::sync::MutexGuard<'_, Registry> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn wall_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}
fn mono_ms() -> u64 {
    static START: std::sync::OnceLock<std::time::Instant> = std::sync::OnceLock::new();
    START
        .get_or_init(std::time::Instant::now)
        .elapsed()
        .as_millis() as u64
}

/// `(bundle id, executable path)` of the frontmost application, via `NSWorkspace`.
#[cfg(target_os = "macos")]
fn frontmost_app() -> (Option<String>, Option<String>) {
    use objc2::{
        msg_send,
        rc::Retained,
        runtime::{AnyClass, AnyObject},
    };
    unsafe fn string(obj: Option<Retained<AnyObject>>) -> Option<String> {
        let obj = obj?;
        let utf8: *const std::ffi::c_char = msg_send![&*obj, UTF8String];
        if utf8.is_null() {
            return None;
        }
        Some(
            std::ffi::CStr::from_ptr(utf8)
                .to_string_lossy()
                .into_owned(),
        )
    }
    unsafe {
        let Some(class) = AnyClass::get(c"NSWorkspace") else {
            return (None, None);
        };
        let workspace: Option<Retained<AnyObject>> = msg_send![class, sharedWorkspace];
        let Some(workspace) = workspace else {
            return (None, None);
        };
        let app: Option<Retained<AnyObject>> = msg_send![&*workspace, frontmostApplication];
        let Some(app) = app else { return (None, None) };
        let bundle = string(msg_send![&*app, bundleIdentifier]);
        let exe_url: Option<Retained<AnyObject>> = msg_send![&*app, executableURL];
        let exe = exe_url.and_then(|url| string(msg_send![&*url, path]));
        (bundle, exe)
    }
}
/// Only macOS has helper apps that count as Freddai; elsewhere losing focus to another process is leaving.
#[cfg(not(target_os = "macos"))]
fn frontmost_is_own() -> bool {
    false
}
#[cfg(target_os = "macos")]
fn frontmost_is_own() -> bool {
    let (bundle, exe) = frontmost_app();
    let own = is_own_app(bundle.as_deref(), exe.as_deref());
    eprintln!(
        "{}",
        serde_json::json!({"event": "call_focus_frontmost_checked", "bundle_id": bundle, "own": own})
    );
    own
}

fn emit_if_changed(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<FocusState>() else {
        return;
    };
    let change = state.lock().take_change(wall_ms());
    if let Some(focus) = change {
        if let Err(e) = app.emit("call-focus://changed", &focus) {
            eprintln!("call_focus.emit.failed error={e}");
        }
    }
}

fn start_watcher(app: tauri::AppHandle) {
    tauri::async_runtime::spawn(async move {
        loop {
            let tick = {
                let Some(state) = app.try_state::<FocusState>() else {
                    return;
                };
                let tick = state.lock().tick(mono_ms(), frontmost_is_own);
                tick
            };
            match tick {
                Tick::Idle => return,
                Tick::Deactivated => {
                    emit_if_changed(&app);
                    return;
                }
                Tick::Wait(ms) => tokio::time::sleep(std::time::Duration::from_millis(ms)).await,
                Tick::KeptForHelper => {
                    tokio::time::sleep(std::time::Duration::from_millis(DEACTIVATE_DEBOUNCE_MS))
                        .await
                }
            }
        }
    });
}

/// Global `on_window_event` hook (desktop and satellite builders).
pub(crate) fn on_window_event(window: &tauri::Window, event: &tauri::WindowEvent) {
    let app = window.app_handle();
    let Some(state) = app.try_state::<FocusState>() else {
        return;
    };
    match event {
        tauri::WindowEvent::Focused(focused) => {
            let spawn = state.lock().on_focus(window.label(), *focused, mono_ms());
            if spawn {
                start_watcher(app.clone());
            }
        }
        tauri::WindowEvent::Destroyed => state.lock().window_destroyed(window.label()),
        _ => return,
    }
    emit_if_changed(app);
}

/// Picks up whichever window is already focused (a call can start without any focus change).
fn reconcile(app: &tauri::AppHandle) {
    let Some(state) = app.try_state::<FocusState>() else {
        return;
    };
    for (label, window) in app.webview_windows() {
        if window.is_focused().unwrap_or(false) {
            state.lock().on_focus(&label, true, mono_ms());
        }
    }
    emit_if_changed(app);
}

/// Call from setup: windows may not exist yet, so scan now and once more shortly after.
pub(crate) fn init(app: &tauri::AppHandle) {
    reconcile(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
        reconcile(&app);
    });
}

#[tauri::command]
pub(crate) fn call_focus_report(window: tauri::Window, focus: Report) -> Result<(), String> {
    let report = validate(&focus)?;
    let app = window.app_handle();
    let state = app
        .try_state::<FocusState>()
        .ok_or("call_focus_report: focus registry is not initialised")?;
    state.lock().report(window.label(), report);
    emit_if_changed(app);
    Ok(())
}

#[tauri::command]
pub(crate) fn call_focus_current(app: tauri::AppHandle) -> Result<Focus, String> {
    let needs_scan = {
        let state = app
            .try_state::<FocusState>()
            .ok_or("call_focus_current: focus registry is not initialised")?;
        let r = state.lock();
        r.key.is_none()
    };
    if needs_scan {
        reconcile(&app);
    }
    let state = app.state::<FocusState>();
    let focus = state.lock().current(wall_ms());
    Ok(focus)
}

#[tauri::command]
pub(crate) fn call_focus_clear(window: tauri::Window) -> Result<(), String> {
    let app = window.app_handle();
    let state = app
        .try_state::<FocusState>()
        .ok_or("call_focus_clear: focus registry is not initialised")?;
    state.lock().clear_window(window.label());
    emit_if_changed(app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    fn thread(id: &str, title: &str) -> Report {
        Report {
            state: "thread".into(),
            thread_id: Some(id.into()),
            thread_title: Some(title.into()),
            ..Default::default()
        }
    }
    /// Registry with `main` reporting thread A and key.
    fn with_main() -> Registry {
        let mut r = Registry::new(false);
        r.report("main", thread("A", "Alpha"));
        r.on_focus("main", true, 0);
        r
    }

    #[test]
    fn main_key_reports_its_thread() {
        let r = with_main();
        let f = r.current(5);
        assert_eq!(
            (f.state.as_str(), f.thread_id.as_deref(), f.surface.as_str()),
            ("thread", Some("A"), "mac-main")
        );
        assert_eq!(f.captured_at_ms, 5);
    }

    #[test]
    fn popout_and_main_switching() {
        let mut r = with_main();
        r.report("thread-x", thread("B", "Beta"));
        r.on_focus("main", false, 10);
        r.on_focus("thread-x", true, 11);
        let f = r.current(12);
        assert_eq!(
            (f.thread_id.as_deref(), f.surface.as_str()),
            (Some("B"), "mac-popout")
        );
        r.on_focus("thread-x", false, 20);
        r.on_focus("main", true, 21);
        assert_eq!(r.current(22).thread_id.as_deref(), Some("A"));
    }

    #[test]
    fn quick_window_switch_never_goes_inactive() {
        let mut r = with_main();
        r.report("thread-x", thread("B", "Beta"));
        assert_eq!(r.take_change(0).unwrap().thread_id.as_deref(), Some("A"));
        assert!(r.on_focus("main", false, 100), "watcher starts");
        r.on_focus("thread-x", true, 250);
        assert_eq!(r.tick(600, || panic!("must not probe")), Tick::Idle);
        let change = r.take_change(600).expect("one change");
        assert_eq!(change.thread_id.as_deref(), Some("B"));
        assert!(r.take_change(601).is_none());
    }

    #[test]
    fn deactivation_after_debounce_depends_on_frontmost_app() {
        let mut r = with_main();
        r.take_change(0);
        r.on_focus("main", false, 1000);
        assert_eq!(r.tick(1399, || panic!("too early")), Tick::Wait(1));
        assert!(
            r.take_change(1399).is_none(),
            "no flicker before the debounce"
        );
        assert_eq!(r.tick(1400, || false), Tick::Deactivated);
        let f = r.take_change(1400).unwrap();
        assert_eq!(
            (f.state.as_str(), f.reason.as_deref()),
            ("none", Some("app_inactive"))
        );

        // A Freddai helper (show-and-tell overlay) frontmost: focus kept, and re-checked later.
        let mut r = with_main();
        r.take_change(0);
        r.on_focus("main", false, 1000);
        assert_eq!(r.tick(1400, || true), Tick::KeptForHelper);
        assert!(r.take_change(1400).is_none());
        assert_eq!(r.current(1400).thread_id.as_deref(), Some("A"));
        assert_eq!(
            r.tick(1800, || false),
            Tick::Deactivated,
            "helper gone and no Freddai window focused"
        );
    }

    #[test]
    fn helper_detection() {
        assert!(is_own_app(Some("com.freddai.showandtell"), None));
        assert!(is_own_app(Some("com.freddai.computer"), None));
        assert!(!is_own_app(
            Some("com.apple.Safari"),
            Some("/Freddai.app/x")
        ));
        assert!(is_own_app(
            None,
            Some("/Applications/Freddai.app/Contents/Resources/h/bin")
        ));
        assert!(!is_own_app(None, Some("/usr/bin/x")));
        assert!(!is_own_app(None, None));
    }

    #[test]
    fn neutral_windows_never_take_focus() {
        for label in ["show-and-tell-pill", "vault-login-abc", "call-overlay"] {
            assert!(is_focus_neutral(label));
            let mut r = with_main();
            r.report(label, thread("Z", "Zed"));
            r.on_focus("main", false, 10);
            r.on_focus(label, true, 11);
            assert_eq!(r.current(12).thread_id.as_deref(), Some("A"), "{label}");
            assert_eq!(r.tick(900, || panic!("pending was cancelled")), Tick::Idle);
        }
        assert!(!is_focus_neutral("main") && !is_focus_neutral("thread-1"));
    }

    #[test]
    fn deactivation_detected_when_a_neutral_window_loses_focus_last() {
        let mut r = with_main();
        r.on_focus("main", false, 10);
        r.on_focus("show-and-tell-pill", true, 11);
        assert_eq!(
            r.tick(410, || panic!("cancelled")),
            Tick::Idle,
            "first watcher exits"
        );
        assert!(r.on_focus("show-and-tell-pill", false, 500));
        assert_eq!(r.tick(900, || false), Tick::Deactivated);
    }

    #[test]
    fn board_window_is_none_board() {
        let mut r = with_main();
        r.on_focus("board-abc", true, 1);
        let f = r.current(2);
        assert_eq!(
            (f.state.as_str(), f.reason.as_deref()),
            ("none", Some("board"))
        );
        r.on_focus("app-x", true, 3);
        assert_eq!(r.current(4).reason.as_deref(), Some("board"));
    }

    #[test]
    fn destroyed_key_window_is_no_window_until_next_focus() {
        let mut r = with_main();
        r.report("thread-x", thread("B", "Beta"));
        r.on_focus("thread-x", true, 1);
        r.window_destroyed("thread-x");
        let f = r.current(2);
        assert_eq!(
            (f.state.as_str(), f.reason.as_deref()),
            ("none", Some("no_window"))
        );
        assert!(!r.reports.contains_key("thread-x"));
        r.on_focus("main", true, 3);
        assert_eq!(r.current(4).thread_id.as_deref(), Some("A"));
    }

    #[test]
    fn only_the_key_windows_report_changes_current() {
        let mut r = with_main();
        r.take_change(0);
        r.report("thread-x", thread("B", "Beta"));
        assert!(r.take_change(1).is_none());
        r.report("main", thread("C", "Charlie"));
        assert_eq!(r.take_change(2).unwrap().thread_id.as_deref(), Some("C"));
    }

    #[test]
    fn account_refresh_only_invalidates_the_reporting_window() {
        let mut r = with_main();
        r.report("thread-b", thread("B", "Beta"));
        r.clear_window("thread-b");
        assert_eq!(r.current(0).thread_id.as_deref(), Some("A"));
        r.on_focus("thread-b", true, 1);
        let f = r.current(1);
        assert_eq!(
            (f.state.as_str(), f.reason.as_deref()),
            ("none", Some("unknown"))
        );
    }

    #[test]
    fn input_bounds_and_validation() {
        let long = "é".repeat(300);
        let mut input = thread(&"i".repeat(500), &long);
        input.project_name = Some("日本".repeat(200));
        input.also_visible = (0..5)
            .map(|i| Visible {
                thread_id: format!("t{i}"),
                thread_title: long.clone(),
            })
            .collect();
        let ok = validate(&input).unwrap();
        assert_eq!(ok.thread_id.unwrap().chars().count(), 128);
        assert_eq!(ok.thread_title.unwrap().chars().count(), 200);
        assert_eq!(ok.project_name.unwrap().chars().count(), 200);
        assert_eq!(ok.also_visible.len(), 3);
        assert_eq!(ok.also_visible[0].thread_title.chars().count(), 200);

        let bad_state = Report {
            state: "loud".into(),
            ..Default::default()
        };
        assert!(validate(&bad_state)
            .unwrap_err()
            .contains("call_focus_report.state"));
        let bad_reason = Report {
            state: "none".into(),
            reason: Some("because".into()),
            ..Default::default()
        };
        assert!(validate(&bad_reason)
            .unwrap_err()
            .contains("call_focus_report.reason"));
        let no_id = Report {
            state: "thread".into(),
            ..Default::default()
        };
        assert!(validate(&no_id)
            .unwrap_err()
            .contains("call_focus_report.thread_id"));
    }

    #[test]
    fn key_window_without_report_is_unknown() {
        let mut r = Registry::new(false);
        assert_eq!(r.current(0).reason.as_deref(), Some("app_inactive"));
        r.on_focus("main", true, 0);
        let f = r.current(1);
        assert_eq!(
            (f.state.as_str(), f.reason.as_deref()),
            ("none", Some("unknown"))
        );
        assert_eq!(Registry::new(true).current(0).surface, "satellite");
    }

    /// Contract with the TypeScript side: every report the webview can send must be accepted unchanged.
    #[test]
    fn webview_fixture_reports_are_accepted() {
        const FIXTURES: &str =
            include_str!("../../../../packages/app/src/conversation/callFocus.fixtures.json");
        let all: serde_json::Value = serde_json::from_str(FIXTURES).expect("fixtures are JSON");
        let reports = all["report"]
            .as_array()
            .expect("fixtures.report is an array");
        assert!(!reports.is_empty(), "fixtures.report is empty");
        for (i, entry) in reports.iter().enumerate() {
            let report: Report = serde_json::from_value(entry.clone())
                .unwrap_or_else(|e| panic!("report[{i}] does not deserialize: {e}: {entry}"));
            let clean =
                validate(&report).unwrap_or_else(|e| panic!("report[{i}] rejected: {e}: {entry}"));
            let mut r = Registry::new(false);
            r.report("main", clean.clone());
            r.on_focus("main", true, 0);
            let f = r.current(1);
            assert_eq!(
                (
                    &f.state,
                    &f.thread_id,
                    &f.thread_title,
                    &f.project_id,
                    &f.project_name
                ),
                (
                    &clean.state,
                    &clean.thread_id,
                    &clean.thread_title,
                    &clean.project_id,
                    &clean.project_name
                ),
                "report[{i}]"
            );
        }
    }

    #[test]
    fn wire_shape() {
        let f = with_main().current(7);
        let v = serde_json::to_value(&f).unwrap();
        for k in [
            "state",
            "reason",
            "thread_id",
            "thread_title",
            "project_id",
            "project_name",
            "also_visible",
            "surface",
            "captured_at_ms",
        ] {
            assert!(v.get(k).is_some(), "{k}");
        }
        let r: Report = serde_json::from_str(r#"{"state":"none","reason":"home"}"#).unwrap();
        assert_eq!(r.state, "none");
    }
}
