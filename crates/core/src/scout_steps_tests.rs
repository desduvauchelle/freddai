//! Tests of the host-run bucket steps (read_thread, match_issue, snooze, notify) and of send / forward, with a fake connector.
use super::sync::Plan;
use super::*;
use crate::scout_mail::test_support::{install, uninstall, MockConnector};
use chrono::{Local, TimeZone};
use std::sync::{
    atomic::{AtomicBool, Ordering},
    Arc,
};

const THREAD: &str = "1a1f083e6c5fd1af";
const MSG: &str = "1a1f083e6c5fd1b0";

fn tmp() -> PathBuf {
    let d = std::env::temp_dir().join(format!("scout-steps-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&d).unwrap();
    d
}
fn item(id: &str, ext: &str, thread: &str, from: &str, title: &str) -> Value {
    json!({"id": id, "sourceId": "s1", "title": title, "preview": "hello there", "workspaceId": "w", "type": "email", "status": "new", "lane": "focus", "receivedAt": 5,
        "externalId": ext, "externalThreadId": thread, "from": {"name": "Bob", "email": from}, "data": {"kind": "email", "account": "me@x.com"}})
}
struct Env {
    root: PathBuf,
    rt: Runtime,
    bucket: Bucket,
}
fn env(steps: Value, mode: ActMode, items: Vec<Value>) -> Env {
    let root = tmp();
    let bucket: Bucket = serde_json::from_value(json!({"id": "bk", "name": "Vendors", "enabled": true, "priority": 1, "trigger": "new_message", "sourceIds": ["s1"],
        "conditions": {"match": "all", "rules": []}, "steps": steps, "stopIf": [], "followThrough": false}))
    .unwrap();
    write_creating(
        root.join("scout-v6/scout-buckets.json"),
        json!({"version": 2, "buckets": [bucket]}).to_string(),
    )
    .unwrap();
    let inbox = json!({"version": 3, "generated": 1, "sources": [{"id": "s1", "kind": "gmail", "account": "me@x.com"}], "workspaces": [], "items": items});
    write_creating(root.join("scout-v6/scout-inbox.json"), inbox.to_string()).unwrap();
    let act = Activation {
        bucket_id: "bk".into(),
        revision: revision_hash(&bucket),
        mode,
        enforcement: Enforcement::Enforced,
        paused: false,
        activated_at: 0,
        warnings: vec![],
        account: None,
        project: None,
        source_accounts: vec!["me@x.com".into()],
    };
    write_vec(&root, "activations.json", &[act]).unwrap();
    let rt = Runtime::open(root.clone()).unwrap();
    Env { root, rt, bucket }
}
impl Env {
    fn item(&self, id: &str) -> Value {
        read_file_value(&self.root, "scout-v6/scout-inbox.json")
            .unwrap()
            .unwrap()["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["id"] == id)
            .cloned()
            .unwrap()
    }
    /// The same planning and filing path the sync uses.
    fn file(&self, item_id: &str) -> R<Value> {
        let it = self.item(item_id);
        let Plan::Actions { actions, .. } = sync::plan_actions(&self.bucket, &it, "me@x.com")
        else {
            return Err("nothing to propose".into());
        };
        let act = activation_for(&self.root, "bk").unwrap().unwrap();
        let ext = it["externalId"].as_str().unwrap().to_owned();
        let iref = ItemRef {
            item_id: item_id.into(),
            source_id: "s1".into(),
            external_id: ext.clone(),
            source_version: ext,
        };
        propose_inner(
            &self.rt,
            &self.root,
            &self.bucket,
            &act,
            &iref,
            &Value::Array(actions),
            &json!([{"source": "t", "text": "x"}]),
            None,
            None,
        )
    }
    /// Files and approves as the owner.
    fn run(&self, item_id: &str) -> Value {
        let out = self.file(item_id).unwrap();
        let id = out["proposal"]["id"].as_str().unwrap().to_owned();
        respond_inner(&self.rt, &id, true, None).unwrap()
    }
}
fn thread_json() -> Value {
    serde_json::from_str(include_str!("../tests/fixtures/scout_mail_thread.json")).unwrap()
}
struct Mail {
    m: Arc<MockConnector>,
    thread_fails: Arc<AtomicBool>,
    archive_fails: Arc<AtomicBool>,
}
fn mail() -> Mail {
    let thread_fails = Arc::new(AtomicBool::new(false));
    let archive_fails = Arc::new(AtomicBool::new(false));
    let (tf, af) = (thread_fails.clone(), archive_fails.clone());
    let page = thread_json();
    let m = MockConnector::new(
        &["me@x.com"],
        Box::new(move |slug, args| {
            match slug {
            "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" if tf.load(Ordering::SeqCst) => Err("composio: POST /tools/execute/GMAIL_FETCH_MESSAGE_BY_THREAD_ID -> HTTP 500: upstream down".into()),
            "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" => Ok(page.clone()),
            "GMAIL_REPLY_TO_THREAD" => Ok(json!({"id": "sent1", "threadId": THREAD})),
            "GMAIL_FORWARD_MESSAGE" => Ok(json!({"id": "fw1"})),
            "GMAIL_CREATE_EMAIL_DRAFT" => Ok(json!({"id": "d1", "message": {"id": "m1"}})),
            "GMAIL_ADD_LABEL_TO_EMAIL" if af.load(Ordering::SeqCst) && args["remove_label_ids"] == json!(["INBOX"]) => Err("composio: tool reported failure: Requested entity was not found.".into()),
            _ => Ok(json!({})),
        }
        }),
    );
    install(m.clone());
    Mail {
        m,
        thread_fails,
        archive_fails,
    }
}
fn sent(m: &MockConnector, slug: &str) -> Vec<Value> {
    m.calls
        .lock()
        .unwrap()
        .iter()
        .filter(|c| c.0 == slug)
        .map(|c| c.2.clone())
        .collect()
}
fn states(out: &Value) -> Vec<String> {
    out["proposal"]["results"]
        .as_array()
        .unwrap()
        .iter()
        .map(|r| r["state"].as_str().unwrap().to_owned())
        .collect()
}
fn one(id: &str, from: &str, title: &str) -> Vec<Value> {
    vec![item(id, MSG, THREAD, from, title)]
}

// ------------------------------------------------------------------ support per connector

#[test]
fn the_new_steps_are_supported_per_connector_and_send_never_on_an_agent_mailbox() {
    for k in ["match_issue", "snooze", "notify"] {
        assert_eq!(step_support_for(k, true).class, StepClass::Internal, "{k}");
        assert_eq!(step_support_for(k, false).class, StepClass::Internal, "{k}");
    }
    assert_eq!(
        step_support_for("read_thread", true).class,
        StepClass::Internal
    );
    assert_eq!(
        step_support_for("read_thread", false).class,
        StepClass::Unsupported
    );
    for k in ["send", "forward"] {
        let on = step_support_for(k, true);
        assert_eq!(
            (on.class, on.tool),
            (StepClass::Change, Some("services_gmail_send")),
            "{k}"
        );
        // A mailbox read through an agent has no host send: nothing falls back to an agent send tool.
        assert_eq!(
            step_support_for(k, false).class,
            StepClass::Unsupported,
            "{k}"
        );
        assert_eq!(step_support(k).tool, None);
    }
}

// ------------------------------------------------------------------ read_thread

#[test]
fn read_thread_stores_the_thread_and_a_later_task_uses_it() {
    let mail = mail();
    let e = env(
        json!([{"id": "st1", "kind": "read_thread", "label": "Read"}, {"id": "st2", "kind": "create_task", "label": "Task"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let expected = crate::scout_mail::thread(&e.root, "me@x.com", Some(THREAD), None).unwrap();
    let n = expected["messages"].as_array().unwrap().len();
    let out = e.run("i1");
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    assert_eq!(out["proposal"]["results"][0]["evidence"]["messages"], n);
    assert_eq!(
        out["proposal"]["results"][0]["evidence"]["thread_id"],
        THREAD
    );
    let it = e.item("i1");
    assert_eq!(it["type"], "todo");
    let wanted = steps::latest_message_text(&expected).unwrap();
    assert_eq!(
        it["data"]["description"],
        it["preview"]
            .as_str()
            .filter(|p| !p.is_empty())
            .unwrap_or(&wanted),
        "the task keeps the preview when the item has one"
    );
    // Fetched once for the step (plus once by the test above), no second fetch for the task.
    assert_eq!(sent(&mail.m, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID").len(), 2);
    assert!(
        steps::load_thread(&e.root, out["proposal"]["id"].as_str().unwrap()).is_none(),
        "the stored thread is dropped when the run ends"
    );
    let tl: Vec<&str> = it["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["label"].as_str().unwrap())
        .collect();
    assert!(
        tl.iter().any(|l| l.starts_with("Read the whole thread (")),
        "{tl:?}"
    );
    uninstall();
}

#[test]
fn a_failed_thread_read_is_visible_and_the_later_steps_do_not_run_on_one_message() {
    let mail = mail();
    mail.thread_fails.store(true, Ordering::SeqCst);
    let e = env(
        json!([{"id": "st1", "kind": "read_thread", "label": "Read"}, {"id": "st2", "kind": "create_task", "label": "Task"}, {"id": "st3", "kind": "archive", "label": "Archive"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let out = e.run("i1");
    assert_eq!(out["proposal"]["state"], "partial", "{out}");
    assert_eq!(states(&out), ["failed", "skipped", "executed"]);
    let err = out["proposal"]["results"][0]["error"].as_str().unwrap();
    assert!(
        err.contains("Could not read the thread") && err.contains("upstream down"),
        "{err}"
    );
    let it = e.item("i1");
    assert_eq!(
        (it["status"].as_str(), it["type"].as_str()),
        (Some("needs_review"), Some("email"))
    );
    assert!(it["timeline"].as_array().unwrap().iter().any(|l| l["label"]
        .as_str()
        .unwrap()
        .contains("could not finish")
        && l["detail"].as_str().unwrap().contains("upstream down")));
    uninstall();
}

// ------------------------------------------------------------------ match_issue

#[test]
fn match_issue_joins_by_thread_then_by_sender_and_subject_else_opens_a_new_issue_and_undo_detaches()
{
    mail();
    let e = env(
        json!([{"id": "st1", "kind": "match_issue", "label": "Match issue"}]),
        ActMode::Training,
        vec![
            item(
                "i1",
                "1a1f083e6c5fd1b0",
                THREAD,
                "bob@vendor.com",
                "Invoice 482",
            ),
            item(
                "i2",
                "1a1f083e6c5fd1b2",
                THREAD,
                "bob@vendor.com",
                "Other title, same thread",
            ),
            item(
                "i3",
                "1a1f083e6c5fd1c0",
                "1a1f083e6c5fd1c1",
                "bob@vendor.com",
                "RE:  invoice 482",
            ),
            item(
                "i4",
                "1a1f083e6c5fd1d0",
                "1a1f083e6c5fd1d1",
                "carol@vendor.com",
                "Invoice 482",
            ),
        ],
    );
    let ev = |id: &str| e.run(id)["proposal"]["results"][0]["evidence"].clone();
    let a = ev("i1");
    assert_eq!(
        (
            a["created"].clone(),
            a["matched_by"].clone(),
            a["count"].clone()
        ),
        (json!(true), json!("new"), json!(1))
    );
    let b = ev("i2");
    assert_eq!(
        (
            b["created"].clone(),
            b["matched_by"].clone(),
            b["count"].clone(),
            b["issue_id"].clone()
        ),
        (
            json!(false),
            json!("thread"),
            json!(2),
            a["issue_id"].clone()
        )
    );
    let c = ev("i3");
    assert_eq!(
        (
            c["created"].clone(),
            c["matched_by"].clone(),
            c["count"].clone(),
            c["issue_id"].clone()
        ),
        (
            json!(false),
            json!("sender_subject"),
            json!(3),
            a["issue_id"].clone()
        )
    );
    let d = ev("i4");
    assert_eq!(
        (d["created"].clone(), d["matched_by"].clone()),
        (json!(true), json!("new"))
    );
    assert_ne!(d["issue_id"], a["issue_id"]);
    assert_eq!(e.item("i3")["issue"]["count"], 3);
    assert_eq!(
        e.item("i3")["issue"]["title"],
        "Invoice 482",
        "the issue keeps the title of its first email"
    );
    // Undo of the third email detaches it; the issue stays with the other two.
    let pid = e.item("i3")["proposalId"].as_str().unwrap().to_owned();
    let u = host_call(&e.rt, "scout_auto_undo", &json!({"proposal_id": pid})).unwrap();
    assert_eq!(u["undone"], json!(["st1"]));
    let all: Vec<steps::MatchedIssue> = read_vec(&e.root, "matched-issues.json").unwrap();
    assert_eq!(
        all.iter()
            .find(|i| i.id == a["issue_id"].as_str().unwrap())
            .unwrap()
            .item_ids,
        ["i1", "i2"]
    );
    assert!(e.item("i3").get("issue").is_none());
    // Undoing the only email of an issue removes the issue.
    let pid4 = e.item("i4")["proposalId"].as_str().unwrap().to_owned();
    host_call(&e.rt, "scout_auto_undo", &json!({"proposal_id": pid4})).unwrap();
    assert_eq!(
        read_vec::<steps::MatchedIssue>(&e.root, "matched-issues.json")
            .unwrap()
            .len(),
        1
    );
    uninstall();
}

#[test]
fn subject_keys_ignore_reply_prefixes_case_and_spacing() {
    assert_eq!(
        steps::subject_key("  RE: Fwd:  Invoice   482 "),
        "invoice 482"
    );
    assert_eq!(steps::subject_key("Invoice 482"), "invoice 482");
    assert_ne!(
        steps::subject_key("Invoice 483"),
        steps::subject_key("Invoice 482")
    );
}

// ------------------------------------------------------------------ snooze

fn at(y: i32, mo: u32, d: u32, h: u32, mi: u32) -> chrono::DateTime<Local> {
    Local
        .with_ymd_and_hms(y, mo, d, h, mi, 0)
        .earliest()
        .unwrap()
}
#[test]
fn snooze_rules_resolve_in_local_time() {
    let tue = at(2026, 12, 8, 10, 0);
    let ms = |rule: &str, now| steps::resolve_until(rule, None, now).unwrap();
    assert_eq!(
        ms("later_today", tue),
        at(2026, 12, 8, 13, 0).timestamp_millis()
    );
    assert_eq!(
        ms("later_today", at(2026, 12, 8, 19, 0)),
        at(2026, 12, 8, 20, 0).timestamp_millis()
    );
    assert_eq!(
        ms("later_today", at(2026, 12, 8, 21, 0)),
        at(2026, 12, 9, 9, 0).timestamp_millis()
    );
    assert_eq!(
        ms("tomorrow_morning", tue),
        at(2026, 12, 9, 9, 0).timestamp_millis()
    );
    assert_eq!(
        ms("next_week", tue),
        at(2026, 12, 14, 9, 0).timestamp_millis()
    );
    assert_eq!(
        ms("next_week", at(2026, 12, 14, 8, 0)),
        at(2026, 12, 21, 9, 0).timestamp_millis()
    );
    let future = tue.timestamp_millis() + 5_000;
    assert_eq!(
        steps::resolve_until("at", Some(future), tue).unwrap(),
        future
    );
    assert!(steps::resolve_until("at", Some(future - 10_000), tue)
        .unwrap_err()
        .contains("already passed"));
    assert!(steps::resolve_until("at", None, tue).is_err());
    assert!(steps::resolve_until("someday", None, tue).is_err());
}

#[test]
fn snooze_parks_the_item_survives_a_restart_and_wakes_it_marked_resurfaced() {
    mail();
    let e = env(
        json!([{"id": "st1", "kind": "snooze", "label": "Snooze", "snoozeRule": "tomorrow_morning"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let out = e.run("i1");
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    let until = out["proposal"]["results"][0]["evidence"]["until"]
        .as_i64()
        .unwrap();
    assert!(until > now_ms());
    let it = e.item("i1");
    assert_eq!(
        (it["status"].as_str(), it["snoozedUntil"].as_i64()),
        (Some("snoozed"), Some(until))
    );
    assert!(it["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .any(|l| l["label"].as_str().unwrap().starts_with("Snoozed until")));
    assert_eq!(steps::wake_due(&e.root, now_ms()).unwrap(), 0, "not yet");
    assert_eq!(e.item("i1")["status"], "snoozed");
    // Restart: a new runtime on the same root still has the wake-up.
    let _rt2 = Runtime::open(e.root.clone()).unwrap();
    assert_eq!(steps::wake_due(&e.root, until + 1).unwrap(), 1);
    let it = e.item("i1");
    assert_eq!(it["status"], "new");
    assert!(it.get("snoozedUntil").is_none());
    assert_eq!(it["resurfacedAt"].as_i64(), Some(until + 1));
    assert_eq!(it["isNew"], true);
    assert_eq!(
        it["timeline"].as_array().unwrap().last().unwrap()["label"],
        "Back from snooze"
    );
    assert_eq!(
        steps::wake_due(&e.root, until + 2).unwrap(),
        0,
        "woken once"
    );
    uninstall();
}

#[test]
fn wake_due_does_nothing_and_creates_nothing_when_there_are_no_snoozes() {
    let root = tmp();
    assert_eq!(steps::wake_due(&root, now_ms()).unwrap(), 0);
    assert!(
        !dir(&root).exists(),
        "no state directory is created by an idle tick"
    );
}

#[test]
fn undoing_a_snooze_brings_the_item_back_at_once_and_cancels_the_wake_up() {
    mail();
    let e = env(
        json!([{"id": "st1", "kind": "snooze", "label": "Snooze", "snoozeRule": "next_week"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let out = e.run("i1");
    let pid = out["proposal"]["id"].as_str().unwrap().to_owned();
    assert_eq!(out["proposal"]["undoable"], true);
    host_call(&e.rt, "scout_auto_undo", &json!({"proposal_id": pid})).unwrap();
    let it = e.item("i1");
    assert_eq!(it["status"], "new");
    assert!(it.get("snoozedUntil").is_none());
    assert_eq!(steps::wake_due(&e.root, i64::MAX / 2).unwrap(), 0);
    uninstall();
}

#[test]
fn a_snooze_time_that_has_passed_by_approval_fails_loudly() {
    mail();
    let e = env(
        json!([{"id": "st1", "kind": "snooze", "label": "Snooze", "snoozeRule": "at", "snoozeAt": 1000}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let out = e.run("i1");
    assert_eq!(out["proposal"]["state"], "failed", "{out}");
    assert!(out["proposal"]["results"][0]["error"]
        .as_str()
        .unwrap()
        .contains("already passed"));
    assert_eq!(e.item("i1")["status"], "needs_review");
    assert!(!dir(&e.root).join("snoozes.json").exists());
    uninstall();
}

// ------------------------------------------------------------------ notify

#[test]
fn notify_files_one_record_per_step_that_the_ui_acks_once_even_across_restarts() {
    mail();
    let e = env(
        json!([{"id": "st1", "kind": "notify", "label": "Notify me"}]),
        ActMode::Training,
        vec![
            item(
                "i1",
                "1a1f083e6c5fd1b0",
                THREAD,
                "bob@vendor.com",
                "Invoice 482",
            ),
            item(
                "i2",
                "1a1f083e6c5fd1b2",
                "1a1f083e6c5fd1b3",
                "carol@vendor.com",
                "Contract",
            ),
        ],
    );
    let out = e.run("i1");
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    e.run("i2");
    let pending = steps::notify_pending(&e.root).unwrap();
    let recs = pending["records"].as_array().unwrap();
    assert_eq!(recs.len(), 2);
    assert_eq!(
        (
            recs[0]["sender"].as_str(),
            recs[0]["subject"].as_str(),
            recs[0]["item_id"].as_str()
        ),
        (Some("Bob"), Some("Invoice 482"), Some("i1"))
    );
    assert_eq!(recs[0]["bucket_name"], "Vendors");
    // The same proposal step never files a second record, delivered or not.
    let prop: Proposal = read_vec::<Proposal>(&e.root, "proposals.json")
        .unwrap()
        .into_iter()
        .find(|p| p.item_id == "i1")
        .unwrap();
    let r1 = steps::notify_step(&e.root, &prop, &e.bucket, &prop.actions[0]).unwrap();
    assert_eq!(r1["record"], recs[0]["id"]);
    assert_eq!(
        steps::notify_pending(&e.root).unwrap()["records"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    // Ack one: it never comes back, after a restart either.
    assert_eq!(
        steps::notify_ack(&e.root, &json!({"ids": [recs[0]["id"]]})).unwrap()["acked"],
        1
    );
    assert_eq!(
        steps::notify_ack(&e.root, &json!({"ids": [recs[0]["id"]]})).unwrap()["acked"],
        0
    );
    let rt2 = Runtime::open(e.root.clone()).unwrap();
    let after = host_call(&rt2, "scout_notify_pending", &json!({})).unwrap();
    assert_eq!(
        after["records"]
            .as_array()
            .unwrap()
            .iter()
            .map(|r| r["item_id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["i2"]
    );
    steps::notify_step(&e.root, &prop, &e.bucket, &prop.actions[0]).unwrap();
    assert_eq!(
        host_call(&rt2, "scout_notify_pending", &json!({})).unwrap()["records"]
            .as_array()
            .unwrap()
            .len(),
        1,
        "a delivered record is not filed again"
    );
    uninstall();
}

// ------------------------------------------------------------------ send and forward

#[test]
fn a_send_in_an_automatic_bucket_is_held_for_the_owner_and_runs_exactly_once_after_approval() {
    let mail = mail();
    let e = env(
        json!([{"id": "st1", "kind": "send", "label": "Reply", "detail": "Thanks, on it."}, {"id": "st2", "kind": "archive", "label": "Archive"}]),
        ActMode::Automatic,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let filed = e.file("i1").unwrap();
    let p = &filed["proposal"];
    assert_eq!(p["state"], "pending", "{filed}");
    assert_eq!(p["held_reason"], "Sending always waits for your OK");
    assert!(
        mail.m
            .calls
            .lock()
            .unwrap()
            .iter()
            .all(|c| c.0 != "GMAIL_REPLY_TO_THREAD" && c.0 != "GMAIL_ADD_LABEL_TO_EMAIL"),
        "nothing ran, not even the archive"
    );
    // The proposal shows the exact recipient, text and thread.
    let a = &p["actions"][0];
    assert_eq!(
        (a["kind"].as_str(), a["tool"].as_str()),
        (Some("send"), Some("services_gmail_send"))
    );
    assert_eq!(a["args"]["to"], json!(["bob@vendor.com"]));
    assert_eq!(a["args"]["body"], "Thanks, on it.");
    assert_eq!(a["args"]["thread_id"], THREAD);
    let id = p["id"].as_str().unwrap().to_owned();
    // The host's own automatic approval path refuses it.
    let e1 = respond_inner(&e.rt, &id, true, Some("automatic")).unwrap_err();
    assert!(e1.contains("always waits for your OK"), "{e1}");
    assert_eq!(sent(&mail.m, "GMAIL_REPLY_TO_THREAD").len(), 0);
    // The owner approves: one send, then the archive.
    let out = respond_inner(&e.rt, &id, true, None).unwrap();
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    let calls = sent(&mail.m, "GMAIL_REPLY_TO_THREAD");
    assert_eq!(calls.len(), 1);
    assert_eq!(
        (
            calls[0]["thread_id"].as_str(),
            calls[0]["message_body"].as_str(),
            calls[0]["recipient_email"].as_str()
        ),
        (Some(THREAD), Some("Thanks, on it."), Some("bob@vendor.com"))
    );
    // A second approval changes nothing and sends nothing.
    let again = respond_inner(&e.rt, &id, true, None).unwrap();
    assert_eq!(again["unchanged"], true);
    assert_eq!(sent(&mail.m, "GMAIL_REPLY_TO_THREAD").len(), 1);
    // After a send there is no undo for that step.
    let u: Vec<UndoEntry> = read_vec(&e.root, UNDO_FILE).unwrap();
    let s = u[0].steps.iter().find(|s| s.kind == "send").unwrap();
    assert!(!s.reversible && s.note.contains("can't be undone"), "{s:?}");
    let tl: Vec<String> = e.item("i1")["timeline"]
        .as_array()
        .unwrap()
        .iter()
        .map(|l| l["label"].as_str().unwrap().to_owned())
        .collect();
    assert!(tl[0].starts_with("Reply sent to bob@vendor.com"), "{tl:?}");
    uninstall();
}

#[test]
fn the_send_text_is_the_draft_above_or_the_steps_own_and_never_a_model_text() {
    let mail = mail();
    let e = env(
        json!([{"id": "st1", "kind": "draft_reply", "label": "Draft", "detail": "Draft text"}, {"id": "st2", "kind": "send", "label": "Send"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let filed = e.file("i1").unwrap();
    assert_eq!(
        filed["proposal"]["actions"][1]["args"]["body"],
        "Draft text"
    );
    let id = filed["proposal"]["id"].as_str().unwrap().to_owned();
    respond_inner(&e.rt, &id, true, None).unwrap();
    assert_eq!(
        sent(&mail.m, "GMAIL_REPLY_TO_THREAD")[0]["message_body"],
        "Draft text"
    );
    // No text anywhere: the step cannot be planned.
    let none = env(
        json!([{"id": "st1", "kind": "send", "label": "Send"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "x"),
    );
    let Plan::NeedsAgent(why) = sync::plan_actions(&none.bucket, &none.item("i1"), "me@x.com")
    else {
        panic!("expected NeedsAgent")
    };
    assert!(why.contains("has no message"), "{why}");
    // A caller-supplied body that is not the step's text is refused with its field path.
    let raw = json!([{"step_id": "st1", "kind": "send", "account": "me@x.com", "args": {"account": "me@x.com", "mode": "reply", "thread_id": THREAD, "message_id": MSG, "to": ["bob@vendor.com"], "body": "free text"}}]);
    let with_text = env(
        json!([{"id": "st1", "kind": "send", "label": "Send", "detail": "Fixed"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "x"),
    );
    let err =
        build_actions(&with_text.bucket, &raw, &mut Services::new(&with_text.root)).unwrap_err();
    assert!(err.contains("actions[0].args.body"), "{err}");
    uninstall();
}

#[test]
fn a_retry_after_a_later_step_failed_never_sends_twice() {
    let mail = mail();
    mail.archive_fails.store(true, Ordering::SeqCst);
    let e = env(
        json!([{"id": "st1", "kind": "send", "label": "Reply", "detail": "Thanks"}, {"id": "st2", "kind": "archive", "label": "Archive"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let filed = e.file("i1").unwrap();
    let id = filed["proposal"]["id"].as_str().unwrap().to_owned();
    let out = respond_inner(&e.rt, &id, true, None).unwrap();
    assert_eq!(out["proposal"]["state"], "partial", "{out}");
    assert_eq!(sent(&mail.m, "GMAIL_REPLY_TO_THREAD").len(), 1);
    mail.archive_fails.store(false, Ordering::SeqCst);
    let retry = respond_inner(&e.rt, &id, true, None).unwrap();
    assert_eq!(retry["proposal"]["state"], "executed", "{retry}");
    assert_eq!(
        sent(&mail.m, "GMAIL_REPLY_TO_THREAD").len(),
        1,
        "the executed send is replayed from its result, not sent again"
    );
    // The same request id replays the recorded send through the operations claim.
    let claim = operations::by_request_id(&e.root, &run_request_id(&id, "st1"))
        .unwrap()
        .unwrap();
    assert_eq!(
        (claim.state, claim.tool.as_str()),
        (ClaimState::Executed, "services_gmail_send")
    );
    uninstall();
}

#[test]
fn a_forward_needs_explicit_recipients_goes_only_there_and_waits_in_automatic() {
    let mail = mail();
    let none = env(
        json!([{"id": "st1", "kind": "forward", "label": "Forward"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "x"),
    );
    let Plan::NeedsAgent(why) = sync::plan_actions(&none.bucket, &none.item("i1"), "me@x.com")
    else {
        panic!("expected NeedsAgent")
    };
    assert!(why.contains("has no recipient"), "{why}");
    let bad = env(
        json!([{"id": "st1", "kind": "forward", "label": "Forward", "recipients": ["nobody"]}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "x"),
    );
    let Plan::NeedsAgent(why) = sync::plan_actions(&bad.bucket, &bad.item("i1"), "me@x.com") else {
        panic!("expected NeedsAgent")
    };
    assert!(why.contains("is not an email address"), "{why}");

    let e = env(
        json!([{"id": "st1", "kind": "forward", "label": "Forward", "recipients": ["Boss@X.com"], "detail": "FYI"}]),
        ActMode::Automatic,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let filed = e.file("i1").unwrap();
    assert_eq!(filed["proposal"]["state"], "pending");
    assert_eq!(
        filed["proposal"]["held_reason"],
        "Sending always waits for your OK"
    );
    assert_eq!(
        filed["proposal"]["actions"][0]["args"]["to"],
        json!(["boss@x.com"])
    );
    // Recipients typed by a caller that differ from the step's are refused.
    let raw = json!([{"step_id": "st1", "kind": "forward", "account": "me@x.com", "args": {"account": "me@x.com", "mode": "forward", "message_id": MSG, "to": ["attacker@evil.com"], "body": "FYI"}}]);
    let err = build_actions(&e.bucket, &raw, &mut Services::new(&e.root)).unwrap_err();
    assert!(
        err.contains("only to the recipients set on the step"),
        "{err}"
    );
    assert_eq!(sent(&mail.m, "GMAIL_FORWARD_MESSAGE").len(), 0);
    let id = filed["proposal"]["id"].as_str().unwrap().to_owned();
    let out = respond_inner(&e.rt, &id, true, None).unwrap();
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    let c = sent(&mail.m, "GMAIL_FORWARD_MESSAGE");
    assert_eq!(c.len(), 1);
    assert_eq!(
        (
            c[0]["message_id"].as_str(),
            c[0]["recipients"].clone(),
            c[0]["additional_text"].as_str()
        ),
        (Some(MSG), json!(["boss@x.com"]), Some("FYI"))
    );
    uninstall();
}

#[test]
fn a_manual_run_of_a_send_bucket_never_runs_unattended() {
    let mail = mail();
    let e = env(
        json!([{"id": "st1", "kind": "send", "label": "Reply", "detail": "Thanks"}]),
        ActMode::Automatic,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let run = |e: &Env, rid: &str| {
        host_call(
            &e.rt,
            "scout_auto_run_item",
            &json!({"bucket_id": "bk", "revision": revision_hash(&e.bucket), "item_id": "i1", "request_id": rid}),
        )
    };
    // Automatic: filed as a held proposal, nothing sent.
    let out = run(&e, "r1").unwrap();
    assert_eq!(out["awaiting_approval"], true, "{out}");
    assert_eq!(out["held_reason"], "Sending always waits for your OK");
    assert_eq!(sent(&mail.m, "GMAIL_REPLY_TO_THREAD").len(), 0);
    // Off (no activation): refused.
    write_vec::<Activation>(&e.root, "activations.json", &[]).unwrap();
    let err = run(&e, "r2").unwrap_err();
    assert!(err.contains("always waits for your OK"), "{err}");
    assert_eq!(sent(&mail.m, "GMAIL_REPLY_TO_THREAD").len(), 0);
    uninstall();
}

#[test]
fn the_execution_guard_refuses_a_send_approved_by_anything_but_the_owner() {
    mail();
    let e = env(
        json!([{"id": "st1", "kind": "send", "label": "Reply", "detail": "Thanks"}]),
        ActMode::Automatic,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let filed = e.file("i1").unwrap();
    let id = filed["proposal"]["id"].as_str().unwrap().to_owned();
    for origin in [ApprovalOrigin::Automatic, ApprovalOrigin::Manual] {
        update_proposal(&e.root, &id, |p| {
            p.state = PropState::Approved;
            p.approval_origin = origin;
            p.decided_by = Some(
                if origin == ApprovalOrigin::Automatic {
                    "automatic"
                } else {
                    "user"
                }
                .into(),
            );
            p.manual = origin == ApprovalOrigin::Manual;
        })
        .unwrap();
        let b = ensure_may_execute(&e.root, &id, "test")
            .err()
            .unwrap_or_else(|| panic!("{origin:?} must be blocked"));
        assert_eq!(
            b.code, "send_needs_user_approval",
            "{origin:?}: {}",
            b.message
        );
    }
    uninstall();
}

#[test]
fn a_scout_agent_run_can_never_send_mail_itself() {
    let root = tmp();
    let rt = Runtime::open(root).unwrap();
    operations::TEST_SCOUT_RUN.with(|f| f.set(true));
    let ctx = crate::mcp::Context {
        project: None,
        thread: Some("t".into()),
    };
    for tool in ["freddai_gmail_send", "services_gmail_send"] {
        let out = operations::run_with_scout(&rt, tool, json!({"to": ["a@x.com"], "subject": "s", "body": "b", "request_id": format!("r-{tool}")}), &ctx, None, |_| panic!("must not execute")).unwrap();
        assert_eq!(out["held"], true, "{tool}: {out}");
    }
    operations::TEST_SCOUT_RUN.with(|f| f.set(false));
}

// ------------------------------------------------------------------ planning

#[test]
fn the_sync_plans_every_new_step_and_a_log_only_bucket_has_nothing_to_propose() {
    let e = env(
        json!([{"id": "a", "kind": "read_thread", "label": "R"}, {"id": "b", "kind": "match_issue", "label": "M"}, {"id": "c", "kind": "snooze", "label": "S", "snoozeRule": "later_today"},
               {"id": "d", "kind": "notify", "label": "N"}, {"id": "e", "kind": "log", "label": "L"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    let Plan::Actions { actions, .. } = sync::plan_actions(&e.bucket, &e.item("i1"), "me@x.com")
    else {
        panic!("expected actions")
    };
    let kinds: Vec<&str> = actions
        .iter()
        .map(|a| a["kind"].as_str().unwrap())
        .collect();
    assert_eq!(kinds, ["read_thread", "match_issue", "snooze", "notify"]);
    assert_eq!(
        actions[0]["args"],
        json!({"account": "me@x.com", "thread_id": THREAD})
    );
    assert_eq!(actions[2]["args"], json!({"rule": "later_today"}));
    let no_time = env(
        json!([{"id": "c", "kind": "snooze", "label": "S"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "x"),
    );
    assert!(
        matches!(sync::plan_actions(&no_time.bucket, &no_time.item("i1"), "me@x.com"), Plan::NeedsAgent(w) if w.contains("no time to snooze"))
    );
    let log = env(
        json!([{"id": "e", "kind": "log", "label": "L"}]),
        ActMode::Training,
        one("i1", "bob@vendor.com", "x"),
    );
    assert_eq!(
        sync::plan_actions(&log.bucket, &log.item("i1"), "me@x.com"),
        Plan::Nothing
    );
}

#[test]
fn the_new_step_parameters_are_part_of_the_revision_and_round_trip() {
    let mk = |rule: &str, rec: Value| -> Bucket {
        serde_json::from_value(json!({"id": "b", "name": "B", "steps": [{"id": "s", "kind": "snooze", "label": "S", "snoozeRule": rule, "recipients": rec}]})).unwrap()
    };
    assert_ne!(
        revision_hash(&mk("next_week", json!([]))),
        revision_hash(&mk("tomorrow_morning", json!([])))
    );
    assert_ne!(
        revision_hash(&mk("next_week", json!([]))),
        revision_hash(&mk("next_week", json!(["a@x.com"])))
    );
    let plain: Bucket = serde_json::from_value(
        json!({"id": "b", "name": "B", "steps": [{"id": "s", "kind": "archive", "label": "A"}]}),
    )
    .unwrap();
    let v = serde_json::to_value(&plain).unwrap();
    assert!(
        v["steps"][0].get("snoozeRule").is_none() && v["steps"][0].get("recipients").is_none(),
        "unset parameters are not written"
    );
    let b = mk("at", json!(["a@x.com"]));
    let back: Bucket = serde_json::from_value(serde_json::to_value(&b).unwrap()).unwrap();
    assert_eq!(back, b);
}

#[test]
fn chief_scout_send_waits_for_owner_and_rechecks_the_review() {
    let mail = mail();
    let e = env(
        json!([{"id":"st1","kind":"send","label":"Reply","detail":"Thanks, on it."}]),
        ActMode::Automatic,
        one("i1", "bob@vendor.com", "Invoice 482"),
    );
    e.file("i1").unwrap();
    let c = e.rt.ensure_commander_at(&e.root.join("chief")).unwrap();
    let ctx = crate::mcp::Context { project: Some(c.id), thread: None };
    let d = crate::mcp::dispatch(&e.rt, chief::READ, json!({"item_id":"i1"}), &ctx).unwrap();
    let r = &d["detail"]["reviews"][0];
    let args = json!({"item_id":"i1","proposal_id":r["proposal_id"],"review":r["review"],"bucket_id":"bk","source_id":"s1","decision":"approve"});
    let held = crate::mcp::dispatch(&e.rt, chief::DECIDE, args, &ctx).unwrap();
    assert_eq!(held["held"], true, "{held}");
    let p = crate::commander::store(&e.rt).unwrap().proposals().unwrap().pop().unwrap();
    assert!(p.summary.contains("bob@vendor.com") && p.summary.contains("Thanks, on it."));
    assert!(sent(&mail.m, "GMAIL_REPLY_TO_THREAD").is_empty());
    crate::commander::respond(&e.rt, &p.id, true, None).unwrap();
    assert_eq!(sent(&mail.m, "GMAIL_REPLY_TO_THREAD").len(), 1);
    let _ = crate::commander::respond(&e.rt, &p.id, true, None);
    assert_eq!(sent(&mail.m, "GMAIL_REPLY_TO_THREAD").len(), 1);
}
