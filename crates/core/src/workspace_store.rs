//! SQLite storage for the host's workspace state (`workspace.db`), replacing the whole-file
//! `workspace.json` rewrite.
//!
//! Each flush diffs the in-memory `runtime::Database` against what this process last wrote (kept in
//! a per-root cache) and writes only changed rows, in one transaction:
//! - `kv`: small workspace-level collections (accounts, projects, preferences, schedules, queues)
//!   and `session_order`, one JSON blob each.
//! - `sessions`: one row per thread, its JSON without `messages` but with a `summary` (counts, first
//!   user line, last assistant line, last message time) so the thread list never needs transcripts.
//! - `messages`: one row per message, keyed by (thread id, position), plus its `role`.
//! - `tool_outputs` (schema v2): the full text of tool outputs larger than `TOOL_INLINE_MAX`,
//!   zstd-compressed. The message row then holds only a preview (JSON metadata plus the first and
//!   last `PREVIEW_EDGE_BYTES`) and a `full` marker `{bytes, hash, available}`. Full outputs of
//!   threads idle for `TOOL_OUTPUT_RETENTION_DAYS` are purged; previews stay forever.
//!
//! Transcripts are loaded lazily: `open` reads thread rows only. A thread's messages are read with
//! `Handle::load_thread` when the runtime needs them; a thread whose transcript is not loaded is
//! treated as unchanged by a flush (never as "deleted").
//!
//! Message comparison is cheap: `MessageText` is a shared `Arc`, and the cache holds a clone, so an
//! unchanged message is pointer-equal and any in-place edit forces a copy (`Arc::make_mut`).
//!
//! First start with this code imports the legacy `workspace.json` once (verified, atomic via a
//! temporary file and rename). `workspace.json` is never modified, renamed or deleted. A schema-v1
//! database is migrated to v2 in one transaction; a failure rolls back to the untouched v1 file and
//! stops the host with a named `storage.*` error. While an import or migration runs, the host keeps
//! `storage-upgrade.json` fresh (progress heartbeat) so the desktop app knows it is still working.
use crate::runtime::{Database, Message, Session};
use rusqlite::{params, Connection, OpenFlags, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    cell::Cell,
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Mutex, Weak,
    },
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, String>;

pub const DB_FILE: &str = "workspace.db";
pub const LEGACY_JSON: &str = "workspace.json";
const IMPORTING_FILE: &str = "workspace.db.importing";
/// Progress heartbeat read by the desktop app while an import or migration runs.
pub const UPGRADE_STATUS_FILE: &str = "storage-upgrade.json";
const KV_KEYS: [&str; 5] = ["accounts", "projects", "preferences", "schedules", "queues"];
const ORDER_KEY: &str = "session_order";
/// Tool outputs up to this many bytes stay inline in their message row.
pub const TOOL_INLINE_MAX: usize = 4096;
/// Bytes of the start and of the end of a large tool output kept in its preview.
pub const PREVIEW_EDGE_BYTES: usize = 2048;
/// Full tool outputs are deleted once their thread has had no activity for this many days.
pub const TOOL_OUTPUT_RETENTION_DAYS: u64 = 30;
/// Rows per purge transaction; the store lock is released between batches.
const PURGE_BATCH_ROWS: usize = 200;
/// Pages freed per `incremental_vacuum` step.
const VACUUM_STEP_PAGES: i64 = 2048;
/// SQLite keeps the WAL file at its high-water mark; after a checkpoint it is truncated to this.
const WAL_SIZE_LIMIT: i64 = 64 * 1024 * 1024;
const ZSTD_LEVEL: i32 = 3;
const SUMMARY_TEXT_CHARS: usize = 200;

/// Schema migrations; `user_version` is the number applied. Never edit a shipped entry, append.
/// The flag runs `split_tool_outputs` after the SQL, in the same transaction.
const MIGRATIONS: &[(&str, bool)] = &[
    (
        "
    CREATE TABLE meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE kv(key TEXT PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE sessions(id TEXT PRIMARY KEY, body TEXT NOT NULL);
    CREATE TABLE messages(
        session_id TEXT NOT NULL,
        ord INTEGER NOT NULL,
        body TEXT NOT NULL,
        PRIMARY KEY(session_id, ord)
    );
",
        false,
    ),
    (
        "
    ALTER TABLE messages ADD COLUMN role TEXT;
    CREATE TABLE tool_outputs(
        session_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        bytes INTEGER NOT NULL,
        hash TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        body BLOB NOT NULL,
        PRIMARY KEY(session_id, message_id)
    );
",
        true,
    ),
    (
        "
    CREATE TABLE usage_ledger(
        id INTEGER PRIMARY KEY,
        at_ms INTEGER NOT NULL,
        session_id TEXT NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        input_tokens INTEGER NOT NULL,
        output_tokens INTEGER NOT NULL,
        cache_read_tokens INTEGER NOT NULL,
        cache_write_tokens INTEGER NOT NULL,
        cost_usd REAL
    );
    CREATE INDEX usage_ledger_at ON usage_ledger(at_ms);
",
        false,
    ),
];
pub const SCHEMA_VERSION: usize = MIGRATIONS.len();

/// Named, structured storage error. The `Display` form starts with the event name so it is
/// greppable in the host log and in the startup error surfaced by the desktop app.
fn named(event: &str, path: &Path, reason: impl std::fmt::Display) -> String {
    let reason = reason.to_string();
    eprintln!(
        "{}",
        serde_json::json!({"event": event, "path": path.display().to_string(), "reason": reason})
    );
    format!("{event}: {reason} (path={})", path.display())
}

/// Where a large tool output's full text lives. Present only on message rows whose `text` is a preview.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FullOutput {
    /// Byte length of the original text.
    pub bytes: u64,
    /// SHA-256 (hex) of the original text; the desktop `toolTextHash`.
    pub hash: String,
    /// False once the retention purge deleted the full text. The preview stays.
    #[serde(default = "yes")]
    pub available: bool,
}

/// Thread-row summary so lists, notifications and counts never need the transcript.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct ThreadSummary {
    pub message_count: usize,
    pub user_message_count: usize,
    pub first_user_text: Option<String>,
    pub last_assistant_text: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_assistant_digest: Option<AssistantDigest>,
    pub last_message_at: Option<u64>,
}

/// What a human needs from the last assistant message: its status line, the open question or
/// check it ends with, and its TLDR (the card's RESULT line, else the opening paragraph).
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct AssistantDigest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decide: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub you_check: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tldr: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub proof: Option<String>,
}

pub(crate) fn yes() -> bool {
    true
}

fn clip(text: &str) -> String {
    text.chars().take(SUMMARY_TEXT_CHARS).collect()
}

pub fn summarize(messages: &[Message]) -> ThreadSummary {
    ThreadSummary {
        message_count: messages.len(),
        user_message_count: messages.iter().filter(|m| m.role == "user").count(),
        first_user_text: messages
            .iter()
            .find(|m| m.role == "user")
            .map(|m| clip(&m.text)),
        last_assistant_text: messages
            .iter()
            .rev()
            .find(|m| m.role == "assistant")
            .map(|m| clip(&m.text)),
        last_assistant_digest: messages
            .iter()
            .rev()
            .find(|m| m.role == "assistant")
            .and_then(|m| digest_assistant_message(&m.text)),
        last_message_at: messages.iter().rev().find_map(|m| m.at),
    }
}

const DIGEST_STATUS_CHARS: usize = 40;
const DIGEST_FIELD_CHARS: usize = 700;
const DIGEST_TLDR_CHARS: usize = 500;

