//! "Show Dashboard" must always land on the dashboard home, even when the frontend React tree is dead.
//!
//! Rust asks the main window to go home (`show-dashboard` event carrying a nonce). The frontend answers with
//! `dashboard_home_ack(nonce)` once it has navigated. If no ack arrives within `ACK_TIMEOUT`, Rust reloads the
//! webview natively (WKWebView reload works even when page JS is wedged) and remembers that it did, so the
//! frontend can ask `dashboard_take_recovery()` after the reload and tell the user what happened.
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};
use tauri::{Emitter, Manager};

pub(crate) const ACK_TIMEOUT: Duration = Duration::from_millis(3000);

/// Pure request bookkeeping; no Tauri types.
#[derive(Debug, Default)]
pub(crate) struct HomeRequests {
    next: u64,
    pending: Option<u64>,
    recovered: bool,
}

impl HomeRequests {
    /// New nonce; supersedes any pending request.
    pub(crate) fn begin(&mut self) -> u64 {
        self.next += 1;
        self.pending = Some(self.next);
        self.next
    }
    /// Clears the pending request only when `nonce` is the pending one.
    pub(crate) fn ack(&mut self, nonce: u64) -> bool {
        if self.pending == Some(nonce) {
            self.pending = None;
            true
        } else {
            false
        }
    }
    /// True means "no ack arrived, reload now". Only the still-pending nonce can expire.
    pub(crate) fn expire(&mut self, nonce: u64) -> bool {
        if self.pending == Some(nonce) {
            self.pending = None;
            self.recovered = true;
            true
        } else {
            false
        }
    }
    /// True exactly once after a reload forced by `expire`.
    pub(crate) fn take_recovery(&mut self) -> bool {
        std::mem::take(&mut self.recovered)
    }
}

#[derive(Default)]
struct Inner {
    requests: HomeRequests,
    started: Option<Instant>,
}

/// Tauri managed state.
#[derive(Default)]
pub(crate) struct DashboardHome(Mutex<Inner>);

impl DashboardHome {
    fn lock(&self) -> std::sync::MutexGuard<'_, Inner> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }
}

/// Asks the (already existing) main window to go home and arms the reload fallback.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn request_home(app: &tauri::AppHandle) {
    let state = app.state::<DashboardHome>();
    let nonce = {
        let mut inner = state.lock();
        inner.started = Some(Instant::now());
        inner.requests.begin()
    };
    eprintln!("ev=dashboard.home_requested nonce={nonce}");
    let timer_app = app.clone();
    std::thread::spawn(move || {
        std::thread::sleep(ACK_TIMEOUT);
        let reload = timer_app
            .state::<DashboardHome>()
            .lock()
            .requests
            .expire(nonce);
        if reload {
            eprintln!("ev=dashboard.home_no_ack nonce={nonce} action=reload");
            reload_main(&timer_app);
        }
    });
    if let Err(error) = app.emit_to("main", "show-dashboard", serde_json::json!({ "nonce": nonce })) {
        eprintln!("ev=dashboard.home_emit_failed error={error:?}");
        let reload = state.lock().requests.expire(nonce);
        if reload {
            reload_main(app);
        }
    }
}

/// Native reload; falls back to navigating to the current URL without query and fragment.
fn reload_main(app: &tauri::AppHandle) {
    use tauri_plugin_dialog::DialogExt;
    let result = match app.get_webview_window("main") {
        None => Err("Main window is not available".to_string()),
        Some(window) => window.reload().map_err(|e| e.to_string()).or_else(|reload_error| {
            let mut url = window.url().map_err(|e| format!("{reload_error}; url: {e}"))?;
            url.set_query(None);
            url.set_fragment(None);
            window
                .navigate(url)
                .map_err(|e| format!("{reload_error}; navigate: {e}"))
        }),
    };
    if let Err(error) = result {
        eprintln!("ev=dashboard.reload_failed error={error:?}");
        app.dialog()
            .message(format!("Could not reload dashboard: {error}"))
            .show(|_| {});
    }
}

#[tauri::command]
pub(crate) fn dashboard_home_ack(state: tauri::State<'_, DashboardHome>, nonce: u64) {
    let mut inner = state.lock();
    if inner.requests.ack(nonce) {
        let ms = inner.started.map_or(0, |t| t.elapsed().as_millis());
        eprintln!("ev=dashboard.home_acked nonce={nonce} ms={ms}");
    } else {
        eprintln!("ev=dashboard.home_ack_stale nonce={nonce}");
    }
}

#[tauri::command]
pub(crate) fn dashboard_take_recovery(state: tauri::State<'_, DashboardHome>) -> bool {
    state.lock().requests.take_recovery()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn ack_before_expiry_means_no_reload() {
        let mut r = HomeRequests::default();
        let n = r.begin();
        assert!(r.ack(n));
        assert!(!r.expire(n));
        assert!(!r.take_recovery());
    }

    #[test]
    fn no_ack_reloads_and_recovery_is_taken_once() {
        let mut r = HomeRequests::default();
        let n = r.begin();
        assert!(r.expire(n));
        assert!(r.take_recovery());
        assert!(!r.take_recovery());
    }

    #[test]
    fn stale_ack_does_not_clear_newer_pending() {
        let mut r = HomeRequests::default();
        let old = r.begin();
        let new = r.begin();
        assert!(!r.ack(old));
        assert!(r.expire(new));
    }

    #[test]
    fn second_begin_supersedes_first() {
        let mut r = HomeRequests::default();
        let first = r.begin();
        let second = r.begin();
        assert_ne!(first, second);
        assert!(!r.expire(first));
        assert!(!r.take_recovery());
        assert!(r.ack(second));
    }

    #[test]
    fn ack_after_expiry_is_harmless() {
        let mut r = HomeRequests::default();
        let n = r.begin();
        assert!(r.expire(n));
        assert!(!r.ack(n));
        assert!(r.take_recovery());
    }
}
