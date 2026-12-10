//! One-off migration of Scout's data files from `scout-v6/scout-inbox.json` version 2 (Workspace -> Project -> Item) to version 3
//! (Workspace -> Inbox -> Item): projects disappear, an inbox is a `sources[]` entry with an optional `workspaceId`.
//!
//! Runs once at host start (`host::serve`), before the first sync and before the UI reads any Scout file.
//! * Guard: `scout-v6/scout-inbox.json` `version`. 2 runs, 3 is a no-op, a missing file is a no-op, anything else is the named error
//!   `storage.inbox_version_unsupported`. Idempotent; each per-file transform also accepts already-migrated input, so a crash
//!   between two writes is repaired by the next run (the inbox file is written LAST and is what the guard looks at).
//! * Safety: every file it will touch is copied to `<root>/backups/inbox-workspaces-v3-<unix seconds>/` first; if that fails
//!   nothing is changed. All new documents are computed in memory before the first write.
//! * Failures are loud: a named `storage.*` error (`storage.inbox_migration_failed`, `storage.inbox_backup_failed`,
//!   `storage.inbox_version_unsupported`) logged as `scout.migrate.inbox_workspaces_v3_failed` and returned; the host refuses to
//!   start with it (surfaced like every other startup storage failure). Nothing is skipped silently.
//!
//! Transform rules (see `transform`): workspace-id aliases are resolved first (`SCOUT_WORKSPACE_ALIASES` of the UI); sources get
//! their workspace from prefs/inbox, else a same-account twin, else the workspace holding most of their items; items follow their
//! source; buckets and notes get their workspace from the old project; unreferenced workspaces are dropped.
use serde_json::{json, Map, Value};
use std::{
    collections::{HashMap, HashSet},
    fs,
    path::{Path, PathBuf},
};

type R<T> = Result<T, String>;

pub const FAILED: &str = "storage.inbox_migration_failed";
pub const UNSUPPORTED: &str = "storage.inbox_version_unsupported";
pub const BACKUP_FAILED: &str = "storage.inbox_backup_failed";
const BACKUP_PREFIX: &str = "inbox-workspaces-v3-";
const FILE_INBOX: &str = "scout-v6/scout-inbox.json";
const FILE_BUCKETS: &str = "scout-v6/scout-buckets.json";
const FILE_PREFS: &str = "scout-v6/scout-source-prefs.json";
const FILE_SOURCES: &str = "scout-v6/scout-sources.json";
const NOTES_DIR: &str = "scout-v6/scout-notes";

/// Port of `SCOUT_WORKSPACE_ALIASES` (packages/app/src/desktop/scout-inbox/sources-model.ts): alias id -> workspace name.
const ALIASES: [(&str, &str); 3] = [
    ("ws-lc", "LiveCase"),
    ("ws-rs", "Recursive Solutions"),
    ("ws-personal", "Personal"),
];

fn fail(code: &str, reason: impl std::fmt::Display, path: &Path) -> String {
    format!("{code}: {reason} (path={})", path.display())
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Report {
    pub workspaces_kept: usize,
    pub workspaces_removed: usize,
    pub sources_assigned: usize,
    pub sources_inferred: usize,
    pub sources_unassigned: usize,
    pub items_moved: usize,
    pub items_unresolved: usize,
    pub notes_moved: usize,
    pub notes_unassigned: Vec<String>,
    pub buckets_changed: usize,
    pub backup: Option<PathBuf>,
}

/// Every document the migration reads, parsed. `notes` = (file name, document).
#[derive(Debug, Clone)]
pub struct Docs {
    pub inbox: Value,
    pub buckets: Option<Value>,
    pub prefs: Option<Value>,
    pub sources: Option<Value>,
    pub notes: Vec<(String, Value)>,
}
/// The transformed documents (`None` = the file is absent) and the counts.
#[derive(Debug, Clone)]
pub struct Out {
    pub inbox: Value,
    pub buckets: Option<Value>,
    pub prefs: Option<Value>,
    pub sources: Option<Value>,
    pub notes: Vec<(String, Value)>,
    pub report: Report,
}

// ------------------------------------------------------------------ resolver

/// An id that exists in `workspaces[]` resolves to itself; otherwise an alias id resolves to the workspace it names
/// (case-insensitive by name). Anything else is unresolved.
struct Resolver {
    ws: Vec<(String, String)>,
}
impl Resolver {
    fn new(workspaces: &Value) -> Self {
        Self {
            ws: workspaces
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|w| {
                    Some((
                        w["id"].as_str()?.to_owned(),
                        w["name"].as_str().unwrap_or("").to_lowercase(),
                    ))
                })
                .collect(),
        }
    }
    fn resolve(&self, id: &str) -> Option<String> {
        if id.is_empty() {
            return None;
        }
        if self.ws.iter().any(|(i, _)| i == id) {
            return Some(id.to_owned());
        }
        let name = ALIASES.iter().find(|(a, _)| *a == id)?.1.to_lowercase();
        self.ws
            .iter()
            .find(|(_, n)| *n == name)
            .map(|(i, _)| i.clone())
    }
    fn resolve_v(&self, v: &Value) -> Option<String> {
        v.as_str().and_then(|s| self.resolve(s))
    }
}

/// Replaces `old_keys` (and an existing `new_key`) by one `new_key` entry at the position of the first of them, with `value`
/// when given (none = the key is dropped). Keeps the order of every other key.
fn replace_key(m: &mut Map<String, Value>, old_keys: &[&str], new_key: &str, value: Option<Value>) {
    let mut out = Map::new();
    let mut placed = false;
    let mut value = value;
    for (k, v) in std::mem::take(m) {
        if k == new_key || old_keys.contains(&k.as_str()) {
            if !placed {
                placed = true;
                if let Some(x) = value.take() {
                    out.insert(new_key.to_owned(), x);
                }
            }
        } else {
            out.insert(k, v);
        }
    }
    if let Some(x) = value {
        out.insert(new_key.to_owned(), x);
    }
    *m = out;
}