#[derive(PartialEq)]
enum LineKind {
    Plain,
    Status(String),
    Field(&'static str, String),
    Rule,
}

fn normalise_line(line: &str) -> &str {
    line.trim()
        .trim_start_matches(|c: char| matches!(c, '#' | '*' | '_' | '-' | '>') || c.is_whitespace())
        .trim_end_matches(|c: char| matches!(c, '*' | '_' | ':') || c.is_whitespace())
}

fn is_rule(line: &str) -> bool {
    let t = line.trim();
    t.len() >= 3 && t.chars().all(|c| c == '-')
}

fn classify_line(line: &str) -> LineKind {
    if is_rule(line) {
        return LineKind::Rule;
    }
    let n = normalise_line(line);
    if let Some(rest) = n.strip_prefix("STATUS:") {
        return LineKind::Status(rest.to_string());
    }
    for name in ["YOU CHECK", "DECIDE", "PROOF", "RESULT", "NEXT", "REQUEST", "ASK"] {
        let Some(rest) = n.strip_prefix(name) else {
            continue;
        };
        let rest = rest.trim_start_matches(|c: char| matches!(c, '*' | '_') || c.is_whitespace());
        if rest.is_empty() {
            return LineKind::Field(name, String::new());
        }
        if rest.starts_with('(') {
            if let Some(close) = rest.find(')') {
                let after = rest[close + 1..].trim_start_matches(|c: char| {
                    matches!(c, '*' | '_' | ':') || c.is_whitespace()
                });
                return LineKind::Field(name, after.to_string());
            }
        }
        if let Some(inline) = rest.strip_prefix(':') {
            // Inline content: take it from the original line so trailing markers inside text survive.
            let inline =
                inline.trim_start_matches(|c: char| matches!(c, '*' | '_') || c.is_whitespace());
            return LineKind::Field(name, inline.to_string());
        }
    }
    LineKind::Plain
}

/// Clip to `max` chars on a char boundary, appending `…` when anything was cut.
fn clip_with_ellipsis(text: &str, max: usize) -> String {
    match text.char_indices().nth(max) {
        Some((i, _)) => format!("{}…", text[..i].trim_end()),
        None => text.to_string(),
    }
}

/// Join lines, trim, and collapse runs of blank lines to one.
fn join_body(lines: &[&str]) -> String {
    let mut out: Vec<&str> = Vec::new();
    let mut blank = false;
    for l in lines {
        let l = l.trim_end();
        if l.trim().is_empty() {
            blank = true;
            continue;
        }
        if blank && !out.is_empty() {
            out.push("");
        }
        blank = false;
        out.push(l);
    }
    out.join("\n").trim().to_string()
}

fn non_empty(s: String) -> Option<String> {
    if s.is_empty() {
        None
    } else {
        Some(s)
    }
}

/// Pull the status, DECIDE, YOU CHECK and TLDR out of an assistant message's thread card.
/// The TLDR is the card's `RESULT` line when it has one (new format), otherwise the TLDR label
/// or opening paragraph (legacy cards).
pub fn digest_assistant_message(text: &str) -> Option<AssistantDigest> {
    let lines: Vec<&str> = text.lines().collect();
    let kinds: Vec<LineKind> = lines.iter().map(|l| classify_line(l)).collect();

    let status = kinds.iter().rev().find_map(|k| match k {
        LineKind::Status(v) => {
            let v: String = v.chars().filter(|c| !matches!(c, '*' | '_')).collect();
            let v = v.trim();
            let v: String = v.chars().take(DIGEST_STATUS_CHARS).collect();
            non_empty(v.trim().to_string())
        }
        _ => None,
    });

    let field = |name: &str| -> Option<String> {
        let start = kinds
            .iter()
            .rposition(|k| matches!(k, LineKind::Field(n, _) if *n == name))?;
        let LineKind::Field(_, inline) = &kinds[start] else {
            return None;
        };
        let mut body: Vec<&str> = Vec::new();
        if !inline.is_empty() {
            body.push(inline.as_str());
        }
        for i in start + 1..lines.len() {
            if kinds[i] != LineKind::Plain {
                break;
            }
            body.push(lines[i]);
        }
        non_empty(clip_with_ellipsis(&join_body(&body), DIGEST_FIELD_CHARS))
    };
    let decide = field("DECIDE");
    let you_check = field("YOU CHECK");
    let proof = field("PROOF");

    // New-format cards carry a one-line RESULT: it is the TLDR. Legacy cards have none.
    let result = field("RESULT");
    let tldr = match result {
        Some(r) => non_empty(clip_with_ellipsis(&r, DIGEST_TLDR_CHARS)),
        None => tldr_of(&lines, &kinds),
    };
    let digest = AssistantDigest {
        status,
        decide,
        you_check,
        tldr,
        proof,
    };
    if digest == AssistantDigest::default() {
        None
    } else {
        Some(digest)
    }
}

fn tldr_of(lines: &[&str], kinds: &[LineKind]) -> Option<String> {
    let label_at = lines.iter().position(|l| {
        let n = normalise_line(l).to_uppercase();
        n.starts_with("TLDR") || n.starts_with("TL;DR")
    });
    let body = if let Some(at) = label_at {
        let n = normalise_line(lines[at]);
        let label_len = if n.to_uppercase().starts_with("TL;DR") {
            5
        } else {
            4
        };
        let after = n.get(label_len..).unwrap_or("");
        let after = after
            .trim_start_matches(|c: char| matches!(c, ':' | '-' | '*' | '_') || c.is_whitespace());
        let mut body: Vec<&str> = Vec::new();
        let mut seen = false;
        if !after.is_empty() {
            body.push(after);
            seen = true;
        }
        for i in at + 1..lines.len() {
            let l = lines[i];
            if kinds[i] != LineKind::Plain || l.trim_start().starts_with('#') {
                break;
            }
            if l.trim().is_empty() {
                if seen {
                    break;
                }
                continue;
            }
            seen = true;
            body.push(l);
        }
        join_body(&body)
    } else {
        let mut para: Vec<&str> = Vec::new();
        let mut in_fence = false;
        for (i, l) in lines.iter().enumerate() {
            let t = l.trim();
            if t.starts_with("```") || t.starts_with("~~~") {
                in_fence = !in_fence;
                if !para.is_empty() {
                    break;
                }
                continue;
            }
            if in_fence {
                continue;
            }
            let skip = t.starts_with('#') || kinds[i] != LineKind::Plain;
            if t.is_empty() || skip {
                if !para.is_empty() {
                    break;
                }
                continue;
            }
            para.push(l);
        }
        join_body(&para)
    };
    non_empty(clip_with_ellipsis(&body, DIGEST_TLDR_CHARS))
}

fn floor_boundary(text: &str, mut i: usize) -> usize {
    i = i.min(text.len());
    while !text.is_char_boundary(i) {
        i -= 1;
    }
    i
}
fn ceil_boundary(text: &str, mut i: usize) -> usize {
    while i < text.len() && !text.is_char_boundary(i) {
        i += 1;
    }
    i
}
/// First `PREVIEW_EDGE_BYTES` (or fewer, ending on a char boundary).
pub fn preview_head(text: &str) -> &str {
    &text[..floor_boundary(text, PREVIEW_EDGE_BYTES)]
}
/// Last `PREVIEW_EDGE_BYTES` (or fewer, starting on a char boundary), never overlapping the head.
pub fn preview_tail(text: &str) -> &str {
    let head = preview_head(text).len();
    let start = ceil_boundary(text, text.len().saturating_sub(PREVIEW_EDGE_BYTES)).max(head);
    &text[start..]
}

/// Stored preview of a large tool output: the tool JSON's identifying metadata (type, id, name,
/// status, TodoWrite todos; see `desktop_snapshot::preview`) plus `preview_head`/`preview_tail`.
/// Always a JSON object, so readers that parse tool text keep working.
pub fn tool_preview(text: &str) -> String {
    let mut object = match serde_json::from_str::<Value>(&crate::desktop_snapshot::preview(text)) {
        Ok(Value::Object(map)) => map,
        _ => serde_json::Map::new(),
    };
    object.insert(
        "preview_head".into(),
        Value::String(preview_head(text).into()),
    );
    object.insert(
        "preview_tail".into(),
        Value::String(preview_tail(text).into()),
    );
    Value::Object(object).to_string()
}

fn needs_split(m: &Message) -> bool {
    m.role == "tool" && m.full.is_none() && m.text.len() > TOOL_INLINE_MAX
}

struct OutputRow {
    session: String,
    message: String,
    bytes: u64,
    hash: String,
    blob: Vec<u8>,
}

/// Serialized message row; a large tool output becomes a preview row plus an `OutputRow`.
fn message_row(sid: &str, m: &Message, outputs: &mut Vec<OutputRow>) -> Result<String> {
    if !needs_split(m) {
        return serde_json::to_string(m).map_err(|e| e.to_string());
    }
    let hash = crate::desktop_snapshot::text_hash(&m.text);
    let blob = zstd::bulk::compress(m.text.as_bytes(), ZSTD_LEVEL)
        .map_err(|e| format!("compress tool output {sid}/{}: {e}", m.id))?;
    let full = FullOutput {
        bytes: m.text.len() as u64,
        hash: hash.clone(),
        available: true,
    };
    let row = Message {
        text: tool_preview(&m.text).into(),
        full: Some(full),
        ..m.clone()
    };
    outputs.push(OutputRow {
        session: sid.into(),
        message: m.id.clone(),
        bytes: m.text.len() as u64,
        hash,
        blob,
    });
    serde_json::to_string(&row).map_err(|e| e.to_string())
}

thread_local! {
    static OMIT_MESSAGES: Cell<bool> = const { Cell::new(false) };
}
/// `skip_serializing_if` hook on `Session::messages`: true only while this module serializes a
/// thread row, so every other serialization (snapshots, RPC) keeps its messages.
pub(crate) fn omit_messages(_: &[Message]) -> bool {
    OMIT_MESSAGES.with(|c| c.get())
}
struct OmitMessages;
impl OmitMessages {
    fn on() -> Self {
        OMIT_MESSAGES.with(|c| c.set(true));
        Self
    }
}
impl Drop for OmitMessages {
    fn drop(&mut self) {
        OMIT_MESSAGES.with(|c| c.set(false));
    }
}
/// Thread row JSON. A loaded transcript refreshes the stored summary; an unloaded one keeps it.
fn session_meta(s: &Session) -> Result<String> {
    let _omit = OmitMessages::on();
    if !s.messages_loaded {
        return serde_json::to_string(s).map_err(|e| e.to_string());
    }
    // Same field order as an unloaded thread's row, so loading never looks like a change.
    let row = Session {
        messages: Vec::new(),
        summary: Some(summarize(&s.messages)),
        ..s.clone()
    };
    serde_json::to_string(&row).map_err(|e| e.to_string())
}

fn same_message(a: &Message, b: &Message) -> bool {
    a.id == b.id
        && a.role == b.role
        && a.origin == b.origin
        && a.attachments == b.attachments
        && a.full == b.full
        && a.quotes == b.quotes
        && a.callback == b.callback
        && a.report_back == b.report_back
        && (crate::message_text::MessageText::ptr_eq(&a.text, &b.text) || *a.text == *b.text)
}

/// What this process last wrote (or loaded): the database equals this after every commit.
#[derive(Default)]
struct Cache {
    kv: HashMap<String, String>,
    sessions: HashMap<String, Cached>,
}
struct Cached {
    meta: String,
    /// `None`: transcript not held by this process (not loaded, or evicted). The rows on disk are
    /// then authoritative and a flush of an unloaded thread never touches them.
    messages: Option<Vec<Message>>,
}

/// Rows a flush must write, computed against the cache.
#[derive(Default)]
struct Plan {
    kv: Vec<(String, String)>,
    sessions: Vec<(String, String)>,
    /// (thread id, position, role, body)
    messages: Vec<(String, usize, String, String)>,
    outputs: Vec<OutputRow>,
    /// Threads whose message count shrank (or whose stored transcript was unknown): delete positions >= len.
    truncate: Vec<(String, usize)>,
    /// Threads whose tool outputs may have lost their message: delete orphaned outputs.
    sweep: Vec<String>,
    deleted: Vec<String>,
    /// Cache entries to install after commit: (id, meta, messages when the transcript was written).
    touched: Vec<(String, Option<String>, Option<Vec<Message>>)>,
}
impl Plan {
    fn is_empty(&self) -> bool {
        self.kv.is_empty()
            && self.sessions.is_empty()
            && self.messages.is_empty()
            && self.truncate.is_empty()
            && self.deleted.is_empty()
    }
    fn bytes(&self) -> usize {
        self.kv.iter().map(|(_, v)| v.len()).sum::<usize>()
            + self.sessions.iter().map(|(_, v)| v.len()).sum::<usize>()
            + self
                .messages
                .iter()
                .map(|(_, _, _, v)| v.len())
                .sum::<usize>()
            + self.outputs.iter().map(|o| o.blob.len()).sum::<usize>()
    }
    fn rows(&self) -> usize {
        self.kv.len() + self.sessions.len() + self.messages.len() + self.outputs.len()
    }
}

fn plan_kv(cache: &Cache, db: &Database, p: &mut Plan) -> Result<()> {
    let kv: [(&str, Result<String>); 6] = [
        (
            "accounts",
            serde_json::to_string(&db.accounts).map_err(|e| e.to_string()),
        ),
        (
            "projects",
            serde_json::to_string(&db.projects).map_err(|e| e.to_string()),
        ),
        (
            "preferences",
            serde_json::to_string(&db.preferences).map_err(|e| e.to_string()),
        ),
        (
            "schedules",
            serde_json::to_string(&db.schedules).map_err(|e| e.to_string()),
        ),
        (
            "queues",
            serde_json::to_string(&db.queues).map_err(|e| e.to_string()),
        ),
        (
            ORDER_KEY,
            serde_json::to_string(
                &db.sessions
                    .iter()
                    .map(|s| s.id.as_str())
                    .collect::<Vec<_>>(),
            )
            .map_err(|e| e.to_string()),
        ),
    ];
    for (key, value) in kv {
        let value = value?;
        if cache.kv.get(key) != Some(&value) {
            p.kv.push((key.to_string(), value));
        }
    }
    Ok(())
}

fn plan_session(cached: Option<&Cached>, s: &Session, p: &mut Plan) -> Result<()> {
    let meta = session_meta(s)?;
    let meta_changed = cached.is_none_or(|c| c.meta != meta);
    let mut written = None;
    if s.messages_loaded {
        let known = cached.map(|c| c.messages.as_deref());
        // A thread on disk whose transcript this process does not hold (evicted while a write
        // snapshot was in flight): rewrite it completely, which is always correct.
        let unknown = matches!(known, Some(None));
        let old: &[Message] = known.flatten().unwrap_or(&[]);
        let mut changed = unknown || old.len() != s.messages.len();
        let mut sweep = false;
        for (i, m) in s.messages.iter().enumerate() {
            let previous = old.get(i);
            if unknown || previous.is_none_or(|o| !same_message(o, m)) {
                sweep |= previous.is_some_and(|o| o.id != m.id);
                p.messages.push((
                    s.id.clone(),
                    i,
                    m.role.clone(),
                    message_row(&s.id, m, &mut p.outputs)?,
                ));
                changed = true;
            }
        }
        if unknown || old.len() > s.messages.len() {
            p.truncate.push((s.id.clone(), s.messages.len()));
            sweep = true;
        }
        if sweep {
            p.sweep.push(s.id.clone());
        }
        if changed {
            written = Some(s.messages.clone());
        }
    } else if !s.messages.is_empty() {
        // Programming error: a transcript was changed without loading it first. Writing these
        // positions would overwrite the stored transcript, so refuse loudly instead.
        return Err(format!(
            "thread {} was given {} message(s) while its transcript was not loaded; load it before changing messages",
            s.id,
            s.messages.len()
        ));
    }
    if meta_changed {
        p.sessions.push((s.id.clone(), meta.clone()));
    }
    if meta_changed || written.is_some() {
        p.touched
            .push((s.id.clone(), meta_changed.then_some(meta), written));
    }
    Ok(())
}

fn plan(cache: &Cache, db: &Database) -> Result<Plan> {
    let mut p = Plan::default();
    plan_kv(cache, db, &mut p)?;
    let mut seen = HashSet::with_capacity(db.sessions.len());
    for s in &db.sessions {
        if !seen.insert(s.id.as_str()) {
            return Err(format!("duplicate thread id {} in workspace state", s.id));
        }
        plan_session(cache.sessions.get(&s.id), s, &mut p)?;
    }
    for id in cache.sessions.keys() {
        if !seen.contains(id.as_str()) {
            p.deleted.push(id.clone());
        }
    }
    Ok(p)
}

fn apply(conn: &Connection, p: &Plan) -> rusqlite::Result<()> {
    let now = crate::timing::wall_ms() as i64;
    {
        let mut kv = conn.prepare_cached(
            "INSERT INTO kv(key,value) VALUES(?1,?2) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
        )?;
        for (k, v) in &p.kv {
            kv.execute(params![k, v])?;
        }
    }
    {
        let mut s = conn.prepare_cached(
            "INSERT INTO sessions(id,body) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET body=excluded.body",
        )?;
        for (id, body) in &p.sessions {
            s.execute(params![id, body])?;
        }
    }
    {
        let mut m = conn.prepare_cached(
            "INSERT INTO messages(session_id,ord,role,body) VALUES(?1,?2,?3,?4) \
             ON CONFLICT(session_id,ord) DO UPDATE SET role=excluded.role, body=excluded.body",
        )?;
        for (id, ord, role, body) in &p.messages {
            m.execute(params![id, *ord as i64, role, body])?;
        }
    }
    {
        let mut o = conn.prepare_cached(
            "INSERT INTO tool_outputs(session_id,message_id,bytes,hash,created_at,body) VALUES(?1,?2,?3,?4,?5,?6) \
             ON CONFLICT(session_id,message_id) DO UPDATE SET bytes=excluded.bytes, hash=excluded.hash, \
             created_at=excluded.created_at, body=excluded.body",
        )?;
        for out in &p.outputs {
            o.execute(params![
                out.session,
                out.message,
                out.bytes as i64,
                out.hash,
                now,
                out.blob
            ])?;
        }
    }
    for (id, len) in &p.truncate {
        conn.execute(
            "DELETE FROM messages WHERE session_id=?1 AND ord>=?2",
            params![id, *len as i64],
        )?;
    }
    for id in &p.sweep {
        conn.execute(
            "DELETE FROM tool_outputs WHERE session_id=?1 AND message_id NOT IN \
             (SELECT json_extract(body,'$.id') FROM messages WHERE session_id=?1)",
            params![id],
        )?;
    }
    for id in &p.deleted {
        conn.execute("DELETE FROM sessions WHERE id=?1", params![id])?;
        conn.execute("DELETE FROM messages WHERE session_id=?1", params![id])?;
        conn.execute("DELETE FROM tool_outputs WHERE session_id=?1", params![id])?;
    }
    Ok(())
}

/// Progress heartbeat for a long import or migration (`storage-upgrade.json`), refreshed every
/// second by its own thread so a long parse still reports liveness. Removed on drop.
pub(crate) struct Progress {
    path: Option<PathBuf>,
    done: Arc<AtomicU64>,
    total: Arc<AtomicU64>,
    stop: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}
impl Progress {
    fn none() -> Self {
        Self {
            path: None,
            done: Arc::default(),
            total: Arc::default(),
            stop: Arc::default(),
            thread: None,
        }
    }
    fn start(root: &Path, phase: &'static str) -> Self {
        let path = root.join(UPGRADE_STATUS_FILE);
        let (done, total, stop) = (
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicU64::new(0)),
            Arc::new(AtomicBool::new(false)),
        );
        let started_at_ms = crate::timing::wall_ms();
        let write = {
            let (path, done, total) = (path.clone(), done.clone(), total.clone());
            move || {
                let body = serde_json::json!({
                    "pid": std::process::id(), "phase": phase, "unit": "threads",
                    "done": done.load(Ordering::Relaxed), "total": total.load(Ordering::Relaxed),
                    "started_at_ms": started_at_ms, "updated_at_ms": crate::timing::wall_ms(),
                });
                let tmp = path.with_extension("json.tmp");
                if let Err(e) =
                    fs::write(&tmp, body.to_string()).and_then(|_| fs::rename(&tmp, &path))
                {
                    eprintln!(
                        "{}",
                        serde_json::json!({"event":"storage.upgrade_status_write_failed","path":path.display().to_string(),"reason":e.to_string()})
                    );
                }
            }
        };
        write();
        eprintln!(
            "{}",
            serde_json::json!({"event":"storage.upgrade_started","phase":phase,"path":root.display().to_string()})
        );
        let thread = {
            let stop = stop.clone();
            std::thread::spawn(move || {
                while !stop.load(Ordering::SeqCst) {
                    for _ in 0..10 {
                        if stop.load(Ordering::SeqCst) {
                            return;
                        }
                        std::thread::sleep(Duration::from_millis(100));
                    }
                    write();
                }
            })
        };
        Self {
            path: Some(path),
            done,
            total,
            stop,
            thread: Some(thread),
        }
    }
    fn set(&self, done: usize, total: usize) {
        self.done.store(done as u64, Ordering::Relaxed);
        self.total.store(total as u64, Ordering::Relaxed);
    }
}
impl Drop for Progress {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(t) = self.thread.take() {
            let _ = t.join();
        }
        if let Some(path) = &self.path {
            let _ = fs::remove_file(path);
        }
    }
}

