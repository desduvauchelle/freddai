//! `ui_error_log`: the frontend reports its own errors (render crashes, unhandled rejections) so they reach
//! native.log even when the webview is blank. One line per report, rate-limited, never silent about dropping.
use std::{
    sync::Mutex,
    time::{Duration, Instant},
};

pub(crate) const MAX_BYTES: usize = 16 * 1024;
pub(crate) const MAX_PER_WINDOW: u32 = 60;
pub(crate) const WINDOW: Duration = Duration::from_secs(60);
const MARKER: &str = "…[truncated]";

/// One line, at most `MAX_BYTES` of payload (plus the marker), cut on a char boundary.
pub(crate) fn sanitize(payload: &str) -> String {
    let escaped = payload.replace("\r\n", "\\n").replace(['\n', '\r'], "\\n");
    if escaped.len() <= MAX_BYTES {
        return escaped;
    }
    let mut end = MAX_BYTES;
    while !escaped.is_char_boundary(end) {
        end -= 1;
    }
    format!("{}{MARKER}", &escaped[..end])
}

#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Verdict {
    Allow,
    /// Over the limit; `true` only for the first suppressed line of this window (log the notice once).
    Suppress { report: bool },
}

#[derive(Default)]
pub(crate) struct Limiter {
    start: Option<Instant>,
    count: u32,
    reported: bool,
}

impl Limiter {
    pub(crate) fn check(&mut self, now: Instant) -> Verdict {
        match self.start {
            Some(start) if now.duration_since(start) < WINDOW => {}
            _ => {
                self.start = Some(now);
                self.count = 0;
                self.reported = false;
            }
        }
        if self.count < MAX_PER_WINDOW {
            self.count += 1;
            Verdict::Allow
        } else {
            let report = !self.reported;
            self.reported = true;
            Verdict::Suppress { report }
        }
    }
}

static LIMITER: Mutex<Option<Limiter>> = Mutex::new(None);

#[tauri::command]
pub(crate) fn ui_error_log(payload: String) {
    let verdict = LIMITER
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(Limiter::default)
        .check(Instant::now());
    match verdict {
        Verdict::Allow => eprintln!("ev=ui.error payload={}", sanitize(&payload)),
        Verdict::Suppress { report: true } => {
            eprintln!("ev=ui.error_rate_limited limit={MAX_PER_WINDOW} window_s=60")
        }
        Verdict::Suppress { report: false } => {}
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn newlines_are_escaped() {
        assert_eq!(sanitize("a\nb\r\nc\rd"), "a\\nb\\nc\\nd");
    }

    #[test]
    fn short_payload_is_untouched() {
        assert_eq!(sanitize("boom"), "boom");
    }

    #[test]
    fn truncates_on_a_char_boundary() {
        // 'é' is 2 bytes; an odd offset would land mid-char.
        let input = format!("x{}", "é".repeat(MAX_BYTES));
        let out = sanitize(&input);
        assert!(out.ends_with(MARKER));
        let body = out.strip_suffix(MARKER).unwrap();
        assert!(body.len() <= MAX_BYTES);
        assert!(body.chars().skip(1).all(|c| c == 'é'));
    }

    #[test]
    fn limiter_allows_60_suppresses_reports_once_then_recovers() {
        let mut l = Limiter::default();
        let t0 = Instant::now();
        for _ in 0..MAX_PER_WINDOW {
            assert_eq!(l.check(t0), Verdict::Allow);
        }
        assert_eq!(l.check(t0), Verdict::Suppress { report: true });
        assert_eq!(l.check(t0), Verdict::Suppress { report: false });
        let t1 = t0 + WINDOW + Duration::from_secs(1);
        assert_eq!(l.check(t1), Verdict::Allow);
        for _ in 1..MAX_PER_WINDOW {
            assert_eq!(l.check(t1), Verdict::Allow);
        }
        assert_eq!(l.check(t1), Verdict::Suppress { report: true });
    }
}
