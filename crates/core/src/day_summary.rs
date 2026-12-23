//! AI-written daily summaries. A summary is generated on an explicit request, or automatically once
//! per day for each of the previous two local days (`auto_tick`, driven by the host loop), through a
//! tool-free one-off side request to a connected agent, and cached on disk by local calendar date. Every failure is returned to the caller and logged as `day_summary.failed`.
use crate::runtime::{Account, Database, Runtime, Session};
use chrono::{Local, NaiveDate, NaiveDateTime, TimeZone, Timelike};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashMap,
    fs,
    io::{BufRead, BufReader, Read, Write},
    path::{Path, PathBuf},
    process::{Command, Stdio},
    sync::{
        atomic::{AtomicU64, Ordering},
        Mutex,
    },
    time::{Duration, SystemTime, UNIX_EPOCH},
};

/// Total characters of thread excerpts sent in one summarization prompt.
pub const INPUT_CAP: usize = 24_000;
const USER_PROMPT_CAP: usize = 500;
const ASSISTANT_CAP: usize = 900;
const SIDE_TIMEOUT: Duration = Duration::from_secs(240);

#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
pub struct DaySummary {
    pub date: String,
    pub markdown: String,
    pub generated_at: u64,
    pub provider: String,
    pub account: String,
    pub model: String,
    pub threads: usize,
    /// Short refs (`T1`, `T2`, …) the prompt gave the threads it included; the summary's bullets cite
    /// them so the UI can link each item to its thread. Absent in summaries cached before refs existed.
    #[serde(default)]
    pub refs: Vec<ThreadRef>,
}
#[derive(Clone, Serialize, Deserialize, Debug, PartialEq)]
pub struct ThreadRef {
    #[serde(rename = "ref")]
    pub r#ref: String,
    pub thread_id: String,
    pub title: String,
    pub project: String,
}
#[derive(Clone, Serialize, Debug, PartialEq)]
pub struct DayError {
    pub code: String,
    pub reason: String,
    pub at: u64,
}
impl DayError {
    fn new(code: &str, reason: impl Into<String>) -> Self {
        Self {
            code: code.into(),
            reason: reason.into(),
            at: now(),
        }
    }
}
#[derive(Clone, Debug, PartialEq)]
pub struct ThreadDigest {
    pub id: String,
    pub project: String,
    pub project_path: String,
    pub account: String,
    pub provider: String,
    pub title: String,
    pub status: String,
    pub updated: u64,
    pub users: Vec<String>,
    pub assistant: String,
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}
fn clip(text: &str, max: usize) -> String {
    let t = text.trim();
    if t.chars().count() <= max {
        t.to_owned()
    } else {
        format!("{}…", t.chars().take(max).collect::<String>())
    }
}

/// Epoch-ms bounds [start, end) of one calendar day in `tz`. Uses real local midnights, so a DST
/// day is 23 or 25 hours long.
pub fn day_bounds<Tz: TimeZone>(tz: &Tz, date: NaiveDate) -> Option<(u64, u64)> {
    let midnight = |d: NaiveDate| {
        let naive = d.and_hms_opt(0, 0, 0)?;
        // A zone that skips midnight (DST gap) starts its day at the first valid instant after it.
        tz.from_local_datetime(&naive).earliest().or_else(|| {
            tz.from_local_datetime(&(naive + chrono::Duration::hours(1)))
                .earliest()
        })
    };
    let (a, b) = (midnight(date)?, midnight(date.succ_opt()?)?);
    Some((
        a.timestamp_millis().max(0) as u64,
        b.timestamp_millis().max(0) as u64,
    ))
}

/// Threads active on the day (their last activity or last user message falls inside it), newest first.
/// Messages carry no timestamps, so a thread is attributed to the days of those two markers.
pub fn collect(db: &Database, date: NaiveDate, tz: &impl TimeZone) -> Vec<ThreadDigest> {
    let Some((start, end)) = day_bounds(tz, date) else {
        return vec![];
    };
    let within = |t: u64| t >= start && t < end;
    let mut out: Vec<ThreadDigest> = db
        .sessions
        .iter()
        .filter(|s| {
            s.deleted_at.is_none()
                && !s.private
                && (within(s.updated) || s.last_user_message_at.is_some_and(within))
        })
        .map(|s| digest(db, s))
        .collect();
    out.sort_by(|a, b| b.updated.cmp(&a.updated));
    out
}
fn digest(db: &Database, s: &Session) -> ThreadDigest {
    let project = db.projects.iter().find(|p| p.id == s.project);
    let users: Vec<String> = s
        .messages
        .iter()
        .filter(|m| m.role == "user")
        .map(|m| clip(&m.text, USER_PROMPT_CAP))
        .collect();
    ThreadDigest {
        id: s.id.clone(),
        project: project
            .map(|p| p.name.clone())
            .unwrap_or_else(|| "Unknown project".into()),
        project_path: project.map(|p| p.path.clone()).unwrap_or_default(),
        account: s.account.clone(),
        provider: db
            .accounts
            .iter()
            .find(|a| a.id == s.account)
            .map(|a| a.provider.clone())
            .unwrap_or_default(),
        title: s.title.clone(),
        status: s.status.clone(),
        updated: s.updated,
        users,
        assistant: s
            .messages
            .iter()
            .rev()
            .find(|m| m.role == "assistant")
            .map(|m| clip(&m.text, ASSISTANT_CAP))
            .unwrap_or_default(),
    }
}

