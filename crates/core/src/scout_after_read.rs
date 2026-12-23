//! "Only after marked as read" (`Bucket.onlyAfterRead`).
//!
//! The mailbox steps of such a bucket ([`DEFERRED_KINDS`]) never run on unread mail. `continue_host` runs every other step
//! at its normal time and in its order (a `notify` still notifies at once), marks each mailbox step `running` with evidence
//! `{"waiting_for": "read"}`, and [`park`]s the proposal: state `Executing`, issue `Executing`, the item keeps its status
//! and gets one "Waiting until this is marked as read" line. Nothing here ever changes read state.
//!
//! The parked proposal is the deferral: it blocks a second proposal for the item (`blocks_new_proposal`, [`parked_for`]),
//! keeps its approval origin for the guard, and its steps keep their request ids (idempotency claims). Whether a pass may
//! run the mailbox steps is decided ONLY by a fresh provider lookup made for that pass ([`ReadNow`]); nothing on disk can
//! release them. `scout-automation/after-read.json` is bookkeeping ([`Record`]): where to look the thread up, check
//! counters, the error last shown (so it is shown once per new text), and when a read was last seen.
//!
//! [`revisit_all`] runs on every `sync_now` and from the host timer (`scout_newsletter_poll`, every 15 minutes). For each
//! parked proposal (one at a time per proposal: the `InFlight` guard skill resumes use) it re-checks the bucket and the
//! execution guard, looks the thread up BY ID at the provider (`scout_mail::thread`, the call `read_thread` uses), and:
//! read -> the mailbox steps run through `continue_host` (the normal path: guard, claims, feed-failed-keeps-in-inbox,
//! undo, timeline, failure state); unread -> nothing; unknown -> nothing, the error is surfaced; gone -> the deferral ends.
//! Only definite answers end a deferral; anything that cannot be read keeps it parked and is reported.
use super::*;

/// Step kinds that wait for the read. Every other kind runs at its normal time.
pub(crate) const DEFERRED_KINDS: [&str; 5] = ["archive", "delete", "label", "unsubscribe", "feed"];
const FILE: &str = "after-read.json";
/// The item line written once, when a run first parks.
pub(crate) const WAITING_LINE: &str = "Waiting until this is marked as read";
/// The item line written when the provider could not say whether the thread was read (detail: the error).
pub(crate) const UNKNOWN_LINE: &str = "Could not check whether this was read";
/// The item line written when a deferral ends without running its steps (detail: why).
pub(crate) const ENDED_LINE: &str = "Stopped waiting for this to be read";
/// Result error of a waiting step when an earlier step of the same pass failed: the owner's retry checks the read again.
pub(super) const SKIPPED_AFTER_FAILURE: &str =
    "Not run: an earlier step failed; it waits until this is marked as read";
pub(super) const AGENT_MAILBOX: &str = "\"Only after marked as read\" needs this mailbox connected through the services connector, so Freddai can wait for the read itself; nothing was run";

pub(crate) fn is_deferred_kind(kind: &str) -> bool {
    DEFERRED_KINDS.contains(&kind)
}
pub(super) fn waiting_result(step_id: &str) -> StepResult {
    StepResult {
        evidence: Some(json!({"waiting_for": "read"})),
        ..StepResult::new(step_id, None, "running")
    }
}
pub(crate) fn is_waiting(r: &StepResult) -> bool {
    r.state == "running"
        && r.evidence
            .as_ref()
            .is_some_and(|e| e["waiting_for"] == "read")
}
/// Ends every waiting result as `skipped` with `why`.
pub(super) fn skip_waiting(results: &mut [StepResult], why: &str) {
    for r in results.iter_mut().filter(|r| is_waiting(r)) {
        *r = StepResult {
            error: Some(why.to_owned()),
            ..StepResult::new(&r.step_id, None, "skipped")
        };
    }
}
/// Evidence of an archive step that was already satisfied: the user archived the (read) thread first; no provider call.
pub(super) fn already_archived() -> Value {
    json!({"already_out_of_inbox": true})
}
pub(super) fn is_already_archived(evidence: &Value) -> bool {
    evidence["already_out_of_inbox"] == json!(true)
}

