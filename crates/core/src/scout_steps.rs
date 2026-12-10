//! Host-run bucket steps that need no provider write: `read_thread`, `match_issue`, `snooze`, `notify`, plus the
//! planning of `send` and `forward` and the wake-up of snoozed items.
//!
//! Included from `scout_auto.rs` (`mod steps`), so it shares its private helpers. Every step here runs on the host,
//! in order, inside `continue_host`; none of them starts a model run. State files live in `scout-automation/`:
//! `matched-issues.json` (match_issue), `snoozes.json` (snooze), `notify.json` (notify, consumed by the UI through
//! `scout_notify_pending` / `scout_notify_ack`), `thread-<proposal>.json` (the thread read by `read_thread`).
use super::*;
use chrono::{DateTime, Datelike, Duration as Dur, Local, NaiveDate, TimeZone, Timelike};

/// A matter stays open for new emails until this long after its last email.
const MATTER_OPEN_MS: i64 = 30 * 24 * 3600 * 1000;
const MATTERS_FILE: &str = "matched-issues.json";
const SNOOZES_FILE: &str = "snoozes.json";
const NOTIFY_FILE: &str = "notify.json";
/// Delivered notify records are dropped after this long.
const NOTIFY_KEEP_MS: i64 = 7 * 24 * 3600 * 1000;

pub(super) const SEND_HELD: &str = "Sending always waits for your OK";

pub(super) fn is_send_kind(kind: &str) -> bool {
    matches!(kind, "send" | "forward")
}
/// The kinds `run_internal` executes.
pub(super) fn is_host_step(kind: &str) -> bool {
    matches!(kind, "read_thread" | "match_issue" | "snooze" | "notify")
}

// ------------------------------------------------------------------ planning (shared by the sync and the manual run)

/// Plain email address list: trimmed, lower-cased, de-duplicated; `Err` names the first bad address.
pub(super) fn clean_recipients(list: &[String]) -> R<Vec<String>> {
    let mut out: Vec<String> = vec![];
    for r in list {
        let a = r.trim().to_lowercase();
        if a.is_empty() {
            continue;
        }
        if !a.contains('@')
            || a.contains(char::is_whitespace)
            || a.starts_with('@')
            || a.ends_with('@')
        {
            return Err(format!("{r:?} is not an email address"));
        }
        if !out.contains(&a) {
            out.push(a);
        }
    }
    Ok(out)
}

/// Sender address of the item (its own `from`, else the first thread message not from the account).
pub(super) fn reply_target(item: &Value, account: &str) -> Option<String> {
    item["from"]["email"]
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
        })
}

