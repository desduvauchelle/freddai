//! Scout inflow without an agent: `scout_sync_now`.
//!
//! 1. **Incremental fetch** of every active Scout mail source (`scout-v6/scout-inbox.json` sources of kind gmail, id `svc-*`,
//!    not paused or removed), through `scout_mail::fetch_page` (GMAIL_FETCH_EMAILS via the ServiceConnector, read-only).
//!    The query is `in:inbox after:<last sync - 1h>`; the very first sync of a source uses `in:inbox newer_than:7d`.
//!    Cursors live in `<root>/scout-v6/scout-sync.json`: `{sourceId: {lastSyncedAt, lastError?}}`.
//! 2. **Upsert** into `scout-v6/scout-inbox.json` under the same lock `freddai_scout_write_inbox` takes: new items are appended (deduped by
//!    Gmail message and thread id). An existing item is only touched to refresh its `labels` from the fetched row; records are never deleted.
//!    **Reconcile** (per source, at most every 5 minutes, state in `scout-v6/scout-sync.json` as `lastReconciledAt`): the open items
//!    (`new` / `to_check` / `needs_review`) are compared with the full current INBOX (`in:inbox after:<oldest open item - 1 day>`). An open item
//!    whose message id and thread id are both absent was archived or deleted outside Scout: it gets `status: "handled"`, `archivedExternally: true`,
//!    `archivedExternallyAt`, INBOX dropped from `labels` and a timeline line, so it leaves the list and the count. Done / handled / ignored and every
//!    other status are never touched. Reconcile runs only on a complete fetch: an error, a page-capped fetch, or an empty result next to a non-empty
//!    incremental fetch changes nothing, logs `scout.sync.reconcile_skipped`, sets `lastError` and `syncState: "error"` on the source.
//! 3. **Match** each new email to its first bucket with `scout_match` (a port of the TS matcher; no LLM).
//! 4. **Propose / execute** for matched buckets that have an activation, with the same internals as
//!    `freddai_scout_propose` (`propose_inner`): Training waits for approval, Automatic runs through `auto_eligible`.
//!    Anything that needs an LLM (`draft_reply` text, `update_note` markdown, `use_skill`, unsupported kinds) is never run: the
//!    item is flagged `needsAgent` and logged (`scout.sync.needs_agent`); a `use_skill` step starts its thread by itself ONLY for genuinely new mail (fresh sync path, received at or after an Automatic activation, once per message: see `skill_auto_start_ok`); older mail is ignored for it, every other case gets the held proposal.
//!
//! Failures are loud: a failing source is reported in its own entry, logged as `scout.sync.source_failed`, marks the source
//! `syncState: "error"`, and never stops the other sources. A second concurrent call fails with `already_running`.
use super::*;
use std::sync::atomic::{AtomicBool, Ordering};

const STATE_FILE: &str = "scout-v6/scout-sync.json";
const OVERLAP_MS: i64 = 3_600_000;
const PAGE_SIZE: u64 = 100;
const MAX_PAGES: usize = 30;
/// Reconcile at most this often per source (the Scout pane polls every 2 minutes).
const RECONCILE_EVERY_MS: i64 = 300_000;
/// The reconcile window starts this long before the oldest open item (date headers vs Gmail's internal date).
const RECONCILE_PAD_MS: i64 = 86_400_000;
/// Item statuses the Scout list shows (`VISIBLE` in the UI's model.ts): the only ones reconcile may close.
const OPEN_STATUSES: [&str; 3] = ["new", "to_check", "needs_review"];

static RUNNING: AtomicBool = AtomicBool::new(false);
/// `RUNNING` is process-global: every test (in any module) that runs a sync holds this.
#[cfg(test)]
pub(crate) static TEST_SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());
struct RunGuard;
impl Drop for RunGuard {
    fn drop(&mut self) {
        RUNNING.store(false, Ordering::SeqCst);
    }
}

fn log(event: &str, mut fields: Value) {
    fields["event"] = json!(event);
    crate::scout_log::event(&fields);
}

/// Gmail query for one source: everything in the inbox since the last sync (minus a one-hour overlap, deduped later), or the last 7 days on the first sync.
pub fn cursor_query(last_synced_ms: Option<i64>) -> String {
    match last_synced_ms {
        Some(t) => format!("in:inbox after:{}", ((t - OVERLAP_MS) / 1000).max(0)),
        None => "in:inbox newer_than:7d".to_owned(),
    }
}

// ------------------------------------------------------------------ cursor file

fn read_state(root: &Path) -> R<Map<String, Value>> {
    match read_file_value(root, STATE_FILE)? {
        None => Ok(Map::new()),
        Some(Value::Object(o)) => Ok(o),
        Some(_) => Err(format!(
            "{}: expected a JSON object; left untouched",
            root.join(STATE_FILE).display()
        )),
    }
}
fn write_state(root: &Path, state: &Map<String, Value>) -> R<()> {
    write_private_atomic(
        &root.join(STATE_FILE),
        &serde_json::to_vec_pretty(state).map_err(|e| e.to_string())?,
    )
}
fn record_cursor(
    state: &mut Map<String, Value>,
    source: &str,
    synced_at: Option<i64>,
    error: Option<&str>,
) {
    let prev = state.get(source).and_then(|v| v["lastSyncedAt"].as_i64());
    let reconciled = state
        .get(source)
        .and_then(|v| v["lastReconciledAt"].as_i64());
    let mut e = json!({"lastSyncedAt": synced_at.or(prev)});
    if let Some(r) = reconciled {
        e["lastReconciledAt"] = json!(r);
    }
    if let Some(err) = error {
        e["lastError"] = json!(err);
    }
    state.insert(source.to_owned(), e);
}

// ------------------------------------------------------------------ sources + fetch

/// Gmail sources read through the services connector that are neither paused nor removed. Paused/removed is honoured
/// from the inbox file AND from the owner's `scout-v6/scout-source-prefs.json` (where the Pause switch is saved first): either
/// one stops the sync of that source.
fn eligible_sources(inbox: &Value, prefs: &Value) -> Vec<Value> {
    inbox["sources"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|s| s["kind"] == "gmail" && s["paused"] != true && s["removed"] != true)
        .filter(|s| {
            let pref = &prefs["sources"][s["id"].as_str().unwrap_or("")];
            pref["paused"] != true && pref["removed"] != true
        })
        .filter(|s| {
            s["id"].as_str().is_some_and(|i| i.starts_with("svc-"))
                && s["account"].as_str().is_some_and(|a| a.contains('@'))
        })
        .cloned()
        .collect()
}

/// True when the source records a connectors provider (written by the app, `"composio"`, `"imap"`, ...) other than the active one.
/// Such a source was saved under a provider the user switched away from: parked, an expected state and not an error. A source
/// with no recorded provider, or no known active provider, is never parked, so it fails as loudly as before when its account is not connected.
pub(crate) fn belongs_to_inactive_provider(source: &Value, active_provider: Option<&str>) -> bool {
    match (
        source["provider"]
            .as_str()
            .map(str::trim)
            .filter(|p| !p.is_empty()),
        active_provider.map(str::trim).filter(|p| !p.is_empty()),
    ) {
        (Some(recorded), Some(active)) => !recorded.eq_ignore_ascii_case(active),
        _ => false,
    }
}

/// Splits the sources a sync would read into those of the active provider (synced) and those of another provider (skipped, see
/// [`belongs_to_inactive_provider`]).
fn partition_by_provider(
    eligible: Vec<Value>,
    active_provider: Option<&str>,
) -> (Vec<Value>, Vec<Value>) {
    eligible
        .into_iter()
        .partition(|s| !belongs_to_inactive_provider(s, active_provider))
}

/// The sources one sync run reads: [`eligible_sources`] minus those that belong to an inactive provider.
#[cfg(test)]
fn active_sources(inbox: &Value, prefs: &Value, active_provider: Option<&str>) -> Vec<Value> {
    partition_by_provider(eligible_sources(inbox, prefs), active_provider).0
}

/// Every inbox message newer than the cursor, newest first, one row per message id. The `bool` is true when the page cap cut the list short.
fn fetch_rows(root: &Path, account: &str, query: &str) -> R<(Vec<Value>, bool)> {
    let mut rows: Vec<Value> = vec![];
    let mut seen = HashSet::new();
    let mut token: Option<String> = None;
    for page in 0..MAX_PAGES {
        let res = crate::scout_mail::fetch_page(
            root,
            account,
            Some(query),
            Some(PAGE_SIZE),
            token.as_deref(),
        )?;
        log(
            "scout.sync.fetch_page",
            json!({"account": account, "query": query, "page": page, "messages": res["messages"].as_array().map_or(0, Vec::len), "hasNextPage": res["nextPageToken"].as_str().is_some_and(|t| !t.is_empty()), "resultKeys": res.as_object().map(|o| o.keys().cloned().collect::<Vec<_>>())}),
        );
        for m in res["messages"].as_array().into_iter().flatten() {
            let Some(mut row) = crate::scout_mail::row_of(account, m) else {
                continue;
            };
            if !seen.insert(row["messageId"].as_str().unwrap_or_default().to_owned()) {
                continue;
            }
            row["labels"] = m["labelIds"].clone();
            row["from"] = crate::scout_mail::parse_addresses(row["from"].as_str().unwrap_or(""))
                .into_iter()
                .next()
                .unwrap_or(json!({"name": "", "email": ""}));
            rows.push(row);
        }
        match res["nextPageToken"].as_str().filter(|t| !t.is_empty()) {
            None => return Ok((rows, false)),
            Some(t) if token.as_deref() == Some(t) => {
                return Err(format!(
                    "Gmail paging for {account} repeated token {t} after {} pages",
                    page + 1
                ))
            }
            Some(t) => token = Some(t.to_owned()),
        }
    }
    Ok((rows, true))
}

// ------------------------------------------------------------------ upsert

/// Where new mail of `source` is filed: the workspace of its inbox. `prefs_workspace` (the owner's `scout-v6/scout-source-prefs.json`
/// `workspaceId`, saved before the inbox file) wins over the source's own `workspaceId`; either must name a workspace in the file.
/// Workspaces are Freddai's, mirrored into the file by the UI; Scout owns none. An inbox with no (or an unknown) workspace is NOT
/// guessed and a missing workspace never blocks a sync: its mail is filed as unassigned (`workspaceId: ""`, shown under "Unassigned")
/// and a `scout.sync.inbox_unassigned` warning is logged (once per source per sync).
fn place_for(inbox: &Value, source: &Value, prefs_workspace: Option<&str>) -> String {
    let empty = vec![];
    let workspaces = inbox["workspaces"].as_array().unwrap_or(&empty);
    let known = |w: &str| workspaces.iter().any(|x| x["id"] == w);
    if let Some(ws) = prefs_workspace
        .into_iter()
        .chain(source["workspaceId"].as_str())
        .find(|w| known(w))
    {
        return ws.to_owned();
    }
    log(
        "scout.sync.inbox_unassigned",
        json!({"level": "warn", "source": source["id"], "account": source["account"], "workspaceId": source["workspaceId"], "prefsWorkspaceId": prefs_workspace, "filedUnder": ""}),
    );
    String::new()
}

fn build_item(account: &str, source_id: &str, row: &Value, ws: &str, now: i64) -> Value {
    let msg = row["messageId"].as_str().unwrap_or("");
    let date = row["date"].as_i64().filter(|d| *d > 0).unwrap_or(now);
    let subject = row["subject"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("(No subject)");
    let mut it = json!({
        "id": format!("gmail:{account}:{msg}"),
        "sourceId": source_id,
        "externalId": msg,
        "externalThreadId": row["threadId"].as_str().unwrap_or(msg),
        "type": "email",
        "title": subject,
        "workspaceId": ws,
        "status": "new",
        "lane": "focus",
        "receivedAt": date,
        "followThrough": false,
        "pinned": false,
        "from": {"name": row["from"]["name"].as_str().filter(|n| !n.is_empty()).or_else(|| row["from"]["email"].as_str()).unwrap_or(""), "email": row["from"]["email"].as_str().unwrap_or("")},
        "data": {"kind": "email", "account": account, "thread": []},
    });
    // The row had no date: `receivedAt` is only the time Scout first saw the mail. Skill auto-start must not trust it.
    if row["date"].as_i64().is_none_or(|d| d <= 0) {
        it["receivedAtAssumed"] = json!(true);
    }
    if let Some(p) = row["snippet"]
        .as_str()
        .map(str::trim)
        .filter(|p| !p.is_empty())
    {
        it["preview"] = json!(p);
    }
    if let Some(l) = row["labels"].as_array().filter(|l| !l.is_empty()) {
        it["labels"] = json!(l);
    }
    it
}

#[derive(Debug, Clone)]
pub(crate) struct NewItem {
    pub item: Value,
    pub owner: Option<String>,
}

/// The Gmail message id of an item: `externalId`, else the tail of its id (`gmail:<account>:<message>`).
fn item_message_id(i: &Value) -> Option<String> {
    i["externalId"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| {
            i["id"]
                .as_str()
                .and_then(|id| id.rsplit(':').next())
                .filter(|s| !s.is_empty())
                .map(str::to_owned)
        })
}

/// Sets `labels` on existing items of `source_id` whose message is in `rows` (rows without a label list change nothing).
fn refresh_labels(inbox: &mut Value, source_id: &str, rows: &[Value]) {
    let by_msg: std::collections::HashMap<&str, &Value> = rows
        .iter()
        .filter(|r| r["labels"].is_array())
        .filter_map(|r| Some((r["messageId"].as_str()?, &r["labels"])))
        .collect();
    for i in inbox["items"]
        .as_array_mut()
        .into_iter()
        .flatten()
        .filter(|i| i["sourceId"] == source_id)
    {
        if let Some(l) = item_message_id(i).and_then(|m| by_msg.get(m.as_str()).copied()) {
            if i["labels"] != *l {
                i["labels"] = l.clone();
            }
        }
    }
}

/// THE ownership rule, shared by new mail (`merge_rows`) and mail already in the inbox (`rematch_existing`) so they cannot diverge:
/// the first enabled, accepted bucket that matches (`scout_match::matching_buckets`: scope via `bucket_covers_source`, priority then
/// file order, `examples.negative`) becomes `ownerBucketId`, the other matches become `alsoFits`. Writes only those two fields and
/// returns the owner id; an item no rule claims is left exactly as it was.
pub(crate) fn claim_item(item: &mut Value, buckets: &[Value], sources: &[Value]) -> Option<String> {
    let owners = crate::scout_match::matching_buckets(item, buckets, sources);
    let owner = owners.first().cloned()?;
    let b = buckets.iter().find(|b| b["id"] == owner.as_str())?;
    item["ownerBucketId"] = json!(b["id"]);
    if owners.len() > 1 {
        item["alsoFits"] = json!(&owners[1..]);
    } else if let Some(o) = item.as_object_mut() {
        o.remove("alsoFits"); // a stale list from an earlier owner; a fresh item never has one
    }
    Some(owner)
}

/// Does `it` already have an owner that still counts: the bucket exists and covers the item's inbox? (An owner that is gone is "unowned", like the classifier's `unowned`.)
fn has_valid_owner(it: &Value, buckets: &[Value]) -> bool {
    let Some(owner) = it["ownerBucketId"].as_str().filter(|o| !o.is_empty()) else {
        return false;
    };
    let Some(b) = buckets.iter().find(|b| b["id"] == owner) else {
        return false;
    };
    let ids: Vec<&str> = b["sourceIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    crate::scout_match::bucket_covers_source(&ids, it["sourceId"].as_str().unwrap_or(""))
}

/// Deterministic pass over mail that is already in the inbox: every still-open item (`RELEASABLE_STATUSES`) without a valid owner is
/// run through `claim_item`. Returns `(item id, bucket id)` per claim. Touches only `ownerBucketId` / `alsoFits` of claimed items:
/// not status, lane, pinned, tasks, timeline or the classifier stamp (a new item arrives as `new` / `focus` and keeps those; an existing
/// one keeps whatever it has). No I/O, no model.
pub(crate) fn rematch_items(
    items: &mut [Value],
    buckets: &[Value],
    sources: &[Value],
) -> Vec<(String, String)> {
    let mut claimed = vec![];
    for it in items.iter_mut() {
        if !RELEASABLE_STATUSES.contains(&it["status"].as_str().unwrap_or("new"))
            || has_valid_owner(it, buckets)
        {
            continue;
        }
        if let Some(owner) = claim_item(it, buckets, sources) {
            claimed.push((it["id"].as_str().unwrap_or("").to_owned(), owner));
        }
    }
    claimed
}

/// Start-of-pipeline pass: claims already-synced open mail for the rule buckets (see `rematch_items`). A dry run on a copy decides whether
/// anything changes; only then does it take `INBOX_LOCK` and redo the pass on the freshly re-read file (so a concurrent UI write is not lost
/// and a nothing-to-do sync never rewrites the file). Logs one `scout.sync.rematched_existing` event with counts per bucket id.
fn rematch_existing(root: &Path, buckets: &[Value]) -> R<Vec<(String, String)>> {
    let Some(inbox) = read_file_value(root, "scout-v6/scout-inbox.json")? else {
        return Ok(vec![]);
    };
    let sources = inbox["sources"].as_array().cloned().unwrap_or_default();
    let mut probe = inbox["items"].as_array().cloned().unwrap_or_default();
    if rematch_items(&mut probe, buckets, &sources).is_empty() {
        return Ok(vec![]);
    }
    let claimed = locked_inbox_update(root, |inbox| {
        let sources = inbox["sources"].as_array().cloned().unwrap_or_default();
        let Some(items) = inbox["items"].as_array_mut() else {
            return Ok(vec![]);
        };
        Ok(rematch_items(items, buckets, &sources))
    })?;
    if !claimed.is_empty() {
        let mut per: std::collections::BTreeMap<&str, u64> = Default::default();
        for (_, b) in &claimed {
            *per.entry(b).or_default() += 1;
        }
        log(
            "scout.sync.rematched_existing",
            json!({"count": claimed.len(), "perBucket": per}),
        );
    }
    Ok(claimed)
}

/// Shown on a bucket with no rules while no Scout model is set (it can only ever match through the model). Exact text: the UI keys a settings button on it.
pub(crate) const CLASSIFIER_OFF_WARNING: &str = "This bucket has no rules, so it needs a Scout model to recognise mail. None is set: open Settings › Scout › Scout model.";

/// Ids of the buckets that are on (activated, not paused, enabled, accepted) but have no rules: only the Scout model can ever put mail in them.
pub(crate) fn rule_less_active_buckets(
    buckets_file: Option<&Value>,
    acts: &[Activation],
) -> Vec<String> {
    buckets_file
        .and_then(|f| f["buckets"].as_array())
        .into_iter()
        .flatten()
        .filter(|b| {
            b["enabled"] == true
                && b["suggested"] != true
                && b["conditions"]["rules"]
                    .as_array()
                    .is_none_or(Vec::is_empty)
        })
        .filter_map(|b| b["id"].as_str())
        .filter(|id| acts.iter().any(|a| a.bucket_id == *id && !a.paused))
        .map(str::to_owned)
        .collect()
}

/// Adds the rows that are not in the inbox yet. A row is a duplicate when its message id or thread id is already known for
/// this source (as `externalId`, `externalThreadId`, or the tail of an item id). A row for the same message as an existing item
/// refreshes that item's `labels` and nothing else; items are otherwise only ever appended. Each new item is assigned its first
/// matching bucket. Stamps `lastSyncedAt` (file and source).
pub(crate) fn merge_rows(
    inbox: &mut Value,
    source_id: &str,
    account: &str,
    rows: &[Value],
    buckets: &[Value],
    prefs_workspace: Option<&str>,
    now: i64,
) -> R<Vec<NewItem>> {
    let source = inbox["sources"]
        .as_array()
        .and_then(|a| a.iter().find(|s| s["id"] == source_id))
        .cloned()
        .ok_or_else(|| format!("source {source_id} is not in scout-v6/scout-inbox.json"))?;
    refresh_labels(inbox, source_id, rows);
    let mut known: HashSet<String> = HashSet::new();
    for i in inbox["items"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|i| i["sourceId"] == source_id)
    {
        known.extend(
            ["externalId", "externalThreadId"]
                .iter()
                .filter_map(|k| i[*k].as_str())
                .map(str::to_owned),
        );
        if let Some(tail) = i["id"].as_str().and_then(|id| id.rsplit(':').next()) {
            known.insert(tail.to_owned());
        }
    }
    let mut fresh: Vec<&Value> = rows.iter().collect();
    fresh.sort_by_key(|r| std::cmp::Reverse(r["date"].as_i64().unwrap_or(0)));
    let mut added = vec![];
    let mut ws: Option<String> = None;
    for row in fresh {
        let (Some(msg), thread) = (
            row["messageId"].as_str(),
            row["threadId"].as_str().unwrap_or_default(),
        ) else {
            continue;
        };
        if known.contains(msg) || (!thread.is_empty() && known.contains(thread)) {
            continue;
        }
        known.insert(msg.to_owned());
        known.insert(thread.to_owned());
        let ws = ws
            .get_or_insert_with(|| place_for(inbox, &source, prefs_workspace))
            .clone();
        let mut item = build_item(account, source_id, row, &ws, now);
        let sources = inbox["sources"].as_array().cloned().unwrap_or_default();
        let owner = claim_item(&mut item, buckets, &sources);
        added.push(NewItem { item, owner });
    }
    let items = inbox["items"]
        .as_array_mut()
        .ok_or("scout-v6/scout-inbox.json: items is not an array")?;
    items.extend(added.iter().map(|n| n.item.clone()));
    inbox["lastSyncedAt"] = json!(now);
    if let Some(s) = inbox["sources"]
        .as_array_mut()
        .and_then(|a| a.iter_mut().find(|s| s["id"] == source_id))
    {
        s["lastSyncedAt"] = json!(now);
        s["syncState"] = json!("live");
        if let Some(o) = s.as_object_mut() {
            o.remove("lastError");
            o.remove("lastErrorAt");
        }
    }
    Ok(added)
}

// ------------------------------------------------------------------ reconcile

/// One open item the reconcile pass may close: its record id plus the Gmail ids that prove it is still in the inbox.
struct Candidate {
    item_id: String,
    ids: Vec<String>,
}

/// Open items of `source_id` with a known message id and receive date, and the oldest receive date among them.
fn reconcile_candidates(inbox: &Value, source_id: &str) -> (Vec<Candidate>, Option<i64>) {
    let mut out = vec![];
    let mut oldest: Option<i64> = None;
    for i in inbox["items"].as_array().into_iter().flatten().filter(|i| {
        i["sourceId"] == source_id
            && i["status"]
                .as_str()
                .is_some_and(|s| OPEN_STATUSES.contains(&s))
    }) {
        let (Some(item_id), Some(msg), Some(at)) = (
            i["id"].as_str(),
            item_message_id(i),
            i["receivedAt"].as_i64().filter(|a| *a > 0),
        ) else {
            continue;
        };
        let mut ids = vec![msg];
        ids.extend(
            i["externalThreadId"]
                .as_str()
                .filter(|t| !t.is_empty())
                .map(str::to_owned),
        );
        out.push(Candidate {
            item_id: item_id.to_owned(),
            ids,
        });
        oldest = Some(oldest.map_or(at, |o| o.min(at)));
    }
    (out, oldest)
}

fn reconcile_query(oldest_open_ms: i64) -> String {
    format!(
        "in:inbox after:{}",
        ((oldest_open_ms - RECONCILE_PAD_MS) / 1000).max(0)
    )
}

/// Closes every candidate that is still open and has none of its ids in `present`: the end state of Scout's own archive
/// (`status: "handled"`, a timeline line) plus `archivedExternally` / `archivedExternallyAt`, and INBOX removed from `labels`.
/// Returns how many items were closed.
fn close_archived(
    inbox: &mut Value,
    candidates: &[Candidate],
    present: &HashSet<String>,
    now: i64,
) -> usize {
    let gone: HashSet<&str> = candidates
        .iter()
        .filter(|c| !c.ids.iter().any(|id| present.contains(id)))
        .map(|c| c.item_id.as_str())
        .collect();
    let mut closed = 0;
    for it in inbox["items"].as_array_mut().into_iter().flatten() {
        if !it["id"].as_str().is_some_and(|id| gone.contains(id))
            || !it["status"]
                .as_str()
                .is_some_and(|s| OPEN_STATUSES.contains(&s))
        {
            continue;
        }
        let Some(o) = it.as_object_mut() else {
            continue;
        };
        o.insert("status".into(), json!("handled"));
        o.insert("archivedExternally".into(), json!(true));
        o.insert("archivedExternallyAt".into(), json!(now));
        if let Some(l) = o.get("labels").and_then(Value::as_array) {
            let kept: Vec<Value> = l.iter().filter(|x| *x != "INBOX").cloned().collect();
            o.insert("labels".into(), json!(kept));
        }
        push_timeline(
            o,
            now,
            "Archived outside Scout",
            Some("No longer in the Gmail inbox"),
        );
        closed += 1;
    }
    closed
}

enum Reconcile {
    /// Ran within the last 5 minutes, or no open item to check.
    Idle,
    Done {
        checked: usize,
        closed: usize,
    },
    /// Changed nothing; the reason is surfaced on the source.
    Skipped(String),
}

/// One source's reconcile pass. `incremental` is how many rows this run's regular fetch returned.
fn reconcile_source(
    root: &Path,
    sid: &str,
    account: &str,
    last_reconciled: Option<i64>,
    incremental: usize,
    now: i64,
) -> Reconcile {
    if last_reconciled.is_some_and(|t| now - t < RECONCILE_EVERY_MS) {
        return Reconcile::Idle;
    }
    let (candidates, oldest) = match read_file_value(root, "scout-v6/scout-inbox.json") {
        Ok(Some(inbox)) => reconcile_candidates(&inbox, sid),
        Ok(None) => return Reconcile::Skipped("scout-v6/scout-inbox.json is missing".into()),
        Err(e) => return Reconcile::Skipped(format!("scout-v6/scout-inbox.json unreadable: {e}")),
    };
    let Some(oldest) = oldest else {
        return Reconcile::Idle;
    };
    let query = reconcile_query(oldest);
    let (rows, capped) = match fetch_rows(root, account, &query) {
        Ok(r) => r,
        Err(e) => return Reconcile::Skipped(format!("INBOX fetch failed ({query}): {e}")),
    };
    if capped {
        return Reconcile::Skipped(format!(
            "INBOX fetch for {query:?} hit the {} message page cap; {} rows is not the full inbox",
            MAX_PAGES as u64 * PAGE_SIZE,
            rows.len()
        ));
    }
    if rows.is_empty() && incremental > 0 {
        return Reconcile::Skipped(format!("INBOX fetch for {query:?} returned no mail while this sync's incremental fetch returned {incremental}"));
    }
    let present: HashSet<String> = rows
        .iter()
        .flat_map(|r| {
            ["messageId", "threadId"]
                .into_iter()
                .filter_map(|k| r[k].as_str().map(str::to_owned))
        })
        .collect();
    match locked_inbox_update(root, |inbox| {
        Ok(close_archived(inbox, &candidates, &present, now))
    }) {
        Ok(closed) => Reconcile::Done {
            checked: candidates.len(),
            closed,
        },
        Err(e) => Reconcile::Skipped(format!("could not write scout-v6/scout-inbox.json: {e}")),
    }
}

/// Read-modify-write of scout-v6/scout-inbox.json under `INBOX_LOCK` (the lock `freddai_scout_write_inbox` and the item write-back take).
/// Marks `source_id` in the inbox file as failed: `syncState: "error"`, the full error text in `lastError` and when in `lastErrorAt`, so the
/// Overview card and the Sources row can show why mail is not arriving. The next good sync clears both (see `merge_rows`).
fn mark_source_error(root: &Path, source_id: &str, error: &str, at: i64) {
    let res = locked_inbox_update(root, |inbox| {
        if let Some(x) = inbox["sources"]
            .as_array_mut()
            .and_then(|a| a.iter_mut().find(|x| x["id"] == source_id))
        {
            let before = x["syncState"].clone();
            x["syncState"] = json!("error");
            x["lastError"] = json!(error);
            x["lastErrorAt"] = json!(at);
            log(
                "scout.sync.source_marked_error",
                json!({"source": source_id, "syncStateBefore": before, "syncStateAfter": "error", "error": error, "at": at}),
            );
        }
        Ok(())
    });
    if let Err(e2) = res {
        log(
            "scout.sync.state_mark_failed",
            json!({"source": source_id, "error": e2}),
        );
    }
}

fn locked_inbox_update<T>(root: &Path, f: impl FnOnce(&mut Value) -> R<T>) -> R<T> {
    let _g = INBOX_LOCK.lock().unwrap_or_else(|e| e.into_inner());
    let mut inbox = read_file_value(root, "scout-v6/scout-inbox.json")?.ok_or_else(|| {
        format!(
            "{}: missing",
            root.join("scout-v6/scout-inbox.json").display()
        )
    })?;
    let out = f(&mut inbox)?;
    validate_inbox(&inbox)?;
    write_private_atomic(
        &root.join("scout-v6/scout-inbox.json"),
        &serde_json::to_vec(&inbox).map_err(|e| e.to_string())?,
    )?;
    Ok(out)
}

/// After a successful "mark as read" in Gmail: drops `UNREAD` from `labels` of this account's items whose `externalId` is in
/// `message_ids`, under `INBOX_LOCK`, so a reload shows them read before the next sync refreshes the labels from Gmail. Touches
/// nothing else (INBOX stays: the archived-outside-Scout pass owns that). A missing inbox file changes nothing. Returns how many items changed.
pub(crate) fn mark_items_read(root: &Path, account: &str, message_ids: &[String]) -> R<usize> {
    unlabel_items(root, account, message_ids, &["UNREAD"])
}

/// After a successful archive in Gmail: drops `INBOX` (and, for "read and archive", `UNREAD`) from the stored items' labels,
/// same locking and matching as [`mark_items_read`].
pub(crate) fn mark_items_archived(root: &Path, account: &str, message_ids: &[String], also_read: bool) -> R<usize> {
    unlabel_items(root, account, message_ids, if also_read { &["INBOX", "UNREAD"] } else { &["INBOX"] })
}

fn unlabel_items(root: &Path, account: &str, message_ids: &[String], drop: &[&str]) -> R<usize> {
    if !root.join("scout-v6/scout-inbox.json").exists() {
        return Ok(0);
    }
    let account = account.to_lowercase();
    locked_inbox_update(root, |inbox| {
        let mut changed = 0;
        for i in inbox["items"].as_array_mut().into_iter().flatten() {
            let mine = i["data"]["account"]
                .as_str()
                .is_none_or(|a| a.eq_ignore_ascii_case(&account));
            let hit = mine
                && i["externalId"]
                    .as_str()
                    .is_some_and(|e| message_ids.iter().any(|m| m == e));
            if !hit {
                continue;
            }
            if let Some(l) = i["labels"].as_array_mut() {
                let n = l.len();
                l.retain(|x| !x.as_str().is_some_and(|s| drop.contains(&s)));
                if l.len() != n {
                    changed += 1;
                }
            }
        }
        Ok(changed)
    })
}

// ------------------------------------------------------------------ plan: bucket steps -> proposal actions, no LLM

#[derive(Debug, PartialEq)]
pub(crate) enum Plan {
    /// Nothing to propose (only log steps).
    Nothing,
    /// Actions for `propose`; `agent` is set when a step still needs the agent (`use_skill`: approving it starts a skill thread).
    Actions {
        actions: Vec<Value>,
        agent: Option<String>,
    },
    /// No proposal can be built without an LLM.
    NeedsAgent(String),
}

/// The placeholder the step editor puts in a new `draft_reply` step: not a real reply text.
pub(crate) const DRAFT_PLACEHOLDER: &str = "Skill, in my voice. Never sent without my OK.";

/// Every message id of the item's thread (as the manual run does), else its own message id.
fn thread_message_ids(item: &Value, ext: &str) -> Vec<String> {
    let mut ids: Vec<String> = item["data"]["thread"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|m| m["id"].as_str())
                .filter(|i| crate::scout_mail::is_hex_id(i))
                .map(str::to_owned)
                .collect()
        })
        .unwrap_or_default();
    if ids.is_empty() {
        ids.push(ext.to_owned());
    }
    ids
}