// ------------------------------------------------------------------ record

/// One deferral's bookkeeping in `scout-automation/after-read.json` (the proposal itself is the source of truth).
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct Record {
    pub proposal_id: String,
    pub bucket_id: String,
    pub item_id: String,
    pub account: String,
    /// Provider thread id (looked up by id); else the message id is used.
    pub thread_id: Option<String>,
    pub message_id: String,
    pub since: i64,
    #[serde(default)]
    pub checks: u64,
    #[serde(default)]
    pub last_checked_at: Option<i64>,
    /// `still_unread` | `unknown` | `read` | `read_out_of_inbox` | `gone`.
    #[serde(default)]
    pub last_outcome: Option<String>,
    /// The lookup error last shown on the item; a new text is shown again, the same one is not.
    #[serde(default)]
    pub last_error: Option<String>,
    /// When a lookup last found the thread read (bookkeeping only: every pass that runs a waiting step looks again).
    #[serde(default)]
    pub released_at: Option<i64>,
    /// That lookup found no message in the inbox.
    #[serde(default)]
    pub out_of_inbox: bool,
}
pub(crate) fn records(root: &Path) -> R<Vec<Record>> {
    read_vec(root, FILE)
}
pub(crate) fn record(root: &Path, proposal_id: &str) -> R<Option<Record>> {
    Ok(records(root)?
        .into_iter()
        .find(|r| r.proposal_id == proposal_id))
}
fn save_record(root: &Path, rec: &Record) -> R<()> {
    let _g = lock();
    let mut all: Vec<Record> = read_vec(root, FILE)?;
    match all.iter_mut().find(|r| r.proposal_id == rec.proposal_id) {
        Some(r) => *r = rec.clone(),
        None => all.push(rec.clone()),
    }
    write_vec(root, FILE, &all)
}
/// Drops the record of a deferral that is over.
pub(super) fn drop_record(root: &Path, proposal_id: &str) -> R<()> {
    let _g = lock();
    let mut all: Vec<Record> = read_vec(root, FILE)?;
    let n = all.len();
    all.retain(|r| r.proposal_id != proposal_id);
    if all.len() != n {
        write_vec(root, FILE, &all)?;
    }
    Ok(())
}
/// [`drop_record`] after a run already finished (its result must stand): a failure is logged by name, and the next
/// check's clean-up (which reports a failure to its caller) removes the record.
pub(super) fn drop_record_logged(root: &Path, proposal_id: &str) {
    if let Err(e) = drop_record(root, proposal_id) {
        crate::scout_log::event(
            &json!({"event": "scout.after_read.failed", "proposal": proposal_id, "reason": "record_write_failed", "error": e}),
        );
    }
}
fn item_of(root: &Path, item_id: &str) -> R<Value> {
    read_file_value(root, "scout-v6/scout-inbox.json")?
        .ok_or("scout-v6/scout-inbox.json is missing")?["items"]
        .as_array()
        .and_then(|l| l.iter().find(|i| i["id"].as_str() == Some(item_id)))
        .cloned()
        .ok_or_else(|| format!("Item {item_id} is not in scout-v6/scout-inbox.json"))
}
fn new_record(prop: &Proposal, item: &Value) -> Record {
    let s = |v: &Value| v.as_str().map(str::trim).unwrap_or("").to_owned();
    let message_id = match s(&item["externalId"]) {
        m if !m.is_empty() => m,
        _ => prop
            .item_id
            .rsplit(':')
            .next()
            .filter(|x| crate::scout_mail::is_hex_id(x))
            .unwrap_or("")
            .to_owned(),
    };
    Record {
        proposal_id: prop.id.clone(),
        bucket_id: prop.bucket_id.clone(),
        item_id: prop.item_id.clone(),
        account: s(&item["data"]["account"]).to_lowercase(),
        thread_id: Some(s(&item["externalThreadId"])).filter(|t| !t.is_empty()),
        message_id,
        since: now_ms(),
        ..Default::default()
    }
}
fn log(event: &str, rec: &Record, extra: Value) {
    let mut v = json!({"event": event, "bucket": rec.bucket_id, "item": rec.item_id, "proposal": rec.proposal_id, "account": rec.account, "thread": rec.thread_id, "checks": rec.checks});
    if let (Some(o), Some(e)) = (v.as_object_mut(), extra.as_object()) {
        o.extend(e.clone());
    }
    crate::scout_log::event(&v);
}

