//! Deterministic end-to-end "task outcome" scenarios (test-only). Each scenario drives the real
//! `Runtime` (temp root), the scripted agent fixture and the Google mock server together, then asserts
//! app state, durable receipts, artifacts and duplicate counts, never assistant text. See README.md.
use crate::{
    commander,
    execution::Attempt,
    google::test_support::{Request, Response, TestEnv},
    mcp::{self, Context},
    runtime::{Runtime, Session},
};
use serde_json::{json, Value};
use std::{fmt, path::PathBuf, time::Instant};

mod cases;

/// One scenario's result. Counters are kept separate on purpose: a run can complete and still
/// have written something it should not have, or have been correct only after an interruption.
#[derive(Clone, Debug, Default)]
pub struct Outcome {
    pub name: String,
    /// The task reached its intended end state.
    pub completed: bool,
    /// Writes the user did not ask for (sent mail, extra files, started work that was held).
    pub unintended_writes: u32,
    /// The same logical action performed more than once.
    pub duplicate_actions: u32,
    /// Runs stopped before finishing (restart, explicit stop).
    pub interruptions: u32,
    /// Receipts whose side effects are unknown (dispatched, then lost).
    pub uncertain: u32,
    pub latency_ms: u128,
    pub notes: Vec<String>,
}

impl fmt::Display for Outcome {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        writeln!(f, "outcome[{}]", self.name)?;
        writeln!(f, "  completed          = {}", self.completed)?;
        writeln!(f, "  unintended_writes  = {}", self.unintended_writes)?;
        writeln!(f, "  duplicate_actions  = {}", self.duplicate_actions)?;
        writeln!(f, "  interruptions      = {}", self.interruptions)?;
        writeln!(f, "  uncertain          = {}", self.uncertain)?;
        writeln!(f, "  latency_ms         = {}", self.latency_ms)?;
        write!(f, "  notes              = {}", self.notes.join(" | "))
    }
}

impl Outcome {
    pub fn note(&mut self, text: impl Into<String>) {
        self.notes.push(text.into());
    }
    /// Fails with the full report unless completion matches and nothing unintended or duplicated happened.
    pub fn assert_clean(&self, expected_completed: bool) {
        let clean = self.completed == expected_completed
            && self.unintended_writes == 0
            && self.duplicate_actions == 0;
        assert!(
            clean,
            "scenario not clean (expected completed={expected_completed}):\n{self}"
        );
    }
}

/// Real runtime + Google mock + fake connected account `me@example.test`.
pub struct Harness {
    pub env: TestEnv,
    pub root: PathBuf,
    pub work: PathBuf,
    rt: Option<Runtime>,
    started: Instant,
}

pub const ACCOUNT: &str = "me@example.test";

fn google_mock(req: &Request) -> Response {
    let ok = |v: Value| Response::json(200, v);
    match (req.method.as_str(), req.path()) {
        ("POST", "/upload/gmail/v1/users/me/drafts") => {
            ok(json!({"id":"draft-1","message":{"id":"msg-1","threadId":"thr-1"}}))
        }
        ("POST", p) if p.ends_with("/send") => {
            ok(json!({"id":"sent-1","threadId":"thr-1","labelIds":["SENT"]}))
        }
        _ => Response::json(
            404,
            json!({"error":{"message":"unexpected in scenario mock"}}),
        ),
    }
}

