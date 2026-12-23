//! Best-effort unsubscribe, muted senders and the healing of runs that a restart or an old rule left looking failed.
//!
//! * An `unsubscribe` step that fails in a proposal that also archives the mail is not a failure when the error is known to be
//!   either passing (server or network trouble: retried by the host on a back-off, `retry_due_unsubscribes`) or definitive
//!   (the sender's page said no: "archived only" and the sender is muted). Unknown errors stay real failures.
//! * A muted sender (`muted_senders.json`, one row per sender address + account + bucket) has its next mail in the same bucket
//!   archived without trying to unsubscribe again (`ApprovalOrigin::SenderMute`, Automatic buckets, passive steps only).
//! * `reconcile_soft_unsubscribes` re-reads old `partial` proposals with the new rules, with no network call.
//! * `reconcile_skill_proposals` heals proposals whose skill thread was cut off by a restart and later finished (or is waiting
//!   for the owner), which an old build marked failed.
//!
//! Everything runs through the same guarded paths as a normal run: archive and unsubscribe go through `run_host_op` / the guard.
use super::*;
use crate::scout_mail::{classify_unsubscribe_error, unsubscribe_error_reason, UnsubFailKind};
use std::sync::atomic::{AtomicBool, Ordering};

const MUTED_FILE: &str = "muted_senders.json";
/// Delay before attempt n+1 after attempt n failed for a passing reason: 15 min, 1 h, 6 h, 24 h (4 automatic re-attempts).
const BACKOFF_MS: [i64; 4] = [15 * 60_000, 60 * 60_000, 6 * 3_600_000, 24 * 3_600_000];
/// How long a due retry that cannot run (paused bucket, refused by the guard) waits before it is looked at again.
const DEFER_MS: i64 = 6 * 3_600_000;
const MUTED_REASON: &str = "sender muted after an earlier unsubscribe was unavailable";
/// Steps a muted sender's mail may run without the owner: nothing that talks to people or starts an agent.
const PASSIVE_KINDS: [&str; 5] = ["unsubscribe", "archive", "label", "feed", "update_note"];

/// One sender whose unsubscribe cannot work in one bucket on one account. `sender` is a full lowercased address, never a domain.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct MutedSender {
    pub sender: String,
    pub account: String,
    pub bucket_id: String,
    pub kind: String,
    pub reason: String,
    pub created_at: i64,
    #[serde(default)]
    pub proposal_id: Option<String>,
    #[serde(default)]
    pub archived_count: u32,
}

// ------------------------------------------------------------------ muted senders

/// `a@b.c` in lowercase, or `None` (a bare domain, a name, several addresses, anything with spaces or brackets).
pub(super) fn valid_sender(s: &str) -> Option<String> {
    let s = s.trim().to_lowercase();
    let (local, domain) = s.split_once('@')?;
    let ok = !local.is_empty()
        && !domain.is_empty()
        && !domain.contains('@')
        && domain.contains('.')
        && !domain.starts_with('.')
        && !domain.ends_with('.')
        && !s.chars().any(|c| c.is_whitespace() || "<>,;\"'()".contains(c));
    ok.then_some(s)
}
/// The sender address of an inbox item (its own row, never what a proposal claimed). `None` when absent or ambiguous.
pub(super) fn sender_of_item(root: &Path, item_id: &str) -> Option<String> {
    let inbox = match read_file_value(root, "scout-v6/scout-inbox.json") {
        Ok(v) => v?,
        Err(e) => {
            crate::scout_log::event(
                &json!({"event": "scout_auto.sender_lookup_failed", "level": "error", "item": item_id, "error": e}),
            );
            return None;
        }
    };
    let item = inbox["items"]
        .as_array()?
        .iter()
        .find(|i| i["id"].as_str() == Some(item_id))?;
    let mut found = HashSet::new();
    emails_in(&item["from"], &mut found);
    if found.is_empty() {
        emails_in(&item["data"]["from"], &mut found);
    }
    if found.len() != 1 {
        return None;
    }
    valid_sender(found.iter().next()?)
}
fn step_account(a: &ActionPreview) -> String {
    a.account
        .clone()
        .or_else(|| a.exec_args["account"].as_str().map(str::to_owned))
        .unwrap_or_default()
        .trim()
        .to_lowercase()
}
fn read_muted(root: &Path) -> R<Vec<MutedSender>> {
    read_vec(root, MUTED_FILE)
}
fn find_muted(root: &Path, sender: &str, account: &str, bucket_id: &str) -> Option<MutedSender> {
    match read_muted(root) {
        Ok(v) => v
            .into_iter()
            .find(|m| m.sender == sender && m.account == account && m.bucket_id == bucket_id),
        Err(e) => {
            crate::scout_log::event(
                &json!({"event": "scout_auto.muted_senders_unreadable", "level": "error", "error": e}),
            );
            None
        }
    }
}
/// Adds the row unless it exists. `Ok(true)` = newly muted.
pub(super) fn add_muted(root: &Path, m: MutedSender) -> R<bool> {
    let _g = lock();
    let mut all = read_muted(root)?;
    if all
        .iter()
        .any(|x| x.sender == m.sender && x.account == m.account && x.bucket_id == m.bucket_id)
    {
        return Ok(false);
    }
    all.push(m);
    write_vec(root, MUTED_FILE, &all)?;
    Ok(true)
}
pub(super) fn muted_senders_json(root: &Path) -> R<Value> {
    Ok(json!(read_muted(root)?))
}
/// `scout_auto_unmute_sender {sender, account, bucket_id}`: removes the row; answers the updated list.
pub(super) fn unmute_sender(root: &Path, p: &Value) -> R<Value> {
    let sender = req(p, "sender")?.trim().to_lowercase();
    let account = req(p, "account")?.trim().to_lowercase();
    let bucket_id = opt(p, "bucket_id")
        .or_else(|| opt(p, "bucketId"))
        .ok_or("bucket_id: required")?;
    let left = {
        let _g = lock();
        let mut all = read_muted(root)?;
        let before = all.len();
        all.retain(|m| !(m.sender == sender && m.account == account && m.bucket_id == bucket_id));
        if all.len() != before {
            write_vec(root, MUTED_FILE, &all)?;
            crate::scout_log::event(
                &json!({"event": "scout_auto.sender_unmuted", "sender": sender, "account": account, "bucket": bucket_id}),
            );
        }
        all
    };
    Ok(json!(left))
}
fn bump_archived(root: &Path, m: &MutedSender) {
    let res = (|| -> R<()> {
        let _g = lock();
        let mut all = read_muted(root)?;
        if let Some(x) = all.iter_mut().find(|x| {
            x.sender == m.sender && x.account == m.account && x.bucket_id == m.bucket_id
        }) {
            x.archived_count += 1;
            write_vec(root, MUTED_FILE, &all)?;
        }
        Ok(())
    })();
    note_write_failure("muted_senders", res);
}
/// Mutes the sender of this proposal's item after an unavailable unsubscribe. Returns whether the sender is muted now.
fn mute_after_unavailable(
    root: &Path,
    prop: &Proposal,
    sender: Option<&str>,
    account: &str,
    kind: &str,
    raw: &str,
) -> bool {
    let skip = |why: &str| {
        crate::scout_log::event(
            &json!({"event": "scout_auto.sender_mute_skipped", "proposal": prop.id, "item": prop.item_id, "bucket": prop.bucket_id, "reason": why}),
        );
        false
    };
    let Some(sender) = sender else {
        return skip("sender_unknown");
    };
    if account.is_empty() {
        return skip("account_unknown");
    }
    let row = MutedSender {
        sender: sender.to_owned(),
        account: account.to_owned(),
        bucket_id: prop.bucket_id.clone(),
        kind: kind.to_owned(),
        reason: raw.chars().take(300).collect(),
        created_at: now_ms(),
        proposal_id: Some(prop.id.clone()),
        archived_count: 0,
    };
    match add_muted(root, row) {
        Ok(new) => {
            if new {
                crate::scout_log::event(
                    &json!({"event": "scout_auto.sender_muted", "sender": sender, "account": account, "bucket": prop.bucket_id, "kind": kind, "proposal": prop.id}),
                );
            }
            true
        }
        Err(e) => {
            crate::scout_log::event(
                &json!({"event": "scout_auto.sender_mute_failed", "level": "error", "proposal": prop.id, "sender": sender, "error": e}),
            );
            false
        }
    }
}

