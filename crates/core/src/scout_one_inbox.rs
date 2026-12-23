//! Product rule: a Scout bucket belongs to EXACTLY ONE source inbox. Never mail from another account in a bucket, never a
//! bucket with several accounts. (`sourceIds` stays a list in the file; length 0 = unbound draft/suggested bucket, which
//! matches nothing and cannot be activated; length > 1 is never valid.)
//!
//! * [`validate_buckets_write`]: the loud write validator for `scout-v6/scout-buckets.json` (desktop, phone and satellite writes
//!   all reach it through `scout_files::file_write`). Named event `scout_buckets.write_rejected`.
//! * [`migrate_one_inbox`]: one-off migration at host start (idempotent, backs the touched files up first): narrows a bucket with
//!   several inboxes to the one that owns most of its items (`scout_buckets.narrowed_to_one_inbox`), then runs [`enforce`] work.
//! * [`enforce`]: the cleanup pass, also run by every sync: detaches everything attached to a bucket from another account
//!   (item owners of ANY status, foreign examples, open proposals/issues, stale activation `source_accounts`).
//! * [`multi_source_blocked`]: the guard the matching, classification and execute entry points call: a bucket with more than
//!   one source is logged as `scout_buckets.multi_source_ignored` (error) and treated as not matching.
//!
//! Nothing here deletes history: executed/handled proposals and issues stay, finished items keep their status.
use super::*;
use std::collections::{HashMap, HashSet};

pub const WRITE_REJECTED: &str = "scout_buckets.write_rejected";
pub const NARROWED: &str = "scout_buckets.narrowed_to_one_inbox";
pub const MULTI_IGNORED: &str = "scout_buckets.multi_source_ignored";
pub const MIGRATION_FAILED: &str = "scout_buckets.one_inbox_migration_failed";
const FILE_BUCKETS: &str = "scout-v6/scout-buckets.json";
const FILE_INBOX: &str = "scout-v6/scout-inbox.json";
const BACKUP_PREFIX: &str = "one-inbox-per-bucket-";
const AUTOMATION_FILES: [&str; 3] = ["activations.json", "proposals.json", "issues.json"];

/// `buckets[3].sourceIds: a bucket belongs to exactly one inbox (got 3)`
pub fn too_many_error(index: usize, n: usize) -> String {
    format!("buckets[{index}].sourceIds: a bucket belongs to exactly one inbox (got {n})")
}

fn ev(event: &str, fields: Value) {
    let mut f = fields;
    f["event"] = json!(event);
    crate::scout_log::event(&f);
}

