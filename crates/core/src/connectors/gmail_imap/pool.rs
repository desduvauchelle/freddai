//! Per-account pool of logged-in `Wire` sessions. Gmail allows 15 simultaneous IMAP connections per account and throttles
//! logins, while `scout_mail` fires up to 6 tool calls at once; so at most `MAX_SESSIONS` sessions exist per account, callers
//! beyond that wait (with a deadline and a loud `imap:` error), healthy sessions are reused, and any session that saw an
//! error is dropped. The special-use mailbox map is cached next to each session.
use super::{ops::Boxes, wire::*};
use std::{
    collections::HashMap,
    sync::{Arc, Condvar, Mutex},
    time::{Duration, Instant},
};

pub const MAX_SESSIONS: usize = 3;
/// A session idle for longer than this is dropped instead of reused.
pub const IDLE_MAX: Duration = Duration::from_secs(60);
/// How long a caller waits for a free session before giving up.
pub const WAIT_MAX: Duration = Duration::from_secs(60);

/// One pooled session with its cached mailbox map.
pub struct Pooled {
    pub wire: Box<dyn Wire>,
    pub boxes: Option<Boxes>,
    since: Instant,
}

#[derive(Default)]
struct Acct {
    idle: Vec<Pooled>,
    /// Idle + checked-out sessions (and sessions being opened).
    live: usize,
    /// Bumped when the account is dropped or its password changes: sessions of an older generation are never reused.
    generation: u64,
}

pub struct Pool {
    state: Mutex<HashMap<String, Acct>>,
    cv: Condvar,
    max: usize,
    idle_max: Duration,
    wait_max: Duration,
}

/// Pools are shared by every connector instance of one data root (`connectors::active` builds a new connector per call).
static POOLS: Mutex<Option<HashMap<String, Arc<Pool>>>> = Mutex::new(None);

pub fn for_root(root: &std::path::Path) -> Arc<Pool> {
    let mut g = POOLS.lock().unwrap_or_else(|e| e.into_inner());
    g.get_or_insert_with(HashMap::new)
        .entry(root.display().to_string())
        .or_insert_with(|| Arc::new(Pool::new(MAX_SESSIONS, IDLE_MAX, WAIT_MAX)))
        .clone()
}

/// A checked-out session. Dropping it returns the session to the pool only when `finish(true)` was called.
pub struct Lease<'a> {
    pool: &'a Pool,
    email: String,
    generation: u64,
    item: Option<Pooled>,
    healthy: bool,
}
impl Lease<'_> {
    pub fn session(&mut self) -> &mut Pooled {
        self.item
            .as_mut()
            .expect("lease holds a session until dropped")
    }
    /// Marks the outcome: only a successful call keeps the session.
    pub fn finish(&mut self, ok: bool) {
        self.healthy = ok;
    }
}
impl Drop for Lease<'_> {
    fn drop(&mut self) {
        let Some(mut item) = self.item.take() else {
            return;
        };
        let discarded = {
            let mut g = self.pool.state.lock().unwrap_or_else(|e| e.into_inner());
            let a = g.entry(self.email.clone()).or_default();
            if self.healthy && a.generation == self.generation {
                item.since = Instant::now();
                a.idle.push(item);
                None
            } else {
                a.live = a.live.saturating_sub(1);
                Some(item)
            }
        };
        self.pool.cv.notify_all();
        drop(discarded); // logs the session out outside the lock
    }
}

impl Pool {
    pub fn new(max: usize, idle_max: Duration, wait_max: Duration) -> Self {
        Pool {
            state: Mutex::new(HashMap::new()),
            cv: Condvar::new(),
            max,
            idle_max,
            wait_max,
        }
    }

    /// Drops every idle session of `email` and makes checked-out ones non-reusable (account removed or password changed).
    pub fn invalidate(&self, email: &str) {
        let drained = {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let a = g.entry(email.to_owned()).or_default();
            a.generation += 1;
            let idle = std::mem::take(&mut a.idle);
            a.live = a.live.saturating_sub(idle.len());
            idle
        };
        self.cv.notify_all();
        drop(drained);
    }