pub(crate) fn plan_actions(bucket: &Bucket, item: &Value, account: &str) -> Plan {
    let ext = item["externalId"].as_str().unwrap_or("");
    let ids = thread_message_ids(item, ext);
    let mut actions = vec![];
    let mut agent: Option<String> = None;
    for st in bucket.steps.iter().filter(|s| s.enabled != Some(false)) {
        let detail = st
            .detail
            .as_deref()
            .map(str::trim)
            .filter(|d| !d.is_empty());
        // read_thread, match_issue, snooze, notify, send and forward: planned by `steps::plan_args`.
        let prior_draft = actions
            .iter()
            .rev()
            .find(|a: &&Value| a["kind"] == "draft_reply")
            .and_then(|a| a["args"]["body"].as_str())
            .map(str::to_owned);
        if let Some(planned) = super::steps::plan_args(st, item, account, prior_draft.as_deref()) {
            match planned {
                Ok((args, true)) => actions.push(
                    json!({"step_id": st.id, "kind": st.kind, "account": account, "args": args}),
                ),
                Ok((args, false)) => {
                    actions.push(json!({"step_id": st.id, "kind": st.kind, "args": args}))
                }
                Err(why) => return Plan::NeedsAgent(why),
            }
            continue;
        }
        let (args, with_account) = match st.kind.as_str() {
            "log" => continue,
            "archive" | "delete" => (json!({"account": account, "message_ids": ids}), true),
            "unsubscribe" => (json!({"account": account, "message_id": ext}), true),
            "label" => match detail {
                Some(l) => (
                    json!({"account": account, "message_ids": ids, "label": l}),
                    true,
                ),
                None => {
                    return Plan::NeedsAgent(format!("step \"{}\" has no label name", st.label))
                }
            },
            "draft_reply" => {
                let Some(body) = detail.filter(|d| *d != DRAFT_PLACEHOLDER) else {
                    return Plan::NeedsAgent(format!("step \"{}\" has no reply text: write it in the step's detail, or the agent has to draft it", st.label));
                };
                let thread_id = item["externalThreadId"]
                    .as_str()
                    .map(str::trim)
                    .unwrap_or("");
                let to = item["from"]["email"]
                    .as_str()
                    .filter(|e| !e.is_empty())
                    .map(str::to_owned)
                    .or_else(|| {
                        item["data"]["thread"].as_array().and_then(|a| {
                            a.iter()
                                .filter_map(|m| m["from"]["email"].as_str())
                                .find(|e| !e.eq_ignore_ascii_case(account))
                                .map(str::to_owned)
                        })
                    });
                match (to, thread_id.is_empty()) {
                    (Some(to), false) => (
                        json!({"account": account, "thread_id": thread_id, "to": to, "body": body}),
                        true,
                    ),
                    _ => {
                        return Plan::NeedsAgent(format!(
                        "step \"{}\": this email has no sender address or thread id to reply to",
                        st.label
                    ))
                    }
                }
            }
            "create_task" => (
                json!({"title": item["title"].as_str().unwrap_or("")}),
                false,
            ),
            "feed" => (json!({}), false),
            // Host-run draft from a website form: only ids, never a recipient or text (`scout_form_draft.rs`).
            "form_draft" => {
                let skill = st.skill_name.as_deref().map(str::trim).filter(|s| !s.is_empty());
                let thread = item["externalThreadId"].as_str().map(str::trim).filter(|s| !s.is_empty());
                let msg = Some(ext.trim()).filter(|s| !s.is_empty());
                match (skill, thread, msg) {
                    (Some(skill), Some(thread), Some(msg)) => (
                        json!({"account": account, "thread_id": thread, "message_id": msg, "skill": skill}),
                        true,
                    ),
                    (None, _, _) => {
                        return Plan::NeedsAgent(format!("step \"{}\" has no form-draft skill chosen", st.label))
                    }
                    _ => {
                        return Plan::NeedsAgent(format!("step \"{}\": this email has no thread id or message id to read the form from", st.label))
                    }
                }
            }
            "use_skill" => {
                match st
                    .skill_name
                    .as_deref()
                    .map(str::trim)
                    .filter(|s| !s.is_empty())
                {
                    Some(skill) => {
                        agent.get_or_insert_with(|| format!("step \"{}\" runs skill {skill} in an agent thread after you approve", st.label));
                        (json!({"skill": skill}), false)
                    }
                    None => {
                        return Plan::NeedsAgent(format!(
                            "step \"{}\" has no skill chosen",
                            st.label
                        ))
                    }
                }
            }
            other => {
                return Plan::NeedsAgent(format!(
                    "step \"{}\" ({other}) needs the agent to write its content",
                    st.label
                ))
            }
        };
        actions.push(if with_account {
            json!({"step_id": st.id, "kind": st.kind, "account": account, "args": args})
        } else {
            json!({"step_id": st.id, "kind": st.kind, "args": args})
        });
    }
    if actions.is_empty() {
        Plan::Nothing
    } else {
        Plan::Actions { actions, agent }
    }
}

fn evidence_for(bucket: &Bucket, item: &Value) -> Value {
    let rules: Vec<String> = bucket
        .conditions
        .rules
        .iter()
        .map(|r| format!("{} {} {}", r.field, r.op, r.value))
        .collect();
    json!([{"source": "scout sync", "text": format!(
        "Matched \"{}\" by its rules ({} of: {}) without an agent. From {} <{}>, subject: {}",
        bucket.name, bucket.conditions.match_mode, rules.join("; "),
        item["from"]["name"].as_str().unwrap_or(""), item["from"]["email"].as_str().unwrap_or(""), item["title"].as_str().unwrap_or(""))}])
}

// ------------------------------------------------------------------ the run

#[derive(Debug, Default, Clone, Copy)]
pub struct SyncOptions {
    /// false: fetch, upsert and match only (no proposals, nothing executed).
    pub propose: bool,
}

#[derive(Default)]
struct Tally {
    matched: u64,
    proposed: u64,
    executed: u64,
    needs_agent: u64,
    errors: Vec<Value>,
}

fn flag_needs_agent(root: &Path, item_id: &str, why: &str) {
    if let Err(e) = patch_item(root, item_id, |it| {
        it.insert("needsAgent".into(), json!(why));
    }) {
        log(
            "scout.sync.flag_failed",
            json!({"item": item_id, "error": e}),
        );
    }
}