fn source_ids_of(b: &Value) -> Vec<String> {
    b["sourceIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|x| x.as_str().map(str::to_owned))
        .collect()
}

// ------------------------------------------------------------------ write validation

/// Pure part of the write validator. `prev` = the bucket file as stored now; `known` = ids of the inboxes in `scout-inbox.json`
/// (None when that list is not available). A source id the file does not know is only refused on a bucket whose `sourceIds` are
/// new or changed, so an old reference to a removed inbox never blocks saving something else.
pub fn validate_buckets_doc(
    doc: &Value,
    prev: Option<&Value>,
    known: Option<&HashSet<String>>,
) -> R<()> {
    let Some(buckets) = doc.get("buckets") else {
        return Ok(());
    };
    let arr = buckets.as_array().ok_or("buckets: must be an array")?;
    for (i, b) in arr.iter().enumerate() {
        let id = b["id"].as_str().unwrap_or("");
        match b.get("sourceIds") {
            None | Some(Value::Null) => {}
            Some(Value::Array(a)) if a.iter().all(Value::is_string) => {}
            Some(_) => {
                return Err(format!(
                    "buckets[{i}].sourceIds: must be an array of inbox ids"
                ))
            }
        }
        // "Only after marked as read": a boolean (absent = off). Anything else would make every bucket unreadable later.
        if !matches!(b.get("onlyAfterRead"), None | Some(Value::Bool(_))) {
            return Err(format!("buckets[{i}].onlyAfterRead: must be true or false"));
        }
        let ids = source_ids_of(b);
        let fail = |msg: String| -> R<()> {
            ev(
                WRITE_REJECTED,
                json!({"level": "error", "bucket": id, "bucket_name": b["name"], "sourceIds": ids.len(), "index": i, "error": msg}),
            );
            Err(msg)
        };
        if ids.len() > 1 {
            return fail(too_many_error(i, ids.len()));
        }
        if ids.is_empty() && b["enabled"] == true && b["suggested"] != true {
            return fail(format!(
                "buckets[{i}].sourceIds: an enabled bucket belongs to exactly one inbox (got 0)"
            ));
        }
        if let (Some(known), Some(sid)) = (known, ids.first()) {
            let before = prev
                .and_then(|p| p["buckets"].as_array())
                .and_then(|a| a.iter().find(|x| x["id"].as_str() == Some(id)))
                .map(source_ids_of);
            if before.as_deref() != Some(ids.as_slice()) && !known.contains(sid) {
                return fail(format!(
                    "buckets[{i}].sourceIds[0]: {sid:?} is not an inbox in scout-inbox.json"
                ));
            }
        }
    }
    Ok(())
}

/// Called by `scout_files::file_write` for `scout-buckets.json`. Invalid JSON is left to the writer's own error.
pub fn validate_buckets_write(root: &Path, content: &str) -> R<()> {
    let Ok(doc) = serde_json::from_str::<Value>(content) else {
        return Ok(());
    };
    let prev = read_file_value(root, FILE_BUCKETS).ok().flatten();
    let known: Option<HashSet<String>> = read_file_value(root, FILE_INBOX)
        .ok()
        .flatten()
        .and_then(|v| {
            v["sources"].as_array().map(|a| {
                a.iter()
                    .filter_map(|s| s["id"].as_str().map(str::to_owned))
                    .collect()
            })
        })
        .filter(|s: &HashSet<String>| !s.is_empty());
    validate_buckets_doc(&doc, prev.as_ref(), known.as_ref())
}

// ------------------------------------------------------------------ guard

static SEEN: Mutex<Option<HashSet<String>>> = Mutex::new(None);

/// True when the bucket lists more than one source: logs `scout_buckets.multi_source_ignored` (once per bucket and site per
/// process, level error) and the caller must treat the bucket as not matching and act on nothing.
pub fn multi_source_blocked<S: AsRef<str>>(site: &str, bucket_id: &str, source_ids: &[S]) -> bool {
    if source_ids.len() <= 1 {
        return false;
    }
    let first = SEEN
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashSet::new)
        .insert(format!("{site}|{bucket_id}"));
    if first {
        ev(
            MULTI_IGNORED,
            json!({"level": "error", "site": site, "bucket": bucket_id, "sourceIds": source_ids.iter().map(|s| s.as_ref()).collect::<Vec<_>>(),
                "reason": "a bucket belongs to exactly one inbox; this bucket is treated as matching nothing until it is narrowed"}),
        );
    }
    true
}

// ------------------------------------------------------------------ the data a pass needs

struct Lookup {
    /// source id -> lowercased account
    account: HashMap<String, String>,
    /// item id -> source id
    item_source: HashMap<String, String>,
}

fn read_inbox(root: &Path) -> R<Value> {
    Ok(read_file_value(root, FILE_INBOX)?.unwrap_or_else(|| json!({"items": [], "sources": []})))
}

fn lookup_from(inbox: &Value) -> Lookup {
    let account = inbox["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|s| {
            Some((
                s["id"].as_str()?.to_owned(),
                s["account"].as_str().unwrap_or("").trim().to_lowercase(),
            ))
        })
        .collect();
    let item_source = inbox["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|i| {
            Some((
                i["id"].as_str()?.to_owned(),
                i["sourceId"].as_str()?.to_owned(),
            ))
        })
        .collect();
    Lookup {
        account,
        item_source,
    }
}

/// bucket id -> its single source id (buckets with 0 or several sources are not in the map).
fn single_sources(buckets: &[Value]) -> HashMap<String, String> {
    buckets
        .iter()
        .filter_map(|b| {
            let ids = source_ids_of(b);
            (ids.len() == 1).then(|| (b["id"].as_str().unwrap_or("").to_owned(), ids[0].clone()))
        })
        .collect()
}

// ------------------------------------------------------------------ pass 1: buckets file (narrow + examples)

#[derive(Debug, Clone, PartialEq)]
pub struct Narrowed {
    pub bucket_id: String,
    pub name: String,
    pub kept_source: String,
    pub kept_account: String,
    pub dropped_sources: Vec<String>,
    pub dropped_accounts: Vec<String>,
}

