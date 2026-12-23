//! The detached host delivers persisted routine notices even with the GUI closed.
use crate::{
    companion_push,
    host_changes::{ChangeWaiter, Wait},
};
use freddai_core::schedules::Notice;
use serde_json::json;
use std::{
    collections::HashSet,
    path::{Path, PathBuf},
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
    if let Err(error) = notify_rust::set_application("com.freddai.desktop") {
        eprintln!("Routine notification setup: {error}");
    }
    start_delivery(
        root.clone(),
        "schedule_notifications",
        "ack_schedule_notification",
        |_, notice| show_on_mac(&notice.title, &notice.body),
    );
    let mut reported = HashSet::new();
    start_delivery(
        root,
        "schedule_phone_notifications",
        "ack_schedule_phone_notification",
        move |root, notice| {
            let kind = phone_kind(notice);
            let errors = match companion_push::notify_routine(
                root,
                kind,
                notice.session.as_deref(),
                &notice.id,
            ) {
                Ok(report) => {
                    if report.sent > 0 {
                        eprintln!(
                            "{}",
                            json!({"event":"routine_phone_notifications.accepted_by_apns","notice":notice.id,"sent":report.sent})
                        );
                    }
                    report
                        .failures
                        .into_iter()
                        .map(|failure| format!("{}: {}", failure.device, failure.error))
                        .collect()
                }
                Err(error) => vec![error],
            };
            for error in errors {
                eprintln!(
                    "{}",
                    json!({"event":"routine_phone_notifications.send_failed","notice":notice.id,"reason":error})
                );
                if reported.insert(error.clone()) {
                    if let Err(display_error) = show_on_mac("Phone notification failed", &error) {
                        eprintln!(
                            "{}",
                            json!({"event":"routine_phone_notifications.display_failed","reason":display_error})
                        );
                    }
                }
            }
            // A relay response may be lost after APNs accepts a push. Retrying a batch can repeat alerts on healthy devices.
            Ok(())
        },
    );
}

fn phone_kind(notice: &Notice) -> &'static str {
    match notice.id.rsplit_once(':').map(|(_, state)| state) {
        Some("done") => "threadDone",
        Some("waiting") => "needsApproval",
        _ => "threadFailed",
    }
}

fn show_on_mac(title: &str, body: &str) -> Result<(), String> {
    notify_rust::Notification::new()
        .summary(title)
        .body(body)
        .show()
        .map(|_| ())
        .map_err(|error| error.to_string())
}

fn start_delivery(
    root: PathBuf,
    fetch: &'static str,
    ack: &'static str,
    mut show: impl FnMut(&Path, &Notice) -> Result<(), String> + Send + 'static,
) {
    std::thread::spawn(move || {
        let mut waiter = ChangeWaiter::new(fetch);
        let host = |method: &str, params: serde_json::Value| {
            freddai_core::host::call(&root, method, params)
        };
        waiter.prime(&host);
        loop {
            let fetched = Instant::now();
            let mut failed = false;
            let result = host(fetch, json!({}))
                .and_then(|value| {
                    serde_json::from_value::<Vec<Notice>>(value).map_err(|error| error.to_string())
                })
                .and_then(|notices| {
                    deliver(
                        &notices,
                        |notice| show(&root, notice),
                        |id| host(ack, json!({"notice":id})).map(|_| ()),
                    )
                });
            if let Err(error) = result {
                eprintln!(
                    "{}",
                    json!({"event":"routine_notifications.delivery_failed","operation":fetch,"reason":error})
                );
                failed = true;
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
                phone_attempted: None,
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