/// Counts from a v1 → v2 split (or an import), checked before the transaction commits.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct SplitReport {
    pub threads: usize,
    pub messages: usize,
    pub outputs: usize,
    pub output_bytes: u64,
    pub compressed_bytes: u64,
    pub sanitized: usize,
}

/// Inline base64 media in old tool output is replaced by a size marker (see `message_media`).
fn sanitize(m: &mut Message) -> bool {
    if m.role != "tool" {
        return false;
    }
    match crate::message_media::sanitize_tool_text(&m.text) {
        Some(clean) => {
            m.text = clean.into();
            true
        }
        None => false,
    }
}

/// Decompress every stored output and check length and hash against its row.
fn verify_outputs(conn: &Connection) -> Result<(usize, u64)> {
    let mut stmt = conn
        .prepare("SELECT session_id, message_id, bytes, hash, body FROM tool_outputs")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query([]).map_err(|e| e.to_string())?;
    let (mut n, mut bytes) = (0usize, 0u64);
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let (sid, mid): (String, String) = (
            row.get(0).map_err(|e| e.to_string())?,
            row.get(1).map_err(|e| e.to_string())?,
        );
        let len: i64 = row.get(2).map_err(|e| e.to_string())?;
        let hash: String = row.get(3).map_err(|e| e.to_string())?;
        let blob: Vec<u8> = row.get(4).map_err(|e| e.to_string())?;
        let text =
            decompress(&blob, len as usize).map_err(|e| format!("tool output {sid}/{mid}: {e}"))?;
        if text.len() as i64 != len || crate::desktop_snapshot::text_hash(&text) != hash {
            return Err(format!(
                "tool output {sid}/{mid} does not reproduce its original (length or hash mismatch)"
            ));
        }
        n += 1;
        bytes += len as u64;
    }
    Ok((n, bytes))
}

