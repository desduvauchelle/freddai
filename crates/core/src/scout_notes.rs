//! Scout notes: the "Keep a note updated" bucket step. One note per bucket step, stored at
//! `<root>/scout-v6/scout-notes/<noteId>.json` (atomic, 0600, last 10 versions kept). See docs/scout-v6/scout-notes.md.
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::Mutex,
};

type R<T> = Result<T, String>;
pub const HISTORY_CAP: usize = 10;
pub const MAX_MARKDOWN: usize = 20_000;
pub const MAX_SUMMARY: usize = 200;
static LOCK: Mutex<()> = Mutex::new(());
pub(crate) fn lock() -> std::sync::MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}
fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct HistoryEntry {
    pub at: i64,
    pub markdown: String,
    pub proposal_id: String,
}
#[derive(Debug, Clone, Default, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase", default)]
pub struct Note {
    pub id: String,
    pub title: String,
    pub bucket_id: String,
    pub step_id: String,
    /// The workspace the note shows under (null = not assigned).
    pub workspace_id: Option<String>,
    pub markdown: String,
    pub updated_at: i64,
    pub updated_by: String,
    /// When the user last saw the note, as the `updated_at` they saw (ms). Unread = `updated_at > read_at.unwrap_or(0)`.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub read_at: Option<i64>,
    /// The chat thread attached to this note (set by `scout_notes_set_thread`); omitted until one exists.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub thread_id: Option<String>,
    pub history: Vec<HistoryEntry>,
}

/// `note-<bucketId>-<stepId>`; characters outside `[A-Za-z0-9_-]` become `_` so the id is always a safe file name.
pub fn note_id(bucket_id: &str, step_id: &str) -> String {
    let clean = |s: &str| {
        s.chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() || c == '_' || c == '-' {
                    c
                } else {
                    '_'
                }
            })
            .collect::<String>()
    };
    format!("note-{}-{}", clean(bucket_id), clean(step_id))
}
fn dir(root: &Path) -> PathBuf {
    root.join("scout-v6/scout-notes")
}
fn path(root: &Path, id: &str) -> R<PathBuf> {
    if id.is_empty()
        || !id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-')
    {
        return Err(format!("id: \"{id}\" is not a valid note id"));
    }
    Ok(dir(root).join(format!("{id}.json")))
}
pub fn read(root: &Path, id: &str) -> R<Option<Note>> {
    let p = path(root, id)?;
    match fs::read_to_string(&p) {
        Ok(t) => serde_json::from_str(&t).map(Some).map_err(|e| {
            format!(
                "{}: note file is corrupt ({e}); it was left untouched",
                p.display()
            )
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!("{}: cannot read: {e}", p.display())),
    }
}
fn write(root: &Path, n: &Note) -> R<()> {
    let d = dir(root);
    fs::create_dir_all(&d).map_err(|e| format!("{}: cannot create: {e}", d.display()))?;
    let bytes = serde_json::to_vec_pretty(n).map_err(|e| e.to_string())?;
    crate::scout_auto::write_private_atomic(&path(root, &n.id)?, &bytes)
}
pub fn list(root: &Path) -> R<Vec<Note>> {
    let d = dir(root);
    let rd = match fs::read_dir(&d) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => return Err(format!("{}: cannot read: {e}", d.display())),
    };
    let mut out = vec![];
    for e in rd {
        let p = e.map_err(|e| format!("{}: {e}", d.display()))?.path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let id = p
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("")
            .to_owned();
        if let Some(n) = read(root, &id)? {
            out.push(n);
        }
    }
    out.sort_by(|a, b| b.updated_at.cmp(&a.updated_at).then(a.id.cmp(&b.id)));
    Ok(out)
}

