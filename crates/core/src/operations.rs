//! Owned-action operation envelope: every write made through Freddai's own MCP tools is claimed
//! durably before it runs, replayed idempotently by `request_id`, recorded with a redacted
//! outcome, and checked against a run policy (Unrestricted / Training / Automatic).
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::Write,
    path::{Path, PathBuf},
    sync::Mutex,
};

// ------------------------------------------------------------------ classification

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum WriteClass {
    Read,
    Prepare,
    Change,
}

const READ: &[&str] = &[
    "freddai_context",
    "freddai_list_projects",
    "freddai_list_agents",
    "freddai_list_threads",
    "freddai_read_thread",
    "freddai_get_permissions",
    "freddai_search_history",
    "freddai_voice_dictionary_list",
    "freddai_voice_dictionary_preview",
    "freddai_list_schedules",
    "freddai_list_previews",
    "freddai_list_google_triggers",
    "freddai_google_accounts",
    "freddai_mail_sources",
    "freddai_mail_search",
    "freddai_mail_read",
    "freddai_mail_labels",
    "freddai_gmail_search",
    "freddai_gmail_read",
    "freddai_gmail_labels",
    "freddai_gmail_draft_list",
    "freddai_calendar_list",
    "freddai_calendar_events",
    "freddai_calendar_freebusy",
    "freddai_drive_search",
    "freddai_drive_read",
    "freddai_todo_list",
    "freddai_note_list",
    "freddai_note_read",
    "freddai_memory_search",
    "freddai_procedure_search",
    "freddai_whatsapp_read",
    "freddai_vault_list",
    "freddai_vault_status",
    "freddai_handoff_status",
    "freddai_browser_read",
    "freddai_browser_status",
    "freddai_crm_list_contacts",
    "freddai_crm_get_contact",
    "freddai_list_boards",
    "freddai_get_board",
    // Deprecated pre-rename names, classified exactly like the new ones.
    "freddai_list_pages",
    "freddai_get_page",
    "freddai_apple_mail_mailboxes",
    "freddai_apple_mail_search",
    "freddai_apple_mail_read",
    "freddai_apple_calendar_list_calendars",
    "freddai_apple_calendar_list_events",
    "freddai_scout_issue_check",
    "freddai_scout_read_mail",
    "freddai_scout_run_status",
];
const PREPARE: &[&str] = &[
    "freddai_gmail_draft_create",
    "freddai_gmail_draft_update",
    "freddai_gmail_draft_delete",
    "freddai_mail_draft",
    "freddai_gmail_attachment_save",
    "freddai_mail_attachment_save",
    "freddai_drive_download",
    "freddai_drive_upload",
    "freddai_drive_create_folder",
    "freddai_memory_remember",
    "freddai_memory_forget",
    "freddai_propose",
    "freddai_soul_propose",
    "freddai_procedure_propose",
    "freddai_procedure_report",
    "freddai_handoff_request",
    "freddai_share_preview",
    "freddai_stop_preview",
    "freddai_todo_add",
    "freddai_todo_update",
    "freddai_review_result",
    "freddai_report_back",
    "freddai_note_write",
    "freddai_user_profile_update",
    // The user's speech-to-text corrections: internal data, never an outward action.
    "freddai_voice_dictionary_add",
    "freddai_voice_dictionary_update",
    "freddai_voice_dictionary_remove",
    // Only decorates the calling chat's own next reply with a quote; nothing leaves Freddai.
    "freddai_quote_reply",
    // Pins a thread in the owner's list: metadata only, reversible, never interrupts work.
    "freddai_pin_thread",
    // Boards are internal to the app (nothing leaves the user's devices) and a scheduled refresh run must be able to
    // save its result without being held, so they are Prepare, not Change. Scout's guarded threads still refuse them.
    "freddai_create_board",
    "freddai_update_board",
    "freddai_board_action",
    "freddai_board_data",
    // Deprecated pre-rename names (old schedules and stored instructions still call them), same class.
    "freddai_create_page",
    "freddai_update_page",
    "freddai_page_action",
    "freddai_scout_propose",
    "freddai_scout_write_inbox",
    "freddai_scout_write_note",
    "freddai_scout_edit_note",
    "freddai_scout_suggest_buckets",
    // Host-only Scout mail steps on a services-connected Gmail account (scout_mail.rs).
    "services_gmail_draft",
    "services_gmail_draft_delete",
    // Prepares one reply draft (never sends): the form_draft step (scout_form_draft.rs).
    "services_gmail_form_draft",
];
const CHANGE: &[&str] = &[
    "freddai_gmail_send",
    "freddai_gmail_modify",
    "freddai_mail_send",
    "freddai_mail_modify",
    "freddai_calendar_event_create",
    "freddai_calendar_event_update",
    "freddai_calendar_event_delete",
    "freddai_start_task",
    "freddai_send_message",
    "freddai_set_permission_mode",
    "freddai_save_schedule",
    "freddai_schedule_action",
    "freddai_save_google_trigger",
    "freddai_google_trigger_action",
    "freddai_vault_fill",
    "freddai_crm_save_contact",
    "freddai_crm_add_activity",
    "freddai_crm_update_activity",
    "freddai_crm_delete_activity",
    // Opening a web page can submit a form or trigger a state change on a signed-in site.
    "freddai_browser_open",
    "freddai_apple_calendar_create_event",
    // Host-only Scout mail steps on a services-connected Gmail account (scout_mail.rs).
    "services_gmail_modify",
    "services_gmail_unsubscribe",
    "services_gmail_send",
    // Scout skill and chat threads: the one path to change a connected service, approved by the owner per call.
    "freddai_service_write",
];

/// Send tools no Scout-launched agent run may call (`run_with_scout` holds them).
const SCOUT_NEVER_SEND: &[&str] = &[
    "freddai_gmail_send",
    "freddai_mail_send",
    "services_gmail_send",
];

/// Draft tools a Scout-launched run may not call directly (see `run_with_scout`); the owner's own threads still may.
const SCOUT_HELD_DRAFTS: &[&str] = &[
    "freddai_gmail_draft_create",
    "freddai_gmail_draft_update",
    "freddai_gmail_draft_delete",
    "freddai_mail_draft",
];

/// `Some` only for tools named in the explicit table.
pub fn classify_known(tool: &str) -> Option<WriteClass> {
    if READ.contains(&tool) {
        Some(WriteClass::Read)
    } else if PREPARE.contains(&tool) {
        Some(WriteClass::Prepare)
    } else if CHANGE.contains(&tool) {
        Some(WriteClass::Change)
    } else {
        None
    }
}
/// Unknown tools fail closed as `Change`.
pub fn classify(tool: &str) -> WriteClass {
    classify_known(tool).unwrap_or(WriteClass::Change)
}
/// Classification of one call: like [`classify`], but `freddai_mail_draft` with `action: "list"` is a Read
/// (as `freddai_gmail_draft_list` was); create, update and delete stay Prepare.
pub fn classify_call(tool: &str, args: &Value) -> WriteClass {
    if tool == "freddai_mail_draft" && args["action"].as_str() == Some("list") {
        return WriteClass::Read;
    }
    classify(tool)
}
/// Adds an optional `request_id` property to a Prepare/Change tool schema that lacks one.
pub(crate) fn add_request_id(tool: &mut Value) {
    let name = tool["name"].as_str().unwrap_or("").to_owned();
    if classify(&name) == WriteClass::Read {
        return;
    }
    if let Some(props) = tool["inputSchema"]["properties"].as_object_mut() {
        props.entry("request_id").or_insert_with(|| {
            json!({"type":"string","description":"Optional idempotency key. Reuse it when retrying this exact call so the write happens once; reusing it with different arguments is rejected."})
        });
    }
}

// ------------------------------------------------------------------ normalization

