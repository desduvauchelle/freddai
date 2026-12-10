//! Backend -> frontend change push. A background thread long-polls the host's `wait_change` and emits
//! `host://changed` {revision, hostId}; the webview then fetches one snapshot instead of polling every 350 ms.
//!
//! Events: `host://changed`, `host://changes-unavailable` {reason} (once per outage), `host://changes-available`.
//! Every failure is a named `ev=host.*` log line; the frontend falls back to polling and tells the user.
use serde_json::{json, Value};
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};
use tauri::{AppHandle, Emitter};

/// At most one `host://changed` per this window (trailing edge: the last change is never dropped).
const COALESCE: Duration = Duration::from_millis(200);
/// Host-side long-poll length. The host clamps to 25 s and the client read timeout is 40 s.
const WAIT_MS: u64 = 20_000;
const BACKOFF_MIN: Duration = Duration::from_secs(1);
const BACKOFF_MAX: Duration = Duration::from_secs(10);
/// A host that is merely (re)starting is not an outage worth telling the user about.
const OUTAGE_GRACE: Duration = Duration::from_secs(3);

pub fn start(app: &AppHandle, root: PathBuf) {
    let app = app.clone();
    std::thread::Builder::new()
        .name("host-changes".into())
        .spawn(move || {
            let mut watcher = Watcher::default();
            loop {
                let call =
                    |method: &str, params: Value| freddai_core::host::call(&root, method, params);
                let emit = |event: &str, payload: Value| {
                    let _ = app.emit(event, payload);
                };
                let pause = watcher.step(&call, &emit);
                if !pause.is_zero() {
                    std::thread::sleep(pause);
                }
            }
        })
        .map_err(|e| {
            eprintln!(
                "{}",
                json!({"event": "host.change_watcher_spawn_failed", "error": e.to_string()})
            )
        })
        .ok();
}

#[derive(Default)]
pub(crate) struct Watcher {
    host_id: Option<String>,
    revision: u64,
    last_emit: Option<Instant>,
    failing_since: Option<Instant>,
    backoff: Option<Duration>,
    outage_announced: bool,
}

impl Watcher {
    /// One loop iteration; returns how long the caller should sleep before the next one.
    pub(crate) fn step(
        &mut self,
        call: &dyn Fn(&str, Value) -> Result<Value, String>,
        emit: &dyn Fn(&str, Value),
    ) -> Duration {
        if self.host_id.is_none() || self.outage_announced {
            // Fresh start or recovering: a host older than this app lacks `wait_change`.
            match call("hello", json!({})) {
                Ok(hello) if hello["wait_change"].as_u64().unwrap_or(0) >= 1 => {}
                Ok(_) => return self.unsupported(emit),
                Err(reason) => return self.failed(&reason, emit),
            }
        }
        let params =
            json!({"hostId": self.host_id, "revision": self.revision, "timeoutMs": WAIT_MS});
        match call("wait_change", params) {
            Ok(reply) => {
                let host_id = reply["hostId"].as_str().map(str::to_owned);
                let revision = reply["revision"].as_u64().unwrap_or(0);
                let restarted = host_id != self.host_id;
                self.recovered(emit);
                self.host_id = host_id;
                self.revision = revision;
                if reply["changed"] == true || restarted {
                    let wait = self
                        .last_emit
                        .map_or(Duration::ZERO, |at| COALESCE.saturating_sub(at.elapsed()));
                    if !wait.is_zero() {
                        std::thread::sleep(wait);
                    }
                    self.last_emit = Some(Instant::now());
                    emit(
                        "host://changed",
                        json!({"revision": revision, "hostId": self.host_id}),
                    );
                }
                Duration::ZERO
            }
            Err(reason) if reason.contains("Unknown host command") => self.unsupported(emit),
            Err(reason) => self.failed(&reason, emit),
        }
    }

    fn unsupported(&mut self, emit: &dyn Fn(&str, Value)) -> Duration {
        if !self.outage_announced {
            eprintln!("{}", json!({"event": "host.change_push_unsupported"}));
            self.outage_announced = true;
            emit(
                "host://changes-unavailable",
                json!({"reason": "unsupported"}),
            );
        }
        // The host may be upgraded under us: look again.
        BACKOFF_MAX
    }

    fn failed(&mut self, reason: &str, emit: &dyn Fn(&str, Value)) -> Duration {
        let since = *self.failing_since.get_or_insert_with(Instant::now);
        let backoff = self
            .backoff
            .map_or(BACKOFF_MIN, |b| (b * 2).min(BACKOFF_MAX));
        self.backoff = Some(backoff);
        eprintln!(
            "{}",
            json!({"event": "host.change_wait_failed", "reason": reason, "retry_ms": backoff.as_millis() as u64})
        );
        if !self.outage_announced && since.elapsed() >= OUTAGE_GRACE {
            self.outage_announced = true;
            emit("host://changes-unavailable", json!({"reason": reason}));
        }
        backoff
    }