    /// Number of live sessions of `email` (idle + in use); for tests.
    #[cfg(test)]
    pub fn live(&self, email: &str) -> usize {
        self.state
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get(email)
            .map_or(0, |a| a.live)
    }

    /// A session for `email`: a validated idle one, a new one when fewer than `max` exist, else waits.
    pub fn checkout(&self, factory: &dyn WireFactory, email: &str, password: &str) -> R<Lease<'_>> {
        let started = Instant::now();
        loop {
            enum Next {
                Idle(Pooled, u64),
                Open(u64),
                Wait,
            }
            let (next, expired) = {
                let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                let a = g.entry(email.to_owned()).or_default();
                let (fresh, stale): (Vec<_>, Vec<_>) = std::mem::take(&mut a.idle)
                    .into_iter()
                    .partition(|p| p.since.elapsed() < self.idle_max);
                a.idle = fresh;
                a.live = a.live.saturating_sub(stale.len());
                let next = if let Some(p) = a.idle.pop() {
                    Next::Idle(p, a.generation)
                } else if a.live < self.max {
                    a.live += 1;
                    Next::Open(a.generation)
                } else {
                    Next::Wait
                };
                (next, stale)
            };
            if !expired.is_empty() {
                self.cv.notify_all();
            }
            drop(expired);
            match next {
                Next::Idle(mut p, generation) => {
                    // Cheap liveness proof; the session also re-selects its mailbox so it sees the server's current state.
                    match p.wire.noop() {
                        Ok(()) => {
                            p.wire.invalidate_selection();
                            return Ok(self.lease(email, generation, p));
                        }
                        Err(e) => {
                            eprintln!(
                                "{}",
                                serde_json::json!({"event": "imap.pooled_session_discarded", "account": email, "reason": e})
                            );
                            self.release_slot(email);
                            drop(p);
                        }
                    }
                }
                Next::Open(generation) => match factory.open(email, password) {
                    Ok(wire) => {
                        return Ok(self.lease(
                            email,
                            generation,
                            Pooled {
                                wire,
                                boxes: None,
                                since: Instant::now(),
                            },
                        ))
                    }
                    Err(e) => {
                        self.release_slot(email);
                        return Err(e);
                    }
                },
                Next::Wait => {
                    let left = self.wait_max.saturating_sub(started.elapsed());
                    if left.is_zero() {
                        let e = format!(
                            "imap: timed out after {}s waiting for a free Gmail session for {email} (all {} sessions are busy)",
                            self.wait_max.as_secs_f64(),
                            self.max
                        );
                        eprintln!(
                            "{}",
                            serde_json::json!({"event": "imap.pool_wait_timeout", "account": email, "max_sessions": self.max, "waited_ms": started.elapsed().as_millis() as u64})
                        );
                        return Err(e);
                    }
                    let g = self.state.lock().unwrap_or_else(|e| e.into_inner());
                    // Re-check under the lock so a release between the decision above and this wait is not missed.
                    let full = g
                        .get(email)
                        .is_some_and(|a| a.idle.is_empty() && a.live >= self.max);
                    if full {
                        let _ = self
                            .cv
                            .wait_timeout(g, left)
                            .unwrap_or_else(|e| e.into_inner());
                    }
                }
            }
        }
    }

    fn lease(&self, email: &str, generation: u64, item: Pooled) -> Lease<'_> {
        Lease {
            pool: self,
            email: email.to_owned(),
            generation,
            item: Some(item),
            healthy: false,
        }
    }

    fn release_slot(&self, email: &str) {
        {
            let mut g = self.state.lock().unwrap_or_else(|e| e.into_inner());
            let a = g.entry(email.to_owned()).or_default();
            a.live = a.live.saturating_sub(1);
        }
        self.cv.notify_all();
    }
}