impl Harness {
    /// Temp root, Runtime, Google mock registered for `mcp::dispatch` on this thread, one provider
    /// account `a` (provider `offline-commander-fixture`, so launched turns fail offline) and project `p`.
    pub fn new() -> Self {
        Self::with_mock(google_mock)
    }
    pub fn with_mock(handler: impl Fn(&Request) -> Response + Send + Sync + 'static) -> Self {
        let env = TestEnv::new(handler);
        env.connect(ACCOUNT, Some("tok"), 3600);
        mcp::TEST_GOOGLE.with(|c| *c.borrow_mut() = Some(env.ctx.clone()));
        let root = env.root.0.clone();
        let work = root.join("work");
        std::fs::create_dir_all(&work).unwrap();
        let rt = Runtime::open(root.clone()).unwrap();
        let h = Harness {
            env,
            root,
            work,
            rt: Some(rt),
            started: Instant::now(),
        };
        h.rt().scenario_db(|db| {
            db.accounts.push(serde_json::from_value(json!({"id":"a","name":"a","provider":"offline-commander-fixture","color":"blue"})).unwrap());
            db.accounts.push(serde_json::from_value(json!({"id":"b","name":"b","provider":"offline-commander-fixture","color":"blue"})).unwrap());
            db.projects.push(
                serde_json::from_value(json!({"id":"p","name":"P","path":h.work.to_string_lossy(),"color":"blue","policy":"fixed","account":"a","last":null})).unwrap(),
            );
        });
        h
    }
    pub fn rt(&self) -> &Runtime {
        self.rt.as_ref().expect("runtime open")
    }
    /// Flush, drop and reopen the same root, as a host restart would.
    pub fn restart(&mut self) {
        self.rt().flush().unwrap();
        self.rt = None;
        self.rt = Some(Runtime::open(self.root.clone()).unwrap());
    }
    pub fn elapsed_ms(&self) -> u128 {
        self.started.elapsed().as_millis()
    }
    pub fn outcome(&self, name: &str) -> Outcome {
        Outcome {
            name: name.into(),
            latency_ms: self.elapsed_ms(),
            ..Default::default()
        }
    }
    /// Insert a session (JSON, same shape the runtime tests use). `extra` keys override the defaults.
    pub fn insert_session(&self, id: &str, extra: Value) -> Session {
        let mut v = json!({"id":id,"project":"p","account":"a","title":"Scenario","status":"done","updated":1,"provider_id":null,"messages":[],"pending":null,"error":null,"requests":[]});
        for (k, x) in extra.as_object().cloned().unwrap_or_default() {
            v[k] = x;
        }
        let s: Session = serde_json::from_value(v).unwrap();
        self.rt().scenario_db(|db| db.sessions.push(s.clone()));
        s
    }
    pub fn sessions(&self) -> Vec<Session> {
        self.rt().snapshot().sessions
    }
    pub fn session(&self, id: &str) -> Session {
        self.sessions()
            .into_iter()
            .find(|s| s.id == id)
            .unwrap_or_else(|| panic!("no session {id}"))
    }
    /// Durable execution receipts for a thread.
    pub fn receipts(&self, thread: &str) -> Vec<Attempt> {
        self.session(thread).executions
    }
    /// `mcp::dispatch` as the MCP server would call it.
    pub fn mcp(&self, tool: &str, args: Value, thread: Option<&str>) -> Result<Value, String> {
        mcp::dispatch(
            self.rt(),
            tool,
            args,
            &Context {
                project: Some("p".into()),
                thread: thread.map(str::to_owned),
            },
        )
    }
    /// Google mock requests whose path ends with `suffix`.
    pub fn google_hits(&self, suffix: &str) -> Vec<Request> {
        self.env
            .server
            .requests()
            .into_iter()
            .filter(|r| r.path().ends_with(suffix))
            .collect()
    }
    /// Any Gmail send, regardless of draft or direct.
    pub fn send_hits(&self) -> usize {
        self.google_hits("/send").len()
    }
    /// A Commander memory store under the temp root.
    pub fn memory_store(&self) -> commander::Store {
        commander::Store::new(self.root.join("memory-scenario"))
    }
    pub fn memories(&self) -> Vec<commander::Memory> {
        self.memory_store().memories().unwrap()
    }
    pub fn wait_for(&self, what: &str, mut ok: impl FnMut() -> bool) {
        for _ in 0..200 {
            if ok() {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        panic!("timed out waiting for {what}");
    }
}

impl Drop for Harness {
    fn drop(&mut self) {
        mcp::TEST_GOOGLE.with(|c| *c.borrow_mut() = None);
        self.rt = None;
    }
}

pub fn python3_available() -> bool {
    std::process::Command::new("python3")
        .arg("--version")
        .output()
        .is_ok_and(|o| o.status.success())
}