    fn recovered(&mut self, emit: &dyn Fn(&str, Value)) {
        self.failing_since = None;
        self.backoff = None;
        if std::mem::take(&mut self.outage_announced) {
            eprintln!("{}", json!({"event": "host.change_push_recovered"}));
            emit("host://changes-available", json!({}));
        }
    }
}

/// Blocking "sleep until the backend changes" for in-process worker loops (routine notices, keep-awake, vault worker).
/// Loops are shaped "do the work, then `wait`": a change that lands while the work runs moves the revision past the
/// one remembered here, so the next `wait` returns at once and nothing is lost. Call `prime` before the first piece
/// of work so even that first window is covered.
pub(crate) struct ChangeWaiter {
    module: &'static str,
    host_id: Option<String>,
    revision: u64,
    unsupported: bool,
}

#[derive(Debug, PartialEq, Eq, Clone, Copy)]
pub(crate) enum Wait {
    /// The revision moved (or the host restarted): re-read.
    Changed,
    /// The wait timed out with nothing new.
    Quiet,
    /// The host has no `wait_change`: the caller must keep its old polling interval.
    Unsupported,
}

pub(crate) type HostCall<'a> = &'a dyn Fn(&str, Value) -> Result<Value, String>;

impl ChangeWaiter {
    pub(crate) fn new(module: &'static str) -> Self {
        Self {
            module,
            host_id: None,
            revision: 0,
            unsupported: false,
        }
    }

    /// Adopts the host's current revision without waiting. Failures are ignored: `wait` retries and reports them.
    pub(crate) fn prime(&mut self, call: HostCall) {
        if self.host_id.is_none() {
            let _ = self.wait(call, Duration::ZERO);
        }
    }

    /// Blocks until the next change or `timeout` (the host clamps to 25 s). `Err` is logged as
    /// `ev=host.change_wait_failed`; the caller applies its own backoff.
    pub(crate) fn wait(&mut self, call: HostCall, timeout: Duration) -> Result<Wait, String> {
        if self.host_id.is_none() || self.unsupported {
            // Fresh start, or re-checking whether an old host was upgraded under us.
            match call("hello", json!({})) {
                Ok(hello) if hello["wait_change"].as_u64().unwrap_or(0) >= 1 => {
                    self.unsupported = false
                }
                Ok(_) => return Ok(self.mark_unsupported()),
                Err(reason) => return Err(self.failed(reason)),
            }
        }
        let params = json!({"hostId": self.host_id, "revision": self.revision, "timeoutMs": timeout.as_millis() as u64});
        match call("wait_change", params) {
            Ok(reply) => {
                let host_id = reply["hostId"].as_str().map(str::to_owned);
                let restarted = host_id != self.host_id;
                self.host_id = host_id;
                self.revision = reply["revision"].as_u64().unwrap_or(0);
                Ok(if reply["changed"] == true || restarted {
                    Wait::Changed
                } else {
                    Wait::Quiet
                })
            }
            Err(reason) if reason.contains("Unknown host command") => Ok(self.mark_unsupported()),
            Err(reason) => Err(self.failed(reason)),
        }
    }

    fn mark_unsupported(&mut self) -> Wait {
        if !self.unsupported {
            self.unsupported = true;
            eprintln!(
                "{}",
                json!({"event": format!("{}.change_wait_unsupported", self.module)})
            );
        }
        Wait::Unsupported
    }