/// Builds the prompt, keeping the total excerpt size within `cap` characters. Threads are given an
/// equal share (newest first); threads beyond what fits are only counted, never silently dropped.
/// Also returns the ref table (`T1`… in the order written) for the threads included in the prompt.
pub fn build_prompt(
    date: NaiveDate,
    threads: &[ThreadDigest],
    cap: usize,
) -> (String, Vec<ThreadRef>) {
    let max_threads = (cap / 600).max(1);
    let shown = &threads[..threads.len().min(max_threads)];
    let share = (cap / shown.len().max(1)).max(300);
    let mut body = String::new();
    let mut refs = Vec::with_capacity(shown.len());
    for (i, t) in shown.iter().enumerate() {
        let r = format!("T{}", i + 1);
        let mut block = format!(
            "### Project: {}\nThread {r}: {} [{}]\n",
            t.project, t.title, t.status
        );
        refs.push(ThreadRef {
            r#ref: r,
            thread_id: t.id.clone(),
            title: t.title.clone(),
            project: t.project.clone(),
        });
        let mut room = share.saturating_sub(block.chars().count());
        // Keep the first request and the latest ones; they carry the intent and the direction changes.
        let picks: Vec<&String> = if t.users.len() > 4 {
            t.users[..1]
                .iter()
                .chain(t.users[t.users.len() - 3..].iter())
                .collect()
        } else {
            t.users.iter().collect()
        };
        for u in picks {
            let line = format!("User: {}\n", clip(u, room.min(USER_PROMPT_CAP).max(40)));
            room = room.saturating_sub(line.chars().count());
            block.push_str(&line);
        }
        if !t.assistant.is_empty() && room > 80 {
            block.push_str(&format!(
                "Final assistant message: {}\n",
                clip(&t.assistant, room)
            ));
        }
        body.push_str(&block);
        body.push('\n');
    }
    let omitted = threads.len() - shown.len();
    if omitted > 0 {
        body.push_str(&format!("({omitted} older threads omitted for length)\n"));
    }
    let prompt = format!(
        "Summarize what was accomplished on {date} across these coding-agent threads. Write markdown in two parts. \
         Part 1: a `## Overall` heading first, with 2-4 short bullets on the day's headline outcomes across all projects and threads, then a single bullet starting with `Open:` listing the most important unfinished items or things that need the user (omit it if there are none). \
         Part 2: for each project, a `## <project>` heading, then short bullets for what was done, then bullets starting with `Open:` for what is still unfinished or needs the user. \
         End every bullet in Part 2 with the ref(s) of the thread(s) it came from in square brackets, e.g. `[T7]` or `[T3][T12]`. Use only refs that appear below. Do not put refs in the Overall section. \
         Be terse and concrete; no preamble, no closing remarks. Do not use tools. Only use the information below.\n\n{body}"
    );
    (prompt, refs)
}

/// Chooses the account whose agent writes the summary: the claude/codex account with the most threads
/// that day (ties go to the most recently active). No other provider is ever substituted.
pub fn pick_account<'a>(
    db: &'a Database,
    threads: &[ThreadDigest],
) -> Result<(&'a Account, String), DayError> {
    let mut counts: HashMap<&str, (usize, u64)> = HashMap::new();
    for t in threads
        .iter()
        .filter(|t| ["codex", "claude"].contains(&t.provider.as_str()))
    {
        if db.accounts.iter().any(|a| a.id == t.account && a.disabled) { continue; }
        let e = counts.entry(t.account.as_str()).or_default();
        e.0 += 1;
        e.1 = e.1.max(t.updated);
    }
    let best = counts
        .into_iter()
        .max_by_key(|(_, v)| *v)
        .map(|(k, _)| k.to_owned());
    let account = best
        .as_deref()
        .and_then(|id| db.accounts.iter().find(|a| a.id == id));
    let account = account.ok_or_else(|| DayError::new("no_supported_provider", "No thread that day belongs to a Codex or Claude account, the only providers that can write summaries."))?;
    let path = threads
        .iter()
        .find(|t| t.account == account.id)
        .map(|t| t.project_path.clone())
        .unwrap_or_default();
    Ok((account, path))
}

fn cache_dir(root: &Path) -> PathBuf {
    root.join("day-summaries")
}
fn cache_path(root: &Path, date: &str) -> PathBuf {
    cache_dir(root).join(format!("{date}.json"))
}
pub fn read_cache(root: &Path, date: &str) -> Result<Option<DaySummary>, String> {
    let path = cache_path(root, date);
    if !path.exists() {
        return Ok(None);
    }
    let bytes = fs::read(&path).map_err(|e| format!("cannot read {}: {e}", path.display()))?;
    serde_json::from_slice(&bytes)
        .map(Some)
        .map_err(|e| format!("cached summary {} is unreadable: {e}", path.display()))
}
pub fn write_cache(root: &Path, summary: &DaySummary) -> Result<(), String> {
    let dir = cache_dir(root);
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let (path, tmp) = (
        cache_path(root, &summary.date),
        dir.join(format!("{}.tmp", summary.date)),
    );
    fs::write(
        &tmp,
        serde_json::to_vec_pretty(summary).map_err(|e| e.to_string())?,
    )
    .map_err(|e| e.to_string())?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600)).map_err(|e| e.to_string())?;
    }
    fs::rename(&tmp, &path).map_err(|e| format!("cannot write {}: {e}", path.display()))
}