/// Is this new proposal one the host archives without the owner for a muted sender? Returns the muted row when all hold:
/// Automatic or Training, enabled, not paused bucket whose steps contain unsubscribe and archive; the proposal has only passive steps.
pub(super) fn sender_mute_applies(
    root: &Path,
    bucket: &Bucket,
    act: &Activation,
    prop: &Proposal,
) -> Option<MutedSender> {
    if !bucket.enabled || act.paused {
        return None;
    }
    let has = |kind: &str| {
        bucket
            .steps
            .iter()
            .any(|s| s.kind == kind && s.enabled != Some(false))
    };
    if !has("unsubscribe") || !has("archive") {
        return None;
    }
    // No active step of the bucket, and no step of this proposal, beyond the passive set.
    if !bucket
        .steps
        .iter()
        .filter(|s| s.enabled != Some(false))
        .all(|s| PASSIVE_KINDS.contains(&s.kind.as_str()))
    {
        return None;
    }
    let kinds = || prop.actions.iter().map(|a| a.kind.as_str());
    if !kinds().any(|k| k == "unsubscribe")
        || !kinds().any(|k| k == "archive")
        || !kinds().all(|k| PASSIVE_KINDS.contains(&k))
    {
        return None;
    }
    let account = step_account(prop.actions.iter().find(|a| a.kind == "unsubscribe")?);
    let sender = sender_of_item(root, &prop.item_id)?;
    find_muted(root, &sender, &account, &bucket.id)
}
/// After the host ran a muted sender's proposal: counts it and logs it.
pub(super) fn after_mute_run(root: &Path, prop: &Proposal, m: &MutedSender, out: &R<Value>) {
    let state = out
        .as_ref()
        .ok()
        .and_then(|v| v["proposal"]["state"].as_str())
        .unwrap_or("error");
    if state == "executed" {
        bump_archived(root, m);
    }
    crate::scout_log::event(
        &json!({"event": "scout_auto.sender_mute_archived", "proposal": prop.id, "item": prop.item_id, "sender": m.sender, "bucket": prop.bucket_id, "state": state}),
    );
}
/// The step result of an unsubscribe a muted sender's mail does not attempt again.
pub(super) fn muted_skip(root: &Path, prop: &Proposal, a: &ActionPreview) -> Option<StepResult> {
    let sender = sender_of_item(root, &prop.item_id)?;
    let m = find_muted(root, &sender, &step_account(a), &prop.bucket_id)?;
    Some(StepResult {
        error: Some(UNSUB_UNAVAILABLE.into()),
        evidence: Some(json!({"unsubscribe": {
            "outcome": "unavailable", "kind": m.kind, "reason": MUTED_REASON, "sender": sender, "muted": true,
        }})),
        ..StepResult::new(&a.step_id, None, "skipped")
    })
}