/// Narrows every bucket of `doc` that lists several sources to the one owning most of its items (tie: first listed).
pub fn narrow_buckets(doc: &mut Value, inbox: &Value) -> Vec<Narrowed> {
    let lk = lookup_from(inbox);
    let mut out = vec![];
    let Some(buckets) = doc["buckets"].as_array_mut() else {
        return out;
    };
    for b in buckets.iter_mut() {
        let ids = source_ids_of(b);
        if ids.len() < 2 {
            continue;
        }
        let bid = b["id"].as_str().unwrap_or("").to_owned();
        let count = |sid: &str| {
            inbox["items"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|i| {
                    i["ownerBucketId"].as_str() == Some(bid.as_str())
                        && i["sourceId"].as_str() == Some(sid)
                })
                .count()
        };
        let mut kept = ids[0].clone();
        let mut best = count(&kept);
        for sid in &ids[1..] {
            let n = count(sid);
            if n > best {
                best = n;
                kept = sid.clone();
            }
        }
        let dropped: Vec<String> = ids.iter().filter(|s| **s != kept).cloned().collect();
        let acct = |s: &String| lk.account.get(s).cloned().unwrap_or_default();
        out.push(Narrowed {
            bucket_id: bid,
            name: b["name"].as_str().unwrap_or("").to_owned(),
            kept_account: acct(&kept),
            dropped_accounts: dropped.iter().map(acct).collect(),
            kept_source: kept.clone(),
            dropped_sources: dropped,
        });
        b["sourceIds"] = json!([kept]);
    }
    out
}

/// The `examples.<key>` array of a bucket for in-place edits, WITHOUT inserting anything: `b["examples"][k]` on a `&mut Value` goes
/// through serde_json's `IndexMut`, which turns a `null` `examples` into an object holding `null` lists (that is how a bucket with
/// `"examples": null` became `{"positive": null, "negative": null}` and blanked the Scout window). `None` when absent, null or not an array.
fn examples_list_mut<'a>(b: &'a mut Value, key: &str) -> Option<&'a mut Vec<Value>> {
    b.get_mut("examples")
        .and_then(|e| e.get_mut(key))
        .and_then(Value::as_array_mut)
}

/// Repairs buckets damaged by the old `IndexMut` bug: an `examples` object whose `positive` and `negative` are both `null` and that
/// holds no archived snapshot goes back to `null` (its form before the damage); any other `null` `positive`/`negative` becomes `[]`
/// and a `null` `archived` is dropped. Well-formed examples are untouched. Returns how many buckets changed. Call it only where the
/// buckets file is being written anyway.
pub fn repair_null_examples(doc: &mut Value) -> usize {
    let Some(buckets) = doc.get_mut("buckets").and_then(Value::as_array_mut) else {
        return 0;
    };
    let mut fixed = 0;
    for b in buckets.iter_mut() {
        let Some(ex) = b.get_mut("examples") else {
            continue;
        };
        let Some(o) = ex.as_object_mut() else {
            continue;
        };
        let null = |o: &serde_json::Map<String, Value>, k: &str| o.get(k).is_some_and(Value::is_null);
        if !(null(o, "positive") || null(o, "negative") || null(o, "archived")) {
            continue;
        }
        let archived_empty = o
            .get("archived")
            .and_then(Value::as_array)
            .is_none_or(|a| a.is_empty());
        if null(o, "positive") && null(o, "negative") && archived_empty {
            *ex = Value::Null;
        } else {
            for k in ["positive", "negative"] {
                if null(o, k) {
                    o.insert(k.to_owned(), json!([]));
                }
            }
            if null(o, "archived") {
                o.remove("archived");
            }
        }
        fixed += 1;
    }
    fixed
}

fn id_of_entry(v: &Value) -> Option<&str> {
    v.as_str()
}