/// One tool-free request to Codex on its own app-server process: an ephemeral, read-only,
/// never-approve side thread (same configuration as thread-title generation). Nothing it emits
/// can reach a user-visible transcript.
pub(crate) fn side_codex(
    mut cmd: Command,
    cwd: &str,
    prompt: &str,
    timeout: Duration,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<String, String> {
    cmd.args(["app-server", "--stdio"]);
    if !cwd.is_empty() {
        cmd.current_dir(cwd);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    let (mut child, job) = crate::windows_process::spawn(&mut cmd).map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    let mut child = cmd.spawn().map_err(|e| format!("spawn failed: {e}"))?;
    #[cfg(not(windows))]
    let _guard = crate::watchdog::Guard::start(child.id());
    let result = (|| -> Result<String, String> {
        let mut stdin = child.stdin.take().ok_or("stdin unavailable")?;
        let stdout = child.stdout.take().ok_or("stdout unavailable")?;
        let (tx, rx) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let mut send = |v: Value| {
            stdin
                .write_all(format!("{v}\n").as_bytes())
                .and_then(|_| stdin.flush())
                .map_err(|e| e.to_string())
        };
        send(
            json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"freddai-day-summary","version":"0.1.0"},"capabilities":{"experimentalApi":true}}}),
        )?;
        let deadline = std::time::Instant::now() + timeout;
        let (mut side, mut text) = (String::new(), String::new());
        loop {
            let left = deadline.saturating_duration_since(std::time::Instant::now());
            let line = if left.is_zero() {
                Err(())
            } else {
                rx.recv_timeout(left).map_err(|_| ())
            };
            let Ok(line) = line else {
                return Err("timed out or the agent closed before a summary was produced".into());
            };
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            let method = v["method"].as_str().unwrap_or("");
            if !v["id"].is_null() && !method.is_empty() {
                send(
                    json!({"id":v["id"],"error":{"code":-32601,"message":"not supported for summaries"}}),
                )?;
                continue;
            }
            let failed = |step: &str| {
                format!(
                    "{step}: {}",
                    v["error"]["message"].as_str().unwrap_or("rejected")
                )
            };
            match v["id"].as_i64() {
                Some(1) if !v["error"].is_null() => return Err(failed("initialize")),
                Some(1) => {
                    send(json!({"method":"initialized","params":{}}))?;
                    send(
                        json!({"id":2,"method":"thread/start","params":{"cwd":cwd,"model":model,"ephemeral":true,"approvalPolicy":"never","sandbox":"read-only","baseInstructions":"You write concise daily work summaries. Never use tools."}}),
                    )?;
                }
                Some(2) if !v["error"].is_null() => return Err(failed("thread/start")),
                Some(2) => {
                    side = v["result"]["thread"]["id"]
                        .as_str()
                        .ok_or("missing side thread id")?
                        .into();
                    send(
                        json!({"id":3,"method":"turn/start","params":{"threadId":side,"effort":effort,"input":[{"type":"text","text":prompt}]}}),
                    )?;
                }
                Some(3) if !v["error"].is_null() => return Err(failed("turn/start")),
                _ => {}
            }
            let params = &v["params"];
            if method == "item/completed"
                && params["threadId"] == side.as_str()
                && params["item"]["type"] == "agentMessage"
            {
                text = params["item"]["text"].as_str().unwrap_or("").into();
            }
            if method == "turn/completed" && params["threadId"] == side.as_str() {
                if params["turn"]["status"] != "completed" {
                    return Err(format!(
                        "summary turn ended with status {}",
                        params["turn"]["status"]
                    ));
                }
                return Ok(text);
            }
        }
    })();
    #[cfg(windows)]
    drop(job);
    crate::runtime::terminate(&mut child);
    result
}

/// One tool-free, non-persisted `claude -p` call with the prompt on stdin.
pub(crate) fn side_claude(
    mut cmd: Command,
    cwd: &str,
    prompt: &str,
    timeout: Duration,
    model: Option<&str>,
    effort: Option<&str>,
) -> Result<String, String> {
    cmd.args([
        "-p",
        "--output-format",
        "text",
        "--no-session-persistence",
        "--tools",
        "",
    ]);
    if let Some(model) = model {
        cmd.args(["--model", model]);
    }
    if let Some(effort) = effort {
        cmd.args(["--effort", effort]);
    }
    if !cwd.is_empty() {
        cmd.current_dir(cwd);
    }
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    #[cfg(windows)]
    let (mut child, job) = crate::windows_process::spawn(&mut cmd).map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    let mut child = cmd.spawn().map_err(|e| format!("spawn failed: {e}"))?;
    #[cfg(not(windows))]
    let _guard = crate::watchdog::Guard::start(child.id());
    let mut stdin = child.stdin.take().ok_or("stdin unavailable")?;
    let (mut stdout, mut stderr) = (
        child.stdout.take().ok_or("stdout unavailable")?,
        child.stderr.take().ok_or("stderr unavailable")?,
    );
    let prompt = prompt.to_owned();
    std::thread::spawn(move || {
        let _ = stdin.write_all(prompt.as_bytes());
    });
    let errs = std::thread::spawn(move || {
        let mut s = String::new();
        let _ = stderr.read_to_string(&mut s);
        s
    });
    let (tx, rx) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        let mut s = String::new();
        let r = stdout.read_to_string(&mut s).map(|_| s);
        let _ = tx.send(r);
    });
    let out = rx.recv_timeout(timeout);
    let result = match out {
        Err(_) => Err("timed out waiting for Claude".to_owned()),
        Ok(Err(e)) => Err(format!("cannot read Claude output: {e}")),
        Ok(Ok(text)) => {
            let status = child.wait().map_err(|e| e.to_string());
            match status {
                Ok(s) if s.success() => Ok(text),
                Ok(s) => Err(format!(
                    "claude exited with {s}: {}",
                    clip(&errs.join().unwrap_or_default(), 400)
                )),
                Err(e) => Err(e),
            }
        }
    };
    #[cfg(windows)]
    drop(job);
    crate::runtime::terminate(&mut child);
    result
}

/// Generates and caches one day's summary. `make_cmd` builds the agent process for an account
/// (production: the account's real CLI environment; tests: a fake agent). Logs every outcome.
pub fn generate(
    db: &Database,
    root: &Path,
    date: NaiveDate,
    tz: &impl TimeZone,
    make_cmd: &dyn Fn(&Account) -> Result<Command, String>,
) -> Result<DaySummary, DayError> {
    let key = date.format("%Y-%m-%d").to_string();
    let fail = |e: DayError| {
        crate::timing::log(
            "host",
            format_args!(
                "ev=day_summary.failed date={key} code={} reason={:?}",
                e.code, e.reason
            ),
        );
        e
    };
    let threads = collect(db, date, tz);
    if threads.is_empty() {
        return Err(fail(DayError::new(
            "no_activity",
            "No threads were active on this day.",
        )));
    }
    let (account, cwd) = pick_account(db, &threads).map_err(fail)?;
    crate::timing::log("host", format_args!("ev=day_summary.requested date={key} provider={} account={} threads={} route=side_request", account.provider, account.id, threads.len()));
    let (model, effort) = crate::model_levels::resolve(
        &db.preferences.model_configuration,
        &account.provider,
        None,
        None,
        &|| make_cmd(account),
    )
    .map_err(|e| fail(DayError::new("model_configuration", e)))?;
    let cmd = make_cmd(account).map_err(|e| fail(DayError::new("provider_unavailable", e)))?;
    let (prompt, refs) = build_prompt(date, &threads, INPUT_CAP);
    let raw = match account.provider.as_str() {
        "codex" => side_codex(
            cmd,
            &cwd,
            &prompt,
            SIDE_TIMEOUT,
            model.as_deref(),
            effort.as_deref(),
        ),
        _ => side_claude(
            cmd,
            &cwd,
            &prompt,
            SIDE_TIMEOUT,
            model.as_deref(),
            effort.as_deref(),
        ),
    }
    .map_err(|e| {
        fail(DayError::new(
            "provider_failed",
            format!("{} request failed: {e}", account.provider),
        ))
    })?;
    let markdown = raw.trim().to_owned();
    if markdown.is_empty() {
        return Err(fail(DayError::new(
            "empty_summary",
            format!("{} returned an empty summary.", account.provider),
        )));
    }
    let summary = DaySummary {
        date: key.clone(),
        markdown,
        generated_at: now(),
        provider: account.provider.clone(),
        account: account.id.clone(),
        model: model.unwrap_or_else(|| "provider default".into()),
        threads: threads.len(),
        refs,
    };
    write_cache(root, &summary).map_err(|e| fail(DayError::new("cache_write_failed", e)))?;
    crate::timing::log(
        "host",
        format_args!(
            "ev=day_summary.completed date={key} provider={} threads={}",
            summary.provider, summary.threads
        ),
    );
    Ok(summary)
}