// ------------------------------------------------------------------ the gate inside continue_host

/// A fresh lookup of this pass found the thread read (see [`lookup`]); the deferred steps may run now.
#[derive(Debug, Clone, Copy)]
pub(crate) struct ReadNow {
    /// No message of the thread is in the inbox any more: `archive` is satisfied without a call.
    pub out_of_inbox: bool,
}

/// What `continue_host` must do about the read for this pass.
pub(super) struct Gate {
    /// Mailbox steps wait: the bucket has the condition (or the run is parked) and THIS pass saw no read.
    pub defer: bool,
    /// The read thread was already out of the inbox: `archive` is satisfied without a call.
    pub out_of_inbox: bool,
    /// An earlier pass of this run parked (its finished steps' lines are on the item already).
    pub parked_before: bool,
}
impl Gate {
    /// Decided from the proposal's own results and this pass's lookup only (no state file, so a damaged
    /// `after-read.json` can never let a step run, nor stop an unflagged bucket).
    pub(super) fn new(
        bucket: &Bucket,
        prop: &Proposal,
        prior: &[StepResult],
        read_now: Option<ReadNow>,
    ) -> Gate {
        let parked_before = prior.iter().any(is_waiting);
        let gated =
            !prop.item_id.starts_with(NOTE_ANCHOR) && (bucket.only_after_read || parked_before);
        Gate {
            defer: gated && read_now.is_none(),
            out_of_inbox: gated && read_now.is_some_and(|r| r.out_of_inbox),
            parked_before,
        }
    }
}

/// A proposal of `bucket_id` on `item_id` that is parked waiting for the read (it blocks every new one for that email).
pub(crate) fn parked_for<'a>(
    props: &'a [Proposal],
    bucket_id: &str,
    item_id: &str,
) -> Option<&'a Proposal> {
    props.iter().find(|p| {
        p.bucket_id == bucket_id
            && p.item_id == item_id
            && p.state == PropState::Executing
            && p.results.iter().any(is_waiting)
    })
}

fn has_waiting_line(it: &Map<String, Value>) -> bool {
    it.get("timeline")
        .and_then(Value::as_array)
        .is_some_and(|t| t.iter().any(|l| l["label"] == WAITING_LINE))
}