/// Args (and whether the action carries the account) for the step kinds of this module and for `send` / `forward`.
/// `None`: not one of them. `prior_draft` = the body of the nearest preceding `draft_reply` action of the same plan.
/// `Err`: the step cannot be planned (the text says why; callers show it as a needs-you reason).
pub(super) fn plan_args(
    st: &Step,
    item: &Value,
    account: &str,
    prior_draft: Option<&str>,
) -> Option<R<(Value, bool)>> {
    let ext = item["externalId"].as_str().map(str::trim).unwrap_or("");
    let thread = item["externalThreadId"]
        .as_str()
        .map(str::trim)
        .filter(|t| !t.is_empty())
        .unwrap_or(ext);
    let detail = st
        .detail
        .as_deref()
        .map(str::trim)
        .filter(|d| !d.is_empty());
    Some(match st.kind.as_str() {
        "read_thread" => {
            if thread.is_empty() {
                Err(format!(
                    "step \"{}\": this email has no thread id to read",
                    st.label
                ))
            } else {
                Ok((json!({"account": account, "thread_id": thread}), true))
            }
        }
        "match_issue" | "notify" => Ok((json!({}), false)),
        "snooze" => match st.snooze_rule.as_deref() {
            Some(r @ ("later_today" | "tomorrow_morning" | "next_week")) => {
                Ok((json!({"rule": r}), false))
            }
            Some("at") => match st.snooze_at {
                Some(at) => Ok((json!({"rule": "at", "at": at}), false)),
                None => Err(format!(
                    "step \"{}\" has no date and time to snooze until",
                    st.label
                )),
            },
            _ => Err(format!("step \"{}\" has no time to snooze until", st.label)),
        },
        "send" => {
            let body = detail
                .filter(|d| *d != sync::DRAFT_PLACEHOLDER)
                .or(prior_draft.map(str::trim).filter(|d| !d.is_empty()));
            let to = reply_target(item, account);
            match (body, to, thread.is_empty() || ext.is_empty()) {
                (None, _, _) => Err(format!("step \"{}\" has no message: write it on the step, or add a Draft a reply step with text above it", st.label)),
                (_, None, _) | (_, _, true) => Err(format!("step \"{}\": this email has no sender address, thread id or message id to reply to", st.label)),
                (Some(body), Some(to), false) => Ok((json!({"account": account, "mode": "reply", "thread_id": thread, "message_id": ext, "to": [to], "body": body}), true)),
            }
        }
        "forward" => match clean_recipients(&st.recipients) {
            Err(e) => Err(format!("step \"{}\": recipient {e}", st.label)),
            Ok(r) if r.is_empty() => Err(format!(
                "step \"{}\" has no recipient: type the address to forward to on the step",
                st.label
            )),
            Ok(_) if ext.is_empty() => Err(format!(
                "step \"{}\": this email has no message id to forward",
                st.label
            )),
            Ok(r) => Ok((
                json!({"account": account, "mode": "forward", "message_id": ext, "to": r, "body": detail.unwrap_or("")}),
                true,
            )),
        },
        _ => return None,
    })
}

/// Checks the agent-or-host supplied args of a `send` / `forward` action against its step. A forward goes only to the
/// recipients configured on the step; a send's text is the step's own text or the preceding draft's.
pub(super) fn check_outgoing(
    path: &str,
    step: &Step,
    args: &Value,
    prior_draft: Option<&str>,
) -> R<()> {
    let given: Vec<String> = strs(&args["to"]);
    let given = clean_recipients(&given).map_err(|e| format!("{path}.args.to: {e}"))?;
    if given.is_empty() {
        return Err(format!(
            "{path}.args.to: at least one recipient is required"
        ));
    }
    match step.kind.as_str() {
        "forward" => {
            let want = clean_recipients(&step.recipients)
                .map_err(|e| format!("{path}: the step's recipient {e}"))?;
            if want.is_empty() {
                return Err(format!(
                    "{path}: step {} has no recipients configured, so it cannot forward",
                    step.id
                ));
            }
            let mut a = given.clone();
            let mut b = want.clone();
            a.sort();
            b.sort();
            if a != b {
                return Err(format!(
                    "{path}.args.to: a forward goes only to the recipients set on the step ({})",
                    want.join(", ")
                ));
            }
            if args["mode"].as_str() != Some("forward") {
                return Err(format!("{path}.args.mode: must be \"forward\""));
            }
            if args["message_id"]
                .as_str()
                .is_none_or(|m| !crate::scout_mail::is_hex_id(m))
            {
                return Err(format!(
                    "{path}.args.message_id: the Gmail message id to forward is required"
                ));
            }
            let note = step.detail.as_deref().map(str::trim).unwrap_or("");
            if args["body"].as_str().map(str::trim).unwrap_or("") != note {
                return Err(format!(
                    "{path}.args.body: a forward carries only the note written on the step"
                ));
            }
        }
        _ => {
            if args["mode"].as_str() != Some("reply") {
                return Err(format!(
                    "{path}.args.mode: a send step replies to the sender (mode \"reply\")"
                ));
            }
            if args["thread_id"]
                .as_str()
                .is_none_or(|t| t.trim().is_empty())
            {
                return Err(format!(
                    "{path}.args.thread_id: the Gmail thread id is required"
                ));
            }
            let own = step
                .detail
                .as_deref()
                .map(str::trim)
                .filter(|d| !d.is_empty() && *d != sync::DRAFT_PLACEHOLDER);
            let want = own
                .or(prior_draft.map(str::trim).filter(|d| !d.is_empty()))
                .ok_or_else(|| {
                    format!(
                        "{path}: step {} has no message text and no Draft a reply step above it",
                        step.id
                    )
                })?;
            if args["body"].as_str().map(str::trim) != Some(want) {
                return Err(format!("{path}.args.body: a send uses only the step's own text or the Draft a reply text above it"));
            }
        }
    }
    Ok(())
}