// ------------------------------------------------------------------ soft outcomes

/// `Transient` or `Unavailable` only: `NoRoute` has its own older path, an unknown error stays a real failure.
pub(super) fn soft_kind(err: &str) -> Option<UnsubFailKind> {
    classify_unsubscribe_error(err)
        .filter(|k| matches!(k, UnsubFailKind::Transient | UnsubFailKind::Unavailable))
}
/// Attempts already made by the earlier result of this step (0 when it has none).
pub(super) fn prior_attempt(prior: &[StepResult], step_id: &str) -> u32 {
    prior
        .iter()
        .find(|r| r.step_id == step_id)
        .and_then(|r| r.evidence.as_ref())
        .and_then(|e| e["unsubscribe"]["attempt"].as_u64())
        .unwrap_or(0) as u32
}
/// The skipped step result (and timeline line) of a failed unsubscribe whose mail is archived anyway. `attempt` = attempts made
/// including this one. A passing failure is scheduled for a retry until the back-off is used up, then it is unavailable and the
/// sender is muted. `due_now`: the retry is due at once (bookkeeping of an old failure).
#[allow(clippy::too_many_arguments)]
pub(super) fn soft_step(
    root: &Path,
    prop: &Proposal,
    a: &ActionPreview,
    claim: Option<String>,
    err: &str,
    kind: UnsubFailKind,
    attempt: u32,
    due_now: bool,
) -> (StepResult, String) {
    soft_step_at(root, prop, a, claim, err, kind, attempt, due_now, now_ms())
}
#[allow(clippy::too_many_arguments)]
fn soft_step_at(
    root: &Path,
    prop: &Proposal,
    a: &ActionPreview,
    claim: Option<String>,
    err: &str,
    kind: UnsubFailKind,
    attempt: u32,
    due_now: bool,
    now: i64,
) -> (StepResult, String) {
    let reason_kind = unsubscribe_error_reason(err);
    let sender = sender_of_item(root, &prop.item_id);
    if kind == UnsubFailKind::Transient {
        if let Some(delay) = BACKOFF_MS.get(attempt.saturating_sub(1) as usize) {
            let next = if due_now { now } else { now + delay };
            crate::scout_log::event(
                &json!({"event": "scout_auto.unsubscribe_retry_scheduled", "proposal": prop.id, "step": a.step_id, "attempt": attempt, "next_retry_at": next, "kind": reason_kind}),
            );
            return (
                StepResult {
                    error: Some(UNSUB_RETRY_SCHEDULED.into()),
                    evidence: Some(json!({"unsubscribe": {
                        "outcome": "retry_scheduled", "kind": reason_kind, "reason": err,
                        "attempt": attempt, "next_retry_at": next, "sender": sender,
                    }})),
                    ..StepResult::new(&a.step_id, claim, "skipped")
                },
                UNSUB_RETRY_SCHEDULED.to_owned(),
            );
        }
        crate::scout_log::event(
            &json!({"event": "scout_auto.unsubscribe_retry_exhausted", "level": "error", "proposal": prop.id, "step": a.step_id, "attempt": attempt, "kind": reason_kind, "reason": err}),
        );
    }
    // Whether the sender is muted is decided by `finalize_mutes` once the archive result is known.
    (
        StepResult {
            error: Some(UNSUB_UNAVAILABLE.into()),
            evidence: Some(json!({"unsubscribe": {
                "outcome": "unavailable", "kind": reason_kind, "reason": err,
                "attempt": attempt, "sender": sender, "muted": false, "mute_pending": true, "mute_eligible": true,
            }})),
            ..StepResult::new(&a.step_id, claim, "skipped")
        },
        UNSUB_UNAVAILABLE.to_owned(),
    )
}