/// Validates `update_note` proposal args; errors carry the field path under `path`.
pub fn check_args(path: &str, args: &Value) -> R<()> {
    if !args["note_unchanged"].is_null() && !args["note_unchanged"].is_boolean() {
        return Err(format!("{path}.args.note_unchanged: must be true or false"));
    }
    let unchanged = args["note_unchanged"].as_bool().unwrap_or(false);
    if let Some(s) = args.get("note_summary").filter(|s| !s.is_null()) {
        let s = s
            .as_str()
            .ok_or_else(|| format!("{path}.args.note_summary: must be a string"))?;
        if s.chars().count() > MAX_SUMMARY {
            return Err(format!(
                "{path}.args.note_summary: at most {MAX_SUMMARY} characters"
            ));
        }
    }
    match args.get("note_markdown").filter(|m| !m.is_null()) {
        Some(m) => {
            let m = m.as_str().ok_or_else(|| format!("{path}.args.note_markdown: must be a string"))?;
            if m.chars().count() > MAX_MARKDOWN {
                return Err(format!("{path}.args.note_markdown: at most {MAX_MARKDOWN} characters"));
            }
        }
        None if !unchanged => return Err(format!("{path}.args.note_markdown: the full new note is required unless note_unchanged is true")),
        None => {}
    }
    Ok(())
}

/// Writes a new version. Returns the note and the `at` of the history entry that restores the previous
/// version (0 = the note did not exist before; restoring empties it).
pub fn update(
    root: &Path,
    id: &str,
    meta: (&str, &str, &str, Option<&str>),
    markdown: &str,
    proposal_id: &str,
) -> R<(Note, i64)> {
    let (title, bucket_id, step_id, workspace_id) = meta;
    let _g = lock();
    let prev = read(root, id)?;
    let mut n = prev.clone().unwrap_or_default();
    let mut restore_at = 0;
    if let Some(p) = &prev {
        restore_at = p.updated_at;
        n.history.insert(
            0,
            HistoryEntry {
                at: p.updated_at,
                markdown: p.markdown.clone(),
                proposal_id: p.updated_by.clone(),
            },
        );
        n.history.truncate(HISTORY_CAP);
    }
    n.id = id.to_owned();
    n.title = title.to_owned();
    n.bucket_id = bucket_id.to_owned();
    n.step_id = step_id.to_owned();
    n.workspace_id = workspace_id.map(str::to_owned);
    n.markdown = markdown.to_owned();
    n.updated_at = now_ms().max(restore_at + 1);
    n.updated_by = proposal_id.to_owned();
    write(root, &n)?;
    Ok((n, restore_at))
}

/// Restores the version recorded at `at` (a history entry's `at`; 0 with no entry = empty note). The version being
/// replaced is pushed to history, so a restore can itself be undone.
pub fn restore(root: &Path, id: &str, at: i64, by: &str) -> R<Note> {
    let _g = lock();
    let mut n = read(root, id)?.ok_or_else(|| format!("Note {id} not found"))?;
    let md = match n.history.iter().find(|h| h.at == at) {
        Some(h) => h.markdown.clone(),
        None if at == 0 => String::new(),
        None => {
            return Err(format!(
                "Note {id} has no version at {at} (history keeps the last {HISTORY_CAP})"
            ))
        }
    };
    n.history.insert(
        0,
        HistoryEntry {
            at: n.updated_at,
            markdown: n.markdown.clone(),
            proposal_id: n.updated_by.clone(),
        },
    );
    n.history.truncate(HISTORY_CAP);
    n.updated_at = now_ms().max(n.updated_at + 1);
    n.markdown = md;
    n.updated_by = by.to_owned();
    if by == "user" {
        n.read_at = Some(n.updated_at);
    }
    write(root, &n)?;
    Ok(n)
}

/// Marks the note read up to its current `updated_at` (not wall clock, so a write racing the click stays unread).
pub fn mark_read(root: &Path, id: &str) -> R<Note> {
    let _g = lock();
    let mut n = read(root, id)?.ok_or_else(|| format!("Note {id} not found"))?;
    n.read_at = Some(n.read_at.unwrap_or(0).max(n.updated_at));
    write(root, &n)?;
    Ok(n)
}

/// Attaches the chat thread to the note (does not touch `updated_at`, so it never marks the note unread).
pub fn set_thread(root: &Path, id: &str, thread_id: &str) -> R<Note> {
    let _g = lock();
    let mut n = read(root, id)?.ok_or_else(|| format!("Note {id} not found"))?;
    n.thread_id = Some(thread_id.to_owned());
    write(root, &n)?;
    Ok(n)
}