/// Ends a pass whose mailbox steps wait: the proposal stays `Executing`, the steps that ran are recorded (undo entry,
/// timeline lines), the item keeps its status and gets the waiting line once (unless it already shows it), and the record
/// is written.
pub(super) fn park(
    root: &Path,
    prop: &Proposal,
    bucket: &Bucket,
    results: Vec<StepResult>,
    ledger: Vec<UndoStep>,
    lines: Vec<String>,
    ok: usize,
) -> R<Value> {
    let waiting: Vec<String> = results
        .iter()
        .filter(|r| is_waiting(r))
        .filter_map(|r| prop.actions.iter().find(|a| a.step_id == r.step_id))
        .map(|a| a.kind.clone())
        .collect();
    update_proposal(root, &prop.id, |p| {
        p.state = PropState::Executing;
        p.results = results.clone();
    })?;
    set_issue(root, &prop.issue_id, |i| i.state = IssueState::Executing)?;
    if ok > 0 {
        write_undo(root, prop, bucket, ledger)?;
    }
    let existing = record(root, &prop.id)?;
    let again = existing.is_some();
    let rec = match existing {
        Some(r) => r,
        None => {
            let r = new_record(prop, &item_of(root, &prop.item_id)?);
            save_record(root, &r)?;
            r
        }
    };
    log(
        "scout.after_read.deferred",
        &rec,
        json!({"waiting_steps": waiting, "again": again}),
    );
    let now = now_ms();
    let written = patch_item(root, &prop.item_id, |it| {
        it.insert("proposalId".into(), json!(prop.id));
        for l in &lines {
            push_timeline(it, now, l, None);
        }
        if !has_waiting_line(it) {
            push_timeline(it, now, WAITING_LINE, Some(&bucket.name));
        }
    });
    let cur = read_vec::<Proposal>(root, "proposals.json")?
        .into_iter()
        .find(|x| x.id == prop.id)
        .ok_or("Proposal vanished")?;
    let mut out =
        json!({"proposal": public_proposal(root, &cur), "run": null, "waiting_for_read": true});
    if let Err(e) = written {
        crate::scout_log::event(
            &json!({"event": "scout_auto.item_writeback_failed", "proposal": prop.id, "item": prop.item_id, "error": e}),
        );
        out["item_error"] = json!(e);
    }
    Ok(out)
}

// ------------------------------------------------------------------ read state at the provider

#[derive(Debug, Clone, PartialEq)]
pub(crate) enum ReadState {
    /// At least one message of the thread (outside Trash and Spam) still carries `UNREAD`, in the inbox or not.
    Unread { unread: usize },
    /// No message carries `UNREAD`; `out_of_inbox`: no message is in the inbox at all.
    Read { out_of_inbox: bool },
    /// The lookup failed or the answer cannot tell. Never counts as read.
    Unknown(String),
    /// The provider's own wording for "this thread / message does not exist".
    Gone(String),
}
/// Only the provider's definite "does not exist" wording: Gmail API ("Requested entity was not found", through Composio
/// and the Google provider), IMAP and Apple Mail. Any other error, a bare HTTP 404 included, is not proof.
pub(crate) fn is_not_found(error: &str) -> bool {
    let e = error.to_lowercase();
    e.contains("requested entity was not found")
        || (e.starts_with("imap:") && e.contains("not found in all mail"))
        || (e.starts_with("apple_mail:") && e.contains("was not found in mail"))
}
/// Labels that take a message out of the conversation: an unread message there does not hold the thread.
const IGNORED: [&str; 3] = ["DRAFT", "TRASH", "SPAM"];
/// Read state of a parsed thread (`scout_mail::thread`: `messages[].labels` from the provider's `labelIds`).
pub(crate) fn classify_thread(t: &Value) -> ReadState {
    let Some(msgs) = t["messages"].as_array() else {
        return ReadState::Unknown(format!(
            "the provider answer has no messages list: {}",
            crate::scout_mail::excerpt(t)
        ));
    };
    if msgs.is_empty() {
        return ReadState::Unknown("the provider returned the thread with no messages".into());
    }
    let mut labels: Vec<Vec<&str>> = vec![];
    for m in msgs {
        let Some(l) = m["labels"].as_array() else {
            return ReadState::Unknown(format!(
                "message {} has no label list",
                m["id"].as_str().unwrap_or("?")
            ));
        };
        labels.push(l.iter().filter_map(Value::as_str).collect());
    }
    if labels.iter().all(Vec::is_empty) {
        return ReadState::Unknown(
            "no message of the thread carries labelIds, so its read state cannot be told".into(),
        );
    }
    let live: Vec<&Vec<&str>> = labels
        .iter()
        .filter(|l| !l.iter().any(|x| IGNORED.contains(x)))
        .collect();
    let unread = live.iter().filter(|l| l.contains(&"UNREAD")).count();
    if unread > 0 {
        return ReadState::Unread { unread };
    }
    ReadState::Read {
        out_of_inbox: !live.iter().any(|l| l.contains(&"INBOX")),
    }
}
/// Looks the thread up by id (read-only, the same provider call as the `read_thread` step).
fn lookup(root: &Path, rec: &Record) -> ReadState {
    let tid = rec
        .thread_id
        .as_deref()
        .filter(|t| crate::scout_mail::is_hex_id(t));
    let mid = Some(rec.message_id.as_str()).filter(|m| crate::scout_mail::is_hex_id(m));
    if tid.is_none() && mid.is_none() {
        return ReadState::Unknown("the email has no provider thread or message id".into());
    }
    if rec.account.is_empty() {
        return ReadState::Unknown("the email has no account".into());
    }
    match crate::scout_mail::thread(
        root,
        &rec.account,
        tid,
        if tid.is_some() { None } else { mid },
    ) {
        Ok(t) => classify_thread(&t),
        Err(e) if is_not_found(&e) => ReadState::Gone(e),
        Err(e) => ReadState::Unknown(e),
    }
}
fn outcome_name(s: &ReadState) -> &'static str {
    match s {
        ReadState::Unread { .. } => "still_unread",
        ReadState::Read { out_of_inbox: true } => "read_out_of_inbox",
        ReadState::Read { .. } => "read",
        ReadState::Unknown(_) => "unknown",
        ReadState::Gone(_) => "gone",
    }
}