fn decompress(blob: &[u8], bytes: usize) -> Result<String> {
    let raw = zstd::bulk::decompress(blob, bytes.max(1)).map_err(|e| format!("decompress: {e}"))?;
    String::from_utf8(raw).map_err(|e| format!("not UTF-8: {e}"))
}

/// Migration step 2: move large tool outputs out of message rows, fill `role`, add thread summaries.
fn split_tool_outputs(tx: &Connection, progress: &Progress) -> Result<SplitReport> {
    let count = |sql: &str| -> Result<usize> {
        tx.query_row(sql, [], |r| r.get::<_, i64>(0))
            .map(|n| n as usize)
            .map_err(|e| e.to_string())
    };
    let messages_before = count("SELECT COUNT(*) FROM messages")?;
    let ids: Vec<String> = {
        let mut stmt = tx
            .prepare("SELECT id FROM sessions ORDER BY id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(|e| e.to_string())?
    };
    let mut report = SplitReport {
        threads: ids.len(),
        messages: messages_before,
        ..Default::default()
    };
    for (n, sid) in ids.iter().enumerate() {
        let rows: Vec<(i64, String)> = {
            let mut stmt = tx
                .prepare_cached("SELECT ord, body FROM messages WHERE session_id=?1 ORDER BY ord")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([sid], |r| Ok((r.get(0)?, r.get(1)?)))
                .map_err(|e| e.to_string())?;
            rows.collect::<rusqlite::Result<_>>()
                .map_err(|e| e.to_string())?
        };
        let mut messages = Vec::with_capacity(rows.len());
        for (ord, body) in rows {
            let mut m: Message =
                serde_json::from_str(&body).map_err(|e| format!("message {sid}#{ord}: {e}"))?;
            let sanitized = sanitize(&mut m);
            report.sanitized += usize::from(sanitized);
            let mut outputs = Vec::new();
            let row = if needs_split(&m) || sanitized {
                message_row(sid, &m, &mut outputs)?
            } else {
                body
            };
            tx.execute(
                "UPDATE messages SET role=?1, body=?2 WHERE session_id=?3 AND ord=?4",
                params![m.role, row, sid, ord],
            )
            .map_err(|e| e.to_string())?;
            for out in outputs {
                report.outputs += 1;
                report.output_bytes += out.bytes;
                report.compressed_bytes += out.blob.len() as u64;
                tx.execute(
                    "INSERT OR REPLACE INTO tool_outputs(session_id,message_id,bytes,hash,created_at,body) VALUES(?1,?2,?3,?4,?5,?6)",
                    params![out.session, out.message, out.bytes as i64, out.hash, crate::timing::wall_ms() as i64, out.blob],
                )
                .map_err(|e| e.to_string())?;
            }
            messages.push(m);
        }
        let body: String = tx
            .query_row("SELECT body FROM sessions WHERE id=?1", [sid], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        let mut value: Value =
            serde_json::from_str(&body).map_err(|e| format!("thread row {sid}: {e}"))?;
        value["summary"] = serde_json::to_value(summarize(&messages)).map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE sessions SET body=?1 WHERE id=?2",
            params![value.to_string(), sid],
        )
        .map_err(|e| e.to_string())?;
        progress.set(n + 1, ids.len());
    }
    let messages_after = count("SELECT COUNT(*) FROM messages")?;
    let missing_role = count("SELECT COUNT(*) FROM messages WHERE role IS NULL")?;
    if messages_after != messages_before || missing_role != 0 {
        return Err(format!(
            "count mismatch after splitting tool outputs: messages before={messages_before} after={messages_after}, rows without role={missing_role}"
        ));
    }
    let (verified, _) = verify_outputs(tx)?;
    // Outputs keyed by an id that repeats inside one thread collapse to one row; count distinct keys.
    if verified > report.outputs {
        return Err(format!(
            "tool output count mismatch: split={} stored={verified}",
            report.outputs
        ));
    }
    report.outputs = verified;
    Ok(report)
}

/// Apply pending migrations. Each runs in its own transaction: a failure leaves the previous
/// version intact. Returns the split report when step 2 ran on existing data.
fn migrate(conn: &mut Connection, progress: &Progress) -> Result<Option<SplitReport>> {
    let version: i64 = conn
        .query_row("PRAGMA user_version", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if version < 0 || version as usize > MIGRATIONS.len() {
        return Err(format!(
            "database schema version {version} is newer than this build supports ({})",
            MIGRATIONS.len()
        ));
    }
    let mut report = None;
    for (i, (sql, split)) in MIGRATIONS.iter().enumerate().skip(version as usize) {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        tx.execute_batch(sql)
            .map_err(|e| format!("migration {}: {e}", i + 1))?;
        if *split {
            report = Some(
                split_tool_outputs(&tx, progress)
                    .map_err(|e| format!("migration {}: {e}", i + 1))?,
            );
        }
        tx.pragma_update(None, "user_version", (i + 1) as i64)
            .map_err(|e| e.to_string())?;
        #[cfg(test)]
        if FAIL_MIGRATION_AT.with(|f| f.get()) == Some(i + 1) {
            return Err(format!("migration {}: injected test failure", i + 1));
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(report)
}

#[cfg(test)]
thread_local! {
    static FAIL_MIGRATION_AT: Cell<Option<usize>> = const { Cell::new(None) };
}

#[cfg(test)]
thread_local! {
    static WAL_LIMIT_OVERRIDE: Cell<Option<i64>> = const { Cell::new(None) };
}

fn wal_size_limit() -> i64 {
    #[cfg(test)]
    if let Some(limit) = WAL_LIMIT_OVERRIDE.with(|l| l.get()) {
        return limit;
    }
    WAL_SIZE_LIMIT
}

fn wal_len(path: &Path) -> u64 {
    fs::metadata(format!("{}-wal", path.display()))
        .map(|m| m.len())
        .unwrap_or(0)
}

/// Checkpoint and truncate the WAL file. Never fails the caller: a failure or a busy checkpoint
/// emits `storage.wal_truncate_failed` and the file is simply truncated by a later checkpoint.
fn truncate_wal(conn: &Connection, path: &Path, context: &str) {
    let result = conn.query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |r| {
        Ok((
            r.get::<_, i64>(0)?,
            r.get::<_, i64>(1)?,
            r.get::<_, i64>(2)?,
        ))
    });
    let reason = match result {
        Ok((0, _, _)) => return,
        Ok((busy, log, done)) => {
            format!("checkpoint busy={busy} (wal frames {done}/{log} checkpointed)")
        }
        Err(e) => e.to_string(),
    };
    named(
        "storage.wal_truncate_failed",
        path,
        format!("{context}: {reason}"),
    );
}

fn configure(conn: &Connection) -> rusqlite::Result<String> {
    conn.busy_timeout(Duration::from_secs(10))?;
    let mode: String = conn.query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))?;
    conn.pragma_update(None, "synchronous", "NORMAL")?;
    // Deleted rows (a purged private thread) are overwritten with zeros, not just unlinked from the b-tree.
    conn.pragma_update(None, "secure_delete", "ON")?;
    conn.query_row(
        &format!("PRAGMA journal_size_limit={}", wal_size_limit()),
        [],
        |r| r.get::<_, i64>(0),
    )?;
    Ok(mode)
}

#[cfg(unix)]
fn private_file(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    for suffix in ["", "-wal", "-shm"] {
        let p = PathBuf::from(format!("{}{suffix}", path.display()));
        if p.exists() {
            let _ = fs::set_permissions(&p, fs::Permissions::from_mode(0o600));
        }
    }
}
#[cfg(not(unix))]
fn private_file(_: &Path) {}

fn remove_with_sidecars(path: &Path) -> std::io::Result<()> {
    for suffix in ["", "-journal", "-wal", "-shm"] {
        let p = PathBuf::from(format!("{}{suffix}", path.display()));
        match fs::remove_file(&p) {
            Err(e) if e.kind() != std::io::ErrorKind::NotFound => return Err(e),
            _ => {}
        }
    }
    Ok(())
}

/// Counts written by an import, checked against the parsed JSON before the import commits.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct ImportReport {
    pub threads: usize,
    pub messages: usize,
    pub outputs: usize,
    pub output_bytes: u64,
    pub compressed_bytes: u64,
    pub duration_ms: u128,
}