#[derive(Clone)]
enum Job {
    Running,
    Failed(DayError),
}
static JOBS: Mutex<Option<HashMap<String, Job>>> = Mutex::new(None);
fn job(date: &str) -> Option<Job> {
    JOBS.lock()
        .unwrap()
        .as_ref()
        .and_then(|m| m.get(date).cloned())
}
/// Code of the in-memory failure recorded for `date` (if its last run failed).
pub fn failure_code(date: &str) -> Option<String> {
    match job(date) {
        Some(Job::Failed(e)) => Some(e.code),
        _ => None,
    }
}
fn set_job(date: &str, j: Option<Job>) {
    let mut g = JOBS.lock().unwrap();
    let m = g.get_or_insert_with(HashMap::new);
    match j {
        Some(j) => {
            m.insert(date.into(), j);
        }
        None => {
            m.remove(date);
        }
    }
}
fn parse_date(date: &str) -> Result<NaiveDate, String> {
    NaiveDate::parse_from_str(date, "%Y-%m-%d")
        .map_err(|_| format!("Invalid date {date:?}; expected YYYY-MM-DD"))
}

/// `{date, summary, running, error, threads}` for the UI. Never starts a provider call.
pub fn state(rt: &Runtime, date: &str) -> Result<Value, String> {
    let day = parse_date(date)?;
    let (cached, cache_error) = match read_cache(&rt.root_dir(), date) {
        Ok(c) => (c, None),
        Err(e) => {
            crate::timing::log(
                "host",
                format_args!(
                    "ev=day_summary.failed date={date} code=cache_unreadable reason={e:?}"
                ),
            );
            (None, Some(DayError::new("cache_unreadable", e)))
        }
    };
    let threads = collect(&rt.snapshot(), day, &Local).len();
    let (running, error) = match job(date) {
        Some(Job::Running) => (true, None),
        Some(Job::Failed(e)) => (false, Some(e)),
        None => (false, cache_error),
    };
    Ok(json!({"date":date,"summary":cached,"running":running,"error":error,"threads":threads}))
}

/// Starts generation on a detached thread (the host socket has a short timeout) and returns the
/// current state. A cached day is returned untouched unless `force`. The UI polls `state`.
pub fn start(rt: &Runtime, date: &str, force: bool) -> Result<Value, String> {
    let day = parse_date(date)?;
    if day > Local::now().date_naive() {
        return Err("Cannot summarize a future day".into());
    }
    let root = rt.root_dir();
    if !force && read_cache(&root, date).ok().flatten().is_some() {
        return state(rt, date);
    }
    // Only the day's threads need transcripts; read them without loading every thread.
    let bounds = day_bounds(&Local, day);
    let within = |t: u64| bounds.is_some_and(|(start, end)| t >= start && t < end);
    let db = rt.snapshot_with_transcripts(|s| {
        within(s.updated) || s.last_user_message_at.is_some_and(within)
    })?;
    {
        let mut g = JOBS.lock().unwrap();
        let m = g.get_or_insert_with(HashMap::new);
        if matches!(m.get(date), Some(Job::Running)) {
            drop(g);
            return state(rt, date);
        }
        m.insert(date.into(), Job::Running);
    }
    let date_owned = date.to_owned();
    std::thread::spawn(move || {
        let result = generate(&db, &root, day, &Local, &|a| {
            crate::runtime::command(a, &root)
        });
        set_job(&date_owned, result.err().map(Job::Failed));
    });
    state(rt, date)
}

// ---------------------------------------------------------------- automatic daily run

const AUTO_EVERY_MS: u64 = 60_000;
const AUTO_MAX_ATTEMPTS: u32 = 3;
const AUTO_FAILURE_BACKOFF_MS: u64 = 60 * 60 * 1000;
const AUTO_NO_PROVIDER_BACKOFF_MS: u64 = 6 * 60 * 60 * 1000;
static AUTO_LAST_TICK: AtomicU64 = AtomicU64::new(0);

/// Per-date memory of automatic attempts (this process only).
#[derive(Clone, Default)]
struct AutoMemo {
    attempts: u32,
    started_at: u64,
    /// The outcome of the latest attempt has been read from `JOBS` and logged.
    reported: bool,
    last_code: Option<String>,
    failed_at: u64,
}
static AUTO: Mutex<Option<HashMap<String, AutoMemo>>> = Mutex::new(None);

/// Whether an automatic run may try a date again after its last attempt failed.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum AutoRetry {
    Now,
    Wait,
    Never,
}

/// Pure backoff rule. `attempts` counts attempts so far including the failed one.
pub fn auto_retry(code: &str, attempts: u32, last_attempt_ms: u64, now_ms: u64) -> AutoRetry {
    let (wait, capped) = match code {
        "no_activity" => return AutoRetry::Never,
        "no_supported_provider" => (AUTO_NO_PROVIDER_BACKOFF_MS, false),
        _ => (AUTO_FAILURE_BACKOFF_MS, true),
    };
    if capped && attempts >= AUTO_MAX_ATTEMPTS {
        return AutoRetry::Never;
    }
    if now_ms.saturating_sub(last_attempt_ms) >= wait {
        AutoRetry::Now
    } else {
        AutoRetry::Wait
    }
}