// ------------------------------------------------------------------ the owner's retry

/// Before an owner retry of a proposal that may hold mailbox steps of such a bucket: looks at the read state now.
/// `Some` = read, the steps run in this retry; `None` = they park again (the next check surfaces an error or ends a
/// deferral of a vanished email).
pub(super) fn before_retry(root: &Path, prop: &Proposal, bucket: &Bucket) -> R<Option<ReadNow>> {
    if prop.item_id.starts_with(NOTE_ANCHOR)
        || !prop.actions.iter().any(|a| is_deferred_kind(&a.kind))
    {
        return Ok(None);
    }
    let existing = record(root, &prop.id)?;
    if !bucket.only_after_read && existing.is_none() {
        return Ok(None);
    }
    let mut rec = match existing {
        Some(r) => r,
        None => new_record(prop, &item_of(root, &prop.item_id)?),
    };
    let state = lookup(root, &rec);
    rec.checks += 1;
    rec.last_checked_at = Some(now_ms());
    rec.last_outcome = Some(outcome_name(&state).into());
    let read = match state {
        ReadState::Read { out_of_inbox } => {
            rec.released_at = Some(now_ms());
            rec.out_of_inbox = out_of_inbox;
            Some(ReadNow { out_of_inbox })
        }
        _ => None,
    };
    save_record(root, &rec)?;
    log(
        "scout.after_read.retry_checked",
        &rec,
        json!({"outcome": rec.last_outcome, "state": format!("{state:?}")}),
    );
    Ok(read)
}

// ------------------------------------------------------------------ revisits