/// What `propose_for_item` did, for the backfill's counters.
#[derive(Debug, PartialEq, Eq)]
enum Disposition {
    Proposed,
    Executed,
    /// Nothing filed; the code is the named reason (also logged as `scout.sync.skipped` outside the backfill).
    Skipped(&'static str),
    Failed,
}

/// A proposal that keeps the bucket from being asked about this item again: any decided or running one, and a Pending one
/// of the current bucket revision. Stale ones (and Pending ones of an older revision) do not count.
fn blocks_new_proposal(p: &Proposal, bucket_id: &str, item_id: &str, revision: &str) -> bool {
    p.bucket_id == bucket_id
        && p.item_id == item_id
        && match p.state {
            PropState::Stale => false,
            PropState::Pending => p.bucket_revision == revision,
            _ => true,
        }
}

/// One new, matched item: the proposal (or the needs-agent flag) for its bucket.
fn handle_match(
    rt: &Runtime,
    root: &Path,
    n: &NewItem,
    buckets: &[Bucket],
    services: &mut Services,
    tally: &mut Tally,
) {
    let Some(bid) = n.owner.as_deref() else {
        return;
    };
    propose_for_item(rt, root, &n.item, bid, buckets, services, tally, false);
}

/// The one path from "this open item belongs to this bucket" to a proposal (Training: pending + held; Automatic: through
/// `auto_eligible`). `backlog` = the item did not arrive in this sync: an Automatic bucket then files a HELD proposal instead
/// of running (the activation is filed as Training and the held reason says why), and skips are counted by the caller, not logged one by one.
#[allow(clippy::too_many_arguments)]
fn propose_for_item(
    rt: &Runtime,
    root: &Path,
    item: &Value,
    bid: &str,
    buckets: &[Bucket],
    services: &mut Services,
    tally: &mut Tally,
    backlog: bool,
) -> Disposition {
    let item_id = item["id"].as_str().unwrap_or("");
    let skip = |mode: Option<ActMode>, code: &'static str, why: String| {
        if !backlog {
            log(
                "scout.sync.skipped",
                json!({"item": item_id, "bucket": bid, "mode": mode, "code": code, "reason": why}),
            );
        }
        Disposition::Skipped(code)
    };
    let Some(bucket) = buckets.iter().find(|b| b.id == bid) else {
        return skip(
            None,
            "bucket_missing",
            "the owner bucket no longer exists".into(),
        );
    };
    let act = match active_activation(root, bucket) {
        Ok(Some(a)) => a,
        Ok(None) => {
            let paused = activation_for(root, bid)
                .ok()
                .flatten()
                .is_some_and(|a| a.paused);
            return if paused {
                skip(None, "paused", "the bucket is paused".into())
            } else {
                skip(None, "no_activation", "the bucket is not on (Off)".into())
            };
        }
        Err(e) => {
            tally
                .errors
                .push(json!({"itemId": item_id, "bucketId": bid, "error": e}));
            return Disposition::Failed;
        }
    };
    let mode = Some(act.mode);
    let account = item["data"]["account"]
        .as_str()
        .unwrap_or("")
        .to_lowercase();
    let revision = revision_hash(bucket);
    match read_vec::<Proposal>(root, "proposals.json") {
        Ok(p)
            if p.iter()
                .any(|x| blocks_new_proposal(x, bid, item_id, &revision)) =>
        {
            return skip(
                mode,
                "already_proposed",
                "a live or decided proposal already exists".into(),
            )
        }
        Ok(_) => {}
        Err(e) => {
            tally
                .errors
                .push(json!({"itemId": item_id, "bucketId": bid, "error": e}));
            return Disposition::Failed;
        }
    }
    let needs_agent = |tally: &mut Tally, why: String| {
        let already = item["needsAgent"].as_str() == Some(why.as_str());
        if backlog && already {
            return;
        }
        log(
            "scout.sync.needs_agent",
            json!({"item": item_id, "bucket": bid, "mode": mode, "reason": why}),
        );
        flag_needs_agent(root, item_id, &why);
        tally.needs_agent += 1;
    };
    match services.has(&account) {
        Ok(true) => {}
        Ok(false) => {
            let why = format!("{account} is not connected through the services connector, so Freddai cannot change its mail itself");
            needs_agent(tally, why.clone());
            return skip(mode, "account_not_connected", why);
        }
        Err(e) => {
            tally
                .errors
                .push(json!({"itemId": item_id, "bucketId": bid, "error": e}));
            return Disposition::Failed;
        }
    }
    let (actions, agent) = match plan_actions(bucket, item, &account) {
        Plan::Nothing => {
            return skip(
                mode,
                "no_actionable_steps",
                "the bucket's steps only log: nothing to propose".into(),
            )
        }
        Plan::NeedsAgent(why) => {
            needs_agent(tally, why.clone());
            return skip(mode, "needs_agent", why);
        }
        Plan::Actions { actions, agent } => (actions, agent),
    };
    let ext = item["externalId"].as_str().unwrap_or("").to_owned();
    // `use_skill` steps: mail older than the activation is ignored, a message whose skill step already ran is never asked about
    // again, and only genuinely new mail of an Automatic bucket (fresh sync path) starts the skill without the owner.
    let (actions, agent, auto_skill) = {
        let mut actions = actions;
        let mut agent = agent;
        let mut auto_skill = false;
        if actions.iter().any(|a| a["kind"] == "use_skill") {
            let source = item["sourceId"].as_str().unwrap_or("");
            let received = (item["receivedAtAssumed"] != true)
                .then(|| item["receivedAt"].as_i64().filter(|r| *r > 0))
                .flatten();
            let mut dropped: Option<(&'static str, String)> = None;
            let mut kept: Vec<Value> = vec![];
            for a in actions.drain(..) {
                if a["kind"] != "use_skill" {
                    kept.push(a);
                    continue;
                }
                let step = a["step_id"].as_str().unwrap_or("");
                let marker = match crate::scout_auto::skill_marker(root, bid, source, &ext, step) {
                    Ok(m) => m,
                    Err(e) => {
                        tally.errors.push(json!({"itemId": item_id, "bucketId": bid, "error": e}));
                        return Disposition::Failed;
                    }
                };
                if received.is_some_and(|r| r < act.activated_at) {
                    dropped = Some((
                        "historical_for_skill",
                        format!("received before the bucket was turned on ({}): skill step \"{step}\" ignores it", act.activated_at),
                    ));
                } else if marker.as_deref().is_some_and(|m| m != crate::scout_auto::SKILL_CLAIMED) {
                    dropped = Some((
                        "skill_already_ran",
                        format!("skill step \"{step}\" already ran on this message (thread {})", marker.unwrap_or_default()),
                    ));
                } else {
                    kept.push(a);
                    continue;
                }
                if let Some((code, why)) = &dropped {
                    // Backfill counts its skips (one line per sync); the fresh path names each one.
                    if !backlog {
                        log(
                            "scout.sync.skipped",
                            json!({"item": item_id, "bucket": bid, "mode": mode, "code": code, "step": step, "reason": why}),
                        );
                    }
                }
            }
            actions = kept;
            if !actions.iter().any(|a| a["kind"] == "use_skill") {
                agent = None;
                if actions.is_empty() {
                    // Named per step above (fresh path) or counted by the backfill.
                    let code = dropped.map_or("historical_for_skill", |(code, _)| code);
                    return Disposition::Skipped(code);
                }
            } else {
                match crate::scout_auto::skill_auto_start_ok(bucket, &act, received) {
                    Ok(()) if !backlog => auto_skill = true,
                    held => {
                        let reason = match held {
                            Err(r) => r,
                            Ok(()) => "not_fresh_mail",
                        };
                        if !backlog {
                            log(
                                "scout.sync.skill_held",
                                json!({"item": item_id, "bucket": bid, "mode": mode, "reason": reason}),
                            );
                        }
                    }
                }
            }
        }
        (actions, agent, auto_skill)
    };
    let iref = ItemRef {
        item_id: item_id.to_owned(),
        source_id: item["sourceId"].as_str().unwrap_or("").to_owned(),
        external_id: ext.clone(),
        source_version: ext,
    };
    // Backlog mail never auto-runs: an Automatic bucket files it as a held (Training-style) proposal.
    let held_backlog = backlog && act.mode == ActMode::Automatic;
    let eff = if held_backlog {
        Activation {
            mode: ActMode::Training,
            ..act.clone()
        }
    } else {
        act.clone()
    };
    match crate::scout_auto::propose_inner_ex(
        rt,
        root,
        bucket,
        &eff,
        &iref,
        &Value::Array(actions),
        &evidence_for(bucket, item),
        None,
        None,
        auto_skill,
    ) {
        Ok(v) if v["quiet"] == true => skip(
            mode,
            "issue_closed",
            "the issue for this item was handled or dismissed".into(),
        ),
        Ok(v) if v["existing"] == true => {
            skip(mode, "already_proposed", "a proposal already exists".into())
        }
        Ok(v) => {
            if held_backlog {
                if let Some(pid) = v["proposal"]["id"].as_str() {
                    let _g = lock();
                    if let Ok(mut props) = read_vec::<Proposal>(root, "proposals.json") {
                        if let Some(p) = props
                            .iter_mut()
                            .find(|p| p.id == pid && p.state == PropState::Pending)
                        {
                            p.held_reason = Some(BACKLOG_HELD.into());
                            if let Err(e) = write_vec(root, "proposals.json", &props) {
                                log(
                                    "scout.sync.flag_failed",
                                    json!({"item": item_id, "error": e}),
                                );
                            }
                        }
                    }
                }
            }
            let executed = v["proposal"]["state"] == "executed";
            if executed {
                tally.executed += 1;
            } else {
                tally.proposed += 1;
            }
            log(
                "scout.sync.proposal",
                json!({"item": item_id, "bucket": bid, "mode": act.mode, "backlog": backlog, "state": v["proposal"]["state"], "held": if held_backlog { json!(BACKLOG_HELD) } else { v["proposal"]["held_reason"].clone() }}),
            );
            // An auto-started skill needs nobody: only a proposal that stayed pending still waits for the agent.
            let skill_running = auto_skill && v["proposal"]["state"] != "pending";
            if let Some(why) = agent.filter(|_| !skill_running) {
                needs_agent(tally, why);
            }
            if executed {
                Disposition::Executed
            } else {
                Disposition::Proposed
            }
        }
        Err(e) => {
            log(
                "scout.sync.propose_failed",
                json!({"item": item_id, "bucket": bid, "error": e}),
            );
            tally
                .errors
                .push(json!({"itemId": item_id, "bucketId": bid, "error": e}));
            Disposition::Failed
        }
    }
}

/// Mail the model just sorted goes through the same path as a rule match (open items only).
fn propose_assigned(
    rt: &Runtime,
    root: &Path,
    ids: &[String],
    buckets: &[Bucket],
    services: &mut Services,
    tally: &mut Tally,
) {
    if ids.is_empty() {
        return;
    }
    let inbox = match read_file_value(root, "scout-v6/scout-inbox.json") {
        Ok(Some(inbox)) => inbox,
        Ok(None) => return,
        Err(e) => {
            return tally
                .errors
                .push(json!({"error": format!("Reading the inbox after sorting: {e}")}))
        }
    };
    for id in ids {
        let Some(item) = inbox["items"]
            .as_array()
            .and_then(|a| a.iter().find(|i| i["id"] == id.as_str()))
        else {
            continue;
        };
        let Some(bid) = item["ownerBucketId"].as_str() else {
            continue;
        };
        if !OPEN_STATUSES.contains(&item["status"].as_str().unwrap_or("new")) {
            log(
                "scout.sync.skipped",
                json!({"item": id, "bucket": bid, "code": "not_open", "reason": format!("status is {}", item["status"])}),
            );
            continue;
        }
        propose_for_item(rt, root, item, bid, buckets, services, tally, false);
    }
}

const BACKLOG_HELD: &str = "Arrived before Automatic was on: waits for your approval";
/// Most proposals the backfill files in one sync (the rest follow on the next ones).
const BACKFILL_CAP: usize = 50;

/// Catch-up for open emails whose owner bucket is on (Training or Automatic, not paused) but that have no live proposal:
/// manual moves, mail owned before the bucket was turned on, proposals gone Stale after a bucket edit, the old backlog.
/// NEVER auto-executes (see `propose_for_item`, `backlog`). Idempotent: a filed proposal blocks the next pass.
fn backfill(
    rt: &Runtime,
    root: &Path,
    buckets: &[Bucket],
    services: &mut Services,
    tally: &mut Tally,
) {
    let inbox = match read_file_value(root, "scout-v6/scout-inbox.json") {
        Ok(Some(v)) => v,
        Ok(None) => return,
        Err(e) => {
            return tally
                .errors
                .push(json!({"error": format!("Backfill: {e}")}))
        }
    };
    let props = match read_vec::<Proposal>(root, "proposals.json") {
        Ok(p) => p,
        Err(e) => {
            return tally
                .errors
                .push(json!({"error": format!("Backfill: {e}")}))
        }
    };
    let acts = match read_vec::<Activation>(root, "activations.json") {
        Ok(a) => a,
        Err(e) => {
            return tally
                .errors
                .push(json!({"error": format!("Backfill: {e}")}))
        }
    };
    let (mut considered, mut proposed, mut held_automatic, mut failed, mut capped) =
        (0u64, 0u64, 0u64, 0u64, false);
    let mut skipped: std::collections::BTreeMap<&'static str, u64> = Default::default();
    let mut items: Vec<&Value> = inbox["items"]
        .as_array()
        .map(|a| a.iter().collect())
        .unwrap_or_default();
    items.sort_by_key(|i| std::cmp::Reverse(i["receivedAt"].as_i64().unwrap_or(0)));
    for item in items {
        if item["type"].as_str().is_some_and(|t| t != "email")
            || !OPEN_STATUSES.contains(&item["status"].as_str().unwrap_or("new"))
        {
            continue;
        }
        let Some(bid) = item["ownerBucketId"].as_str().filter(|b| !b.is_empty()) else {
            continue;
        };
        let Some(bucket) = buckets.iter().find(|b| b.id == bid) else {
            continue;
        };
        let Some(act) = acts.iter().find(|a| a.bucket_id == bid && !a.paused) else {
            continue;
        };
        if !crate::scout_match::bucket_covers_source(
            &bucket.source_ids,
            item["sourceId"].as_str().unwrap_or(""),
        ) {
            continue;
        }
        let item_id = item["id"].as_str().unwrap_or("");
        let rev = revision_hash(bucket);
        if props
            .iter()
            .any(|p| blocks_new_proposal(p, bid, item_id, &rev))
        {
            continue;
        }
        if proposed as usize >= BACKFILL_CAP {
            capped = true;
            break;
        }
        considered += 1;
        match propose_for_item(rt, root, item, bid, buckets, services, tally, true) {
            Disposition::Proposed => {
                proposed += 1;
                if act.mode == ActMode::Automatic {
                    held_automatic += 1;
                }
            }
            Disposition::Executed => proposed += 1, // cannot happen for backlog; counted so it is never silent
            Disposition::Skipped(code) => *skipped.entry(code).or_default() += 1,
            Disposition::Failed => failed += 1,
        }
    }
    log(
        "scout.sync.backfill",
        json!({"considered": considered, "proposed": proposed, "heldAutomatic": held_automatic, "skipped": skipped, "failed": failed, "capped": capped}),
    );
}

/// Full message body of one inbox email through `scout_mail::thread` (read-only; nothing is persisted on the item).
pub(super) fn fetch_body(root: &Path, item: &Value) -> R<crate::scout_classify::Fetched> {
    let account = item["data"]["account"].as_str().unwrap_or("");
    let ext = item["externalId"].as_str().unwrap_or("");
    let tid = item["externalThreadId"].as_str().filter(|t| !t.is_empty());
    let (thread_id, message_id) = match tid {
        Some(t) => (Some(t), None),
        None => (None, Some(ext)),
    };
    let t = crate::scout_mail::thread(root, account, thread_id, message_id)?;
    crate::scout_classify::fetched_from_messages(&t["messages"], ext).ok_or_else(|| {
        format!(
            "thread {} has no readable message text",
            t["thread_id"].as_str().unwrap_or("")
        )
    })
}

/// Model-sorts the unowned mail (see `scout_classify`). Reads the inbox, makes the HTTP calls with NO lock held, then writes
/// each result under `INBOX_LOCK`, re-checking inside the lock that the item is still unowned. Assignment only here: the ids it assigns
/// come back in `Report::assigned_ids`, and `run` feeds the open ones to the same proposal path a rule match gets.
pub(crate) fn classify_unsorted(
    root: &Path,
    bucket_values: &[Value],
    model: &str,
    ready: impl FnOnce() -> R<()>,
    fetch: impl FnMut(&Value) -> R<crate::scout_classify::Fetched>,
    decide: impl FnMut(&str, &crate::scout_classify::Setup) -> R<crate::openrouter::Decision>,
) -> R<crate::scout_classify::Report> {
    use crate::scout_classify as sc;
    let inbox = read_file_value(root, "scout-v6/scout-inbox.json")?.ok_or_else(|| {
        format!(
            "{}: missing; nothing to classify",
            root.join("scout-v6/scout-inbox.json").display()
        )
    })?;
    let items = inbox["items"].as_array().cloned().unwrap_or_default();
    let setup = sc::setup(model, bucket_values, &items);
    let (ids, leftover) = sc::pending(&items, bucket_values, &setup);
    if setup.candidates.is_empty() {
        return Ok(sc::Report::default());
    }
    if setup.too_many() {
        let e = format!(
            "Jev accepts at most 255 options; this inbox has {} buckets",
            setup.candidates.len()
        );
        log(
            "scout.classify.failed",
            json!({"model": model, "status": null, "error": e, "done": 0, "remaining": ids.len() + leftover}),
        );
        return Ok(sc::Report {
            remaining: ids.len() + leftover,
            error: Some(e),
            ..Default::default()
        });
    }
    // Before any Gmail call: a missing key must cost nothing.
    if let Err(e) = ready() {
        log(
            "scout.classify.failed",
            json!({"model": model, "status": null, "error": e, "done": 0, "remaining": ids.len() + leftover}),
        );
        return Ok(sc::Report {
            remaining: ids.len() + leftover,
            error: Some(e),
            ..Default::default()
        });
    }
    let todo: Vec<Value> = ids
        .iter()
        .filter_map(|id| items.iter().find(|i| i["id"] == id.as_str()).cloned())
        .collect();
    let mut decide = decide;
    Ok(sc::classify(
        &setup,
        todo,
        leftover,
        fetch,
        |state, source_id| decide(state, &setup.for_source(source_id)),
        |id, d, basis| {
            locked_inbox_update(root, |inbox| {
                let Some(it) = inbox["items"]
                    .as_array_mut()
                    .and_then(|a| a.iter_mut().find(|i| i["id"] == id))
                else {
                    return Ok(sc::Outcome::Skipped);
                };
                Ok(sc::apply(it, &setup, d, bucket_values, now_ms(), basis))
            })
        },
        {
            let began = std::time::Instant::now();
            move || began.elapsed()
        },
    ))
}

/// Statuses of items still awaiting action; only these are claimed by a bucket (`rematch_items`). Release (below) is NOT limited to them.
const RELEASABLE_STATUSES: [&str; 5] = ["new", "to_check", "needs_review", "waiting", "snoozed"];

/// A bucket belongs to exactly one inbox, so an item of ANY status (finished ones too; the status itself is never changed) loses its owner when the bucket does not cover its source. An item may only be owned by a bucket whose `sourceIds` list its source (`bucket_covers_source`: an unbound bucket covers nothing, an item with no `sourceId` is covered by no bucket). Clears the owner of every item whose existing
/// owner bucket is out of scope for its `sourceId`, and the fields that make it look sorted: `alsoFits`, `classifier` (its
/// `bucketsRev` stamp is what makes `scout_classify::pending` skip an item), and the classifier's `confidence` / `reasoning`.
/// Returns `(item id, source id, old bucket id)` per released item. A bucket that no longer exists is not this pass's business.
pub(crate) fn release_out_of_scope_items(
    items: &mut [Value],
    buckets: &[Value],
) -> Vec<(String, String, String)> {
    let mut released = vec![];
    for it in items.iter_mut() {
        let Some(owner) = it["ownerBucketId"]
            .as_str()
            .filter(|o| !o.is_empty())
            .map(str::to_owned)
        else {
            continue;
        };
        let Some(b) = buckets.iter().find(|b| b["id"] == owner.as_str()) else {
            continue;
        };
        let ids: Vec<&str> = b["sourceIds"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let sid = it["sourceId"].as_str().unwrap_or("").to_owned();
        if crate::scout_match::bucket_covers_source(&ids, &sid) {
            continue;
        }
        if let Some(o) = it.as_object_mut() {
            for k in [
                "ownerBucketId",
                "alsoFits",
                "classifier",
                "confidence",
                "reasoning",
            ] {
                o.remove(k);
            }
        }
        released.push((it["id"].as_str().unwrap_or("").to_owned(), sid, owner));
    }
    released
}

/// Start-of-sync release pass: persists the release under the inbox lock and logs one `scout.match.released_out_of_scope` event (the count, never one event per email).
fn release_out_of_scope(root: &Path, buckets: &[Value]) -> R<usize> {
    let released = locked_inbox_update(root, |inbox| {
        let Some(items) = inbox["items"].as_array_mut() else {
            return Ok(vec![]);
        };
        Ok(release_out_of_scope_items(items, buckets))
    })?;
    if !released.is_empty() {
        log(
            "scout.match.released_out_of_scope",
            json!({"count": released.len()}),
        );
    }
    Ok(released.len())
}

pub fn sync_now(rt: &Runtime) -> R<Value> {
    run(rt, SyncOptions { propose: true })
}

pub fn run(rt: &Runtime, opts: SyncOptions) -> R<Value> {
    if RUNNING.swap(true, Ordering::SeqCst) {
        return Err("already_running: a Scout sync is already in progress".into());
    }
    let _guard = RunGuard;
    let root = rt.root_dir();
    let started = now_ms();
    let inbox = read_file_value(&root, "scout-v6/scout-inbox.json")?.ok_or_else(|| {
        format!(
            "{}: missing; nothing to sync into",
            root.join("scout-v6/scout-inbox.json").display()
        )
    })?;
    let prefs = match read_file_value(&root, "scout-v6/scout-source-prefs.json") {
        Ok(v) => v.unwrap_or(Value::Null),
        Err(e) => {
            log("scout.sync.source_prefs_unreadable", json!({"error": e}));
            return Err(format!("scout-v6/scout-source-prefs.json is unreadable, so Scout cannot tell which sources you paused; nothing was synced: {e}"));
        }
    };
    let active_provider = match crate::connectors::provider(&root) {
        Ok(p) => Some(p),
        Err(e) => {
            // Not fatal here: without a known provider no source is parked, so each one still fails (loudly) on its own account.
            log(
                "scout.sync.provider_unreadable",
                json!({"level": "warn", "error": e}),
            );
            None
        }
    };
    let (sources, inactive) =
        partition_by_provider(eligible_sources(&inbox, &prefs), active_provider.as_deref());
    if !inactive.is_empty() {
        log(
            "scout.source_inactive_provider",
            json!({"activeProvider": active_provider, "count": inactive.len(), "sources": inactive.iter().map(|s| json!({"source": s["id"], "account": s["account"], "provider": s["provider"]})).collect::<Vec<_>>()}),
        );
    }
    let mut state = read_state(&root)?;
    let mut tally = Tally::default();
    let bucket_values: Vec<Value> = match read_file_value(&root, "scout-v6/scout-buckets.json") {
        Ok(v) => v
            .and_then(|v| v["buckets"].as_array().cloned())
            .unwrap_or_default(),
        Err(e) => {
            log("scout.sync.buckets_unreadable", json!({"error": e}));
            tally.errors.push(json!({"error": e}));
            vec![]
        }
    };
    if let Err(e) = release_out_of_scope(&root, &bucket_values) {
        log("scout.sync.release_failed", json!({"error": e}));
        tally
            .errors
            .push(json!({"error": format!("Releasing out-of-scope bucket owners: {e}")}));
    }
    // One inbox per bucket: examples, open proposals/issues and activation snapshots of another account go too (`scout_buckets.cleanup`).
    if let Err(e) = one_inbox::enforce(&root) {
        log("scout.sync.one_inbox_cleanup_failed", json!({"error": e}));
        tally.errors.push(json!({"error": format!("Detaching other accounts from buckets: {e}")}));
    }
    let typed_buckets = load_buckets(&root).unwrap_or_default();
    // A bucket with no email account matches nothing for action purposes: say so once per sync for every one that is on.
    match read_vec::<Activation>(&root, "activations.json") {
        Ok(acts) => {
            for b in typed_buckets.iter().filter(|b| b.source_ids.is_empty()) {
                if let Some(a) = acts.iter().find(|a| a.bucket_id == b.id && !a.paused) {
                    log(
                        "scout.match.bucket_unbound",
                        json!({"bucket": b.id, "bucket_name": b.name, "mode": a.mode}),
                    );
                }
            }
        }
        Err(e) => log("scout.match.activations_unreadable", json!({"error": e})),
    }
    let mut services = Services::new(&root);
    let mut out_sources = vec![];
    let mut fresh: Vec<NewItem> = vec![];
    for s in &sources {
        let sid = s["id"].as_str().unwrap_or("").to_owned();
        let account = s["account"].as_str().unwrap_or("").trim().to_lowercase();
        let last = state.get(&sid).and_then(|v| v["lastSyncedAt"].as_i64());
        let query = cursor_query(last);
        let t0 = std::time::Instant::now();
        let res = fetch_rows(&root, &account, &query).and_then(|(rows, capped)| {
            let fetched = rows.len();
            let prefs_ws = prefs["sources"][sid.as_str()]["workspaceId"].as_str();
            let added = locked_inbox_update(&root, |inbox| {
                merge_rows(
                    inbox,
                    &sid,
                    &account,
                    &rows,
                    &bucket_values,
                    prefs_ws,
                    started,
                )
            })?;
            Ok((fetched, added, capped))
        });
        match res {
            Ok((fetched, added, capped)) => {
                let capped_err = capped.then(|| format!("Gmail returned more than {} messages for {query:?}; older mail in that window was not fetched and the cursor was not advanced", MAX_PAGES as u64 * PAGE_SIZE));
                record_cursor(
                    &mut state,
                    &sid,
                    if capped { None } else { Some(started) },
                    capped_err.as_deref(),
                );
                log(
                    "scout.sync.source_done",
                    json!({"source": sid, "account": account, "query": query, "fetched": fetched, "newItems": added.len(), "ms": t0.elapsed().as_millis() as u64, "capped": capped}),
                );
                let mut e = json!({"sourceId": sid, "fetched": fetched, "newItems": added.len()});
                if let Some(err) = capped_err {
                    log(
                        "scout.sync.source_failed",
                        json!({"source": sid, "account": account, "error": err}),
                    );
                    mark_source_error(&root, &sid, &err, started);
                    e["error"] = json!(err);
                }
                let last_rec = state.get(&sid).and_then(|v| v["lastReconciledAt"].as_i64());
                match reconcile_source(&root, &sid, &account, last_rec, fetched, started) {
                    Reconcile::Idle => {}
                    Reconcile::Done { checked, closed } => {
                        if let Some(c) = state.get_mut(&sid).and_then(Value::as_object_mut) {
                            c.insert("lastReconciledAt".into(), json!(started));
                        }
                        log(
                            "scout.sync.reconcile",
                            json!({"source": sid, "account": account, "checked": checked, "removed": closed}),
                        );
                        if closed > 0 {
                            e["archivedExternally"] = json!(closed);
                        }
                    }
                    Reconcile::Skipped(why) => {
                        log(
                            "scout.sync.reconcile_skipped",
                            json!({"source": sid, "account": account, "reason": why, "fetched": fetched}),
                        );
                        let msg =
                            format!("Reconcile skipped, archived mail may still be listed: {why}");
                        let msg = match e["error"].as_str() {
                            Some(prev) => format!("{prev}; {msg}"),
                            None => msg,
                        };
                        if let Some(c) = state.get_mut(&sid).and_then(Value::as_object_mut) {
                            c.insert("lastError".into(), json!(msg));
                        }
                        mark_source_error(&root, &sid, &msg, started);
                        e["error"] = json!(msg);
                    }
                }
                out_sources.push(e);
                fresh.extend(added);
            }
            Err(err) => {
                log(
                    "scout.sync.source_failed",
                    json!({"source": sid, "account": account, "query": query, "error": err}),
                );
                record_cursor(&mut state, &sid, None, Some(&err));
                mark_source_error(&root, &sid, &err, started);
                out_sources
                    .push(json!({"sourceId": sid, "fetched": 0, "newItems": 0, "error": err}));
            }
        }
    }
    if let Err(e) = write_state(&root, &state) {
        log("scout.sync.cursor_write_failed", json!({"error": e}));
        tally.errors.push(json!({"error": e}));
    }
    // Mail already in Scout that no bucket owns yet (a bucket created or edited since it arrived): the same deterministic claim new mail gets.
    // Before the classifier and the backfill, so claimed mail is never sent to the model and gets its Baby monitor proposal below.
    let rematched = match rematch_existing(&root, &bucket_values) {
        Ok(c) => c.len() as u64,
        Err(e) => {
            log("scout.sync.rematch_failed", json!({"error": e}));
            tally
                .errors
                .push(json!({"error": format!("Matching mail already in Scout to buckets: {e}")}));
            0
        }
    };
    tally.matched = fresh.iter().filter(|n| n.owner.is_some()).count() as u64 + rematched;
    if opts.propose {
        if let Err(e) = mark_stale(&root, None, "") {
            tally.errors.push(json!({"error": e}));
        }
        // A skill start that died between its claim and its launch is completed first (once; the launch dedupes on the message).
        crate::scout_auto::resume_claimed_skills(rt);
        // Old soft failures and skill threads cut off by a restart (no network; the retries run on the host timer only).
        crate::scout_auto::unsub_soft::run_periodic(rt, "sync", false);
        for n in fresh.iter().filter(|n| n.owner.is_some()) {
            handle_match(rt, &root, n, &typed_buckets, &mut services, &mut tally);
        }
    }
    // After merge/propose, so a classifier failure never blocks normal sync.
    let classifier = match read_file_value(&root, "scout-v6/scout-buckets.json") {
        Ok(f) => crate::scout_classify::model_setting(f.as_ref()),
        Err(_) => None, // already reported as buckets_unreadable above
    }
    .map(|model| {
        let or = crate::openrouter::OpenRouter::new(&root);
        let report = classify_unsorted(
            &root,
            &bucket_values,
            &model,
            || {
                or.key().and_then(|k| {
                    k.map(|_| ())
                        .ok_or_else(|| crate::openrouter::MISSING_KEY.to_owned())
                })
            },
            |item| fetch_body(&root, item),
            |state, setup| {
                or.decide_choice(
                    &model,
                    state,
                    crate::scout_classify::INSTRUCTIONS,
                    &setup.criteria(),
                )
            },
        )
        .unwrap_or_else(|e| {
            log(
                "scout.classify.failed",
                json!({"model": model, "status": null, "error": e, "done": 0, "remaining": null}),
            );
            crate::scout_classify::Report {
                error: Some(e),
                ..Default::default()
            }
        });
        if let Some(e) = &report.error {
            tally
                .errors
                .push(json!({"error": format!("Bucket classifier: {e}")}));
        }
        // Mail the model just sorted goes through the same path as a rule match (open items only).
        if opts.propose {
            propose_assigned(
                rt,
                &root,
                &report.assigned_ids,
                &typed_buckets,
                &mut services,
                &mut tally,
            );
        }
        crate::scout_classify::report_json(&model, &report)
    });
    if classifier.is_none() {
        let acts = read_vec::<Activation>(&root, "activations.json").unwrap_or_default();
        let ids = rule_less_active_buckets(
            read_file_value(&root, "scout-v6/scout-buckets.json")
                .ok()
                .flatten()
                .as_ref(),
            &acts,
        );
        if !ids.is_empty() {
            log(
                "scout.sync.classifier_off_with_rule_less_buckets",
                json!({"level": "warn", "buckets": ids.len(), "bucketIds": ids}),
            );
        }
    }
    if opts.propose {
        // After classification, so mail sorted in this run already has its proposal and is not caught up twice.
        if let Err(e) = mark_stale(&root, None, "") {
            tally.errors.push(json!({"error": e}));
        }
        backfill(rt, &root, &typed_buckets, &mut services, &mut tally);
    }
    // "Only after marked as read": every parked run is looked up by id (mail outside this sync's window too) on every check.
    let after_read = opts
        .propose
        .then(|| super::after_read::revisit_all(rt, "sync"));
    for e in after_read
        .as_ref()
        .and_then(|v| v["errors"].as_array())
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        tally
            .errors
            .push(json!({"error": format!("Checking emails that wait to be read: {e}")}));
    }
    let mut out = json!({"syncedAt": started, "sources": out_sources, "matched": tally.matched, "rematched": rematched, "proposed": tally.proposed, "executed": tally.executed, "needsAgent": tally.needs_agent});
    if let Some(a) = after_read.filter(|a| a["checked"].as_u64().unwrap_or(0) > 0) {
        out["afterRead"] = a;
    }
    if let Some(c) = classifier {
        out["classifier"] = c;
    }
    if !tally.errors.is_empty() {
        out["errors"] = json!(tally.errors);
    }
    log(
        "scout.sync.done",
        json!({"sources": sources.len(), "newItems": fresh.len(), "matched": tally.matched, "rematched": rematched, "proposed": tally.proposed, "executed": tally.executed, "needsAgent": tally.needs_agent, "ms": (now_ms() - started)}),
    );
    Ok(out)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::scout_mail::test_support::{install, uninstall, MockConnector};
    use std::sync::{Arc, Mutex as StdMutex};

    /// `RUNNING` is process-global: tests that run a sync take turns.
    use super::TEST_SERIAL as SERIAL;

    fn tmp() -> PathBuf {
        let d = std::env::temp_dir().join(format!("scout-sync-{}", uuid::Uuid::new_v4().simple()));
        fs::create_dir_all(&d).unwrap();
        d
    }
    fn msg(id: &str, thread: &str, from: &str, subject: &str, ts: &str) -> Value {
        json!({"messageId": id, "threadId": thread, "sender": from, "subject": subject, "snippet": format!("snippet of {subject}"), "messageTimestamp": ts, "labelIds": ["INBOX", "UNREAD"]})
    }
    fn inbox_with(items: Value) -> Value {
        json!({"version": 3, "generated": 1, "lastSyncedAt": 1, "unreadable": [],
            "sources": [
                {"id": "svc-ca_0", "kind": "gmail", "account": "me@x.com", "label": "Gmail · me", "syncState": "live", "paused": false, "serviceId": "ca_0", "workspaceId": "w1"},
                {"id": "svc-ca_paused", "kind": "gmail", "account": "p@x.com", "label": "Paused", "syncState": "live", "paused": true},
                {"id": "svc-ca_gone", "kind": "gmail", "account": "g@x.com", "label": "Gone", "syncState": "live", "paused": false, "removed": true},
                {"id": "src-gmail-agent", "kind": "gmail", "account": "a@x.com", "label": "Agent mailbox", "syncState": "live", "paused": false},
                {"id": "src-cal", "kind": "calendar", "account": "c@x.com", "label": "Cal", "syncState": "live", "paused": false}],
            "workspaces": [{"id": "w1", "name": "Work"}], "items": items})
    }
    fn bucket(id: &str, prio: i64, from: &str, steps: Value) -> Value {
        json!({"id": id, "name": format!("Bucket {id}"), "code": "BB", "workspaceId": null, "enabled": true, "priority": prio, "trigger": "new_message", "sourceIds": ["svc-ca_0"],
            "conditions": {"match": "all", "rules": [{"id": "r1", "field": "from", "op": "is", "value": from}]}, "steps": steps, "stopIf": [], "followThrough": false})
    }
    fn activate(root: &Path, b: &Value, mode: ActMode) {
        let bk: Bucket = serde_json::from_value(b.clone()).unwrap();
        let mut acts: Vec<Activation> = read_vec(root, "activations.json").unwrap();
        acts.push(Activation {
            bucket_id: bk.id.clone(),
            revision: revision_hash(&bk),
            mode,
            enforcement: Enforcement::Enforced,
            paused: false,
            activated_at: 0,
            warnings: vec![],
            account: None,
            project: None,
            source_accounts: vec!["me@x.com".into()],
        });
        write_vec(root, "activations.json", &acts).unwrap();
    }
    fn setup(items: Value, buckets: Vec<Value>) -> (PathBuf, Runtime) {
        let root = tmp();
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-inbox.json"),
            inbox_with(items).to_string(),
        )
        .unwrap();
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-buckets.json"),
            json!({"version": 2, "buckets": buckets}).to_string(),
        )
        .unwrap();
        let rt = Runtime::open(root.clone()).unwrap();
        (root, rt)
    }
    fn mock(messages: Vec<Value>) -> Arc<MockConnector> {
        MockConnector::new(
            &["me@x.com"],
            Box::new(move |slug, _| match slug {
                "GMAIL_FETCH_EMAILS" => Ok(json!({"messages": messages.clone()})),
                _ => Ok(json!({})),
            }),
        )
    }
    fn queries(m: &MockConnector) -> Vec<String> {
        m.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.0 == "GMAIL_FETCH_EMAILS")
            .map(|c| c.2["query"].as_str().unwrap().to_owned())
            .collect()
    }
    fn items(root: &Path) -> Vec<Value> {
        read_file_value(root, "scout-v6/scout-inbox.json")
            .unwrap()
            .unwrap()["items"]
            .as_array()
            .unwrap()
            .clone()
    }
    fn proposals(root: &Path) -> Vec<Proposal> {
        read_vec(root, "proposals.json").unwrap()
    }
    const ARCHIVE: &str = r#"[{"id":"st1","kind":"archive","label":"Archive"}]"#;
    fn news(id: &str) -> Value {
        msg(
            id,
            id,
            "News <n@n.example>",
            "Weekly digest",
            "2026-11-22T10:00:00Z",
        )
    }

    #[test]
    fn cursor_query_is_an_hour_before_the_last_sync_and_seven_days_on_the_first() {
        assert_eq!(cursor_query(None), "in:inbox newer_than:7d");
        assert_eq!(
            cursor_query(Some(1_795_000_000_000)),
            "in:inbox after:1794996400"
        );
        assert_eq!(cursor_query(Some(1_000)), "in:inbox after:0");
    }

    #[test]
    fn only_services_gmail_sources_that_are_not_paused_or_removed_are_active() {
        let ids: Vec<String> = active_sources(&inbox_with(json!([])), &Value::Null, None)
            .iter()
            .map(|s| s["id"].as_str().unwrap().to_owned())
            .collect();
        assert_eq!(ids, vec!["svc-ca_0"]);
    }

    #[test]
    fn a_source_of_an_inactive_provider_is_skipped_and_the_others_still_sync() {
        let mut inbox = inbox_with(json!([]));
        inbox["sources"].as_array_mut().unwrap().push(json!({"id": "svc-ca_imap", "kind": "gmail", "account": "i@x.com", "label": "Imap", "syncState": "live", "paused": false, "serviceId": "ca_imap", "provider": "imap"}));
        inbox["sources"].as_array_mut().unwrap().push(json!({"id": "svc-ca_comp", "kind": "gmail", "account": "c@x.com", "label": "Comp", "syncState": "live", "paused": false, "serviceId": "ca_comp", "provider": "composio"}));
        let ids = |p: Option<&str>| -> Vec<String> {
            active_sources(&inbox, &Value::Null, p)
                .iter()
                .map(|s| s["id"].as_str().unwrap().to_owned())
                .collect()
        };
        // svc-ca_0 has no recorded provider: it is synced whichever provider is active.
        assert_eq!(ids(Some("imap")), vec!["svc-ca_0", "svc-ca_imap"]);
        assert_eq!(ids(Some("Composio")), vec!["svc-ca_0", "svc-ca_comp"]);
        assert_eq!(ids(Some("none")), vec!["svc-ca_0"]);
        // Unknown active provider: nothing is parked, every source behaves as before.
        assert_eq!(ids(None), vec!["svc-ca_0", "svc-ca_imap", "svc-ca_comp"]);
        let (active, parked) =
            partition_by_provider(eligible_sources(&inbox, &Value::Null), Some("imap"));
        assert_eq!((active.len(), parked.len()), (2, 1));
        assert_eq!(parked[0]["id"], "svc-ca_comp");
    }

    #[test]
    fn a_source_paused_in_the_source_prefs_is_not_synced_even_when_the_inbox_file_says_live() {
        let prefs = json!({"version": 1, "sources": {"svc-ca_0": {"paused": true}}});
        assert!(active_sources(&inbox_with(json!([])), &prefs, None).is_empty());
        let removed = json!({"sources": {"svc-ca_0": {"removed": true}}});
        assert!(active_sources(&inbox_with(json!([])), &removed, None).is_empty());
        let other = json!({"sources": {"svc-ca_paused": {"paused": false}}});
        assert_eq!(
            active_sources(&inbox_with(json!([])), &other, None).len(),
            1
        );
    }

    fn rows(ids: &[(&str, &str)]) -> Vec<Value> {
        ids.iter().map(|(m, t)| json!({"messageId": m, "threadId": t, "from": {"name": "N", "email": "n@n.example"}, "subject": format!("S {m}"), "snippet": "x", "date": 1_000_000 + m.len() as i64, "labels": ["INBOX"]})).collect()
    }
    #[test]
    fn merge_dedupes_by_message_and_thread_and_never_touches_existing_items() {
        let existing = json!([
            {"id": "gmail:me@x.com:aa", "sourceId": "svc-ca_0", "externalId": "aa", "title": "Old", "workspaceId": "w1", "type": "email", "status": "handled", "lane": "backlog", "receivedAt": 5, "pinned": true, "followThrough": false, "ownerBucketId": "b0", "tasks": [{"threadId": "t"}], "data": {"kind": "email", "account": "me@x.com", "thread": []}},
            {"id": "gmail:me@x.com:thr9", "sourceId": "svc-ca_0", "title": "Agent item keyed by thread", "workspaceId": "w1", "type": "email", "status": "waiting", "lane": "focus", "receivedAt": 6, "followThrough": false, "pinned": false, "data": {"kind": "email", "account": "me@x.com", "thread": []}}]);
        let mut inbox = inbox_with(existing);
        let mut before = inbox["items"].clone();
        before[0]["labels"] = json!(["INBOX"]); // the only change an existing item gets: labels from the fetched row
        let added = merge_rows(
            &mut inbox,
            "svc-ca_0",
            "me@x.com",
            &rows(&[("aa", "aa"), ("bb", "thr9"), ("cc", "cc"), ("dd", "cc")]),
            &[],
            None,
            77,
        )
        .unwrap();
        // aa: same message. bb: thread already known (id tail). dd: same thread as cc in this batch.
        let ids: Vec<&str> = added
            .iter()
            .map(|n| n.item["externalId"].as_str().unwrap())
            .collect();
        assert_eq!(ids.len(), 1, "{ids:?}");
        let items = inbox["items"].as_array().unwrap();
        assert_eq!(items.len(), 3);
        assert_eq!(items[..2], before.as_array().unwrap()[..], "existing items are byte-identical except labels (status, pinned, tasks, ownerBucketId)");
        assert_eq!(items[2]["id"], format!("gmail:me@x.com:{}", ids[0]));
        assert_eq!(items[2]["status"], "new");
        assert_eq!(items[2]["workspaceId"], "w1");
        assert!(items[2].get("projectId").is_none());
        assert_eq!(inbox["lastSyncedAt"], 77);
        assert_eq!(inbox["sources"][0]["lastSyncedAt"], 77);
        // Running it again adds nothing.
        assert!(merge_rows(
            &mut inbox,
            "svc-ca_0",
            "me@x.com",
            &rows(&[("aa", "aa"), ("cc", "cc")]),
            &[],
            None,
            99
        )
        .unwrap()
        .is_empty());
        assert_eq!(inbox["items"].as_array().unwrap().len(), 3);
        validate_inbox(&inbox).unwrap();
    }

    #[test]
    fn merge_refreshes_labels_of_an_existing_item_and_nothing_else() {
        let item = json!({"id": "gmail:me@x.com:aa", "sourceId": "svc-ca_0", "externalId": "aa", "title": "Old", "workspaceId": "w1", "type": "email", "status": "new", "lane": "focus", "receivedAt": 5, "pinned": false, "followThrough": false, "labels": ["INBOX", "UNREAD"], "data": {"kind": "email", "account": "me@x.com", "thread": []}});
        let mut inbox = inbox_with(json!([item.clone()]));
        let mut r = rows(&[("aa", "aa")]);
        r[0]["labels"] = json!(["INBOX", "STARRED"]);
        merge_rows(&mut inbox, "svc-ca_0", "me@x.com", &r, &[], None, 9).unwrap();
        let mut want = item;
        want["labels"] = json!(["INBOX", "STARRED"]);
        assert_eq!(inbox["items"][0], want);
    }

    #[test]
    fn merge_files_an_unassigned_inbox_as_unassigned_and_trusts_only_known_workspaces() {
        let mut inbox = inbox_with(json!([]));
        inbox["workspaces"] = json!([{"id": "w1", "name": "Work", "order": 5}, {"id": "w0", "name": "First", "order": 1}]);
        inbox["sources"][0]
            .as_object_mut()
            .unwrap()
            .remove("workspaceId");
        let added = merge_rows(
            &mut inbox,
            "svc-ca_0",
            "me@x.com",
            &rows(&[("aa", "aa")]),
            &[],
            None,
            5,
        )
        .unwrap();
        assert_eq!(added[0].item["workspaceId"], "");
        inbox["sources"][0]["workspaceId"] = json!("ghost");
        let added = merge_rows(
            &mut inbox,
            "svc-ca_0",
            "me@x.com",
            &rows(&[("bb", "bb")]),
            &[],
            None,
            6,
        )
        .unwrap();
        assert_eq!(
            added[0].item["workspaceId"], "",
            "an unknown workspaceId is not trusted"
        );
        let added = merge_rows(
            &mut inbox,
            "svc-ca_0",
            "me@x.com",
            &rows(&[("cc", "cc")]),
            &[],
            Some("w1"),
            7,
        )
        .unwrap();
        assert_eq!(
            added[0].item["workspaceId"], "w1",
            "the owner's prefs workspaceId wins"
        );
    }

    #[test]
    fn merge_with_zero_workspaces_files_mail_as_unassigned_and_clears_the_source_error() {
        let mut inbox = inbox_with(json!([]));
        inbox["workspaces"] = json!([]);
        inbox["sources"][0]
            .as_object_mut()
            .unwrap()
            .remove("workspaceId");
        inbox["sources"][0]["syncState"] = json!("error");
        inbox["sources"][0]["lastError"] = json!("old failure");
        let added = merge_rows(
            &mut inbox,
            "svc-ca_0",
            "me@x.com",
            &rows(&[("aa", "aa")]),
            &[],
            None,
            5,
        )
        .unwrap();
        assert_eq!(added.len(), 1);
        assert_eq!(
            inbox["workspaces"],
            json!([]),
            "Scout creates no workspace of its own"
        );
        assert_eq!(added[0].item["workspaceId"], "");
        assert_eq!(inbox["sources"][0]["syncState"], "live");
        assert!(
            inbox["sources"][0].get("lastError").is_none(),
            "a good sync clears the failure"
        );
        validate_inbox(&inbox).unwrap();
    }

    #[test]
    fn merge_assigns_the_first_matching_bucket_by_priority() {
        let mut inbox = inbox_with(json!([]));
        let bs = vec![
            bucket("late", 9, "n@n.example", json!([])),
            bucket("early", 1, "n@n.example", json!([])),
            bucket("other", 0, "z@z.example", json!([])),
        ];
        let added = merge_rows(
            &mut inbox,
            "svc-ca_0",
            "me@x.com",
            &rows(&[("aa", "aa")]),
            &bs,
            None,
            5,
        )
        .unwrap();
        assert_eq!(added[0].owner.as_deref(), Some("early"));
        assert_eq!(added[0].item["ownerBucketId"], "early");
        assert_eq!(added[0].item["alsoFits"], json!(["late"]));
    }

    #[test]
    fn first_sync_then_incremental_sync_fetch_only_new_mail_and_write_items() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![
            news("aa11"),
            msg(
                "bb22",
                "bb22",
                "Bob <bob@x.org>",
                "Hello",
                "2026-11-22T11:00:00Z",
            ),
        ]);
        install(m.clone());
        let (root, rt) = setup(json!([]), vec![]);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            out["sources"],
            json!([{"sourceId": "svc-ca_0", "fetched": 2, "newItems": 2}])
        );
        assert_eq!(
            (
                out["matched"].clone(),
                out["proposed"].clone(),
                out["executed"].clone(),
                out["needsAgent"].clone()
            ),
            (json!(0), json!(0), json!(0), json!(0))
        );
        assert!(out["syncedAt"].as_i64().unwrap() > 0);
        let cursor = read_file_value(&root, "scout-v6/scout-sync.json")
            .unwrap()
            .unwrap();
        assert_eq!(cursor["svc-ca_0"]["lastSyncedAt"], out["syncedAt"]);
        assert!(cursor["svc-ca_0"].get("lastError").is_none());
        let it = items(&root);
        assert_eq!(it.len(), 2);
        let n = it.iter().find(|i| i["externalId"] == "aa11").unwrap();
        assert_eq!(n["from"], json!({"name": "News", "email": "n@n.example"}));
        assert_eq!(n["preview"], "snippet of Weekly digest");
        assert_eq!(n["externalThreadId"], "aa11");
        assert_eq!(
            n["receivedAt"],
            chrono::DateTime::parse_from_rfc3339("2026-11-22T10:00:00Z")
                .unwrap()
                .timestamp_millis()
        );
        // The user handles one item; the next sync sees the same mail again (1h overlap) and changes nothing.
        let mut inbox = read_file_value(&root, "scout-v6/scout-inbox.json")
            .unwrap()
            .unwrap();
        inbox["items"][0]["status"] = json!("handled");
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-inbox.json"),
            inbox.to_string(),
        )
        .unwrap();
        let again = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(again["sources"][0]["fetched"], 2);
        assert_eq!(again["sources"][0]["newItems"], 0);
        let it2 = items(&root);
        assert_eq!(it2.len(), 2);
        assert_eq!(it2[0]["status"], "handled");
        let q = queries(&m);
        assert_eq!(q[0], "in:inbox newer_than:7d");
        assert!(q[1].starts_with("in:inbox after:"), "{q:?}"); // reconcile: bounded by the oldest open item, not the cursor
        assert!(q[2].starts_with("in:inbox after:"), "{q:?}");
        assert_eq!(
            q.len(),
            3,
            "the second run is inside the 5-minute reconcile throttle: {q:?}"
        );
        let after: i64 = q[2].trim_start_matches("in:inbox after:").parse().unwrap();
        assert_eq!(
            after,
            (out["syncedAt"].as_i64().unwrap() - OVERLAP_MS) / 1000
        );
        // Only read tools ran.
        assert!(
            m.slugs().iter().all(|s| s == "GMAIL_FETCH_EMAILS"),
            "{:?}",
            m.slugs()
        );
        uninstall();
    }

    fn open_item(id: &str, status: &str) -> Value {
        json!({"id": format!("gmail:me@x.com:{id}"), "sourceId": "svc-ca_0", "externalId": id, "externalThreadId": format!("t-{id}"), "title": id, "workspaceId": "w1", "type": "email", "status": status, "lane": "focus", "receivedAt": 1_795_000_000_000i64, "followThrough": false, "pinned": false, "labels": ["UNREAD", "INBOX"], "data": {"kind": "email", "account": "me@x.com", "thread": []}})
    }
    #[test]
    fn mark_items_read_drops_unread_only_for_that_accounts_listed_messages() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut other = open_item("b", "new");
        other["data"]["account"] = json!("lucy@y.com");
        let (root, _rt) = setup(
            json!([open_item("a", "new"), open_item("c", "new"), other]),
            vec![],
        );
        let n = mark_items_read(&root, "ME@x.com", &["a".into(), "b".into()]).unwrap();
        assert_eq!(n, 1, "b belongs to another account");
        let its = items(&root);
        let labels =
            |id: &str| its.iter().find(|i| i["externalId"] == id).unwrap()["labels"].clone();
        assert_eq!(labels("a"), json!(["INBOX"]), "UNREAD gone, INBOX kept");
        assert_eq!(labels("b"), json!(["UNREAD", "INBOX"]));
        assert_eq!(labels("c"), json!(["UNREAD", "INBOX"]));
        assert_eq!(
            mark_items_read(&root, "me@x.com", &["a".into()]).unwrap(),
            0,
            "idempotent"
        );
        assert_eq!(
            mark_items_read(&tmp(), "me@x.com", &["a".into()]).unwrap(),
            0,
            "no inbox file"
        );
    }

    #[test]
    fn mark_items_archived_drops_inbox_and_optionally_unread() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (root, _rt) = setup(json!([open_item("a", "new"), open_item("c", "new")]), vec![]);
        assert_eq!(mark_items_archived(&root, "ME@x.com", &["a".into()], false).unwrap(), 1);
        let labels = |id: &str| items(&root).iter().find(|i| i["externalId"] == id).unwrap()["labels"].clone();
        assert_eq!(labels("a"), json!(["UNREAD"]), "INBOX gone, UNREAD kept");
        assert_eq!(labels("c"), json!(["UNREAD", "INBOX"]));
        assert_eq!(mark_items_archived(&root, "me@x.com", &["a".into()], true).unwrap(), 1);
        assert_eq!(labels("a"), json!([]), "read and archive drops both");
        assert_eq!(mark_items_archived(&root, "me@x.com", &["a".into()], true).unwrap(), 0, "idempotent");
    }

    /// First fetch of a run (the incremental one) returns `incremental`; every later fetch (reconcile) goes through `later`.
    fn two_phase(
        incremental: Vec<Value>,
        later: Box<dyn Fn(usize) -> R<Value> + Send + Sync>,
    ) -> Arc<MockConnector> {
        let n = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        MockConnector::new(
            &["me@x.com"],
            Box::new(move |slug, _| match slug {
                "GMAIL_FETCH_EMAILS" => match n.fetch_add(1, Ordering::SeqCst) {
                    0 => Ok(json!({"messages": incremental.clone()})),
                    k => later(k),
                },
                _ => Ok(json!({})),
            }),
        )
    }
    fn status_of(root: &Path, id: &str) -> Value {
        items(root).iter().find(|i| i["externalId"] == id).unwrap()["status"].clone()
    }

    #[test]
    fn reconcile_closes_open_items_that_left_the_inbox_and_nothing_else() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let inbox_now = vec![
            msg(
                "keep",
                "t-keep",
                "A <a@a.example>",
                "Still here",
                "2026-11-22T10:00:00Z",
            ),
            msg(
                "viaThread",
                "t-viaThread",
                "A <a@a.example>",
                "Thread still here",
                "2026-11-22T10:00:00Z",
            ),
        ];
        let m = two_phase(
            inbox_now.clone(),
            Box::new(move |_| Ok(json!({"messages": inbox_now.clone()}))),
        );
        install(m.clone());
        let mut its = vec![
            open_item("gone", "new"),
            open_item("keep", "new"),
            open_item("goneCheck", "to_check"),
            open_item("goneReview", "needs_review"),
        ];
        its.extend(
            ["done", "handled", "ignored", "snoozed", "waiting"]
                .iter()
                .map(|s| open_item(&format!("x-{s}"), s)),
        );
        let mut by_thread = open_item("other-msg", "new");
        by_thread["externalThreadId"] = json!("t-viaThread"); // another message of a thread that is still in the inbox
        its.push(by_thread);
        let (root, rt) = setup(json!(its), vec![]);
        let before = items(&root);
        let out = run(&rt, SyncOptions { propose: false }).unwrap();
        assert_eq!(out["sources"][0]["archivedExternally"], 3, "{out}");
        assert!(out["sources"][0].get("error").is_none(), "{out}");
        let after = items(&root);
        for id in ["gone", "goneCheck", "goneReview"] {
            let it = after.iter().find(|i| i["externalId"] == id).unwrap();
            assert_eq!(it["status"], "handled", "{id}");
            assert_eq!(it["archivedExternally"], true);
            assert!(it["archivedExternallyAt"].as_i64().unwrap() > 0);
            assert_eq!(it["labels"], json!(["UNREAD"]), "INBOX dropped");
            assert_eq!(it["timeline"][0]["label"], "Archived outside Scout");
            assert!(
                !OPEN_STATUSES.contains(&it["status"].as_str().unwrap()),
                "no longer in the list or the count"
            );
        }
        // Everything else is untouched: still in the inbox, other statuses, thread still present.
        for id in [
            "keep",
            "x-done",
            "x-handled",
            "x-ignored",
            "x-snoozed",
            "x-waiting",
            "other-msg",
        ] {
            let a = after.iter().find(|i| i["externalId"] == id).unwrap();
            let b = before.iter().find(|i| i["externalId"] == id).unwrap();
            let mut b = b.clone();
            if id == "keep" {
                b["labels"] = json!(["INBOX", "UNREAD"]); // merge refreshed the labels from the fetched row
            }
            assert_eq!(a, &b, "{id}");
        }
        assert_eq!(after.len(), before.len(), "no record is deleted");
        let cursor = read_file_value(&root, "scout-v6/scout-sync.json")
            .unwrap()
            .unwrap();
        assert_eq!(cursor["svc-ca_0"]["lastReconciledAt"], out["syncedAt"]);
        assert!(cursor["svc-ca_0"].get("lastError").is_none());
        // Within five minutes the next run does not fetch the inbox again, and it keeps the reconcile time.
        let calls = queries(&m).len();
        run(&rt, SyncOptions { propose: false }).unwrap();
        assert_eq!(queries(&m).len(), calls + 1, "incremental fetch only");
        assert_eq!(
            read_file_value(&root, "scout-v6/scout-sync.json")
                .unwrap()
                .unwrap()["svc-ca_0"]["lastReconciledAt"],
            out["syncedAt"]
        );
        uninstall();
    }

    fn assert_reconcile_skipped(root: &Path, out: &Value, reason: &str) {
        let err = out["sources"][0]["error"]
            .as_str()
            .unwrap_or_else(|| panic!("skip must be reported: {out}"));
        assert!(
            err.contains("Reconcile skipped") && err.contains(reason),
            "{err}"
        );
        assert_eq!(status_of(root, "gone"), "new", "nothing changed");
        assert!(items(root)
            .iter()
            .all(|i| i.get("archivedExternally").is_none()));
        let cursor = read_file_value(root, "scout-v6/scout-sync.json")
            .unwrap()
            .unwrap();
        assert!(cursor["svc-ca_0"]["lastError"]
            .as_str()
            .unwrap()
            .contains("Reconcile skipped"));
        assert!(
            cursor["svc-ca_0"].get("lastReconciledAt").is_none(),
            "a skipped pass is retried next sync"
        );
        assert_eq!(
            read_file_value(root, "scout-v6/scout-inbox.json")
                .unwrap()
                .unwrap()["sources"][0]["syncState"],
            "error"
        );
    }

    #[test]
    fn a_run_skips_a_parked_source_without_error_but_an_active_provider_source_with_a_missing_account_still_fails(
    ) {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![news("aa11")]);
        install(m.clone());
        let (root, rt) = setup(json!([]), vec![]);
        fs::write(root.join("connectors.json"), r#"{"provider":"imap"}"#).unwrap();
        let mut inbox = read_file_value(&root, "scout-v6/scout-inbox.json")
            .unwrap()
            .unwrap();
        let src = |id: &str, acct: &str, provider: &str| json!({"id": id, "kind": "gmail", "account": acct, "label": id, "syncState": "live", "paused": false, "serviceId": id.trim_start_matches("svc-"), "provider": provider, "workspaceId": "w1"});
        inbox["sources"]
            .as_array_mut()
            .unwrap()
            .push(src("svc-parked", "old@x.com", "composio"));
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-inbox.json"),
            inbox.to_string(),
        )
        .unwrap();
        let out = run(&rt, SyncOptions { propose: false }).unwrap();
        let ids: Vec<&str> = out["sources"]
            .as_array()
            .unwrap()
            .iter()
            .map(|s| s["sourceId"].as_str().unwrap())
            .collect();
        assert_eq!(ids, vec!["svc-ca_0"], "{out}");
        assert!(out["sources"][0].get("error").is_none(), "{out}");
        assert!(
            out["errors"].as_array().is_none_or(|e| e.is_empty()),
            "{out}"
        );
        let after = read_file_value(&root, "scout-v6/scout-inbox.json")
            .unwrap()
            .unwrap();
        let parked = after["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["id"] == "svc-parked")
            .unwrap();
        assert_eq!(
            (parked["syncState"].clone(), parked["provider"].clone()),
            (json!("live"), json!("composio")),
            "a parked source is left untouched"
        );
        // Same source recorded for the ACTIVE provider, account not connected: as loud as before.
        let mut inbox = after;
        inbox["sources"]
            .as_array_mut()
            .unwrap()
            .iter_mut()
            .find(|s| s["id"] == "svc-parked")
            .unwrap()["provider"] = json!("imap");
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-inbox.json"),
            inbox.to_string(),
        )
        .unwrap();
        let out = run(&rt, SyncOptions { propose: false }).unwrap();
        let bad = out["sources"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["sourceId"] == "svc-parked")
            .unwrap();
        assert!(
            bad["error"].as_str().is_some_and(|e| !e.is_empty()),
            "{out}"
        );
        uninstall();
    }

    #[test]
    fn reconcile_with_a_capped_fetch_changes_nothing_and_says_so() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(two_phase(
            vec![news("aa11")],
            Box::new(|k| {
                Ok(
                    json!({"messages": [], "nextPageToken": format!("tok{k}-{}", uuid::Uuid::new_v4().simple())}),
                )
            }),
        ));
        let (root, rt) = setup(json!([open_item("gone", "new")]), vec![]);
        let out = run(&rt, SyncOptions { propose: false }).unwrap();
        assert_reconcile_skipped(&root, &out, "page cap");
        uninstall();
    }

    #[test]
    fn reconcile_with_a_failing_fetch_changes_nothing_and_says_so() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(two_phase(
            vec![news("aa11")],
            Box::new(|_| Err("composio: HTTP 503".into())),
        ));
        let (root, rt) = setup(json!([open_item("gone", "new")]), vec![]);
        let out = run(&rt, SyncOptions { propose: false }).unwrap();
        assert_reconcile_skipped(&root, &out, "HTTP 503");
        assert_eq!(
            out["sources"][0]["newItems"], 1,
            "the incremental sync itself still succeeded"
        );
        uninstall();
    }

    #[test]
    fn reconcile_with_an_empty_inbox_next_to_a_non_empty_incremental_fetch_is_inconsistent() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(two_phase(
            vec![news("aa11")],
            Box::new(|_| Ok(json!({"messages": []}))),
        ));
        let (root, rt) = setup(json!([open_item("gone", "new")]), vec![]);
        let out = run(&rt, SyncOptions { propose: false }).unwrap();
        assert_reconcile_skipped(&root, &out, "returned no mail");
        uninstall();
    }

    #[test]
    fn paging_follows_the_token_until_done() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(|slug, args| match (slug, args["page_token"].as_str()) {
                ("GMAIL_FETCH_EMAILS", None) => {
                    Ok(json!({"messages": [news("aa11")], "nextPageToken": "t2"}))
                }
                ("GMAIL_FETCH_EMAILS", Some("t2")) => Ok(json!({"messages": [news("bb22")]})),
                _ => Ok(json!({})),
            }),
        );
        install(m.clone());
        let (root, rt) = setup(json!([]), vec![]);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(out["sources"][0]["fetched"], 2);
        assert_eq!(items(&root).len(), 2);
        uninstall();
    }

    #[test]
    fn a_failing_source_reports_its_error_and_does_not_stop_the_others() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![news("aa11")]));
        let (root, rt) = setup(json!([]), vec![]);
        let mut inbox = read_file_value(&root, "scout-v6/scout-inbox.json")
            .unwrap()
            .unwrap();
        inbox["sources"].as_array_mut().unwrap().insert(0, json!({"id": "svc-ca_ghost", "kind": "gmail", "account": "ghost@x.com", "label": "Ghost", "syncState": "live", "paused": false}));
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-inbox.json"),
            inbox.to_string(),
        )
        .unwrap();
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        let s = out["sources"].as_array().unwrap();
        assert_eq!(s[0]["sourceId"], "svc-ca_ghost");
        assert!(
            s[0]["error"].as_str().unwrap().contains("ghost@x.com"),
            "{s:?}"
        );
        assert_eq!(
            s[1],
            json!({"sourceId": "svc-ca_0", "fetched": 1, "newItems": 1})
        );
        let cursor = read_file_value(&root, "scout-v6/scout-sync.json")
            .unwrap()
            .unwrap();
        assert!(cursor["svc-ca_ghost"]["lastError"]
            .as_str()
            .unwrap()
            .contains("ghost@x.com"));
        assert!(cursor["svc-ca_ghost"]["lastSyncedAt"].is_null());
        let inbox = read_file_value(&root, "scout-v6/scout-inbox.json")
            .unwrap()
            .unwrap();
        assert_eq!(inbox["sources"][0]["syncState"], "error");
        assert!(
            inbox["sources"][0]["lastError"]
                .as_str()
                .unwrap()
                .contains("ghost@x.com"),
            "the full error is on the source so the UI can show it"
        );
        assert!(inbox["sources"][0]["lastErrorAt"].as_i64().unwrap() > 0);
        assert_eq!(inbox["sources"][1]["syncState"], "live");
        assert!(inbox["sources"][1].get("lastError").is_none());
        uninstall();
    }

    #[test]
    fn a_second_concurrent_run_is_refused() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (_root, rt) = setup(json!([]), vec![]);
        RUNNING.store(true, Ordering::SeqCst);
        let e = sync_now(&rt).unwrap_err();
        RUNNING.store(false, Ordering::SeqCst);
        assert!(e.starts_with("already_running"), "{e}");
        // The refused call did not release the running flag it never owned: a normal run works afterwards.
        install(mock(vec![]));
        assert!(sync_now(&rt).is_ok());
        uninstall();
    }

    #[test]
    fn training_bucket_files_a_pending_proposal_and_runs_nothing() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![news("aa11")]);
        install(m.clone());
        let b = bucket(
            "nl",
            1,
            "n@n.example",
            serde_json::from_str(ARCHIVE).unwrap(),
        );
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        activate(&root, &b, ActMode::Training);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (
                out["matched"].clone(),
                out["proposed"].clone(),
                out["executed"].clone(),
                out["needsAgent"].clone()
            ),
            (json!(1), json!(1), json!(0), json!(0))
        );
        let p = proposals(&root);
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].state, PropState::Pending);
        assert_eq!(
            p[0].held_reason.as_deref(),
            Some("Training: waits for your approval")
        );
        assert_eq!(
            p[0].actions[0].tool.as_deref(),
            Some("services_gmail_modify")
        );
        assert_eq!(p[0].actions[0].exec_args["message_ids"], json!(["aa11"]));
        assert_eq!(items(&root)[0]["ownerBucketId"], "nl");
        assert!(
            !m.slugs().iter().any(|s| s == "GMAIL_ADD_LABEL_TO_EMAIL"),
            "Training must not touch the mailbox"
        );
        // A later sync (overlap re-fetch) never proposes twice for the same item and bucket.
        let again = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(again["proposed"], 0);
        assert_eq!(proposals(&root).len(), 1);
        uninstall();
    }

    /// T1 (sync entry): a Training bucket's synced mail only ever becomes a pending proposal, whatever its steps; the
    /// mailbox is read, never written, and no agent thread starts. Approving through `respond_inner` then runs it once.
    #[test]
    fn training_sync_never_writes_the_mailbox_or_starts_a_thread_until_the_owner_approves() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let steps = json!([
            {"id": "st1", "kind": "unsubscribe", "label": "Unsub"},
            {"id": "st2", "kind": "label", "label": "Label", "detail": "Receipts"},
            {"id": "st3", "kind": "use_skill", "label": "Tone", "skillName": "tone"},
            {"id": "st4", "kind": "archive", "label": "Archive"},
            {"id": "st5", "kind": "delete", "label": "Delete"},
            {"id": "st6", "kind": "create_task", "label": "Task"}
        ]);
        let m = MockConnector::new(
            &["me@x.com"],
            Box::new(|slug, _| match slug {
                "GMAIL_FETCH_EMAILS" => Ok(json!({"messages": [news("aa11")]})),
                "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" => Ok(
                    json!({"threadId": "aa11", "payload": {"headers": [{"name": "List-Unsubscribe", "value": "<mailto:bye@n.example?subject=stop>"}]}}),
                ),
                "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" => Ok(
                    json!({"messages": [{"messageId": "aa11", "threadId": "aa11", "sender": "News <n@n.example>", "to": "me@x.com", "subject": "Weekly digest", "messageText": "hi", "messageTimestamp": "2026-11-22T10:00:00Z"}]}),
                ),
                "GMAIL_LIST_LABELS" => Ok(json!({"labels": [{"id": "L1", "name": "Receipts"}]})),
                _ => Ok(json!({})),
            }),
        );
        install(m.clone());
        let b = bucket("nl", 1, "n@n.example", steps);
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        let skill = root.join("scout-v6/scout-skills/nl/tone");
        fs::create_dir_all(&skill).unwrap();
        fs::write(skill.join("SKILL.md"), "Be kind.").unwrap();
        activate(&root, &b, ActMode::Training);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (out["proposed"].clone(), out["executed"].clone()),
            (json!(1), json!(0)),
            "{out}"
        );
        let mutating = |m: &MockConnector| {
            m.slugs()
                .into_iter()
                .filter(|s| !s.starts_with("GMAIL_FETCH") && !s.starts_with("GMAIL_LIST"))
                .collect::<Vec<_>>()
        };
        assert!(mutating(&m).is_empty(), "{:?}", m.slugs());
        assert!(
            rt.snapshot().sessions.is_empty(),
            "a thread started without approval"
        );
        let p = proposals(&root);
        assert_eq!(
            (
                p.len(),
                p[0].state,
                p[0].approval_origin,
                p[0].held_reason.as_deref()
            ),
            (
                1,
                PropState::Pending,
                ApprovalOrigin::None,
                Some("Training: waits for your approval")
            )
        );
        assert_eq!(items(&root)[0]["status"], "new");
        // Syncing again, and a second sync after the proposal is stale-checked, still run nothing.
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(mutating(&m).is_empty() && rt.snapshot().sessions.is_empty());
        // The owner's approval is what runs it (the skill thread's launch needs an agent project, so it may fail loudly
        // on the step; the mailbox steps and the launch attempt happen only now).
        let done = respond_inner(&rt, &p[0].id, true, None).unwrap();
        assert_eq!(
            proposals(&root)[0].approval_origin,
            ApprovalOrigin::User,
            "{done}"
        );
        let count = |m: &MockConnector| {
            let mut c: std::collections::BTreeMap<String, usize> = Default::default();
            for s in mutating(m) {
                *c.entry(s).or_default() += 1;
            }
            c
        };
        let after_first = count(&m);
        assert!(
            !after_first.is_empty(),
            "the owner's approval ran nothing: {:?}",
            m.slugs()
        );
        // A second approve of the Partial proposal is a retry of the failed step only (the skill launch). It may answer an
        // error (agent-run steps are not retried by the host loop); either way the steps that already succeeded do not run again.
        let _ = respond_inner(&rt, &p[0].id, true, None);
        assert_eq!(
            count(&m),
            after_first,
            "a second approve re-ran steps that had already succeeded"
        );
        uninstall();
    }

    /// An Automatic bucket with no email account (empty `sourceIds`) matches nothing for acting: the sync reports an
    /// error per item and changes no mail.
    #[test]
    fn automatic_bucket_with_no_account_acts_on_nothing() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![news("aa11")]);
        install(m.clone());
        let mut b = bucket(
            "nl",
            1,
            "n@n.example",
            serde_json::from_str(ARCHIVE).unwrap(),
        );
        b["sourceIds"] = json!([]);
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        activate(&root, &b, ActMode::Automatic);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (out["proposed"].clone(), out["executed"].clone()),
            (json!(0), json!(0)),
            "{out}"
        );
        // Strict ownership: an unbound bucket never owns the email, so there is nothing to propose or refuse (the unbound log + UI alert are the loud signal).
        assert!(
            items(&root)[0].get("ownerBucketId").is_none(),
            "{}",
            items(&root)[0]
        );
        assert!(proposals(&root).is_empty());
        assert!(!m.slugs().iter().any(|s| s == "GMAIL_ADD_LABEL_TO_EMAIL"));
        uninstall();
    }

    #[test]
    fn automatic_bucket_runs_through_the_auto_eligible_gate() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![news("aa11")]);
        install(m.clone());
        let b = bucket(
            "nl",
            1,
            "n@n.example",
            serde_json::from_str(ARCHIVE).unwrap(),
        );
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        activate(&root, &b, ActMode::Automatic);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (out["proposed"].clone(), out["executed"].clone()),
            (json!(0), json!(1)),
            "{out}"
        );
        assert_eq!(proposals(&root)[0].state, PropState::Executed);
        assert_eq!(proposals(&root)[0].decided_by.as_deref(), Some("automatic"));
        assert!(m.slugs().iter().any(|s| s == "GMAIL_ADD_LABEL_TO_EMAIL"));
        assert_eq!(items(&root)[0]["status"], "handled");
        uninstall();
    }

    #[test]
    fn automatic_bucket_is_held_when_the_account_is_outside_its_sources() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![news("aa11")]);
        install(m.clone());
        let b = bucket(
            "nl",
            1,
            "n@n.example",
            serde_json::from_str(ARCHIVE).unwrap(),
        );
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        activate(&root, &b, ActMode::Automatic);
        let mut acts: Vec<Activation> = read_vec(&root, "activations.json").unwrap();
        acts[0].source_accounts = vec![];
        write_vec(&root, "activations.json", &acts).unwrap();
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (out["proposed"].clone(), out["executed"].clone()),
            (json!(1), json!(0))
        );
        assert!(proposals(&root)[0]
            .held_reason
            .as_deref()
            .unwrap()
            .contains("outside this bucket's sources"));
        assert!(!m.slugs().iter().any(|s| s == "GMAIL_ADD_LABEL_TO_EMAIL"));
        uninstall();
    }

    /// A proposal that fully executed is not run again by a second approve.
    #[test]
    fn approving_a_fully_executed_proposal_twice_runs_nothing_the_second_time() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![news("aa11")]);
        install(m.clone());
        let b = bucket(
            "nl",
            1,
            "n@n.example",
            json!([{"id": "st1", "kind": "archive", "label": "Archive"}, {"id": "st2", "kind": "create_task", "label": "Task"}]),
        );
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        activate(&root, &b, ActMode::Training);
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!((p.len(), p[0].state), (1, PropState::Pending));
        let mutating = |m: &MockConnector| {
            m.slugs()
                .into_iter()
                .filter(|s| !s.starts_with("GMAIL_FETCH") && !s.starts_with("GMAIL_LIST"))
                .collect::<Vec<_>>()
        };
        assert!(
            mutating(&m).is_empty(),
            "nothing before approval: {:?}",
            m.slugs()
        );
        respond_inner(&rt, &p[0].id, true, None).unwrap();
        assert_eq!(proposals(&root)[0].state, PropState::Executed);
        let first = mutating(&m);
        assert!(!first.is_empty());
        let _ = respond_inner(&rt, &p[0].id, true, None);
        assert_eq!(mutating(&m), first, "approving twice ran it twice");
        assert_eq!(proposals(&root)[0].state, PropState::Executed);
        uninstall();
    }

    #[test]
    fn steps_that_need_an_llm_are_never_run_and_are_flagged() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![news("aa11")]);
        install(m.clone());
        // draft_reply: no proposal can exist without the reply text.
        let b = bucket(
            "dr",
            1,
            "n@n.example",
            json!([{"id": "st1", "kind": "draft_reply", "label": "Draft reply"}, {"id": "st2", "kind": "archive", "label": "Archive"}]),
        );
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        activate(&root, &b, ActMode::Automatic);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (
                out["matched"].clone(),
                out["proposed"].clone(),
                out["executed"].clone(),
                out["needsAgent"].clone()
            ),
            (json!(1), json!(0), json!(0), json!(1))
        );
        assert!(proposals(&root).is_empty());
        assert!(items(&root)[0]["needsAgent"]
            .as_str()
            .unwrap()
            .contains("no reply text"));
        assert!(
            !m.slugs().iter().any(|s| s == "GMAIL_ADD_LABEL_TO_EMAIL"),
            "a bucket with an LLM step must not run its other steps either"
        );
        uninstall();
    }

    #[test]
    fn skill_steps_get_a_held_proposal_even_in_automatic_mode() {
        // The precise rule: an Automatic bucket starts a skill step itself ONLY for genuinely new mail with a known received
        // time at or after the activation (see `new_mail_after_activation_...`). Everything else still waits for the owner.
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let steps = json!([{"id": "st1", "kind": "use_skill", "label": "Write post", "skillName": "post"}, {"id": "st2", "kind": "archive", "label": "Archive"}]);
        let held = |root: &Path, m: &MockConnector, out: &Value| {
            let p = proposals(root);
            assert_eq!((p.len(), p[0].state), (1, PropState::Pending), "{out}");
            assert_eq!(
                p[0].held_reason.as_deref(),
                Some("Skill steps always wait for your approval")
            );
            assert!(!m.slugs().iter().any(|s| s == "GMAIL_ADD_LABEL_TO_EMAIL"));
        };
        // 1. Fresh mail whose received date is unknown: held (fail-safe).
        let mut undated = news("aa11");
        undated.as_object_mut().unwrap().remove("messageTimestamp");
        let m = mock(vec![undated]);
        install(m.clone());
        let b = bucket("sk", 1, "n@n.example", steps.clone());
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        let d = root.join("scout-v6/scout-skills").join("sk").join("post");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("SKILL.md"), "Write a post.").unwrap();
        activate(&root, &b, ActMode::Automatic);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (
                out["proposed"].clone(),
                out["executed"].clone(),
                out["needsAgent"].clone()
            ),
            (json!(1), json!(0), json!(1)),
            "{out}"
        );
        held(&root, &m, &out);
        assert!(items(&root)[0]["needsAgent"]
            .as_str()
            .unwrap()
            .contains("skill post"));
        assert!(rt.snapshot().sessions.is_empty());
        uninstall();
        // 2. Old open mail owned by the bucket (the backfill path, even with a received date after the activation): held.
        let m = mock(vec![news("aa11")]); // still listed: not reconciled away, and not new either
        install(m.clone());
        let b = no_rules(bucket("sk", 1, "x", steps));
        let mut it = owned_open("a", "aa11", "sk");
        it["receivedAt"] = json!(NEWS_MS);
        let (root, rt) = setup(json!([it]), vec![b.clone()]);
        let d = root.join("scout-v6/scout-skills").join("sk").join("post");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("SKILL.md"), "Write a post.").unwrap();
        activate(&root, &b, ActMode::Automatic);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!(
            (p.len(), p[0].state, p[0].held_reason.as_deref()),
            (1, PropState::Pending, Some(BACKLOG_HELD)),
            "{out}"
        );
        assert!(rt.snapshot().sessions.is_empty());
        assert!(!m.slugs().iter().any(|s| s == "GMAIL_ADD_LABEL_TO_EMAIL"));
        uninstall();
    }

    #[test]
    fn two_buckets_on_one_inbox_both_match_but_only_the_owner_gets_a_proposal() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![news("aa11")]));
        // File order is the reverse of priority: the owner is the lowest priority number, not the first in the file.
        let second = bucket(
            "second",
            5,
            "n@n.example",
            serde_json::from_str(ARCHIVE).unwrap(),
        );
        let first = bucket(
            "first",
            1,
            "n@n.example",
            serde_json::from_str(ARCHIVE).unwrap(),
        );
        let (root, rt) = setup(json!([]), vec![second.clone(), first.clone()]);
        activate(&root, &second, ActMode::Training);
        activate(&root, &first, ActMode::Training);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(out["proposed"], json!(1), "{out}");
        let p = proposals(&root);
        assert_eq!(p.len(), 1, "{p:?}");
        assert_eq!(p[0].bucket_id, "first");
        let it = &items(&root)[0];
        assert_eq!(it["ownerBucketId"], "first");
        assert_eq!(it["alsoFits"], json!(["second"]));
        uninstall();
    }

    #[test]
    fn an_unbound_bucket_with_the_best_priority_neither_owns_nor_blocks_the_scoped_bucket() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![news("aa11")]));
        let mut unbound = bucket(
            "unbound",
            0,
            "n@n.example",
            serde_json::from_str(ARCHIVE).unwrap(),
        );
        unbound["sourceIds"] = json!([]);
        let scoped = bucket(
            "scoped",
            3,
            "n@n.example",
            serde_json::from_str(ARCHIVE).unwrap(),
        );
        let (root, rt) = setup(json!([]), vec![unbound.clone(), scoped.clone()]);
        activate(&root, &unbound, ActMode::Training);
        activate(&root, &scoped, ActMode::Training);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(out["proposed"], json!(1), "{out}");
        assert_eq!(proposals(&root)[0].bucket_id, "scoped");
        let it = &items(&root)[0];
        assert_eq!(it["ownerBucketId"], "scoped");
        assert!(
            it.get("alsoFits").is_none(),
            "an unbound bucket is never an also-fit: {it}"
        );
        uninstall();
    }

    #[test]
    fn identical_buckets_on_different_inboxes_each_own_only_their_own_mail() {
        let a = bucket("on_a", 1, "n@n.example", json!([])); // sourceIds: svc-ca_0
        let mut b = bucket("on_b", 2, "n@n.example", json!([]));
        b["sourceIds"] = json!(["svc-b"]);
        let bs = vec![a, b];
        let with_b = || {
            let mut inbox = inbox_with(json!([]));
            inbox["sources"].as_array_mut().unwrap().push(json!({"id": "svc-b", "kind": "gmail", "account": "b@x.com", "label": "B", "syncState": "live", "paused": false, "serviceId": "ca_b"}));
            inbox
        };
        let mut inbox = with_b();
        let from_a = merge_rows(
            &mut inbox,
            "svc-ca_0",
            "me@x.com",
            &rows(&[("aa", "aa")]),
            &bs,
            None,
            5,
        )
        .unwrap();
        assert_eq!(from_a[0].owner.as_deref(), Some("on_a"));
        assert!(
            from_a[0].item.get("alsoFits").is_none(),
            "{}",
            from_a[0].item
        );
        let from_b = merge_rows(
            &mut inbox,
            "svc-b",
            "b@x.com",
            &rows(&[("bb", "bb")]),
            &bs,
            None,
            5,
        )
        .unwrap();
        assert_eq!(from_b[0].owner.as_deref(), Some("on_b"));
        assert!(
            from_b[0].item.get("alsoFits").is_none(),
            "{}",
            from_b[0].item
        );
        // And with the file order reversed (the lower priority number is the other inbox's bucket) nothing changes.
        let rev: Vec<Value> = bs.iter().rev().cloned().collect();
        let mut inbox = with_b();
        assert_eq!(
            merge_rows(
                &mut inbox,
                "svc-b",
                "b@x.com",
                &rows(&[("bb", "bb")]),
                &rev,
                None,
                5
            )
            .unwrap()[0]
                .owner
                .as_deref(),
            Some("on_b")
        );
        assert_eq!(
            merge_rows(
                &mut inbox,
                "svc-ca_0",
                "me@x.com",
                &rows(&[("aa", "aa")]),
                &rev,
                None,
                5
            )
            .unwrap()[0]
                .owner
                .as_deref(),
            Some("on_a")
        );
    }

    #[test]
    fn matched_bucket_without_an_activation_only_claims_the_item() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![news("aa11")]));
        let b = bucket(
            "nl",
            1,
            "n@n.example",
            serde_json::from_str(ARCHIVE).unwrap(),
        );
        let (root, rt) = setup(json!([]), vec![b]);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (
                out["matched"].clone(),
                out["proposed"].clone(),
                out["needsAgent"].clone()
            ),
            (json!(1), json!(0), json!(0))
        );
        assert!(proposals(&root).is_empty());
        assert_eq!(items(&root)[0]["ownerBucketId"], "nl");
        uninstall();
    }

    #[test]
    fn plan_skips_read_only_steps_and_needs_the_agent_for_content_steps() {
        let b = |steps: Value| -> Bucket {
            serde_json::from_value(bucket("x", 1, "a", steps)).unwrap()
        };
        let item = json!({"title": "T", "externalId": "aa"});
        assert_eq!(
            plan_actions(
                &b(json!([{"id": "s", "kind": "log", "label": "l"}])),
                &item,
                "me@x.com"
            ),
            Plan::Nothing
        );
        assert!(matches!(
            plan_actions(
                &b(json!([{"id": "s", "kind": "label", "label": "Label"}])),
                &item,
                "me@x.com"
            ),
            Plan::NeedsAgent(_)
        ));
        assert!(matches!(
            plan_actions(
                &b(json!([{"id": "s", "kind": "update_note", "label": "Note"}])),
                &item,
                "me@x.com"
            ),
            Plan::NeedsAgent(_)
        ));
        assert!(matches!(
            plan_actions(
                &b(json!([{"id": "s", "kind": "file_ticket", "label": "Ticket"}])),
                &item,
                "me@x.com"
            ),
            Plan::NeedsAgent(_)
        ));
        let Plan::Actions { actions, agent } = plan_actions(
            &b(
                json!([{"id": "f", "kind": "feed", "label": "Feed", "detail": "dates"}, {"id": "a", "kind": "archive", "label": "A"}]),
            ),
            &item,
            "me@x.com",
        ) else {
            panic!("feed must plan without an agent")
        };
        assert!(agent.is_none());
        assert_eq!(
            (
                actions[0]["kind"].as_str(),
                actions[0]["step_id"].as_str(),
                actions[1]["kind"].as_str()
            ),
            (Some("feed"), Some("f"), Some("archive"))
        );
        let Plan::Actions { actions, agent } = plan_actions(
            &b(
                json!([{"id": "s", "kind": "label", "label": "Label", "detail": "News"}, {"id": "t", "kind": "create_task", "label": "Task"}, {"id": "d", "kind": "archive", "label": "A", "enabled": false}]),
            ),
            &item,
            "me@x.com",
        ) else {
            panic!()
        };
        assert!(agent.is_none());
        assert_eq!(actions.len(), 2);
        assert_eq!(
            actions[0]["args"],
            json!({"account": "me@x.com", "message_ids": ["aa"], "label": "News"})
        );
    }

    // ---- release of out-of-scope owners

    fn owned(id: &str, source: &str, owner: &str, status: &str) -> Value {
        let mut it = unsorted(id, 1);
        it["sourceId"] = json!(source);
        it["ownerBucketId"] = json!(owner);
        it["status"] = json!(status);
        it["alsoFits"] = json!(["other"]);
        it["confidence"] = json!(0.9);
        it["reasoning"] = json!({"chose": "x"});
        it["classifier"] =
            json!({"model": "m", "at": 1, "bucketsRev": "rev", "choice": owner, "confidence": 0.9});
        it
    }

    #[test]
    fn release_pass_frees_out_of_scope_items_of_every_status() {
        let narrowed = bucket("narrow", 1, "a@x.com", json!([])); // sourceIds: svc-ca_0
        let mut unbound = bucket("unbound", 2, "a@x.com", json!([]));
        unbound["sourceIds"] = json!([]);
        let buckets = vec![narrowed, unbound];
        let mut nosource = owned("nosource", "svc-ca_0", "narrow", "new");
        nosource.as_object_mut().unwrap().remove("sourceId");
        let mut items = vec![
            owned("foreign", "svc-ca_paused", "narrow", "new"),
            owned("inscope", "svc-ca_0", "narrow", "new"),
            owned("by-unbound", "svc-ca_0", "unbound", "new"),
            nosource,
            owned("handled", "svc-ca_paused", "narrow", "handled"),
            owned("done", "svc-ca_paused", "narrow", "done"),
            owned("ignored", "svc-ca_paused", "narrow", "ignored"),
            owned("gone-bucket", "svc-ca_paused", "deleted", "new"),
        ];
        let released = release_out_of_scope_items(&mut items, &buckets);
        assert_eq!(
            released,
            vec![
                (
                    "foreign".to_owned(),
                    "svc-ca_paused".to_owned(),
                    "narrow".to_owned()
                ),
                (
                    "by-unbound".to_owned(),
                    "svc-ca_0".to_owned(),
                    "unbound".to_owned()
                ),
                ("nosource".to_owned(), String::new(), "narrow".to_owned()),
                (
                    "handled".to_owned(),
                    "svc-ca_paused".to_owned(),
                    "narrow".to_owned()
                ),
                (
                    "done".to_owned(),
                    "svc-ca_paused".to_owned(),
                    "narrow".to_owned()
                ),
                (
                    "ignored".to_owned(),
                    "svc-ca_paused".to_owned(),
                    "narrow".to_owned()
                ),
            ]
        );
        // Finished items lose their owner too, but never their status.
        assert_eq!(items[4]["status"], "handled");
        assert_eq!(items[5]["status"], "done");
        assert_eq!(items[6]["status"], "ignored");
        for idx in [0, 2, 3, 4, 5, 6] {
            for k in [
                "ownerBucketId",
                "alsoFits",
                "classifier",
                "confidence",
                "reasoning",
            ] {
                assert!(
                    items[idx].get(k).is_none(),
                    "{k} must be cleared on {}",
                    items[idx]["id"]
                );
            }
        }
        for idx in [0, 2, 3] {
            assert_eq!(items[idx]["status"], "new");
        }
        for idx in [1, 7] {
            assert!(
                items[idx].get("ownerBucketId").is_some() && items[idx].get("classifier").is_some(),
                "{} untouched",
                items[idx]["id"]
            );
        }
    }

    #[test]
    fn an_email_released_from_an_unbound_bucket_is_claimed_by_the_scoped_bucket_on_the_next_pass() {
        let mut unbound = bucket("unbound", 1, "a@x.com", json!([]));
        unbound["sourceIds"] = json!([]);
        let scoped = bucket("scoped", 2, "a@x.com", json!([]));
        let buckets = vec![unbound, scoped];
        let mut items = vec![owned("m", "svc-ca_0", "unbound", "new")];
        assert_eq!(release_out_of_scope_items(&mut items, &buckets).len(), 1);
        assert!(items[0].get("ownerBucketId").is_none());
        // The matcher (the same one a sync uses for fresh mail) now gives it to the scoped bucket and lists nothing as also-fits.
        let owners = crate::scout_match::matching_buckets(&items[0], &buckets, &[]);
        assert_eq!(owners, vec!["scoped".to_owned()]);
    }

    #[test]
    fn sync_releases_out_of_scope_owner_and_the_classifier_then_picks_the_item_up() {
        let _g = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let b = bucket("narrow", 1, "nobody@x.com", json!([]));
        let (root, rt) = setup(
            json!([
                owned("foreign", "svc-ca_paused", "narrow", "new"),
                owned("inscope", "svc-ca_0", "narrow", "new")
            ]),
            vec![b.clone()],
        );
        install(mock(vec![]));
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(out.get("errors").is_none(), "{out}");
        let its = items(&root);
        assert!(
            its[0].get("ownerBucketId").is_none() && its[0].get("classifier").is_none(),
            "{}",
            its[0]
        );
        assert_eq!(its[1]["ownerBucketId"], "narrow");
        uninstall();
        // The released item is now pending for the classifier (an unreleased one is not).
        let setup_ = crate::scout_classify::setup("m", &[b.clone()], &its);
        let (ids, _) = crate::scout_classify::pending(&its, &[b], &setup_);
        assert_eq!(ids, vec!["foreign".to_owned()]);
    }

    // ---- model classifier glue

    fn unsorted(id: &str, at: i64) -> Value {
        json!({"id": id, "sourceId": "svc-ca_0", "type": "email", "title": format!("Subject {id}"), "preview": "p", "workspaceId": "w1", "status": "new", "lane": "focus", "receivedAt": at, "from": {"name": "A", "email": "a@x.com"}, "data": {"kind": "email", "account": "me@x.com", "thread": []}})
    }
    fn body(t: &str) -> crate::scout_classify::Fetched {
        crate::scout_classify::Fetched {
            body: t.into(),
            to: String::new(),
        }
    }
    fn decision(choice: &str, conf: f64) -> crate::openrouter::Decision {
        crate::openrouter::Decision {
            choice: Some(choice.into()),
            probabilities: vec![(choice.into(), conf)],
            confidence: conf,
            refused: false,
            cost_usd: 0.0,
        }
    }

    #[test]
    fn classifier_assigns_under_the_lock_and_keeps_the_inbox_workspace() {
        let b = bucket("fin", 1, "nobody@x.com", json!([]));
        let (root, _rt) = setup(json!([unsorted("a", 1)]), vec![b.clone()]);
        let mut inbox = read_file_value(&root, "scout-v6/scout-inbox.json")
            .unwrap()
            .unwrap();
        inbox["workspaces"] = json!([{"id": "w1", "name": "Work"}, {"id": "w2", "name": "Other"}]);
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-inbox.json"),
            inbox.to_string(),
        )
        .unwrap();
        let r = classify_unsorted(
            &root,
            &[b],
            "m",
            || Ok(()),
            |_| Ok(body("hi")),
            |_, _| Ok(decision("b0", 0.9)),
        )
        .unwrap();
        assert_eq!((r.assigned, r.error), (1, None));
        let it = &items(&root)[0];
        assert_eq!(
            (it["ownerBucketId"].as_str(), it["workspaceId"].as_str()),
            (Some("fin"), Some("w1"))
        );
        assert_eq!(it["classifier"]["choice"], "fin");
        assert_eq!(it["classifier"]["basis"], "body");
        // Off bucket (no activation): the sort assigns and nothing is proposed. Proposals for an ON bucket: the jev_* tests below.
        assert!(proposals(&root).is_empty());
    }

    #[test]
    fn classifier_does_not_overwrite_an_owner_set_while_the_call_was_in_flight() {
        let (root, _rt) = setup(
            json!([unsorted("a", 1)]),
            vec![
                bucket("fin", 1, "nobody@x.com", json!([])),
                bucket("ops", 2, "n@x.com", json!([])),
            ],
        );
        let bs = vec![
            bucket("fin", 1, "nobody@x.com", json!([])),
            bucket("ops", 2, "n@x.com", json!([])),
        ];
        let r3 = root.clone();
        classify_unsorted(
            &root,
            &bs,
            "m",
            || Ok(()),
            |_| Ok(body("hi")),
            move |_, _| {
                patch_item(&r3, "a", |it| {
                    it.insert("ownerBucketId".into(), json!("ops"));
                })
                .unwrap();
                Ok(decision("b0", 0.99))
            },
        )
        .unwrap();
        let it = &items(&root)[0];
        assert_eq!(it["ownerBucketId"], "ops");
        assert!(it.get("classifier").is_none() && it.get("reasoning").is_none());
    }

    #[test]
    fn classifier_with_255_buckets_errors_without_calling_the_model() {
        let bs: Vec<Value> = (0..255)
            .map(|i| bucket(&format!("b{i}"), i, "x@x.com", json!([])))
            .collect();
        let (root, _rt) = setup(json!([unsorted("a", 1)]), bs.clone());
        let mut calls = 0;
        let r = classify_unsorted(
            &root,
            &bs,
            "m",
            || Ok(()),
            |_| Ok(body("hi")),
            |_, _| {
                calls += 1;
                Ok(decision("b0", 0.9))
            },
        )
        .unwrap();
        assert_eq!(calls, 0);
        assert_eq!(
            r.error.as_deref(),
            Some("Jev accepts at most 255 options; this inbox has 255 buckets")
        );
        assert!(items(&root)[0].get("classifier").is_none());
    }

    #[test]
    fn classifier_with_no_candidate_buckets_does_nothing() {
        let (root, _rt) = setup(json!([unsorted("a", 1)]), vec![]);
        let r = classify_unsorted(
            &root,
            &[],
            "m",
            || Ok(()),
            |_| panic!("no fetch expected"),
            |_, _| panic!("no call expected"),
        )
        .unwrap();
        assert_eq!((r.considered, r.remaining, r.error), (0, 0, None));
    }

    #[test]
    fn sync_result_has_no_classifier_field_when_the_setting_is_off() {
        let _g = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (root, rt) = setup(
            json!([unsorted("a", 1)]),
            vec![bucket("fin", 1, "nobody@x.com", json!([]))],
        );
        install(mock(vec![]));
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(out.get("classifier").is_none(), "{out}");
        assert!(items(&root)[0].get("classifier").is_none());
        uninstall();
    }

    #[test]
    fn sync_with_the_setting_on_but_no_key_reports_the_error_loudly() {
        let _g = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (root, rt) = setup(
            json!([unsorted("a", 1)]),
            vec![bucket("fin", 1, "nobody@x.com", json!([]))],
        );
        let mut f = read_file_value(&root, "scout-v6/scout-buckets.json")
            .unwrap()
            .unwrap();
        f["settings"] = json!({"classifierModel": " typesafe/jev-1.14 "});
        crate::scout_auto::write_creating(root.join("scout-v6/scout-buckets.json"), f.to_string())
            .unwrap();
        install(mock(vec![]));
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            out["classifier"],
            json!({"model": "typesafe/jev-1.14", "considered": 0, "assigned": 0, "unsure": 0, "refused": 0, "snippetOnly": 0, "budgetHit": false, "remaining": 1, "error": crate::openrouter::MISSING_KEY})
        );
        assert_eq!(
            out["errors"][0]["error"],
            format!("Bucket classifier: {}", crate::openrouter::MISSING_KEY)
        );
        assert!(items(&root)[0].get("classifier").is_none());
        uninstall();
    }

    // ---- rule buckets claim mail that is already in Scout

    fn amazon_bucket(id: &str) -> Value {
        bucket(id, 1, "a@x.com", serde_json::from_str(ARCHIVE).unwrap())
    }
    fn pool(id: &str, ext: &str) -> Value {
        with_mail_ids(unsorted(id, 5), ext)
    }
    fn event_lines(root: &Path, name: &str) -> Vec<Value> {
        let text =
            fs::read_to_string(root.join("scout-v6/logs/scout-events.log")).unwrap_or_default();
        text.lines()
            .filter_map(|l| serde_json::from_str::<Value>(l).ok())
            .filter(|v| v["event"] == name)
            .collect()
    }
    /// A Gmail that still lists these messages, so the reconcile pass keeps the open items (it closes mail that left the inbox).
    fn live(exts: &[&str]) -> Arc<MockConnector> {
        mock(
            exts.iter()
                .map(|e| msg(e, e, "A <a@x.com>", "S", "2026-11-22T10:00:00Z"))
                .collect(),
        )
    }
    fn with_status(mut it: Value, status: &str) -> Value {
        it["status"] = json!(status);
        it
    }

    #[test]
    fn existing_unowned_open_mail_is_claimed_on_a_sync_with_no_new_mail_and_the_second_sync_is_a_no_op(
    ) {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(live(&["ee0", "ee1", "ee2", "ee3", "ee4"]));
        let b = amazon_bucket("amz");
        let open: Vec<Value> = ["new", "to_check", "needs_review", "waiting", "snoozed"]
            .iter()
            .enumerate()
            .map(|(i, st)| with_status(pool(&format!("m{i}"), &format!("ee{i}")), st))
            .collect();
        let (root, rt) = setup(json!(open), vec![b]);
        crate::scout_log::set_root(&root);
        let out = run(&rt, SyncOptions { propose: false }).unwrap();
        assert_eq!(
            (
                out["matched"].clone(),
                out["rematched"].clone(),
                out["proposed"].clone()
            ),
            (json!(5), json!(5), json!(0)),
            "{out}"
        );
        let its = items(&root);
        assert!(its.iter().all(|i| i["ownerBucketId"] == "amz"), "{its:?}");
        let ev = event_lines(&root, "scout.sync.rematched_existing");
        assert_eq!(
            (ev.len(), ev[0]["count"].clone(), ev[0]["perBucket"].clone()),
            (1, json!(5), json!({"amz": 5}))
        );
        assert!(
            !ev[0].to_string().contains("Subject") && !ev[0].to_string().contains("a@x.com"),
            "no subjects or senders in the log: {}",
            ev[0]
        );
        let again = run(&rt, SyncOptions { propose: false }).unwrap();
        assert_eq!(
            (again["matched"].clone(), again["rematched"].clone()),
            (json!(0), json!(0))
        );
        assert_eq!(items(&root), its, "idempotent");
        assert_eq!(
            event_lines(&root, "scout.sync.rematched_existing").len(),
            1,
            "nothing to log the second time"
        );
        uninstall();
    }

    #[test]
    fn a_claimed_item_changes_only_its_ownership_fields() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(live(&["aa11"]));
        let mut it = with_status(pool("a", "aa11"), "to_check");
        it["lane"] = json!("backlog");
        it["pinned"] = json!(true);
        it["tasks"] = json!([{"threadId": "t1"}]);
        it["timeline"] = json!([{"at": 1, "text": "x"}]);
        it["alsoFits"] = json!(["stale"]);
        let before = it.clone();
        let (root, rt) = setup(json!([it]), vec![amazon_bucket("amz")]);
        run(&rt, SyncOptions { propose: false }).unwrap();
        let mut after = items(&root)[0].clone();
        assert_eq!(after["ownerBucketId"], "amz");
        after.as_object_mut().unwrap().remove("ownerBucketId");
        after.as_object_mut().unwrap().remove("labels"); // refreshed from Gmail by every sync, not by the ownership pass
        let mut expect = before;
        expect.as_object_mut().unwrap().remove("alsoFits");
        assert_eq!(after, expect, "status, lane, pinned, tasks, timeline untouched; the stale alsoFits of a single match is cleared");
        uninstall();
    }

    #[test]
    fn rematch_in_training_files_exactly_one_pending_proposal_per_newly_owned_item() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = live(&["aa11", "bb22"]);
        install(m.clone());
        let b = amazon_bucket("amz");
        let (root, rt) = setup(
            json!([pool("a", "aa11"), pool("b", "bb22")]),
            vec![b.clone()],
        );
        activate(&root, &b, ActMode::Training);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (
                out["matched"].clone(),
                out["proposed"].clone(),
                out["executed"].clone()
            ),
            (json!(2), json!(2), json!(0)),
            "{out}"
        );
        let p = proposals(&root);
        let mut ids: Vec<&str> = p.iter().map(|x| x.item_id.as_str()).collect();
        ids.sort_unstable();
        assert_eq!(
            (ids, p.iter().all(|x| x.state == PropState::Pending)),
            (vec!["a", "b"], true)
        );
        assert!(!wrote_mailbox(&m));
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            proposals(&root).len(),
            2,
            "a second sync files nothing more"
        );
        uninstall();
    }

    #[test]
    fn rematch_in_automatic_never_runs_the_old_mail_without_approval() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = live(&["aa11"]);
        install(m.clone());
        let b = amazon_bucket("amz");
        let (root, rt) = setup(json!([pool("a", "aa11")]), vec![b.clone()]);
        activate(&root, &b, ActMode::Automatic);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (out["matched"].clone(), out["executed"].clone()),
            (json!(1), json!(0)),
            "{out}"
        );
        let p = proposals(&root);
        assert_eq!(
            (p.len(), p[0].state, p[0].held_reason.as_deref()),
            (1, PropState::Pending, Some(BACKLOG_HELD))
        );
        assert!(!wrote_mailbox(&m), "{:?}", m.slugs());
        assert_eq!(items(&root)[0]["status"], "new");
        uninstall();
    }

    #[test]
    fn rematch_leaves_validly_owned_and_closed_items_byte_identical() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(live(&["oo11"]));
        let better = bucket("better", 0, "a@x.com", json!([]));
        let other = bucket("other", 5, "zzz@x.com", json!([]));
        let mut owned_ok = pool("owned", "oo11");
        owned_ok["ownerBucketId"] = json!("other");
        let closed: Vec<Value> = ["handled", "done", "ignored"]
            .iter()
            .map(|st| with_status(pool(&format!("c-{st}"), &format!("cc{st}")), st))
            .collect();
        let mut all = vec![owned_ok];
        all.extend(closed);
        let before = all.clone();
        let (root, rt) = setup(json!(all), vec![better, other]);
        let out = run(&rt, SyncOptions { propose: false }).unwrap();
        assert_eq!(
            (out["matched"].clone(), out["rematched"].clone()),
            (json!(0), json!(0)),
            "{out}"
        );
        let mut got = items(&root);
        got.iter_mut().for_each(|i| {
            i.as_object_mut().unwrap().remove("labels"); // refreshed from Gmail by every sync, not by the ownership pass
        });
        assert_eq!(
            got, before,
            "closed and validly owned items are byte-identical"
        );
        uninstall();
    }

    #[test]
    fn an_owner_that_is_gone_counts_as_unowned_and_is_reclaimed() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(live(&["aa11"]));
        let mut it = pool("a", "aa11");
        it["ownerBucketId"] = json!("deleted");
        let (root, rt) = setup(json!([it]), vec![amazon_bucket("amz")]);
        run(&rt, SyncOptions { propose: false }).unwrap();
        assert_eq!(items(&root)[0]["ownerBucketId"], "amz");
        uninstall();
    }

    #[test]
    fn rematch_respects_the_inbox_scope_the_negative_examples_and_the_enabled_and_suggested_filters(
    ) {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(live(&["aa11"]));
        let mut elsewhere = amazon_bucket("elsewhere");
        elsewhere["sourceIds"] = json!(["svc-ca_paused"]);
        let mut unbound = amazon_bucket("unbound");
        unbound["sourceIds"] = json!([]);
        let mut off = amazon_bucket("off");
        off["enabled"] = json!(false);
        let mut suggested = amazon_bucket("suggested");
        suggested["suggested"] = json!(true);
        let mut excl = amazon_bucket("excl");
        excl["priority"] = json!(9);
        excl["examples"] = json!({"positive": [], "negative": ["a"]});
        let (root, rt) = setup(
            json!([pool("a", "aa11")]),
            vec![elsewhere, unbound, off, suggested, excl],
        );
        let out = run(&rt, SyncOptions { propose: false }).unwrap();
        assert_eq!(out["rematched"], 0, "{out}");
        assert!(
            items(&root)[0].get("ownerBucketId").is_none(),
            "{}",
            items(&root)[0]
        );
        uninstall();
        // The same mail with the excluding bucket removed is claimed by the in-scope one (the fixtures are not vacuous).
        let (root, rt) = setup(json!([pool("a", "aa11")]), vec![amazon_bucket("in_scope")]);
        install(live(&["aa11"]));
        run(&rt, SyncOptions { propose: false }).unwrap();
        assert_eq!(items(&root)[0]["ownerBucketId"], "in_scope");
        uninstall();
    }

    #[test]
    fn rematch_and_new_mail_share_one_ownership_rule_priority_then_file_order_and_also_fits() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut late = amazon_bucket("late");
        late["priority"] = json!(5);
        let mut tie_a = amazon_bucket("tie_a");
        tie_a["priority"] = json!(7);
        let mut tie_b = amazon_bucket("tie_b");
        tie_b["priority"] = json!(7);
        let buckets = vec![late, tie_b, tie_a, amazon_bucket("early")];
        // New-mail path.
        let mut inbox = inbox_with(json!([]));
        let row = json!({"messageId": "nn1", "threadId": "nn1", "from": {"email": "a@x.com", "name": "A"}, "subject": "S", "date": 5});
        let added = merge_rows(
            &mut inbox,
            "svc-ca_0",
            "me@x.com",
            &[row],
            &buckets,
            None,
            10,
        )
        .unwrap();
        // Existing-mail path on the same mail.
        let mut existing = vec![{
            let mut it = added[0].item.clone();
            let o = it.as_object_mut().unwrap();
            o.remove("ownerBucketId");
            o.remove("alsoFits");
            it
        }];
        let claimed = rematch_items(
            &mut existing,
            &buckets,
            inbox["sources"].as_array().unwrap(),
        );
        assert_eq!(claimed.len(), 1);
        assert_eq!(existing[0], added[0].item, "identical item either way");
        assert_eq!(
            (
                existing[0]["ownerBucketId"].clone(),
                existing[0]["alsoFits"].clone()
            ),
            (json!("early"), json!(["late", "tie_b", "tie_a"]))
        );
    }

    #[test]
    fn claimed_mail_is_not_offered_to_the_classifier_and_unclaimed_mail_still_is() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(live(&["aa11"]));
        let mut other = unsorted("b", 4);
        other["from"] = json!({"name": "Z", "email": "z@x.com"});
        let (root, rt) = setup(
            json!([pool("a", "aa11"), other]),
            vec![amazon_bucket("amz")],
        );
        let mut f = read_file_value(&root, "scout-v6/scout-buckets.json")
            .unwrap()
            .unwrap();
        f["settings"] = json!({"classifierModel": "typesafe/jev-1.14"});
        crate::scout_auto::write_creating(root.join("scout-v6/scout-buckets.json"), f.to_string())
            .unwrap();
        let out = run(&rt, SyncOptions { propose: false }).unwrap();
        // No key: the report names how many mails were waiting for the model. Only the unclaimed one.
        assert_eq!(out["classifier"]["remaining"], 1, "{out}");
        assert_eq!(items(&root)[0]["ownerBucketId"], "amz");
        assert!(items(&root)[1].get("ownerBucketId").is_none());
        uninstall();
    }

    #[test]
    fn no_scout_model_and_an_active_rule_less_bucket_warns_on_the_bucket_and_logs_once_per_sync() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![]));
        let ruleless = no_rules(bucket("feed", 1, "x", json!([])));
        let ruled = amazon_bucket("amz");
        let (root, rt) = setup(json!([]), vec![ruleless.clone(), ruled.clone()]);
        crate::scout_log::set_root(&root);
        activate(&root, &ruleless, ActMode::Training);
        activate(&root, &ruled, ActMode::Training);
        let warn_of = |id: &str| -> Vec<Value> {
            let st = super::super::state(&rt).unwrap();
            st["buckets"]
                .as_array()
                .unwrap()
                .iter()
                .find(|r| r["bucket_id"] == id)
                .unwrap()["warnings"]
                .as_array()
                .unwrap()
                .clone()
        };
        assert!(
            warn_of("feed").iter().any(|w| w == CLASSIFIER_OFF_WARNING),
            "{:?}",
            warn_of("feed")
        );
        assert!(
            !warn_of("amz").iter().any(|w| w == CLASSIFIER_OFF_WARNING),
            "a bucket with rules needs no model"
        );
        run(&rt, SyncOptions { propose: false }).unwrap();
        let ev = event_lines(&root, "scout.sync.classifier_off_with_rule_less_buckets");
        assert_eq!(
            (
                ev.len(),
                ev[0]["buckets"].clone(),
                ev[0]["bucketIds"].clone()
            ),
            (1, json!(1), json!(["feed"]))
        );
        // A model set: no warning, no event.
        let mut f = read_file_value(&root, "scout-v6/scout-buckets.json")
            .unwrap()
            .unwrap();
        f["settings"] = json!({"classifierModel": "typesafe/jev-1.14"});
        crate::scout_auto::write_creating(root.join("scout-v6/scout-buckets.json"), f.to_string())
            .unwrap();
        assert!(!warn_of("feed").iter().any(|w| w == CLASSIFIER_OFF_WARNING));
        run(&rt, SyncOptions { propose: false }).unwrap();
        assert_eq!(
            event_lines(&root, "scout.sync.classifier_off_with_rule_less_buckets").len(),
            1,
            "not logged again once a model is set"
        );
        uninstall();
    }

    // ---- JEV-sorted mail and the backfill

    fn with_mail_ids(mut it: Value, ext: &str) -> Value {
        it["externalId"] = json!(ext);
        it["externalThreadId"] = json!(ext);
        it
    }
    fn no_rules(mut b: Value) -> Value {
        b["conditions"]["rules"] = json!([]);
        b
    }
    /// The sync's JEV path without the HTTP call: sort, then hand the assigned ids to the proposal path.
    fn jev_sort(
        rt: &Runtime,
        root: &Path,
        choice: &str,
        conf: f64,
    ) -> (crate::scout_classify::Report, Tally) {
        let bv = read_file_value(root, "scout-v6/scout-buckets.json")
            .unwrap()
            .unwrap()["buckets"]
            .as_array()
            .unwrap()
            .clone();
        let ch = choice.to_owned();
        let report = classify_unsorted(
            root,
            &bv,
            "m",
            || Ok(()),
            |_| Ok(body("hi")),
            move |_, _| Ok(decision(&ch, conf)),
        )
        .unwrap();
        let mut tally = Tally::default();
        let mut services = Services::new(root);
        propose_assigned(
            rt,
            root,
            &report.assigned_ids,
            &load_buckets(root).unwrap(),
            &mut services,
            &mut tally,
        );
        (report, tally)
    }
    fn wrote_mailbox(m: &MockConnector) -> bool {
        m.slugs()
            .iter()
            .any(|s| s != "GMAIL_FETCH_EMAILS" && s != "GMAIL_FETCH_MESSAGE_BY_THREAD_ID")
    }

    #[test]
    fn jev_sorted_mail_in_a_training_bucket_without_rules_gets_one_held_proposal() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![]);
        install(m.clone());
        let b = no_rules(bucket(
            "feed",
            1,
            "x",
            serde_json::from_str(ARCHIVE).unwrap(),
        ));
        let (root, rt) = setup(
            json!([with_mail_ids(unsorted("a", 1), "aa11")]),
            vec![b.clone()],
        );
        activate(&root, &b, ActMode::Training);
        let (r, t) = jev_sort(&rt, &root, "b0", 0.9);
        assert_eq!(
            (r.assigned, t.proposed, t.errors.len()),
            (1, 1, 0),
            "{:?}",
            t.errors
        );
        let p = proposals(&root);
        assert_eq!(p.len(), 1);
        assert_eq!(
            (p[0].state, p[0].held_reason.as_deref()),
            (
                PropState::Pending,
                Some("Training: waits for your approval")
            )
        );
        assert!(!wrote_mailbox(&m), "{:?}", m.slugs());
        uninstall();
    }

    #[test]
    fn jev_sorted_mail_in_an_automatic_bucket_runs_through_the_auto_gate() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![]);
        install(m.clone());
        let b = no_rules(bucket(
            "feed",
            1,
            "x",
            serde_json::from_str(ARCHIVE).unwrap(),
        ));
        let (root, rt) = setup(
            json!([with_mail_ids(unsorted("a", 1), "aa11")]),
            vec![b.clone()],
        );
        activate(&root, &b, ActMode::Automatic);
        let (_, t) = jev_sort(&rt, &root, "b0", 0.9);
        assert_eq!((t.executed, t.proposed), (1, 0), "{:?}", t.errors);
        assert_eq!(proposals(&root)[0].state, PropState::Executed);
        assert!(m.slugs().iter().any(|s| s == "GMAIL_ADD_LABEL_TO_EMAIL"));
        assert_eq!(items(&root)[0]["status"], "handled");
        uninstall();
    }

    #[test]
    fn jev_below_threshold_or_other_files_nothing() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![]));
        for (choice, conf) in [("b0", 0.1), ("other", 0.95)] {
            let b = no_rules(bucket(
                "feed",
                1,
                "x",
                serde_json::from_str(ARCHIVE).unwrap(),
            ));
            let (root, rt) = setup(
                json!([with_mail_ids(unsorted("a", 1), "aa11")]),
                vec![b.clone()],
            );
            activate(&root, &b, ActMode::Training);
            let (r, t) = jev_sort(&rt, &root, choice, conf);
            assert_eq!((r.assigned, t.proposed), (0, 0), "{choice}");
            assert!(proposals(&root).is_empty(), "{choice}");
            assert!(items(&root)[0]["ownerBucketId"].is_null());
        }
        uninstall();
    }

    #[test]
    fn jev_assigned_item_that_is_no_longer_open_gets_no_proposal() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![]));
        let b = no_rules(bucket(
            "feed",
            1,
            "x",
            serde_json::from_str(ARCHIVE).unwrap(),
        ));
        let mut it = with_mail_ids(unsorted("a", 1), "aa11");
        it["status"] = json!("handled");
        it["ownerBucketId"] = json!("feed");
        let (root, rt) = setup(json!([it]), vec![b.clone()]);
        activate(&root, &b, ActMode::Training);
        let mut t = Tally::default();
        propose_assigned(
            &rt,
            &root,
            &["a".to_owned()],
            &load_buckets(&root).unwrap(),
            &mut Services::new(&root),
            &mut t,
        );
        assert_eq!(t.proposed, 0);
        assert!(proposals(&root).is_empty());
        uninstall();
    }

    fn owned_open(id: &str, ext: &str, owner: &str) -> Value {
        let mut it = with_mail_ids(unsorted(id, 5), ext);
        it["ownerBucketId"] = json!(owner);
        it["from"] = json!({"name": "News", "email": "n@n.example"});
        it
    }

    #[test]
    fn backfill_files_one_pending_proposal_for_an_owned_item_and_is_idempotent() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![news("aa11")]);
        install(m.clone());
        let b = no_rules(bucket(
            "feed",
            1,
            "x",
            serde_json::from_str(ARCHIVE).unwrap(),
        ));
        let (root, rt) = setup(json!([owned_open("a", "aa11", "feed")]), vec![b.clone()]);
        activate(&root, &b, ActMode::Training);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(proposals(&root).len(), 1);
        assert_eq!(proposals(&root)[0].state, PropState::Pending);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(proposals(&root).len(), 1);
        assert!(!wrote_mailbox(&m));
        uninstall();
    }

    #[test]
    fn backfill_refiles_under_the_new_revision_after_a_bucket_edit_made_the_proposal_stale() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![news("aa11")]));
        let b = no_rules(bucket(
            "feed",
            1,
            "x",
            serde_json::from_str(ARCHIVE).unwrap(),
        ));
        let (root, rt) = setup(json!([owned_open("a", "aa11", "feed")]), vec![b.clone()]);
        activate(&root, &b, ActMode::Training);
        run(&rt, SyncOptions { propose: true }).unwrap();
        let edited = no_rules(bucket(
            "feed",
            1,
            "x",
            json!([{"id": "st1", "kind": "label", "label": "Label", "detail": "News"}]),
        ));
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-buckets.json"),
            json!({"version": 2, "buckets": [edited]}).to_string(),
        )
        .unwrap();
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!(
            p.iter().map(|x| x.state).collect::<Vec<_>>(),
            vec![PropState::Stale, PropState::Pending]
        );
        assert_ne!(p[0].bucket_revision, p[1].bucket_revision);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(proposals(&root).len(), 2);
        uninstall();
    }

    #[test]
    fn backfill_refiles_a_held_proposal_when_the_only_one_is_stale_at_the_same_revision() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![news("aa11")]));
        let b = no_rules(bucket(
            "feed",
            1,
            "x",
            serde_json::from_str(ARCHIVE).unwrap(),
        ));
        let (root, rt) = setup(json!([owned_open("a", "aa11", "feed")]), vec![b.clone()]);
        activate(&root, &b, ActMode::Training);
        run(&rt, SyncOptions { propose: true }).unwrap();
        // The activation was turned off and on again: the proposal went stale, the bucket revision did not change.
        let mut props = proposals(&root);
        assert_eq!(props.len(), 1);
        props[0].state = PropState::Stale;
        props[0].held_reason = Some("Activation turned off".into());
        write_vec(&root, "proposals.json", &props).unwrap();
        let stale_id = props[0].id.clone();
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        let live: Vec<_> = p.iter().filter(|x| x.state == PropState::Pending).collect();
        assert_eq!(
            live.len(),
            1,
            "a fresh held proposal must be filed: {:?}",
            p.iter()
                .map(|x| (x.id.clone(), x.state))
                .collect::<Vec<_>>()
        );
        assert_eq!(live[0].id, stale_id, "revived in place, not duplicated");
        assert_eq!(p.len(), 1);
        assert_eq!(
            live[0].held_reason.as_deref(),
            Some("Training: waits for your approval")
        );
        assert_eq!(live[0].bucket_revision, p[0].bucket_revision);
        // Idempotent: a further sync adds nothing.
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(proposals(&root).len(), p.len());
        // A rejected proposal still blocks.
        let mut props = proposals(&root);
        for x in props.iter_mut().filter(|x| x.state == PropState::Pending) {
            x.state = PropState::Rejected;
        }
        write_vec(&root, "proposals.json", &props).unwrap();
        let n = props.len();
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(proposals(&root).len(), n);
        uninstall();
    }

    #[test]
    fn backfill_never_auto_runs_an_automatic_buckets_backlog() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let m = mock(vec![news("aa11")]);
        install(m.clone());
        let b = no_rules(bucket(
            "feed",
            1,
            "x",
            serde_json::from_str(ARCHIVE).unwrap(),
        ));
        let (root, rt) = setup(json!([owned_open("a", "aa11", "feed")]), vec![b.clone()]);
        activate(&root, &b, ActMode::Automatic);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(out["executed"], 0, "{out}");
        let p = proposals(&root);
        assert_eq!(
            (p.len(), p[0].state, p[0].held_reason.as_deref()),
            (1, PropState::Pending, Some(BACKLOG_HELD))
        );
        assert!(!wrote_mailbox(&m), "{:?}", m.slugs());
        assert_eq!(items(&root)[0]["status"], "new");
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(proposals(&root).len(), 1);
        uninstall();
    }

    #[test]
    fn backfill_does_nothing_for_an_off_or_paused_bucket() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![news("aa11")]));
        let b = no_rules(bucket(
            "feed",
            1,
            "x",
            serde_json::from_str(ARCHIVE).unwrap(),
        ));
        let (root, rt) = setup(json!([owned_open("a", "aa11", "feed")]), vec![b.clone()]);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(proposals(&root).is_empty(), "off");
        activate(&root, &b, ActMode::Training);
        let mut acts: Vec<Activation> = read_vec(&root, "activations.json").unwrap();
        acts[0].paused = true;
        write_vec(&root, "activations.json", &acts).unwrap();
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(proposals(&root).is_empty(), "paused");
        uninstall();
    }

    #[test]
    fn plan_uses_every_message_of_the_thread() {
        let b: Bucket = serde_json::from_value(bucket(
            "x",
            1,
            "a",
            json!([{"id": "s", "kind": "archive", "label": "A"}]),
        ))
        .unwrap();
        let item = json!({"externalId": "aa01", "data": {"thread": [{"id": "aa01"}, {"id": "aa02"}, {"id": "aa03"}]}});
        let Plan::Actions { actions, .. } = plan_actions(&b, &item, "me@x.com") else {
            panic!()
        };
        assert_eq!(
            actions[0]["args"]["message_ids"],
            json!(["aa01", "aa02", "aa03"])
        );
    }

    #[test]
    fn draft_reply_with_real_text_is_proposed_and_the_placeholder_or_empty_is_not() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(mock(vec![news("aa11")]));
        let step = |detail: Option<&str>| {
            let mut s = json!({"id": "st1", "kind": "draft_reply", "label": "Draft"});
            if let Some(d) = detail {
                s["detail"] = json!(d);
            }
            json!([s])
        };
        let b = no_rules(bucket("feed", 1, "x", step(Some("Thanks, got it."))));
        let (root, rt) = setup(json!([owned_open("a", "aa11", "feed")]), vec![b.clone()]);
        activate(&root, &b, ActMode::Training);
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!(p.len(), 1, "{p:?}");
        assert_eq!(p[0].actions[0].exec_args["body"], "Thanks, got it.");
        for detail in [Some(DRAFT_PLACEHOLDER), Some("  "), None] {
            let b = no_rules(bucket("feed", 1, "x", step(detail)));
            let (root, rt) = setup(json!([owned_open("a", "aa11", "feed")]), vec![b.clone()]);
            activate(&root, &b, ActMode::Training);
            run(&rt, SyncOptions { propose: true }).unwrap();
            assert!(proposals(&root).is_empty(), "{detail:?}");
            assert!(
                items(&root)[0]["needsAgent"]
                    .as_str()
                    .unwrap()
                    .contains("no reply text"),
                "{detail:?}"
            );
        }
        uninstall();
    }

    // ---- feed -> archive end to end: two Gmail accounts, a bucket on account B only

    const CHAT_OK: &str = r#"{"choices":[{"message":{"content":"{\"summary\":\"The build on main failed.\",\"highlights\":[\"main\"]}"}}]}"#;

    /// One fake mailbox per connected account (`ca_0` = a@x.com, `ca_1` = b@x.com): Gmail's own label state.
    struct Gmail {
        boxes: StdMutex<std::collections::BTreeMap<String, Vec<(String, Vec<String>)>>>,
        fail_archive: std::sync::atomic::AtomicBool,
    }
    impl Gmail {
        fn labels(&self, account: &str, id: &str) -> Vec<String> {
            self.boxes.lock().unwrap()[account]
                .iter()
                .find(|m| m.0 == id)
                .map(|m| m.1.clone())
                .unwrap_or_default()
        }
    }
    fn two_account_gmail() -> (Arc<Gmail>, Arc<MockConnector>) {
        let g = Arc::new(Gmail {
            boxes: StdMutex::new(
                [
                    ("ca_0", vec![("cc33", vec!["INBOX", "UNREAD"])]),
                    (
                        "ca_1",
                        vec![
                            ("aa11", vec!["INBOX", "UNREAD"]),
                            ("bb22", vec!["INBOX", "UNREAD"]),
                        ],
                    ),
                ]
                .into_iter()
                .map(|(a, ms)| {
                    (
                        a.to_owned(),
                        ms.into_iter()
                            .map(|(i, l)| (i.to_owned(), l.into_iter().map(String::from).collect()))
                            .collect(),
                    )
                })
                .collect(),
            ),
            fail_archive: Default::default(),
        });
        let g2 = g.clone();
        let m = MockConnector::new(
            &["a@x.com", "b@x.com"],
            Box::new(move |slug, args| {
                let acct = crate::scout_mail::test_support::handler_account().unwrap_or_default();
                match slug {
                    "GMAIL_FETCH_EMAILS" => {
                        let from = |id: &str| match id {
                            "bb22" => "Other <other@x.com>",
                            _ => "Build <ci@x.com>",
                        };
                        let rows: Vec<Value> = g2.boxes.lock().unwrap()[&acct]
                            .iter()
                            .filter(|m| m.1.iter().any(|l| l == "INBOX"))
                            .map(|m| {
                                let mut v = msg(
                                    &m.0,
                                    &m.0,
                                    from(&m.0),
                                    "Build failed",
                                    "2026-11-22T10:00:00Z",
                                );
                                v["labelIds"] = json!(m.1);
                                v
                            })
                            .collect();
                        Ok(json!({"messages": rows}))
                    }
                    "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" => Ok(
                        json!({"messages":[{"messageId": args["thread_id"], "messageText":"Build failed on main.", "payload":{"headers":[{"name":"Subject","value":"Build failed"}]}}]}),
                    ),
                    "GMAIL_ADD_LABEL_TO_EMAIL" => {
                        if g2.fail_archive.load(std::sync::atomic::Ordering::SeqCst) {
                            return Err(
                                "composio: tool reported failure: Requested entity was not found."
                                    .into(),
                            );
                        }
                        let id = args["message_id"].as_str().unwrap_or("").to_owned();
                        let rm: Vec<String> = args["remove_label_ids"]
                            .as_array()
                            .map(|a| {
                                a.iter()
                                    .filter_map(|x| x.as_str().map(String::from))
                                    .collect()
                            })
                            .unwrap_or_default();
                        if let Some(m) = g2
                            .boxes
                            .lock()
                            .unwrap()
                            .get_mut(&acct)
                            .and_then(|b| b.iter_mut().find(|m| m.0 == id))
                        {
                            m.1.retain(|l| !rm.contains(l));
                        }
                        Ok(json!({}))
                    }
                    _ => Ok(json!({})),
                }
            }),
        );
        (g, m)
    }
    fn two_account_setup(mode: ActMode, pre: Value) -> (PathBuf, Runtime) {
        let root = tmp();
        let mut inbox = inbox_with(pre);
        inbox["sources"] = json!([
            {"id": "svc-ca_0", "kind": "gmail", "account": "a@x.com", "label": "A", "syncState": "live", "paused": false, "serviceId": "ca_0", "workspaceId": "w1"},
            {"id": "svc-ca_1", "kind": "gmail", "account": "b@x.com", "label": "B", "syncState": "live", "paused": false, "serviceId": "ca_1", "workspaceId": "w1"}]);
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-inbox.json"),
            inbox.to_string(),
        )
        .unwrap();
        let mut b = bucket(
            "feed",
            1,
            "ci@x.com",
            json!([{"id":"st1","kind":"feed","label":"Feed","detail":"what failed"},{"id":"st2","kind":"archive","label":"Archive"}]),
        );
        b["sourceIds"] = json!(["svc-ca_1"]);
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-buckets.json"),
            json!({"version": 2, "buckets": [b]}).to_string(),
        )
        .unwrap();
        let rt = Runtime::open(root.clone()).unwrap();
        let bk: Bucket = serde_json::from_value(b).unwrap();
        write_vec(
            &root,
            "activations.json",
            &[Activation {
                bucket_id: "feed".into(),
                revision: revision_hash(&bk),
                mode,
                enforcement: Enforcement::Enforced,
                paused: false,
                activated_at: 0,
                warnings: vec![],
                account: None,
                project: None,
                source_accounts: vec!["b@x.com".into()],
            }],
        )
        .unwrap();
        (root, rt)
    }
    fn chat_server(root: &Path, key: bool) -> crate::openrouter::tests::Reqs {
        let (base, _, reqs) =
            crate::openrouter::tests::serve_full(vec![("/chat/completions", 200, CHAT_OK)]);
        crate::openrouter::set_test_base(root, &base);
        if key {
            crate::openrouter::OpenRouter::new(root)
                .set_key(Some("sk-or-test"))
                .unwrap();
        }
        reqs
    }
    fn feed_entries(root: &Path) -> Vec<Value> {
        read_file_value(root, "scout-v6/scout-feed.json")
            .unwrap()
            .map(|v| v["entries"].as_array().unwrap().clone())
            .unwrap_or_default()
    }
    fn item_by_ext(root: &Path, ext: &str) -> Value {
        items(root)
            .into_iter()
            .find(|i| i["externalId"] == ext)
            .unwrap()
    }
    /// The Inflow list's predicate on the host side: an item is shown while its status is one of the open ones.
    fn is_open(it: &Value) -> bool {
        OPEN_STATUSES.contains(&it["status"].as_str().unwrap_or("new"))
    }
    fn force_reconcile(root: &Path) {
        let mut st = read_file_value(root, "scout-v6/scout-sync.json")
            .unwrap()
            .unwrap();
        for (_, v) in st.as_object_mut().unwrap().iter_mut() {
            v["lastReconciledAt"] = json!(0);
        }
        crate::scout_auto::write_creating(root.join("scout-v6/scout-sync.json"), st.to_string())
            .unwrap();
    }
    fn archive_modifies(m: &MockConnector) -> Vec<(Option<String>, String)> {
        m.calls
            .lock()
            .unwrap()
            .iter()
            .filter(|c| c.0 == "GMAIL_ADD_LABEL_TO_EMAIL")
            .map(|c| {
                (
                    c.1.clone(),
                    c.2["message_id"].as_str().unwrap_or("").to_owned(),
                )
            })
            .collect()
    }

    #[test]
    fn feed_then_archive_runs_automatic_on_account_b_only_and_leaves_other_mail_alone() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (g, m) = two_account_gmail();
        install(m.clone());
        let (root, rt) = two_account_setup(ActMode::Automatic, json!([]));
        let reqs = chat_server(&root, true);
        run(&rt, SyncOptions { propose: true }).unwrap();
        // Exactly one Feed entry, for the matching message of B.
        let feed = feed_entries(&root);
        assert_eq!(feed.len(), 1, "{feed:?}");
        assert_eq!(feed[0]["messageId"], "aa11");
        assert_eq!(feed[0]["account"], "b@x.com");
        assert_eq!(reqs.lock().unwrap().len(), 1);
        // One archive modify, on B's connected account, removing INBOX.
        assert_eq!(
            archive_modifies(&m),
            vec![(Some("ca_1".to_owned()), "aa11".to_owned())]
        );
        assert!(m
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.0 == "GMAIL_ADD_LABEL_TO_EMAIL"
                && c.2["remove_label_ids"] == json!(["INBOX"])));
        assert!(!g.labels("ca_1", "aa11").contains(&"INBOX".to_owned()));
        assert!(g.labels("ca_1", "bb22").contains(&"INBOX".to_owned()));
        assert!(g.labels("ca_0", "cc33").contains(&"INBOX".to_owned()));
        assert_eq!(proposals(&root).len(), 1);
        assert_eq!(proposals(&root)[0].state, PropState::Executed);
        // The next sync: the archived id is no longer listed. The matched item stays closed, the others stay open and untouched.
        force_reconcile(&root);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(
            !is_open(&item_by_ext(&root, "aa11")),
            "{}",
            item_by_ext(&root, "aa11")
        );
        assert_eq!(item_by_ext(&root, "aa11")["status"], "handled");
        assert!(is_open(&item_by_ext(&root, "bb22")));
        assert!(is_open(&item_by_ext(&root, "cc33")));
        assert!(item_by_ext(&root, "bb22")["ownerBucketId"].is_null());
        assert!(item_by_ext(&root, "cc33")["ownerBucketId"].is_null());
        assert_eq!(archive_modifies(&m).len(), 1, "nothing else was modified");
        assert_eq!(feed_entries(&root).len(), 1);
        assert_eq!(proposals(&root).len(), 1, "not proposed twice");
        uninstall();
    }

    #[test]
    fn an_archive_failure_keeps_the_mail_in_the_inbox_names_the_error_and_a_retry_posts_no_second_feed_entry(
    ) {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (g, m) = two_account_gmail();
        install(m.clone());
        g.fail_archive
            .store(true, std::sync::atomic::Ordering::SeqCst);
        let (root, rt) = two_account_setup(ActMode::Automatic, json!([]));
        crate::scout_log::set_root(&root);
        let reqs = chat_server(&root, true);
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].state, PropState::Partial);
        let states: Vec<_> = p[0].results.iter().map(|r| r.state.as_str()).collect();
        assert_eq!(states, vec!["executed", "failed"]);
        assert!(
            p[0].results[1]
                .error
                .as_deref()
                .unwrap()
                .contains("Requested entity was not found"),
            "{:?}",
            p[0].results[1]
        );
        let it = item_by_ext(&root, "aa11");
        assert_eq!(it["status"], "needs_review");
        assert!(
            it["timeline"]
                .to_string()
                .contains("Requested entity was not found"),
            "{it}"
        );
        assert!(g.labels("ca_1", "aa11").contains(&"INBOX".to_owned()));
        assert_eq!(feed_entries(&root).len(), 1);
        assert!(
            !event_lines(&root, "scout_auto.host_step_failed").is_empty(),
            "a structured event names the failed archive"
        );
        // Another sync does not re-propose it, and does not post again.
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(proposals(&root).len(), 1);
        assert_eq!(feed_entries(&root).len(), 1);
        // Fix the cause and retry: only the archive runs again.
        g.fail_archive
            .store(false, std::sync::atomic::Ordering::SeqCst);
        let out = crate::scout_auto::host_call(
            &rt,
            "scout_auto_respond",
            &json!({"id": p[0].id, "decision": "approve"}),
        )
        .unwrap();
        assert_eq!(out["proposal"]["state"], "executed", "{out}");
        assert_eq!(feed_entries(&root).len(), 1, "no second Feed entry");
        assert_eq!(
            reqs.lock().unwrap().len(),
            1,
            "the summary was not asked for again"
        );
        assert!(!g.labels("ca_1", "aa11").contains(&"INBOX".to_owned()));
        assert_eq!(item_by_ext(&root, "aa11")["status"], "handled");
        assert!(g.labels("ca_1", "bb22").contains(&"INBOX".to_owned()));
        assert!(g.labels("ca_0", "cc33").contains(&"INBOX".to_owned()));
        uninstall();
    }

    #[test]
    fn a_failed_feed_post_keeps_the_mail_in_the_inbox_and_a_retry_heals_the_one_entry() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (g, m) = two_account_gmail();
        install(m.clone());
        let (root, rt) = two_account_setup(ActMode::Automatic, json!([]));
        // No key: the summary fails (the post is still written, with its error).
        chat_server(&root, false);
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!(p[0].state, PropState::Partial);
        let states: Vec<_> = p[0].results.iter().map(|r| r.state.as_str()).collect();
        assert_eq!(states, vec!["failed", "skipped"]);
        assert_eq!(
            p[0].results[1].error.as_deref(),
            Some("Kept in inbox: the Feed post failed")
        );
        assert!(
            archive_modifies(&m).is_empty(),
            "no archive after a failed feed post"
        );
        assert!(g.labels("ca_1", "aa11").contains(&"INBOX".to_owned()));
        let it = item_by_ext(&root, "aa11");
        assert_eq!(it["status"], "needs_review");
        assert!(
            it["timeline"]
                .to_string()
                .contains("Kept in inbox: the Feed post failed"),
            "{it}"
        );
        assert_eq!(feed_entries(&root).len(), 1);
        assert!(feed_entries(&root)[0]["error"].is_string());
        // Fix the key and retry: the one entry is healed, not duplicated, and the archive runs.
        crate::openrouter::OpenRouter::new(&root)
            .set_key(Some("sk-or-test"))
            .unwrap();
        let out = crate::scout_auto::host_call(
            &rt,
            "scout_auto_respond",
            &json!({"id": p[0].id, "decision": "approve"}),
        )
        .unwrap();
        assert_eq!(out["proposal"]["state"], "executed", "{out}");
        let feed = feed_entries(&root);
        assert_eq!(feed.len(), 1);
        assert!(feed[0].get("error").is_none_or(Value::is_null), "{feed:?}");
        assert!(!g.labels("ca_1", "aa11").contains(&"INBOX".to_owned()));
        assert_eq!(archive_modifies(&m).len(), 1);
        uninstall();
    }

    #[test]
    fn baby_monitor_backfills_held_proposals_and_approving_one_runs_feed_then_archive_once() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (g, m) = two_account_gmail();
        // Two matching mails on B already in Scout, owned by the bucket.
        g.boxes
            .lock()
            .unwrap()
            .get_mut("ca_1")
            .unwrap()
            .push(("dd44".into(), vec!["INBOX".into(), "UNREAD".into()]));
        install(m.clone());
        let mk = |id: &str, ext: &str| {
            let mut it = owned_open(id, ext, "feed");
            it["sourceId"] = json!("svc-ca_1");
            it["data"] = json!({"kind": "email", "account": "b@x.com"});
            it["from"] = json!({"name": "Build", "email": "ci@x.com"});
            it
        };
        let (root, rt) =
            two_account_setup(ActMode::Training, json!([mk("a", "aa11"), mk("d", "dd44")]));
        let reqs = chat_server(&root, true);
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!(
            p.len(),
            2,
            "{:?}",
            p.iter()
                .map(|x| (x.item_id.clone(), x.state))
                .collect::<Vec<_>>()
        );
        assert!(p
            .iter()
            .all(|x| x.state == PropState::Pending && x.held_reason.is_some()));
        assert!(archive_modifies(&m).is_empty());
        assert!(feed_entries(&root).is_empty());
        // Approve one.
        let first = p.iter().find(|x| x.item_id == "a").unwrap().id.clone();
        let out = crate::scout_auto::host_call(
            &rt,
            "scout_auto_respond",
            &json!({"id": first, "decision": "approve"}),
        )
        .unwrap();
        assert_eq!(out["proposal"]["state"], "executed", "{out}");
        assert_eq!(feed_entries(&root).len(), 1);
        assert_eq!(
            archive_modifies(&m),
            vec![(Some("ca_1".to_owned()), "aa11".to_owned())]
        );
        assert_eq!(reqs.lock().unwrap().len(), 1);
        // Later syncs neither re-propose the approved item nor touch the held one.
        force_reconcile(&root);
        run(&rt, SyncOptions { propose: true }).unwrap();
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!(p.len(), 2);
        assert_eq!(
            p.iter().filter(|x| x.state == PropState::Executed).count(),
            1
        );
        assert_eq!(
            p.iter().filter(|x| x.state == PropState::Pending).count(),
            1
        );
        assert_eq!(archive_modifies(&m).len(), 1);
        assert!(!is_open(&item_by_ext(&root, "aa11")));
        assert!(is_open(&item_by_ext(&root, "dd44")));
        assert!(g.labels("ca_1", "dd44").contains(&"INBOX".to_owned()));
        uninstall();
    }

    // ---- the owner's Approve click (run_item user_approved) on a row whose host proposal is stale

    fn ci_item(id: &str, ext: &str, source: &str, account: &str) -> Value {
        let mut it = owned_open(id, ext, "feed");
        it["sourceId"] = json!(source);
        it["data"] = json!({"kind": "email", "account": account});
        it["from"] = json!({"name": "Build", "email": "ci@x.com"});
        it
    }
    /// Writes the Training bucket (both accounts as sources) with `detail` on its Feed step, plus its activation at that revision.
    fn set_training_bucket(root: &Path, steps: Value) -> Bucket {
        let mut b = bucket("feed", 1, "ci@x.com", steps);
        b["sourceIds"] = json!(["svc-ca_1"]);
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-buckets.json"),
            json!({"version": 2, "buckets": [b.clone()]}).to_string(),
        )
        .unwrap();
        let bk: Bucket = serde_json::from_value(b).unwrap();
        write_vec(
            root,
            "activations.json",
            &[Activation {
                bucket_id: "feed".into(),
                revision: revision_hash(&bk),
                mode: ActMode::Training,
                enforcement: Enforcement::Enforced,
                paused: false,
                activated_at: 0,
                warnings: vec![],
                account: None,
                project: None,
                source_accounts: vec!["b@x.com".into()],
            }],
        )
        .unwrap();
        bk
    }
    fn feed_archive(detail: &str) -> Value {
        json!([{"id":"st1","kind":"feed","label":"Feed","detail":detail},{"id":"st2","kind":"archive","label":"Archive"}])
    }
    fn mark_all_stale(root: &Path) {
        let mut props = proposals(root);
        for x in props.iter_mut() {
            x.state = PropState::Stale;
            x.held_reason = Some("Bucket changed".into());
        }
        write_vec(root, "proposals.json", &props).unwrap();
    }
    fn approve_click(rt: &Runtime, bk: &Bucket, item: &str) -> R<Value> {
        crate::scout_auto::host_call(
            rt,
            "scout_auto_run_item",
            &json!({"bucket_id": "feed", "revision": revision_hash(bk), "item_id": item, "request_id": format!("scout-approve-feed-{item}"), "user_approved": true}),
        )
    }
    /// A Training bucket on both accounts with an email on each, both holding a proposal that went stale. `edited` replaces the bucket's steps after they were filed (a new revision).
    fn stale_training(
        steps: Value,
        edited: Option<Value>,
    ) -> (Arc<Gmail>, Arc<MockConnector>, PathBuf, Runtime, Bucket) {
        let (g, m) = two_account_gmail();
        install(m.clone());
        let (root, rt) = two_account_setup(
            ActMode::Training,
            json!([
                ci_item("a", "aa11", "svc-ca_1", "b@x.com"),
                ci_item("e", "cc33", "svc-ca_0", "a@x.com")
            ]),
        );
        chat_server(&root, true);
        set_training_bucket(&root, steps);
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!(
            p.len(),
            1,
            "{:?}",
            p.iter()
                .map(|x| (x.item_id.clone(), x.state))
                .collect::<Vec<_>>()
        );
        assert!(p.iter().all(|x| x.state == PropState::Pending));
        mark_all_stale(&root);
        let bk = match edited {
            Some(steps) => set_training_bucket(&root, steps),
            None => crate::scout_auto::load_buckets(&root).unwrap().remove(0),
        };
        (g, m, root, rt, bk)
    }
    fn assert_one_feed_one_archive_on_b_only(root: &Path, g: &Gmail, m: &MockConnector) {
        assert_eq!(feed_entries(root).len(), 1, "{:?}", feed_entries(root));
        assert_eq!(feed_entries(root)[0]["account"], "b@x.com");
        assert_eq!(
            archive_modifies(m),
            vec![(Some("ca_1".to_owned()), "aa11".to_owned())]
        );
        assert!(m
            .calls
            .lock()
            .unwrap()
            .iter()
            .any(|c| c.0 == "GMAIL_ADD_LABEL_TO_EMAIL"
                && c.2["remove_label_ids"] == json!(["INBOX"])));
        assert!(!g.labels("ca_1", "aa11").contains(&"INBOX".to_owned()));
        // Account A's email (with its own stale proposal) and B's other mail are untouched.
        assert!(g.labels("ca_0", "cc33").contains(&"INBOX".to_owned()));
        assert!(g.labels("ca_1", "bb22").contains(&"INBOX".to_owned()));
        assert!(proposals(root)
            .iter()
            .filter(|x| x.item_id == "e")
            .all(|x| x.state == PropState::Stale));
        assert_eq!(
            item_by_ext(root, "aa11")["status"],
            "handled",
            "{}",
            item_by_ext(root, "aa11")
        );
        assert!(is_open(&item_by_ext(root, "cc33")));
    }

    #[test]
    fn user_approved_run_item_runs_feed_and_archive_for_an_email_whose_only_proposal_is_stale_at_the_same_revision(
    ) {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (g, m, root, rt, bk) = stale_training(feed_archive("what failed"), None);
        let out = approve_click(&rt, &bk, "a").unwrap();
        assert_eq!(out["proposal"]["state"], "executed", "{out}");
        assert!(
            out.get("unchanged").is_none() && out.get("existing").is_none(),
            "{out}"
        );
        assert!(out.get("awaiting_approval").is_none(), "{out}");
        assert_one_feed_one_archive_on_b_only(&root, &g, &m);
        // The same click again (same request id) runs nothing more.
        let again = approve_click(&rt, &bk, "a").unwrap();
        assert_eq!(again["unchanged"], true, "{again}");
        assert_one_feed_one_archive_on_b_only(&root, &g, &m);
        uninstall();
    }

    #[test]
    fn user_approved_run_item_runs_the_edited_buckets_steps_for_an_email_whose_proposal_went_stale_by_a_bucket_edit(
    ) {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (g, m, root, rt, bk) = stale_training(
            feed_archive("what failed"),
            Some(feed_archive("what broke")),
        );
        let out = approve_click(&rt, &bk, "a").unwrap();
        assert_eq!(out["proposal"]["state"], "executed", "{out}");
        assert_eq!(
            out["proposal"]["bucket_revision"],
            revision_hash(&bk),
            "runs the CURRENT revision: {out}"
        );
        assert_one_feed_one_archive_on_b_only(&root, &g, &m);
        let again = approve_click(&rt, &bk, "a").unwrap();
        assert_eq!(again["unchanged"], true, "{again}");
        assert_one_feed_one_archive_on_b_only(&root, &g, &m);
        uninstall();
    }

    /// A click's own held proposal (same request id, so the same manual id) that later went stale must not answer `unchanged`: the next Approve revives it in place.
    #[test]
    fn user_approved_run_item_revives_its_own_stale_manual_proposal_with_the_same_request_id() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (g, m, root, rt, bk) = stale_training(feed_archive("what failed"), None);
        // An un-approved run for this request id files the held manual proposal.
        let held = crate::scout_auto::host_call(
            &rt,
            "scout_auto_run_item",
            &json!({"bucket_id": "feed", "revision": revision_hash(&bk), "item_id": "a", "request_id": "scout-approve-feed-a"}),
        )
        .unwrap();
        assert_eq!(held["awaiting_approval"], true, "{held}");
        let manual_id = held["proposal"]["id"].as_str().unwrap().to_owned();
        mark_all_stale(&root);
        let n = proposals(&root).len();
        let out = approve_click(&rt, &bk, "a").unwrap();
        assert_eq!(out["proposal"]["state"], "executed", "{out}");
        assert_eq!(out["proposal"]["id"], manual_id, "{out}");
        assert_eq!(
            proposals(&root).len(),
            n,
            "revived in place, no duplicate id"
        );
        assert_eq!(
            proposals(&root)
                .iter()
                .filter(|x| x.id == manual_id)
                .count(),
            1
        );
        assert_one_feed_one_archive_on_b_only(&root, &g, &m);
        uninstall();
    }

    /// Config dependency: the archive only happens when the bucket has an Archive step.
    #[test]
    fn user_approved_run_item_with_only_a_feed_step_posts_to_the_feed_and_never_modifies_gmail() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let feed_only = json!([{"id":"st1","kind":"feed","label":"Feed","detail":"what failed"}]);
        let (g, m, root, rt, bk) = stale_training(feed_only, None);
        let out = approve_click(&rt, &bk, "a").unwrap();
        assert_eq!(out["proposal"]["state"], "executed", "{out}");
        assert_eq!(feed_entries(&root).len(), 1);
        assert!(
            archive_modifies(&m).is_empty(),
            "no Gmail modify without an Archive step: {:?}",
            m.slugs()
        );
        assert!(!wrote_mailbox(&m), "{:?}", m.slugs());
        assert!(g.labels("ca_1", "aa11").contains(&"INBOX".to_owned()));
        let again = approve_click(&rt, &bk, "a").unwrap();
        assert_eq!(again["unchanged"], true, "{again}");
        assert_eq!(feed_entries(&root).len(), 1);
        assert!(!wrote_mailbox(&m));
        uninstall();
    }

    // ---------------------------------------------------------------- form_draft (scout_form_draft.rs)

    use crate::scout_form_draft::harness as fd;
    const MODEL_EDU: &str = r#"{"choices":[{"message":{"content":"{\"decision\":\"draft\",\"reason\":\"ok\",\"first_name\":\"Dana\",\"audience\":\"educator\",\"notes_sentence\":null}"}}]}"#;

    fn fd_steps(extra: Value) -> Value {
        let mut steps = vec![json!({"id":"st1","kind":"form_draft","label":"Draft a form reply","tool":"Gmail","skillName": fd::SKILL})];
        steps.extend(extra.as_array().cloned().unwrap_or_default());
        json!(steps)
    }
    /// A services-Gmail bucket on the form mail, the fake mailbox and the fake model server, activated in `mode`.
    fn fd_world(
        extra: Value,
        mut cfg: fd::Cfg,
        mode: ActMode,
    ) -> (PathBuf, Runtime, Arc<MockConnector>, crate::openrouter::tests::Reqs, Value) {
        cfg.listing = vec![msg("aa11", "bb22", &format!("Contact <{}>", fd::FORM_FROM), fd::SUBJECT, "2026-11-22T10:00:00Z")];
        let b = bucket(fd::BUCKET, 1, fd::FORM_FROM, fd_steps(extra));
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        fd::write_files(&root, &cfg);
        let m = fd::mock(&cfg);
        install(m.clone());
        let (base, _, reqs) = crate::openrouter::tests::serve_full(vec![("/chat/completions", 200, MODEL_EDU)]);
        crate::openrouter::set_test_base(&root, &base);
        crate::openrouter::OpenRouter::new(&root).set_key(Some("sk-or-test")).unwrap();
        activate(&root, &b, mode);
        (root, rt, m, reqs, b)
    }
    fn undo_entries(root: &Path) -> Vec<UndoEntry> {
        read_vec(root, "undo.json").unwrap()
    }

    #[test]
    fn form_draft_in_automatic_drafts_once_and_a_second_sync_does_nothing_more() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (root, rt, m, reqs, _b) = fd_world(json!([]), fd::Cfg::default(), ActMode::Automatic);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!((out["proposed"].clone(), out["executed"].clone()), (json!(0), json!(1)), "{out}");
        let p = proposals(&root);
        assert_eq!(p.len(), 1);
        assert_eq!((p[0].state, p[0].held_reason.clone()), (PropState::Executed, None), "{:?}", p[0].results);
        assert_eq!(p[0].decided_by.as_deref(), Some("automatic"));
        assert_eq!(fd::creates(&m), 1);
        assert_eq!(p[0].results[0].evidence.as_ref().unwrap()["outcome"], "drafted");
        assert_eq!(p[0].results[0].evidence.as_ref().unwrap()["to"], fd::REQUESTER);
        // The model was asked once, with the host's default chat model, and the requester's words only inside the fence.
        {
            let r = reqs.lock().unwrap();
            assert_eq!(r.len(), 1);
            let body: Value = serde_json::from_str(&r[0].2).unwrap();
            assert_eq!(body["model"], crate::openrouter::DEFAULT_CHAT_MODEL);
            assert!(body["messages"][1]["content"].as_str().unwrap().contains("<<<UNTRUSTED_EMAIL"));
        }
        // The undo ledger deletes the draft.
        let u = undo_entries(&root);
        assert_eq!(u.len(), 1);
        assert_eq!(u[0].steps[0].kind, "form_draft");
        assert!(u[0].steps[0].reversible);
        assert_eq!(u[0].steps[0].undo, Some(json!({"kind": "delete_draft", "account": "me@x.com", "draft_id": "r111"})));
        assert_eq!(u[0].steps[0].note, format!("Draft created for {}", fd::REQUESTER));
        assert_eq!(items(&root)[0]["status"], "handled");
        // A second sync neither proposes nor drafts again.
        let again = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!((again["proposed"].clone(), again["executed"].clone()), (json!(0), json!(0)), "{again}");
        assert_eq!((proposals(&root).len(), fd::creates(&m)), (1, 1));
        // Replaying the executed step's host operation under its request id creates no second draft either.
        let prop = &proposals(&root)[0];
        let rid = super::super::run_request_id(&prop.id, "st1");
        let claim = operations::by_request_id(&root, &rid).unwrap().unwrap();
        assert_eq!(claim.tool, "services_gmail_form_draft");
        // The operations envelope finds the executed claim for this request id and hands back its outcome without running the closure.
        let mut args = prop.actions[0].exec_args.clone();
        args["request_id"] = json!(rid);
        let ctx = crate::mcp::Context { project: None, thread: None };
        let by = operations::ScoutExecRef { bucket_id: fd::BUCKET.into(), bucket_mode: "automatic".into(), approval_origin: "automatic".into(), proposal_id: prop.id.clone() };
        let replay = operations::run_with_scout(&rt, "services_gmail_form_draft", args, &ctx, Some(by), |_| panic!("the draft step ran a second time")).unwrap();
        assert_eq!(replay["replayed"], json!(true), "{replay}");
        assert_eq!(fd::creates(&m), 1, "a replay drafted again");
        uninstall();
    }

    #[test]
    fn form_draft_in_training_waits_for_the_owner_and_then_runs_once() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let (root, rt, m, _reqs, _b) = fd_world(json!([]), fd::Cfg::default(), ActMode::Training);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!((out["proposed"].clone(), out["executed"].clone()), (json!(1), json!(0)), "{out}");
        let p = proposals(&root);
        assert_eq!((p[0].state, p[0].held_reason.as_deref()), (PropState::Pending, Some(super::super::TRAINING_HELD)));
        assert_eq!(fd::creates(&m), 0);
        assert!(m.slugs().iter().all(|s| !s.starts_with("UPLOAD") && s != "GMAIL_CREATE_EMAIL_DRAFT"), "{:?}", m.slugs());
        respond_inner(&rt, &p[0].id, true, None).unwrap();
        assert_eq!(proposals(&root)[0].state, PropState::Executed);
        assert_eq!(fd::creates(&m), 1);
        let _ = respond_inner(&rt, &p[0].id, true, None);
        assert_eq!(fd::creates(&m), 1, "approving twice drafted twice");
        uninstall();
    }

    #[test]
    fn form_draft_does_not_loosen_the_skill_and_send_holds() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        // A skill step in the same bucket still holds the whole proposal.
        let skill_dir = |root: &Path| {
            let d = root.join("scout-v6/scout-skills").join(fd::BUCKET).join("tone");
            fs::create_dir_all(&d).unwrap();
            fs::write(d.join("SKILL.md"), "Be kind.").unwrap();
        };
        let (root, rt, m, _r, _b) = {
            let b = bucket(fd::BUCKET, 1, fd::FORM_FROM, fd_steps(json!([{"id":"st2","kind":"use_skill","label":"Tone","skillName":"tone"}])));
            // No usable date on the listing row: the received time is unknown, so the skill step can never auto-start.
            let mut undated = msg("aa11", "bb22", &format!("Contact <{}>", fd::FORM_FROM), fd::SUBJECT, "2026-11-22T10:00:00Z");
            undated.as_object_mut().unwrap().remove("messageTimestamp");
            let cfg = fd::Cfg { listing: vec![undated], ..fd::Cfg::default() };
            let (root, rt) = setup(json!([]), vec![b.clone()]);
            fd::write_files(&root, &cfg);
            skill_dir(&root);
            let m = fd::mock(&cfg);
            install(m.clone());
            activate(&root, &b, ActMode::Automatic);
            (root, rt, m, (), b)
        };
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!((p[0].state, p[0].held_reason.as_deref()), (PropState::Pending, Some("Skill steps always wait for your approval")));
        assert_eq!(fd::creates(&m), 0);
        uninstall();
        // A send step in the same bucket holds it with the send rule.
        let (root, rt, m, _r, _b) = fd_world(json!([{"id":"st2","kind":"send","label":"Send","detail":"Thanks"}]), fd::Cfg::default(), ActMode::Automatic);
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!((p[0].state, p[0].held_reason.as_deref()), (PropState::Pending, Some(super::steps::SEND_HELD)), "{:?}", p[0]);
        assert_eq!(fd::creates(&m), 0);
        assert!(!m.slugs().iter().any(|s| s.contains("SEND") || s.contains("REPLY")), "{:?}", m.slugs());
        uninstall();
    }

    #[test]
    fn a_hold_at_execution_fails_the_step_loudly_and_writes_nothing() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let cfg = fd::Cfg { reply_to: vec![], ..fd::Cfg::default() };
        let (root, rt, m, reqs, _b) = fd_world(json!([]), cfg, ActMode::Automatic);
        run(&rt, SyncOptions { propose: true }).unwrap();
        let p = proposals(&root);
        assert_eq!(p[0].state, PropState::Failed, "{:?}", p[0]);
        assert_eq!(p[0].results[0].state, "failed");
        let e = p[0].results[0].error.as_deref().unwrap();
        assert!(e.starts_with("Held for you: ") && e.contains("0 Reply-To addresses") && e.ends_with("No draft was created."), "{e}");
        assert_eq!(fd::creates(&m), 0);
        assert!(reqs.lock().unwrap().is_empty(), "the model must not be asked");
        assert!(m.slugs().iter().all(|s| matches!(s.as_str(), "GMAIL_FETCH_EMAILS" | "GMAIL_GET_PROFILE" | "GMAIL_FETCH_MESSAGE_BY_THREAD_ID")), "{:?}", m.slugs());
        assert_eq!(items(&root)[0]["status"], "needs_review");
        uninstall();
    }

    #[test]
    fn plan_actions_for_form_draft_carries_only_ids_and_needs_a_skill_and_ids() {
        let b: Bucket = serde_json::from_value(bucket(fd::BUCKET, 1, fd::FORM_FROM, fd_steps(json!([])))).unwrap();
        let item = json!({"externalId": "aa11", "externalThreadId": "bb22", "title": "t", "from": {"email": fd::FORM_FROM}});
        let Plan::Actions { actions, .. } = plan_actions(&b, &item, "me@x.com") else { panic!("not planned") };
        assert_eq!(actions[0]["args"], json!({"account": "me@x.com", "thread_id": "bb22", "message_id": "aa11", "skill": fd::SKILL}));
        assert_eq!(actions[0]["account"], "me@x.com");
        for (label, bad) in [("no thread", json!({"externalId": "aa11"})), ("no message", json!({"externalThreadId": "bb22"}))] {
            let Plan::NeedsAgent(why) = plan_actions(&b, &bad, "me@x.com") else { panic!("{label}") };
            assert!(why.contains("no thread id or message id"), "{label}: {why}");
        }
        let mut no_skill = b.clone();
        no_skill.steps[0].skill_name = None;
        let Plan::NeedsAgent(why) = plan_actions(&no_skill, &item, "me@x.com") else { panic!() };
        assert!(why.contains("no form-draft skill"), "{why}");
    }

    // ------------------------------------------------------------------ skill auto-start (genuinely new mail only)

    /// Received time of `news(..)` (2026-11-22T10:00:00Z) in ms.
    const NEWS_MS: i64 = 1_795_341_600_000;
    const SKILL_ONLY: &str =
        r#"[{"id":"st1","kind":"use_skill","label":"Write post","skillName":"post"}]"#;

    /// A mailbox that lists `messages` and serves their threads (the skill launch reads the email).
    fn skill_mailbox(messages: Vec<Value>) -> Arc<MockConnector> {
        MockConnector::new(
            &["me@x.com"],
            Box::new(move |slug, args| match slug {
                "GMAIL_FETCH_EMAILS" => Ok(json!({"messages": messages.clone()})),
                "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" | "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" => {
                    let id = args["thread_id"]
                        .as_str()
                        .or_else(|| args["message_id"].as_str())
                        .unwrap_or("aa11")
                        .to_owned();
                    Ok(json!({"threadId": id, "messages": [{"messageId": id, "threadId": id, "sender": "News <n@n.example>", "to": "me@x.com", "subject": "Weekly digest", "messageText": "hello", "messageTimestamp": "2026-11-22T10:00:00Z"}]}))
                }
                _ => Ok(json!({})),
            }),
        )
    }
    fn write_skill_files(root: &Path, bucket: &str) {
        let d = root.join("scout-v6/scout-skills").join(bucket).join("post");
        fs::create_dir_all(&d).unwrap();
        fs::write(d.join("SKILL.md"), "Write a post.").unwrap();
    }
    fn add_agent(rt: &Runtime) {
        rt.scenario_db(|db| {
            db.accounts.push(serde_json::from_value(json!({"id":"acct","name":"A","provider":"nonesuch","color":"blue"})).unwrap());
            db.projects.push(serde_json::from_value(json!({"id":"p","name":"P","path":"/tmp","color":"blue","policy":"fixed","account":"acct","last":null})).unwrap());
        });
    }
    fn activate_at(root: &Path, b: &Value, mode: ActMode, at: i64, paused: bool) {
        activate(root, b, mode);
        let mut acts: Vec<Activation> = read_vec(root, "activations.json").unwrap();
        for a in acts.iter_mut().filter(|a| a.bucket_id == b["id"].as_str().unwrap()) {
            a.activated_at = at;
            a.paused = paused;
            a.account = Some("acct".into());
        }
        write_vec(root, "activations.json", &acts).unwrap();
    }
    /// Env with one skill bucket `sk` (plus the skill on disk) and the agent account.
    fn skill_env(steps: &str, mode: ActMode, at: i64) -> (PathBuf, Runtime, Value) {
        let b = bucket("sk", 1, "n@n.example", serde_json::from_str(steps).unwrap());
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        write_skill_files(&root, "sk");
        add_agent(&rt);
        activate_at(&root, &b, mode, at, false);
        (root, rt, b)
    }
    fn skill_thread_ids(rt: &Runtime) -> Vec<String> {
        rt.snapshot()
            .sessions
            .iter()
            .filter(|s| s.origin.as_ref().is_some_and(|o| o.kind == "scout_skill"))
            .map(|s| s.id.clone())
            .collect()
    }
    fn issue_markers(root: &Path) -> Vec<std::collections::BTreeMap<String, String>> {
        read_vec::<Issue>(root, "issues.json")
            .unwrap()
            .into_iter()
            .map(|i| i.skill_runs)
            .collect()
    }
    /// The sync's per-item path, called directly (a replayed or concurrent delivery of the same message).
    fn redeliver(rt: &Runtime, root: &Path, bid: &str) -> Disposition {
        let buckets = load_buckets(root).unwrap();
        let item = items(root)
            .into_iter()
            .find(|i| i["ownerBucketId"] == bid)
            .unwrap();
        propose_for_item(
            rt,
            root,
            &item,
            bid,
            &buckets,
            &mut Services::new(root),
            &mut Tally::default(),
            false,
        )
    }
    /// The async failure of the never-signing-in test agent settles the proposal; wait for it so manual edits cannot race it.
    fn settle(root: &Path) {
        for _ in 0..200 {
            if proposals(root).iter().all(|p| p.state != PropState::Executing) {
                return;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
    }

    #[test]
    fn new_mail_after_activation_in_an_automatic_skill_bucket_starts_exactly_one_guarded_skill_thread() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Automatic, NEWS_MS - 1);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        let threads = skill_thread_ids(&rt);
        assert_eq!(threads.len(), 1, "{out}");
        let snap = rt.snapshot();
        let s = snap.sessions.iter().find(|s| s.id == threads[0]).unwrap();
        assert_eq!(s.origin.as_ref().unwrap().kind, "scout_skill");
        assert!(!s.options.restricted);
        let issue = read_vec::<Issue>(&root, "issues.json").unwrap().remove(0);
        assert_eq!(
            s.options.request_id.as_deref(),
            Some(format!("scout-skill-auto-{}-st1", issue.id).as_str()),
            "the request key hangs on the issue, not the proposal"
        );
        assert_eq!(issue.skill_runs.get("st1"), Some(&threads[0]));
        let p = proposals(&root);
        assert_eq!(p.len(), 1);
        assert_eq!(p[0].approval_origin, ApprovalOrigin::Automatic);
        assert!(p[0].held_reason.is_none(), "{:?}", p[0].held_reason);
        // The thread is guarded: mail send is refused, a draft tool only ever prompts.
        use crate::scout_safeguard as sg;
        assert!(sg::is_guarded(s));
        assert!(sg::is_guarded_thread(&rt, Some(&threads[0])));
        assert!(sg::gate(&rt, "freddai_mail_send", Some(&threads[0])).is_err());
        assert!(sg::gate(&rt, "freddai_gmail_send", Some(&threads[0])).is_err());
        assert_eq!(sg::tool_policy("freddai_gmail_draft_create"), sg::ToolPolicy::Prompt);
        assert!(sg::gate(&rt, "freddai_gmail_draft_create", Some(&threads[0])).is_ok());
        assert!(items(&root)[0].get("needsAgent").is_none(), "an auto-started skill needs nobody");
        uninstall();
    }

    #[test]
    fn a_replayed_delivery_and_later_syncs_never_start_a_second_thread_or_file_a_proposal() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Automatic, NEWS_MS - 1);
        run(&rt, SyncOptions { propose: true }).unwrap();
        settle(&root);
        let before = proposals(&root).len();
        // Same message again: a later sync (overlap re-fetch) and the per-item path called directly.
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(matches!(redeliver(&rt, &root, "sk"), Disposition::Skipped(_)));
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(skill_thread_ids(&rt).len(), 1);
        assert_eq!(proposals(&root).len(), before);
        assert!(proposals(&root).iter().all(|p| p.state != PropState::Pending));
        uninstall();
    }

    #[test]
    fn two_deliveries_of_one_message_at_once_start_one_thread() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mailbox = skill_mailbox(vec![news("aa11")]);
        install(mailbox.clone());
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Automatic, NEWS_MS - 1);
        // Put the message in the inbox owned by the bucket, without proposing yet (fetch + match only).
        run(&rt, SyncOptions { propose: false }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty());
        let barrier = std::sync::Barrier::new(2);
        std::thread::scope(|sc| {
            for _ in 0..2 {
                sc.spawn(|| {
                    // The mock connector is per thread.
                    install(mailbox.clone());
                    barrier.wait();
                    redeliver(&rt, &root, "sk");
                    uninstall();
                });
            }
        });
        assert_eq!(skill_thread_ids(&rt).len(), 1);
        assert_eq!(proposals(&root).len(), 1);
        uninstall();
    }

    #[test]
    fn editing_the_bucket_after_the_run_and_syncing_again_keeps_one_thread() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt, b) = skill_env(SKILL_ONLY, ActMode::Automatic, NEWS_MS - 1);
        run(&rt, SyncOptions { propose: true }).unwrap();
        settle(&root);
        assert_eq!(skill_thread_ids(&rt).len(), 1);
        // Edit: new revision, so a new proposal id would be filed for the same message.
        let mut edited = b.clone();
        edited["name"] = json!("Bucket sk (edited)");
        edited["steps"][0]["label"] = json!("Write post v2");
        crate::scout_auto::write_creating(
            root.join("scout-v6/scout-buckets.json"),
            json!({"version": 2, "buckets": [edited]}).to_string(),
        )
        .unwrap();
        // The proposal of the old revision is stale; the owner's bucket still has an activation.
        let first = proposals(&root);
        mark_stale(&root, None, "").unwrap();
        assert_eq!(first.len(), 1);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(matches!(redeliver(&rt, &root, "sk"), Disposition::Skipped(_) | Disposition::Proposed | Disposition::Executed));
        assert_eq!(skill_thread_ids(&rt).len(), 1, "a bucket edit started a second skill thread");
        assert_eq!(
            proposals(&root).iter().filter(|p| p.state == PropState::Pending).count(),
            0,
            "an attention-seeking proposal was filed for a skill that already ran"
        );
        uninstall();
    }

    #[test]
    fn a_crash_between_claim_and_launch_is_completed_once_by_the_next_sync() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Automatic, NEWS_MS - 1);
        run(&rt, SyncOptions { propose: true }).unwrap();
        settle(&root);
        let first = skill_thread_ids(&rt);
        assert_eq!(first.len(), 1);
        // Simulate the crash: marker only "claimed", the proposal approved but with no step result, no thread in the runtime.
        let iid = read_vec::<Issue>(&root, "issues.json").unwrap()[0].id.clone();
        set_issue(&root, &iid, |i| {
            i.skill_runs.insert("st1".into(), "claimed".into());
        })
        .unwrap();
        let pid = proposals(&root)[0].id.clone();
        update_proposal(&root, &pid, |p| {
            p.state = PropState::Executing;
            p.results.clear();
            p.run_thread = None;
        })
        .unwrap();
        rt.scenario_db(|db| db.sessions.retain(|s| s.origin.as_ref().is_none_or(|o| o.kind != "scout_skill")));
        assert!(skill_thread_ids(&rt).is_empty());
        run(&rt, SyncOptions { propose: true }).unwrap();
        let after = skill_thread_ids(&rt);
        assert_eq!(after.len(), 1, "the interrupted launch was not completed");
        assert_eq!(issue_markers(&root)[0].get("st1"), Some(&after[0]));
        settle(&root);
        // A further sync launches nothing.
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(skill_thread_ids(&rt), after);
        uninstall();
    }

    #[test]
    fn a_crash_after_the_launch_but_before_the_marker_is_healed_without_a_second_thread() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Automatic, NEWS_MS - 1);
        run(&rt, SyncOptions { propose: true }).unwrap();
        settle(&root);
        let first = skill_thread_ids(&rt);
        let iid = read_vec::<Issue>(&root, "issues.json").unwrap()[0].id.clone();
        set_issue(&root, &iid, |i| {
            i.skill_runs.insert("st1".into(), "claimed".into());
        })
        .unwrap();
        let pid = proposals(&root)[0].id.clone();
        update_proposal(&root, &pid, |p| {
            p.state = PropState::Executing;
            p.results.clear();
            p.run_thread = None;
        })
        .unwrap();
        // The thread exists in the runtime (the launch returned), the request key dedupes the replayed launch.
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(skill_thread_ids(&rt), first);
        assert_eq!(issue_markers(&root)[0].get("st1"), Some(&first[0]));
        uninstall();
    }

    #[test]
    fn a_sync_with_no_matching_mail_starts_nothing_and_files_nothing() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let other = msg("zz99", "zz99", "Other <o@o.example>", "Hi", "2026-11-22T10:00:00Z");
        install(skill_mailbox(vec![other]));
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Automatic, 0);
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(out["matched"], 0, "{out}");
        assert!(skill_thread_ids(&rt).is_empty());
        assert!(proposals(&root).is_empty());
        uninstall();
        install(skill_mailbox(vec![]));
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty() && proposals(&root).is_empty());
        uninstall();
    }

    #[test]
    fn mail_received_before_the_activation_is_ignored_for_skill_steps_fresh_and_in_backfill() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        // Fresh path: the message predates the activation.
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Automatic, NEWS_MS + 60_000);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty());
        assert!(proposals(&root).is_empty(), "{:?}", proposals(&root));
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty() && proposals(&root).is_empty());
        uninstall();
        // Backfill path: old open mail already owned by the bucket (Automatic and Training alike).
        for mode in [ActMode::Automatic, ActMode::Training] {
            install(skill_mailbox(vec![news("aa11")])); // still listed: not reconciled away, and not new either
            let b = no_rules(bucket("sk", 1, "x", serde_json::from_str(SKILL_ONLY).unwrap()));
            let mut it = owned_open("a", "aa11", "sk");
            it["receivedAt"] = json!(NEWS_MS);
            let (root, rt) = setup(json!([it]), vec![b.clone()]);
            write_skill_files(&root, "sk");
            add_agent(&rt);
            activate_at(&root, &b, mode, NEWS_MS + 1, false);
            run(&rt, SyncOptions { propose: true }).unwrap();
            assert!(skill_thread_ids(&rt).is_empty());
            assert!(proposals(&root).is_empty(), "{mode:?}: {:?}", proposals(&root));
            uninstall();
        }
    }

    #[test]
    fn a_disabled_bucket_no_activation_or_a_paused_activation_starts_no_skill_thread() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        // Disabled.
        install(skill_mailbox(vec![news("aa11")]));
        let mut b = bucket("sk", 1, "n@n.example", serde_json::from_str(SKILL_ONLY).unwrap());
        b["enabled"] = json!(false);
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        write_skill_files(&root, "sk");
        add_agent(&rt);
        activate_at(&root, &b, ActMode::Automatic, 0, false);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty() && proposals(&root).is_empty());
        uninstall();
        // No activation.
        install(skill_mailbox(vec![news("aa11")]));
        let b = bucket("sk", 1, "n@n.example", serde_json::from_str(SKILL_ONLY).unwrap());
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        write_skill_files(&root, "sk");
        add_agent(&rt);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty() && proposals(&root).is_empty());
        uninstall();
        // Paused.
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt) = setup(json!([]), vec![b.clone()]);
        write_skill_files(&root, "sk");
        add_agent(&rt);
        activate_at(&root, &b, ActMode::Automatic, 0, true);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty() && proposals(&root).is_empty());
        uninstall();
    }

    #[test]
    fn training_mode_keeps_the_held_proposal_and_starts_no_skill_thread() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Training, NEWS_MS - 1);
        run(&rt, SyncOptions { propose: true }).unwrap();
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty());
        let p = proposals(&root);
        assert_eq!(
            (p.len(), p[0].state, p[0].held_reason.as_deref()),
            (1, PropState::Pending, Some("Training: waits for your approval"))
        );
        uninstall();
    }

    #[test]
    fn an_unknown_received_date_is_held_never_auto_started() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let mut undated = news("aa11");
        undated.as_object_mut().unwrap().remove("messageTimestamp");
        install(skill_mailbox(vec![undated]));
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Automatic, 0);
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty());
        assert_eq!(items(&root)[0]["receivedAtAssumed"], true);
        let p = proposals(&root);
        assert_eq!(
            (p.len(), p[0].state, p[0].held_reason.as_deref()),
            (1, PropState::Pending, Some("Skill steps always wait for your approval"))
        );
        uninstall();
    }

    #[test]
    fn a_failed_skill_run_retried_by_the_owner_reuses_the_same_thread() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Automatic, NEWS_MS - 1);
        run(&rt, SyncOptions { propose: true }).unwrap();
        let threads = skill_thread_ids(&rt);
        assert_eq!(threads.len(), 1);
        let pid = proposals(&root)[0].id.clone();
        // The run failed (the test agent cannot sign in; make it explicit and settle the proposal).
        rt.scenario_db(|db| {
            let s = db.sessions.iter_mut().find(|s| s.id == threads[0]).unwrap();
            s.status = "failed".into();
            s.error = Some("boom".into());
        });
        let _ = resume_skill_proposal(&rt, &pid);
        settle(&root);
        let p = proposals(&root).remove(0);
        assert!(matches!(p.state, PropState::Failed | PropState::Partial), "{:?}", p.state);
        assert_eq!(p.results[0].state, "failed");
        // No automatic retry by later syncs.
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(skill_thread_ids(&rt), threads);
        // The owner's Retry answers with the same thread.
        let _ = respond_inner(&rt, &pid, true, None);
        assert_eq!(skill_thread_ids(&rt), threads, "Retry created a second thread");
        assert_eq!(issue_markers(&root)[0].get("st1"), Some(&threads[0]));
        uninstall();
    }

    #[test]
    fn a_failed_auto_launch_is_recorded_on_the_proposal_and_never_retried_by_sync() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt, _b) = skill_env(SKILL_ONLY, ActMode::Automatic, NEWS_MS - 1);
        // A provider Freddai cannot make ask first: the launch is refused.
        rt.scenario_db(|db| db.accounts[0].provider = "gemini".into());
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty(), "{out}");
        let p = proposals(&root).remove(0);
        assert_eq!(p.results[0].state, "failed", "{:?}", p.results);
        assert!(p.results[0].error.as_deref().is_some_and(|e| !e.is_empty()));
        run(&rt, SyncOptions { propose: true }).unwrap();
        run(&rt, SyncOptions { propose: true }).unwrap();
        assert!(skill_thread_ids(&rt).is_empty());
        assert_eq!(proposals(&root).len(), 1);
        uninstall();
    }

    #[test]
    fn a_bucket_with_only_a_log_step_behaves_exactly_as_before() {
        let _s = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        install(skill_mailbox(vec![news("aa11")]));
        let (root, rt, _b) = skill_env(
            r#"[{"id":"st1","kind":"log","label":"Log it"}]"#,
            ActMode::Automatic,
            NEWS_MS - 1,
        );
        let out = run(&rt, SyncOptions { propose: true }).unwrap();
        assert_eq!(
            (out["matched"].clone(), out["proposed"].clone(), out["executed"].clone()),
            (json!(1), json!(0), json!(0)),
            "{out}"
        );
        assert!(proposals(&root).is_empty() && skill_thread_ids(&rt).is_empty());
        uninstall();
    }
}