    fn failed(&self, reason: String) -> String {
        eprintln!(
            "{}",
            json!({"event": "host.change_wait_failed", "module": self.module, "reason": reason})
        );
        reason
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::cell::RefCell;

    #[test]
    fn emits_on_change_and_on_host_restart_but_not_on_timeout() {
        let emitted = RefCell::new(Vec::<(String, Value)>::new());
        let emit = |e: &str, p: Value| emitted.borrow_mut().push((e.to_owned(), p));
        let mut w = Watcher::default();
        let hello = |_: &str, _: Value| Ok(json!({"wait_change": 1}));
        let call = |m: &str, p: Value| match m {
            "hello" => hello(m, p),
            _ => Ok(json!({"hostId": "h1", "revision": 5, "changed": false})),
        };
        w.step(&call, &emit);
        // First reply carries a new host id, so it is announced even though `changed` is false.
        assert_eq!(emitted.borrow().len(), 1);
        w.step(&call, &emit);
        assert_eq!(emitted.borrow().len(), 1, "a quiet timeout emits nothing");
        let changed = |m: &str, p: Value| match m {
            "hello" => hello(m, p),
            _ => Ok(json!({"hostId": "h1", "revision": 6, "changed": true})),
        };
        w.step(&changed, &emit);
        assert_eq!(
            emitted.borrow().last().unwrap(),
            &(
                "host://changed".to_owned(),
                json!({"revision": 6, "hostId": "h1"})
            )
        );
    }

    #[test]
    fn unsupported_host_announces_once_and_logs() {
        let emitted = RefCell::new(Vec::<String>::new());
        let emit = |e: &str, _: Value| emitted.borrow_mut().push(e.to_owned());
        let call = |_: &str, _: Value| Ok(json!({"version": "2"}));
        let mut w = Watcher::default();
        assert_eq!(w.step(&call, &emit), BACKOFF_MAX);
        w.step(&call, &emit);
        assert_eq!(*emitted.borrow(), vec!["host://changes-unavailable"]);
    }

    #[test]
    fn outage_is_announced_once_after_grace_and_recovery_is_announced() {
        let emitted = RefCell::new(Vec::<String>::new());
        let emit = |e: &str, _: Value| emitted.borrow_mut().push(e.to_owned());
        let down = |_: &str, _: Value| Err::<Value, _>("Freddai host is unavailable.".to_owned());
        let mut w = Watcher::default();
        assert_eq!(w.step(&down, &emit), BACKOFF_MIN);
        assert_eq!(w.step(&down, &emit), Duration::from_secs(2));
        assert_eq!(w.step(&down, &emit), Duration::from_secs(4));
        assert!(emitted.borrow().is_empty(), "inside the startup grace");
        w.failing_since = Some(Instant::now() - OUTAGE_GRACE);
        w.step(&down, &emit);
        w.step(&down, &emit);
        assert_eq!(*emitted.borrow(), vec!["host://changes-unavailable"]);
        let up = |m: &str, _: Value| match m {
            "hello" => Ok(json!({"wait_change": 1})),
            _ => Ok(json!({"hostId": "h2", "revision": 1, "changed": false})),
        };
        w.step(&up, &emit);
        assert_eq!(
            *emitted.borrow(),
            vec![
                "host://changes-unavailable",
                "host://changes-available",
                "host://changed"
            ]
        );
    }

    #[test]
    fn change_waiter_primes_then_reports_changes_quiet_and_restarts() {
        let revision = std::cell::Cell::new(5u64);
        let host = std::cell::RefCell::new("h1".to_owned());
        let call = |m: &str, p: Value| match m {
            "hello" => Ok(json!({"wait_change": 1})),
            _ => {
                let changed = p["revision"].as_u64() != Some(revision.get())
                    || p["hostId"].as_str() != Some(host.borrow().as_str());
                Ok(
                    json!({"hostId": host.borrow().clone(), "revision": revision.get(), "changed": changed}),
                )
            }
        };
        let mut w = ChangeWaiter::new("test");
        w.prime(&call);
        assert_eq!(w.wait(&call, Duration::from_secs(1)), Ok(Wait::Quiet));
        revision.set(6);
        assert_eq!(w.wait(&call, Duration::from_secs(1)), Ok(Wait::Changed));
        assert_eq!(w.wait(&call, Duration::from_secs(1)), Ok(Wait::Quiet));
        *host.borrow_mut() = "h2".into();
        assert_eq!(w.wait(&call, Duration::from_secs(1)), Ok(Wait::Changed));
    }

    #[test]
    fn change_waiter_falls_back_when_host_lacks_wait_change_and_recovers() {
        let supported = std::cell::Cell::new(false);
        let call = |m: &str, _: Value| match m {
            "hello" => Ok(if supported.get() {
                json!({"wait_change": 1})
            } else {
                json!({"version": "2"})
            }),
            _ => Ok(json!({"hostId": "h", "revision": 1, "changed": false})),
        };
        let mut w = ChangeWaiter::new("test");
        assert_eq!(w.wait(&call, Duration::from_secs(1)), Ok(Wait::Unsupported));
        assert_eq!(w.wait(&call, Duration::from_secs(1)), Ok(Wait::Unsupported));
        supported.set(true);
        assert_eq!(w.wait(&call, Duration::from_secs(1)), Ok(Wait::Changed));
        let old =
            |_: &str, _: Value| Err::<Value, _>("Unknown host command wait_change".to_owned());
        let mut w = ChangeWaiter::new("test");
        w.host_id = Some("h".into());
        assert_eq!(w.wait(&old, Duration::from_secs(1)), Ok(Wait::Unsupported));
        let down = |_: &str, _: Value| Err::<Value, _>("Freddai host is unavailable.".to_owned());
        assert!(
            w.wait(&down, Duration::from_secs(1)).is_err(),
            "an unsupported host is re-probed with hello, so an outage is an error"
        );
    }
}