/// Revisits every parked proposal (see the module doc). `via`: `sync` or `host_timer`. Returns counts per outcome and
/// `errors: [string]`: a state file that cannot be read (left untouched, nothing runs, every parked run stays parked) or a
/// failure while checking one run. The sync puts each into its result's `errors` as `{error: "Checking emails that
/// wait to be read: <text>"}`.
pub(crate) fn revisit_all(rt: &Runtime, via: &str) -> Value {
    let root = rt.root_dir();
    let unreadable = |what: &str, e: String| {
        crate::scout_log::event(
            &json!({"event": "scout.after_read.state_unreadable", "via": via, "file": what, "error": e}),
        );
        json!({"checked": 0, "errors": [e]})
    };
    let props = match read_vec::<Proposal>(&root, "proposals.json") {
        Ok(p) => p,
        Err(e) => return unreadable("proposals.json", e),
    };
    let ids: Vec<String> = props
        .iter()
        .filter(|p| p.state == PropState::Executing && p.results.iter().any(is_waiting))
        .map(|p| p.id.clone())
        .collect();
    // Read before anything else: a damaged file is reported, left as it is, and no parked run moves.
    let mut errors: Vec<String> = vec![];
    let recs = match records(&root) {
        Ok(r) => r,
        Err(e) => return unreadable(FILE, e),
    };
    // A record whose proposal is gone or no longer running is over (a run that finished just before a crash).
    for r in recs.iter().filter(|r| {
        !props
            .iter()
            .any(|p| p.id == r.proposal_id && p.state == PropState::Executing)
    }) {
        if let Err(e) = drop_record(&root, &r.proposal_id) {
            crate::scout_log::event(
                &json!({"event": "scout.after_read.failed", "via": via, "proposal": r.proposal_id, "reason": "record_write_failed", "error": e}),
            );
            errors.push(format!("{FILE}: {e}"));
        }
    }
    let mut counts: std::collections::BTreeMap<&'static str, u64> = Default::default();
    for id in &ids {
        let outcome = match revisit_one(rt, &root, id, via) {
            Ok(o) => o,
            Err(e) => {
                crate::scout_log::event(
                    &json!({"event": "scout.after_read.failed", "via": via, "proposal": id, "reason": "revisit_error", "error": e}),
                );
                errors.push(format!("proposal {id}: {e}"));
                "failed"
            }
        };
        *counts.entry(outcome).or_default() += 1;
    }
    let mut out = json!({"checked": ids.len()});
    for (k, n) in counts {
        out[k] = json!(n);
    }
    if !errors.is_empty() {
        out["errors"] = json!(errors);
    }
    out
}

/// Guard refusals that are a definite policy decision about this proposal (the run may never go on as it stands).
const POLICY_BLOCKS: [&str; 3] = [
    "approval_origin",
    "send_needs_user_approval",
    "out_of_scope",
];