/// Settles the sender mute of every unavailable unsubscribe result that still waits for it (`mute_pending`): the sender is
/// muted only when every archive step of the proposal is `executed` in `results`. Sets `evidence.unsubscribe.muted`, removes
/// the marker, and logs `scout_auto.unsubscribe_unavailable_archived_only`.
pub(super) fn finalize_mutes(root: &Path, prop: &Proposal, results: &mut [StepResult]) {
    let archive_steps: Vec<&str> = prop
        .actions
        .iter()
        .filter(|a| a.kind == "archive")
        .map(|a| a.step_id.as_str())
        .collect();
    let archived = !archive_steps.is_empty()
        && archive_steps.iter().all(|id| {
            results
                .iter()
                .any(|r| r.step_id == *id && r.state == "executed")
        });
    for r in results.iter_mut() {
        // `mute_pending`: just decided. `mute_eligible` with `muted: false`: decided on an earlier pass while the archive had
        // not run; it is muted as soon as a pass sees the archive executed.
        let Some(u) = r
            .evidence
            .as_mut()
            .and_then(|e| e.get_mut("unsubscribe"))
            .filter(|u| {
                u["mute_pending"] == json!(true)
                    || (u["mute_eligible"] == json!(true) && u["muted"] != json!(true))
            })
        else {
            continue;
        };
        let first = u["mute_pending"] == json!(true);
        let sender = u["sender"].as_str().map(str::to_owned);
        let kind = u["kind"].as_str().unwrap_or("other").to_owned();
        let reason = u["reason"].as_str().unwrap_or("").to_owned();
        let account = prop
            .actions
            .iter()
            .find(|a| a.step_id == r.step_id)
            .map(step_account)
            .unwrap_or_default();
        let muted = if archived {
            mute_after_unavailable(root, prop, sender.as_deref(), &account, &kind, &reason)
        } else {
            if first {
                crate::scout_log::event(
                    &json!({"event": "scout_auto.sender_mute_skipped", "proposal": prop.id, "item": prop.item_id, "bucket": prop.bucket_id, "reason": "archive_not_executed"}),
                );
            }
            false
        };
        if let Some(o) = u.as_object_mut() {
            o.remove("mute_pending");
            o.insert("muted".into(), json!(muted));
        }
        if first {
            crate::scout_log::event(
                &json!({"event": "scout_auto.unsubscribe_unavailable_archived_only", "proposal": prop.id, "step": r.step_id, "kind": kind, "reason": reason, "sender": sender, "muted": muted}),
            );
        }
    }
}
/// The engine's "this message no longer exists" answers (the fetch path returns them unchanged).
fn message_gone_error(e: &str) -> bool {
    let l = e.to_lowercase();
    l.contains("message not found")
        || l.contains("requested entity was not found")
        || l.contains("no such message")
}
/// Unknown retry failure: kept `retry_scheduled` on the same back-off; `None` when the attempts are used up.
fn unknown_retry_step(
    prop: &Proposal,
    a: &ActionPreview,
    claim: Option<String>,
    err: &str,
    attempt: u32,
    now: i64,
    sender: Option<String>,
) -> Option<StepResult> {
    let delay = BACKOFF_MS.get(attempt.saturating_sub(1) as usize)?;
    let next = now + delay;
    crate::scout_log::event(
        &json!({"event": "scout_auto.unsubscribe_retry_scheduled", "proposal": prop.id, "step": a.step_id, "attempt": attempt, "next_retry_at": next, "kind": unsubscribe_error_reason(err)}),
    );
    Some(StepResult {
        error: Some(UNSUB_RETRY_SCHEDULED.into()),
        evidence: Some(json!({"unsubscribe": {
            "outcome": "retry_scheduled", "kind": unsubscribe_error_reason(err), "reason": err,
            "attempt": attempt, "next_retry_at": next, "sender": sender,
        }})),
        ..StepResult::new(&a.step_id, claim, "skipped")
    })
}

// ------------------------------------------------------------------ automatic re-attempts

fn unsub_step<'a>(prop: &'a Proposal, r: &StepResult) -> Option<&'a ActionPreview> {
    prop.actions
        .iter()
        .find(|a| a.step_id == r.step_id && a.kind == "unsubscribe")
}
fn retry_due_at(r: &StepResult) -> Option<i64> {
    let u = &r.evidence.as_ref()?["unsubscribe"];
    (r.state == "skipped" && u["outcome"] == "retry_scheduled")
        .then(|| u["next_retry_at"].as_i64())
        .flatten()
}

static PERIODIC_RUNNING: AtomicBool = AtomicBool::new(false);
struct PeriodicGuard;
impl PeriodicGuard {
    fn take() -> Option<PeriodicGuard> {
        PERIODIC_RUNNING
            .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
            .ok()
            .map(|_| PeriodicGuard)
    }
}
impl Drop for PeriodicGuard {
    fn drop(&mut self) {
        PERIODIC_RUNNING.store(false, Ordering::SeqCst);
    }
}

/// Everything the host timer and every sync do for this feature, in order: reclassify old failures (no network), heal skill
/// threads, then (`retries`, host timer only) the due unsubscribe re-attempts. One run at a time per process; a second caller
/// returns `{"busy": true}`.
pub(crate) fn run_periodic(rt: &Runtime, via: &str, retries: bool) -> Value {
    let Some(_g) = PeriodicGuard::take() else {
        return json!({"busy": true});
    };
    let reclassified = reconcile_soft_unsubscribes(rt);
    let skills = reconcile_skill_proposals(rt);
    // Retries make network calls: only the host timer runs them, never the mail sync.
    let retried = if retries { retry_due_unsubscribes(rt) } else { json!({"checked": 0}) };
    let out = json!({"reclassified": reclassified.len(), "skill_reconciled": skills.len(), "unsubscribe_retries": retried});
    if !reclassified.is_empty() || !skills.is_empty() || retried["checked"].as_u64().unwrap_or(0) > 0 {
        crate::scout_log::event(&json!({"event": "scout_auto.periodic", "via": via, "result": out}));
    }
    out
}