// ------------------------------------------------------------------ transform

fn is_removed(src: &Value, prefs: &Value) -> bool {
    src["removed"] == true || prefs["sources"][src["id"].as_str().unwrap_or("")]["removed"] == true
}

/// Pure: the v3 documents for the v2 ones. See the module docs for the rules; numbers refer to the task's rule list.
pub fn transform(d: &Docs) -> Out {
    let mut report = Report::default();
    let mut inbox = d.inbox.clone();
    let res = Resolver::new(&inbox["workspaces"]);
    let prefs_in = d.prefs.clone().unwrap_or(Value::Null);

    // v2 projects -> resolved workspace (project id -> workspace).
    let project_ws: HashMap<String, Option<String>> = inbox["projects"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|p| {
            Some((
                p["id"].as_str()?.to_owned(),
                res.resolve_v(&p["workspaceId"]),
            ))
        })
        .collect();
    let item_ws = |it: &Value| {
        res.resolve_v(&it["workspaceId"]).or_else(|| {
            it["projectId"]
                .as_str()
                .and_then(|p| project_ws.get(p).cloned().flatten())
        })
    };

    // 2. Sources.
    let src_list: Vec<Value> = inbox["sources"].as_array().cloned().unwrap_or_default();
    let candidates: Vec<Option<String>> = src_list
        .iter()
        .map(|s| {
            let sid = s["id"].as_str().unwrap_or("");
            let p = &prefs_in["sources"][sid];
            // The owner's prefs win over the inbox entry (as `applySourcePrefs` does); the first one that resolves is used.
            [
                &p["workspaceId"],
                &p["defaultWorkspaceId"],
                &s["workspaceId"],
                &s["defaultWorkspaceId"],
            ]
            .into_iter()
            .find_map(|v| res.resolve_v(v))
        })
        .collect();
    let mut item_counts: HashMap<String, HashMap<String, usize>> = HashMap::new();
    for it in inbox["items"].as_array().into_iter().flatten() {
        if let (Some(sid), Some(w)) = (it["sourceId"].as_str(), item_ws(it)) {
            *item_counts
                .entry(sid.to_owned())
                .or_default()
                .entry(w)
                .or_default() += 1;
        }
    }
    let ws_order: Vec<String> = res.ws.iter().map(|(i, _)| i.clone()).collect();
    let mut assigned: Vec<Option<String>> = vec![];
    for (i, s) in src_list.iter().enumerate() {
        let mut a = candidates[i].clone();
        if a.is_none() && !is_removed(s, &prefs_in) {
            let account = s["account"]
                .as_str()
                .map(|x| x.trim().to_lowercase())
                .filter(|x| !x.is_empty());
            let twin = account.as_ref().and_then(|acc| {
                src_list
                    .iter()
                    .enumerate()
                    .find(|(j, o)| {
                        *j != i
                            && o["account"]
                                .as_str()
                                .is_some_and(|x| x.trim().to_lowercase() == *acc)
                            && candidates[*j].is_some()
                    })
                    .and_then(|(j, _)| candidates[j].clone())
            });
            a = twin.or_else(|| {
                let counts = item_counts.get(s["id"].as_str().unwrap_or(""))?;
                // Most items; a tie goes to the workspace listed first.
                ws_order
                    .iter()
                    .filter_map(|w| counts.get(w).map(|n| (*n, w)))
                    .fold(None::<(usize, &String)>, |best, c| match best {
                        Some(b) if b.0 >= c.0 => Some(b),
                        _ => Some(c),
                    })
                    .map(|(_, w)| w.clone())
            });
            if a.is_some() {
                report.sources_inferred += 1;
            }
        }
        assigned.push(a);
    }

    // 3. Items (after the workspaces are final, see below: removed-workspace cleanup never touches items).
    let source_ws: HashMap<String, Option<String>> = src_list
        .iter()
        .zip(&assigned)
        .filter_map(|(s, a)| Some((s["id"].as_str()?.to_owned(), a.clone())))
        .collect();
    for it in inbox["items"].as_array_mut().into_iter().flatten() {
        let Some(m) = it.as_object_mut() else {
            continue;
        };
        m.shift_remove("projectId");
        let old = m.get("workspaceId").cloned().unwrap_or(Value::Null);
        let from_source = m
            .get("sourceId")
            .and_then(Value::as_str)
            .and_then(|s| source_ws.get(s).cloned().flatten());
        match from_source.or_else(|| res.resolve_v(&old)) {
            Some(w) => {
                if old.as_str() != Some(w.as_str()) {
                    report.items_moved += 1;
                    m.insert("workspaceId".into(), json!(w));
                }
            }
            None => report.items_unresolved += 1,
        }
    }

    // 4. Buckets.
    let first_source_ws = |ids: &Value| {
        ids.as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .find_map(|sid| source_ws.get(sid).cloned().flatten())
    };
    let mut bucket_ws: HashMap<String, Option<String>> = HashMap::new();
    let buckets = d.buckets.clone().map(|mut doc| {
        let v = doc["version"].as_i64().unwrap_or(1).max(2);
        if let Some(o) = doc.as_object_mut() {
            o.insert("version".into(), json!(v));
        }
        for b in doc["buckets"].as_array_mut().into_iter().flatten() {
            let before = b.clone();
            let Some(m) = b.as_object_mut() else { continue };
            m.shift_remove("projectId");
            let ws = match m.get("workspaceId") {
                Some(Value::String(w)) => res
                    .resolve(w)
                    .or_else(|| first_source_ws(&before["sourceIds"])),
                _ => None,
            };
            if m.contains_key("workspaceId") {
                m.insert(
                    "workspaceId".into(),
                    ws.clone().map_or(Value::Null, Value::from),
                );
            }
            for st in m
                .get_mut("steps")
                .and_then(Value::as_array_mut)
                .into_iter()
                .flatten()
            {
                let Some(sm) = st.as_object_mut() else {
                    continue;
                };
                if !sm.contains_key("noteProjectId") {
                    continue;
                }
                let old = sm["noteProjectId"]
                    .as_str()
                    .filter(|p| !p.is_empty())
                    .map(str::to_owned);
                let nw = old
                    .and_then(|p| project_ws.get(&p).cloned().flatten())
                    .or_else(|| ws.clone());
                replace_key(
                    sm,
                    &["noteProjectId"],
                    "noteWorkspaceId",
                    nw.map(Value::from),
                );
            }
            if b != &before {
                report.buckets_changed += 1;
            }
            if let Some(id) = b["id"].as_str() {
                bucket_ws.insert(id.to_owned(), b["workspaceId"].as_str().map(str::to_owned));
            }
        }
        doc
    });

    // 5. Notes.
    let mut notes: Vec<(String, Value)> = vec![];
    for (name, doc) in &d.notes {
        let mut n = doc.clone();
        let id = n["id"]
            .as_str()
            .map(str::to_owned)
            .unwrap_or_else(|| name.trim_end_matches(".json").to_owned());
        if let Some(m) = n.as_object_mut() {
            let had_project = m.contains_key("projectId");
            let from_project = m
                .get("projectId")
                .and_then(Value::as_str)
                .and_then(|p| project_ws.get(p).cloned().flatten());
            let existing = m.get("workspaceId").and_then(|w| res.resolve_v(w));
            let from_bucket = || {
                m["bucketId"]
                    .as_str()
                    .and_then(|b| bucket_ws.get(b).cloned().flatten())
            };
            let ws = from_project.or(existing).or_else(from_bucket);
            if had_project || m.contains_key("workspaceId") || ws.is_some() {
                if ws.is_none() {
                    report.notes_unassigned.push(id);
                }
                replace_key(
                    m,
                    &["projectId"],
                    "workspaceId",
                    Some(ws.map_or(Value::Null, Value::from)),
                );
            }
        }
        if n != *doc {
            report.notes_moved += 1;
        }
        notes.push((name.clone(), n));
    }

    // `suggestedBuckets` entries lose any `projectId`.
    for e in inbox["suggestedBuckets"]
        .as_array_mut()
        .into_iter()
        .flatten()
    {
        if let Some(m) = e.as_object_mut() {
            m.shift_remove("projectId");
        }
    }

    // 6. Drop `projects`, then the workspaces nothing points at.
    if let Some(o) = inbox.as_object_mut() {
        o.shift_remove("projects");
    }
    let mut used: HashSet<String> = HashSet::new();
    for (s, a) in src_list.iter().zip(&assigned) {
        if !is_removed(s, &prefs_in) {
            used.extend(a.clone());
        }
    }
    used.extend(
        inbox["items"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|i| i["workspaceId"].as_str().map(str::to_owned)),
    );
    for b in buckets
        .iter()
        .flat_map(|b| b["buckets"].as_array().into_iter().flatten())
    {
        used.extend(b["workspaceId"].as_str().map(str::to_owned));
        used.extend(
            b["steps"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|s| s["noteWorkspaceId"].as_str().map(str::to_owned)),
        );
    }
    used.extend(
        notes
            .iter()
            .filter_map(|(_, n)| n["workspaceId"].as_str().map(str::to_owned)),
    );
    let before = inbox["workspaces"].as_array().map_or(0, Vec::len);
    let mut keep: Vec<Value> = inbox["workspaces"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|w| w["id"].as_str().is_some_and(|i| used.contains(i)))
        .cloned()
        .collect();
    if keep.is_empty() {
        // Never leave the file without a workspace to file mail under: keep the first by `order`.
        if let Some(first) = inbox["workspaces"]
            .as_array()
            .into_iter()
            .flatten()
            .enumerate()
            .min_by_key(|(i, w)| (w["order"].as_i64().unwrap_or(i64::MAX), *i))
            .map(|(_, w)| w.clone())
        {
            keep.push(first);
        }
    }
    report.workspaces_kept = keep.len();
    report.workspaces_removed = before - keep.len();
    let kept_ids: HashSet<String> = keep
        .iter()
        .filter_map(|w| w["id"].as_str().map(str::to_owned))
        .collect();
    inbox["workspaces"] = Value::Array(keep);

    // Sources: write the new field (`defaultWorkspaceId` -> `workspaceId`); a workspace that was dropped is never referenced.
    let mut final_ws: HashMap<String, Option<String>> = HashMap::new();
    for (s, a) in inbox["sources"]
        .as_array_mut()
        .into_iter()
        .flatten()
        .zip(&assigned)
    {
        let a = a.clone().filter(|w| kept_ids.contains(w));
        if let Some(m) = s.as_object_mut() {
            replace_key(
                m,
                &["defaultWorkspaceId"],
                "workspaceId",
                a.clone().map(Value::from),
            );
        }
        if let Some(id) = s["id"].as_str() {
            final_ws.insert(id.to_owned(), a.clone());
        }
        match a {
            Some(_) => report.sources_assigned += 1,
            None => report.sources_unassigned += 1,
        }
    }

    // scout-v6/scout-source-prefs.json: same rename, with a resolved value (the UI overlays it over the inbox entry).
    let prefs = d.prefs.clone().map(|mut doc| {
        if let Some(m) = doc["sources"].as_object_mut() {
            for (sid, p) in m.iter_mut() {
                let Some(pm) = p.as_object_mut() else {
                    continue;
                };
                if !pm.contains_key("defaultWorkspaceId") && !pm.contains_key("workspaceId") {
                    continue;
                }
                let v = match final_ws.get(sid) {
                    Some(w) => w.clone(),
                    None => ["workspaceId", "defaultWorkspaceId"]
                        .iter()
                        .find_map(|k| pm.get(*k).and_then(|x| res.resolve_v(x)))
                        .filter(|w| kept_ids.contains(w)),
                };
                // An unassigned source has no `workspaceId` key at all, never an empty string.
                replace_key(
                    pm,
                    &["defaultWorkspaceId"],
                    "workspaceId",
                    v.map(Value::from),
                );
            }
        }
        doc
    });

    // scout-v6/scout-sources.json: drop the `projects` lists, resolve workspace aliases in the `workspaces` lists.
    let sources = d.sources.clone().map(|mut doc| {
        fn walk(v: &mut Value, res: &Resolver) {
            match v {
                Value::Object(m) => {
                    for key in ["scope", "suggested"] {
                        if let Some(sm) = m.get_mut(key).and_then(Value::as_object_mut) {
                            sm.shift_remove("projects");
                            if let Some(list) =
                                sm.get_mut("workspaces").and_then(Value::as_array_mut)
                            {
                                let mut seen = HashSet::new();
                                let mapped: Vec<Value> = list
                                    .iter()
                                    .map(|w| {
                                        w.as_str()
                                            .map(|s| res.resolve(s).unwrap_or_else(|| s.to_owned()))
                                            .map_or_else(|| w.clone(), Value::from)
                                    })
                                    .filter(|w| {
                                        w.as_str().is_none_or(|s| seen.insert(s.to_owned()))
                                    })
                                    .collect();
                                *list = mapped;
                            }
                        }
                    }
                    m.values_mut().for_each(|x| walk(x, res));
                }
                Value::Array(a) => a.iter_mut().for_each(|x| walk(x, res)),
                _ => {}
            }
        }
        walk(&mut doc, &res);
        doc
    });

    // 7.
    inbox["version"] = json!(3);
    Out {
        inbox,
        buckets,
        prefs,
        sources,
        notes,
        report,
    }
}

