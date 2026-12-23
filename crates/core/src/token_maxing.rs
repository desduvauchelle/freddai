//! Token Maxing: opt-in use of subscription quota that would otherwise expire at its reset.
//!
//! When a selected account's weekly quota resets within the configured window (10 hours by default) and it still has
//! more than the reserve left (5% by default), Freddai starts ONE marked backlog to-do at a time on exactly that account,
//! watches it, and stops it at the reserve, at the reset, on a stale reading, on its budget, or when interactive work
//! needs the account. Off by default; a dry run decides and reports but starts nothing.
//!
//! Layout: pure decisions (`plan`, `stop_reason`) take the time and every reading as plain data; `tick_world` runs one
//! step against a [`World`]; `RuntimeWorld` binds it to the real runtime. The numbers and the freshness rule come from
//! `routing` and the windows from `task_agents`, so this never drifts from normal routing.
use crate::commander::{write_atomic, Store};
use crate::usage::UsageWindow;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::BTreeMap,
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

/// `Origin::kind` of every thread Token Maxing starts.
pub const ORIGIN_KIND: &str = "token_maxing";
const SETTINGS_FILE: &str = "token_maxing.json";
const STATE_FILE: &str = "token_maxing_state.json";
/// Exists exactly while one Token Maxing task is claimed. Created with `create_new`, so two ticks (or two host
/// processes) can never both claim.
const CLAIM_FILE: &str = "token_maxing.claim";
/// Points above the reserve needed to start a task: what one run in flight is assumed to hold.
pub const MIN_START_POINTS: f64 = crate::routing::LEASE_POINTS;
/// A running task is stopped when the newest reading is older than this.
pub const RUNNING_STALE_SECS: u64 = 2 * crate::routing::STALE_AFTER_SECS;
/// A claim without a thread is abandoned after this long (the start never landed).
const CLAIM_START_GRACE_SECS: i64 = 120;
/// A failed task is not started again after this many failures.
pub const MAX_FAILURES: u32 = 2;
/// A stopped task is continued at most this many times.
pub const MAX_RESUMES: u32 = 3;
/// A stopped task is not continued sooner than this: its stopped turn must have fully shut down first.
pub const STOP_SETTLE_SECS: i64 = 60;
const LOG_CAP: usize = 60;
/// The host calls `tick` every 2 seconds; the work runs at most this often.
const TICK_EVERY_SECS: u64 = 30;
/// One tick at a time in this process (the claim file covers other processes).
static TICK_LOCK: Mutex<()> = Mutex::new(());
static FILE_LOCK: Mutex<()> = Mutex::new(());