/// Removes examples that belong to another account than the bucket's single one. Returns how many were removed.
/// Positive/negative ids are judged by their item's `sourceId` (an id the inbox no longer holds by the `gmail:<account>:` prefix of
/// its id when it has one, else kept); `archived` snapshots by their own `account`.
pub fn strip_foreign_examples(doc: &mut Value, lk_inbox: &Value) -> usize {
    let lk = lookup_from(lk_inbox);
    let singles = single_sources(doc["buckets"].as_array().map(Vec::as_slice).unwrap_or(&[]));
    let mut removed = 0;
    let Some(buckets) = doc["buckets"].as_array_mut() else {
        return 0;
    };
    for b in buckets.iter_mut() {
        let Some(sid) = singles.get(b["id"].as_str().unwrap_or("")).cloned() else {
            // Unbound (suggested/draft) bucket: no inbox chosen yet, but its examples must still come from ONE inbox. Keep the
            // inbox that has most of them (tie: the first seen); the rest are in the backup.
            if source_ids_of(b).is_empty() {
                removed += keep_majority_inbox(b, &lk);
            }
            continue;
        };
        let acct = lk.account.get(&sid).cloned().unwrap_or_default();
        for k in ["positive", "negative"] {
            if let Some(a) = examples_list_mut(b, k) {
                let before = a.len();
                a.retain(|e| {
                    let Some(id) = id_of_entry(e) else {
                        return true;
                    };
                    match lk.item_source.get(id) {
                        Some(s) => *s == sid,
                        None => match id.strip_prefix("gmail:").and_then(|r| r.split(':').next()) {
                            Some(a) if !acct.is_empty() => a.trim().eq_ignore_ascii_case(&acct),
                            _ => true,
                        },
                    }
                });
                removed += before - a.len();
            }
        }
        if let Some(a) = examples_list_mut(b, "archived") {
            let before = a.len();
            a.retain(|e| match e["account"].as_str().map(str::trim) {
                Some(x) if !x.is_empty() && !acct.is_empty() => x.eq_ignore_ascii_case(&acct),
                _ => true,
            });
            removed += before - a.len();
        }
    }
    removed
}

/// Examples of an unbound bucket: keeps only those whose item is from the inbox holding most of them.
fn keep_majority_inbox(b: &mut Value, lk: &Lookup) -> usize {
    let mut order: Vec<&String> = vec![];
    let mut count: HashMap<&String, usize> = HashMap::new();
    for k in ["positive", "negative"] {
        for e in b["examples"][k].as_array().into_iter().flatten() {
            if let Some(s) = e.as_str().and_then(|id| lk.item_source.get(id)) {
                if !count.contains_key(s) {
                    order.push(s);
                }
                *count.entry(s).or_default() += 1;
            }
        }
    }
    if order.len() < 2 {
        return 0;
    }
    let mut keep = order[0];
    for s in &order[1..] {
        if count[s] > count[keep] {
            keep = s;
        }
    }
    let keep = keep.clone();
    let mut removed = 0;
    for k in ["positive", "negative"] {
        if let Some(a) = examples_list_mut(b, k) {
            let before = a.len();
            a.retain(|e| match e.as_str().and_then(|id| lk.item_source.get(id)) {
                Some(s) => *s == keep,
                None => true,
            });
            removed += before - a.len();
        }
    }
    removed
}

/// `suggestedBuckets` of the inbox file: each suggestion covers ONE inbox. Sets `account` to the inbox holding most of its
/// `matchedItemIds` (or keeps the one it names) and drops matched items of other inboxes. Returns the number of suggestions changed.
fn pass_suggestions(root: &Path, dry: bool) -> R<usize> {
    let _g = INBOX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut inbox) = read_file_value(root, FILE_INBOX)? else {
        return Ok(0);
    };
    let lk = lookup_from(&inbox);
    let mut changed = 0;
    if let Some(sugs) = inbox["suggestedBuckets"].as_array_mut() {
        for sg in sugs.iter_mut() {
            let matched: Vec<String> = sg["matchedItemIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|x| x.as_str().map(str::to_owned))
                .collect();
            let named = sg["account"].as_str().and_then(|a| {
                lk.account
                    .iter()
                    .find(|(id, acct)| id.as_str() == a || acct.eq_ignore_ascii_case(a.trim()))
                    .map(|(id, _)| id.clone())
            });
            let target = named.clone().or_else(|| {
                let mut order: Vec<&String> = vec![];
                let mut count: HashMap<&String, usize> = HashMap::new();
                for m in &matched {
                    if let Some(s) = lk.item_source.get(m) {
                        if !count.contains_key(s) {
                            order.push(s);
                        }
                        *count.entry(s).or_default() += 1;
                    }
                }
                let mut best = *order.first()?;
                for s in &order[1..] {
                    if count[s] > count[best] {
                        best = s;
                    }
                }
                Some(best.clone())
            });
            let Some(target) = target else {
                continue;
            };
            let kept: Vec<&String> = matched
                .iter()
                .filter(|m| lk.item_source.get(*m).is_none_or(|s| *s == target))
                .collect();
            let acct_value = lk
                .account
                .get(&target)
                .filter(|a| !a.is_empty())
                .cloned()
                .unwrap_or_else(|| target.clone());
            let needs_account = sg["account"].as_str().is_none_or(|a| a.trim().is_empty());
            if kept.len() == matched.len() && !needs_account {
                continue;
            }
            ev(
                "scout_buckets.suggestion_narrowed",
                json!({"level": "warn", "suggestion": sg["name"], "kept_account": acct_value, "matchedBefore": matched.len(), "matchedAfter": kept.len()}),
            );
            sg["matchedItemIds"] = json!(kept);
            if needs_account {
                sg["account"] = json!(acct_value);
            }
            changed += 1;
        }
    }
    if changed > 0 && !dry {
        validate_inbox(&inbox)?;
        write_json(&root.join(FILE_INBOX), &inbox)?;
    }
    Ok(changed)
}