// ------------------------------------------------------------------ files

fn read_json(root: &Path, name: &str) -> R<Option<Value>> {
    let p = root.join(name);
    match fs::read_to_string(&p) {
        Ok(t) => serde_json::from_str(&t).map(Some).map_err(|e| {
            fail(
                FAILED,
                format!("{name} is not valid JSON ({e}); nothing was changed"),
                &p,
            )
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(fail(
            FAILED,
            format!("cannot read {name}: {e}; nothing was changed"),
            &p,
        )),
    }
}

fn read_notes(root: &Path) -> R<Vec<(String, Value)>> {
    let d = root.join(NOTES_DIR);
    let rd = match fs::read_dir(&d) {
        Ok(r) => r,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(vec![]),
        Err(e) => {
            return Err(fail(
                FAILED,
                format!("cannot read {NOTES_DIR}: {e}; nothing was changed"),
                &d,
            ))
        }
    };
    let mut out = vec![];
    for e in rd {
        let p = e
            .map_err(|e| {
                fail(
                    FAILED,
                    format!("cannot list {NOTES_DIR}: {e}; nothing was changed"),
                    &d,
                )
            })?
            .path();
        if p.extension().and_then(|x| x.to_str()) != Some("json") {
            continue;
        }
        let name = p
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_owned();
        let t = fs::read_to_string(&p).map_err(|e| {
            fail(
                FAILED,
                format!("cannot read note {name}: {e}; nothing was changed"),
                &p,
            )
        })?;
        let v = serde_json::from_str(&t).map_err(|e| {
            fail(
                FAILED,
                format!("note {name} is not valid JSON ({e}); nothing was changed"),
                &p,
            )
        })?;
        out.push((name, v));
    }
    out.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(out)
}

/// Copies every file the migration will touch into a fresh `<root>/backups/inbox-workspaces-v3-<unix seconds>/`.
fn backup(root: &Path) -> R<PathBuf> {
    let secs = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs());
    let base = root.join("scout-v6").join("backups");
    let mut dir = base.join(format!("{BACKUP_PREFIX}{secs}"));
    let mut n = 1;
    while dir.exists() {
        dir = base.join(format!("{BACKUP_PREFIX}{secs}-{n}"));
        n += 1;
    }
    let result = (|| -> std::io::Result<()> {
        fs::create_dir_all(&dir)?;
        for name in [FILE_INBOX, FILE_BUCKETS, FILE_PREFS, FILE_SOURCES] {
            let src = root.join(name);
            if src.exists() {
                let len = fs::copy(
                    &src,
                    dir.join(Path::new(name).file_name().unwrap_or_default()),
                )?;
                if len != fs::metadata(&src)?.len() {
                    return Err(std::io::Error::other(format!(
                        "{name}: copied {len} bytes, source changed while copying"
                    )));
                }
            }
        }
        let notes = root.join(NOTES_DIR);
        if notes.is_dir() {
            let notes_dest = dir.join(Path::new(NOTES_DIR).file_name().unwrap_or_default());
            fs::create_dir_all(&notes_dest)?;
            for e in fs::read_dir(&notes)? {
                let p = e?.path();
                if p.is_file() {
                    fs::copy(&p, notes_dest.join(p.file_name().unwrap_or_default()))?;
                }
            }
        }
        Ok(())
    })();
    match result {
        Ok(()) => Ok(dir),
        Err(e) => {
            let _ = fs::remove_dir_all(&dir);
            Err(fail(
                BACKUP_FAILED,
                format!(
                    "could not back up the Scout files before migrating ({e}); nothing was changed"
                ),
                &dir,
            ))
        }
    }
}

fn write_doc(path: &Path, doc: &Value) -> R<()> {
    let bytes = serde_json::to_vec_pretty(doc).map_err(|e| fail(FAILED, e, path))?;
    #[cfg(unix)]
    let mode = fs::metadata(path)
        .ok()
        .map(|m| std::os::unix::fs::PermissionsExt::mode(&m.permissions()) & 0o777);
    crate::scout_auto::write_private_atomic(path, &bytes).map_err(|e| fail(FAILED, format!("write failed ({e}); files written so far are migrated, the inbox file is untouched so the next start retries"), path))?;
    #[cfg(unix)]
    if let Some(m) = mode.filter(|m| *m != 0o600) {
        fs::set_permissions(path, std::os::unix::fs::PermissionsExt::from_mode(m))
            .map_err(|e| fail(FAILED, format!("cannot restore file mode: {e}"), path))?;
    }
    Ok(())
}

fn log(event: &str, fields: Value) {
    let mut f = fields;
    f["event"] = json!(event);
    eprintln!("{f}");
}

/// Runs the migration under the inbox and notes locks. `Ok(None)` = nothing to do (file missing or already version 3).
fn run(root: &Path) -> R<Option<Report>> {
    let _inbox = crate::scout_auto::INBOX_LOCK
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    let _notes = crate::scout_notes::lock();
    let inbox_path = root.join(FILE_INBOX);
    let Some(inbox) = read_json(root, FILE_INBOX)? else {
        return Ok(None);
    };
    match inbox["version"].as_i64() {
        Some(3) => return Ok(None),
        Some(2) => {}
        _ => {
            return Err(fail(
                UNSUPPORTED,
                format!(
                    "{FILE_INBOX} has version {}, only 2 can be migrated to 3",
                    inbox["version"]
                ),
                &inbox_path,
            ))
        }
    }
    if !inbox.is_object() {
        return Err(fail(
            FAILED,
            format!("{FILE_INBOX} is not a JSON object; nothing was changed"),
            &inbox_path,
        ));
    }
    let docs = Docs {
        inbox,
        buckets: read_json(root, FILE_BUCKETS)?,
        prefs: read_json(root, FILE_PREFS)?,
        sources: read_json(root, FILE_SOURCES)?,
        notes: read_notes(root)?,
    };
    let out = transform(&docs);
    let dir = backup(root)?;
    // Everything else first, the inbox last: a crash in between leaves version 2 and the next start re-runs (transforms accept migrated input).
    for ((name, new), (_, old)) in out.notes.iter().zip(&docs.notes) {
        if new != old {
            write_doc(&root.join(NOTES_DIR).join(name), new)?;
        }
    }
    for (name, new, old) in [
        (FILE_BUCKETS, &out.buckets, &docs.buckets),
        (FILE_PREFS, &out.prefs, &docs.prefs),
        (FILE_SOURCES, &out.sources, &docs.sources),
    ] {
        if let (Some(n), true) = (new, new != old) {
            write_doc(&root.join(name), n)?;
        }
    }
    write_doc(&inbox_path, &out.inbox)?;
    let mut report = out.report;
    report.backup = Some(dir);
    Ok(Some(report))
}

/// The host-start entry point. Logs one structured event either way and returns the named error on failure.
pub fn migrate_inbox_workspaces(root: &Path) -> R<Option<Report>> {
    match run(root) {
        Ok(Some(r)) => {
            for id in &r.notes_unassigned {
                log(
                    "scout.migrate.note_unassigned",
                    json!({"level": "warn", "note": id, "reason": "no project, workspace or bucket workspace to take it from; workspaceId set to null"}),
                );
            }
            log(
                "scout.migrate.inbox_workspaces_v3",
                json!({"workspacesKept": r.workspaces_kept, "workspacesRemoved": r.workspaces_removed, "sourcesAssigned": r.sources_assigned, "sourcesInferred": r.sources_inferred,
                    "sourcesUnassigned": r.sources_unassigned, "itemsMoved": r.items_moved, "itemsUnresolved": r.items_unresolved, "notesMoved": r.notes_moved,
                    "notesUnassigned": r.notes_unassigned.len(), "bucketsChanged": r.buckets_changed, "backup": r.backup.as_ref().map(|b| b.display().to_string())}),
            );
            Ok(Some(r))
        }
        Ok(None) => Ok(None),
        Err(e) => {
            log(
                "scout.migrate.inbox_workspaces_v3_failed",
                json!({"error": e, "root": root.display().to_string()}),
            );
            Err(e)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const PERSONAL: &str = "b14c0000-0000-4000-8000-000000000001";
    const LIVECASE: &str = "50b40000-0000-4000-8000-000000000002";
    const LUCY: &str = "f40e0000-0000-4000-8000-000000000003";
    const JUICING: &str = "92040000-0000-4000-8000-000000000004";

    fn tmp() -> PathBuf {
        let d =
            std::env::temp_dir().join(format!("scout-migrate-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn item(id: &str, source: &str, ws: &str, project: &str) -> Value {
        json!({"id": id, "sourceId": source, "title": id, "workspaceId": ws, "projectId": project, "type": "email", "status": "new", "receivedAt": 5, "extra": "keep", "data": {"kind": "email"}})
    }
    fn inbox_v2() -> Value {
        json!({"version": 2, "generated": 1, "unknownTop": {"keep": true},
            "workspaces": [
                {"id": LIVECASE, "name": "LIVECASE", "color": "red", "order": 0, "collapsed": false},
                {"id": LUCY, "name": "LUCY", "order": 1},
                {"id": JUICING, "name": "AI JUICING", "order": 2},
                {"id": PERSONAL, "name": "Personal", "order": 3},
                {"id": "ws-rs", "name": "Recursive Solutions", "order": 4}],
            "projects": [
                {"id": "cd8b", "workspaceId": PERSONAL, "name": "PERSONAL AGENT HOME"},
                {"id": "a846", "workspaceId": LIVECASE, "name": "LC - Agent"}],
            "sources": [
                {"id": "svc-gmail", "kind": "gmail", "account": "denis@gmail.com", "label": "Gmail", "defaultWorkspaceId": "ws-personal", "custom": 1},
                {"id": "svc-lc1", "kind": "gmail", "account": "a@livecase.com", "label": "LC 1", "defaultWorkspaceId": LIVECASE},
                {"id": "svc-lc2", "kind": "gmail", "account": "b@livecase.com", "label": "LC 2", "defaultWorkspaceId": LIVECASE},
                {"id": "svc-rs1", "kind": "gmail", "account": "Denis@recursive-solutions.com", "label": "RS 1"},
                {"id": "svc-rs2", "kind": "gmail", "account": "info@recursive-solutions.com", "label": "RS 2"},
                {"id": "src-rs-legacy", "kind": "gmail", "account": "denis@recursive-solutions.com", "label": "RS legacy", "paused": true, "defaultWorkspaceId": "ws-rs"}],
            "items": [
                item("i-gmail", "svc-gmail", PERSONAL, "cd8b"),
                item("i-lc1", "svc-lc1", LIVECASE, "a846"),
                item("i-rs1", "svc-rs1", LIVECASE, "a846"),
                item("i-rs2", "svc-rs2", LIVECASE, "a846"),
                item("i-rs2b", "svc-rs2", LIVECASE, "a846")],
            "unreadable": [], "suggestedBuckets": [{"name": "N", "projectId": "a846", "matchedItemIds": []}]})
    }
    fn buckets_v1() -> Value {
        json!({"version": 1, "rulesLearned": [], "buckets": [
            {"id": "b1", "name": "Notes", "workspaceId": "ws-personal", "projectId": "cd8b", "sourceIds": ["svc-gmail"], "enabled": true,
             "steps": [{"id": "st1", "kind": "update_note", "label": "N", "noteProjectId": "cd8b", "noteTitle": "T"}, {"id": "st2", "kind": "archive", "label": "A"}]},
            {"id": "b2", "name": "Lost", "workspaceId": "ws-unknown", "sourceIds": ["svc-lc1"], "steps": [{"id": "s", "kind": "update_note", "noteProjectId": "ghost"}]},
            {"id": "b3", "name": "Global", "workspaceId": null, "sourceIds": [], "steps": []}]})
    }
    fn note_v2() -> Value {
        json!({"id": "note-b1-st1", "title": "T", "bucketId": "b1", "stepId": "st1", "projectId": "cd8b", "markdown": "x", "updatedAt": 1, "updatedBy": "u", "history": []})
    }
    fn prefs_v1() -> Value {
        json!({"version": 1, "sources": {"svc-gmail": {"paused": false, "defaultWorkspaceId": "ws-personal"}, "svc-rs1": {"paused": false}}})
    }
    fn sources_legacy() -> Value {
        json!({"version": 1, "generated": 1, "harnesses": [{"account": "a", "identities": [
            {"id": "x", "address": "denis@gmail.com", "scope": {"mode": "manual", "workspaces": ["ws-personal", PERSONAL], "projects": ["cd8b"]},
             "suggested": {"workspaces": ["ws-rs"], "projects": ["a846"], "reason": "r"}}]}]})
    }
    fn write(root: &Path, name: &str, v: &Value) {
        let p = root.join(name);
        fs::create_dir_all(p.parent().unwrap()).unwrap();
        fs::write(p, serde_json::to_string_pretty(v).unwrap()).unwrap();
    }
    fn read(root: &Path, name: &str) -> Value {
        serde_json::from_str(&fs::read_to_string(root.join(name)).unwrap()).unwrap()
    }
    fn fixture() -> PathBuf {
        let root = tmp();
        write(&root, FILE_INBOX, &inbox_v2());
        write(&root, FILE_BUCKETS, &buckets_v1());
        write(&root, FILE_PREFS, &prefs_v1());
        write(&root, FILE_SOURCES, &sources_legacy());
        write(&root, "scout-v6/scout-notes/note-b1-st1.json", &note_v2());
        root
    }
    fn snapshot(root: &Path) -> Vec<(String, Vec<u8>)> {
        let mut out = vec![];
        let mut stack = vec![root.to_path_buf()];
        while let Some(d) = stack.pop() {
            for e in fs::read_dir(&d).unwrap() {
                let p = e.unwrap().path();
                if p.is_dir() {
                    stack.push(p);
                } else {
                    out.push((
                        p.strip_prefix(root).unwrap().display().to_string(),
                        fs::read(&p).unwrap(),
                    ));
                }
            }
        }
        out.sort();
        out
    }
    fn contains_key(v: &Value, key: &str) -> bool {
        match v {
            Value::Object(m) => m.contains_key(key) || m.values().any(|x| contains_key(x, key)),
            Value::Array(a) => a.iter().any(|x| contains_key(x, key)),
            _ => false,
        }
    }
    fn src<'a>(inbox: &'a Value, id: &str) -> &'a Value {
        inbox["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == id)
            .unwrap()
    }
    fn it<'a>(inbox: &'a Value, id: &str) -> &'a Value {
        inbox["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == id)
            .unwrap()
    }

    #[test]
    fn migrates_the_real_shape_and_is_idempotent() {
        let root = fixture();
        let original = snapshot(&root);
        let r = migrate_inbox_workspaces(&root).unwrap().expect("ran");

        let inbox = read(&root, FILE_INBOX);
        assert_eq!(inbox["version"], 3);
        assert_eq!(
            inbox["unknownTop"],
            json!({"keep": true}),
            "unknown top-level fields survive"
        );
        assert_eq!(
            src(&inbox, "svc-gmail")["workspaceId"],
            PERSONAL,
            "alias ws-personal resolves by name"
        );
        assert_eq!(src(&inbox, "svc-gmail")["custom"], 1);
        assert_eq!(it(&inbox, "i-gmail")["workspaceId"], PERSONAL);
        assert_eq!(it(&inbox, "i-gmail")["extra"], "keep");
        assert_eq!(src(&inbox, "svc-lc1")["workspaceId"], LIVECASE);
        // The recursive source with a legacy twin (same address, other case) lands on ws-rs and its item moves there.
        assert_eq!(src(&inbox, "svc-rs1")["workspaceId"], "ws-rs");
        assert_eq!(it(&inbox, "i-rs1")["workspaceId"], "ws-rs");
        assert_eq!(src(&inbox, "src-rs-legacy")["workspaceId"], "ws-rs");
        // The other recursive source follows rule (b): where most of its items are.
        assert_eq!(src(&inbox, "svc-rs2")["workspaceId"], LIVECASE);
        assert_eq!(it(&inbox, "i-rs2")["workspaceId"], LIVECASE);
        let kept: Vec<&str> = inbox["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .map(|w| w["id"].as_str().unwrap())
            .collect();
        assert_eq!(
            kept,
            [LIVECASE, PERSONAL, "ws-rs"],
            "LUCY and AI JUICING are removed, order and fields kept"
        );
        assert_eq!(inbox["workspaces"][0]["color"], "red");

        let buckets = read(&root, FILE_BUCKETS);
        assert_eq!(buckets["version"], 2);
        assert_eq!(buckets["buckets"][0]["workspaceId"], PERSONAL);
        assert_eq!(
            buckets["buckets"][0]["steps"][0]["noteWorkspaceId"],
            PERSONAL
        );
        assert_eq!(buckets["buckets"][0]["steps"][0]["noteTitle"], "T");
        assert_eq!(
            buckets["buckets"][1]["workspaceId"], LIVECASE,
            "unresolved bucket workspace -> its first source's"
        );
        assert_eq!(
            buckets["buckets"][1]["steps"][0]["noteWorkspaceId"], LIVECASE,
            "unknown project -> the bucket's workspace"
        );
        assert_eq!(buckets["buckets"][2]["workspaceId"], Value::Null);
        assert_eq!(
            read(&root, "scout-v6/scout-notes/note-b1-st1.json")["workspaceId"],
            PERSONAL
        );
        let prefs = read(&root, FILE_PREFS);
        assert_eq!(prefs["sources"]["svc-gmail"]["workspaceId"], PERSONAL);
        assert_eq!(prefs["sources"]["svc-rs1"], json!({"paused": false}));
        let legacy = read(&root, FILE_SOURCES);
        assert_eq!(
            legacy["harnesses"][0]["identities"][0]["scope"],
            json!({"mode": "manual", "workspaces": [PERSONAL]})
        );
        assert_eq!(
            legacy["harnesses"][0]["identities"][0]["suggested"],
            json!({"workspaces": ["ws-rs"], "reason": "r"})
        );

        for name in [
            FILE_INBOX,
            FILE_BUCKETS,
            FILE_PREFS,
            FILE_SOURCES,
            "scout-v6/scout-notes/note-b1-st1.json",
        ] {
            let doc = read(&root, name);
            for key in [
                "projects",
                "projectId",
                "noteProjectId",
                "defaultWorkspaceId",
            ] {
                assert!(!contains_key(&doc, key), "{name} still has {key}");
            }
        }
        assert_eq!(
            (
                r.workspaces_kept,
                r.workspaces_removed,
                r.notes_moved,
                r.buckets_changed
            ),
            (3, 2, 1, 2)
        );
        assert_eq!(r.sources_inferred, 2);

        // Backup holds the originals byte for byte.
        let backup = r.backup.unwrap();
        assert!(
            backup.starts_with(root.join("scout-v6").join("backups"))
                && backup
                    .file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with(BACKUP_PREFIX)
        );
        let originals: Vec<_> = original
            .iter()
            .filter(|(n, _)| !n.starts_with("scout-v6/backups"))
            .collect();
        for (name, bytes) in originals {
            assert_eq!(
                &fs::read(backup.join(name.trim_start_matches("scout-v6/"))).unwrap(),
                bytes,
                "{name}"
            );
        }

        // Second run: nothing changes.
        let after = snapshot(&root);
        assert_eq!(migrate_inbox_workspaces(&root).unwrap(), None);
        assert_eq!(snapshot(&root), after);
    }

    #[test]
    fn a_corrupt_inbox_is_a_named_error_and_changes_nothing() {
        let root = fixture();
        fs::write(root.join(FILE_INBOX), "{ not json").unwrap();
        let before = snapshot(&root);
        let e = migrate_inbox_workspaces(&root).unwrap_err();
        assert!(
            e.starts_with("storage.inbox_migration_failed:")
                && e.contains("scout-v6/scout-inbox.json"),
            "{e}"
        );
        assert_eq!(snapshot(&root), before, "no file touched, no backup made");
        assert!(!root.join("scout-v6").join("backups").exists());
    }

    #[test]
    fn a_corrupt_note_aborts_before_any_write() {
        let root = fixture();
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-notes/note-b1-st1.json"),
            "nope",
        )
        .unwrap();
        let before = snapshot(&root);
        let e = migrate_inbox_workspaces(&root).unwrap_err();
        assert!(e.starts_with(FAILED), "{e}");
        assert_eq!(snapshot(&root), before);
    }

    #[test]
    fn missing_file_and_version_3_are_no_ops_and_other_versions_are_named_errors() {
        let root = tmp();
        assert_eq!(migrate_inbox_workspaces(&root).unwrap(), None);
        write(
            &root,
            FILE_INBOX,
            &json!({"version": 3, "workspaces": [], "sources": [], "items": []}),
        );
        assert_eq!(migrate_inbox_workspaces(&root).unwrap(), None);
        assert!(!root.join("scout-v6").join("backups").exists());
        write(&root, FILE_INBOX, &json!({"version": 1}));
        assert!(migrate_inbox_workspaces(&root)
            .unwrap_err()
            .starts_with("storage.inbox_version_unsupported:"));
        write(&root, FILE_INBOX, &json!({"workspaces": []}));
        assert!(migrate_inbox_workspaces(&root)
            .unwrap_err()
            .starts_with("storage.inbox_version_unsupported:"));
    }

    #[test]
    fn a_backup_failure_aborts_without_changes() {
        let root = fixture();
        // `backups` is a file, so the backup directory cannot be created.
        fs::write(root.join("scout-v6").join("backups"), "x").unwrap();
        let before = snapshot(&root);
        let e = migrate_inbox_workspaces(&root).unwrap_err();
        assert!(e.starts_with(BACKUP_FAILED), "{e}");
        assert_eq!(snapshot(&root), before);
    }

    #[test]
    fn a_rerun_after_a_crash_before_the_inbox_write_finishes_the_job() {
        // Simulates: notes, buckets, prefs and sources already migrated, inbox still v2.
        let root = fixture();
        let done = fixture();
        migrate_inbox_workspaces(&done).unwrap();
        for name in [
            FILE_BUCKETS,
            FILE_PREFS,
            FILE_SOURCES,
            "scout-v6/scout-notes/note-b1-st1.json",
        ] {
            fs::write(root.join(name), fs::read(done.join(name)).unwrap()).unwrap();
        }
        migrate_inbox_workspaces(&root).unwrap().expect("ran");
        for name in [
            FILE_INBOX,
            FILE_BUCKETS,
            FILE_PREFS,
            FILE_SOURCES,
            "scout-v6/scout-notes/note-b1-st1.json",
        ] {
            assert_eq!(read(&root, name), read(&done, name), "{name}");
        }
    }

    #[test]
    fn alias_resolution_and_unresolved_ids() {
        let ws = json!([{"id": "x1", "name": "LIVECASE"}, {"id": "x2", "name": "personal"}]);
        let r = Resolver::new(&ws);
        assert_eq!(r.resolve("x1").as_deref(), Some("x1"));
        assert_eq!(r.resolve("ws-lc").as_deref(), Some("x1"));
        assert_eq!(r.resolve("ws-personal").as_deref(), Some("x2"));
        assert_eq!(
            r.resolve("ws-rs"),
            None,
            "alias whose workspace does not exist"
        );
        assert_eq!(r.resolve("nope"), None);
        assert_eq!(r.resolve(""), None);
    }

    #[test]
    fn unresolved_items_stay_and_a_workspace_with_a_note_is_kept() {
        let mut inbox = inbox_v2();
        inbox["items"].as_array_mut().unwrap().push(item(
            "i-orphan",
            "ghost-source",
            "ws-ghost",
            "zzz",
        ));
        let mut note = note_v2();
        note["projectId"] = json!("a846");
        let out = transform(&Docs {
            inbox,
            buckets: None,
            prefs: None,
            sources: None,
            notes: vec![("note-b1-st1.json".into(), note)],
        });
        assert_eq!(it(&out.inbox, "i-orphan")["workspaceId"], "ws-ghost");
        assert_eq!(out.report.items_unresolved, 1);
        assert_eq!(out.notes[0].1["workspaceId"], LIVECASE);
        assert!(out.inbox["workspaces"]
            .as_array()
            .unwrap()
            .iter()
            .any(|w| w["id"] == LIVECASE));
    }

    #[test]
    fn a_note_with_no_project_and_no_bucket_gets_null_and_is_reported() {
        let note =
            json!({"id": "note-zz-s", "bucketId": "zz", "projectId": "ghost", "markdown": ""});
        let out = transform(&Docs {
            inbox: inbox_v2(),
            buckets: None,
            prefs: None,
            sources: None,
            notes: vec![("note-zz-s.json".into(), note)],
        });
        assert_eq!(out.notes[0].1["workspaceId"], Value::Null);
        assert_eq!(out.report.notes_unassigned, ["note-zz-s"]);
    }

    #[test]
    fn the_prefs_workspace_wins_over_the_inbox_entry() {
        let mut inbox = inbox_v2();
        inbox["sources"][1]["defaultWorkspaceId"] = json!(LIVECASE);
        let prefs = json!({"version": 1, "sources": {"svc-lc1": {"defaultWorkspaceId": PERSONAL}}});
        let out = transform(&Docs {
            inbox,
            buckets: None,
            prefs: Some(prefs),
            sources: None,
            notes: vec![],
        });
        assert_eq!(src(&out.inbox, "svc-lc1")["workspaceId"], PERSONAL);
        assert_eq!(it(&out.inbox, "i-lc1")["workspaceId"], PERSONAL);
        assert_eq!(
            out.prefs.unwrap()["sources"]["svc-lc1"],
            json!({"workspaceId": PERSONAL})
        );
    }

    #[test]
    fn an_unassigned_source_has_no_workspace_id_key_anywhere() {
        let mut inbox = inbox_v2();
        inbox["sources"].as_array_mut().unwrap().push(json!({"id": "svc-none", "kind": "gmail", "account": "nobody@example.com", "label": "None", "workspaceId": ""}));
        let prefs = json!({"version": 1, "sources": {"svc-none": {"workspaceId": "", "paused": false}, "svc-none2": {"defaultWorkspaceId": ""}}});
        let out = transform(&Docs {
            inbox,
            buckets: None,
            prefs: Some(prefs),
            sources: None,
            notes: vec![],
        });
        assert!(
            src(&out.inbox, "svc-none").get("workspaceId").is_none(),
            "{:?}",
            src(&out.inbox, "svc-none")
        );
        let prefs = out.prefs.unwrap();
        assert_eq!(prefs["sources"]["svc-none"], json!({"paused": false}));
        assert!(
            !contains_value(&prefs, ""),
            "no empty-string value may remain in prefs: {prefs}"
        );
        assert_eq!(out.report.sources_unassigned, 1);
    }
    fn contains_value(v: &Value, s: &str) -> bool {
        match v {
            Value::String(x) => x == s,
            Value::Array(a) => a.iter().any(|x| contains_value(x, s)),
            Value::Object(m) => m.values().any(|x| contains_value(x, s)),
            _ => false,
        }
    }
}