fn revisit_one(rt: &Runtime, root: &Path, id: &str, via: &str) -> R<&'static str> {
    // One continuation at a time per proposal (shared with skill resumes): a sync and the host timer never both run it.
    let Some(_flight) = InFlight::take(root, id) else {
        crate::scout_log::event(
            &json!({"event": "scout.after_read.busy", "via": via, "proposal": id}),
        );
        return Ok("busy");
    };
    let Some(prop) = read_vec::<Proposal>(root, "proposals.json")?
        .into_iter()
        .find(|x| x.id == id)
    else {
        return Ok("skipped");
    };
    if prop.state != PropState::Executing || !prop.results.iter().any(is_waiting) {
        return Ok("skipped");
    }
    let mut rec = match record(root, id)? {
        Some(r) => r,
        None => {
            let r = new_record(&prop, &item_of(root, &prop.item_id)?);
            save_record(root, &r)?;
            r
        }
    };
    // The rule the steps were planned under must still be the bucket's rule, and the bucket must still exist and be on.
    // Only a definite answer ends the deferral; a file that cannot be read keeps it parked.
    let buckets = match load_buckets(root) {
        Ok(b) => b,
        Err(e) => return check_failed(root, &prop, &mut rec, "", "buckets_unreadable", &e, via),
    };
    let Some(bucket) = buckets.into_iter().find(|b| b.id == prop.bucket_id) else {
        return end(
            root,
            &prop,
            &rec,
            "",
            End::Cancelled,
            "the bucket was deleted",
            via,
        );
    };
    if !bucket.enabled {
        return end(
            root,
            &prop,
            &rec,
            &bucket.name,
            End::Cancelled,
            "the bucket was turned off",
            via,
        );
    }
    if revision_hash(&bucket) != prop.bucket_revision {
        let why = if bucket.only_after_read {
            "the bucket's rule changed since this email was matched; new mail follows the new rule"
        } else {
            "\"Only after marked as read\" was turned off for this bucket; new mail follows the new rule"
        };
        return end(root, &prop, &rec, &bucket.name, End::Cancelled, why, via);
    }
    let proof = match ensure_may_execute(root, id, "after_read") {
        Ok(p) => p,
        Err(b) if b.code == "bucket_paused" => {
            log(
                "scout.after_read.paused",
                &rec,
                json!({"via": via, "reason": b.message}),
            );
            return Ok("paused");
        }
        Err(b) if POLICY_BLOCKS.contains(&b.code) => {
            return end(
                root,
                &prop,
                &rec,
                &bucket.name,
                End::Cancelled,
                &b.message,
                via,
            )
        }
        Err(b) if matches!(b.code, "proposal_not_approved" | "proposal_missing") => {
            return Ok("skipped")
        }
        Err(b) => {
            return check_failed(root, &prop, &mut rec, &bucket.name, b.code, &b.message, via)
        }
    };
    // Always a fresh look: an earlier "read" (before a crash, an error or a pause) is never trusted.
    let state = lookup(root, &rec);
    rec.checks += 1;
    rec.last_checked_at = Some(now_ms());
    rec.last_outcome = Some(outcome_name(&state).into());
    let read_now = match state {
        ReadState::Unread { unread } => {
            settle_error(root, &prop, &mut rec, &bucket.name, None)?;
            log(
                "scout.after_read.still_unread",
                &rec,
                json!({"via": via, "unread": unread}),
            );
            return Ok("still_unread");
        }
        ReadState::Unknown(e) => {
            let shown = settle_error(root, &prop, &mut rec, &bucket.name, Some(&e))?;
            log(
                "scout.after_read.read_state_unknown",
                &rec,
                json!({"via": via, "reason": e, "provider_status": provider_status(&e), "surfaced": shown}),
            );
            return Ok("unknown");
        }
        ReadState::Gone(e) => {
            let why = format!("the email no longer exists in the mailbox ({e})");
            return end(root, &prop, &rec, &bucket.name, End::Gone, &why, via);
        }
        ReadState::Read { out_of_inbox } => {
            rec.released_at = Some(now_ms());
            rec.out_of_inbox = out_of_inbox;
            settle_error(root, &prop, &mut rec, &bucket.name, None)?;
            log(
                "scout.after_read.released",
                &rec,
                json!({"via": via, "out_of_inbox": out_of_inbox}),
            );
            ReadNow { out_of_inbox }
        }
    };
    let prop = read_vec::<Proposal>(root, "proposals.json")?
        .into_iter()
        .find(|x| x.id == id)
        .ok_or("Proposal vanished")?;
    match continue_host_read(rt, &prop, &bucket, &proof, false, Some(read_now)) {
        Ok(out) => {
            let state = out["proposal"]["state"]
                .as_str()
                .unwrap_or("unknown")
                .to_owned();
            if matches!(state.as_str(), "failed" | "partial") {
                let error = out["proposal"]["results"]
                    .as_array()
                    .and_then(|r| r.iter().find_map(|x| x["error"].as_str()))
                    .map(str::to_owned);
                log(
                    "scout.after_read.failed",
                    &rec,
                    json!({"via": via, "reason": "step_failed", "state": state, "error": error}),
                );
                Ok("failed")
            } else {
                log(
                    "scout.after_read.completed",
                    &rec,
                    json!({"via": via, "state": state}),
                );
                Ok("released")
            }
        }
        Err(e) => {
            // Results are saved only at the end of a pass: the proposal is still parked and the next check looks again.
            log(
                "scout.after_read.failed",
                &rec,
                json!({"via": via, "reason": "run_error", "error": e}),
            );
            Err(e)
        }
    }
}

/// A check that could not be made (a state file unreadable, the item missing from the inbox file, ...): the run stays
/// parked, the reason is shown like a lookup error (once per new text) and logged; the next check tries again.
#[allow(clippy::too_many_arguments)]
fn check_failed(
    root: &Path,
    prop: &Proposal,
    rec: &mut Record,
    bucket_name: &str,
    code: &str,
    error: &str,
    via: &str,
) -> R<&'static str> {
    let shown = settle_error(root, prop, rec, bucket_name, Some(error))?;
    log(
        "scout.after_read.check_failed",
        rec,
        json!({"via": via, "reason": code, "error": error, "surfaced": shown}),
    );
    Ok("check_failed")
}