// ------------------------------------------------------------------ the whole thing

#[derive(Debug, Clone, Default, PartialEq)]
pub struct Report {
    pub narrowed: Vec<Narrowed>,
    pub items_released: usize,
    pub examples_removed: usize,
    pub proposals_staled: usize,
    pub issues_staled: usize,
    pub activations_rewritten: usize,
    pub proposals_revision_moved: usize,
    pub suggestions_narrowed: usize,
    pub backup: Option<PathBuf>,
}
impl Report {
    pub fn is_empty(&self) -> bool {
        self.narrowed.is_empty()
            && self.items_released == 0
            && self.examples_removed == 0
            && self.proposals_staled == 0
            && self.issues_staled == 0
            && self.activations_rewritten == 0
            && self.proposals_revision_moved == 0
            && self.suggestions_narrowed == 0
    }
}

fn write_json(path: &Path, v: &Value) -> R<()> {
    write_private_atomic(
        path,
        &serde_json::to_vec_pretty(v).map_err(|e| e.to_string())?,
    )
}

/// Pass 1 (buckets file). `narrow` false = only the examples. Returns (narrowed, examples removed, new bucket values).
fn pass_buckets(root: &Path, narrow: bool, dry: bool) -> R<(Vec<Narrowed>, usize, Vec<Value>)> {
    let Some(mut doc) = read_file_value(root, FILE_BUCKETS)? else {
        return Ok((vec![], 0, vec![]));
    };
    let inbox = read_inbox(root)?;
    let narrowed = if narrow {
        narrow_buckets(&mut doc, &inbox)
    } else {
        vec![]
    };
    let examples = strip_foreign_examples(&mut doc, &inbox);
    // Only inside a write that happens anyway: this pass never rewrites the file just to heal null example lists.
    let repaired = repair_null_examples(&mut doc);
    if !dry && (!narrowed.is_empty() || examples > 0) {
        if repaired > 0 {
            ev("scout.buckets.null_examples_repaired", json!({"buckets": repaired}));
        }
        write_json(&root.join(FILE_BUCKETS), &doc)?;
    }
    let values = doc["buckets"].as_array().cloned().unwrap_or_default();
    Ok((narrowed, examples, values))
}

/// Pass 2 (inbox): clears the owner of every item whose owner bucket does not cover its source, ALL statuses; status untouched.
fn pass_items(root: &Path, buckets: &[Value], dry: bool) -> R<usize> {
    let _g = INBOX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let Some(mut inbox) = read_file_value(root, FILE_INBOX)? else {
        return Ok(0);
    };
    let Some(items) = inbox["items"].as_array_mut() else {
        return Ok(0);
    };
    let released = sync::release_out_of_scope_items(items, buckets);
    if !released.is_empty() && !dry {
        validate_inbox(&inbox)?;
        write_json(&root.join(FILE_INBOX), &inbox)?;
    }
    Ok(released.len())
}