/// Pure target selection from local wall-clock time: yesterday (only from 01:00) then the day
/// before yesterday.
pub fn auto_target_dates(now: NaiveDateTime) -> Vec<NaiveDate> {
    let today = now.date();
    let mut out = Vec::new();
    if now.hour() >= 1 {
        out.extend(today.pred_opt());
    }
    out.extend(today.pred_opt().and_then(|d| d.pred_opt()));
    out
}

fn auto_memo(date: &str) -> Option<AutoMemo> {
    AUTO.lock()
        .unwrap()
        .as_ref()
        .and_then(|m| m.get(date).cloned())
}
fn set_auto_memo(date: &str, memo: AutoMemo) {
    AUTO.lock()
        .unwrap()
        .get_or_insert_with(HashMap::new)
        .insert(date.into(), memo);
}
fn any_job_running() -> bool {
    JOBS.lock()
        .unwrap()
        .as_ref()
        .is_some_and(|m| m.values().any(|j| matches!(j, Job::Running)))
}

/// Host-loop hook: at most once a minute, starts one background summary for yesterday or the day
/// before when none is cached. Never blocks on the provider call (`start` detaches it).
pub fn auto_tick(rt: &Runtime) {
    let now_ms = now();
    if now_ms.saturating_sub(AUTO_LAST_TICK.load(Ordering::Relaxed)) < AUTO_EVERY_MS {
        return;
    }
    AUTO_LAST_TICK.store(now_ms, Ordering::Relaxed);
    let root = rt.root_dir();
    auto_step(
        Local::now().naive_local(),
        now_ms,
        &|d| read_cache(&root, d).ok().flatten().is_some(),
        &|d| start(rt, d, false).map(|_| ()),
    );
}

fn auto_step(
    now_local: NaiveDateTime,
    now_ms: u64,
    cached: &dyn Fn(&str) -> bool,
    start_fn: &dyn Fn(&str) -> Result<(), String>,
) {
    if any_job_running() {
        return;
    }
    let today = now_local.date();
    for day in auto_target_dates(now_local) {
        let key = day.format("%Y-%m-%d").to_string();
        if cached(&key) {
            continue;
        }
        let mut memo = auto_memo(&key).unwrap_or_default();
        if memo.attempts > 0 && !memo.reported {
            if let Some(Job::Failed(e)) = job(&key) {
                if e.at >= memo.started_at {
                    memo.reported = true;
                    memo.failed_at = e.at;
                    memo.last_code = Some(e.code.clone());
                    if matches!(e.code.as_str(), "no_activity" | "no_supported_provider") {
                        crate::timing::log(
                            "host",
                            format_args!(
                                "ev=day_summary.auto_skipped date={key} reason={}",
                                e.code
                            ),
                        );
                    } else {
                        crate::timing::log("host", format_args!("ev=day_summary.auto_failed date={key} code={} attempt={} reason={:?}", e.code, memo.attempts, e.reason));
                        if memo.attempts >= AUTO_MAX_ATTEMPTS {
                            crate::timing::log(
                                "host",
                                format_args!(
                                    "ev=day_summary.auto_gave_up date={key} attempts={}",
                                    memo.attempts
                                ),
                            );
                        }
                    }
                    set_auto_memo(&key, memo.clone());
                }
            }
        }
        if let Some(code) = &memo.last_code {
            if auto_retry(code, memo.attempts, memo.failed_at, now_ms) != AutoRetry::Now {
                continue;
            }
        } else if memo.attempts > 0 {
            continue; // started, outcome not recorded yet
        }
        let catch_up = now_local.time()
            > chrono::NaiveTime::from_hms_opt(1, 10, 0).unwrap_or_default()
            || Some(day) != today.pred_opt();
        let trigger = if catch_up { "catch_up" } else { "scheduled" };
        crate::timing::log(
            "host",
            format_args!("ev=day_summary.auto_started date={key} trigger={trigger}"),
        );
        memo = AutoMemo {
            attempts: memo.attempts + 1,
            started_at: now_ms,
            ..Default::default()
        };
        if let Err(reason) = start_fn(&key) {
            crate::timing::log("host", format_args!("ev=day_summary.auto_failed date={key} code=start_failed attempt={} reason={reason:?}", memo.attempts));
            if memo.attempts >= AUTO_MAX_ATTEMPTS {
                crate::timing::log(
                    "host",
                    format_args!(
                        "ev=day_summary.auto_gave_up date={key} attempts={}",
                        memo.attempts
                    ),
                );
            }
            memo.reported = true;
            memo.last_code = Some("start_failed".into());
            memo.failed_at = now_ms;
        }
        set_auto_memo(&key, memo);
        return;
    }
}

/// Length in bytes of a thread-ref token (`[T7]`, `[T3, T12]`) at the start of `s`, or None. A `[T7](url)` markdown link is not a ref.
fn thread_ref_len(s: &str) -> Option<usize> {
    let b = s.as_bytes();
    let ws = |mut i: usize| {
        while i < b.len() && b[i] == b' ' {
            i += 1;
        }
        i
    };
    let tnum = |i: usize| -> Option<usize> {
        if i < b.len() && (b[i] == b'T' || b[i] == b't') {
            let mut j = i + 1;
            while j < b.len() && b[j].is_ascii_digit() {
                j += 1;
            }
            (j > i + 1).then_some(j)
        } else {
            None
        }
    };
    if b.first() != Some(&b'[') {
        return None;
    }
    let mut i = tnum(ws(1))?;
    loop {
        let j = ws(i);
        if j < b.len() && matches!(b[j], b',' | b';' | b'&' | b'/') {
            i = tnum(ws(j + 1))?;
        } else {
            i = j;
            break;
        }
    }
    if i < b.len() && b[i] == b']' && b.get(i + 1) != Some(&b'(') {
        Some(i + 1)
    } else {
        None
    }
}