/// HTTP-ish status named in a provider error, for the log.
fn provider_status(e: &str) -> Option<u16> {
    let l = e.to_lowercase();
    let i = l.find("http ")?;
    l[i + 5..].get(..3)?.parse().ok()
}

/// Brings the visible error in line with `error` and records it: a new text is shown (waiting steps' `error`, the
/// issue's `note`, one item timeline line), `None` clears a shown one. The record is written only after the visible
/// part succeeded, so a failed write is retried at the next check instead of being lost. Returns whether a new error was
/// shown. Always saves the record (check counters).
fn settle_error(
    root: &Path,
    prop: &Proposal,
    rec: &mut Record,
    bucket_name: &str,
    error: Option<&str>,
) -> R<bool> {
    let changed = rec.last_error.as_deref() != error;
    if changed {
        show_error(root, prop, bucket_name, error)?;
        rec.last_error = error.map(str::to_owned);
    }
    save_record(root, rec)?;
    Ok(changed && error.is_some())
}

fn show_error(root: &Path, prop: &Proposal, bucket_name: &str, error: Option<&str>) -> R<()> {
    let text = error.map(|e| format!("{UNKNOWN_LINE}: {e}"));
    if let Some(e) = error {
        let now = now_ms();
        let detail = if bucket_name.is_empty() {
            e.to_owned()
        } else {
            format!("{bucket_name}: {e}")
        };
        patch_item(root, &prop.item_id, |it| {
            push_timeline(it, now, UNKNOWN_LINE, Some(&detail))
        })?;
    }
    update_proposal(root, &prop.id, |p| {
        for r in p.results.iter_mut().filter(|r| is_waiting(r)) {
            r.error = text.clone();
        }
    })?;
    set_issue(root, &prop.issue_id, |i| match &text {
        Some(t) => i.note = Some(t.clone()),
        None if i
            .note
            .as_deref()
            .is_some_and(|n| n.starts_with(UNKNOWN_LINE)) =>
        {
            i.note = None
        }
        None => {}
    })?;
    Ok(())
}

enum End {
    /// The bucket changed, was deleted or turned off, or the guard refuses for good.
    Cancelled,
    /// The email no longer exists at the provider.
    Gone,
}
/// Ends a deferral without running its waiting steps: they end `skipped` ("Not run: why"); the proposal goes `stale`
/// (it never finished and will not: the same state a bucket edit gives an unrun proposal) with `why` as its held reason,
/// the issue `stale` with that note, and the item gets one line. Nothing reads as executed or handled.
#[allow(clippy::too_many_arguments)]
fn end(
    root: &Path,
    prop: &Proposal,
    rec: &Record,
    bucket_name: &str,
    how: End,
    why: &str,
    via: &str,
) -> R<&'static str> {
    let not_run = format!("Not run: {why}");
    update_proposal(root, &prop.id, |p| {
        skip_waiting(&mut p.results, &not_run);
        p.state = PropState::Stale;
        p.held_reason = Some(why.to_owned());
    })?;
    set_issue(root, &prop.issue_id, |i| {
        i.state = IssueState::Stale;
        i.note = Some(not_run.clone());
    })?;
    drop_record(root, &prop.id)?;
    let (event, outcome) = match how {
        End::Cancelled => ("scout.after_read.cancelled", "cancelled"),
        End::Gone => ("scout.after_read.gone", "gone"),
    };
    log(event, rec, json!({"via": via, "reason": why}));
    let detail = if bucket_name.is_empty() {
        why.to_owned()
    } else {
        format!("{bucket_name}: {why}")
    };
    let now = now_ms();
    patch_item(root, &prop.item_id, |it| {
        push_timeline(it, now, ENDED_LINE, Some(&detail))
    })
    .map_err(|e| {
        crate::scout_log::event(
            &json!({"event": "scout_auto.item_writeback_failed", "proposal": prop.id, "item": prop.item_id, "error": e}),
        );
        format!("the deferral ended ({why}) but its line could not be written on the item: {e}")
    })?;
    Ok(outcome)
}