/// Build a fresh, fully written v2 database at `<root>/workspace.db.importing` from `db`, verify
/// the row counts and every stored tool output, mark it ready, then atomically rename it to
/// `workspace.db`. A crash at any point leaves no `workspace.db`, so the next start repeats the
/// import from the untouched JSON.
fn build_database(
    root: &Path,
    mut db: Database,
    source: &str,
    progress: &Progress,
) -> Result<ImportReport> {
    let started = Instant::now();
    let tmp = root.join(IMPORTING_FILE);
    remove_with_sidecars(&tmp).map_err(|e| e.to_string())?;
    let mut conn = Connection::open(&tmp).map_err(|e| e.to_string())?;
    // Scratch file until the rename: no journal needed, a failure discards it. Incremental
    // auto-vacuum must be chosen before the first table exists.
    conn.execute_batch(
        "PRAGMA auto_vacuum=INCREMENTAL; PRAGMA journal_mode=OFF; PRAGMA synchronous=OFF;",
    )
    .map_err(|e| e.to_string())?;
    migrate(&mut conn, &Progress::none())?;
    let threads = db.sessions.len();
    let messages: usize = db.sessions.iter().map(|s| s.messages.len()).sum();
    let (mut outputs, mut output_bytes, mut compressed_bytes) = (0usize, 0u64, 0u64);
    {
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut p = Plan::default();
        plan_kv(&Cache::default(), &db, &mut p)?;
        apply(&tx, &p).map_err(|e| e.to_string())?;
        let mut seen = HashSet::with_capacity(threads);
        // One thread at a time: peak memory is one thread's rows, not the whole workspace twice.
        for (n, s) in db.sessions.iter_mut().enumerate() {
            if !seen.insert(s.id.clone()) {
                return Err(format!("duplicate thread id {} in workspace state", s.id));
            }
            s.messages_loaded = true;
            for m in &mut s.messages {
                sanitize(m);
            }
            let mut p = Plan::default();
            plan_session(None, s, &mut p)?;
            outputs += p.outputs.len();
            output_bytes += p.outputs.iter().map(|o| o.bytes).sum::<u64>();
            compressed_bytes += p.outputs.iter().map(|o| o.blob.len() as u64).sum::<u64>();
            apply(&tx, &p).map_err(|e| e.to_string())?;
            s.messages = Vec::new();
            progress.set(n + 1, threads);
        }
        let count = |sql: &str| -> Result<usize> {
            tx.query_row(sql, [], |r| r.get::<_, i64>(0))
                .map(|n| n as usize)
                .map_err(|e| e.to_string())
        };
        let (got_threads, got_messages) = (
            count("SELECT COUNT(*) FROM sessions")?,
            count("SELECT COUNT(*) FROM messages")?,
        );
        if got_threads != threads || got_messages != messages {
            return Err(format!(
                "count mismatch after import: threads json={threads} db={got_threads}, messages json={messages} db={got_messages}"
            ));
        }
        let (verified, _) = verify_outputs(&tx)?;
        if verified > outputs {
            return Err(format!(
                "tool output count mismatch after import: split={outputs} stored={verified}"
            ));
        }
        outputs = verified;
        for (k, v) in [
            ("state", "ready".to_string()),
            ("source", source.to_string()),
            ("imported_threads", threads.to_string()),
            ("imported_messages", messages.to_string()),
            ("imported_tool_outputs", outputs.to_string()),
            ("created_at_ms", crate::timing::wall_ms().to_string()),
        ] {
            tx.execute("INSERT INTO meta(key,value) VALUES(?1,?2)", params![k, v])
                .map_err(|e| e.to_string())?;
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    let mode: String = conn
        .query_row("PRAGMA journal_mode=WAL", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(format!("could not enable WAL journal mode (got {mode})"));
    }
    truncate_wal(&conn, &tmp, "after legacy import");
    conn.close()
        .map_err(|(_, e)| format!("close scratch database: {e}"))?;
    // Windows needs write access for FlushFileBuffers: a read-only handle fails with
    // "Access is denied (os error 5)" on sync_all.
    fs::OpenOptions::new()
        .write(true)
        .open(&tmp)
        .and_then(|f| f.sync_all())
        .map_err(|e| format!("fsync {}: {e}", tmp.display()))?;
    private_file(&tmp);
    fs::rename(&tmp, root.join(DB_FILE))
        .map_err(|e| format!("rename {} to {DB_FILE}: {e}", tmp.display()))?;
    // Directories cannot be opened for fsync on Windows; the rename is durable enough there.
    #[cfg(unix)]
    fs::File::open(root)
        .and_then(|dir| dir.sync_all())
        .map_err(|e| format!("fsync directory {}: {e}", root.display()))?;
    Ok(ImportReport {
        threads,
        messages,
        outputs,
        output_bytes,
        compressed_bytes,
        duration_ms: started.elapsed().as_millis(),
    })
}

/// One-time import of a legacy `workspace.json`. Never modifies the JSON file.
pub fn import_legacy(root: &Path) -> Result<ImportReport> {
    let progress = Progress::start(root, "import");
    import_with(root, &progress)
}
fn import_with(root: &Path, progress: &Progress) -> Result<ImportReport> {
    let json = root.join(LEGACY_JSON);
    let fail = |reason: String| {
        // Do not leave a half-built scratch database behind.
        let _ = remove_with_sidecars(&root.join(IMPORTING_FILE));
        named("storage.import_failed", &json, reason)
    };
    let bytes = fs::read(&json).map_err(|e| fail(format!("cannot read: {e}")))?;
    let db: Database = serde_json::from_slice(&bytes)
        .map_err(|e| fail(format!("cannot parse; preserved existing file: {e}")))?;
    drop(bytes);
    let report =
        build_database(root, db, &format!("import:{}", json.display()), progress).map_err(fail)?;
    eprintln!(
        "{}",
        serde_json::json!({"event":"storage.import_completed","path":json.display().to_string(),
            "threads":report.threads,"messages":report.messages,"tool_outputs":report.outputs,
            "tool_output_bytes":report.output_bytes,"compressed_bytes":report.compressed_bytes,
            "duration_ms":report.duration_ms as u64})
    );
    Ok(report)
}

fn schema_version(conn: &Connection) -> rusqlite::Result<usize> {
    conn.query_row("PRAGMA user_version", [], |r| r.get::<_, i64>(0))
        .map(|v| v.max(0) as usize)
}

fn open_existing(root: &Path, path: &Path) -> Result<Connection> {
    let mut conn = Connection::open_with_flags(
        path,
        OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
    )
    .map_err(|e| named("storage.open_failed", path, e))?;
    let mode = configure(&conn).map_err(|e| named("storage.open_failed", path, e))?;
    if !mode.eq_ignore_ascii_case("wal") {
        return Err(named(
            "storage.open_failed",
            path,
            format!("journal_mode is {mode}, expected wal"),
        ));
    }
    let wal_before = wal_len(path);
    if wal_before > wal_size_limit() as u64 {
        truncate_wal(&conn, path, "at open");
        let wal_after = wal_len(path);
        eprintln!(
            "{}",
            serde_json::json!({"event":"storage.wal_truncated","path":path.display().to_string(),
                "bytes_before":wal_before,"bytes_after":wal_after,"limit":wal_size_limit()})
        );
    }
    let state: Option<String> = conn
        .query_row("SELECT value FROM meta WHERE key='state'", [], |r| r.get(0))
        .optional()
        .map_err(|e| named("storage.open_failed", path, e))?;
    if state.as_deref() != Some("ready") {
        return Err(named(
            "storage.open_failed",
            path,
            "database was never completed (no ready marker)",
        ));
    }
    let version = schema_version(&conn).map_err(|e| named("storage.open_failed", path, e))?;
    if version < SCHEMA_VERSION {
        let started = Instant::now();
        let progress = Progress::start(root, "migrate");
        let report = migrate(&mut conn, &progress).map_err(|e| {
            named(
                "storage.migration_failed",
                path,
                format!("{e}; the database was left at schema v{version}"),
            )
        })?;
        drop(progress);
        let report = report.unwrap_or_default();
        eprintln!(
            "{}",
            serde_json::json!({"event":"storage.migration_completed","path":path.display().to_string(),
                "from":version,"to":SCHEMA_VERSION,"threads":report.threads,"messages":report.messages,
                "tool_outputs":report.outputs,"tool_output_bytes":report.output_bytes,
                "compressed_bytes":report.compressed_bytes,"sanitized":report.sanitized,
                "duration_ms":started.elapsed().as_millis() as u64})
        );
        enable_incremental_vacuum(&conn, path);
        truncate_wal(&conn, path, "after schema migration");
    } else {
        migrate(&mut conn, &Progress::none())
            .map_err(|e| named("storage.migration_failed", path, e))?;
    }
    backfill_digests(&mut conn, path);
    private_file(path);
    Ok(conn)
}

const DIGEST_BACKFILL_KEY: &str = "summary_digest_v1";

/// One-time pass (marked in `meta`): thread rows stored before `last_assistant_digest` existed
/// keep their old summary until the transcript is loaded and saved, so compute the digest from
/// each thread's last assistant message and write it into the stored row.
/// Display-only, so it never fails `open`: a bad row is logged and skipped, and the marker is
/// written only when every row succeeded (otherwise the pass retries on the next open).
fn backfill_digests(conn: &mut Connection, path: &Path) {
    let mut processed = 0usize;
    let mut failed = 0usize;
    if let Err(reason) = backfill_digests_inner(conn, path, &mut processed, &mut failed) {
        failed += 1;
        eprintln!(
            "{}",
            serde_json::json!({"event":"storage.digest_backfill_failed","path":path.display().to_string(),
                "error":reason,"rows_processed":processed,"rows_failed":failed})
        );
    }
}

fn backfill_digests_inner(
    conn: &mut Connection,
    path: &Path,
    processed: &mut usize,
    failed: &mut usize,
) -> Result<()> {
    let done: Option<String> = conn
        .query_row(
            "SELECT value FROM meta WHERE key=?1",
            [DIGEST_BACKFILL_KEY],
            |r| r.get(0),
        )
        .optional()
        .map_err(|e| e.to_string())?;
    if done.is_some() {
        return Ok(());
    }
    // One transaction: either every updated row and the marker land, or nothing does.
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let rows: Vec<(String, String)> = {
        let mut stmt = tx
            .prepare("SELECT id, body FROM sessions")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
            .map_err(|e| e.to_string())?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(|e| e.to_string())?
    };
    for (sid, body) in rows {
        let row = (|| -> Result<()> {
            let mut value: Value =
                serde_json::from_str(&body).map_err(|e| format!("thread row: {e}"))?;
            if !value.get("summary").is_some_and(|v| v.is_object())
                || value["summary"].get("last_assistant_digest").is_some()
            {
                return Ok(());
            }
            // Only the last assistant message of the thread is read (hits the PK, no full scan).
            let last: Option<String> = tx
                .query_row(
                    "SELECT body FROM messages WHERE session_id=?1 AND role='assistant' ORDER BY ord DESC LIMIT 1",
                    [&sid],
                    |r| r.get(0),
                )
                .optional()
                .map_err(|e| e.to_string())?;
            let Some(last) = last else { return Ok(()) };
            let message: Message =
                serde_json::from_str(&last).map_err(|e| format!("last assistant message: {e}"))?;
            let Some(digest) = digest_assistant_message(&message.text) else {
                return Ok(());
            };
            value["summary"]["last_assistant_digest"] =
                serde_json::to_value(digest).map_err(|e| e.to_string())?;
            tx.execute(
                "UPDATE sessions SET body=?1 WHERE id=?2",
                params![value.to_string(), sid],
            )
            .map_err(|e| e.to_string())?;
            Ok(())
        })();
        match row {
            Ok(()) => *processed += 1,
            Err(reason) => {
                *failed += 1;
                eprintln!(
                    "{}",
                    serde_json::json!({"event":"storage.digest_backfill_row_skipped","path":path.display().to_string(),
                        "thread":sid,"error":reason})
                );
            }
        }
    }
    if *failed == 0 {
        tx.execute(
            "INSERT OR REPLACE INTO meta(key,value) VALUES(?1,'done')",
            [DIGEST_BACKFILL_KEY],
        )
        .map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())
}

/// A database created before v2 has no incremental auto-vacuum; switching needs one full VACUUM.
/// Not fatal (the data is complete either way), but loud: without it purges cannot shrink the file.
fn enable_incremental_vacuum(conn: &Connection, path: &Path) {
    let started = Instant::now();
    let result = conn
        .execute_batch("PRAGMA auto_vacuum=INCREMENTAL; VACUUM;")
        .and_then(|_| conn.query_row("PRAGMA auto_vacuum", [], |r| r.get::<_, i64>(0)));
    match result {
        Ok(2) => eprintln!(
            "{}",
            serde_json::json!({"event":"storage.vacuum_completed","path":path.display().to_string(),"duration_ms":started.elapsed().as_millis() as u64})
        ),
        Ok(mode) => {
            named("storage.vacuum_failed", path, format!("auto_vacuum is {mode} after VACUUM; purged tool outputs will not shrink the file"));
        }
        Err(e) => {
            named(
                "storage.vacuum_failed",
                path,
                format!("{e}; purged tool outputs will not shrink the file"),
            );
        }
    }
}

fn read_kv(conn: &Connection) -> Result<HashMap<String, String>> {
    let mut kv = HashMap::new();
    let mut stmt = conn
        .prepare("SELECT key, value FROM kv")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (k, v) = row.map_err(|e| e.to_string())?;
        kv.insert(k, v);
    }
    Ok(kv)
}

/// Read the workspace with thread rows only (no transcripts); also returns the matching cache.
fn load_meta(conn: &Connection) -> Result<(Database, Cache)> {
    let mut cache = Cache {
        kv: read_kv(conn)?,
        ..Default::default()
    };
    fn field<T: serde::de::DeserializeOwned>(kv: &HashMap<String, String>, key: &str) -> Result<T> {
        let raw = kv.get(key).ok_or_else(|| format!("missing kv row {key}"))?;
        serde_json::from_str(raw).map_err(|e| format!("kv row {key}: {e}"))
    }
    let order: Vec<String> = field(&cache.kv, ORDER_KEY)?;
    let mut by_id: HashMap<String, Session> = HashMap::with_capacity(order.len());
    let mut stmt = conn
        .prepare("SELECT id, body FROM sessions")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?)))
        .map_err(|e| e.to_string())?;
    for row in rows {
        let (id, body) = row.map_err(|e| e.to_string())?;
        let mut session: Session =
            serde_json::from_str(&body).map_err(|e| format!("thread row {id}: {e}"))?;
        session.messages_loaded = false;
        cache.sessions.insert(
            id.clone(),
            Cached {
                meta: body,
                messages: None,
            },
        );
        by_id.insert(id, session);
    }
    let mut sessions = Vec::with_capacity(order.len());
    for id in &order {
        let session = by_id
            .remove(id)
            .ok_or_else(|| format!("thread {id} listed in session_order has no row"))?;
        sessions.push(session);
    }
    if let Some(id) = by_id.keys().next() {
        return Err(format!(
            "thread row {id} is missing from session_order ({} orphaned)",
            by_id.len()
        ));
    }
    let db = Database {
        accounts: field(&cache.kv, "accounts")?,
        projects: field(&cache.kv, "projects")?,
        preferences: field(&cache.kv, "preferences")?,
        schedules: field(&cache.kv, "schedules")?,
        queues: field(&cache.kv, "queues")?,
        sessions,
    };
    debug_assert!(KV_KEYS.iter().all(|k| cache.kv.contains_key(*k)));
    Ok((db, cache))
}