fn looks_like_email(s: &str) -> bool {
    s.contains('@') && !s.chars().any(char::is_whitespace)
}
fn normalize_value(v: &Value, key: Option<&str>) -> Value {
    match v {
        Value::String(s) => {
            let t = s.trim();
            if key == Some("account") || looks_like_email(t) {
                json!(t.to_lowercase())
            } else {
                json!(t)
            }
        }
        Value::Array(a) => Value::Array(a.iter().map(|x| normalize_value(x, key)).collect()),
        Value::Object(o) => {
            let sorted: BTreeMap<&String, &Value> = o.iter().collect();
            let mut out = Map::new();
            for (k, x) in sorted {
                out.insert(k.clone(), normalize_value(x, Some(k)));
            }
            Value::Object(out)
        }
        other => other.clone(),
    }
}
/// Sorted keys, trimmed strings, lowercased emails/account; drops `request_id` and `user_requested`.
pub fn normalize_args(_tool: &str, args: &Value) -> Value {
    let mut v = normalize_value(args, None);
    if let Some(o) = v.as_object_mut() {
        o.remove("request_id");
        o.remove("user_requested");
    }
    v
}
pub fn args_hash(tool: &str, args: &Value) -> String {
    let canon = serde_json::to_string(&normalize_args(tool, args)).unwrap_or_default();
    let mut h = Sha256::new();
    h.update(tool.as_bytes());
    h.update(b"\n");
    h.update(canon.as_bytes());
    h.finalize().iter().map(|b| format!("{b:02x}")).collect()
}

#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Destination {
    pub account: Option<String>,
    pub target: Option<String>,
}
fn joined(args: &Value, keys: &[&str]) -> Option<String> {
    let mut parts: Vec<String> = Vec::new();
    for k in keys {
        match &args[*k] {
            Value::String(s) => parts.push(s.trim().to_lowercase()),
            Value::Array(a) => parts.extend(
                a.iter()
                    .filter_map(Value::as_str)
                    .map(|s| s.trim().to_lowercase()),
            ),
            _ => {}
        }
    }
    (!parts.is_empty()).then(|| parts.join(","))
}
pub fn destination(tool: &str, args: &Value) -> Destination {
    let account = args["account"].as_str().map(|s| s.trim().to_lowercase());
    let id = |keys: &[&str]| {
        keys.iter()
            .find_map(|k| args[*k].as_str())
            .map(str::to_owned)
    };
    let target = if tool.starts_with("freddai_gmail_")
        || matches!(
            tool,
            "freddai_mail_draft"
                | "freddai_mail_send"
                | "freddai_mail_modify"
                | "freddai_mail_attachment_save"
        )
        || tool == "services_gmail_send"
    {
        joined(args, &["to", "cc", "bcc"]).or_else(|| id(&["draft_id", "thread_id"]))
    } else if tool == "freddai_service_write" {
        id(&["slug"])
    } else if tool.starts_with("freddai_calendar_") {
        id(&["event_id"]).or_else(|| joined(args, &["attendees"]))
    } else if tool == "freddai_start_task" {
        id(&["project"])
    } else if tool == "freddai_send_message" || tool == "freddai_set_permission_mode" {
        id(&["thread"])
    } else if matches!(
        tool,
        "freddai_save_schedule"
            | "freddai_schedule_action"
            | "freddai_save_google_trigger"
            | "freddai_google_trigger_action"
    ) {
        id(&["id", "schedule", "trigger"])
    } else if matches!(
        tool,
        "freddai_update_board"
            | "freddai_board_action"
            | "freddai_update_page"
            | "freddai_page_action"
    ) {
        id(&["id"])
    } else {
        None
    };
    Destination { account, target }
}

// ------------------------------------------------------------------ claims

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ClaimState {
    Claimed,
    Executed,
    Failed,
    Uncertain,
    Held,
    Rejected,
    /// The tool returned `"terminal": false` (it is still waiting on something). Not a success:
    /// a retry with the same request_id re-executes.
    Incomplete,
}
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize)]
pub struct Caller {
    pub project: Option<String>,
    pub thread: Option<String>,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct PolicyRef {
    pub mode: String,
    pub run_id: Option<String>,
    pub rule_id: Option<String>,
    pub rule_revision: Option<u64>,
    pub proposal_id: Option<String>,
    /// Scout host execution only: the bucket mode and approval origin at the moment the step ran. Absent on every
    /// other claim and on claims written before this field existed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub scout: Option<ScoutExecRef>,
}
/// Why a Scout host step was allowed to run (recorded on its claim; `mode` is off / training / automatic).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ScoutExecRef {
    pub bucket_id: String,
    pub bucket_mode: String,
    pub approval_origin: String,
    pub proposal_id: String,
}
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Claim {
    pub id: String,
    pub request_id: Option<String>,
    pub tool: String,
    pub class: WriteClass,
    pub caller: Caller,
    pub destination: Destination,
    pub args_hash: String,
    /// [`launch_hash`] of a task start; absent on other tools and on records written before December 26, 2026.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub launch_hash: Option<String>,
    pub policy: PolicyRef,
    pub state: ClaimState,
    pub created_at: String,
    pub finished_at: Option<String>,
    pub outcome: Option<Value>,
    pub error: Option<String>,
}

static LOCK: Mutex<()> = Mutex::new(());