/// Re-runs ONLY the unsubscribe op of executed proposals whose step is `retry_scheduled` and due. Returns counts.
pub fn retry_due_unsubscribes(rt: &Runtime) -> Value {
    retry_due_unsubscribes_at(rt, now_ms())
}
pub(crate) fn retry_due_unsubscribes_at(rt: &Runtime, now: i64) -> Value {
    let root = rt.root_dir();
    let props = match read_vec::<Proposal>(&root, "proposals.json") {
        Ok(p) => p,
        Err(e) => {
            crate::scout_log::event(
                &json!({"event": "scout_auto.unsubscribe_retry_failed", "level": "error", "error": e}),
            );
            return json!({"checked": 0, "errors": [e]});
        }
    };
    let due: Vec<String> = props
        .iter()
        .filter(|p| p.state == PropState::Executed)
        .filter(|p| p.results.iter().any(|r| retry_due_at(r).is_some_and(|t| t <= now)))
        .map(|p| p.id.clone())
        .collect();
    let mut counts = json!({"checked": due.len(), "succeeded": 0, "rescheduled": 0, "unavailable": 0, "skipped": 0});
    let bump = |c: &mut Value, k: &str| c[k] = json!(c[k].as_u64().unwrap_or(0) + 1);
    for id in due {
        match retry_one(rt, &root, &id, now) {
            Ok(k) => bump(&mut counts, k),
            Err(e) => {
                crate::scout_log::event(
                    &json!({"event": "scout_auto.unsubscribe_retry_failed", "level": "error", "proposal": id, "error": e}),
                );
                bump(&mut counts, "skipped");
            }
        }
    }
    counts
}
fn retry_skipped(prop: &Proposal, step: &str, why: &str) -> R<&'static str> {
    crate::scout_log::event(
        &json!({"event": "scout_auto.unsubscribe_retry_skipped", "proposal": prop.id, "step": step, "bucket": prop.bucket_id, "item": prop.item_id, "reason": why}),
    );
    Ok("skipped")
}
/// Replaces one step's result in place (only while the proposal is `executed`).
fn write_step(root: &Path, id: &str, result: &StepResult) -> R<()> {
    update_proposal(root, id, |p| {
        if p.state == PropState::Executed {
            if let Some(slot) = p.results.iter_mut().find(|x| x.step_id == result.step_id) {
                *slot = result.clone();
            }
        }
    })
}
/// The mail is gone: the step ends quietly (`skipped`, kind `message_gone`, never muted) and is not due again.
fn end_message_gone(
    root: &Path,
    prop: &Proposal,
    a: &ActionPreview,
    claim: Option<String>,
    why: &str,
    attempt: u32,
) -> R<&'static str> {
    end_quietly(root, prop, a, claim, "message_gone", why, attempt)
}
/// The step ends `skipped` with outcome `unavailable` and the given kind (`message_gone`, `bucket_gone`); never muted, not due again.
fn end_quietly(
    root: &Path,
    prop: &Proposal,
    a: &ActionPreview,
    claim: Option<String>,
    kind: &str,
    why: &str,
    attempt: u32,
) -> R<&'static str> {
    let sender = sender_of_item(root, &prop.item_id);
    write_step(
        root,
        &prop.id,
        &StepResult {
            error: Some(UNSUB_UNAVAILABLE.into()),
            evidence: Some(json!({"unsubscribe": {
                "outcome": "unavailable", "kind": kind, "reason": why,
                "attempt": attempt, "sender": sender, "muted": false,
            }})),
            ..StepResult::new(&a.step_id, claim, "skipped")
        },
    )?;
    retry_skipped(prop, &a.step_id, kind)
}
/// A due retry that cannot run now (paused bucket, guard refusal): due again in 6 hours, no attempt counted, logged once.
fn defer_retry(root: &Path, prop: &Proposal, a: &ActionPreview, why: &str, now: i64) -> R<&'static str> {
    update_proposal(root, &prop.id, |p| {
        if let Some(u) = p
            .results
            .iter_mut()
            .find(|x| x.step_id == a.step_id)
            .and_then(|x| x.evidence.as_mut())
            .and_then(|e| e.get_mut("unsubscribe"))
        {
            u["next_retry_at"] = json!(now + DEFER_MS);
        }
    })?;
    retry_skipped(prop, &a.step_id, why)
}
/// The attempts of an unknown error are used up: a real failure the owner sees (proposal `partial`, issue open).
fn fail_step(
    root: &Path,
    prop: &Proposal,
    bucket: &Bucket,
    a: &ActionPreview,
    claim: Option<String>,
    err: &str,
) -> R<()> {
    crate::scout_log::event(
        &json!({"event": "scout_auto.unsubscribe_retry_exhausted", "level": "error", "proposal": prop.id, "step": a.step_id, "error": err, "unclassified": true}),
    );
    update_proposal(root, &prop.id, |p| {
        if let Some(slot) = p.results.iter_mut().find(|x| x.step_id == a.step_id) {
            *slot = StepResult {
                error: Some(err.to_owned()),
                ..StepResult::new(&a.step_id, claim.clone(), "failed")
            };
        }
        p.state = PropState::Partial;
    })?;
    let note = format!("{}: {err}", step_label(bucket, a));
    note_write_failure(
        "issue",
        set_issue(root, &prop.issue_id, |i| {
            i.state = IssueState::Open;
            i.note = Some(note.clone());
        }),
    );
    note_write_failure(
        "item",
        patch_item(root, &prop.item_id, |it| {
            it.insert("status".into(), json!("needs_review"));
            push_timeline(it, now_ms(), &format!("{} could not finish", bucket.name), Some(err));
        }),
    );
    Ok(())
}
fn retry_one(rt: &Runtime, root: &Path, id: &str, now: i64) -> R<&'static str> {
    let Some(_flight) = InFlight::take(root, id) else {
        return Ok("skipped"); // another pass is on this proposal
    };
    let Some(prop) = read_vec::<Proposal>(root, "proposals.json")?
        .into_iter()
        .find(|x| x.id == id)
    else {
        return Ok("skipped");
    };
    if prop.state != PropState::Executed {
        return Ok("skipped"); // undone or changed since the scan
    }
    let Some((r, a)) = prop
        .results
        .iter()
        .find(|r| retry_due_at(r).is_some_and(|t| t <= now))
        .and_then(|r| unsub_step(&prop, r).map(|a| (r.clone(), a.clone())))
    else {
        return Ok("skipped");
    };
    if !prop.actions.iter().any(|x| x.kind == "archive") {
        return defer_retry(root, &prop, &a, "no_archive_step", now);
    }
    let attempt = r.evidence.as_ref().map_or(1, |e| e["unsubscribe"]["attempt"].as_u64().unwrap_or(1)) as u32;
    let bucket = match load_bucket(root, &prop.bucket_id) {
        Ok(b) => b,
        Err(_) => return end_quietly(root, &prop, &a, r.claim_id.clone(), "bucket_gone", "the bucket no longer exists", attempt),
    };
    if activation_for(root, &prop.bucket_id)?.is_some_and(|x| x.paused) {
        return defer_retry(root, &prop, &a, "bucket_paused", now);
    }
    if guard::item_source(root, &bucket, &prop.item_id).is_none() {
        return end_message_gone(root, &prop, &a, r.claim_id.clone(), "the mail is no longer in the inbox", attempt);
    }
    // A sender muted since this was scheduled (another mail of theirs ended unavailable): no more attempts.
    if let Some(skip) = muted_skip(root, &prop, &a) {
        write_step(root, &prop.id, &skip)?;
        return Ok("unavailable");
    }
    let base = run_request_id(&prop.id, &a.step_id);
    let (request_id, _again) = unsubscribe_retry_id(root, &base);
    let tool = a.tool.clone().unwrap_or_default();
    let (out, claim) = run_host_op(
        rt,
        root,
        &prop.id,
        Purpose::Resubscribe,
        &tool,
        "unsubscribe",
        &request_id,
        &a.exec_args,
    );
    let (result, outcome, line) = match out {
        Ok(evidence) => {
            crate::scout_log::event(
                &json!({"event": "scout_auto.unsubscribe_retry_succeeded", "proposal": prop.id, "step": a.step_id, "attempt": attempt + 1}),
            );
            let mut shown = evidence;
            if let Some(o) = shown.as_object_mut() {
                o.remove("restore_at");
            }
            (
                StepResult {
                    evidence: (!shown.is_null()).then_some(shown),
                    ..StepResult::new(&a.step_id, claim, "executed")
                },
                "succeeded",
                Some(format!("Unsubscribed on a later attempt ({})", bucket.name)),
            )
        }
        // The mail was deleted since: end quietly, never mute, no longer due.
        Err(e) if soft_kind(&e).is_none() && message_gone_error(&e) => {
            return end_message_gone(root, &prop, &a, claim, &e, attempt + 1);
        }
        // The guard (or the claim ledger) refused: nothing was tried, so nothing is concluded about the sender.
        Err(e)
            if e.starts_with("Execution blocked")
                || e.starts_with("An earlier attempt ended")
                || e.starts_with("Held:") =>
        {
            crate::scout_log::event(
                &json!({"event": "scout_auto.unsubscribe_retry_refused", "proposal": prop.id, "step": a.step_id, "error": e}),
            );
            return defer_retry(root, &prop, &a, "refused", now);
        }
        // An error nobody classified (connector auth, ...): never a reason to mute. Same back-off; a real failure when it runs out.
        Err(e) if soft_kind(&e).is_none() => {
            crate::scout_log::event(
                &json!({"event": "scout_auto.unsubscribe_retry_error", "level": "error", "proposal": prop.id, "step": a.step_id, "attempt": attempt + 1, "error": e}),
            );
            let sender = sender_of_item(root, &prop.item_id);
            match unknown_retry_step(&prop, &a, claim.clone(), &e, attempt + 1, now, sender) {
                Some(res) => (res, "rescheduled", Some(UNSUB_RETRY_SCHEDULED.to_owned())),
                None => {
                    fail_step(root, &prop, &bucket, &a, claim, &e)?;
                    return Ok("failed");
                }
            }
        }
        Err(e) => {
            let kind = soft_kind(&e).expect("classified");
            let (res, line) = soft_step_at(root, &prop, &a, claim, &e, kind, attempt + 1, false, now);
            let outcome = if res.evidence.as_ref().is_some_and(|v| v["unsubscribe"]["outcome"] == "retry_scheduled") {
                "rescheduled"
            } else {
                "unavailable"
            };
            (res, outcome, Some(line))
        }
    };
    // Only this step's result changes; nothing else (no undo entry, no archive) is touched.
    let mut result = result;
    {
        let mut all = prop.results.clone();
        if let Some(slot) = all.iter_mut().find(|x| x.step_id == result.step_id) {
            *slot = result.clone();
        }
        finalize_mutes(root, &prop, &mut all);
        if let Some(done) = all.into_iter().find(|x| x.step_id == result.step_id) {
            result = done;
        }
    }
    write_step(root, &prop.id, &result)?;
    if let Some(line) = line {
        note_write_failure(
            "item",
            patch_item(root, &prop.item_id, |it| {
                push_timeline(it, now_ms(), &line, None)
            }),
        );
    }
    Ok(outcome)
}