/// One thread's stored messages, in order.
fn read_messages(conn: &Connection, sid: &str) -> Result<Vec<Message>> {
    let mut stmt = conn
        .prepare_cached("SELECT ord, body FROM messages WHERE session_id=?1 ORDER BY ord")
        .map_err(|e| e.to_string())?;
    let mut rows = stmt.query([sid]).map_err(|e| e.to_string())?;
    let mut out = Vec::new();
    while let Some(row) = rows.next().map_err(|e| e.to_string())? {
        let ord: i64 = row.get(0).map_err(|e| e.to_string())?;
        if ord as usize != out.len() {
            return Err(format!(
                "thread {sid}: message position {ord} out of sequence"
            ));
        }
        let body: String = row.get(1).map_err(|e| e.to_string())?;
        out.push(serde_json::from_str(&body).map_err(|e| format!("message {sid}#{ord}: {e}"))?);
    }
    Ok(out)
}

/// Write statistics for one flush.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct FlushStats {
    pub rows: usize,
    pub bytes: usize,
    pub deleted_threads: usize,
}

/// Result of one retention purge.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct PurgeStats {
    pub threads: usize,
    pub outputs: usize,
    /// Original (uncompressed) bytes of the deleted outputs.
    pub bytes: u64,
    /// Compressed bytes deleted from the database.
    pub stored_bytes: u64,
    /// Threads skipped because their transcript was loaded (active again).
    pub skipped_loaded: usize,
    pub vacuumed_pages: u64,
}

/// Outcome of fetching one full tool output.
pub enum ToolOutput {
    Text(Arc<String>),
    /// The retention purge deleted it (or it was never stored); the preview is all that remains.
    Expired,
}

struct State {
    conn: Connection,
    cache: Cache,
    synchronous_full: bool,
    /// Last decompressed output, so paging through one output decompresses it once.
    last_output: Option<(String, String, Arc<String>)>,
}

/// Open storage for one workspace root. Shared by every runtime on that root in this process,
/// so a flush always diffs against what is really on disk.
pub struct Handle {
    path: PathBuf,
    state: Mutex<State>,
    #[cfg(test)]
    fail_writes: std::sync::atomic::AtomicBool,
}

static REGISTRY: Mutex<Option<HashMap<PathBuf, Weak<Handle>>>> = Mutex::new(None);