// ---------------------------------------------------------------- settings

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub enabled: bool,
    pub paused: bool,
    /// Decide and report, start nothing.
    pub dry_run: bool,
    /// Subscriptions that may be used up. Nothing else is ever touched.
    pub accounts: Vec<String>,
    pub hours_before_reset: f64,
    pub reserve_percent: f64,
    /// A task is stopped after this long.
    pub max_task_minutes: u32,
    /// A task is stopped after using this many percentage points of the account.
    pub max_task_points: f64,
    /// Tasks started per account per quota window.
    pub max_tasks_per_window: u32,
    /// Marked to-dos, most important first.
    pub marks: Vec<String>,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: false,
            paused: false,
            dry_run: true,
            accounts: Vec::new(),
            hours_before_reset: 10.0,
            reserve_percent: crate::routing::RESERVE_POINTS,
            max_task_minutes: 45,
            max_task_points: 10.0,
            max_tasks_per_window: 4,
            marks: Vec::new(),
        }
    }
}
pub fn validate(s: &Settings) -> Result<(), String> {
    let range = |name: &str, v: f64, lo: f64, hi: f64| {
        if v.is_finite() && v >= lo && v <= hi {
            Ok(())
        } else {
            Err(format!("{name} must be between {lo} and {hi}, got {v}"))
        }
    };
    range("hoursBeforeReset", s.hours_before_reset, 1.0, 72.0)?;
    // Never below what normal routing keeps back.
    range(
        "reservePercent",
        s.reserve_percent,
        crate::routing::RESERVE_POINTS,
        90.0,
    )?;
    range("maxTaskMinutes", s.max_task_minutes as f64, 5.0, 240.0)?;
    range("maxTaskPoints", s.max_task_points, 1.0, 50.0)?;
    range("maxTasksPerWindow", s.max_tasks_per_window as f64, 1.0, 20.0)?;
    let mut seen = std::collections::BTreeSet::new();
    if !s.marks.iter().all(|m| !m.is_empty() && seen.insert(m)) {
        return Err("marks must be unique to-do ids".into());
    }
    Ok(())
}
fn read_json<T: for<'de> Deserialize<'de> + Default>(dir: &Path, file: &str) -> Result<T, String> {
    match fs::read(dir.join(file)) {
        Ok(b) if b.iter().all(u8::is_ascii_whitespace) => Ok(T::default()),
        Ok(b) => serde_json::from_slice(&b)
            .map_err(|e| format!("Cannot read {file} (left untouched): {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(T::default()),
        Err(e) => Err(format!("Cannot read {file}: {e}")),
    }
}
fn write_json<T: Serialize>(dir: &Path, file: &str, value: &T) -> Result<(), String> {
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    write_atomic(
        &dir.join(file),
        &serde_json::to_vec_pretty(value).map_err(|e| e.to_string())?,
    )
}
pub fn load_settings(dir: &Path) -> Result<Settings, String> {
    let s: Settings = read_json(dir, SETTINGS_FILE)?;
    validate(&s).map_err(|e| format!("Invalid {SETTINGS_FILE}: {e}"))?;
    Ok(s)
}
pub fn save_settings(dir: &Path, raw: &Value) -> Result<Settings, String> {
    let s: Settings =
        serde_json::from_value(raw.clone()).map_err(|e| format!("Invalid settings: {e}"))?;
    validate(&s)?;
    let _g = FILE_LOCK.lock().unwrap();
    write_json(dir, SETTINGS_FILE, &s)?;
    Ok(s)
}

// ---------------------------------------------------------------- state

/// What Token Maxing did with one marked to-do.
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct Item {
    pub thread: Option<String>,
    pub account: Option<String>,
    /// `running`, `stopped` (by Token Maxing; may continue), `stopped_by_user`, `waiting_user`, `finished`, `failed`.
    pub status: String,
    pub failures: u32,
    pub resumes: u32,
    pub note: Option<String>,
    /// When Token Maxing last stopped it (epoch seconds).
    pub stopped_at: Option<i64>,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct WindowCount {
    pub account: String,
    pub reset_at: i64,
    pub started: u32,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct LogEntry {
    pub at: i64,
    pub event: String,
    pub text: String,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq, Default)]
#[serde(rename_all = "camelCase", default)]
pub struct State {
    pub items: BTreeMap<String, Item>,
    pub windows: Vec<WindowCount>,
    pub log: Vec<LogEntry>,
}
impl State {
    fn note(&mut self, at: i64, event: &str, text: impl Into<String>) {
        let text = text.into();
        // The same line is not repeated every tick.
        if self
            .log
            .last()
            .is_some_and(|l| l.event == event && l.text == text)
        {
            return;
        }
        self.log.push(LogEntry {
            at,
            event: event.into(),
            text,
        });
        let extra = self.log.len().saturating_sub(LOG_CAP);
        self.log.drain(..extra);
    }
    fn started_in_window(&self, account: &str, reset_at: i64) -> u32 {
        self.windows
            .iter()
            .find(|w| w.account == account && same_window(w.reset_at, reset_at))
            .map_or(0, |w| w.started)
    }
    fn count_start(&mut self, account: &str, reset_at: i64) {
        // Counts of windows that are over are dropped: after a rollover the account starts from zero.
        self.windows
            .retain(|w| w.account != account || same_window(w.reset_at, reset_at));
        match self.windows.iter_mut().find(|w| w.account == account) {
            Some(w) => w.started += 1,
            None => self.windows.push(WindowCount {
                account: account.into(),
                reset_at,
                started: 1,
            }),
        }
    }
}
/// Providers report the same reset with a little jitter.
fn same_window(a: i64, b: i64) -> bool {
    (a - b).abs() <= 600
}
/// The one task in flight.
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    pub todo: String,
    pub title: String,
    pub project: String,
    pub account: String,
    pub thread: Option<String>,
    pub request_id: String,
    pub started_at: i64,
    pub reset_at: i64,
    pub remaining_at_start: f64,
}
fn read_claim(dir: &Path) -> Result<Option<Claim>, String> {
    match fs::read(dir.join(CLAIM_FILE)) {
        // Just created by another tick and not written yet: claimed, details unknown.
        Ok(b) if b.iter().all(u8::is_ascii_whitespace) => Err("claim is being written".into()),
        Ok(b) => serde_json::from_slice(&b)
            .map(Some)
            .map_err(|e| format!("Cannot read {CLAIM_FILE} (left untouched): {e}")),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("Cannot read {CLAIM_FILE}: {e}")),
    }
}
/// Atomic: true only for the one caller that created the file.
fn acquire_claim(dir: &Path, claim: &Claim) -> Result<bool, String> {
    use std::io::Write;
    fs::create_dir_all(dir).map_err(|e| e.to_string())?;
    match fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(dir.join(CLAIM_FILE))
    {
        Ok(mut f) => f
            .write_all(&serde_json::to_vec_pretty(claim).map_err(|e| e.to_string())?)
            .and_then(|_| f.sync_all())
            .map(|_| true)
            .map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => Ok(false),
        Err(e) => Err(e.to_string()),
    }
}
fn release_claim(dir: &Path) {
    let _ = fs::remove_file(dir.join(CLAIM_FILE));
}

// ---------------------------------------------------------------- inputs

/// One account's usage as the decision sees it. `Known` windows are already narrowed to the model the task runs on.
#[derive(Clone, Debug)]
pub enum Reading {
    Known { windows: Vec<UsageWindow>, age_s: u64 },
    Unknown(String),
    AuthExpired,
    /// No quota to read (local or pay per use): never used for Token Maxing.
    Unmetered,
}
#[derive(Clone, Debug)]
pub struct AccountInput {
    pub id: String,
    pub name: String,
    pub disabled: bool,
    pub reading: Reading,
    /// Points normal routing already holds on this account (scheduled runs due before the reset, other runs in flight).
    pub held: f64,
    /// Turns the user started that are running on this account right now.
    pub interactive: usize,
}
#[derive(Clone, Debug, Default)]
pub struct TodoInput {
    pub id: String,
    pub title: String,
    pub description: Option<String>,
    pub project: Option<String>,
    pub status: String,
    pub thread: Option<String>,
}
#[derive(Clone, Debug, Default)]
pub struct ProjectInput {
    pub id: String,
    pub name: String,
    /// Other threads running in this project right now.
    pub busy: usize,
    /// Why the autonomy policy does not allow an automatic start here (`None` = allowed).
    pub hold: Option<String>,
}
#[derive(Clone, Debug, Default)]
pub struct Inputs {
    pub accounts: Vec<AccountInput>,
    pub todos: Vec<TodoInput>,
    pub projects: Vec<ProjectInput>,
}

// ---------------------------------------------------------------- decisions

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AccountVerdict {
    pub account: String,
    pub name: String,
    pub eligible: bool,
    /// `ok` or why not: `missing`, `disabled`, `sign_in`, `unmetered`, `unread`, `stale`, `no_reset`,
    /// `outside_window`, `reserve`, `low_headroom`, `interactive`.
    pub code: &'static str,
    pub reason: String,
    /// Lowest remaining percent over every window that applies.
    pub remaining: Option<f64>,
    /// The window that is lowest.
    pub tightest: Option<String>,
    /// When the weekly quota resets (epoch seconds).
    pub reset_at: Option<i64>,
    pub resets_in_s: Option<i64>,
    pub age_s: Option<u64>,
    /// Points that may still be used: remaining, minus what routing holds, minus the reserve.
    pub budget: Option<f64>,
}
fn pct(v: f64) -> String {
    format!("{}%", v.round() as i64)
}
fn span(seconds: i64) -> String {
    match seconds {
        s if s >= 2 * 86_400 => format!("{} days", s / 86_400),
        s if s >= 3_600 => format!("{}h", s / 3_600),
        s => format!("{}m", (s / 60).max(1)),
    }
}
/// Whether `a` may take a Token Maxing task at `now` (epoch seconds), and why not.
pub fn judge_account(now: i64, s: &Settings, id: &str, a: Option<&AccountInput>) -> AccountVerdict {
    let mut v = AccountVerdict {
        account: id.into(),
        name: a.map_or_else(|| id.to_owned(), |a| a.name.clone()),
        eligible: false,
        code: "missing",
        reason: "This account no longer exists.".into(),
        remaining: None,
        tightest: None,
        reset_at: None,
        resets_in_s: None,
        age_s: None,
        budget: None,
    };
    let Some(a) = a else { return v };
    let no = |v: &mut AccountVerdict, code: &'static str, reason: String| {
        v.code = code;
        v.reason = reason;
    };
    if a.disabled {
        no(&mut v, "disabled", "This account is turned off.".into());
        return v;
    }
    let (windows, age_s) = match &a.reading {
        Reading::AuthExpired => {
            no(&mut v, "sign_in", "Sign-in needed; usage cannot be read.".into());
            return v;
        }
        Reading::Unmetered => {
            no(&mut v, "unmetered", "No subscription quota to use up.".into());
            return v;
        }
        Reading::Unknown(why) => {
            no(&mut v, "unread", format!("Usage could not be read ({why})."));
            return v;
        }
        Reading::Known { windows, .. } if windows.is_empty() => {
            no(&mut v, "unread", "No usage window was reported.".into());
            return v;
        }
        Reading::Known { windows, age_s } => (windows, *age_s),
    };
    v.age_s = Some(age_s);
    let left = |w: &UsageWindow| (100.0 - w.used_percent).clamp(0.0, 100.0);
    let tight = windows
        .iter()
        .min_by(|a, b| left(a).total_cmp(&left(b)))
        .unwrap();
    let remaining = left(tight);
    v.remaining = Some(remaining);
    v.tightest = Some(tight.label.clone());
    v.reset_at = crate::task_agents::surplus_reset_at(windows);
    v.resets_in_s = v.reset_at.map(|at| at - now);
    // A window whose reset time has passed was read before the rollover: it says nothing about the new window.
    let rolled = windows.iter().any(|w| w.resets_at.is_some_and(|at| at <= now));
    if rolled || !crate::routing::is_verified(Some(age_s)) {
        no(
            &mut v,
            "stale",
            if rolled {
                "The last reading is from before the reset; waiting for a new one.".into()
            } else {
                format!(
                    "The last reading is {} old ({} left then); a reading at most {} old is needed.",
                    span(age_s as i64),
                    pct(remaining),
                    span(crate::routing::STALE_AFTER_SECS as i64)
                )
            },
        );
        return v;
    }
    let Some(resets_in) = v.resets_in_s else {
        no(&mut v, "no_reset", "No weekly reset time was reported.".into());
        return v;
    };
    let window_s = (s.hours_before_reset * 3_600.0) as i64;
    if resets_in > window_s {
        no(
            &mut v,
            "outside_window",
            format!(
                "Resets in {}; Token Maxing starts {} before the reset.",
                span(resets_in),
                span(window_s)
            ),
        );
        return v;
    }
    let budget = remaining - a.held - s.reserve_percent;
    v.budget = Some(budget.max(0.0));
    if remaining <= s.reserve_percent {
        no(
            &mut v,
            "reserve",
            format!(
                "{} left on {}; the {} reserve is kept.",
                pct(remaining),
                tight.label,
                pct(s.reserve_percent)
            ),
        );
        return v;
    }
    if budget < MIN_START_POINTS {
        let held = if a.held > 0.0 {
            format!(" with {} points held for other work", a.held.round() as i64)
        } else {
            String::new()
        };
        no(
            &mut v,
            "low_headroom",
            format!(
                "{} left on {}{held}: less than {} points above the {} reserve.",
                pct(remaining),
                tight.label,
                MIN_START_POINTS as i64,
                pct(s.reserve_percent)
            ),
        );
        return v;
    }
    if a.interactive > 0 {
        no(
            &mut v,
            "interactive",
            "You are working on this account right now.".into(),
        );
        return v;
    }
    v.eligible = true;
    v.code = "ok";
    v.reason = format!(
        "{} left, resets in {}; {} points can be used.",
        pct(remaining),
        span(resets_in),
        budget.floor() as i64
    );
    v
}

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct ItemVerdict {
    pub todo: String,
    pub title: String,
    pub project: Option<String>,
    pub project_name: Option<String>,
    pub eligible: bool,
    /// `ok` or why not: `gone`, `closed`, `no_project`, `autonomy`, `project_busy`, `in_progress`, `waiting_user`,
    /// `finished`, `failed`, `stopped_by_user`, `resume_cap`, `settling`, `bound_account`, `running`.
    pub code: &'static str,
    pub reason: String,
    pub thread: Option<String>,
    /// Set when the task was started before and may only continue on this account.
    pub bound_account: Option<String>,
}
pub fn judge_item(now: i64, todo_id: &str, inputs: &Inputs, state: &State) -> ItemVerdict {
    let todo = inputs.todos.iter().find(|t| t.id == todo_id);
    let item = state.items.get(todo_id);
    let project = todo
        .and_then(|t| t.project.as_deref())
        .and_then(|id| inputs.projects.iter().find(|p| p.id == id));
    let mut v = ItemVerdict {
        todo: todo_id.into(),
        title: todo.map_or_else(|| "(removed to-do)".to_owned(), |t| t.title.clone()),
        project: todo.and_then(|t| t.project.clone()),
        project_name: project.map(|p| p.name.clone()),
        eligible: false,
        code: "gone",
        reason: "This to-do no longer exists.".into(),
        thread: item.and_then(|i| i.thread.clone()),
        bound_account: None,
    };
    let Some(todo) = todo else { return v };
    let no = |v: &mut ItemVerdict, code: &'static str, reason: String| {
        v.code = code;
        v.reason = reason;
    };
    let status = item.map_or("", |i| i.status.as_str());
    match status {
        "finished" => {
            no(&mut v, "finished", "Finished; waiting for your review.".into());
            return v;
        }
        "waiting_user" => {
            no(&mut v, "waiting_user", "Waiting for your answer in its thread.".into());
            return v;
        }
        "stopped_by_user" => {
            no(&mut v, "stopped_by_user", "You stopped it; it is not started again.".into());
            return v;
        }
        _ => {}
    }
    if matches!(todo.status.as_str(), "done" | "dropped" | "needs_review") {
        no(&mut v, "closed", format!("The to-do is {}.", todo.status.replace('_', " ")));
        return v;
    }
    let ours = item.and_then(|i| i.thread.as_deref());
    if (todo.status == "in_progress" || todo.thread.is_some())
        && (ours.is_none() || todo.thread.as_deref() != ours)
    {
        no(&mut v, "in_progress", "Already being worked on in another thread.".into());
        return v;
    }
    if item.is_some_and(|i| i.failures >= MAX_FAILURES) {
        no(&mut v, "failed", format!("Failed {MAX_FAILURES} times; it needs a look."));
        return v;
    }
    if item.is_some_and(|i| i.resumes >= MAX_RESUMES) {
        no(&mut v, "resume_cap", format!("Stopped and continued {MAX_RESUMES} times; it needs a look."));
        return v;
    }
    if item.is_some_and(|i| i.stopped_at.is_some_and(|at| now - at < STOP_SETTLE_SECS)) {
        no(&mut v, "settling", "Just stopped; it can continue in a minute.".into());
        return v;
    }
    let Some(project) = project else {
        no(&mut v, "no_project", "No project is set on this to-do.".into());
        return v;
    };
    if let Some(hold) = &project.hold {
        no(&mut v, "autonomy", format!("Autonomy policy: {hold}."));
        return v;
    }
    if project.busy > 0 {
        no(&mut v, "project_busy", "Another thread is working in this project.".into());
        return v;
    }
    v.bound_account = item.filter(|i| i.thread.is_some()).and_then(|i| i.account.clone());
    v.eligible = true;
    v.code = "ok";
    v.reason = if v.bound_account.is_some() {
        "Ready to continue.".into()
    } else {
        "Ready.".into()
    };
    v
}

