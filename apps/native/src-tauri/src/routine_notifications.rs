//! The detached host delivers persisted routine notices even with the GUI closed.
use crate::host_changes::{ChangeWaiter, Wait};
use freddai_core::schedules::Notice;
use serde_json::json;
use std::{
    path::PathBuf,
    time::{Duration, Instant},
};

fn deliver(
    notices: &[Notice],
    mut show: impl FnMut(&Notice) -> Result<(), String>,
    mut acknowledge: impl FnMut(&str) -> Result<(), String>,
) -> Result<(), String> {
    for notice in notices {
        show(notice)?;
        acknowledge(&notice.id)?;
    }
    Ok(())
}

/// Longest single wait; the host clamps to 25 s and the client read timeout is 40 s.
const WAIT: Duration = Duration::from_secs(25);
/// Floor between two fetches so a streaming turn (a revision bump per token) cannot turn into a fetch per token.
const MIN_GAP: Duration = Duration::from_secs(1);
/// Old fixed intervals: still used when the host has no `wait_change`, and after a failure.
const POLL: Duration = Duration::from_secs(5);
const FAILURE_BACKOFF: Duration = Duration::from_secs(60);

/// How long to pause before the next fetch given what the last fetch and wait said.
fn pause_after(failed: bool, wait: &Result<Wait, String>, since_fetch: Duration) -> Duration {
    if failed {
        return FAILURE_BACKOFF;
    }
    match wait {
        Ok(Wait::Changed | Wait::Quiet) => MIN_GAP.saturating_sub(since_fetch),
        Ok(Wait::Unsupported) => POLL.saturating_sub(since_fetch),
        Err(_) => POLL,
    }
}

pub fn start(root: PathBuf) {
    std::thread::spawn(move || {
        if let Err(error) = notify_rust::set_application("com.freddai.desktop") {
            eprintln!("Routine notification setup: {error}");
            return;
        }
        let mut waiter = ChangeWaiter::new("routine_notifications");
        let host = |method: &str, params: serde_json::Value| {
            freddai_core::host::call(&root, method, params)
        };
        waiter.prime(&host);
        loop {
            let fetched = Instant::now();
            let mut failed = false;
            match freddai_core::host::call(&root, "schedule_notifications", json!({})) {
                Ok(value) => {
                    if let Ok(notices) = serde_json::from_value::<Vec<Notice>>(value) {
                        if let Err(error) = deliver(
                            &notices,
                            |notice| {
                                notify_rust::Notification::new()
                                    .summary(&notice.title)
                                    .body(&notice.body)
                                    .show()
                                    .map(|_| ())
                                    .map_err(|error| error.to_string())
                            },
                            |id| {
                                freddai_core::host::call(
                                    &root,
                                    "ack_schedule_notification",
                                    json!({"notice":id}),
                                )
                                .map(|_| ())
                            },
                        ) {
                            eprintln!("Routine notification delivery: {error}");
                            failed = true;
                        }
                    }
                }
                Err(error) => eprintln!(
                    "{}",
                    json!({"event":"routine_notifications.fetch_failed","reason":error})
                ),
            }
            // After a failure we sleep the full backoff; otherwise block until the backend changes (or 25 s).
            let wait = if failed {
                Ok(Wait::Quiet)
            } else {
                waiter.wait(&host, WAIT)
            };
            let pause = pause_after(failed, &wait, fetched.elapsed());
            if !pause.is_zero() {
                std::thread::sleep(pause);
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    fn notices() -> Vec<Notice> {
        ["first", "second"]
            .map(|id| Notice {
                id: id.into(),
                title: "Routine".into(),
                body: "Update".into(),
                session: None,
                delivered: false,
            })
            .into()
    }
    #[test]
    fn routine_notifications_ack_only_after_successful_delivery() {
        let calls = std::cell::RefCell::new(Vec::new());
        let result = deliver(
            &notices(),
            |n| {
                calls.borrow_mut().push(format!("show {}", n.id));
                if n.id == "second" {
                    Err("delivery failed".into())
                } else {
                    Ok(())
                }
            },
            |id| {
                calls.borrow_mut().push(format!("ack {id}"));
                Ok(())
            },
        );
        assert!(result.is_err());
        assert_eq!(*calls.borrow(), ["show first", "ack first", "show second"]);
    }
    #[test]
    fn routine_notifications_stop_batch_when_acknowledgement_fails() {
        let mut shown = Vec::new();
        assert!(deliver(
            &notices(),
            |n| {
                shown.push(n.id.clone());
                Ok(())
            },
            |_| Err("host unavailable".into())
        )
        .is_err());
        assert_eq!(shown, ["first"]);
    }
    #[test]
    fn routine_notifications_pause_matches_wait_outcome() {
        let ok = |w| Ok::<Wait, String>(w);
        assert_eq!(
            pause_after(true, &ok(Wait::Changed), Duration::ZERO),
            FAILURE_BACKOFF
        );
        assert_eq!(
            pause_after(false, &ok(Wait::Quiet), Duration::from_secs(25)),
            Duration::ZERO
        );
        assert_eq!(
            pause_after(false, &ok(Wait::Changed), Duration::from_millis(100)),
            Duration::from_millis(900)
        );
        assert_eq!(
            pause_after(false, &ok(Wait::Unsupported), Duration::from_millis(50)),
            Duration::from_millis(4950)
        );
        assert_eq!(
            pause_after(false, &Err("down".into()), Duration::ZERO),
            POLL
        );
    }
}
