//! Private (incognito) threads: what must be deleted for good when one closes.
//!
//! Closing a private thread is the normal `purge` action. Besides the database rows, a thread leaves files behind
//! that Freddai does not own: the provider's own transcript files in the account's config home, and the
//! attachment folders under `<root>/attachments`. `collect` lists them while the session is still known, `record`
//! writes them to a tombstone (`<root>/private-cleanup.json`) BEFORE the rows are deleted, and `run` deletes them
//! and clears the tombstone entry. A crash or a failure leaves the entry in place; `retry_pending` runs at
//! `Runtime::open`. Every failure is a named `ev=private.*` event in the preferences log, never a silent skip.
use crate::runtime::{preferences_log, Account, QueuedMessage, Session};
use serde::{Deserialize, Serialize};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

/// Serialises read-modify-write of the tombstone file within this process.
static TOMBSTONE_LOCK: Mutex<()> = Mutex::new(());

/// Provider session ids of one account's config home.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Target {
    pub provider: String,
    /// The directory the CLI actually writes sessions to (`runtime::session_home`).
    pub home: PathBuf,
    /// Other homes that could hold the same ids (`runtime::account_home` when it differs: older threads, shared logins).
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub also_homes: Vec<PathBuf>,
    pub ids: Vec<String>,
}

impl Target {
    /// Every home searched for this target's ids, without duplicates.
    fn homes(&self) -> Vec<PathBuf> {
        let mut all = vec![self.home.clone()];
        for h in &self.also_homes {
            if !all.contains(h) {
                all.push(h.clone());
            }
        }
        all
    }
}

/// Everything one closed private thread left behind.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Entry {
    pub thread: String,
    pub targets: Vec<Target>,
    pub attachments: Vec<String>,
}

fn tombstone_path(root: &Path) -> PathBuf {
    root.join("private-cleanup.json")
}

fn read_entries(root: &Path) -> Result<Vec<Entry>, String> {
    let path = tombstone_path(root);
    match fs::read_to_string(&path) {
        Ok(text) if text.trim().is_empty() => Ok(vec![]),
        Ok(text) => serde_json::from_str(&text)
            .map_err(|e| format!("{} is not valid: {e}", path.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(format!("cannot read {}: {e}", path.display())),
    }
}

fn write_entries(root: &Path, entries: &[Entry]) -> Result<(), String> {
    let path = tombstone_path(root);
    if entries.is_empty() {
        return match fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(format!("cannot remove {}: {e}", path.display())),
        };
    }
    let tmp = root.join("private-cleanup.json.tmp");
    let body = serde_json::to_vec_pretty(entries).map_err(|e| e.to_string())?;
    fs::write(&tmp, body).map_err(|e| format!("cannot write {}: {e}", tmp.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&tmp, fs::Permissions::from_mode(0o600));
    }
    fs::rename(&tmp, &path).map_err(|e| format!("cannot replace {}: {e}", path.display()))
}

fn push_unique(list: &mut Vec<String>, id: &str) {
    if !id.is_empty() && !list.iter().any(|x| x == id) {
        list.push(id.to_owned());
    }
}

/// Lists a private session's provider session ids (with their account's config home) and attachment ids.
/// The transcript must be loaded (`messages_loaded`). `queued` are the thread's queued messages.
/// An account that no longer exists cannot be located: its ids are returned in the second value so the
/// caller can log them loudly.
pub(crate) fn collect(
    s: &Session,
    queued: &[QueuedMessage],
    accounts: &[Account],
    root: &Path,
) -> (Entry, Vec<String>) {
    // (account id, provider session id)
    let mut pairs: Vec<(String, String)> = vec![];
    let mut add = |account: &str, id: &str| {
        if !id.is_empty() && !pairs.iter().any(|p| p.0 == account && p.1 == id) {
            pairs.push((account.to_owned(), id.to_owned()));
        }
    };
    if let Some(id) = &s.provider_id {
        add(&s.account, id);
    }
    for a in &s.executions {
        if let Some(id) = &a.provider_session {
            add(&a.account, id);
        }
    }
    for (account, id) in &s.agent_history {
        if let Some(id) = id {
            add(account, id);
        }
    }
    let mut targets: Vec<Target> = vec![];
    let mut unlocated = vec![];
    for (account, id) in pairs {
        let Some(a) = accounts.iter().find(|a| a.id == account) else {
            unlocated.push(format!("{account}:{id}"));
            continue;
        };
        let home = crate::runtime::session_home(a, root);
        let account_home = crate::runtime::account_home(a, root);
        let also_homes = if account_home == home { vec![] } else { vec![account_home] };
        match targets
            .iter_mut()
            .find(|t| t.provider == a.provider && t.home == home)
        {
            Some(t) => push_unique(&mut t.ids, &id),
            None => targets.push(Target {
                provider: a.provider.clone(),
                home,
                also_homes,
                ids: vec![id],
            }),
        }
    }
    let mut attachments: Vec<String> = vec![];
    for m in &s.messages {
        for a in &m.attachments {
            push_unique(&mut attachments, &a.id);
        }
    }
    for id in &s.options.attachments {
        push_unique(&mut attachments, id);
    }
    for m in queued {
        for id in &m.options.attachments {
            push_unique(&mut attachments, id);
        }
    }
    (
        Entry {
            thread: s.id.clone(),
            targets,
            attachments,
        },
        unlocated,
    )
}

/// Adds (or replaces) the thread's entry in the tombstone. Called BEFORE the database rows are deleted.
pub(crate) fn record(root: &Path, entry: &Entry) -> Result<(), String> {
    let _g = TOMBSTONE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut entries = read_entries(root)?;
    entries.retain(|e| e.thread != entry.thread);
    entries.push(entry.clone());
    write_entries(root, &entries)
}

/// Threads whose cleanup has not finished.
pub(crate) fn pending(root: &Path) -> Vec<Entry> {
    read_entries(root).unwrap_or_default()
}

fn safe_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
}