// ------------------------------------------------------------------ item access

fn load_item(root: &Path, item_id: &str) -> R<Value> {
    let inbox = read_file_value(root, "scout-v6/scout-inbox.json")?
        .ok_or("scout-v6/scout-inbox.json is missing")?;
    inbox["items"]
        .as_array()
        .and_then(|l| l.iter().find(|i| i["id"].as_str() == Some(item_id)))
        .cloned()
        .ok_or_else(|| format!("Item {item_id} is not in scout-v6/scout-inbox.json"))
}
fn sender_text(item: &Value) -> String {
    let f = &item["from"];
    [f["name"].as_str(), f["email"].as_str()]
        .into_iter()
        .flatten()
        .map(str::trim)
        .find(|s| !s.is_empty())
        .unwrap_or("Unknown sender")
        .to_owned()
}

// ------------------------------------------------------------------ read_thread

fn thread_path(root: &Path, proposal_id: &str) -> PathBuf {
    dir(root).join(format!(
        "thread-{}.json",
        &sha_hex(&["thread", proposal_id])[..16]
    ))
}
/// The thread a `read_thread` step stored for this proposal (None when no such step ran).
pub(super) fn load_thread(root: &Path, proposal_id: &str) -> Option<Value> {
    serde_json::from_slice(&fs::read(thread_path(root, proposal_id)).ok()?).ok()
}
pub(super) fn drop_thread(root: &Path, proposal_id: &str) {
    let _ = fs::remove_file(thread_path(root, proposal_id));
}
fn read_thread_step(
    proof: &guard::ExecProof,
    root: &Path,
    prop: &Proposal,
    a: &ActionPreview,
) -> R<Value> {
    let account = a.exec_args["account"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("account: missing")?;
    if !proof.allows_account(account) {
        return Err(format!("Execution blocked (account_out_of_scope): {account} is not an email account of bucket {}", proof.bucket_name));
    }
    let thread_id = a.exec_args["thread_id"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("thread_id: missing")?;
    let thread = crate::scout_mail::thread(root, account, Some(thread_id), None)
        .map_err(|e| format!("Could not read the thread {thread_id} of {account}: {e}"))?;
    let n = thread["messages"].as_array().map_or(0, Vec::len);
    if n == 0 {
        return Err(format!(
            "The thread {thread_id} of {account} came back with no messages"
        ));
    }
    write_private_atomic(
        &thread_path(root, &prop.id),
        &serde_json::to_vec(&thread).map_err(|e| e.to_string())?,
    )?;
    Ok(
        json!({"thread_id": thread_id, "messages": n, "subject": thread["subject"].as_str().unwrap_or("")}),
    )
}
/// Plain text of a stored thread, newest message last, capped (for task details).
pub(super) fn latest_message_text(thread: &Value) -> Option<String> {
    let m = thread["messages"].as_array()?.last()?;
    let body = m["text"]
        .as_str()
        .filter(|b| !b.trim().is_empty())
        .or_else(|| m["body"].as_str())
        .or_else(|| m["snippet"].as_str())?;
    Some(
        body.split_whitespace()
            .collect::<Vec<_>>()
            .join(" ")
            .chars()
            .take(600)
            .collect(),
    )
}

// ------------------------------------------------------------------ match_issue

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MatchedIssue {
    pub id: String,
    pub bucket_id: String,
    pub title: String,
    pub sender: String,
    pub subject_key: String,
    pub thread_ids: Vec<String>,
    pub item_ids: Vec<String>,
    pub opened_at: i64,
    pub last_at: i64,
}

/// Subject without reply/forward prefixes and spacing, lower-case.
pub(super) fn subject_key(s: &str) -> String {
    let mut t = s.trim().to_lowercase();
    loop {
        let before = t.clone();
        for p in ["re:", "fwd:", "fw:", "aw:", "sv:"] {
            if let Some(r) = t.strip_prefix(p) {
                t = r.trim_start().to_owned();
            }
        }
        if t == before {
            break;
        }
    }
    t.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Which open issue of the bucket this email belongs to, by deterministic keys only: the same thread first, then the
/// same sender with the same normalised subject. `None` = a new issue.
pub(super) fn find_issue<'a>(
    issues: &'a [MatchedIssue],
    bucket_id: &str,
    thread_id: &str,
    sender: &str,
    key: &str,
    now: i64,
) -> Option<(&'a MatchedIssue, &'static str)> {
    let open = |i: &&MatchedIssue| i.bucket_id == bucket_id && now - i.last_at <= MATTER_OPEN_MS;
    if !thread_id.is_empty() {
        if let Some(i) = issues
            .iter()
            .filter(open)
            .find(|i| i.thread_ids.iter().any(|t| t == thread_id))
        {
            return Some((i, "thread"));
        }
    }
    if !sender.is_empty() && !key.is_empty() {
        if let Some(i) = issues
            .iter()
            .filter(open)
            .find(|i| i.sender == sender && i.subject_key == key)
        {
            return Some((i, "sender_subject"));
        }
    }
    None
}

fn match_issue_step(root: &Path, prop: &Proposal, bucket: &Bucket) -> R<Value> {
    let item = load_item(root, &prop.item_id)?;
    let thread_ctx = load_thread(root, &prop.id);
    let thread_id = item["externalThreadId"]
        .as_str()
        .or_else(|| item["externalId"].as_str())
        .map(str::trim)
        .unwrap_or("")
        .to_owned();
    let sender = item["from"]["email"]
        .as_str()
        .unwrap_or("")
        .trim()
        .to_lowercase();
    let subject = thread_ctx
        .as_ref()
        .and_then(|t| t["subject"].as_str())
        .filter(|s| !s.trim().is_empty())
        .or_else(|| item["title"].as_str())
        .unwrap_or("")
        .trim()
        .to_owned();
    let key = subject_key(&subject);
    let now = now_ms();
    let _g = lock();
    let mut issues: Vec<MatchedIssue> = read_vec(root, MATTERS_FILE)?;
    // A retry of the same step on the same item changes nothing.
    if let Some(i) = issues
        .iter()
        .find(|i| i.bucket_id == bucket.id && i.item_ids.contains(&prop.item_id))
    {
        return Ok(
            json!({"issue_id": i.id, "title": i.title, "matched_by": "thread", "created": false, "count": i.item_ids.len(), "already": true}),
        );
    }
    let hit = find_issue(&issues, &bucket.id, &thread_id, &sender, &key, now)
        .map(|(i, by)| (i.id.clone(), by));
    let (id, by, created) = match hit {
        Some((id, by)) => (id, by, false),
        None => {
            let id = sha_hex(&["issue", &bucket.id, &prop.item_id])[..12].to_owned();
            let title = if subject.is_empty() {
                "(no subject)".to_owned()
            } else {
                subject.chars().take(120).collect()
            };
            issues.push(MatchedIssue {
                id: id.clone(),
                bucket_id: bucket.id.clone(),
                title,
                sender: sender.clone(),
                subject_key: key.clone(),
                thread_ids: vec![],
                item_ids: vec![],
                opened_at: now,
                last_at: now,
            });
            (id, "new", true)
        }
    };
    let i = issues
        .iter_mut()
        .find(|i| i.id == id)
        .ok_or("issue vanished")?;
    if !thread_id.is_empty() && !i.thread_ids.contains(&thread_id) {
        i.thread_ids.push(thread_id.clone());
    }
    i.item_ids.push(prop.item_id.clone());
    i.last_at = now;
    let out = json!({"issue_id": i.id, "title": i.title, "matched_by": by, "created": created, "count": i.item_ids.len(), "thread_id": thread_id});
    write_vec(root, MATTERS_FILE, &issues)?;
    drop(_g);
    let (title, count) = (i_title(&out), out["count"].as_u64().unwrap_or(1));
    patch_item(root, &prop.item_id, |it| {
        it.insert(
            "issue".into(),
            json!({"id": id, "title": title, "count": count}),
        );
    })?;
    Ok(out)
}
fn i_title(v: &Value) -> String {
    v["title"].as_str().unwrap_or("").to_owned()
}
/// Undo of `match_issue`: the item leaves its issue; an issue left empty is removed.
fn detach_issue(root: &Path, issue_id: &str, item_id: &str) -> R<()> {
    {
        let _g = lock();
        let mut issues: Vec<MatchedIssue> = read_vec(root, MATTERS_FILE)?;
        if let Some(i) = issues.iter_mut().find(|i| i.id == issue_id) {
            i.item_ids.retain(|x| x != item_id);
        }
        issues.retain(|i| !i.item_ids.is_empty());
        write_vec(root, MATTERS_FILE, &issues)?;
    }
    patch_item(root, item_id, |it| {
        it.remove("issue");
    })
}

// ------------------------------------------------------------------ snooze

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct Snooze {
    pub id: String,
    pub item_id: String,
    pub bucket_id: String,
    pub proposal_id: String,
    pub step_id: String,
    pub until: i64,
    pub created_at: i64,
}

fn at_hour(d: NaiveDate, hour: u32) -> R<DateTime<Local>> {
    let naive = d.and_hms_opt(hour, 0, 0).ok_or("invalid time")?;
    Local
        .from_local_datetime(&naive)
        .earliest()
        .ok_or_else(|| "that local time does not exist (daylight saving)".to_owned())
}
/// The wake-up time (epoch ms) of a snooze rule, in the user's local time zone.
pub(super) fn resolve_until(rule: &str, at: Option<i64>, now: DateTime<Local>) -> R<i64> {
    let today = now.date_naive();
    let t = match rule {
        "later_today" => {
            let soon = now + Dur::hours(3);
            if soon.date_naive() == today && soon.hour() < 20 {
                soon.with_second(0).unwrap_or(soon)
            } else if now.hour() < 20 {
                at_hour(today, 20)?
            } else {
                at_hour(today.succ_opt().ok_or("date overflow")?, 9)?
            }
        }
        "tomorrow_morning" => at_hour(today.succ_opt().ok_or("date overflow")?, 9)?,
        "next_week" => {
            let ahead = match (7 - now.weekday().num_days_from_monday()) % 7 {
                0 => 7,
                n => n,
            };
            at_hour(today + Dur::days(i64::from(ahead)), 9)?
        }
        "at" => {
            let at = at.ok_or("no date and time was set on the step")?;
            if at <= now.timestamp_millis() {
                return Err("The chosen snooze time has already passed; choose a later one".into());
            }
            return Ok(at);
        }
        other => return Err(format!("unknown snooze rule {other:?}")),
    };
    Ok(t.timestamp_millis())
}
pub(super) fn describe_until(until: i64) -> String {
    chrono::DateTime::from_timestamp_millis(until)
        .map(|d| d.with_timezone(&Local).format("%a %d %b %H:%M").to_string())
        .unwrap_or_else(|| until.to_string())
}

fn snooze_step(root: &Path, prop: &Proposal, bucket: &Bucket, a: &ActionPreview) -> R<Value> {
    let rule = a.exec_args["rule"].as_str().ok_or("rule: missing")?;
    let id = sha_hex(&["snooze", &prop.id, &a.step_id])[..16].to_owned();
    // A retry keeps the time chosen the first time.
    if let Some(s) = read_vec::<Snooze>(root, SNOOZES_FILE)?
        .into_iter()
        .find(|s| s.id == id)
    {
        return Ok(json!({"until": s.until, "rule": rule, "snooze": id, "already": true}));
    }
    let until = resolve_until(rule, a.exec_args["at"].as_i64(), Local::now())?;
    {
        let _g = lock();
        let mut all: Vec<Snooze> = read_vec(root, SNOOZES_FILE)?;
        all.retain(|s| s.item_id != prop.item_id);
        all.push(Snooze {
            id: id.clone(),
            item_id: prop.item_id.clone(),
            bucket_id: bucket.id.clone(),
            proposal_id: prop.id.clone(),
            step_id: a.step_id.clone(),
            until,
            created_at: now_ms(),
        });
        write_vec(root, SNOOZES_FILE, &all)?;
    }
    Ok(json!({"until": until, "rule": rule, "snooze": id}))
}
/// The item is parked (the host sets this once the proposal finishes; see `continue_host`).
pub(super) fn park_item(it: &mut Map<String, Value>, until: i64) {
    it.insert("status".into(), json!("snoozed"));
    it.insert("snoozedUntil".into(), json!(until));
    it.remove("resurfacedAt");
}
fn unsnooze(root: &Path, snooze_id: &str) -> R<()> {
    let _g = lock();
    let mut all: Vec<Snooze> = read_vec(root, SNOOZES_FILE)?;
    all.retain(|s| s.id != snooze_id);
    write_vec(root, SNOOZES_FILE, &all)
}
/// Brings every snoozed item whose time has come back to Scout, marked as resurfaced. Does nothing (and reads
/// nothing but one missing file) while no snooze exists. Returns how many items came back.
pub fn wake_due(root: &Path, now: i64) -> R<usize> {
    if !dir(root).join(SNOOZES_FILE).exists() {
        return Ok(0);
    }
    let due: Vec<Snooze> = read_vec::<Snooze>(root, SNOOZES_FILE)?
        .into_iter()
        .filter(|s| s.until <= now)
        .collect();
    let mut woke = 0;
    for s in &due {
        let res = patch_item(root, &s.item_id, |it| {
            if it.get("status").and_then(Value::as_str) == Some("snoozed") {
                it.insert("status".into(), json!("new"));
                it.remove("snoozedUntil");
                it.insert("resurfacedAt".into(), json!(now));
                it.insert("isNew".into(), json!(true));
                push_timeline(
                    it,
                    now,
                    "Back from snooze",
                    Some(&format!("Snoozed until {}", describe_until(s.until))),
                );
            }
        });
        match res {
            Ok(()) => {
                crate::scout_log::event(
                    &json!({"event": "scout.snooze.woke", "item": s.item_id, "bucket": s.bucket_id, "proposal": s.proposal_id, "until": s.until}),
                );
                woke += 1;
            }
            // The item is gone (deleted or reconciled away): say so and drop the wake-up; never retry forever.
            Err(e) => crate::scout_log::event(
                &json!({"event": "scout.snooze.wake_failed", "item": s.item_id, "bucket": s.bucket_id, "error": e}),
            ),
        }
        unsnooze(root, &s.id)?;
    }
    Ok(woke)
}

// ------------------------------------------------------------------ notify

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct NotifyRecord {
    pub id: String,
    pub bucket_id: String,
    pub bucket_name: String,
    pub item_id: String,
    pub proposal_id: String,
    pub step_id: String,
    pub sender: String,
    pub subject: String,
    pub at: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivered_at: Option<i64>,
}
pub(super) fn notify_step(
    root: &Path,
    prop: &Proposal,
    bucket: &Bucket,
    a: &ActionPreview,
) -> R<Value> {
    let item = load_item(root, &prop.item_id)?;
    let id = sha_hex(&["notify", &prop.id, &a.step_id])[..16].to_owned();
    let _g = lock();
    let mut all: Vec<NotifyRecord> = read_vec(root, NOTIFY_FILE)?;
    if !all.iter().any(|r| r.id == id) {
        all.push(NotifyRecord {
            id: id.clone(),
            bucket_id: bucket.id.clone(),
            bucket_name: bucket.name.clone(),
            item_id: prop.item_id.clone(),
            proposal_id: prop.id.clone(),
            step_id: a.step_id.clone(),
            sender: sender_text(&item),
            subject: item["title"].as_str().unwrap_or("").trim().to_owned(),
            at: now_ms(),
            delivered_at: None,
        });
        write_vec(root, NOTIFY_FILE, &all)?;
    }
    Ok(json!({"record": id}))
}
/// `scout_notify_pending`: records the UI has not shown yet, oldest first.
pub fn notify_pending(root: &Path) -> R<Value> {
    let mut all: Vec<NotifyRecord> = read_vec(root, NOTIFY_FILE)?;
    all.retain(|r| r.delivered_at.is_none());
    all.sort_by_key(|r| r.at);
    Ok(json!({"records": all}))
}
/// `scout_notify_ack {ids}`: marks records delivered (also across restarts) and drops old delivered ones.
pub fn notify_ack(root: &Path, p: &Value) -> R<Value> {
    let ids = strs(&p["ids"]);
    let now = now_ms();
    let _g = lock();
    let mut all: Vec<NotifyRecord> = read_vec(root, NOTIFY_FILE)?;
    let mut n = 0;
    for r in all
        .iter_mut()
        .filter(|r| r.delivered_at.is_none() && ids.contains(&r.id))
    {
        r.delivered_at = Some(now);
        n += 1;
    }
    all.retain(|r| r.delivered_at.is_none_or(|d| now - d < NOTIFY_KEEP_MS));
    if n > 0 || !all.is_empty() || dir(root).join(NOTIFY_FILE).exists() {
        write_vec(root, NOTIFY_FILE, &all)?;
    }
    Ok(json!({"acked": n}))
}

/// "a@x.com, b@y.com" from a send result's `to`.
pub(super) fn to_text(evidence: &Value) -> String {
    let l = strs(&evidence["to"]);
    if l.is_empty() {
        "the recipient".into()
    } else {
        l.join(", ")
    }
}

// ------------------------------------------------------------------ dispatch

/// Runs one of the host steps. The caller holds the guard proof (which only the guard can make).
pub(super) fn run_internal(
    proof: &guard::ExecProof,
    root: &Path,
    prop: &Proposal,
    bucket: &Bucket,
    a: &ActionPreview,
) -> R<Value> {
    match a.kind.as_str() {
        "read_thread" => read_thread_step(proof, root, prop, a),
        "match_issue" => match_issue_step(root, prop, bucket),
        "snooze" => snooze_step(root, prop, bucket, a),
        "notify" => notify_step(root, prop, bucket, a),
        k => Err(format!("{k} is not a host step")),
    }
}
/// Reverses the in-process undo records of this module; `None` when `u` is not one of them.
pub(super) fn undo_in_process(root: &Path, u: &Value) -> Option<R<()>> {
    match u["kind"].as_str() {
        Some("detach_issue") => Some(detach_issue(
            root,
            u["issue_id"].as_str().unwrap_or(""),
            u["item_id"].as_str().unwrap_or(""),
        )),
        Some("unsnooze") => Some(unsnooze(root, u["snooze"].as_str().unwrap_or(""))),
        _ => None,
    }
}
/// The undo record of a finished host step.
pub(super) fn undo_for(a: &ActionPreview, evidence: &Value, item_id: &str) -> Option<UndoStep> {
    let (undo, note) = match a.kind.as_str() {
        "match_issue" => (
            json!({"kind": "detach_issue", "issue_id": evidence["issue_id"], "item_id": item_id}),
            "Attached to an issue",
        ),
        "snooze" => (
            json!({"kind": "unsnooze", "snooze": evidence["snooze"], "item_id": item_id}),
            "Snoozed",
        ),
        _ => return None,
    };
    Some(UndoStep {
        step_id: a.step_id.clone(),
        kind: a.kind.clone(),
        reversible: true,
        undo: Some(undo),
        note: note.into(),
    })
}
