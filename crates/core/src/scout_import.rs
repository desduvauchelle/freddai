//! One-time, explicit import of the Scout app's data into Freddai's `scout-v6/` folder.
//!
//! * Source: ONLY the sibling `com.scout.desktop` app-data folder (flat `scout-*.json`, `scout-automation/`, ...). Freddai's own
//!   stale root-level `scout-*.json`, `scout-automation/`, `scout-notes/`, `scout-skills/` and the legacy `scout/` folder are never read or written.
//! * Refuses (named error, no force option) when `scout-v6/` already holds Scout state, or when the Scout host appears to be running
//!   (its `host.lock` is flock-held: same lock `host::serve` takes), so it can never overwrite live data or copy a half-written file.
//! * Copies into a staging directory next to the root, validates every `.json`, runs the v2 -> v3 inbox migration on the copy, pauses every
//!   activation, then moves the entries into `scout-v6/` (no-clobber; rolled back on any failure). The Scout folder is only ever read.
//! * Connector state (`connectors/imap-accounts.json`, `connectors/apple-mail-accounts.json`) is copied when Freddai has none, else merged by
//!   account `id` keeping Freddai's entry. Nothing else under `connectors*` / `google/` is touched and the Keychain is never read or written.
//!   What cannot be carried over is returned as `needs_reconnect`; ids that do not exist in Freddai are returned as `unresolved` (never rewritten).
use serde_json::{json, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

type R<T> = Result<T, String>;

pub const HOST_COMMANDS: &[&str] = &["scout_import_status", "scout_import_run"];
pub fn is_host_command(m: &str) -> bool {
    HOST_COMMANDS.contains(&m)
}

/// Folder name of the Scout app's data root, a sibling of Freddai's.
pub const SCOUT_APP_DIR: &str = "com.scout.desktop";
/// Scout state files (flat in the Scout root, inside `scout-v6/` in Freddai). `newsletter-checks.json` is flat in Scout too.
const STATE_FILES: [&str; 10] = [
    "scout-buckets.json",
    "scout-checks.json",
    "scout-feed.json",
    "scout-note-passes.json",
    "scout-sources.json",
    "scout-source-prefs.json",
    "scout-sync.json",
    "scout-mail-preview.json",
    "newsletter-checks.json",
    "scout-inbox.json",
];
const STATE_DIRS: [&str; 4] = [
    "scout-automation",
    "scout-notes",
    "scout-skills",
    "scout-workspace",
];
/// Directories whose mere presence (non-empty) in `scout-v6/` counts as existing Scout state. `scout-workspace` does not: the runtime creates it.
const STATE_DIRS_BLOCKING: [&str; 3] = ["scout-automation", "scout-notes", "scout-skills"];
const CONNECTOR_FILES: [&str; 2] = ["imap-accounts.json", "apple-mail-accounts.json"];
static IMPORT_LOCK: Mutex<()> = Mutex::new(());

/// Ids that exist in the running Freddai (agent accounts, projects, threads).
#[derive(Debug, Default, Clone)]
pub struct Known {
    pub accounts: HashSet<String>,
    pub projects: HashSet<String>,
    pub threads: HashSet<String>,
}

/// `<parent of the Freddai root>/com.scout.desktop`.
pub fn scout_root_for(root: &Path) -> PathBuf {
    root.parent().unwrap_or(Path::new(".")).join(SCOUT_APP_DIR)
}

fn data_dir(root: &Path) -> PathBuf {
    root.join(crate::scout_auto::DATA_DIR)
}
fn log(event: &str, fields: Value) {
    let mut f = fields;
    f["event"] = json!(event);
    crate::scout_log::event(&f);
}
fn refuse(code: &str, msg: String) -> String {
    log(
        "scout.import.refused",
        json!({"reason": code, "message": msg}),
    );
    format!("scout.import.{code}: {msg}")
}

fn tree_bytes(p: &Path) -> u64 {
    match fs::symlink_metadata(p) {
        Ok(m) if m.is_dir() => fs::read_dir(p)
            .map(|d| d.flatten().map(|e| tree_bytes(&e.path())).sum())
            .unwrap_or(0),
        Ok(m) => m.len(),
        Err(_) => 0,
    }
}
fn dir_has_entries(p: &Path) -> bool {
    fs::read_dir(p)
        .map(|mut d| d.next().is_some())
        .unwrap_or(false)
}

/// Names of Scout state already present in `<root>/scout-v6/`.
fn existing_state(root: &Path) -> Vec<String> {
    let d = data_dir(root);
    let mut out: Vec<String> = STATE_FILES
        .iter()
        .filter(|n| d.join(n).exists())
        .map(|n| (*n).to_owned())
        .collect();
    out.extend(
        STATE_DIRS_BLOCKING
            .iter()
            .filter(|n| dir_has_entries(&d.join(n)))
            .map(|n| format!("{n}/")),
    );
    out
}

/// Takes a shared lock on the Scout host's `host.lock` (opened read-only, never created or modified here) and returns it: keep the guard alive
/// while the Scout folder is being read, so a Scout host that starts mid-copy fails to take its exclusive lock instead of writing under us.
/// `Err(reason)` when the lock is held (Scout is running) or unreadable. `Ok(None)` when there is no lock file (Scout never ran a host).
/// The lock is an flock owned by the live process, so a stale file or a reused PID cannot fool it.
fn hold_scout_lock(scout: &Path) -> Result<Option<fs::File>, String> {
    let p = scout.join("host.lock");
    let f = match fs::File::open(&p) {
        Ok(f) => f,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => {
            return Err(format!(
                "cannot read {}: {e}; quit Scout and try again",
                p.display()
            ))
        }
    };
    f.try_lock_shared().map_err(|_| {
        "The Scout app is running (its host.lock is held). Quit Scout first, then import."
            .to_owned()
    })?;
    Ok(Some(f))
}
/// `Some(reason)` when the Scout host may be writing (status only; `run` holds the lock instead).
fn scout_running(scout: &Path) -> Option<String> {
    hold_scout_lock(scout).err()
}

pub fn status(root: &Path, scout: &Path) -> R<Value> {
    let found = scout.is_dir();
    let mut files = vec![];
    let mut blocked: Option<String> = None;
    if found {
        for n in STATE_FILES.iter() {
            if let Ok(m) = fs::metadata(scout.join(n)) {
                if m.is_file() {
                    files.push(json!({"name": n, "bytes": m.len()}));
                }
            }
        }
        for n in STATE_DIRS.iter() {
            if scout.join(n).is_dir() {
                files.push(json!({"name": format!("{n}/"), "bytes": tree_bytes(&scout.join(n))}));
            }
        }
        if !scout.join("scout-inbox.json").is_file() {
            blocked =
                Some("The Scout app folder has no scout-inbox.json: nothing to import.".into());
        }
    } else {
        blocked = Some(format!(
            "Scout app data folder not found at {}",
            scout.display()
        ));
    }
    let existing = existing_state(root);
    let already = !existing.is_empty();
    if already {
        blocked = Some(format!(
            "scout-v6 already holds Scout data ({}); the import never overwrites it.",
            existing.join(", ")
        ));
    } else if let (true, Some(why)) = (blocked.is_none(), scout_running(scout)) {
        blocked = Some(why);
    }
    let mut v = json!({"scout_app_found": found, "scout_app_path": scout.display().to_string(), "files": files, "already_imported": already});
    if let Some(b) = blocked {
        v["blocked_reason"] = json!(b);
    }
    Ok(v)
}

// ------------------------------------------------------------------ copy / validate

fn copy_tree(src: &Path, dst: &Path) -> R<u64> {
    let m = fs::symlink_metadata(src).map_err(|e| format!("{}: {e}", src.display()))?;
    if m.file_type().is_symlink() {
        return Err(format!(
            "{}: is a symbolic link; refusing to follow it",
            src.display()
        ));
    }
    if !m.is_dir() && !m.is_file() {
        return Err(format!(
            "{}: not a regular file or folder (socket/pipe/device); refusing to copy it",
            src.display()
        ));
    }
    if m.is_dir() {
        fs::create_dir_all(dst).map_err(|e| format!("{}: {e}", dst.display()))?;
        let mut n = 0;
        for e in fs::read_dir(src).map_err(|e| format!("{}: {e}", src.display()))? {
            let e = e.map_err(|e| e.to_string())?;
            if e.file_name().to_string_lossy().starts_with(".tmp-") {
                continue;
            }
            n += copy_tree(&e.path(), &dst.join(e.file_name()))?;
        }
        Ok(n)
    } else {
        fs::copy(src, dst).map_err(|e| format!("{} -> {}: {e}", src.display(), dst.display()))
    }
}

fn json_files(dir: &Path, out: &mut Vec<PathBuf>) {
    if let Ok(rd) = fs::read_dir(dir) {
        for e in rd.flatten() {
            let p = e.path();
            if p.is_dir() {
                json_files(&p, out);
            } else if p.extension().is_some_and(|x| x == "json") {
                out.push(p);
            }
        }
    }
}

fn read_json(p: &Path) -> R<Option<Value>> {
    match fs::read_to_string(p) {
        Ok(t) => serde_json::from_str(&t)
            .map(Some)
            .map_err(|e| format!("{}: not valid JSON ({e})", p.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: {e}", p.display())),
    }
}

/// Marks every activation in the staged `scout-automation/activations.json` paused. Returns how many were not paused before.
fn pause_all(data: &Path) -> R<usize> {
    let p = data.join("scout-automation").join("activations.json");
    let Some(mut v) = read_json(&p)? else {
        return Ok(0);
    };
    let rows = v
        .as_array_mut()
        .ok_or_else(|| format!("{}: expected a JSON array", p.display()))?;
    let mut n = 0;
    for r in rows.iter_mut() {
        if !r.is_object() {
            return Err(format!(
                "{}: expected every activation to be a JSON object",
                p.display()
            ));
        }
        if r["paused"] != json!(true) {
            r["paused"] = json!(true);
            n += 1;
        }
    }
    if n > 0 {
        fs::write(
            &p,
            serde_json::to_vec_pretty(&v).map_err(|e| e.to_string())?,
        )
        .map_err(|e| format!("{}: {e}", p.display()))?;
    }
    Ok(n)
}

// ------------------------------------------------------------------ references

fn add_unresolved(out: &mut Vec<Value>, file: &str, kind: &str, id: &str, used_by: String) {
    out.push(json!({"file": file, "kind": kind, "id": id, "used_by": used_by}));
}

fn unresolved_refs(data: &Path, known: &Known) -> R<Vec<Value>> {
    let mut out = vec![];
    let mut threads: BTreeMap<&str, HashSet<String>> = BTreeMap::new();
    let mut note_thread = |file: &'static str, id: Option<&str>| {
        if let Some(t) = id
            .map(str::trim)
            .filter(|t| !t.is_empty() && !known.threads.contains(*t))
        {
            threads.entry(file).or_default().insert(t.to_owned());
        }
    };
    let acct = |out: &mut Vec<Value>, file: &str, id: Option<&str>, used: String| {
        if let Some(id) = id
            .map(str::trim)
            .filter(|i| !i.is_empty() && !known.accounts.contains(*i))
        {
            add_unresolved(out, file, "agent_account", id, used);
        }
    };
    if let Some(v) = read_json(&data.join("scout-automation/activations.json"))? {
        for a in v.as_array().into_iter().flatten() {
            let b = a["bucket_id"].as_str().unwrap_or("?");
            acct(
                &mut out,
                "scout-automation/activations.json",
                a["account"].as_str(),
                format!("activation of bucket {b}"),
            );
            if let Some(p) = a["project"]
                .as_str()
                .map(str::trim)
                .filter(|p| !p.is_empty() && !known.projects.contains(*p))
            {
                add_unresolved(
                    &mut out,
                    "scout-automation/activations.json",
                    "project",
                    p,
                    format!("activation of bucket {b}"),
                );
            }
        }
    }
    if let Some(v) = read_json(&data.join("scout-buckets.json"))? {
        for b in v["buckets"].as_array().into_iter().flatten() {
            let bid = b["id"].as_str().unwrap_or("?");
            for s in b["steps"].as_array().into_iter().flatten() {
                for m in s["models"].as_array().into_iter().flatten() {
                    acct(
                        &mut out,
                        "scout-buckets.json",
                        m["agent"].as_str(),
                        format!(
                            "bucket {bid} step {} (backup model)",
                            s["id"].as_str().unwrap_or("?")
                        ),
                    );
                }
            }
        }
    }
    if let Some(v) = read_json(&data.join("scout-inbox.json"))? {
        for s in v["sources"].as_array().into_iter().flatten() {
            acct(
                &mut out,
                "scout-inbox.json",
                s["harnessAccount"].as_str(),
                format!("source {}", s["id"].as_str().unwrap_or("?")),
            );
        }
    }
    if let Some(v) = read_json(&data.join("scout-sources.json"))? {
        for h in v["harnesses"].as_array().into_iter().flatten() {
            acct(
                &mut out,
                "scout-sources.json",
                h["account"].as_str(),
                format!("harness {}", h["provider"].as_str().unwrap_or("?")),
            );
            note_thread("scout-sources.json", h["thread"].as_str());
        }
    }
    for r in read_json(&data.join("scout-automation/runs.json"))?
        .iter()
        .flat_map(|v| v.as_array().into_iter().flatten())
    {
        note_thread("scout-automation/runs.json", r["thread"].as_str());
    }
    for r in read_json(&data.join("scout-automation/proposals.json"))?
        .iter()
        .flat_map(|v| v.as_array().into_iter().flatten())
    {
        note_thread("scout-automation/proposals.json", r["run_thread"].as_str());
    }
    for r in read_json(&data.join("scout-note-passes.json"))?
        .iter()
        .flat_map(|v| v.as_array().into_iter().flatten())
    {
        note_thread("scout-note-passes.json", r["thread"].as_str());
    }
    for r in read_json(&data.join("newsletter-checks.json"))?
        .iter()
        .flat_map(|v| v.as_array().into_iter().flatten())
    {
        note_thread("newsletter-checks.json", r["thread"].as_str());
    }
    if let Ok(rd) = fs::read_dir(data.join("scout-notes")) {
        for e in rd.flatten() {
            if let Some(v) = read_json(&e.path())? {
                note_thread("scout-notes/", v["threadId"].as_str());
            }
        }
    }
    for (file, set) in threads {
        add_unresolved(&mut out, file, "thread", &format!("{} thread(s)", set.len()), "stored thread references; the threads themselves stay in the Scout app (their links will not open)".into());
    }
    Ok(out)
}

// ------------------------------------------------------------------ connectors

/// Copies or merges one connector accounts file. Returns `{file, action, added}`; Freddai's entries always win.
fn merge_connector_file(root: &Path, scout: &Path, name: &str) -> R<Option<Value>> {
    let src = scout.join("connectors").join(name);
    let Some(theirs) = read_json(&src)? else {
        return Ok(None);
    };
    let dst = root.join("connectors").join(name);
    let rows = |v: &Value| v["accounts"].as_array().cloned().unwrap_or_default();
    let theirs_rows = rows(&theirs);
    if theirs_rows.is_empty() {
        return Ok(None);
    }
    let rel = format!("connectors/{name}");
    let (out, action, added) = match read_json(&dst)? {
        None => (Value::Null, "copied", theirs_rows.len()),
        Some(mut ours) => {
            let have: HashSet<String> = rows(&ours)
                .iter()
                .filter_map(|a| a["id"].as_str().map(str::to_owned))
                .collect();
            let new: Vec<Value> = theirs_rows
                .into_iter()
                .filter(|a| a["id"].as_str().is_some_and(|i| !have.contains(i)))
                .collect();
            if new.is_empty() {
                return Ok(Some(
                    json!({"file": rel, "action": "kept_freddai", "added": 0}),
                ));
            }
            let n = new.len();
            let list = ours["accounts"].as_array_mut().ok_or_else(|| {
                format!(
                    "{}: Freddai's file has no accounts array; left untouched",
                    dst.display()
                )
            })?;
            list.extend(new);
            (ours, "merged", n)
        }
    };
    let dir = root.join("connectors");
    crate::runtime::private_dir(&dir)?;
    let bytes = if action == "copied" {
        fs::read(&src).map_err(|e| format!("{}: {e}", src.display()))?
    } else {
        serde_json::to_vec_pretty(&out).map_err(|e| e.to_string())?
    };
    crate::scout_auto::write_private_atomic(&dst, &bytes)?;
    Ok(Some(json!({"file": rel, "action": action, "added": added})))
}

fn push_nr(list: &mut Vec<Value>, kind: &str, label: &str, why: &str) {
    if !list
        .iter()
        .any(|v| v["kind"] == json!(kind) && v["label"] == json!(label))
    {
        list.push(json!({"kind": kind, "label": label, "why": why}));
    }
}

fn needs_reconnect(
    root: &Path,
    scout: &Path,
    data: &Path,
    merges: &[Value],
    merge_errors: &[(String, String)],
) -> Vec<Value> {
    let mut nr: Vec<Value> = vec![];
    // Active provider choice.
    let scout_provider = match fs::read_to_string(scout.join("connectors.json")) {
        Ok(t) => serde_json::from_str::<Value>(&t)
            .ok()
            .and_then(|v| v["provider"].as_str().map(str::to_owned))
            .unwrap_or_else(|| crate::connectors::DEFAULT_PROVIDER.into()),
        Err(_) => crate::connectors::DEFAULT_PROVIDER.into(),
    };
    match crate::connectors::provider(root) {
        Ok(p) if p != scout_provider => push_nr(&mut nr, "provider", &scout_provider, &format!("Scout used the \"{scout_provider}\" connector provider; Freddai is set to \"{p}\" and is not changed. Mail sources saved under \"{scout_provider}\" are parked until you switch Freddai's provider in Settings > Connected services.")),
        Err(e) => push_nr(&mut nr, "provider", &scout_provider, &format!("Freddai's connector provider cannot be read ({e}); sources may not sync.")),
        _ => {}
    }
    for (file, e) in merge_errors {
        push_nr(
            &mut nr,
            "connector_file",
            file,
            &format!("Could not carry over: {e}"),
        );
    }
    for m in merges {
        if m["file"] == json!("connectors/imap-accounts.json")
            && m["added"].as_u64().unwrap_or(0) > 0
        {
            push_nr(&mut nr, "imap_account", "IMAP accounts", "Account list carried over. App passwords are Keychain items (never copied); Freddai's IMAP connector reads the same Keychain service as Scout (com.scout.connectors), so they should work: open Settings > Connected services and check each IMAP account signs in.");
        }
    }
    let google: HashSet<String> = crate::google::list_accounts(root)
        .map(|a| a.into_iter().map(|a| a.email.to_lowercase()).collect())
        .unwrap_or_default();
    // Scout's directly connected Google accounts (tokens live in Keychain service com.scout.google, Freddai reads com.freddai.google).
    if let Ok(Some(v)) = read_json(&scout.join("google/accounts.json")) {
        for a in v["accounts"].as_array().into_iter().flatten() {
            if let Some(e) = a["email"]
                .as_str()
                .map(str::to_lowercase)
                .filter(|e| !google.contains(e))
            {
                push_nr(&mut nr, "google_account", &e, "Directly connected Google account of the Scout app; its tokens are in Keychain service com.scout.google and are not copied. Connect it in Settings > Google accounts.");
            }
        }
    }
    if let Ok(Some(inbox)) = read_json(&data.join("scout-inbox.json")) {
        for s in inbox["sources"].as_array().into_iter().flatten() {
            if !matches!(s["kind"].as_str(), Some("gmail" | "calendar")) {
                continue;
            }
            let account = s["account"].as_str().unwrap_or("").trim().to_lowercase();
            let label = if account.is_empty() {
                s["id"].as_str().unwrap_or("?").to_owned()
            } else {
                account.clone()
            };
            let provider = s["provider"].as_str().unwrap_or("");
            let composio = provider == "composio"
                || s["serviceId"]
                    .as_str()
                    .is_some_and(|i| i.starts_with("ca_"));
            if composio {
                push_nr(&mut nr, "composio_connection", &label, "Connected through Composio under the Scout app's connector user id; Freddai uses its own Composio user, so this connection does not exist there. Reconnect it in Settings > Connected services (Composio key and its connection are not copied).");
            } else if matches!(provider, "imap" | "apple_mail") {
                // Covered by the connector account files above.
            } else if !account.is_empty() && !google.contains(&account) {
                push_nr(&mut nr, "google_account", &label, "Source reads a directly connected Google account that is not connected in Freddai. Connect it in Settings > Google accounts.");
            }
        }
    }
    if let Ok(Some(b)) = read_json(&data.join("scout-buckets.json")) {
        if b["settings"]["openrouterModel"].is_string()
            || b["settings"]["classifierModel"].is_string()
        {
            push_nr(&mut nr, "openrouter_key", "OpenRouter API key", "Scout's key is in Keychain service com.scout.connectors and is not copied. Freddai uses its own key (com.freddai.connectors); add it in Settings if classification or triage reports a missing key.");
        }
    }
    nr
}

// ------------------------------------------------------------------ run

struct Staging(PathBuf);
impl Drop for Staging {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.0);
    }
}