/// One thing that could not be cleaned: which provider session, which path, why.
#[derive(Debug)]
pub(crate) struct Failure {
    pub session: String,
    pub path: String,
    pub reason: String,
}

/// What `run_entry` did.
#[derive(Debug, Default)]
pub(crate) struct Outcome {
    pub failures: Vec<Failure>,
    pub files_removed: usize,
    /// Provider session ids that had no file in any candidate home, with the homes searched.
    pub no_transcript: Vec<(String, Vec<PathBuf>)>,
}

/// Removes one file or folder. A path that is already gone is success; an error is returned.
fn remove(path: &Path) -> Result<bool, String> {
    let result = match fs::symlink_metadata(path) {
        Ok(m) if m.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(e) => Err(e),
    };
    result.map(|()| true).map_err(|e| e.to_string())
}

fn exists(path: &Path) -> bool {
    fs::symlink_metadata(path).is_ok()
}

fn subdirs(dir: &Path) -> Vec<PathBuf> {
    fs::read_dir(dir)
        .map(|rd| {
            rd.flatten()
                .map(|e| e.path())
                .filter(|p| p.is_dir())
                .collect()
        })
        .unwrap_or_default()
}

/// Every existing path one Claude-CLI session (Claude, Ollama, OpenRouter) owns in a config home. Only paths
/// under `projects`, `todos`, `file-history`, `session-env` and `debug` whose name is exactly the session id
/// (or starts with `<id>-` for `todos`) are listed, plus the file `import::locate` finds.
fn claude_paths(home: &Path, id: &str) -> Vec<PathBuf> {
    let mut out = vec![];
    for project in subdirs(&home.join("projects")) {
        out.push(project.join(format!("{id}.jsonl")));
        // Subagent transcripts and tool results live in a sibling folder named after the session.
        out.push(project.join(id));
    }
    if let Ok(rd) = fs::read_dir(home.join("todos")) {
        let prefix = format!("{id}-");
        for e in rd.flatten() {
            if e.file_name().to_string_lossy().starts_with(&prefix) {
                out.push(e.path());
            }
        }
    }
    out.push(home.join("file-history").join(id));
    out.push(home.join("session-env").join(id));
    out.push(home.join("debug").join(format!("{id}.txt")));
    if let Some(found) = crate::import::locate("claude", home, id) {
        out.push(found);
    }
    out.retain(|p| exists(p));
    out.sort();
    out.dedup();
    out
}

/// Every existing path one session owns in one home (a Codex session can be resumed into more than one rollout).
fn session_paths(provider: &str, home: &Path, id: &str) -> Vec<PathBuf> {
    match provider {
        "claude" | "ollama" | "openrouter" => claude_paths(home, id),
        "codex" => crate::import::locate("codex", home, id).into_iter().collect(),
        _ => vec![],
    }
}