/// Pass 3 (automation): stale open proposals/issues of another account, activation `source_accounts` of the bucket's one account.
/// `moved`: bucket id -> (old revision, new revision) of a bucket narrowed just now: its pending/approved proposals keep their approval.
fn pass_automation(
    root: &Path,
    buckets: &[Value],
    lk: &Lookup,
    moved: &HashMap<String, (String, String)>,
    dry: bool,
) -> R<(usize, usize, usize, usize)> {
    let _g = lock();
    let singles = single_sources(buckets);
    let mut acts: Vec<Activation> = read_vec(root, "activations.json")?;
    let mut props: Vec<Proposal> = read_vec(root, "proposals.json")?;
    let mut issues: Vec<Issue> = read_vec(root, "issues.json")?;
    let (mut p_st, mut i_st, mut a_rw, mut p_mv) = (0, 0, 0, 0);
    // Activations
    let mut acts_changed = false;
    for a in acts.iter_mut() {
        let Some(sid) = singles.get(&a.bucket_id) else {
            continue;
        };
        let acct = lk.account.get(sid).cloned().unwrap_or_default();
        if acct.is_empty() {
            continue;
        }
        // Only ever SHRINK the snapshot to the bucket's one account. A snapshot that does not contain it (the bucket was moved to
        // another inbox after activation) stays as it is: Automatic keeps holding that mail until the owner turns the mode off and on.
        let has = a
            .source_accounts
            .iter()
            .any(|x| x.trim().eq_ignore_ascii_case(&acct));
        if has && a.source_accounts.len() != 1 {
            a.source_accounts = vec![acct];
            a_rw += 1;
            acts_changed = true;
        }
        if let Some((old, new)) = moved.get(&a.bucket_id) {
            if a.revision == *old {
                a.revision = new.clone();
                acts_changed = true;
            }
        }
    }
    // Proposals
    let issue_source: HashMap<String, String> = issues
        .iter()
        .map(|i| (i.id.clone(), i.source_id.clone()))
        .collect();
    let mut stale_issue_ids: Vec<(String, String)> = vec![];
    for p in props.iter_mut() {
        if let Some((old, new)) = moved.get(&p.bucket_id) {
            if matches!(p.state, PropState::Pending | PropState::Approved) {
                let mut touched = false;
                if p.bucket_revision == *old {
                    p.bucket_revision = new.clone();
                    touched = true;
                }
                if p.approved_revision.as_deref() == Some(old.as_str()) {
                    p.approved_revision = Some(new.clone());
                    touched = true;
                }
                if touched {
                    p_mv += 1;
                }
            }
        }
        if !matches!(p.state, PropState::Pending | PropState::Approved)
            || p.item_id.starts_with(NOTE_ANCHOR)
        {
            continue;
        }
        let Some(sid) = singles.get(&p.bucket_id) else {
            continue;
        };
        let src = lk
            .item_source
            .get(&p.item_id)
            .or_else(|| issue_source.get(&p.issue_id));
        if src.is_some_and(|s| !s.is_empty() && s != sid) {
            p.state = PropState::Stale;
            p.held_reason = Some("This email is from another inbox than the bucket's; a bucket belongs to exactly one inbox".into());
            stale_issue_ids.push((p.issue_id.clone(), p.id.clone()));
            p_st += 1;
        }
    }
    // Issues
    for i in issues.iter_mut() {
        if !matches!(
            i.state,
            IssueState::Open | IssueState::Proposed | IssueState::Approved | IssueState::Snoozed
        ) {
            continue;
        }
        let Some(sid) = singles.get(&i.bucket_id) else {
            continue;
        };
        let linked = stale_issue_ids
            .iter()
            .any(|(iid, pid)| *iid == i.id && i.proposal_id.as_deref() == Some(pid.as_str()));
        if linked || (!i.source_id.is_empty() && i.source_id != *sid) {
            i.state = IssueState::Stale;
            i_st += 1;
        }
    }
    if !dry {
        if acts_changed {
            write_vec(root, "activations.json", &acts)?;
        }
        if p_st + p_mv > 0 {
            write_vec(root, "proposals.json", &props)?;
        }
        if i_st > 0 {
            write_vec(root, "issues.json", &issues)?;
        }
    }
    Ok((p_st, i_st, a_rw, p_mv))
}

fn revision_of(buckets: &[Value], id: &str) -> Option<String> {
    let v = buckets.iter().find(|b| b["id"].as_str() == Some(id))?;
    serde_json::from_value::<Bucket>(v.clone())
        .ok()
        .map(|b| revision_hash(&b))
}