/// Upper bound for everything the import copies (the state files are JSON; this stops a huge `scout-workspace/` from filling the disk).
const MAX_IMPORT_BYTES: u64 = 512 * 1024 * 1024;

pub fn run(root: &Path, scout: &Path, known: &Known) -> R<Value> {
    run_capped(root, scout, known, MAX_IMPORT_BYTES)
}

fn run_capped(root: &Path, scout: &Path, known: &Known, cap: u64) -> R<Value> {
    let _g = IMPORT_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    log(
        "scout.import.started",
        json!({"scout": scout.display().to_string(), "target": data_dir(root).display().to_string()}),
    );
    let fail = refuse;
    if !scout.is_dir() {
        return Err(fail(
            "scout_not_found",
            format!("Scout app data folder not found at {}", scout.display()),
        ));
    }
    let existing = existing_state(root);
    if !existing.is_empty() {
        return Err(fail(
            "already_imported",
            format!(
                "scout-v6 already holds Scout data ({}); the import never overwrites it.",
                existing.join(", ")
            ),
        ));
    }
    // Held until the copy into staging is complete.
    let scout_guard = hold_scout_lock(scout).map_err(|why| fail("scout_running", why))?;
    if !scout.join("scout-inbox.json").is_file() {
        return Err(fail(
            "nothing_to_import",
            "The Scout app folder has no scout-inbox.json.".into(),
        ));
    }
    let total: u64 = STATE_FILES
        .iter()
        .chain(STATE_DIRS.iter())
        .map(|n| tree_bytes(&scout.join(n)))
        .sum();
    if total > cap {
        return Err(fail("too_large", format!("the Scout state to import is {total} bytes, over the {cap} byte limit; nothing was imported")));
    }
    // Stage: <root>/.scout-import-<id>/scout-v6 is a pseudo-root for the migration; removed on every exit.
    let stage = Staging(root.join(format!(".scout-import-{}", uuid::Uuid::new_v4().simple())));
    let sdata = data_dir(&stage.0);
    let staged = (|| -> R<(bool, usize)> {
        fs::create_dir_all(&sdata)
            .map_err(|e| format!("cannot create staging {}: {e}", sdata.display()))?;
        for n in STATE_FILES {
            if scout.join(n).is_file() {
                copy_tree(&scout.join(n), &sdata.join(n))?;
            }
        }
        for n in STATE_DIRS {
            if scout.join(n).is_dir() {
                copy_tree(&scout.join(n), &sdata.join(n))?;
            }
        }
        let mut js = vec![];
        json_files(&sdata, &mut js);
        for p in &js {
            read_json(p)?;
        }
        let migrated = crate::scout_migrate::migrate_inbox_workspaces(&stage.0)?.is_some();
        let inbox = read_json(&sdata.join("scout-inbox.json"))?
            .ok_or("scout-inbox.json vanished from the staged copy")?;
        if inbox["version"] != json!(crate::scout_auto::INBOX_VERSION) {
            return Err(crate::scout_auto::inbox_version_error(
                &sdata.join("scout-inbox.json"),
                &inbox["version"],
            ));
        }
        if let Some(b) = read_json(&sdata.join("scout-buckets.json"))? {
            if b["version"] != json!(crate::scout_auto::BUCKETS_VERSION) {
                return Err(crate::scout_auto::buckets_version_error(
                    &sdata.join("scout-buckets.json"),
                    &b["version"],
                ));
            }
        }
        let paused = pause_all(&sdata)?;
        Ok((migrated, paused))
    })();
    drop(scout_guard);
    let (migrated, paused) =
        staged.map_err(|e| fail("validation_failed", format!("{e}; nothing was imported")))?;
    let unresolved = unresolved_refs(&sdata, known)
        .map_err(|e| fail("validation_failed", format!("{e}; nothing was imported")))?;

    // Land. Fast path: scout-v6 is absent or an empty folder -> ONE rename of the whole staged folder (atomic: a crash leaves either nothing or
    // everything). Otherwise (scout-v6 holds only non-state leftovers such as backups/ or scout-workspace/): no-clobber moves, scout-inbox.json last
    // (it is the "already imported" marker), full rollback on failure; a hard crash there leaves partial state that the next run refuses (never merges).
    let dest = data_dir(root);
    let mut names: Vec<String> = fs::read_dir(&sdata)
        .map_err(|e| e.to_string())?
        .flatten()
        .map(|e| e.file_name().to_string_lossy().into_owned())
        .collect();
    names.sort_by_key(|n| n == "scout-inbox.json");
    let mut copied = vec![];
    let atomic = match fs::symlink_metadata(&dest) {
        Err(e) => e.kind() == std::io::ErrorKind::NotFound,
        Ok(m) => m.is_dir() && !dir_has_entries(&dest),
    };
    let mut landed_whole = false;
    if atomic {
        let c: Vec<Value> = names.iter().map(|n| {
            let from = sdata.join(n);
            json!({"name": if from.is_dir() { format!("{n}/") } else { n.clone() }, "bytes": tree_bytes(&from)})
        }).collect();
        if fs::rename(&sdata, &dest).is_ok() {
            copied = c;
            landed_whole = true;
        }
    }
    if !landed_whole {
        let created_dest = !dest.exists();
        fs::create_dir_all(&dest).map_err(|e| {
            fail(
                "land_failed",
                format!("{}: {e}; nothing was imported", dest.display()),
            )
        })?;
        let mut landed: Vec<(PathBuf, bool)> = vec![];
        let land = (|| -> R<()> {
            for n in &names {
                let (from, to) = (sdata.join(n), dest.join(n));
                let is_dir = from.is_dir();
                if to.exists() {
                    if n == "scout-workspace" {
                        continue; // created by the runtime already; it is only the agents' working folder
                    }
                    // An EMPTY pre-existing folder of the same name is replaced by the rename (it holds nothing to lose).
                    let empty_dir = is_dir
                        && fs::symlink_metadata(&to).is_ok_and(|m| m.is_dir())
                        && !dir_has_entries(&to);
                    if !empty_dir {
                        return Err(format!("{} appeared while importing", to.display()));
                    }
                }
                let bytes = tree_bytes(&from);
                if is_dir {
                    fs::rename(&from, &to).map_err(|e| format!("{}: {e}", to.display()))?;
                } else {
                    fs::hard_link(&from, &to).map_err(|e| format!("{}: {e}", to.display()))?;
                }
                landed.push((to, is_dir));
                copied.push(json!({"name": if is_dir { format!("{n}/") } else { n.clone() }, "bytes": bytes}));
            }
            Ok(())
        })();
        if let Err(e) = land {
            for (p, is_dir) in landed.iter().rev() {
                let _ = if *is_dir {
                    fs::remove_dir_all(p)
                } else {
                    fs::remove_file(p)
                };
            }
            if created_dest {
                let _ = fs::remove_dir(&dest); // only succeeds when empty
            }
            return Err(fail(
                "land_failed",
                format!("{e}; scout-v6 was restored, nothing was imported"),
            ));
        }
    }

    // Connector account lists (additive, Freddai wins), then the report.
    let (mut merges, mut merge_errors) = (vec![], vec![]);
    for n in CONNECTOR_FILES {
        match merge_connector_file(root, scout, n) {
            Ok(Some(m)) => merges.push(m),
            Ok(None) => {}
            Err(e) => merge_errors.push((format!("connectors/{n}"), e)),
        }
    }
    let nr = needs_reconnect(root, scout, &sdata_after(root), &merges, &merge_errors);
    log(
        "scout.import.succeeded",
        json!({"copied": copied.len(), "bytes": copied.iter().filter_map(|c| c["bytes"].as_u64()).sum::<u64>(), "migrated": migrated, "pausedActivations": paused,
        "unresolved": unresolved.len(), "needsReconnect": nr.len(), "connectors": merges, "connectorErrors": merge_errors.len()}),
    );
    Ok(
        json!({"copied": copied, "paused_activations": paused, "needs_reconnect": nr, "unresolved": unresolved, "migrated": migrated, "connectors": merges}),
    )
}