fn dir(root: &Path) -> PathBuf {
    root.join("operations")
}
fn claim_path(root: &Path, id: &str) -> PathBuf {
    dir(root).join(format!("claim-{id}.json"))
}
fn index_path(root: &Path) -> PathBuf {
    dir(root).join("index.json")
}
fn now() -> String {
    chrono::Utc::now().to_rfc3339()
}
/// Time-ordered id so file names sort by creation.
pub fn new_claim_id() -> String {
    format!(
        "{:013}-{}",
        chrono::Utc::now().timestamp_millis(),
        &uuid::Uuid::new_v4().simple().to_string()[..8]
    )
}
fn sync_dir(path: &Path) -> Result<(), String> {
    fs::File::open(path)
        .and_then(|d| d.sync_all())
        .map_err(|e| format!("{}: fsync directory failed: {e}", path.display()))
}
fn open_new(path: &Path) -> std::io::Result<fs::File> {
    let mut o = fs::OpenOptions::new();
    o.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut o, 0o600);
    o.open(path)
}
fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    let parent = path
        .parent()
        .ok_or_else(|| format!("{}: no parent directory", path.display()))?;
    let tmp = parent.join(format!(".tmp-{}", uuid::Uuid::new_v4().simple()));
    let result = (|| -> std::io::Result<()> {
        let mut f = open_new(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if let Err(e) = result {
        let _ = fs::remove_file(&tmp);
        return Err(format!("{}: write failed: {e}", path.display()));
    }
    sync_dir(parent)
}
fn ensure_dir(root: &Path) -> Result<PathBuf, String> {
    let d = dir(root);
    fs::create_dir_all(&d)
        .map_err(|e| format!("{}: cannot create operations directory: {e}", d.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = fs::set_permissions(&d, fs::Permissions::from_mode(0o700));
    }
    Ok(d)
}
fn read_claim(path: &Path) -> Result<Claim, String> {
    let text = fs::read_to_string(path)
        .map_err(|e| format!("{}: cannot read claim: {e}", path.display()))?;
    serde_json::from_str(&text).map_err(|e| {
        format!(
            "{}: claim file is corrupt ({e}); it was left untouched",
            path.display()
        )
    })
}
fn read_index(root: &Path) -> Result<BTreeMap<String, String>, String> {
    let p = index_path(root);
    match fs::read_to_string(&p) {
        Ok(t) => serde_json::from_str(&t).map_err(|e| {
            format!(
                "{}: index is corrupt ({e}); it was left untouched",
                p.display()
            )
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(BTreeMap::new()),
        Err(e) => Err(format!("{}: cannot read index: {e}", p.display())),
    }
}
fn write_index(root: &Path, idx: &BTreeMap<String, String>) -> Result<(), String> {
    write_atomic_private(
        &index_path(root),
        serde_json::to_string_pretty(idx)
            .unwrap_or_default()
            .as_bytes(),
    )
}
fn rewrite_claim(root: &Path, claim: &Claim) -> Result<(), String> {
    write_atomic_private(
        &claim_path(root, &claim.id),
        serde_json::to_string_pretty(claim)
            .map_err(|e| e.to_string())?
            .as_bytes(),
    )
}

/// Persist a new claim (`create_new`: an existing id is never overwritten) and index its request_id.
pub fn claim(root: &Path, c: &Claim) -> Result<(), String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let d = ensure_dir(root)?;
    let mut idx = read_index(root)?;
    if let Some(rid) = &c.request_id {
        if let Some(existing) = idx.get(rid) {
            if claim_path(root, existing).exists() {
                return Err(format!(
                    "request_id {rid} is already claimed by operation {existing}"
                ));
            }
        }
    }
    let path = claim_path(root, &c.id);
    let bytes = serde_json::to_string_pretty(c).map_err(|e| e.to_string())?;
    let mut f =
        open_new(&path).map_err(|e| format!("{}: cannot create claim: {e}", path.display()))?;
    f.write_all(bytes.as_bytes())
        .and_then(|_| f.sync_all())
        .map_err(|e| format!("{}: cannot write claim: {e}", path.display()))?;
    sync_dir(&d)?;
    if let Some(rid) = &c.request_id {
        idx.insert(rid.clone(), c.id.clone());
        if let Err(e) = write_index(root, &idx) {
            let mut dead = c.clone();
            dead.state = ClaimState::Rejected;
            dead.error = Some(format!("index update failed: {e}"));
            let _ = rewrite_claim(root, &dead);
            return Err(e);
        }
    }
    Ok(())
}
pub fn get(root: &Path, id: &str) -> Result<Option<Claim>, String> {
    let p = claim_path(root, id);
    if !p.exists() {
        return Ok(None);
    }
    read_claim(&p).map(Some)
}
pub fn by_request_id(root: &Path, request_id: &str) -> Result<Option<Claim>, String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let idx = read_index(root)?;
    match idx.get(request_id) {
        Some(id) => get(root, id),
        None => Ok(None),
    }
}
/// Record the end state. `outcome` is stored as given: callers redact first (see [`run`]).
pub fn finish(
    root: &Path,
    id: &str,
    state: ClaimState,
    outcome: Option<Value>,
    error: Option<String>,
) -> Result<(), String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut c = read_claim(&claim_path(root, id))?;
    c.state = state;
    c.finished_at = (state != ClaimState::Claimed).then(now);
    c.outcome = outcome;
    c.error = error;
    rewrite_claim(root, &c)
}
/// Newest first.
pub fn list(root: &Path, limit: usize) -> Result<Vec<Claim>, String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    list_locked(root, limit)
}
/// Claims made by `thread` (newest first), looking at the newest 500 claims. `since_ms` keeps only claims created at or after it.
pub fn thread_claims(
    root: &Path,
    thread: &str,
    since_ms: Option<u64>,
) -> Result<Vec<Claim>, String> {
    Ok(list(root, 500)?
        .into_iter()
        .filter(|c| c.caller.thread.as_deref() == Some(thread))
        .filter(|c| {
            since_ms.is_none_or(|since| {
                chrono::DateTime::parse_from_rfc3339(&c.created_at)
                    .is_ok_and(|t| t.timestamp_millis() >= since as i64)
            })
        })
        .collect())
}
/// The writes among `claims` that already happened (Executed, or Held for review), newest first, at most 50.
pub fn done_ops(claims: &[Claim]) -> Vec<crate::routing::DoneOp> {
    claims
        .iter()
        .filter(|c| matches!(c.state, ClaimState::Executed | ClaimState::Held))
        .take(50)
        .map(|c| crate::routing::DoneOp {
            tool: c.tool.clone(),
            target: c.destination.target.clone(),
            request_id: c.request_id.clone(),
        })
        .collect()
}
/// True when any claim is in a state whose outcome is unknown (`Claimed`, `Uncertain`): never retry those automatically.
pub fn has_unknown_outcome(claims: &[Claim]) -> bool {
    let states: Vec<&str> = claims
        .iter()
        .map(|c| match c.state {
            ClaimState::Claimed => "claimed",
            ClaimState::Uncertain => "uncertain",
            _ => "other",
        })
        .collect();
    crate::routing::unsafe_to_retry(&states)
}
fn claim_files(root: &Path) -> Result<Vec<PathBuf>, String> {
    let d = dir(root);
    let rd = match fs::read_dir(&d) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("{}: cannot list operations: {e}", d.display())),
    };
    let mut files: Vec<PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| {
            p.file_name()
                .and_then(|n| n.to_str())
                .is_some_and(|n| n.starts_with("claim-") && n.ends_with(".json"))
        })
        .collect();
    files.sort();
    Ok(files)
}
fn list_locked(root: &Path, limit: usize) -> Result<Vec<Claim>, String> {
    claim_files(root)?
        .iter()
        .rev()
        .take(limit)
        .map(|p| read_claim(p))
        .collect()
}
/// Compare-and-set Failed/Incomplete -> Claimed under the claims lock, so two concurrent retries of
/// one request_id cannot both run.
fn reclaim_for_retry(root: &Path, id: &str, corrected: Option<(String, Option<String>)>) -> Result<(), String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut c = read_claim(&claim_path(root, id))?;
    if !matches!(c.state, ClaimState::Failed | ClaimState::Incomplete) {
        return Err(format!("operation {id} is already being retried ({:?}); wait for it, or check the target before retrying with a new request_id", c.state));
    }
    c.state = ClaimState::Claimed;
    c.finished_at = None;
    c.error = None;
    if let Some((hash, launch)) = corrected {
        c.args_hash = hash;
        c.launch_hash = launch;
    }
    rewrite_claim(root, &c).map_err(|e| format!("Cannot record operation before running it: {e}"))
}
static CLAIMS_SEEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
const PRUNE_EVERY: u64 = 200;
const PRUNE_KEEP: usize = 1000;
/// Cheap counter: every 200th claim prunes settled history so the directory stays bounded.
fn note_claim(root: &Path) {
    if (CLAIMS_SEEN.fetch_add(1, std::sync::atomic::Ordering::Relaxed) + 1) % PRUNE_EVERY == 0 {
        let _ = prune(root, PRUNE_KEEP);
    }
}
/// Delete the oldest settled claims beyond `keep` (never Claimed/Held/Uncertain) and drop their index rows.
pub fn prune(root: &Path, keep: usize) -> Result<usize, String> {
    let _g = LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let files = claim_files(root)?;
    if files.len() <= keep {
        return Ok(0);
    }
    let mut idx = read_index(root)?;
    let mut removed = 0;
    for p in files.iter().take(files.len() - keep) {
        let c = read_claim(p)?;
        if matches!(
            c.state,
            ClaimState::Executed
                | ClaimState::Failed
                | ClaimState::Rejected
                | ClaimState::Incomplete
        ) {
            fs::remove_file(p).map_err(|e| format!("{}: cannot remove claim: {e}", p.display()))?;
            idx.retain(|_, v| *v != c.id);
            removed += 1;
        }
    }
    if removed > 0 {
        write_index(root, &idx)?;
    }
    Ok(removed)
}

// ------------------------------------------------------------------ policy

#[derive(Debug, Clone, PartialEq)]
pub struct ApprovedAction {
    pub tool: String,
    pub args_hash: String,
    pub proposal_id: String,
}
#[derive(Debug, Clone, PartialEq)]
pub enum Mode {
    Unrestricted,
    Training,
    Automatic { approved: Vec<ApprovedAction> },
}
#[derive(Debug, Clone, PartialEq)]
pub struct RunRef {
    pub run_id: String,
    pub rule_id: String,
    pub rule_revision: u64,
}
#[derive(Debug, Clone, PartialEq)]
pub struct Policy {
    pub mode: Mode,
    pub run: Option<RunRef>,
}
impl Policy {
    pub fn unrestricted() -> Self {
        Policy {
            mode: Mode::Unrestricted,
            run: None,
        }
    }
}
#[cfg(test)]
thread_local! {
    /// Per-thread so parallel tests do not see each other's policy.
    pub(crate) static TEST_POLICY: std::cell::RefCell<Option<Policy>> = const { std::cell::RefCell::new(None) };
}
/// True when the calling thread is a Scout run (`origin.kind` `scout_run` / `scout_skill`).
fn is_scout_run(rt: &crate::runtime::Runtime, ctx: &crate::mcp::Context) -> bool {
    #[cfg(test)]
    if TEST_SCOUT_RUN.with(|f| f.get()) {
        return true;
    }
    rt.is_scout_thread(ctx.thread.as_deref())
}
#[cfg(test)]
thread_local! {
    pub(crate) static TEST_SCOUT_RUN: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}