/// Removes thread refs (`[T7]`, `[T3][T12]`, `[T3, T12]`) from summary markdown for consumers that show it as plain text
/// (the UI resolves them through `DaySummary.refs`). Other bracketed text, such as links and `[x]`, is left alone.
pub(crate) fn strip_thread_refs(markdown: &str) -> String {
    markdown
        .split('\n')
        .map(|line| {
            if !line.contains('[') {
                return line.to_owned();
            }
            let mut out = String::with_capacity(line.len());
            let mut changed = false;
            let mut rest = line;
            while let Some(pos) = rest.find('[') {
                out.push_str(&rest[..pos]);
                rest = &rest[pos..];
                if let Some(n) = thread_ref_len(rest) {
                    changed = true;
                    out.push(' ');
                    rest = &rest[n..];
                } else {
                    out.push('[');
                    rest = &rest[1..];
                }
            }
            out.push_str(rest);
            if !changed {
                return out;
            }
            let indent = out.len() - out.trim_start().len();
            let mut tidy = out[..indent].to_owned();
            let mut prev_space = false;
            for c in out[indent..].trim_end().chars() {
                if c == ' ' {
                    prev_space = true;
                    continue;
                }
                if prev_space
                    && !matches!(c, '.' | ',' | ';' | ':' | '!' | '?')
                    && !tidy.trim().is_empty()
                {
                    tidy.push(' ');
                } else if prev_space && tidy.trim().is_empty() {
                    // leading gap after a removed ref at line start: drop it
                }
                prev_space = false;
                tidy.push(c);
            }
            tidy
        })
        .collect::<Vec<_>>()
        .join("\n")
}

#[cfg(test)]
mod tests {
    use super::*;
    use chrono_tz::America::New_York;

    #[test]
    fn strip_thread_refs_removes_tokens_and_tidies() {
        assert_eq!(
            strip_thread_refs("- Fixed the redirect [T7]"),
            "- Fixed the redirect"
        );
        assert_eq!(strip_thread_refs("- Fixed it [T3][T12]"), "- Fixed it");
        assert_eq!(strip_thread_refs("- Fixed it [T3, T12]"), "- Fixed it");
        assert_eq!(strip_thread_refs("- Fixed it [T7]."), "- Fixed it.");
        assert_eq!(
            strip_thread_refs("- Fixed [T2] the redirect"),
            "- Fixed the redirect"
        );
        assert_eq!(
            strip_thread_refs("## A\n- x [T1]\n  - y [T2]\n"),
            "## A\n- x\n  - y\n"
        );
        let kept = "See [the docs](http://x.y) and [x] and [T7](http://x.y) [Tab]";
        assert_eq!(strip_thread_refs(kept), kept);
        let plain = "## A\n- plain  text, no refs \n";
        assert_eq!(strip_thread_refs(plain), plain);
    }