fn sdata_after(root: &Path) -> PathBuf {
    data_dir(root)
}

pub fn host_call(rt: &crate::runtime::Runtime, method: &str, _p: &Value) -> R<Value> {
    let root = rt.root_dir();
    let scout = scout_root_for(&root);
    match method {
        "scout_import_status" => status(&root, &scout),
        "scout_import_run" => {
            let db = rt.snapshot();
            let known = Known {
                accounts: db.accounts.iter().map(|a| a.id.clone()).collect(),
                projects: db.projects.iter().map(|p| p.id.clone()).collect(),
                threads: db.sessions.iter().map(|s| s.id.clone()).collect(),
            };
            run(&root, &scout, &known)
        }
        _ => Err(format!("Unknown method {method}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use fs2::FileExt;

    fn base() -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("scout-import-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn put(p: &Path, content: &str) {
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, content).unwrap();
    }
    /// (freddai root, scout root) in a temp parent.
    fn roots() -> (PathBuf, PathBuf) {
        let b = base();
        let (f, s) = (b.join("com.freddai.desktop"), b.join(SCOUT_APP_DIR));
        fs::create_dir_all(&f).unwrap();
        fs::create_dir_all(&s).unwrap();
        (f, s)
    }
    const INBOX: &str = r#"{"version":3,"generated":1,"workspaces":[],"items":[],"sources":[{"id":"svc-ca_1","kind":"gmail","account":"A@x.com","provider":"composio","serviceId":"ca_1"},{"id":"src-gmail-b","kind":"gmail","account":"b@x.com","harnessAccount":"ghost-agent"}]}"#;
    fn fake_scout(s: &Path) {
        put(&s.join("scout-inbox.json"), INBOX);
        put(
            &s.join("scout-buckets.json"),
            r#"{"version":2,"buckets":[{"id":"b1","steps":[{"id":"st","models":[{"agent":"ghost-model-agent","model":""}]}]}],"settings":{"classifierModel":"m"}}"#,
        );
        put(&s.join("scout-checks.json"), r#"{"version":1,"checks":[]}"#);
        put(&s.join("scout-feed.json"), r#"{"version":1,"entries":[]}"#);
        put(
            &s.join("scout-note-passes.json"),
            r#"[{"thread":"t-gone"}]"#,
        );
        put(
            &s.join("scout-sources.json"),
            r#"{"version":1,"harnesses":[]}"#,
        );
        put(
            &s.join("scout-source-prefs.json"),
            r#"{"version":1,"sources":{}}"#,
        );
        put(&s.join("scout-sync.json"), "{}");
        put(&s.join("scout-mail-preview.json"), "{}");
        put(
            &s.join("scout-automation/activations.json"),
            r#"[{"bucket_id":"b1","revision":"r","mode":"training","enforcement":"advisory","paused":false,"activated_at":1,"warnings":[],"account":"ghost-acct","project":"ghost-proj","source_accounts":[]},{"bucket_id":"b2","revision":"r","mode":"automatic","enforcement":"enforced","paused":false,"activated_at":1,"warnings":[]}]"#,
        );
        put(&s.join("scout-automation/issues.json"), "[]");
        put(&s.join("scout-automation/proposals.json"), "[]");
        put(
            &s.join("scout-automation/runs.json"),
            r#"[{"thread":"t-run"}]"#,
        );
        put(&s.join("scout-automation/undo.json"), "[]");
        put(
            &s.join("scout-notes/note-b1.json"),
            r#"{"id":"n","threadId":"t-note"}"#,
        );
        put(&s.join("scout-skills/b1/SKILL.md"), "# not json {");
        fs::create_dir_all(s.join("scout-workspace")).unwrap();
        // never copied
        put(&s.join("workspace.db"), "db");
        put(&s.join("logs/scout-events.log"), "x");
        put(&s.join("backups/old"), "x");
        put(&s.join("accounts/a/x"), "x");
        put(&s.join("host.sock"), "");
        put(&s.join("connectors/mcp-1.json"), r#"{"secret":"no"}"#);
    }
    fn snapshot(dir: &Path) -> BTreeMap<String, Vec<u8>> {
        fn walk(base: &Path, d: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
            for e in fs::read_dir(d).into_iter().flatten().flatten() {
                let p = e.path();
                if p.is_dir() {
                    walk(base, &p, out);
                } else {
                    out.insert(
                        p.strip_prefix(base).unwrap().display().to_string(),
                        fs::read(&p).unwrap(),
                    );
                }
            }
        }
        let mut m = BTreeMap::new();
        walk(dir, dir, &mut m);
        m
    }
    fn known() -> Known {
        Known {
            accounts: ["real-acct".to_owned()].into(),
            projects: HashSet::new(),
            threads: ["t-run".to_owned()].into(),
        }
    }

    #[test]
    fn happy_path_lands_identical_bytes_and_pauses_activations() {
        let (f, s) = roots();
        fake_scout(&s);
        let before_scout = snapshot(&s);
        put(&f.join("scout-inbox.json"), "stale flat file");
        put(&f.join("scout-automation/activations.json"), "stale");
        put(&f.join("scout/old.json"), "legacy");
        let before_freddai_flat = snapshot(&f);
        let r = run(&f, &s, &known()).unwrap();
        let d = f.join("scout-v6");
        for n in [
            "scout-inbox.json",
            "scout-buckets.json",
            "scout-checks.json",
            "scout-feed.json",
            "scout-note-passes.json",
            "scout-sources.json",
            "scout-source-prefs.json",
            "scout-sync.json",
            "scout-mail-preview.json",
            "scout-automation/issues.json",
            "scout-automation/proposals.json",
            "scout-automation/runs.json",
            "scout-automation/undo.json",
            "scout-notes/note-b1.json",
            "scout-skills/b1/SKILL.md",
        ] {
            assert_eq!(
                fs::read(d.join(n)).unwrap(),
                fs::read(s.join(n)).unwrap(),
                "{n}"
            );
        }
        assert!(d.join("scout-workspace").is_dir());
        for n in [
            "workspace.db",
            "logs",
            "backups",
            "accounts",
            "host.sock",
            "connectors",
        ] {
            assert!(!d.join(n).exists(), "{n} must not be copied");
        }
        // activations: paused, everything else untouched
        let acts: Value =
            serde_json::from_slice(&fs::read(d.join("scout-automation/activations.json")).unwrap())
                .unwrap();
        assert!(acts
            .as_array()
            .unwrap()
            .iter()
            .all(|a| a["paused"] == json!(true)));
        assert_eq!(acts[0]["account"], json!("ghost-acct"));
        assert_eq!(r["paused_activations"], json!(2));
        // source folder byte-identical, stale Freddai root files byte-identical, no staging left
        assert_eq!(snapshot(&s), before_scout);
        let mut after_flat = snapshot(&f);
        after_flat.retain(|k, _| !k.starts_with("scout-v6"));
        assert_eq!(after_flat, before_freddai_flat);
        assert!(!fs::read_dir(&f).unwrap().flatten().any(|e| e
            .file_name()
            .to_string_lossy()
            .starts_with(".scout-import-")));
        // result shape
        assert!(r["copied"]
            .as_array()
            .unwrap()
            .iter()
            .any(|c| c["name"] == json!("scout-inbox.json") && c["bytes"].as_u64().unwrap() > 0));
        let un: Vec<(String, String)> = r["unresolved"]
            .as_array()
            .unwrap()
            .iter()
            .map(|u| {
                (
                    u["kind"].as_str().unwrap().into(),
                    u["id"].as_str().unwrap().into(),
                )
            })
            .collect();
        for want in [
            ("agent_account", "ghost-acct"),
            ("project", "ghost-proj"),
            ("agent_account", "ghost-agent"),
            ("agent_account", "ghost-model-agent"),
        ] {
            assert!(
                un.contains(&(want.0.into(), want.1.into())),
                "{want:?} in {un:?}"
            );
        }
        assert!(
            un.iter()
                .any(|(k, id)| k == "thread" && id == "1 thread(s)"),
            "{un:?}"
        ); // t-note / t-gone are per file; t-run is known
        let kinds: Vec<&str> = r["needs_reconnect"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n["kind"].as_str().unwrap())
            .collect();
        assert!(
            kinds.contains(&"composio_connection")
                && kinds.contains(&"google_account")
                && kinds.contains(&"openrouter_key"),
            "{kinds:?}"
        );
        // second run refuses and changes nothing
        let again = snapshot(&f);
        let e = run(&f, &s, &known()).unwrap_err();
        assert!(e.starts_with("scout.import.already_imported"), "{e}");
        assert_eq!(snapshot(&f), again);
        assert_eq!(status(&f, &s).unwrap()["already_imported"], json!(true));
    }

    #[test]
    fn refuses_when_scout_v6_already_has_state_and_changes_nothing() {
        let (f, s) = roots();
        fake_scout(&s);
        put(
            &f.join("scout-v6/scout-buckets.json"),
            r#"{"version":2,"buckets":[]}"#,
        );
        let before = snapshot(&f);
        let e = run(&f, &s, &known()).unwrap_err();
        assert!(e.starts_with("scout.import.already_imported"), "{e}");
        assert_eq!(snapshot(&f), before);
        assert!(!f.join("scout-v6/scout-inbox.json").exists());
        assert_eq!(status(&f, &s).unwrap()["already_imported"], json!(true));
    }

    #[test]
    fn refuses_while_scout_host_lock_is_held() {
        let (f, s) = roots();
        fake_scout(&s);
        let lock = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .read(true)
            .write(true)
            .open(s.join("host.lock"))
            .unwrap();
        lock.try_lock_exclusive().unwrap();
        let st = status(&f, &s).unwrap();
        assert!(
            st["blocked_reason"]
                .as_str()
                .unwrap()
                .contains("Quit Scout"),
            "{st}"
        );
        let e = run(&f, &s, &known()).unwrap_err();
        assert!(
            e.starts_with("scout.import.scout_running") && e.contains("Quit Scout first"),
            "{e}"
        );
        assert!(!f.join("scout-v6").exists());
        drop(lock);
        run(&f, &s, &known()).unwrap();
    }

    #[test]
    fn invalid_json_aborts_and_leaves_no_partial_scout_v6() {
        let (f, s) = roots();
        fake_scout(&s);
        put(&s.join("scout-notes/note-bad.json"), "{ not json");
        let before = snapshot(&s);
        let e = run(&f, &s, &known()).unwrap_err();
        assert!(
            e.starts_with("scout.import.validation_failed") && e.contains("note-bad.json"),
            "{e}"
        );
        assert!(!f.join("scout-v6").exists());
        assert!(
            fs::read_dir(&f).unwrap().next().is_none(),
            "staging left behind"
        );
        assert_eq!(snapshot(&s), before);
    }

    #[test]
    fn old_inbox_version_without_migration_input_is_rejected() {
        let (f, s) = roots();
        fake_scout(&s);
        put(
            &s.join("scout-inbox.json"),
            r#"{"version":9,"sources":[],"items":[]}"#,
        );
        let e = run(&f, &s, &known()).unwrap_err();
        assert!(
            e.contains("storage.inbox_version_unsupported") || e.contains("validation_failed"),
            "{e}"
        );
        assert!(!f.join("scout-v6").exists());
    }

    #[test]
    fn missing_scout_app_is_a_named_refusal() {
        let b = base();
        let f = b.join("com.freddai.desktop");
        fs::create_dir_all(&f).unwrap();
        let s = scout_root_for(&f);
        assert!(!status(&f, &s).unwrap()["scout_app_found"]
            .as_bool()
            .unwrap());
        assert!(run(&f, &s, &known())
            .unwrap_err()
            .starts_with("scout.import.scout_not_found"));
    }

    #[test]
    fn connector_files_are_copied_or_merged_never_overwriting_freddai() {
        let (f, s) = roots();
        fake_scout(&s);
        put(
            &s.join("connectors/imap-accounts.json"),
            r#"{"accounts":[{"id":"imap-1","email":"a@x.com","addedAt":"t"},{"id":"imap-2","email":"b@x.com","addedAt":"t"}]}"#,
        );
        put(
            &s.join("connectors/apple-mail-accounts.json"),
            r#"{"accounts":[{"id":"am-1","name":"n","email":"a@x.com","enabledAt":"t"}]}"#,
        );
        put(&s.join("connectors/user_id"), "scout-user");
        put(&s.join("connectors.json"), r#"{"provider":"imap"}"#);
        put(
            &s.join("google/accounts.json"),
            r#"{"accounts":[{"email":"g@x.com"}]}"#,
        );
        // Freddai: has its own imap list (id imap-1 differs) and own state files
        put(
            &f.join("connectors/imap-accounts.json"),
            r#"{"accounts":[{"id":"imap-1","email":"mine@x.com","addedAt":"t"}],"extra":1}"#,
        );
        put(&f.join("connectors/user_id"), "freddai-user");
        put(&f.join("connectors.json"), r#"{"provider":"composio"}"#);
        put(&f.join("google/accounts.json"), r#"{"accounts":[]}"#);
        let keep = [
            (
                "connectors/user_id",
                fs::read(f.join("connectors/user_id")).unwrap(),
            ),
            (
                "connectors.json",
                fs::read(f.join("connectors.json")).unwrap(),
            ),
            (
                "google/accounts.json",
                fs::read(f.join("google/accounts.json")).unwrap(),
            ),
        ];
        let r = run(&f, &s, &known()).unwrap();
        for (n, b) in keep {
            assert_eq!(fs::read(f.join(n)).unwrap(), b, "{n} was modified");
        }
        let imap: Value =
            serde_json::from_slice(&fs::read(f.join("connectors/imap-accounts.json")).unwrap())
                .unwrap();
        let ids: Vec<&str> = imap["accounts"]
            .as_array()
            .unwrap()
            .iter()
            .map(|a| a["id"].as_str().unwrap())
            .collect();
        assert_eq!(ids, ["imap-1", "imap-2"]);
        assert_eq!(imap["accounts"][0]["email"], json!("mine@x.com"));
        assert_eq!(imap["extra"], json!(1));
        // no Freddai apple file: copied as-is
        assert_eq!(
            fs::read(f.join("connectors/apple-mail-accounts.json")).unwrap(),
            fs::read(s.join("connectors/apple-mail-accounts.json")).unwrap()
        );
        let kinds: Vec<&str> = r["needs_reconnect"]
            .as_array()
            .unwrap()
            .iter()
            .map(|n| n["kind"].as_str().unwrap())
            .collect();
        assert!(
            kinds.contains(&"provider")
                && kinds.contains(&"imap_account")
                && kinds.contains(&"google_account"),
            "{kinds:?}"
        );
        assert!(!f.join("scout-v6/connectors").exists());
    }

    #[test]
    fn scout_lock_guard_blocks_a_host_until_dropped() {
        let (_f, s) = roots();
        put(&s.join("host.lock"), "");
        assert!(hold_scout_lock(&s).unwrap().is_some());
        let guard = hold_scout_lock(&s).unwrap().unwrap();
        let other = fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(s.join("host.lock"))
            .unwrap();
        assert!(
            other.try_lock_exclusive().is_err(),
            "a Scout host must not start while the import holds the lock"
        );
        drop(guard);
        assert!(other.try_lock_exclusive().is_ok());
        assert!(hold_scout_lock(&s).is_err());
        let (_f2, s2) = roots();
        assert!(
            hold_scout_lock(&s2).unwrap().is_none(),
            "absent lock file means no host ever ran"
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_in_the_source_are_refused_and_never_followed() {
        let (f, s) = roots();
        fake_scout(&s);
        let outside = base().join("secret.txt");
        fs::write(&outside, "top secret").unwrap();
        std::os::unix::fs::symlink(&outside, s.join("scout-notes/link.json")).unwrap();
        let e = run(&f, &s, &known()).unwrap_err();
        assert!(
            e.starts_with("scout.import.validation_failed") && e.contains("symbolic link"),
            "{e}"
        );
        assert!(!f.join("scout-v6").exists());
        assert!(
            fs::read_dir(&f).unwrap().next().is_none(),
            "staging left behind"
        );
        // a symlinked top-level state file is refused too
        let (f2, s2) = roots();
        fake_scout(&s2);
        fs::remove_file(s2.join("scout-feed.json")).unwrap();
        std::os::unix::fs::symlink(&outside, s2.join("scout-feed.json")).unwrap();
        assert!(run(&f2, &s2, &known())
            .unwrap_err()
            .contains("symbolic link"));
        assert!(!f2.join("scout-v6").exists());
    }

    #[cfg(unix)]
    #[test]
    fn fifo_in_the_source_is_refused_instead_of_hanging() {
        let (f, s) = roots();
        fake_scout(&s);
        let fifo = s.join("scout-notes/pipe.json");
        assert!(std::process::Command::new("mkfifo")
            .arg(&fifo)
            .status()
            .unwrap()
            .success());
        let e = run(&f, &s, &known()).unwrap_err();
        assert!(e.contains("not a regular file"), "{e}");
        assert!(!f.join("scout-v6").exists());
    }

    #[test]
    fn oversized_source_is_refused_before_copying() {
        let (f, s) = roots();
        fake_scout(&s);
        put(&s.join("scout-workspace/big.bin"), &"x".repeat(2000));
        let e = run_capped(&f, &s, &known(), 1000).unwrap_err();
        assert!(e.starts_with("scout.import.too_large"), "{e}");
        assert!(fs::read_dir(&f).unwrap().next().is_none());
    }

    #[test]
    fn non_object_activation_row_is_an_error_not_a_panic() {
        let (f, s) = roots();
        fake_scout(&s);
        put(&s.join("scout-automation/activations.json"), r#"[5]"#);
        let e = run(&f, &s, &known()).unwrap_err();
        assert!(
            e.starts_with("scout.import.validation_failed") && e.contains("JSON object"),
            "{e}"
        );
        assert!(!f.join("scout-v6").exists());
    }

    #[test]
    fn pre_existing_empty_scout_v6_and_empty_state_dirs_do_not_block_the_import() {
        let (f, s) = roots();
        fake_scout(&s);
        fs::create_dir_all(f.join("scout-v6")).unwrap();
        run(&f, &s, &known()).unwrap();
        assert!(f.join("scout-v6/scout-inbox.json").is_file());
        // scout-v6 with leftovers (backups/) and an EMPTY scout-notes/: per-entry path replaces the empty folder
        let (f2, s2) = roots();
        fake_scout(&s2);
        put(&f2.join("scout-v6/backups/keep"), "k");
        fs::create_dir_all(f2.join("scout-v6/scout-notes")).unwrap();
        run(&f2, &s2, &known()).unwrap();
        assert!(f2.join("scout-v6/scout-notes/note-b1.json").is_file());
        assert_eq!(fs::read(f2.join("scout-v6/backups/keep")).unwrap(), b"k");
    }

    #[test]
    fn failed_landing_restores_the_pre_existing_scout_v6_exactly() {
        let (f, s) = roots();
        fake_scout(&s);
        // leftovers make it the per-entry path; a FILE named scout-notes cannot be replaced -> land fails after others landed
        put(&f.join("scout-v6/backups/keep"), "k");
        put(&f.join("scout-v6/scout-notes"), "i am a file");
        let before = snapshot(&f);
        let e = run(&f, &s, &known()).unwrap_err();
        assert!(e.starts_with("scout.import.land_failed"), "{e}");
        assert_eq!(snapshot(&f), before);
        assert!(!fs::read_dir(&f).unwrap().flatten().any(|e| e
            .file_name()
            .to_string_lossy()
            .starts_with(".scout-import-")));
    }
}