// ------------------------------------------------------------------ old failures, reclassified without a network call

/// Old `partial` proposals whose only failed step is an unsubscribe with a passing or definitive error (and whose archive ran)
/// become `executed` with the soft outcome. Idempotent. Returns the proposal ids it changed.
pub fn reconcile_soft_unsubscribes(rt: &Runtime) -> Vec<String> {
    let root = rt.root_dir();
    let props = match read_vec::<Proposal>(&root, "proposals.json") {
        Ok(p) => p,
        Err(e) => {
            crate::scout_log::event(
                &json!({"event": "scout_auto.unsubscribe_reclassify_failed", "level": "error", "error": e}),
            );
            return vec![];
        }
    };
    let mut done = vec![];
    for p in props.iter().filter(|p| p.state == PropState::Partial) {
        let failed: Vec<&StepResult> = p.results.iter().filter(|r| r.state == "failed").collect();
        let [f] = failed.as_slice() else { continue };
        let Some(a) = unsub_step(p, f) else { continue };
        let archive_ran = p.actions.iter().filter(|x| x.kind == "archive").all(|x| {
            p.results
                .iter()
                .any(|r| r.step_id == x.step_id && r.state == "executed")
        }) && p.actions.iter().any(|x| x.kind == "archive");
        let others_ok = p
            .results
            .iter()
            .filter(|r| r.state != "failed")
            .all(|r| matches!(r.state.as_str(), "executed" | "skipped"));
        let has_evidence = f.evidence.as_ref().is_some_and(|e| e.get("unsubscribe").is_some());
        let err = f.error.clone().unwrap_or_default();
        let Some(kind) = soft_kind(&err) else { continue };
        if !archive_ran || !others_ok || has_evidence || p.results.len() != p.actions.len() {
            continue;
        }
        let Some(_flight) = InFlight::take(&root, &p.id) else { continue };
        let (result, line) = soft_step(&root, p, a, f.claim_id.clone(), &err, kind, 1, true);
        let outcome = result
            .evidence
            .as_ref()
            .and_then(|e| e["unsubscribe"]["outcome"].as_str())
            .unwrap_or("")
            .to_owned();
        let mut all = p.results.clone();
        if let Some(slot) = all.iter_mut().find(|x| x.step_id == result.step_id) {
            *slot = result.clone();
        }
        finalize_mutes(&root, p, &mut all);
        let result = all
            .iter()
            .find(|x| x.step_id == result.step_id)
            .cloned()
            .unwrap_or(result);
        let written = update_proposal(&root, &p.id, |q| {
            if q.state == PropState::Partial {
                if let Some(slot) = q.results.iter_mut().find(|x| x.step_id == result.step_id) {
                    *slot = result.clone();
                }
                q.state = PropState::Executed;
            }
        });
        if let Err(e) = written {
            crate::scout_log::event(
                &json!({"event": "scout_auto.unsubscribe_reclassify_failed", "level": "error", "proposal": p.id, "error": e}),
            );
            continue;
        }
        note_write_failure(
            "issue",
            set_issue(&root, &p.issue_id, |i| {
                i.state = IssueState::Handled;
                i.note = None;
            }),
        );
        note_write_failure(
            "item",
            patch_item(&root, &p.item_id, |it| {
                if it.get("status").and_then(Value::as_str) == Some("needs_review") {
                    it.insert("status".into(), json!("handled"));
                }
                push_timeline(it, now_ms(), &line, None);
            }),
        );
        crate::scout_log::event(
            &json!({"event": "scout_auto.unsubscribe_reclassified", "proposal": p.id, "from_error": err, "outcome": outcome}),
        );
        done.push(p.id.clone());
    }
    done
}