#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Next {
    pub todo: String,
    pub title: String,
    pub project: String,
    pub project_name: String,
    pub account: String,
    pub account_name: String,
    pub reset_at: i64,
    pub remaining: f64,
    pub budget: f64,
    /// The thread to continue, when the task was stopped earlier.
    pub resume: Option<String>,
}
#[derive(Clone, Serialize, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Plan {
    pub accounts: Vec<AccountVerdict>,
    pub items: Vec<ItemVerdict>,
    pub next: Option<Next>,
    /// Why nothing starts now (`None` when `next` would start).
    pub idle: Option<String>,
}
/// The whole decision at `now`: every selected account and marked to-do with its verdict, and what would start.
/// Starts nothing and reads nothing; `claimed` is the task already in flight.
pub fn plan(now: i64, s: &Settings, state: &State, inputs: &Inputs, claimed: Option<&Claim>) -> Plan {
    let mut accounts: Vec<AccountVerdict> = s
        .accounts
        .iter()
        .map(|id| judge_account(now, s, id, inputs.accounts.iter().find(|a| &a.id == id)))
        .collect();
    let mut items: Vec<ItemVerdict> = s.marks.iter().map(|id| judge_item(now, id, inputs, state)).collect();
    if let Some(c) = claimed {
        for i in items.iter_mut().filter(|i| i.todo == c.todo) {
            i.eligible = false;
            i.code = "running";
            i.reason = "Running now.".into();
        }
    }
    // The account whose quota is lost first goes first.
    let mut order: Vec<usize> = (0..accounts.len()).filter(|n| accounts[*n].eligible).collect();
    order.sort_by_key(|n| accounts[*n].reset_at.unwrap_or(i64::MAX));
    let mut next = None;
    let mut capped = Vec::new();
    for n in order {
        let a = &accounts[n];
        let reset_at = a.reset_at.unwrap_or(0);
        if state.started_in_window(&a.account, reset_at) >= s.max_tasks_per_window {
            capped.push(n);
            continue;
        }
        // A task that already ran somewhere only ever continues on that same account.
        let found = items.iter().find(|i| {
            i.eligible && i.bound_account.as_ref().is_none_or(|bound| bound == &a.account)
        });
        if let Some(i) = found {
            next = Some(Next {
                todo: i.todo.clone(),
                title: i.title.clone(),
                project: i.project.clone().unwrap_or_default(),
                project_name: i.project_name.clone().unwrap_or_default(),
                account: a.account.clone(),
                account_name: a.name.clone(),
                reset_at,
                remaining: a.remaining.unwrap_or(0.0),
                budget: a.budget.unwrap_or(0.0),
                resume: i.bound_account.as_ref().and(i.thread.clone()),
            });
            break;
        }
    }
    for n in capped {
        accounts[n].eligible = false;
        accounts[n].code = "window_cap";
        accounts[n].reason = format!(
            "{} tasks were already started before this reset (the limit).",
            s.max_tasks_per_window
        );
    }
    // A task bound to an account that cannot take it says so, instead of looking ready.
    for i in items.iter_mut().filter(|i| i.eligible) {
        if let Some(bound) = &i.bound_account {
            if !accounts.iter().any(|a| a.eligible && &a.account == bound) {
                let name = accounts
                    .iter()
                    .find(|a| &a.account == bound)
                    .map_or(bound.as_str(), |a| a.name.as_str());
                i.eligible = false;
                i.code = "bound_account";
                i.reason = format!(
                    "Started on {name} and only continues there; it is never moved to another account."
                );
            }
        }
    }
    let idle = if !s.enabled {
        Some("Token Maxing is off.".to_owned())
    } else if s.paused {
        Some("Paused.".to_owned())
    } else if let Some(c) = claimed {
        Some(format!("One task at a time: \"{}\" is running.", c.title))
    } else if s.accounts.is_empty() {
        Some("No subscription is selected.".to_owned())
    } else if s.marks.is_empty() {
        Some("No to-do is marked.".to_owned())
    } else if next.is_some() {
        None
    } else if !accounts.iter().any(|a| a.eligible) {
        Some("No selected subscription can be used right now.".to_owned())
    } else {
        Some("No marked to-do can start right now.".to_owned())
    };
    if idle.is_some() {
        next = next.filter(|_| !s.enabled || s.paused);
    }
    Plan {
        accounts,
        items,
        next,
        idle,
    }
}
/// Why the running task must stop now (`None` = keep going). `a` is its account with the newest reading, with the
/// task's own run left out of `held` and `interactive`.
pub fn stop_reason(
    now: i64,
    s: &Settings,
    claim: &Claim,
    a: Option<&AccountInput>,
) -> Option<(&'static str, String)> {
    if !s.enabled {
        return Some(("turned_off", "Token Maxing was turned off.".into()));
    }
    if s.paused {
        return Some(("paused", "Token Maxing was paused.".into()));
    }
    if !s.accounts.contains(&claim.account) {
        return Some(("deselected", "The subscription was deselected.".into()));
    }
    let Some(a) = a.filter(|a| !a.disabled) else {
        return Some(("account_gone", "The account is no longer available.".into()));
    };
    if now >= claim.reset_at {
        return Some(("reset", "The quota reset; normal routing is back.".into()));
    }
    let Reading::Known { windows, age_s } = &a.reading else {
        return Some(("stale", "Usage can no longer be read.".into()));
    };
    if windows.is_empty() || *age_s > RUNNING_STALE_SECS {
        return Some((
            "stale",
            format!("The newest usage reading is {} old.", span(*age_s as i64)),
        ));
    }
    if windows.iter().any(|w| w.resets_at.is_some_and(|at| at <= now)) {
        return Some(("reset", "The quota reset; normal routing is back.".into()));
    }
    let remaining = windows
        .iter()
        .map(|w| (100.0 - w.used_percent).clamp(0.0, 100.0))
        .fold(100.0, f64::min);
    if remaining - a.held <= s.reserve_percent {
        return Some((
            "reserve",
            format!("{} left; the {} reserve is kept.", pct(remaining), pct(s.reserve_percent)),
        ));
    }
    if claim.remaining_at_start - remaining >= s.max_task_points {
        return Some((
            "usage_budget",
            format!("The task used its {} point budget.", s.max_task_points.round() as i64),
        ));
    }
    if now - claim.started_at >= s.max_task_minutes as i64 * 60 {
        return Some((
            "time_budget",
            format!("The task used its {} minute budget.", s.max_task_minutes),
        ));
    }
    if a.interactive > 0 {
        return Some(("yield", "You started working on this account.".into()));
    }
    None
}