/// Replaces the whole body of an existing note by id (chat edits), through `update` so history/restore keep working.
/// Empty markdown is allowed and clears the note.
pub fn edit(root: &Path, id: &str, markdown: &str, summary: Option<&str>) -> R<Note> {
    check_args(
        "args",
        &json!({"note_markdown": markdown, "note_summary": summary}),
    )?;
    let n = read(root, id)?.ok_or_else(|| format!("Note {id} not found"))?;
    let (n, _) = update(
        root,
        id,
        (
            &n.title,
            &n.bucket_id,
            &n.step_id,
            n.workspace_id.as_deref(),
        ),
        markdown,
        "chat",
    )?;
    Ok(n)
}

/// Note passes (one agent run of a manual Run now over a batch of emails), newest first, in `<root>/scout-v6/scout-note-passes.json`.
/// Capped at 200 entries.
pub fn passes(root: &Path) -> R<Vec<Value>> {
    let p = root.join("scout-v6/scout-note-passes.json");
    match fs::read_to_string(&p) {
        Ok(t) => serde_json::from_str(&t)
            .map_err(|e| format!("{}: corrupt ({e}); left untouched", p.display())),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(vec![]),
        Err(e) => Err(format!("{}: cannot read: {e}", p.display())),
    }
}
pub fn log_pass(root: &Path, entry: &Value) -> R<()> {
    let _g = lock();
    let mut all = passes(root)?;
    all.insert(0, entry.clone());
    all.truncate(200);
    let bytes = serde_json::to_vec_pretty(&all).map_err(|e| e.to_string())?;
    crate::scout_auto::write_private_atomic(&root.join("scout-v6/scout-note-passes.json"), &bytes)
}

pub const HOST_COMMANDS: &[&str] = &[
    "scout_notes_list",
    "scout_notes_get",
    "scout_notes_restore",
    "scout_notes_mark_read",
    "scout_notes_set_thread",
];