// ------------------------------------------------------------------ skill threads cut off by a restart

fn thread_state(rt: &Runtime, thread: &str) -> Option<(String, Option<String>, bool)> {
    rt.snapshot()
        .sessions
        .into_iter()
        .find(|s| s.id == thread)
        .map(|s| (s.status, s.error, s.archived || s.deleted_at.is_some()))
}
fn skill_threads(p: &Proposal) -> Vec<(usize, String)> {
    p.results
        .iter()
        .enumerate()
        .filter(|(_, r)| {
            p.actions
                .iter()
                .any(|a| a.step_id == r.step_id && a.kind == "use_skill")
        })
        .filter_map(|(i, r)| {
            r.evidence
                .as_ref()
                .and_then(|e| e["thread"].as_str())
                .map(|t| (i, t.to_owned()))
        })
        .collect()
}

/// Looks at every proposal with a skill thread and heals the ones an old build left failed (see the module doc). Returns the ids.
pub fn reconcile_skill_proposals(rt: &Runtime) -> Vec<String> {
    let root = rt.root_dir();
    let props = match read_vec::<Proposal>(&root, "proposals.json") {
        Ok(p) => p,
        Err(e) => {
            crate::scout_log::event(
                &json!({"event": "scout_auto.skill_reconcile_failed", "level": "error", "error": e}),
            );
            return vec![];
        }
    };
    let mut done = vec![];
    for p in props.iter().filter(|p| {
        matches!(
            p.state,
            PropState::Failed | PropState::Partial | PropState::Executing
        ) && !skill_threads(p).is_empty()
    }) {
        match reconcile_skill_proposal(rt, &p.id) {
            Ok(true) => done.push(p.id.clone()),
            Ok(false) => {}
            Err(e) => crate::scout_log::event(
                &json!({"event": "scout_auto.skill_reconcile_failed", "level": "error", "proposal": p.id, "error": e}),
            ),
        }
    }
    done
}
/// Used when a thread's turn ended: the run resumes (still `executing`) or a failed step heals.
pub(super) fn reconcile_skill_one(rt: &Runtime, id: &str) {
    if let Err(e) = reconcile_skill_proposal(rt, id) {
        crate::scout_log::event(
            &json!({"event": "scout_auto.skill_reconcile_failed", "level": "error", "proposal": id, "error": e}),
        );
    }
}
/// `Ok(true)` when the proposal changed.
fn reconcile_skill_proposal(rt: &Runtime, id: &str) -> R<bool> {
    let root = rt.root_dir();
    let Some(prop) = read_vec::<Proposal>(&root, "proposals.json")?
        .into_iter()
        .find(|x| x.id == id)
    else {
        return Ok(false);
    };
    if prop.state == PropState::Executing {
        let before = prop.results.clone();
        resume_skill_logged(rt, id);
        let after = read_vec::<Proposal>(&root, "proposals.json")?
            .into_iter()
            .find(|x| x.id == id);
        return Ok(after.is_some_and(|a| {
            a.state != PropState::Executing
                || a.results.iter().zip(&before).any(|(x, y)| x.evidence != y.evidence)
        }));
    }
    if !matches!(prop.state, PropState::Failed | PropState::Partial) {
        return Ok(false);
    }
    for (idx, thread) in skill_threads(&prop) {
        let r = &prop.results[idx];
        if r.state != "failed" {
            continue;
        }
        let Some((status, err, archived)) = thread_state(rt, &thread) else {
            continue;
        };
        if archived {
            continue;
        }
        let carried_text = r
            .error
            .as_deref()
            .is_some_and(crate::runtime::is_carried_over_error);
        if status == "done" {
            return heal(rt, &prop, idx, &thread, false);
        }
        if status == "interrupted"
            && carried_text
            && err.as_deref().is_some_and(crate::runtime::is_carried_over_error)
        {
            return heal(rt, &prop, idx, &thread, true);
        }
    }
    Ok(false)
}
/// `waiting`: the thread waits for the owner (step back to `running`); otherwise it is done (step `executed`, run continues).
fn heal(rt: &Runtime, prop: &Proposal, idx: usize, thread: &str, waiting: bool) -> R<bool> {
    let root = rt.root_dir();
    let Some(_flight) = InFlight::take(&root, &prop.id) else {
        return Ok(false);
    };
    // Re-read under the in-flight claim: a late turn-end hook may have healed it already.
    let Some(cur) = read_vec::<Proposal>(&root, "proposals.json")?
        .into_iter()
        .find(|x| x.id == prop.id)
    else {
        return Ok(false);
    };
    if !matches!(cur.state, PropState::Failed | PropState::Partial)
        || cur.results.get(idx).is_none_or(|r| r.state != "failed")
    {
        return Ok(false);
    }
    let step = cur.results[idx].step_id.clone();
    let prior_error = cur.results[idx].error.clone();
    // A blocked heal is logged once per proposal (`reconcile_blocked` on the step) and, while the cause stands, never
    // flips the proposal to executing and back.
    let stamped = cur.results[idx]
        .evidence
        .as_ref()
        .and_then(|e| e["reconcile_blocked"].as_str())
        .map(str::to_owned);
    let stamp = |why: &str, e: &str| {
        if stamped.is_none() {
            note_write_failure(
                "proposal",
                update_proposal(&root, &prop.id, |p| {
                    if let Some(r) = p.results.get_mut(idx) {
                        let mut ev = r.evidence.take().unwrap_or_else(|| json!({}));
                        ev["reconcile_blocked"] = json!(why);
                        r.evidence = Some(ev);
                    }
                }),
            );
            crate::scout_log::event(
                &json!({"event": "scout_auto.skill_step_reconcile_blocked", "level": "error", "proposal": prop.id, "step": step, "thread": thread, "reason": why, "error": e}),
            );
        }
    };
    if !waiting {
        let pre = match load_bucket(&root, &cur.bucket_id) {
            Err(e) => Some(("bucket_missing", e)),
            Ok(_) if activation_for(&root, &cur.bucket_id)?.is_some_and(|a| a.paused) => {
                Some(("bucket_paused", "the bucket is paused; the proposal heals when it is resumed".to_owned()))
            }
            Ok(_) => None,
        };
        if let Some((why, e)) = pre {
            stamp(why, &e);
            return Ok(false);
        }
        // Refused by the guard on an earlier pass for a reason that does not go away by itself.
        if stamped.as_deref().is_some_and(|w| !matches!(w, "bucket_paused" | "bucket_missing")) {
            return Ok(false);
        }
    }
    let before = cur.clone();
    update_proposal(&root, &prop.id, |p| {
        p.state = PropState::Executing;
        let r = &mut p.results[idx];
        let mut ev = r.evidence.take().unwrap_or_else(|| json!({}));
        ev["reconciled"] = json!(true);
        if let Some(o) = ev.as_object_mut() {
            o.remove("reconcile_blocked");
        }
        r.error = None;
        if waiting {
            r.state = "running".into();
            ev["waiting_for"] = json!("owner");
        } else {
            r.state = "executed".into();
            if let Some(o) = ev.as_object_mut() {
                o.remove("waiting_for");
            }
        }
        r.evidence = Some(ev);
    })?;
    note_write_failure(
        "issue",
        set_issue(&root, &cur.issue_id, |i| {
            i.state = IssueState::Executing;
            i.note = None; // the failure text of the cut-off run no longer applies
        }),
    );
    let restore = |why: &str, e: &str| {
        let b = before.clone();
        note_write_failure("proposal", update_proposal(&root, &before.id, |p| *p = b));
        note_write_failure(
            "issue",
            set_issue(&root, &before.issue_id, |i| {
                i.state = IssueState::Open;
                i.note = Some(e.to_owned());
            }),
        );
        stamp(why, e);
    };
    let log_ok = |outcome: &str| {
        crate::scout_log::event(
            &json!({"event": "scout_auto.skill_step_reconciled", "proposal": prop.id, "step": step, "thread": thread, "prior_error": prior_error, "outcome": outcome}),
        );
    };
    if waiting {
        log_ok("waiting_for_owner");
        return Ok(true);
    }
    let bucket = match load_bucket(&root, &cur.bucket_id) {
        Ok(b) => b,
        Err(e) => {
            restore("bucket_missing", &e);
            return Ok(false);
        }
    };
    let proof = match ensure_may_execute(&root, &prop.id, "reconcile") {
        Ok(p) => p,
        Err(b) => {
            restore(b.code, &b.message);
            return Ok(false);
        }
    };
    log_ok("done");
    let healed = read_vec::<Proposal>(&root, "proposals.json")?
        .into_iter()
        .find(|x| x.id == prop.id)
        .ok_or("Proposal vanished")?;
    // The earlier failed pass already wrote the timeline lines of the steps that ran: replay quietly.
    continue_host(rt, &healed, &bucket, &proof, true)?;
    Ok(true)
}