// ---------------------------------------------------------------- engine

#[derive(Clone, Debug, PartialEq)]
pub struct ThreadState {
    /// The runtime's thread status (`running`, `starting`, `waiting`, `done`, `failed`, ...).
    pub status: String,
    /// An approval or question is waiting for the user.
    pub pending: bool,
    pub account: String,
}
#[derive(Clone, Debug, PartialEq)]
pub struct Start {
    pub todo: String,
    pub title: String,
    pub project: String,
    pub account: String,
    pub prompt: String,
    pub request_id: String,
    /// Continue this thread instead of starting one.
    pub resume: Option<String>,
}
/// Everything the engine needs from outside. The runtime implements it; tests simulate the clock, usage and threads.
pub trait World {
    /// Epoch seconds.
    fn now(&self) -> i64;
    /// Accounts in `s.accounts`, the to-dos and their projects. `exclude_thread`'s own run is not counted as other work.
    /// `live` names an account whose usage is read from the provider now (blocking) instead of taken from the cache.
    fn inputs(&self, s: &Settings, exclude_thread: Option<&str>, live: Option<&str>) -> Inputs;
    fn thread(&self, id: &str) -> Option<ThreadState>;
    /// Starts (or continues) the task on exactly `account`, in Ask mode. Returns the thread id.
    fn start(&self, start: &Start) -> Result<String, String>;
    fn stop(&self, thread: &str) -> Result<(), String>;
    /// Merge-patches the to-do (`{status, thread, note}`).
    fn todo_patch(&self, todo: &str, patch: Value) -> Result<(), String>;
    fn log(&self, event: Value);
}
#[derive(Clone, Debug, PartialEq)]
pub enum Outcome {
    Off,
    Idle(String),
    /// Dry run: this would have started.
    WouldStart(Next),
    Started { todo: String, thread: String, account: String },
    Running,
    Stopped(&'static str),
    Finished,
    /// The claimed task ended some other way (failed, waiting for the user, stopped by the user).
    Released(&'static str),
    Error(String),
}
pub fn task_prompt(title: &str, description: Option<&str>) -> String {
    let detail = description
        .map(str::trim)
        .filter(|d| !d.is_empty() && *d != title)
        .map(|d| format!("\n{d}\n"))
        .unwrap_or_default();
    format!(
        "Token Maxing task. Freddai started this by itself, from a to-do the owner marked, to use subscription quota that \
would otherwise expire. This is not a message the owner typed just now.\n\nTo-do: {title}\n{detail}\nRules for this run:\n\
- Do only this to-do, in this project folder. Keep every change local and reversible.\n\
- Never send, publish, post, deploy, push, merge, pay, delete data, or change anything outside this project folder. \
If the to-do needs any of that, stop and say exactly what is needed instead of doing it.\n\
- Do not start other threads or tasks.\n\
- Work in small verified steps and leave the work consistent after each one: this run is stopped without warning \
when the quota reserve or the reset is reached.\n\
- Finish with a short report: what was done, how it was checked, what is left."
    )
}
const RESUME_PROMPT: &str = "Token Maxing: continue this to-do from where it stopped. The same rules apply: only this \
to-do, local and reversible changes, nothing sent, published, deployed, pushed, paid or deleted, no other threads. \
Finish with a short report.";

fn with_state<T>(dir: &Path, f: impl FnOnce(&mut State) -> T) -> Result<T, String> {
    let _g = FILE_LOCK.lock().unwrap();
    let mut state: State = read_json(dir, STATE_FILE)?;
    let out = f(&mut state);
    write_json(dir, STATE_FILE, &state)?;
    Ok(out)
}
/// Test seam: pretend every stop happened `secs` earlier.
#[cfg(test)]
pub(crate) fn test_age_stops(dir: &Path, secs: i64) {
    with_state(dir, |st| {
        for item in st.items.values_mut() {
            item.stopped_at = item.stopped_at.map(|at| at - secs);
        }
    })
    .unwrap();
}
fn load_state(dir: &Path) -> Result<State, String> {
    let _g = FILE_LOCK.lock().unwrap();
    read_json(dir, STATE_FILE)
}
/// One step: look after the task in flight, or start the next one. Never more than one task; never anything when off.
pub fn tick_world(w: &dyn World, dir: &Path) -> Outcome {
    let _tick = TICK_LOCK.lock().unwrap();
    match tick_inner(w, dir) {
        Ok(outcome) => outcome,
        Err(error) => {
            w.log(json!({"event":"token_maxing.error","error":error}));
            Outcome::Error(error)
        }
    }
}
fn tick_inner(w: &dyn World, dir: &Path) -> Result<Outcome, String> {
    let s = load_settings(dir)?;
    let now = w.now();
    if let Some(claim) = read_claim(dir)? {
        return supervise(w, dir, &s, now, claim);
    }
    if !s.enabled {
        return Ok(Outcome::Off);
    }
    let state = load_state(dir)?;
    let first = plan(now, &s, &state, &w.inputs(&s, None, None), None);
    let Some(next) = first.next.filter(|_| first.idle.is_none()) else {
        let why = first.idle.unwrap_or_default();
        with_state(dir, |st| st.note(now, "idle", why.clone()))?;
        return Ok(Outcome::Idle(why));
    };
    if s.dry_run {
        with_state(dir, |st| {
            st.note(
                now,
                "dry_run",
                format!(
                    "Dry run: would start \"{}\" on {} ({} left, resets in {}).",
                    next.title,
                    next.account_name,
                    pct(next.remaining),
                    span(next.reset_at - now)
                ),
            )
        })?;
        return Ok(Outcome::WouldStart(next));
    }
    // Claim first: from here on no other tick can start anything.
    let mut claim = Claim {
        todo: next.todo.clone(),
        title: next.title.clone(),
        project: next.project.clone(),
        account: next.account.clone(),
        thread: None,
        // Unique per claim: the runtime treats a repeated request id as a retry of the same launch and starts nothing.
        request_id: format!("token-maxing-{}-{}", next.todo, uuid::Uuid::new_v4()),
        started_at: now,
        reset_at: next.reset_at,
        remaining_at_start: next.remaining,
    };
    if !acquire_claim(dir, &claim)? {
        return Ok(Outcome::Running);
    }
    // Recheck with a reading taken from the provider right now: the cached one may be minutes old.
    let again = plan(w.now(), &s, &state, &w.inputs(&s, None, Some(&next.account)), None);
    let confirmed = again
        .next
        .filter(|n| again.idle.is_none() && n.todo == next.todo && n.account == next.account);
    let Some(next) = confirmed else {
        release_claim(dir);
        let why = again
            .accounts
            .iter()
            .find(|a| a.account == next.account && !a.eligible)
            .map_or_else(
                || "The plan changed while rechecking.".to_owned(),
                |a| format!("{}: {}", a.name, a.reason),
            );
        with_state(dir, |st| st.note(now, "recheck", format!("Not started after the recheck. {why}")))?;
        return Ok(Outcome::Idle(why));
    };
    claim.remaining_at_start = next.remaining;
    claim.reset_at = next.reset_at;
    let todo = w.inputs(&s, None, None).todos.into_iter().find(|t| t.id == next.todo);
    let start = Start {
        todo: next.todo.clone(),
        title: next.title.clone(),
        project: next.project.clone(),
        account: next.account.clone(),
        prompt: match &next.resume {
            Some(_) => RESUME_PROMPT.to_owned(),
            None => task_prompt(&next.title, todo.as_ref().and_then(|t| t.description.as_deref())),
        },
        request_id: claim.request_id.clone(),
        resume: next.resume.clone(),
    };
    let thread = match w.start(&start) {
        Ok(thread) => thread,
        Err(error) => {
            release_claim(dir);
            with_state(dir, |st| {
                let item = st.items.entry(next.todo.clone()).or_default();
                item.failures += 1;
                item.note = Some(error.clone());
                st.note(now, "start_failed", format!("\"{}\" could not start: {error}", next.title));
            })?;
            return Err(error);
        }
    };
    claim.thread = Some(thread.clone());
    write_json(dir, CLAIM_FILE, &claim)?;
    with_state(dir, |st| {
        st.count_start(&next.account, next.reset_at);
        let item = st.items.entry(next.todo.clone()).or_default();
        if next.resume.is_some() {
            item.resumes += 1;
        }
        item.thread = Some(thread.clone());
        item.account = Some(next.account.clone());
        item.status = "running".into();
        item.note = None;
        st.note(
            now,
            "started",
            format!(
                "{} \"{}\" on {} ({} left, resets in {}).",
                if next.resume.is_some() { "Continued" } else { "Started" },
                next.title,
                next.account_name,
                pct(next.remaining),
                span(next.reset_at - now)
            ),
        );
    })?;
    if let Err(error) = w.todo_patch(
        &next.todo,
        json!({"status":"in_progress","thread":thread,"note":format!("Token Maxing started this on {}", next.account_name)}),
    ) {
        w.log(json!({"event":"token_maxing.todo_patch_failed","todo":next.todo,"error":error}));
    }
    w.log(json!({"event":"token_maxing.started","todo":next.todo,"thread":thread,"account":next.account,
        "remaining":next.remaining,"reset_at":next.reset_at,"resume":next.resume.is_some()}));
    Ok(Outcome::Started {
        todo: next.todo,
        thread,
        account: next.account,
    })
}
fn supervise(w: &dyn World, dir: &Path, s: &Settings, now: i64, claim: Claim) -> Result<Outcome, String> {
    let Some(thread) = claim.thread.clone() else {
        // Another tick is between claiming and starting. Only a claim that never got its thread is dropped.
        if now - claim.started_at <= CLAIM_START_GRACE_SECS {
            return Ok(Outcome::Running);
        }
        release_claim(dir);
        with_state(dir, |st| st.note(now, "claim_dropped", format!("\"{}\" never started; its claim was dropped.", claim.title)))?;
        return Ok(Outcome::Released("claim_dropped"));
    };
    let end = |status: &str, code: &'static str, text: String, failed: bool| -> Result<Outcome, String> {
        release_claim(dir);
        with_state(dir, |st| {
            let item = st.items.entry(claim.todo.clone()).or_default();
            item.status = status.into();
            item.note = Some(text.clone());
            if failed {
                item.failures += 1;
            }
            st.note(now, code, format!("\"{}\": {text}", claim.title));
        })?;
        w.log(json!({"event":format!("token_maxing.{code}"),"todo":claim.todo,"thread":thread,"account":claim.account,"detail":text}));
        Ok(if code == "finished" { Outcome::Finished } else { Outcome::Released(code) })
    };
    let state = w.thread(&thread);
    match state.as_ref().map(|t| (t.status.as_str(), t.pending)) {
        None => end("failed", "thread_gone", "Its thread was removed.".into(), true),
        // An approval or a question: the owner answers it; Token Maxing never does. No quota is burning meanwhile.
        Some((_, true)) | Some(("waiting", _)) => end(
            "waiting_user",
            "waiting_user",
            "Waiting for your approval or answer in its thread.".into(),
            false,
        ),
        Some(("running" | "starting", _)) => {
            let inputs = w.inputs(s, Some(&thread), None);
            let account = inputs.accounts.iter().find(|a| a.id == claim.account);
            let Some((code, text)) = stop_reason(now, s, &claim, account) else {
                return Ok(Outcome::Running);
            };
            w.stop(&thread)?;
            release_claim(dir);
            with_state(dir, |st| {
                let item = st.items.entry(claim.todo.clone()).or_default();
                item.status = "stopped".into();
                item.note = Some(text.clone());
                item.stopped_at = Some(now);
                st.note(now, "stopped", format!("Stopped \"{}\". {text}", claim.title));
            })?;
            w.log(json!({"event":"token_maxing.stopped","reason":code,"todo":claim.todo,"thread":thread,"account":claim.account}));
            Ok(Outcome::Stopped(code))
        }
        Some(("done", _)) => {
            if let Err(error) = w.todo_patch(
                &claim.todo,
                json!({"status":"needs_review","note":"Token Maxing finished this; it needs your review"}),
            ) {
                w.log(json!({"event":"token_maxing.todo_patch_failed","todo":claim.todo,"error":error}));
            }
            end("finished", "finished", "Finished; it needs your review.".into(), false)
        }
        // A failed turn is never continued on another account or with paid extra usage: it just ends here.
        Some(("failed", _)) => end("failed", "failed", "The run failed; nothing was retried elsewhere.".into(), true),
        Some(_) => end("stopped_by_user", "stopped_by_user", "It was stopped outside Token Maxing.".into(), false),
    }
}
/// Everything the settings screen shows: settings, the current decision, the task in flight and the recent log.
pub fn status_world(w: &dyn World, dir: &Path) -> Result<Value, String> {
    let s = load_settings(dir)?;
    let state = load_state(dir)?;
    let claim = read_claim(dir).unwrap_or(None);
    let now = w.now();
    let inputs = w.inputs(&s, claim.as_ref().and_then(|c| c.thread.as_deref()), None);
    let decision = plan(now, &s, &state, &inputs, claim.as_ref());
    let log: Vec<&LogEntry> = state.log.iter().rev().take(20).collect();
    Ok(json!({
        "settings": s,
        "now": now,
        "plan": decision,
        "running": claim,
        "items": state.items,
        "log": log,
    }))
}

// ---------------------------------------------------------------- runtime binding

use crate::runtime::Runtime;

pub struct RuntimeWorld<'a> {
    pub rt: &'a Runtime,
    pub store: Store,
}
/// The level Token Maxing tasks run at; it scopes which usage windows apply.
const TASK_MODEL: &str = "freddai-level:normal";
fn interactive(s: &crate::runtime::Session) -> bool {
    s.origin.is_none() && s.schedule_id.is_none()
}
fn active(s: &crate::runtime::Session) -> bool {
    matches!(s.status.as_str(), "running" | "starting")
}
impl World for RuntimeWorld<'_> {
    fn now(&self) -> i64 {
        chrono::Utc::now().timestamp()
    }
    fn inputs(&self, s: &Settings, exclude_thread: Option<&str>, live: Option<&str>) -> Inputs {
        let db = self.rt.snapshot();
        let running = |f: &dyn Fn(&crate::runtime::Session) -> bool| {
            db.sessions
                .iter()
                .filter(|x| active(x) && exclude_thread != Some(x.id.as_str()) && f(x))
                .count()
        };
        let accounts = s
            .accounts
            .iter()
            .filter_map(|id| {
                let account = db.accounts.iter().find(|a| &a.id == id)?;
                // The one place routing candidates are built: the reading (narrowed to the model, last good reading
                // on a failed read, with its age) and the points routing already holds on the account.
                let candidate = self
                    .rt
                    .routing_candidates(
                        &db,
                        std::slice::from_ref(id),
                        Some(TASK_MODEL),
                        crate::routing::Purpose::Delegated,
                        live == Some(id.as_str()),
                        exclude_thread,
                    )
                    .pop()?;
                use crate::task_agents::Reading as R;
                let reading = match candidate.reading {
                    R::Known(windows) => Reading::Known {
                        windows,
                        age_s: candidate.age_s.unwrap_or(0),
                    },
                    R::Unknown(why) => Reading::Unknown(why),
                    R::Unmetered(_) => Reading::Unmetered,
                    R::AuthExpired => Reading::AuthExpired,
                };
                Some(AccountInput {
                    id: id.clone(),
                    name: account.name.clone(),
                    disabled: account.disabled,
                    reading,
                    // The stale margin is not a hold: a stale reading is refused outright.
                    held: candidate.held - crate::routing::stale_margin(candidate.age_s),
                    interactive: running(&|x| &x.account == id && interactive(x)),
                })
            })
            .collect();
        let todos: Vec<TodoInput> = self
            .store
            .todos()
            .unwrap_or_default()
            .into_iter()
            .map(|t| TodoInput {
                id: t.id,
                title: t.title,
                description: t.description,
                project: t.project,
                status: t.status,
                thread: t.thread,
            })
            .collect();
        let autonomy = crate::commander_autonomy::load_settings(&self.store)
            .map(|x| x.autonomy)
            .map_err(|e| format!("autonomy settings unreadable: {e}"));
        let running_auto = crate::commander_autonomy::running_commander_threads(self.rt);
        let starts_today = crate::commander_autonomy::auto_starts_today(&self.store, chrono::Local::now());
        let projects = db
            .projects
            .iter()
            .filter(|p| !p.is_chief() && !p.is_scout_workspace())
            .map(|p| ProjectInput {
                id: p.id.clone(),
                name: p.name.clone(),
                busy: running(&|x| x.project == p.id),
                // The same gate a Master Chief start passes: budgeted mode, an allowed project, both caps.
                hold: match &autonomy {
                    Err(e) => Some(e.clone()),
                    Ok(a) if a.mode != "budgeted" => {
                        Some("autonomy is set to Propose, so nothing starts on its own".into())
                    }
                    Ok(a) if !a.allowed_project_ids.contains(&p.id) => {
                        Some("this project is not among the projects that may start tasks on their own".into())
                    }
                    Ok(a) => match crate::commander_autonomy::gate_decision(
                        a,
                        Some(p.id.as_str()),
                        running_auto,
                        starts_today,
                    ) {
                        crate::commander_autonomy::Gate::Allow(_) => None,
                        crate::commander_autonomy::Gate::Hold(why) => Some(why),
                    },
                },
            })
            .collect();
        Inputs {
            accounts,
            todos,
            projects,
        }
    }
    fn thread(&self, id: &str) -> Option<ThreadState> {
        let db = self.rt.snapshot();
        db.sessions
            .iter()
            .find(|s| s.id == id && s.deleted_at.is_none())
            .map(|s| ThreadState {
                status: s.status.clone(),
                pending: s.pending.is_some(),
                account: s.account.clone(),
            })
    }
    fn start(&self, start: &Start) -> Result<String, String> {
        let options = crate::runtime::LaunchOptions {
            request_id: Some(start.request_id.clone()),
            // Never Full Access: anything that needs approval reaches the owner.
            permission_mode: Some(crate::runtime::PermissionMode::Ask),
            origin: Some(crate::runtime::Origin {
                kind: ORIGIN_KIND.into(),
                thread: None,
            }),
            host_composed: true,
            // Pinned: routing never moves this thread to another account.
            agent_manual: true,
            model: Some(TASK_MODEL.into()),
            ..Default::default()
        };
        let args = json!({"project":start.project,"account":start.account,"todo":start.todo,"request_id":start.request_id});
        let result = self.rt.launch_with(
            start.project.clone(),
            Some(start.account.clone()),
            start.prompt.clone(),
            start.resume.clone(),
            options,
        );
        // Counted against the autonomy budget like any other automatic start.
        self.store.log_action(
            "freddai_start_task",
            &args,
            "auto_allowed",
            result.is_ok(),
            Some(match &result {
                Ok(_) => "token maxing",
                Err(e) => e.as_str(),
            }),
        );
        result
    }
    fn stop(&self, thread: &str) -> Result<(), String> {
        self.rt.stop(thread)
    }
    fn todo_patch(&self, todo: &str, mut patch: Value) -> Result<(), String> {
        patch["id"] = json!(todo);
        self.store.todo_save(&patch, "token_maxing").map(|_| ())
    }
    fn log(&self, event: Value) {
        eprintln!("{event}");
    }
}
fn world(rt: &Runtime) -> Option<RuntimeWorld<'_>> {
    let chief = rt.commander_project()?;
    Some(RuntimeWorld {
        rt,
        store: Store::new(&chief.path),
    })
}
/// Host-tick entry. Runs on its own thread: the recheck reads usage from the provider and may block for seconds.
pub fn tick(rt: &Runtime) {
    static LAST: Mutex<u64> = Mutex::new(0);
    static BUSY: std::sync::atomic::AtomicBool = std::sync::atomic::AtomicBool::new(false);
    use std::sync::atomic::Ordering;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    {
        let mut last = LAST.lock().unwrap();
        if now.saturating_sub(*last) < TICK_EVERY_SECS {
            return;
        }
        *last = now;
    }
    let Some(chief) = rt.commander_project() else {
        return;
    };
    // Off and nothing in flight: no thread, no snapshot, no usage read.
    let dir = PathBuf::from(&chief.path);
    if !dir.join(CLAIM_FILE).exists() && !load_settings(&dir).is_ok_and(|s| s.enabled) {
        return;
    }
    if BUSY.swap(true, Ordering::SeqCst) {
        return;
    }
    let rt = rt.clone();
    std::thread::spawn(move || {
        if let Some(w) = world(&rt) {
            let dir = w.store.dir().to_path_buf();
            tick_world(&w, &dir);
        }
        BUSY.store(false, Ordering::SeqCst);
    });
}
/// `commander_token_maxing_get` / `commander_token_maxing_save`: the settings plus the live status, and what can be
/// selected (subscriptions that report usage, open to-dos with a project).
pub fn host_call(rt: &Runtime, store: &Store, method: &str, p: &Value) -> Result<Value, String> {
    if method == "commander_token_maxing_save" {
        let before = load_settings(store.dir()).unwrap_or_default();
        let after = save_settings(store.dir(), &p["settings"])?;
        if before != after {
            eprintln!(
                "{}",
                json!({"event":"token_maxing.settings_saved","enabled":after.enabled,"paused":after.paused,
                    "dry_run":after.dry_run,"accounts":after.accounts,"marks":after.marks.len()})
            );
        }
    }
    let w = RuntimeWorld {
        rt,
        store: Store::new(store.dir()),
    };
    let mut out = status_world(&w, store.dir())?;
    let db = rt.snapshot();
    out["accounts"] = db
        .accounts
        .iter()
        .filter(|a| !a.disabled && matches!(a.provider.as_str(), "claude" | "codex" | "antigravity" | "copilot"))
        .map(|a| json!({"id":a.id,"name":a.name,"provider":a.provider}))
        .collect();
    out["projects"] = db
        .projects
        .iter()
        .filter(|x| !x.is_chief() && !x.is_scout_workspace())
        .map(|x| json!({"id":x.id,"name":x.name,"color":x.color}))
        .collect();
    out["todos"] = store
        .todos()?
        .into_iter()
        .filter(|t| t.project.is_some() && matches!(t.status.as_str(), "open" | "in_progress"))
        .map(|t| json!({"id":t.id,"title":t.title,"project":t.project,"status":t.status}))
        .collect();
    Ok(out)
}

#[cfg(test)]
#[path = "token_maxing_tests.rs"]
mod tests;