    fn db(sessions: Vec<Value>) -> Database {
        serde_json::from_value(json!({
            "accounts":[{"id":"a","name":"A","provider":"codex","color":"x"},{"id":"g","name":"G","provider":"grok","color":"x"}],
            "projects":[{"id":"p","name":"Project A","path":std::env::temp_dir(),"color":"x","policy":"p","account":null,"last":null}],
            "sessions":sessions,"preferences":{"last":null}
        })).unwrap()
    }
    fn sess(id: &str, account: &str, updated: u64, extra: Value) -> Value {
        let mut v = json!({"id":id,"project":"p","account":account,"title":format!("T {id}"),"status":"done","updated":updated,"provider_id":null,"messages":[
            {"id":"1","role":"user","text":"Fix the login redirect"},{"id":"2","role":"assistant","text":"Done, redirect fixed."}],"pending":null,"error":null});
        for (k, x) in extra.as_object().unwrap() {
            v[k] = x.clone();
        }
        v
    }
    fn temp(name: &str) -> PathBuf {
        let p = std::env::temp_dir().join(format!("freddai-day-{name}-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&p).unwrap();
        p
    }
    fn fixture(mode: &'static str) -> impl Fn(&Account) -> Result<Command, String> {
        move |_| {
            let mut c = Command::new("python3");
            c.args([
                concat!(
                    env!("CARGO_MANIFEST_DIR"),
                    "/tests/fixtures/summary_agent.py"
                ),
                mode,
            ]);
            Ok(c)
        }
    }

    #[test]
    fn day_bounds_follow_local_midnight_including_dst() {
        let d = NaiveDate::from_ymd_opt(2026, 3, 8).unwrap(); // US spring-forward: 23h day
        let (s, e) = day_bounds(&New_York, d).unwrap();
        assert_eq!(e - s, 23 * 3_600_000);
        assert_eq!(
            s,
            New_York
                .with_ymd_and_hms(2026, 3, 8, 0, 0, 0)
                .unwrap()
                .timestamp_millis() as u64
        );
        let (s2, e2) =
            day_bounds(&New_York, NaiveDate::from_ymd_opt(2026, 11, 1).unwrap()).unwrap(); // fall-back: 25h
        assert_eq!(e2 - s2, 25 * 3_600_000);
    }
    #[test]
    fn collect_buckets_by_local_day_boundaries() {
        let d = NaiveDate::from_ymd_opt(2026, 5, 10).unwrap();
        let (s, e) = day_bounds(&New_York, d).unwrap();
        let database = db(vec![
            sess("before", "a", s - 1, json!({})),
            sess("first", "a", s, json!({})),
            sess("last", "a", e - 1, json!({})),
            sess("after", "a", e, json!({})),
            sess("deleted", "a", s + 5, json!({"deleted_at": 1})),
            sess(
                "old-but-prompted",
                "a",
                s - 99_000_000,
                json!({"last_user_message_at": s + 10}),
            ),
        ]);
        let ids: Vec<_> = collect(&database, d, &New_York)
            .into_iter()
            .map(|t| t.title)
            .collect();
        assert_eq!(ids, vec!["T last", "T first", "T old-but-prompted"]);
    }
    #[test]
    fn prompt_is_capped_and_counts_omitted_threads() {
        let many: Vec<ThreadDigest> = (0..200)
            .map(|i| ThreadDigest {
                id: format!("id{i}"),
                project: "Project A".into(),
                project_path: "/tmp".into(),
                account: "a".into(),
                provider: "codex".into(),
                title: format!("t{i}"),
                status: "done".into(),
                updated: i,
                users: vec!["x".repeat(5000)],
                assistant: "y".repeat(5000),
            })
            .collect();
        let cap = 6_000;
        let (prompt, refs) =
            build_prompt(NaiveDate::from_ymd_opt(2026, 5, 10).unwrap(), &many, cap);
        assert_eq!(refs.len(), (cap / 600).max(1));
        assert_eq!(refs.last().unwrap().r#ref, format!("T{}", refs.len()));
        let instruction_len = prompt.split("### Project").next().unwrap().chars().count();
        assert!(
            prompt.chars().count() < cap + instruction_len + 1_500,
            "prompt {} too large",
            prompt.chars().count()
        );
        assert!(prompt.contains("older threads omitted"));
        assert!(prompt.contains("Project A"));
    }
    #[test]
    fn prompt_asks_for_overall_section_before_project_sections() {
        let (prompt, refs) =
            build_prompt(NaiveDate::from_ymd_opt(2026, 5, 10).unwrap(), &[], 6_000);
        assert!(refs.is_empty());
        let overall = prompt
            .find("`## Overall`")
            .expect("overall section requested");
        let project = prompt
            .find("`## <project>`")
            .expect("project sections requested");
        assert!(
            overall < project,
            "Overall must be requested before per-project sections"
        );
        assert!(prompt.contains("`Open:`"));
    }
    #[test]
    fn long_threads_keep_first_and_latest_user_prompts() {
        let t = ThreadDigest {
            id: "s1".into(),
            project: "P".into(),
            project_path: String::new(),
            account: "a".into(),
            provider: "codex".into(),
            title: "t".into(),
            status: "done".into(),
            updated: 1,
            users: (0..8).map(|i| format!("prompt{i}")).collect(),
            assistant: String::new(),
        };
        let (p, _) = build_prompt(
            NaiveDate::from_ymd_opt(2026, 5, 10).unwrap(),
            &[t],
            INPUT_CAP,
        );
        assert!(p.contains("prompt0") && p.contains("prompt7") && !p.contains("prompt2"));
    }
    #[test]
    fn provider_choice_never_substitutes_unsupported_accounts() {
        let d = NaiveDate::from_ymd_opt(2026, 5, 10).unwrap();
        let (s, _) = day_bounds(&New_York, d).unwrap();
        let only_grok = db(vec![sess("x", "g", s + 1, json!({}))]);
        let err = pick_account(&only_grok, &collect(&only_grok, d, &New_York))
            .err()
            .unwrap();
        assert_eq!(err.code, "no_supported_provider");
        let mixed = db(vec![
            sess("x", "g", s + 5, json!({})),
            sess("y", "a", s + 1, json!({})),
        ]);
        assert_eq!(
            pick_account(&mixed, &collect(&mixed, d, &New_York))
                .unwrap()
                .0
                .id,
            "a"
        );
    }
    #[test]
    fn cache_round_trips_and_reports_corruption() {
        let root = temp("cache");
        assert_eq!(read_cache(&root, "2026-05-10").unwrap(), None);
        let s = DaySummary {
            date: "2026-05-10".into(),
            markdown: "## A\n- x".into(),
            generated_at: 5,
            provider: "codex".into(),
            account: "a".into(),
            model: "default".into(),
            threads: 2,
            refs: vec![ThreadRef {
                r#ref: "T1".into(),
                thread_id: "s1".into(),
                title: "t".into(),
                project: "P".into(),
            }],
        };
        write_cache(&root, &s).unwrap();
        assert_eq!(read_cache(&root, "2026-05-10").unwrap(), Some(s));
        fs::write(cache_path(&root, "2026-05-11"), "{nope").unwrap();
        assert!(read_cache(&root, "2026-05-11")
            .unwrap_err()
            .contains("unreadable"));
    }
    fn one_day() -> (Database, NaiveDate) {
        let d = NaiveDate::from_ymd_opt(2026, 5, 10).unwrap();
        let (s, _) = day_bounds(&New_York, d).unwrap();
        (db(vec![sess("x", "a", s + 1, json!({}))]), d)
    }
    #[test]
    fn generates_through_fake_codex_side_thread_and_caches() {
        let (database, d) = one_day();
        let root = temp("codex");
        let summary = generate(&database, &root, d, &New_York, &fixture("codex")).unwrap();
        assert!(summary.markdown.contains("Fixed the login redirect"));
        assert_eq!((summary.provider.as_str(), summary.threads), ("codex", 1));
        assert_eq!(read_cache(&root, "2026-05-10").unwrap(), Some(summary));
    }
    #[test]
    fn prompt_numbers_threads_and_asks_for_bracketed_refs() {
        let d = NaiveDate::from_ymd_opt(2026, 5, 10).unwrap();
        let (s, _) = day_bounds(&New_York, d).unwrap();
        let database = db(vec![
            sess("first", "a", s + 1, json!({})),
            sess("second", "a", s + 2, json!({})),
        ]);
        let threads = collect(&database, d, &New_York);
        let (prompt, refs) = build_prompt(d, &threads, INPUT_CAP);
        assert!(prompt.contains("Thread T1: T second [done]"), "{prompt}");
        assert!(prompt.contains("Thread T2: T first [done]"), "{prompt}");
        assert!(prompt.contains("End every bullet in Part 2 with the ref(s)"));
        assert!(prompt.contains("`[T7]` or `[T3][T12]`"));
        let ids: Vec<_> = refs
            .iter()
            .map(|r| (r.r#ref.as_str(), r.thread_id.as_str(), r.project.as_str()))
            .collect();
        assert_eq!(
            ids,
            vec![("T1", "second", "Project A"), ("T2", "first", "Project A")]
        );
    }
    #[test]
    fn generated_summary_json_carries_refs_and_old_cache_still_loads() {
        let (database, d) = one_day();
        let root = temp("refs");
        let summary = generate(&database, &root, d, &New_York, &fixture("codex")).unwrap();
        assert_eq!(summary.refs.len(), 1);
        assert_eq!(summary.refs[0].thread_id, "x");
        let raw: Value =
            serde_json::from_slice(&fs::read(cache_path(&root, "2026-05-10")).unwrap()).unwrap();
        assert_eq!(
            raw["refs"],
            json!([{"ref":"T1","thread_id":"x","title":"T x","project":"Project A"}])
        );
        // A file written before `refs` existed has no such key and must still deserialize.
        let mut old = raw.clone();
        old.as_object_mut().unwrap().remove("refs");
        fs::write(cache_path(&root, "2026-05-12"), old.to_string()).unwrap();
        let loaded = read_cache(&root, "2026-05-12").unwrap().unwrap();
        assert!(loaded.refs.is_empty());
    }
    #[test]
    fn generates_through_fake_claude_print_mode() {
        let (mut database, d) = one_day();
        database.accounts[0].provider = "claude".into();
        let summary =
            generate(&database, &temp("claude"), d, &New_York, &fixture("claude")).unwrap();
        assert_eq!(summary.provider, "claude");
        assert!(summary.markdown.starts_with("## Project A"));
    }
    #[test]
    fn provider_failure_is_a_structured_error_and_writes_no_cache() {
        let (mut database, d) = one_day();
        database.accounts[0].provider = "claude".into();
        let root = temp("fail");
        let err = generate(&database, &root, d, &New_York, &fixture("fail")).unwrap_err();
        assert_eq!(err.code, "provider_failed");
        assert!(err.reason.contains("exited"), "{}", err.reason);
        assert_eq!(read_cache(&root, "2026-05-10").unwrap(), None);
        let empty = generate(&db(vec![]), &root, d, &New_York, &fixture("codex")).unwrap_err();
        assert_eq!(empty.code, "no_activity");
    }

    fn at(y: i32, m: u32, d: u32, h: u32, mi: u32) -> NaiveDateTime {
        NaiveDate::from_ymd_opt(y, m, d)
            .unwrap()
            .and_hms_opt(h, mi, 0)
            .unwrap()
    }
    fn ymd(y: i32, m: u32, d: u32) -> NaiveDate {
        NaiveDate::from_ymd_opt(y, m, d).unwrap()
    }
    #[test]
    fn auto_targets_wait_for_one_am_for_yesterday() {
        assert_eq!(
            auto_target_dates(at(2026, 12, 5, 0, 30)),
            vec![ymd(2026, 12, 3)]
        );
        assert_eq!(
            auto_target_dates(at(2026, 12, 5, 1, 0)),
            vec![ymd(2026, 12, 4), ymd(2026, 12, 3)]
        );
        assert_eq!(
            auto_target_dates(at(2026, 12, 5, 14, 0)),
            vec![ymd(2026, 12, 4), ymd(2026, 12, 3)]
        );
        // Month/year rollover and DST-change days (naive wall-clock input) do not panic.
        assert_eq!(
            auto_target_dates(at(2027, 1, 1, 2, 0)),
            vec![ymd(2026, 12, 31), ymd(2026, 12, 30)]
        );
        assert_eq!(auto_target_dates(at(2026, 3, 8, 3, 0)).len(), 2);
        assert_eq!(auto_target_dates(at(2026, 11, 1, 1, 30)).len(), 2);
    }
    #[test]
    fn auto_retry_rules() {
        let h = 60 * 60 * 1000;
        assert_eq!(auto_retry("no_activity", 1, 0, 100 * h), AutoRetry::Never);
        assert_eq!(
            auto_retry("no_supported_provider", 1, 0, 5 * h),
            AutoRetry::Wait
        );
        assert_eq!(
            auto_retry("no_supported_provider", 1, 0, 6 * h),
            AutoRetry::Now
        );
        assert_eq!(
            auto_retry("no_supported_provider", 9, 0, 6 * h),
            AutoRetry::Now
        );
        assert_eq!(
            auto_retry("provider_failed", 1, 0, 59 * 60 * 1000),
            AutoRetry::Wait
        );
        assert_eq!(auto_retry("provider_failed", 1, 0, h), AutoRetry::Now);
        assert_eq!(auto_retry("provider_failed", 2, 0, h), AutoRetry::Now);
        assert_eq!(
            auto_retry("provider_failed", 3, 0, 100 * h),
            AutoRetry::Never
        );
    }
    #[test]
    fn auto_step_starts_one_day_and_honours_backoff() {
        use std::cell::RefCell;
        // Unique far-future dates: statics are shared with other tests.
        let now = at(2041, 6, 10, 14, 0);
        let (y, dby) = ("2041-06-09", "2041-06-08");
        let started = RefCell::new(Vec::<String>::new());
        let start = |d: &str| {
            started.borrow_mut().push(d.to_owned());
            Ok(())
        };
        let none_cached = |_: &str| false;
        let t0 = 1_000_000_000_000u64;
        auto_step(now, t0, &none_cached, &start);
        assert_eq!(*started.borrow(), vec![y]);
        // Outcome not recorded yet: nothing for yesterday; the day before is next.
        auto_step(now, t0 + 60_000, &none_cached, &start);
        assert_eq!(*started.borrow(), vec![y, dby]);
        // Yesterday fails: within 60 min no retry for it, the day before is still pending.
        set_job(
            y,
            Some(Job::Failed(DayError {
                code: "provider_failed".into(),
                reason: "boom".into(),
                at: t0 + 90_000,
            })),
        );
        set_job(
            dby,
            Some(Job::Failed(DayError {
                code: "no_activity".into(),
                reason: "none".into(),
                at: t0 + 90_000,
            })),
        );
        auto_step(now, t0 + 120_000, &none_cached, &start);
        assert_eq!(started.borrow().len(), 2);
        // After the backoff, yesterday retries; no_activity never does.
        auto_step(now, t0 + 90_000 + 3_600_000, &none_cached, &start);
        assert_eq!(*started.borrow(), vec![y, dby, y]);
        // Cached days are skipped.
        let cached = |d: &str| d == y;
        auto_step(now, t0 + 99_000_000, &cached, &start);
        assert_eq!(started.borrow().len(), 3);
        set_job(y, None);
        set_job(dby, None);
    }
}