/// Deletes everything one entry lists, then re-checks every candidate home. A path still present afterwards is a
/// failure (`Outcome::failures` empty = the entry is done).
pub(crate) fn run_entry(root: &Path, entry: &Entry) -> Outcome {
    let mut out = Outcome::default();
    for t in &entry.targets {
        let homes = t.homes();
        for id in &t.ids {
            let fail = |out: &mut Outcome, path: String, reason: String| {
                out.failures.push(Failure { session: id.clone(), path, reason })
            };
            if !safe_id(id) {
                fail(&mut out, String::new(), format!("unsafe provider session id {id:?}"));
                continue;
            }
            if !matches!(t.provider.as_str(), "claude" | "ollama" | "openrouter" | "codex") {
                fail(&mut out, String::new(), format!("no cleanup for provider {}", t.provider));
                continue;
            }
            let mut found_any = false;
            for home in &homes {
                let mut errors: Vec<(PathBuf, String)> = vec![];
                // A rollout can need several rounds; stop as soon as a round removes nothing.
                for _ in 0..8 {
                    let paths = session_paths(&t.provider, home, id);
                    if paths.is_empty() {
                        break;
                    }
                    found_any = true;
                    let mut progressed = false;
                    for p in paths {
                        match remove(&p) {
                            Ok(true) => {
                                out.files_removed += 1;
                                progressed = true;
                            }
                            Ok(false) => {}
                            Err(e) => errors.push((p, e)),
                        }
                    }
                    if !progressed {
                        break;
                    }
                }
                for left in session_paths(&t.provider, home, id) {
                    let reason = errors
                        .iter()
                        .find(|(p, _)| *p == left)
                        .map_or_else(|| "still present after removal".to_owned(), |(_, e)| e.clone());
                    fail(&mut out, left.display().to_string(), reason);
                }
            }
            if !found_any {
                out.no_transcript.push((id.clone(), homes.clone()));
            }
        }
    }
    for id in &entry.attachments {
        let fail = |out: &mut Outcome, reason: String| {
            out.failures.push(Failure { session: "attachment".into(), path: id.clone(), reason })
        };
        if uuid::Uuid::parse_str(id).is_err() {
            fail(&mut out, format!("invalid attachment id {id:?}"));
            continue;
        }
        let path = root.join("attachments").join(id);
        match remove(&path) {
            Ok(true) => out.files_removed += 1,
            Ok(false) => {}
            Err(e) => fail(&mut out, e),
        }
    }
    out
}

/// Runs one thread's cleanup (or every pending one when `thread` is None). A finished entry leaves the tombstone;
/// a failed one stays for the next retry and is logged as `ev=private.cleanup_failed`. Returns the failure count.
pub(crate) fn run(root: &Path, thread: Option<&str>) -> usize {
    let entries = {
        let _g = TOMBSTONE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
        match read_entries(root) {
            Ok(e) => e,
            Err(error) => {
                preferences_log(root, &format!("ev=private.tombstone_unreadable error={error:?}"));
                return 1;
            }
        }
    };
    let mut failed = 0;
    for entry in entries
        .iter()
        .filter(|e| thread.is_none_or(|t| t == e.thread))
    {
        let outcome = run_entry(root, entry);
        for (id, homes) in &outcome.no_transcript {
            preferences_log(
                root,
                &format!(
                    "ev=private.cleanup_no_transcript thread={} provider_session={id} homes={homes:?}",
                    entry.thread
                ),
            );
        }
        if outcome.failures.is_empty() {
            let _g = TOMBSTONE_LOCK.lock().unwrap_or_else(|e| e.into_inner());
            let result = read_entries(root).and_then(|mut all| {
                all.retain(|e| e.thread != entry.thread);
                write_entries(root, &all)
            });
            match result {
                Ok(()) => preferences_log(
                    root,
                    &format!(
                        "ev=private.cleanup_done thread={} providers={} attachments={} files_removed={} no_transcript={}",
                        entry.thread,
                        entry.targets.iter().map(|t| t.ids.len()).sum::<usize>(),
                        entry.attachments.len(),
                        outcome.files_removed,
                        outcome.no_transcript.len()
                    ),
                ),
                Err(error) => {
                    failed += 1;
                    preferences_log(
                        root,
                        &format!(
                            "ev=private.tombstone_update_failed thread={} error={error:?}",
                            entry.thread
                        ),
                    );
                }
            }
        } else {
            failed += 1;
            for f in &outcome.failures {
                preferences_log(
                    root,
                    &format!(
                        "ev=private.cleanup_failed thread={} provider_session={} path={:?} reason={:?} (kept in private-cleanup.json for retry)",
                        entry.thread, f.session, f.path, f.reason
                    ),
                );
            }
        }
    }
    failed
}

/// At `Runtime::open`: finishes cleanups a crash or a failure left behind. Never purges sessions.
pub(crate) fn retry_pending(root: &Path) {
    let has_work = read_entries(root).map(|e| !e.is_empty()).unwrap_or(true);
    if has_work {
        run(root, None);
    }
}