/// The policy governing this caller. Restricted runs register here via `Runtime::operation_policy`.
pub fn policy_for(rt: &crate::runtime::Runtime, ctx: &crate::mcp::Context) -> Policy {
    #[cfg(test)]
    if let Some(p) = TEST_POLICY.with(|p| p.borrow().clone()) {
        return p;
    }
    rt.operation_policy(ctx.thread.as_deref())
        .unwrap_or_else(Policy::unrestricted)
}

fn policy_ref(
    p: &Policy,
    approved: Option<&ApprovedAction>,
    scout: Option<&ScoutExecRef>,
) -> PolicyRef {
    PolicyRef {
        scout: scout.cloned(),
        mode: match p.mode {
            Mode::Unrestricted => "unrestricted",
            Mode::Training => "training",
            Mode::Automatic { .. } => "automatic",
        }
        .into(),
        run_id: p.run.as_ref().map(|r| r.run_id.clone()),
        rule_id: p.run.as_ref().map(|r| r.rule_id.clone()),
        rule_revision: p.run.as_ref().map(|r| r.rule_revision),
        proposal_id: approved.map(|a| a.proposal_id.clone()),
    }
}

// ------------------------------------------------------------------ envelope

/// Shared redaction over a recorded outcome, except short identifier values under id-like keys
/// (draft_id, thread, link, ...): replay must hand the agent the real ids, and the pattern masker
/// would otherwise blank UUIDs and Gmail ids. Anything shaped like a known token is still masked.
fn redact_outcome(v: &mut Value, key: Option<&str>) {
    match v {
        Value::String(s) => {
            let idlike = key.is_some_and(|k| {
                let k = k.to_lowercase();
                k.ends_with("id")
                    || k.ends_with("ids")
                    || matches!(
                        k.as_str(),
                        "thread" | "link" | "project" | "schedule" | "trigger" | "account"
                    )
            });
            let plain = s.len() <= 128
                && s.chars()
                    .all(|c| c.is_ascii_alphanumeric() || "-_.:@/".contains(c))
                && !["sk-", "ghp_", "xoxb-", "xoxp-", "AKIA", "eyJ"]
                    .iter()
                    .any(|p| s.starts_with(p));
            if !(idlike && plain) {
                *s = crate::redact::redact(s, &[]);
            }
        }
        Value::Array(a) => a.iter_mut().for_each(|x| redact_outcome(x, key)),
        Value::Object(o) => o.iter_mut().for_each(|(k, x)| redact_outcome(x, Some(k))),
        _ => {}
    }
}

/// Scout host mailbox tools whose repetition is harmless: an unsubscribe request sent twice to one sender, and label changes
/// (archive, label, trash, restore). A send or forward is never in this list.
fn is_repeatable_tool(tool: &str) -> bool {
    matches!(tool, "services_gmail_unsubscribe" | "services_gmail_modify")
}

fn is_uncertain(err: &str) -> bool {
    let e = err.to_lowercase();
    [
        "timed out",
        "timeout",
        "connection reset",
        "broken pipe",
        "eof",
    ]
    .iter()
    .any(|m| e.contains(m))
}
/// Errors that prove nothing was sent: argument validation, unknown tool, missing/revoked Google
/// connection (raised before any request is built), origin checks. Conservative on purpose: for a
/// `Change` tool anything else (HTTP errors, parse errors, ...) may have happened after the send.
pub fn is_pre_send_error(err: &str) -> bool {
    let e = err.to_lowercase();
    [
        "unknown freddai tool",
        // `runtime::refused_start`: routing refused before any thread or turn existed.
        "not started: ",
        "is not connected",
        "needs to be reconnected",
        "no google account is connected",
        "are missing. reconnect",
        "has not granted",
        "must be ",
        "must not ",
        "supply ",
        "pass either",
        "is required",
        "missing ",
        "is limited to",
        "nothing to do",
        "cannot be empty",
        "origin",
        "not allowed",
        "invalid argument",
        "invalid request_id",
        "unknown account",
        "no such account",
        // Thread refusals of freddai_send_message happen before anything is delivered.
        "thread not found",
        "cannot be messaged",
        "cannot message",
        "mode must be",
    ]
    .iter()
    .any(|m| e.contains(m))
}
/// Change tools: any error is Uncertain unless it is provably pre-send. Other classes keep the
/// narrow network-failure test (their retry is harmless: drafts and notes are idempotent prepares).
///
/// Scout's own mailbox tools are the exception (`is_repeatable_tool`): repeating them is harmless, and the engine behind them
/// answers with a definite error text, so a returned error is `Failed` and only a network-style failure (timeout, reset, EOF)
/// is `Uncertain`.
fn classify_error(class: WriteClass, tool: &str, err: &str) -> ClaimState {
    // A schedule save is one local write that is undone when it fails (`Runtime::save_schedule_with`): an error means
    // nothing was saved. Calling it uncertain made the retry replay this record as a success with no schedule behind it.
    if tool == "freddai_save_schedule" {
        return ClaimState::Failed;
    }
    let uncertain = if class == WriteClass::Change && is_repeatable_tool(tool) {
        is_uncertain(err)
    } else if class == WriteClass::Change {
        !is_pre_send_error(err) || is_uncertain(err)
    } else {
        is_uncertain(err)
    };
    if uncertain {
        ClaimState::Uncertain
    } else {
        ClaimState::Failed
    }
}
fn replayed(c: &Claim) -> Value {
    match c.outcome.clone() {
        Some(Value::Object(mut o)) => {
            o.insert("replayed".into(), json!(true));
            Value::Object(o)
        }
        Some(other) => json!({"replayed":true,"outcome":other}),
        None => json!({"replayed":true,"claim":c.id,"state":c.state}),
    }
}