impl Handle {
    fn lock(&self) -> std::sync::MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }
    fn load(&self) -> Result<Database> {
        let mut st = self.lock();
        let (db, cache) =
            load_meta(&st.conn).map_err(|e| named("storage.load_failed", &self.path, e))?;
        st.cache = cache;
        Ok(db)
    }
    /// Read one thread's transcript and remember it as this process's view (lazy load).
    pub(crate) fn load_thread(&self, sid: &str) -> Result<Vec<Message>> {
        let mut st = self.lock();
        let messages = read_messages(&st.conn, sid)
            .map_err(|e| named("storage.load_failed", &self.path, e))?;
        if let Some(c) = st.cache.sessions.get_mut(sid) {
            c.messages = Some(messages.clone());
        }
        Ok(messages)
    }
    /// Forget a transcript held in memory, only if every message equals what is stored. Returns
    /// false (keep it loaded) when anything is still unflushed.
    pub(crate) fn evict_if_clean(&self, sid: &str, messages: &[Message]) -> bool {
        let mut st = self.lock();
        let Some(c) = st.cache.sessions.get_mut(sid) else {
            return false;
        };
        let clean = c.messages.as_ref().is_some_and(|stored| {
            stored.len() == messages.len()
                && stored.iter().zip(messages).all(|(a, b)| same_message(a, b))
        });
        if clean {
            c.messages = None;
        }
        clean
    }
    /// Stored messages of many threads, one thread at a time, through a separate read-only
    /// connection (WAL readers never block the writer). `roles` filters by message role;
    /// positions are the real ones. `f` returns false to stop.
    pub(crate) fn scan_threads(
        &self,
        threads: &HashSet<String>,
        roles: &[&str],
        mut f: impl FnMut(&str, Vec<(usize, Message)>) -> bool,
    ) -> Result<()> {
        if threads.is_empty() {
            return Ok(());
        }
        let conn = Connection::open_with_flags(
            &self.path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| named("storage.scan_failed", &self.path, e))?;
        conn.busy_timeout(Duration::from_secs(10))
            .map_err(|e| named("storage.scan_failed", &self.path, e))?;
        let placeholders = vec!["?"; roles.len()].join(",");
        let mut stmt = conn
            .prepare(&format!(
                "SELECT session_id, ord, body FROM messages WHERE role IN ({placeholders}) ORDER BY session_id, ord"
            ))
            .map_err(|e| named("storage.scan_failed", &self.path, e))?;
        let mut rows = stmt
            .query(rusqlite::params_from_iter(roles.iter()))
            .map_err(|e| named("storage.scan_failed", &self.path, e))?;
        let mut current: Option<(String, Vec<(usize, Message)>)> = None;
        while let Some(row) = rows
            .next()
            .map_err(|e| named("storage.scan_failed", &self.path, e))?
        {
            let sid: String = row.get(0).map_err(|e| e.to_string())?;
            if !threads.contains(&sid) {
                continue;
            }
            if current.as_ref().is_some_and(|(id, _)| *id != sid) {
                let (id, items) = current.take().unwrap();
                if !f(&id, items) {
                    return Ok(());
                }
            }
            let ord: i64 = row.get(1).map_err(|e| e.to_string())?;
            let body: String = row.get(2).map_err(|e| e.to_string())?;
            let message: Message = serde_json::from_str(&body).map_err(|e| {
                named(
                    "storage.scan_failed",
                    &self.path,
                    format!("message {sid}#{ord}: {e}"),
                )
            })?;
            current
                .get_or_insert_with(|| (sid, Vec::new()))
                .1
                .push((ord as usize, message));
        }
        if let Some((id, items)) = current {
            f(&id, items);
        }
        Ok(())
    }
    /// The full text of one large tool output.
    pub(crate) fn tool_output(&self, sid: &str, mid: &str) -> Result<ToolOutput> {
        let mut st = self.lock();
        if let Some((s, m, text)) = &st.last_output {
            if s == sid && m == mid {
                return Ok(ToolOutput::Text(text.clone()));
            }
        }
        let row: Option<(i64, String, Vec<u8>)> = st
            .conn
            .query_row(
                "SELECT bytes, hash, body FROM tool_outputs WHERE session_id=?1 AND message_id=?2",
                params![sid, mid],
                |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
            )
            .optional()
            .map_err(|e| named("storage.tool_output_failed", &self.path, e))?;
        let Some((bytes, hash, blob)) = row else {
            return Ok(ToolOutput::Expired);
        };
        let text = decompress(&blob, bytes as usize).map_err(|e| {
            named(
                "storage.tool_output_failed",
                &self.path,
                format!("{sid}/{mid}: {e}"),
            )
        })?;
        if text.len() as i64 != bytes || crate::desktop_snapshot::text_hash(&text) != hash {
            return Err(named(
                "storage.tool_output_failed",
                &self.path,
                format!("{sid}/{mid}: stored output does not match its hash"),
            ));
        }
        let text = Arc::new(text);
        st.last_output = Some((sid.into(), mid.into(), text.clone()));
        Ok(ToolOutput::Text(text))
    }
    /// Threads that still hold full tool outputs.
    pub(crate) fn threads_with_outputs(&self) -> Result<HashSet<String>> {
        let st = self.lock();
        let mut stmt = st
            .conn
            .prepare("SELECT DISTINCT session_id FROM tool_outputs")
            .map_err(|e| named("storage.purge_failed", &self.path, e))?;
        let rows = stmt
            .query_map([], |r| r.get::<_, String>(0))
            .map_err(|e| named("storage.purge_failed", &self.path, e))?;
        rows.collect::<rusqlite::Result<_>>()
            .map_err(|e| named("storage.purge_failed", &self.path, e))
    }
    /// Delete the full tool outputs of `threads` (chosen by the runtime: idle past the retention
    /// limit, transcript not loaded) in batches of `PURGE_BATCH_ROWS`, releasing the lock between
    /// batches, mark their previews `available: false`, then reclaim the space with
    /// `incremental_vacuum`. A thread whose transcript gets loaded meanwhile is left alone.
    pub(crate) fn purge_tool_outputs(&self, threads: &[String]) -> Result<PurgeStats> {
        let mut stats = PurgeStats::default();
        let fail = |e: &dyn std::fmt::Display| named("storage.purge_failed", &self.path, e);
        for sid in threads {
            let mut touched = false;
            loop {
                let mut st = self.lock();
                if st
                    .cache
                    .sessions
                    .get(sid)
                    .is_some_and(|c| c.messages.is_some())
                {
                    stats.skipped_loaded += 1;
                    break;
                }
                let rows: Vec<(i64, String)> = {
                    let mut stmt = st
                        .conn
                        .prepare_cached(
                            "SELECT ord, body FROM messages WHERE session_id=?1 AND role='tool' \
                             AND json_extract(body,'$.full.available')=1 ORDER BY ord LIMIT ?2",
                        )
                        .map_err(|e| fail(&e))?;
                    let rows = stmt
                        .query_map(params![sid, PURGE_BATCH_ROWS as i64], |r| {
                            Ok((r.get(0)?, r.get(1)?))
                        })
                        .map_err(|e| fail(&e))?;
                    rows.collect::<rusqlite::Result<_>>()
                        .map_err(|e| fail(&e))?
                };
                let tx = st.conn.transaction().map_err(|e| fail(&e))?;
                if rows.is_empty() {
                    // Outputs without an available marker (orphans) go too.
                    let (n, stored): (i64, i64) = tx
                        .query_row("SELECT COUNT(*), COALESCE(SUM(length(body)),0) FROM tool_outputs WHERE session_id=?1", [sid], |r| Ok((r.get(0)?, r.get(1)?)))
                        .map_err(|e| fail(&e))?;
                    tx.execute("DELETE FROM tool_outputs WHERE session_id=?1", [sid])
                        .map_err(|e| fail(&e))?;
                    tx.commit().map_err(|e| fail(&e))?;
                    stats.outputs += n as usize;
                    stats.stored_bytes += stored as u64;
                    touched |= n > 0;
                    break;
                }
                for (ord, body) in &rows {
                    let mut m: Message = serde_json::from_str(body)
                        .map_err(|e| fail(&format!("message {sid}#{ord}: {e}")))?;
                    let deleted: Option<(i64, i64)> = tx
                        .query_row(
                            "SELECT bytes, length(body) FROM tool_outputs WHERE session_id=?1 AND message_id=?2",
                            params![sid, m.id],
                            |r| Ok((r.get(0)?, r.get(1)?)),
                        )
                        .optional()
                        .map_err(|e| fail(&e))?;
                    tx.execute(
                        "DELETE FROM tool_outputs WHERE session_id=?1 AND message_id=?2",
                        params![sid, m.id],
                    )
                    .map_err(|e| fail(&e))?;
                    if let Some(full) = m.full.as_mut() {
                        full.available = false;
                    }
                    let row = serde_json::to_string(&m).map_err(|e| fail(&e))?;
                    tx.execute(
                        "UPDATE messages SET body=?1 WHERE session_id=?2 AND ord=?3",
                        params![row, sid, ord],
                    )
                    .map_err(|e| fail(&e))?;
                    if let Some((bytes, stored)) = deleted {
                        stats.outputs += 1;
                        stats.bytes += bytes as u64;
                        stats.stored_bytes += stored as u64;
                    }
                }
                tx.commit().map_err(|e| fail(&e))?;
                touched = true;
                st.last_output = None;
                drop(st);
                std::thread::sleep(Duration::from_millis(5));
            }
            stats.threads += usize::from(touched);
        }
        // Reclaim space in steps so a large purge never holds the lock for long.
        loop {
            let st = self.lock();
            let (mode, free): (i64, i64) = (
                st.conn
                    .query_row("PRAGMA auto_vacuum", [], |r| r.get(0))
                    .map_err(|e| fail(&e))?,
                st.conn
                    .query_row("PRAGMA freelist_count", [], |r| r.get(0))
                    .map_err(|e| fail(&e))?,
            );
            if free == 0 {
                break;
            }
            if mode != 2 {
                named("storage.vacuum_unavailable", &self.path, format!("auto_vacuum={mode}; {free} free pages cannot be returned to the file system"));
                break;
            }
            st.conn
                .execute_batch(&format!("PRAGMA incremental_vacuum({VACUUM_STEP_PAGES})"))
                .map_err(|e| fail(&e))?;
            stats.vacuumed_pages += free.min(VACUUM_STEP_PAGES) as u64;
            drop(st);
            std::thread::sleep(Duration::from_millis(5));
        }
        if stats.vacuumed_pages > 0 {
            truncate_wal(
                &self.lock().conn,
                &self.path,
                "after tool-output purge vacuum",
            );
        }
        Ok(stats)
    }
    /// Checkpoint and truncate the WAL so deleted rows (a purged private thread) leave no copy in `-wal`.
    /// A failure is the named event `storage.wal_truncate_failed` (see `truncate_wal`), never a silent skip.
    pub(crate) fn checkpoint_truncate(&self, context: &str) {
        truncate_wal(&self.lock().conn, &self.path, context);
    }
    /// Write only what differs from the stored state, in one transaction. `durable` commits with
    /// `synchronous=FULL` (user mutations, dispatch receipts, shutdown); background flushes use
    /// `NORMAL`, which survives a process crash.
    pub(crate) fn save(&self, db: &Database, durable: bool) -> Result<FlushStats> {
        #[cfg(test)]
        if self.fail_writes.load(std::sync::atomic::Ordering::SeqCst) {
            return Err(named(
                "storage.persist_failed",
                &self.path,
                "injected test failure",
            ));
        }
        let mut st = self.lock();
        let p = plan(&st.cache, db).map_err(|e| named("storage.persist_failed", &self.path, e))?;
        if p.is_empty() {
            return Ok(FlushStats::default());
        }
        if st.synchronous_full != durable {
            st.conn
                .pragma_update(None, "synchronous", if durable { "FULL" } else { "NORMAL" })
                .map_err(|e| named("storage.persist_failed", &self.path, e))?;
            st.synchronous_full = durable;
        }
        let result = (|| -> rusqlite::Result<()> {
            let tx = st.conn.transaction()?;
            apply(&tx, &p)?;
            tx.commit()
        })();
        result.map_err(|e| named("storage.persist_failed", &self.path, e))?;
        if !p.outputs.is_empty() {
            st.last_output = None;
        }
        let stats = FlushStats {
            rows: p.rows(),
            bytes: p.bytes(),
            deleted_threads: p.deleted.len(),
        };
        let Plan {
            kv,
            deleted,
            touched,
            ..
        } = p;
        for (k, v) in kv {
            st.cache.kv.insert(k, v);
        }
        for id in deleted {
            st.cache.sessions.remove(&id);
        }
        for (id, meta, messages) in touched {
            let entry = st.cache.sessions.entry(id).or_insert_with(|| Cached {
                meta: String::new(),
                messages: None,
            });
            if let Some(meta) = meta {
                entry.meta = meta;
            }
            if let Some(messages) = messages {
                entry.messages = Some(messages);
            }
        }
        Ok(stats)
    }
}

