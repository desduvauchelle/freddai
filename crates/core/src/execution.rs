//! Durable execution receipts. A receipt records what the host knows, never promises exactly-once
//! side effects. An interrupted dispatched attempt is uncertain and is never automatically replayed.
use serde::{Deserialize, Serialize};

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum State {
    Accepted,
    Dispatched,
    Waiting,
    Completed,
    Failed,
    Cancelled,
    NotDispatched,
    Uncertain,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Attempt {
    pub id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub request_model: Option<String>,
    pub request_id: Option<String>,
    pub provider: String,
    pub account: String,
    pub owner_host: String,
    pub provider_session: Option<String>,
    pub working_directory: String,
    pub accepted_at: u64,
    pub dispatched_at: Option<u64>,
    pub finished_at: Option<u64>,
    pub state: State,
    /// `user`, `host_upgrade` or `host_shutdown`; persisted before cancellation is signalled.
    pub stop_cause: Option<String>,
    /// Failed/cancelled does not mean an external action was rolled back.
    pub effects_uncertain: bool,
}
impl Attempt {
    pub fn active(&self) -> bool {
        matches!(
            self.state,
            State::Accepted | State::Dispatched | State::Waiting
        )
    }
    pub fn dispatch(&mut self, at: u64) -> Result<(), String> {
        if self.state != State::Accepted || self.stop_cause.is_some() {
            return Err(
                "This execution attempt was already dispatched or settled; it cannot be replayed."
                    .into(),
            );
        }
        self.dispatched_at = Some(at);
        self.state = State::Dispatched;
        self.effects_uncertain = true;
        Ok(())
    }
    pub fn observe(&mut self, status: &str, provider_session: Option<&str>, at: u64) {
        if let Some(handle) = provider_session {
            self.provider_session = Some(handle.into());
        }
        if !self.active() {
            return;
        }
        match status {
            "waiting" => self.state = State::Waiting,
            "running" if self.state == State::Waiting => self.state = State::Dispatched,
            "done" => {
                self.state = State::Completed;
                self.effects_uncertain = false;
                self.finished_at = Some(at);
            }
            "failed" => {
                self.state = State::Failed;
                self.finished_at = Some(at);
            }
            "interrupted" => {
                self.state = if self.stop_cause.as_deref() == Some("user") {
                    State::Cancelled
                } else if self.dispatched_at.is_none() {
                    State::NotDispatched
                } else {
                    State::Uncertain
                };
                self.finished_at = Some(at);
            }
            _ => {}
        }
    }
    pub fn recover(&mut self, at: u64) {
        if self.active() {
            if self.stop_cause.is_none() {
                self.stop_cause = Some("host_shutdown".into());
            }
            self.observe("interrupted", None, at);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn receipt() -> Attempt {
        Attempt {
            request_model: None,
            id: "run".into(),
            request_id: Some("request".into()),
            provider: "fixture".into(),
            account: "a".into(),
            owner_host: "old".into(),
            provider_session: None,
            working_directory: "/work".into(),
            accepted_at: 1,
            dispatched_at: None,
            finished_at: None,
            state: State::Accepted,
            stop_cause: None,
            effects_uncertain: false,
        }
    }
    #[test]
    fn crash_before_dispatch_is_distinct_from_uncertain_execution() {
        let mut accepted = receipt();
        accepted.recover(3);
        assert_eq!(accepted.state, State::NotDispatched);
        assert!(!accepted.effects_uncertain);
        let mut dispatched = receipt();
        dispatched.dispatch(2).unwrap();
        dispatched.recover(3);
        assert_eq!(dispatched.state, State::Uncertain);
        assert!(dispatched.effects_uncertain);
        assert!(dispatched.dispatch(4).is_err());
    }
    #[test]
    fn cancellation_before_dispatch_blocks_provider_send() {
        for cause in ["user", "host_upgrade", "host_shutdown"] {
            let mut attempt = receipt();
            attempt.stop_cause = Some(cause.into());
            assert!(attempt.dispatch(2).is_err());
            assert_eq!(attempt.state, State::Accepted);
            assert!(!attempt.effects_uncertain);
        }
    }
    #[test]
    fn explicit_stop_and_completed_work_never_resume() {
        let mut stopped = receipt();
        stopped.dispatch(2).unwrap();
        stopped.stop_cause = Some("user".into());
        stopped.recover(3);
        assert_eq!(stopped.state, State::Cancelled);
        assert!(stopped.effects_uncertain);
        let mut done = receipt();
        done.dispatch(2).unwrap();
        done.observe("done", Some("native-session"), 3);
        done.recover(4);
        assert_eq!(done.state, State::Completed);
        assert!(!done.effects_uncertain);
        assert_eq!(done.provider_session.as_deref(), Some("native-session"));
    }
}