/// Run `exec` inside the envelope. `exec` receives the arguments without `request_id`
/// (except for `freddai_start_task` and `freddai_send_message`, which use it themselves).
pub fn run(
    rt: &crate::runtime::Runtime,
    tool: &str,
    args: Value,
    ctx: &crate::mcp::Context,
    exec: impl FnOnce(Value) -> Result<Value, String>,
) -> Result<Value, String> {
    run_with_scout(rt, tool, args, ctx, None, exec)
}
/// Refuses a request_id that [`run`] would refuse because it was already used for a different call.
/// For calls that are held first: the owner must not approve something that is then refused.
pub fn check_request_id(root: &Path, tool: &str, args: &Value) -> Result<(), String> {
    let Some(rid) = args["request_id"].as_str().map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    match by_request_id(root, rid)? {
        Some(c) if corrected_retry(&c, tool) => Ok(()),
        Some(c) if c.tool != tool || c.args_hash != args_hash(tool, args) => Err(request_id_reused(rid)),
        // [`run`] would not run it again either.
        Some(c) if c.state != ClaimState::Executed => Err(unfinished_attempt(rid)),
        _ => Ok(()),
    }
}
/// A call that failed outright did nothing, so its request_id is not tied to the arguments that failed: the same
/// tool may be retried under it with corrected arguments (another agent, a fixed field). The id still names one
/// logical operation: once an attempt is running, held, executed or uncertain, different arguments are refused.
fn corrected_retry(c: &Claim, tool: &str) -> bool {
    c.tool == tool && c.state == ClaimState::Failed
}
fn unfinished_attempt(rid: &str) -> String {
    format!("an earlier attempt with request_id {rid} has no known result, so it is not run again; check the current state, then use a new request_id")
}
/// [`run`] answered an approved call with the record of an earlier attempt whose result is unknown: nothing ran now,
/// so it must not count as done.
pub fn replay_without_result(result: &Value) -> Option<String> {
    let unknown = result["replayed"] == true
        && (result["held"] == true || result["state"].as_str().is_some_and(|s| s != "executed"));
    unknown.then(|| "Not done: an earlier attempt with the same request_id has no known result, so it was not run again. Check the current state, then ask with a new request_id".into())
}
fn request_id_reused(rid: &str) -> String {
    format!("request_id {rid} was already used with different arguments; use a new request_id")
}
/// What a task start asks for, whoever runs it and under whatever id: its project and wording.
pub(crate) fn launch_hash(args: &Value) -> String {
    let prompt = args["prompt"].as_str().unwrap_or("").split_whitespace().collect::<Vec<_>>().join(" ");
    args_hash("launch", &json!({"project":args["project"],"prompt":prompt}))
}
/// The id of the one retry of a task start. Derived from the arguments, so the same call sent again finds the thread
/// its retry started.
pub(crate) fn retry_start_id(args: &Value) -> Option<String> {
    let rid = args["request_id"].as_str().map(str::trim).filter(|r| !r.is_empty())?;
    Some(format!("{rid}-retry-{}", &args_hash("freddai_start_task", args)[..12]))
}
/// The thread that a finished start under `rid` recorded.
pub(crate) fn started_thread(root: &Path, rid: &str) -> Result<Option<String>, String> {
    Ok(by_request_id(root, rid)?
        .and_then(|c| c.outcome.as_ref().and_then(|o| o["thread"].as_str().map(str::to_owned))))
}
/// May a start that was refused with `error` run once more under a fresh id? Only when that cannot do the same work
/// twice: nothing ran under its request_id (`session`: the thread that carries it, if any), or the id names other work.
pub(crate) fn check_start_retry(root: &Path, args: &Value, error: &str, session: Option<String>) -> Result<(), String> {
    let Some(rid) = args["request_id"].as_str().map(str::trim) else { return Err(error.into()) };
    let Some(c) = by_request_id(root, rid)? else { return Ok(()) };
    if c.tool != "freddai_start_task" {
        return Ok(());
    }
    if matches!(c.state, ClaimState::Claimed | ClaimState::Held | ClaimState::Rejected) {
        return Err(format!("{error}. Not retried automatically: an earlier attempt with this request_id may still be running. Check freddai_list_threads first"));
    }
    let Some(t) = started_thread(root, rid)?.or(session) else { return Ok(()) };
    match &c.launch_hash {
        Some(l) if *l != launch_hash(args) => Ok(()),
        Some(_) => Err(format!("{error}. This same task already started as thread {t} (freddai://thread/{t}), so no second one was started; use that thread")),
        None => Err(format!("{error}. Not retried automatically: thread {t} (freddai://thread/{t}) already uses this request_id and may be the same task. Read it, then start this one with a new request_id if it is different work")),
    }
}
/// [`run`] for a Scout host step: the claim also records the bucket mode and approval origin.
pub fn run_with_scout(
    rt: &crate::runtime::Runtime,
    tool: &str,
    args: Value,
    ctx: &crate::mcp::Context,
    scout: Option<ScoutExecRef>,
    exec: impl FnOnce(Value) -> Result<Value, String>,
) -> Result<Value, String> {
    let class = classify_call(tool, &args);
    if class == WriteClass::Read {
        return exec(args);
    }
    let root = rt.root_dir();
    let hash = args_hash(tool, &args);
    let request_id = args["request_id"]
        .as_str()
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    let mut retry_id: Option<String> = None;
    let mut retry_hash: Option<String> = None;
    if let Some(rid) = &request_id {
        if let Some(c) = by_request_id(&root, rid)? {
            let corrected = corrected_retry(&c, tool) && c.args_hash != hash;
            if !corrected && (c.tool != tool || c.args_hash != hash) {
                return Err(request_id_reused(rid));
            }
            if corrected {
                eprintln!("{}", json!({"event": "operation.retry_with_corrected_arguments", "tool": tool, "request_id": rid, "operation": c.id, "previous_error": c.error.as_deref().map(|e| e.chars().take(200).collect::<String>())}));
                retry_hash = Some(hash.clone());
            }
            match c.state {
                ClaimState::Executed | ClaimState::Held | ClaimState::Uncertain => {
                    if tool == crate::mcp_permissions::SET {
                        // A recorded level change is history, not the thread's level now: report the live truth, re-apply nothing.
                        return Ok(crate::mcp_permissions::replay(rt, &args, replayed(&c)));
                    }
                    return Ok(replayed(&c));
                }
                ClaimState::Failed | ClaimState::Incomplete => retry_id = Some(c.id),
                ClaimState::Claimed | ClaimState::Rejected => {
                    return Err(format!("request_id {rid}: operation {} is {:?} and its outcome is unknown; check the target before retrying with a new request_id", c.id, c.state));
                }
            }
        }
    }
    let policy = policy_for(rt, ctx);
    let mut approved: Option<ApprovedAction> = None;
    let mut hold_reason: Option<&str> = None;
    // A Scout agent run (triage, skill, note pass) never sends mail, whatever its policy says: sending waits for the
    // owner's approval of a bucket proposal, which the host itself carries out (`scout` is Some then).
    if scout.is_none() && SCOUT_NEVER_SEND.contains(&tool) && is_scout_run(rt, ctx) {
        hold_reason =
            Some("Scout runs never send mail by themselves: sending waits for your OK in Inflow");
    }
    // Gmail draft writes are Prepare for the owner's own threads (`Mode::Unrestricted`) and for Freddai's other restricted
    // threads, but a Scout run (Training or Automatic policy) holds them exactly like a Change: a draft there only comes
    // from an approved proposal's draft_reply step.
    let scout_held_draft =
        class == WriteClass::Prepare && SCOUT_HELD_DRAFTS.contains(&tool) && is_scout_run(rt, ctx);
    if class == WriteClass::Change || scout_held_draft {
        match &policy.mode {
            Mode::Unrestricted => {}
            Mode::Training => {
                hold_reason = Some("Training mode: this change waits for your review")
            }
            Mode::Automatic { approved: list } => {
                approved = list
                    .iter()
                    .find(|a| a.tool == tool && a.args_hash == hash)
                    .cloned();
                if approved.is_none() {
                    hold_reason = Some("Not part of the approved rule revision");
                }
            }
        }
    }
    let new_claim = |state: ClaimState, outcome: Option<Value>| Claim {
        id: new_claim_id(),
        request_id: request_id.clone(),
        tool: tool.into(),
        class,
        caller: Caller {
            project: ctx.project.clone(),
            thread: ctx.thread.clone(),
        },
        destination: destination(tool, &args),
        args_hash: hash.clone(),
        launch_hash: (tool == "freddai_start_task").then(|| launch_hash(&args)),
        policy: policy_ref(&policy, approved.as_ref(), scout.as_ref()),
        state,
        created_at: now(),
        finished_at: (state != ClaimState::Claimed).then(now),
        outcome,
        error: None,
    };
    if let Some(reason) = hold_reason {
        let mut c = new_claim(ClaimState::Held, None);
        let held = json!({"held":true,"claim":c.id,"reason":reason,"tool":tool});
        c.outcome = Some(held.clone());
        claim(&root, &c).map_err(|e| format!("Cannot record held operation: {e}"))?;
        note_claim(&root);
        return Ok(held);
    }
    let id = match retry_id {
        Some(id) => {
            let launch = (tool == "freddai_start_task").then(|| launch_hash(&args));
            reclaim_for_retry(&root, &id, retry_hash.map(|h| (h, launch)))?;
            id
        }
        None => {
            let c = new_claim(ClaimState::Claimed, None);
            claim(&root, &c)
                .map_err(|e| format!("Cannot record operation before running it: {e}"))?;
            note_claim(&root);
            c.id
        }
    };
    let mut inner = args;
    if !matches!(tool, "freddai_start_task" | "freddai_send_message") {
        if let Some(o) = inner.as_object_mut() {
            o.remove("request_id");
        }
    }
    let result = exec(inner);
    match &result {
        Ok(v) => {
            let mut rec = v.clone();
            crate::vault::redact_value(&root, &mut rec); // stored website logins first
            redact_outcome(&mut rec, None);
            // A tool that is still waiting (`"terminal": false`) has not finished: never Executed.
            let state = if v.get("terminal") == Some(&Value::Bool(false)) {
                ClaimState::Incomplete
            } else {
                ClaimState::Executed
            };
            finish(&root, &id, state, Some(rec), None).map_err(|e| {
                format!("The operation ran but its record could not be updated: {e}")
            })?;
        }
        Err(e) => {
            // A thread carries the request_id it was started with, so whether a failed start left one behind is known:
            // without a thread nothing ran, whatever the error says.
            let state = if tool == "freddai_start_task"
                && request_id.as_deref().is_some_and(|r| rt.session_of_request(r).is_none())
            {
                ClaimState::Failed
            } else {
                classify_error(class, tool, e)
            };
            let _ = finish(
                &root,
                &id,
                state,
                None,
                Some(crate::redact::redact(
                    &crate::vault::redact_text(&root, e),
                    &[],
                )),
            );
        }
    }
    result
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;
    use crate::google::test_support::{Response, TestEnv};
    use crate::mcp::{dispatch, Context, TEST_GOOGLE};

    fn mock(req: &crate::google::test_support::Request) -> Response {
        match req.path() {
            "/upload/gmail/v1/users/me/drafts" => Response::json(
                200,
                json!({"id":"d1","message":{"id":"m1","threadId":"t1"}}),
            ),
            "/upload/gmail/v1/users/me/messages/send" | "/gmail/v1/users/me/drafts/send" => {
                Response::json(200, json!({"id":"s1","threadId":"t1","labelIds":["SENT"]}))
            }
            _ => Response::json(404, json!({"error":{"message":"unexpected"}})),
        }
    }
    fn setup() -> (TestEnv, crate::runtime::Runtime) {
        let env = TestEnv::new(mock);
        env.connect("a@x.com", Some("tok"), 3600);
        TEST_GOOGLE.with(|c| *c.borrow_mut() = Some(env.ctx.clone()));
        let rt = crate::runtime::Runtime::open(env.root.0.clone()).unwrap();
        (env, rt)
    }
    fn teardown() {
        TEST_GOOGLE.with(|c| *c.borrow_mut() = None);
        TEST_POLICY.with(|p| *p.borrow_mut() = None);
    }
    fn draft_args(rid: &str, body: &str) -> Value {
        json!({"to":["B@x.com"],"subject":"Hi","body":body,"request_id":rid})
    }
    const DRAFTS: &str = "/upload/gmail/v1/users/me/drafts";

    #[test]
    fn classification_is_exhaustive_for_the_catalog() {
        let tolerated = ["freddai_procedure_", "freddai_vault_", "freddai_handoff_"];
        for t in crate::mcp::tools_listed(true, true) {
            let name = t["name"].as_str().unwrap();
            if tolerated.iter().any(|p| name.starts_with(p)) {
                continue;
            }
            let class = classify_known(name).unwrap_or_else(|| panic!("{name} is not classified"));
            let read_only = t["annotations"]["readOnlyHint"] == true;
            assert_eq!(
                class == WriteClass::Read,
                read_only,
                "{name} readOnlyHint disagrees with class {class:?}"
            );
        }
        assert_eq!(classify("freddai_gmail_send"), WriteClass::Change);
        assert_eq!(classify("freddai_gmail_draft_create"), WriteClass::Prepare);
        assert_eq!(classify("freddai_brand_new_tool"), WriteClass::Change);
    }
    #[test]
    fn mail_draft_list_is_a_read_and_other_draft_actions_are_prepare() {
        let c = |a: Value| classify_call("freddai_mail_draft", &a);
        assert_eq!(c(json!({"action":"list"})), WriteClass::Read);
        assert_eq!(c(json!({"action":"create"})), WriteClass::Prepare);
        assert_eq!(c(json!({})), WriteClass::Prepare);
        assert_eq!(c(json!({"action":"update"})), WriteClass::Prepare);
        assert_eq!(c(json!({"action":"delete"})), WriteClass::Prepare);
        assert_eq!(
            classify_call("freddai_mail_send", &json!({"action":"list"})),
            WriteClass::Change
        );
    }
    #[test]
    fn request_id_is_in_every_write_schema() {
        for t in crate::mcp::tools_listed(true, true) {
            let name = t["name"].as_str().unwrap();
            let has = t["inputSchema"]["properties"].get("request_id").is_some();
            if classify(name) != WriteClass::Read {
                assert!(has, "{name} lacks request_id");
            }
        }
    }
    #[test]
    fn normalize_and_hash_are_stable() {
        let a = json!({"to":["Bob@X.com "],"subject":" Hi ","account":"A@X.COM","request_id":"r1","user_requested":true});
        let b = json!({"account":"a@x.com","subject":"Hi","to":["bob@x.com"],"request_id":"r2"});
        assert_eq!(args_hash("t", &a), args_hash("t", &b));
        assert_ne!(args_hash("t", &a), args_hash("u", &a));
        assert_ne!(
            args_hash("t", &a),
            args_hash("t", &json!({"subject":"Other"}))
        );
        assert_eq!(args_hash("t", &a).len(), 64);
        let d = destination("freddai_gmail_send", &a);
        assert_eq!(d.account.as_deref(), Some("a@x.com"));
        assert_eq!(d.target.as_deref(), Some("bob@x.com"));
    }
    #[test]
    fn failed_tool_leaves_a_failed_claim_recorded_before_running() {
        let (env, rt) = setup();
        let ctx = Context {
            project: Some("p".into()),
            thread: None,
        };
        // Unknown draft id: the mock 404s, so the tool fails after the claim was written.
        let err = dispatch(
            &rt,
            "freddai_gmail_draft_delete",
            json!({"draft_id":"zz","request_id":"rf"}),
            &ctx,
        )
        .unwrap_err();
        let c = by_request_id(&env.root.0, "rf").unwrap().expect("claim");
        assert_eq!(c.state, ClaimState::Failed);
        assert!(c.error.is_some() && !err.is_empty());
        assert_eq!(c.caller.project.as_deref(), Some("p"));
        assert_eq!(c.class, WriteClass::Prepare);
        assert_eq!(c.policy.mode, "unrestricted");
        teardown();
    }
    #[test]
    fn same_request_id_replays_without_a_second_write() {
        let (env, rt) = setup();
        let ctx = Context::default();
        let first = dispatch(
            &rt,
            "freddai_gmail_draft_create",
            draft_args("r1", "hello"),
            &ctx,
        )
        .unwrap();
        assert_eq!(first["draft_id"], "d1");
        let again = dispatch(
            &rt,
            "freddai_gmail_draft_create",
            draft_args("r1", "hello"),
            &ctx,
        )
        .unwrap();
        assert_eq!(again["draft_id"], "d1");
        assert_eq!(again["replayed"], true);
        assert_eq!(env.server.count(DRAFTS), 1);
        teardown();
    }
    /// December 24, 08:13: a task refused for usage was retried under the same request_id with an agent picked by hand,
    /// and was refused again as "already used with different arguments".
    #[test]
    fn a_failed_call_is_retried_under_its_request_id_with_corrected_arguments_and_runs_once() {
        let (_env, rt) = setup();
        let ctx = Context::default();
        let args = |account: Option<&str>| json!({"project": "p", "prompt": "Fix repeated history loading", "request_id": "history-scroll", "account": account});
        let ran = std::sync::atomic::AtomicUsize::new(0);
        let start = |a: Value, outcome: Result<Value, String>| {
            run(&rt, "freddai_start_task", a, &ctx, |_| {
                ran.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                outcome
            })
        };
        let refused = start(args(None), Err("Not started: no allowed agent has a recent usage reading above its reserve".into())).unwrap_err();
        assert!(refused.starts_with("Not started"), "{refused}");
        // Same logical launch, corrected: it runs.
        let started = start(args(Some("rs-luc")), Ok(json!({"thread": "t1"}))).unwrap();
        assert_eq!(started["thread"], "t1");
        // Sent again (a lost answer): the recorded result, nothing runs twice.
        let again = start(args(Some("rs-luc")), Ok(json!({"thread": "t2"}))).unwrap();
        assert_eq!((&again["thread"], &again["replayed"]), (&json!("t1"), &json!(true)));
        // Once it ran, the id belongs to those arguments: a different task under it is refused.
        let other = start(args(Some("someone-else")), Ok(json!({"thread": "t3"}))).unwrap_err();
        assert!(other.contains("already used with different arguments"), "{other}");
        assert_eq!(ran.load(std::sync::atomic::Ordering::SeqCst), 2, "the refusal and the one start");
        // A distinct task has its own id and is untouched by all of this.
        let distinct = run(&rt, "freddai_start_task", json!({"project": "p", "prompt": "Game update", "request_id": "game-update"}), &ctx, |_| Ok(json!({"thread": "t9"}))).unwrap();
        assert_eq!(distinct["thread"], "t9");
        teardown();
    }
    #[test]
    fn two_retries_of_a_failed_call_at_the_same_moment_start_it_once() {
        let (_env, rt) = setup();
        let ctx = Context::default();
        let args = |account: &str| json!({"project": "p", "prompt": "Fix repeated history loading", "request_id": "history-race", "account": account});
        run(&rt, "freddai_start_task", json!({"project": "p", "prompt": "Fix repeated history loading", "request_id": "history-race"}), &ctx, |_| Err("Not started: usage".into())).unwrap_err();
        let ran = std::sync::atomic::AtomicUsize::new(0);
        let (entered_tx, entered) = std::sync::mpsc::channel();
        let (release_tx, release) = std::sync::mpsc::channel::<()>();
        let (first, second) = std::thread::scope(|scope| {
            let (rt, ctx, ran, args) = (&rt, &ctx, &ran, &args);
            let first = scope.spawn(move || {
                run(rt, "freddai_start_task", args("rs-luc"), ctx, |_| {
                    ran.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                    entered_tx.send(()).unwrap();
                    release.recv().unwrap();
                    Ok(json!({"thread": "t1"}))
                })
            });
            entered.recv().unwrap();
            // The second retry arrives while the first is starting the task, with yet another agent.
            let second = run(&rt, "freddai_start_task", args("lc"), &ctx, |_| {
                ran.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
                Ok(json!({"thread": "t2"}))
            });
            release_tx.send(()).unwrap();
            (first.join().unwrap(), second)
        });
        assert_eq!(first.unwrap()["thread"], "t1");
        let second = second.unwrap_err();
        assert!(second.contains("history-race"), "{second}");
        assert_eq!(ran.load(std::sync::atomic::Ordering::SeqCst), 1, "one thread was started");
        teardown();
    }
    #[test]
    fn reused_request_id_with_other_args_is_rejected() {
        let (env, rt) = setup();
        let ctx = Context::default();
        dispatch(
            &rt,
            "freddai_gmail_draft_create",
            draft_args("r2", "hello"),
            &ctx,
        )
        .unwrap();
        let err = dispatch(
            &rt,
            "freddai_gmail_draft_create",
            draft_args("r2", "different"),
            &ctx,
        )
        .unwrap_err();
        assert!(
            err.contains("already used with different arguments"),
            "{err}"
        );
        assert_eq!(env.server.count(DRAFTS), 1);
        teardown();
    }
    #[test]
    fn training_holds_send_and_allows_drafts() {
        let (env, rt) = setup();
        TEST_POLICY.with(|p| {
            *p.borrow_mut() = Some(Policy {
                mode: Mode::Training,
                run: None,
            })
        });
        let ctx = Context::default();
        let held = dispatch(
            &rt,
            "freddai_gmail_send",
            json!({"to":["b@x.com"],"subject":"Hi","body":"x","request_id":"s1"}),
            &ctx,
        )
        .unwrap();
        assert_eq!(held["held"], true);
        assert_eq!(
            held["reason"],
            "Training mode: this change waits for your review"
        );
        assert_eq!(
            env.server.count("/upload/gmail/v1/users/me/messages/send"),
            0
        );
        let c = get(&env.root.0, held["claim"].as_str().unwrap())
            .unwrap()
            .unwrap();
        assert_eq!(c.state, ClaimState::Held);
        assert_eq!(c.policy.mode, "training");
        let draft = dispatch(
            &rt,
            "freddai_gmail_draft_create",
            draft_args("r3", "hello"),
            &ctx,
        )
        .unwrap();
        assert_eq!(draft["draft_id"], "d1");
        teardown();
    }
    #[test]
    fn scout_runs_hold_drafts_while_other_restricted_threads_may_still_draft() {
        let (env, rt) = setup();
        TEST_POLICY.with(|p| {
            *p.borrow_mut() = Some(Policy {
                mode: Mode::Training,
                run: None,
            })
        });
        let ctx = Context::default();
        TEST_SCOUT_RUN.with(|f| f.set(true));
        for (tool, args) in [
            ("freddai_gmail_draft_create", draft_args("r3", "hello")),
            (
                "freddai_gmail_draft_update",
                json!({"draft_id":"d9","to":["b@x.com"],"subject":"Hi","body":"x","request_id":"r4"}),
            ),
            (
                "freddai_gmail_draft_delete",
                json!({"draft_id":"d9","request_id":"r5"}),
            ),
        ] {
            let h = dispatch(&rt, tool, args, &ctx).unwrap();
            assert_eq!(
                (h["held"].clone(), h["reason"].clone()),
                (
                    json!(true),
                    json!("Training mode: this change waits for your review")
                ),
                "{tool}"
            );
        }
        assert_eq!(env.server.count(DRAFTS), 0, "no draft reached Gmail");
        TEST_SCOUT_RUN.with(|f| f.set(false));
        let draft = dispatch(
            &rt,
            "freddai_gmail_draft_create",
            draft_args("r6", "hello"),
            &ctx,
        )
        .unwrap();
        assert_eq!(draft["draft_id"], "d1");
        teardown();
    }
    #[test]
    fn automatic_allows_only_the_approved_hash() {
        let (env, rt) = setup();
        let ok = json!({"to":["b@x.com"],"subject":"Hi","body":"approved"});
        let approved = ApprovedAction {
            tool: "freddai_gmail_send".into(),
            args_hash: args_hash("freddai_gmail_send", &ok),
            proposal_id: "prop1".into(),
        };
        let run = RunRef {
            run_id: "run1".into(),
            rule_id: "rule1".into(),
            rule_revision: 3,
        };
        TEST_POLICY.with(|p| {
            *p.borrow_mut() = Some(Policy {
                mode: Mode::Automatic {
                    approved: vec![approved],
                },
                run: Some(run),
            })
        });
        let ctx = Context::default();
        let sent = dispatch(&rt, "freddai_gmail_send", ok.clone(), &ctx).unwrap();
        assert_eq!(sent["message_id"], "s1");
        let mut other = ok.clone();
        other["body"] = json!("not approved");
        let held = dispatch(&rt, "freddai_gmail_send", other, &ctx).unwrap();
        assert_eq!(held["held"], true);
        assert_eq!(held["reason"], "Not part of the approved rule revision");
        assert_eq!(
            env.server.count("/upload/gmail/v1/users/me/messages/send"),
            1
        );
        let claims = list(&env.root.0, 10).unwrap();
        let executed = claims
            .iter()
            .find(|c| c.state == ClaimState::Executed)
            .unwrap();
        assert_eq!(executed.policy.proposal_id.as_deref(), Some("prop1"));
        assert_eq!(executed.policy.rule_revision, Some(3));
        teardown();
    }
    #[test]
    fn outcomes_are_redacted_in_the_record() {
        let root = crate::google::test_support::TempRoot::new();
        let id = new_claim_id();
        let c = Claim {
            id: id.clone(),
            request_id: None,
            tool: "t".into(),
            class: WriteClass::Change,
            caller: Caller::default(),
            destination: Destination::default(),
            args_hash: "h".into(),
            launch_hash: None,
            policy: PolicyRef {
                mode: "unrestricted".into(),
                run_id: None,
                rule_id: None,
                rule_revision: None,
                proposal_id: None,
                scout: None,
            },
            state: ClaimState::Claimed,
            created_at: now(),
            finished_at: None,
            outcome: None,
            error: None,
        };
        claim(&root.0, &c).unwrap();
        assert!(claim(&root.0, &c).is_err(), "duplicate id must be refused");
        let mut v = json!({"api_key":"sk-abcdefghijklmnopqrstuvwxyz123456","draft_id":"d-1","note":"token=abcdef123456"});
        redact_outcome(&mut v, None);
        assert_eq!(v["draft_id"], "d-1");
        finish(&root.0, &id, ClaimState::Executed, Some(v), None).unwrap();
        let text = fs::read_to_string(claim_path(&root.0, &id)).unwrap();
        assert!(
            !text.contains("abcdefghijklmnop") && !text.contains("abcdef123456"),
            "{text}"
        );
        assert_eq!(list(&root.0, 5).unwrap().len(), 1);
    }
    #[test]
    fn corrupt_claim_is_reported_and_not_overwritten() {
        let root = crate::google::test_support::TempRoot::new();
        ensure_dir(&root.0).unwrap();
        let path = claim_path(&root.0, "bad");
        fs::write(&path, "{not json").unwrap();
        let err = get(&root.0, "bad").unwrap_err();
        assert!(
            err.contains("claim-bad.json") && err.contains("corrupt"),
            "{err}"
        );
        assert!(finish(&root.0, "bad", ClaimState::Failed, None, None).is_err());
        assert!(list(&root.0, 5).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{not json");
    }
    #[test]
    fn prune_keeps_the_newest() {
        let root = crate::google::test_support::TempRoot::new();
        for i in 0..5 {
            let c = Claim {
                id: format!("{i:013}-aaaaaaaa"),
                request_id: Some(format!("r{i}")),
                tool: "t".into(),
                class: WriteClass::Change,
                caller: Caller::default(),
                destination: Destination::default(),
                args_hash: "h".into(),
                launch_hash: None,
                policy: PolicyRef {
                    mode: "unrestricted".into(),
                    run_id: None,
                    rule_id: None,
                    rule_revision: None,
                    proposal_id: None,
                    scout: None,
                },
                state: ClaimState::Executed,
                created_at: now(),
                finished_at: Some(now()),
                outcome: None,
                error: None,
            };
            claim(&root.0, &c).unwrap();
        }
        assert_eq!(prune(&root.0, 2).unwrap(), 3);
        assert_eq!(list(&root.0, 10).unwrap().len(), 2);
        assert!(by_request_id(&root.0, "r0").unwrap().is_none());
        assert!(by_request_id(&root.0, "r4").unwrap().is_some());
    }

    #[test]
    fn scout_unsubscribe_errors_are_failed_and_rerun_but_a_send_stays_blocked_after_uncertain() {
        let (env, rt) = setup();
        let ctx = Context::default();
        let a = |rid: &str| json!({"account":"a@x.com","message_id":"aa","request_id":rid});
        // A definite engine error: Failed, and the same request id runs again.
        run(&rt, "services_gmail_unsubscribe", a("s1"), &ctx, |_| {
            Err(
                "Page did not confirm unsubscribe or offer a single supported unsubscribe action"
                    .into(),
            )
        })
        .unwrap_err();
        assert_eq!(
            by_request_id(&env.root.0, "s1").unwrap().unwrap().state,
            ClaimState::Failed
        );
        run(&rt, "services_gmail_unsubscribe", a("s1"), &ctx, |_| {
            Ok(json!({"method":"web_confirmed"}))
        })
        .unwrap();
        // A timeout is a genuinely unknown outcome.
        run(&rt, "services_gmail_unsubscribe", a("s2"), &ctx, |_| {
            Err("composio: request timed out".into())
        })
        .unwrap_err();
        assert_eq!(
            by_request_id(&env.root.0, "s2").unwrap().unwrap().state,
            ClaimState::Uncertain
        );
        // A send is Uncertain on any non-provable error and is never re-run under the same id.
        let send = json!({"account":"a@x.com","to":["b@x.com"],"subject":"Hi","body":"x","request_id":"s3"});
        run(&rt, "services_gmail_send", send.clone(), &ctx, |_| {
            Err("Page did not confirm unsubscribe".into())
        })
        .unwrap_err();
        assert_eq!(
            by_request_id(&env.root.0, "s3").unwrap().unwrap().state,
            ClaimState::Uncertain
        );
        let again = run(&rt, "services_gmail_send", send, &ctx, |_| {
            panic!("a send must not run again")
        })
        .unwrap();
        assert_eq!(again["replayed"], true);
        teardown();
    }

    #[test]
    fn change_tool_errors_are_uncertain_unless_provably_pre_send() {
        let (env, rt) = setup();
        let ctx = Context::default();
        let a = |rid: &str| json!({"to":["b@x.com"],"subject":"Hi","body":"x","request_id":rid});
        let e = run(&rt, "freddai_gmail_send", a("u1"), &ctx, |_| {
            Err("Google returned HTTP 500".into())
        })
        .unwrap_err();
        assert!(e.contains("500"));
        assert_eq!(
            by_request_id(&env.root.0, "u1").unwrap().unwrap().state,
            ClaimState::Uncertain
        );
        // Uncertain is never re-run: the replay answers instead.
        let again = run(&rt, "freddai_gmail_send", a("u1"), &ctx, |_| {
            panic!("must not re-execute")
        })
        .unwrap();
        assert_eq!(again["replayed"], true);
        run(&rt, "freddai_gmail_send", a("u2"), &ctx, |_| {
            Err("Supply at least one recipient in to, cc or bcc".into())
        })
        .unwrap_err();
        assert_eq!(
            by_request_id(&env.root.0, "u2").unwrap().unwrap().state,
            ClaimState::Failed
        );
        // Prepare tools keep the narrow rule.
        run(
            &rt,
            "freddai_gmail_draft_create",
            draft_args("u3", "x"),
            &ctx,
            |_| Err("Google returned HTTP 500".into()),
        )
        .unwrap_err();
        assert_eq!(
            by_request_id(&env.root.0, "u3").unwrap().unwrap().state,
            ClaimState::Failed
        );
        assert!(is_pre_send_error(
            "Google account a@x.com is not connected. Connect it in Settings"
        ));
        assert!(!is_pre_send_error("HTTP 503 from gmail"));
        assert_eq!(classify("freddai_browser_open"), WriteClass::Change);
        teardown();
    }
    #[test]
    fn non_terminal_results_are_incomplete_and_retry_reexecutes() {
        let (env, rt) = setup();
        let ctx = Context::default();
        let args = json!({"handle":"h","request_id":"nt1"});
        let first = run(&rt, "freddai_vault_fill", args.clone(), &ctx, |_| {
            Ok(json!({"state":"waiting","terminal":false}))
        })
        .unwrap();
        assert_eq!(first["terminal"], false);
        assert_eq!(
            by_request_id(&env.root.0, "nt1").unwrap().unwrap().state,
            ClaimState::Incomplete
        );
        let second = run(&rt, "freddai_vault_fill", args.clone(), &ctx, |_| {
            Ok(json!({"state":"filled","terminal":true}))
        })
        .unwrap();
        assert_eq!(second["state"], "filled");
        assert_eq!(
            by_request_id(&env.root.0, "nt1").unwrap().unwrap().state,
            ClaimState::Executed
        );
        teardown();
    }
    #[test]
    fn retry_is_a_compare_and_set() {
        let root = crate::google::test_support::TempRoot::new();
        let c = Claim {
            id: "0000000000001-aaaaaaaa".into(),
            request_id: Some("r".into()),
            tool: "t".into(),
            class: WriteClass::Change,
            caller: Caller::default(),
            destination: Destination::default(),
            args_hash: "h".into(),
            launch_hash: None,
            policy: PolicyRef {
                mode: "unrestricted".into(),
                run_id: None,
                rule_id: None,
                rule_revision: None,
                proposal_id: None,
                scout: None,
            },
            state: ClaimState::Failed,
            created_at: now(),
            finished_at: Some(now()),
            outcome: None,
            error: Some("x".into()),
        };
        claim(&root.0, &c).unwrap();
        reclaim_for_retry(&root.0, &c.id, None).unwrap();
        let second = reclaim_for_retry(&root.0, &c.id, None).unwrap_err();
        assert!(second.contains("already being retried"), "{second}");
    }
    #[test]
    fn claims_are_pruned_every_200th() {
        let root = crate::google::test_support::TempRoot::new();
        for i in 0..(PRUNE_KEEP + 5) {
            let c = Claim {
                id: format!("{i:013}-aaaaaaaa"),
                request_id: None,
                tool: "t".into(),
                class: WriteClass::Change,
                caller: Caller::default(),
                destination: Destination::default(),
                args_hash: "h".into(),
                launch_hash: None,
                policy: PolicyRef {
                    mode: "unrestricted".into(),
                    run_id: None,
                    rule_id: None,
                    rule_revision: None,
                    proposal_id: None,
                    scout: None,
                },
                state: ClaimState::Executed,
                created_at: now(),
                finished_at: Some(now()),
                outcome: None,
                error: None,
            };
            claim(&root.0, &c).unwrap();
        }
        for _ in 0..PRUNE_EVERY {
            note_claim(&root.0);
        }
        assert!(list(&root.0, usize::MAX).unwrap().len() <= PRUNE_KEEP);
    }
}