/// One agent turn's token usage for one model (a row of `usage_ledger`).
/// `input_tokens` is uncached input only; `cost_usd` is `None` when the provider reported no cost.
#[derive(Clone, Debug, PartialEq)]
pub struct UsageRow {
    pub at_ms: u64,
    pub session_id: String,
    pub provider: String,
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub cost_usd: Option<f64>,
}

/// Per (day, provider, model) totals read back from `usage_ledger`. `cost_usd` is `None` when no
/// row in the group carried a cost.
#[derive(Clone, Debug, PartialEq)]
pub struct UsageDayModel {
    pub day: usize,
    pub provider: String,
    pub model: String,
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cache_read_tokens: u64,
    pub cache_write_tokens: u64,
    pub cost_usd: Option<f64>,
}

impl Handle {
    /// Append usage rows with one plain INSERT each, in one transaction, on a short-lived separate
    /// connection so a long flush holding the store lock never delays it (SQLite serialises writers,
    /// `busy_timeout` waits). Errors are named events, never swallowed.
    pub fn record_usage(&self, rows: &[UsageRow]) -> Result<()> {
        if rows.is_empty() {
            return Ok(());
        }
        let fail = |e: &dyn std::fmt::Display| named("usage_ledger.insert_failed", &self.path, e);
        let mut conn = Connection::open_with_flags(
            &self.path,
            OpenFlags::SQLITE_OPEN_READ_WRITE | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| fail(&e))?;
        conn.busy_timeout(Duration::from_secs(10))
            .map_err(|e| fail(&e))?;
        let tx = conn.transaction().map_err(|e| fail(&e))?;
        for r in rows {
            tx.execute(
                "INSERT INTO usage_ledger(at_ms, session_id, provider, model, input_tokens, output_tokens, cache_read_tokens, cache_write_tokens, cost_usd) \
                 VALUES (?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![
                    r.at_ms as i64, r.session_id, r.provider, r.model, r.input_tokens as i64, r.output_tokens as i64,
                    r.cache_read_tokens as i64, r.cache_write_tokens as i64, r.cost_usd
                ],
            )
            .map_err(|e| fail(&e))?;
        }
        tx.commit().map_err(|e| fail(&e))
    }

    /// Ledger totals per day bucket (`[day_starts[i], day_starts[i+1])`) and model, in ONE grouped query.
    pub fn usage_by_day(&self, day_starts: &[u64]) -> Result<Vec<UsageDayModel>> {
        if day_starts.len() < 2 {
            return Ok(vec![]);
        }
        let fail = |e: &dyn std::fmt::Display| named("usage_ledger.query_failed", &self.path, e);
        let conn = Connection::open_with_flags(
            &self.path,
            OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_NO_MUTEX,
        )
        .map_err(|e| fail(&e))?;
        conn.busy_timeout(Duration::from_secs(10))
            .map_err(|e| fail(&e))?;
        // Boundaries are plain integers, inlined into a VALUES table so the buckets match the client's exactly.
        let values = day_starts
            .windows(2)
            .enumerate()
            .map(|(i, w)| format!("({i},{},{})", w[0] as i64, w[1] as i64))
            .collect::<Vec<_>>()
            .join(",");
        let sql = format!(
            "WITH days(idx, lo, hi) AS (VALUES {values}) \
             SELECT d.idx, u.provider, u.model, SUM(u.input_tokens), SUM(u.output_tokens), SUM(u.cache_read_tokens), \
                    SUM(u.cache_write_tokens), SUM(u.cost_usd) \
             FROM usage_ledger u JOIN days d ON u.at_ms >= d.lo AND u.at_ms < d.hi \
             GROUP BY d.idx, u.provider, u.model ORDER BY d.idx"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| fail(&e))?;
        let rows = stmt
            .query_map([], |r| {
                Ok(UsageDayModel {
                    day: r.get::<_, i64>(0)? as usize,
                    provider: r.get(1)?,
                    model: r.get(2)?,
                    input_tokens: r.get::<_, i64>(3)?.max(0) as u64,
                    output_tokens: r.get::<_, i64>(4)?.max(0) as u64,
                    cache_read_tokens: r.get::<_, i64>(5)?.max(0) as u64,
                    cache_write_tokens: r.get::<_, i64>(6)?.max(0) as u64,
                    cost_usd: r.get::<_, Option<f64>>(7)?,
                })
            })
            .map_err(|e| fail(&e))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|e| fail(&e))
    }
}

/// Open the workspace storage under `root` and load its thread rows (no transcripts), importing
/// `workspace.json` once if no database exists yet and migrating an older schema. Fails loudly
/// (named error) instead of ever starting empty.
pub fn open(root: &Path) -> Result<(Database, Arc<Handle>)> {
    let mut reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    let map = reg.get_or_insert_with(HashMap::new);
    map.retain(|_, w| w.strong_count() > 0);
    if let Some(handle) = map.get(root).and_then(Weak::upgrade) {
        let db = handle.load()?;
        return Ok((db, handle));
    }
    let path = root.join(DB_FILE);
    if !path.exists() {
        if root.join(LEGACY_JSON).exists() {
            import_legacy(root)?;
        } else {
            build_database(root, Database::default(), "empty", &Progress::none())
                .map_err(|e| named("storage.open_failed", &path, e))?;
        }
    }
    let conn = open_existing(root, &path)?;
    let handle = Arc::new(Handle {
        path,
        state: Mutex::new(State {
            conn,
            cache: Cache::default(),
            synchronous_full: false,
            last_output: None,
        }),
        #[cfg(test)]
        fail_writes: Default::default(),
    });
    let db = handle.load()?;
    map.insert(root.to_path_buf(), Arc::downgrade(&handle));
    Ok((db, handle))
}

/// Handle of a root already opened in this process (held alive by its runtime).
pub(crate) fn handle(root: &Path) -> Result<Arc<Handle>> {
    let reg = REGISTRY.lock().unwrap_or_else(|e| e.into_inner());
    reg.as_ref()
        .and_then(|m| m.get(root))
        .and_then(Weak::upgrade)
        .ok_or_else(|| {
            named(
                "storage.persist_failed",
                &root.join(DB_FILE),
                "workspace storage is not open",
            )
        })
}

/// Replace the stored workspace with `db` (tests and fixtures). Opens/imports like `open`.
/// Every thread in `db` must carry its complete transcript.
pub fn replace(root: &Path, db: &Database) -> Result<()> {
    let (_, handle) = open(root)?;
    // The rows of threads in `db` are rewritten from scratch.
    {
        let mut st = handle.lock();
        for s in &db.sessions {
            if let Some(c) = st.cache.sessions.get_mut(&s.id) {
                c.messages = None;
            }
        }
    }
    handle.save(db, true).map(|_| ())
}

/// Read-only view of the stored workspace as JSON (the shape `workspace.json` had, with large tool
/// outputs as previews). Uses the database when present, else the legacy JSON file; `Value::Null`
/// when neither exists.
pub fn read_value(root: &Path) -> Result<Value> {
    let path = root.join(DB_FILE);
    if path.exists() {
        let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| named("storage.open_failed", &path, e))?;
        conn.busy_timeout(Duration::from_secs(10))
            .map_err(|e| e.to_string())?;
        let (mut db, _) = load_meta(&conn).map_err(|e| named("storage.load_failed", &path, e))?;
        for s in &mut db.sessions {
            s.messages =
                read_messages(&conn, &s.id).map_err(|e| named("storage.load_failed", &path, e))?;
        }
        return serde_json::to_value(db).map_err(|e| e.to_string());
    }
    let json = root.join(LEGACY_JSON);
    match fs::read(&json) {
        Ok(bytes) => serde_json::from_slice(&bytes).map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(e) => Err(e.to_string()),
    }
}

/// Small read-only summary for onboarding checks: `{accounts, projects, sessions:[{id}]}` without
/// loading transcripts. Database when present, else legacy JSON; `None` when neither exists.
pub fn read_overview(root: &Path) -> Result<Option<Value>> {
    let path = root.join(DB_FILE);
    if path.exists() {
        let conn = Connection::open_with_flags(&path, OpenFlags::SQLITE_OPEN_READ_ONLY)
            .map_err(|e| named("storage.open_failed", &path, e))?;
        conn.busy_timeout(Duration::from_secs(10))
            .map_err(|e| e.to_string())?;
        let get = |key: &str| -> Result<Value> {
            let raw: Option<String> = conn
                .query_row("SELECT value FROM kv WHERE key=?1", [key], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            raw.map(|r| serde_json::from_str(&r).map_err(|e| e.to_string()))
                .unwrap_or(Ok(Value::Array(vec![])))
        };
        let order = get(ORDER_KEY)?;
        let sessions: Vec<Value> = order
            .as_array()
            .map(|ids| ids.iter().map(|id| serde_json::json!({"id": id})).collect())
            .unwrap_or_default();
        return Ok(Some(serde_json::json!({
            "accounts": get("accounts")?, "projects": get("projects")?, "sessions": sessions,
        })));
    }
    match fs::read(root.join(LEGACY_JSON)) {
        Ok(bytes) => serde_json::from_slice(&bytes)
            .map(Some)
            .map_err(|e| e.to_string()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
    }
}

#[cfg(test)]
pub(crate) fn fail_writes_for_tests(root: &Path, fail: bool) {
    handle(root)
        .expect("storage open")
        .fail_writes
        .store(fail, std::sync::atomic::Ordering::SeqCst);
}

#[cfg(test)]
mod tests;