fn run_passes(root: &Path, narrow: bool, items: bool, dry: bool) -> R<Report> {
    let mut rep = Report::default();
    // Old revisions of the buckets about to be narrowed, so their approvals survive (narrowing only removes scope).
    let before: Vec<Value> = if narrow {
        read_file_value(root, FILE_BUCKETS)?
            .and_then(|v| v["buckets"].as_array().cloned())
            .unwrap_or_default()
    } else {
        vec![]
    };
    let (narrowed, examples, buckets) = pass_buckets(root, narrow, dry)?;
    rep.examples_removed = examples;
    let mut moved = HashMap::new();
    for n in &narrowed {
        if let (Some(old), Some(new)) = (
            revision_of(&before, &n.bucket_id),
            revision_of(&buckets, &n.bucket_id),
        ) {
            moved.insert(n.bucket_id.clone(), (old, new));
        }
    }
    rep.narrowed = narrowed;
    // Under `dry`, the buckets were not written but `buckets` holds the narrowed values, so the later passes see the final state.
    if items {
        rep.items_released = pass_items(root, &buckets, dry)?;
        rep.suggestions_narrowed = pass_suggestions(root, dry)?;
    }
    let lk = lookup_from(&read_inbox(root)?);
    let (p, i, a, m) = pass_automation(root, &buckets, &lk, &moved, dry)?;
    rep.proposals_staled = p;
    rep.issues_staled = i;
    rep.activations_rewritten = a;
    rep.proposals_revision_moved = m;
    Ok(rep)
}

/// The recurring part (every sync): examples, open proposals/issues, activations of other accounts. Never narrows. Items are
/// released by the sync's own `release_out_of_scope` just before. Logs `scout_buckets.cleanup` when it changed anything.
pub fn enforce(root: &Path) -> R<Report> {
    let rep = run_passes(root, false, false, false)?;
    if !rep.is_empty() {
        log_report("scout_buckets.cleanup", &rep);
    }
    Ok(rep)
}

fn log_report(event: &str, r: &Report) {
    ev(
        event,
        json!({"examplesRemoved": r.examples_removed, "itemsReleased": r.items_released, "proposalsStaled": r.proposals_staled,
            "issuesStaled": r.issues_staled, "activationsRewritten": r.activations_rewritten, "approvalsKept": r.proposals_revision_moved, "suggestionsNarrowed": r.suggestions_narrowed,
            "backup": r.backup.as_ref().map(|b| b.display().to_string())}),
    );
}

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
    let res = (|| -> std::io::Result<()> {
        fs::create_dir_all(&dir)?;
        for name in [FILE_BUCKETS, FILE_INBOX] {
            let src = root.join(name);
            if src.exists() {
                fs::copy(
                    &src,
                    dir.join(Path::new(name).file_name().unwrap_or_default()),
                )?;
            }
        }
        for name in AUTOMATION_FILES {
            let src = self::dir(root).join(name);
            if src.exists() {
                fs::copy(&src, dir.join(name))?;
            }
        }
        Ok(())
    })();
    match res {
        Ok(()) => Ok(dir),
        Err(e) => {
            let _ = fs::remove_dir_all(&dir);
            Err(format!("storage.one_inbox_backup_failed: could not back up the Scout files ({e}); nothing was changed"))
        }
    }
}

/// Host-start migration. `Ok(None)` = nothing to do (idempotent; no backup is made then). Otherwise backs up, narrows, cleans, logs one
/// `scout_buckets.narrowed_to_one_inbox` event per narrowed bucket and a `scout_buckets.one_inbox_migration` summary.
pub fn migrate_one_inbox(root: &Path) -> R<Option<Report>> {
    let res = (|| -> R<Option<Report>> {
        let plan = run_passes(root, true, true, true)?;
        if plan.is_empty() {
            return Ok(None);
        }
        let dir = backup(root)?;
        let mut rep = run_passes(root, true, true, false)?;
        rep.backup = Some(dir);
        for n in &rep.narrowed {
            ev(
                NARROWED,
                json!({"level": "warn", "bucket": n.bucket_id, "bucket_name": n.name, "kept": n.kept_account, "kept_source": n.kept_source,
                    "dropped": n.dropped_accounts, "dropped_sources": n.dropped_sources,
                    "reason": "a bucket belongs to exactly one inbox; kept the inbox that owned most of its items"}),
            );
        }
        log_report("scout_buckets.one_inbox_migration", &rep);
        Ok(Some(rep))
    })();
    if let Err(e) = &res {
        ev(
            MIGRATION_FAILED,
            json!({"level": "error", "error": e, "root": root.display().to_string()}),
        );
    }
    res
}

#[cfg(test)]
#[path = "scout_one_inbox_tests.rs"]
mod tests;