pub fn host_call(root: &Path, method: &str, p: &Value) -> R<Value> {
    let id = || {
        p["id"]
            .as_str()
            .map(str::trim)
            .filter(|s| !s.is_empty())
            .map(str::to_owned)
            .ok_or_else(|| "id: required".to_owned())
    };
    match method {
        "scout_notes_list" => {
            let notes: Vec<Value> = list(root)?
                .into_iter()
                .map(|mut n| {
                    n.history.clear();
                    serde_json::to_value(n).unwrap_or(Value::Null)
                })
                .collect();
            Ok(json!({"notes": notes}))
        }
        "scout_notes_get" => {
            let id = id()?;
            let n = read(root, &id)?.ok_or_else(|| format!("Note {id} not found"))?;
            serde_json::to_value(n).map_err(|e| e.to_string())
        }
        "scout_notes_restore" => {
            let id = id()?;
            let at = p["at"]
                .as_i64()
                .ok_or("at: required (a history entry's `at`)")?;
            serde_json::to_value(restore(root, &id, at, "user")?).map_err(|e| e.to_string())
        }
        "scout_notes_mark_read" => {
            let id = id()?;
            serde_json::to_value(mark_read(root, &id)?).map_err(|e| e.to_string())
        }
        "scout_notes_set_thread" => {
            let id = id().or_else(|_| {
                p["noteId"]
                    .as_str()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                    .map(str::to_owned)
                    .ok_or_else(|| "id: required".to_owned())
            })?;
            let t = p["threadId"]
                .as_str()
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .ok_or("threadId: required")?;
            serde_json::to_value(set_thread(root, &id, t)?).map_err(|e| e.to_string())
        }
        _ => Err(format!("Unknown method {method}")),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "scout-v6/scout-notes-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn up(root: &Path, md: &str, by: &str) -> (Note, i64) {
        update(
            root,
            "note-b1-st2",
            ("School", "b1", "st2", Some("w1")),
            md,
            by,
        )
        .unwrap()
    }

    #[test]
    fn scout_notes_id_is_a_safe_file_name() {
        assert_eq!(note_id("b1", "st2"), "note-b1-st2");
        assert_eq!(note_id("../x", "a/b"), "note-___x-a_b");
        assert!(path(&tmp(), "../etc").is_err());
    }

    #[test]
    fn scout_notes_validates_args_with_field_paths() {
        assert!(check_args("actions[0]", &json!({"note_markdown": "x"})).is_ok());
        assert!(check_args(
            "actions[0]",
            &json!({"note_unchanged": true, "note_summary": "nothing"})
        )
        .is_ok());
        let e = check_args("actions[0]", &json!({"note_summary": "x"})).unwrap_err();
        assert!(e.contains("actions[0].args.note_markdown"), "{e}");
        let e = check_args(
            "actions[0]",
            &json!({"note_markdown": "x".repeat(MAX_MARKDOWN + 1)}),
        )
        .unwrap_err();
        assert!(e.contains("note_markdown") && e.contains("20000"), "{e}");
        let e = check_args(
            "actions[0]",
            &json!({"note_markdown": "x", "note_summary": "s".repeat(201)}),
        )
        .unwrap_err();
        assert!(e.contains("note_summary"), "{e}");
    }

    #[test]
    fn scout_notes_update_caps_history_and_restore_round_trips() {
        let root = tmp();
        let (n, at0) = up(&root, "v0", "pr0");
        assert_eq!((at0, n.history.len()), (0, 0));
        #[cfg(unix)]
        assert_eq!(
            std::os::unix::fs::PermissionsExt::mode(
                &fs::metadata(dir(&root).join("note-b1-st2.json"))
                    .unwrap()
                    .permissions()
            ) & 0o777,
            0o600
        );
        let mut last = at0;
        for i in 1..=12 {
            let (_, at) = up(&root, &format!("v{i}"), &format!("pr{i}"));
            last = at;
        }
        let n = read(&root, "note-b1-st2").unwrap().unwrap();
        assert_eq!((n.markdown.as_str(), n.history.len()), ("v12", HISTORY_CAP));
        assert_eq!(n.history[0].markdown, "v11");
        let r = restore(&root, "note-b1-st2", last, "user").unwrap();
        assert_eq!(
            (r.markdown.as_str(), r.updated_by.as_str()),
            ("v11", "user")
        );
        assert_eq!(r.history[0].markdown, "v12");
        assert!(restore(&root, "note-b1-st2", 12345, "user")
            .unwrap_err()
            .contains("no version"));
    }

    #[test]
    fn scout_notes_host_commands() {
        let root = tmp();
        assert_eq!(
            host_call(&root, "scout_notes_list", &json!({})).unwrap(),
            json!({"notes": []})
        );
        up(&root, "one", "pr1");
        let (_, at) = up(&root, "two", "pr2");
        let l = host_call(&root, "scout_notes_list", &json!({})).unwrap();
        assert_eq!(l["notes"][0]["markdown"], "two");
        assert_eq!(l["notes"][0]["history"], json!([]));
        let g = host_call(&root, "scout_notes_get", &json!({"id": "note-b1-st2"})).unwrap();
        assert_eq!(g["history"].as_array().unwrap().len(), 1);
        let r = host_call(
            &root,
            "scout_notes_restore",
            &json!({"id": "note-b1-st2", "at": at}),
        )
        .unwrap();
        assert_eq!(r["markdown"], "one");
        assert!(host_call(&root, "scout_notes_get", &json!({"id": "nope"}))
            .unwrap_err()
            .contains("not found"));
    }

    #[test]
    fn scout_notes_unread_state() {
        let unread = |n: &Note| n.updated_at > n.read_at.unwrap_or(0);
        let root = tmp();
        let (n, _) = up(&root, "one", "pr1");
        assert!(n.read_at.is_none() && unread(&n));
        let r = mark_read(&root, "note-b1-st2").unwrap();
        assert_eq!(r.read_at, Some(r.updated_at));
        assert!(!unread(&r));
        // marking read again is a no-op on the value
        assert_eq!(mark_read(&root, "note-b1-st2").unwrap().read_at, r.read_at);
        let (n2, _) = up(&root, "two", "pr2");
        assert!(unread(&n2), "a changed update makes the note unread again");
        assert_eq!(n2.read_at, r.read_at);
        let r2 = host_call(
            &root,
            "scout_notes_mark_read",
            &json!({"id": "note-b1-st2"}),
        )
        .unwrap();
        assert_eq!(r2["readAt"], r2["updatedAt"]);
        // a user restore is not unread
        let at = n2.history[0].at;
        let rs = restore(&root, "note-b1-st2", at, "user").unwrap();
        assert!(!unread(&rs));
        // an agent/undo restore is
        let ag = restore(&root, "note-b1-st2", rs.history[0].at, "undo-x").unwrap();
        assert!(unread(&ag));
        let e = mark_read(&root, "nope").unwrap_err();
        assert!(e.contains("nope") && e.contains("not found"), "{e}");
        assert!(
            host_call(&root, "scout_notes_mark_read", &json!({"id": "nope"}))
                .unwrap_err()
                .contains("nope")
        );
    }

    #[test]
    fn scout_notes_file_without_read_at_still_loads() {
        let n: Note = serde_json::from_str(r#"{"id":"note-a-b","title":"T","bucketId":"a","stepId":"b","markdown":"m","updatedAt":5,"updatedBy":"x","history":[]}"#).unwrap();
        assert_eq!(n.read_at, None);
        assert!(!serde_json::to_string(&n).unwrap().contains("readAt"));
    }

    #[test]
    fn scout_notes_edit_by_id_keeps_history_and_clears() {
        let root = tmp();
        up(&root, "one", "pr1");
        let n = edit(&root, "note-b1-st2", "two", Some("chat edit")).unwrap();
        assert_eq!(
            (
                n.markdown.as_str(),
                n.updated_by.as_str(),
                n.history.len(),
                n.workspace_id.as_deref()
            ),
            ("two", "chat", 1, Some("w1"))
        );
        assert_eq!(n.history[0].markdown, "one");
        let c = edit(&root, "note-b1-st2", "", None).unwrap();
        assert_eq!((c.markdown.as_str(), c.history.len()), ("", 2));
        let e = edit(&root, "note-nope", "x", None).unwrap_err();
        assert!(e.contains("note-nope") && e.contains("not found"), "{e}");
    }

    #[test]
    fn scout_notes_set_thread_persists_and_survives_edit() {
        let root = tmp();
        up(&root, "one", "pr1");
        let r = host_call(
            &root,
            "scout_notes_set_thread",
            &json!({"id": "note-b1-st2", "threadId": "th-1"}),
        )
        .unwrap();
        assert_eq!(r["threadId"], "th-1");
        assert_eq!(
            host_call(&root, "scout_notes_get", &json!({"id": "note-b1-st2"})).unwrap()["threadId"],
            "th-1"
        );
        edit(&root, "note-b1-st2", "two", None).unwrap();
        let (n, _) = up(&root, "three", "pr3");
        assert_eq!(n.thread_id.as_deref(), Some("th-1"));
        assert!(host_call(
            &root,
            "scout_notes_set_thread",
            &json!({"id": "nope", "threadId": "t"})
        )
        .unwrap_err()
        .contains("nope"));
        assert!(host_call(
            &root,
            "scout_notes_set_thread",
            &json!({"id": "note-b1-st2"})
        )
        .unwrap_err()
        .contains("threadId"));
    }

    #[test]
    fn scout_notes_file_without_thread_id_still_loads() {
        let n: Note = serde_json::from_str(r#"{"id":"note-a-b","title":"T","bucketId":"a","stepId":"b","markdown":"m","updatedAt":5,"updatedBy":"x","history":[]}"#).unwrap();
        assert_eq!(n.thread_id, None);
        assert!(!serde_json::to_string(&n).unwrap().contains("threadId"));
    }

    /// Contract with the frontend mapper (packages/app/src/desktop/scout-v6/scout-notes/notes-api.ts): the same fixture file is read by notes-contract.test.ts.
    #[test]
    fn scout_notes_wire_shape_matches_the_frontend_fixture() {
        let fixture: Value =
            serde_json::from_str(include_str!("../tests/fixtures/scout_host_note.json")).unwrap();
        let note = Note {
            id: "note-bkt-1-s-1".into(),
            title: "Newsletters".into(),
            bucket_id: "bkt-1".into(),
            step_id: "s-1".into(),
            workspace_id: Some("ws-1".into()),
            markdown: "- 2026-11-20 · a fact".into(),
            updated_at: 1795197343023,
            updated_by: "pr-2".into(),
            read_at: Some(1795197343023),
            thread_id: None,
            history: vec![HistoryEntry {
                at: 1795197000000,
                markdown: "- older".into(),
                proposal_id: "pr-1".into(),
            }],
        };
        assert_eq!(serde_json::to_value(&note).unwrap(), fixture);
        let root = tmp();
        write(&root, &note).unwrap();
        assert_eq!(
            host_call(&root, "scout_notes_get", &json!({"id": "note-bkt-1-s-1"})).unwrap(),
            fixture
        );
    }
}
