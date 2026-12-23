//! Tests for "Only after marked as read" (`scout_after_read.rs`): multi-poll scenarios on a stateful Gmail double
//! (`MockConnector`), a temp root and a local chat/completions double for the Feed summary. No live mailbox, no live model.
use super::after_read::{self as ar, ReadState};
use super::*;
use crate::scout_mail::test_support::{install, uninstall, MockConnector};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};

const ACCOUNT: &str = "me@x.com";
const CHAT_OK: &str = r#"{"choices":[{"message":{"content":"{\"summary\":\"The build on main failed.\",\"highlights\":[\"main\"]}"}}]}"#;

// ------------------------------------------------------------------ the Gmail double

#[derive(Clone)]
struct Msg {
    id: String,
    thread: String,
    labels: Vec<String>,
    /// Returned by the windowed inbox query (false = outside the sync's `after:` window).
    listed: bool,
}
#[derive(Clone, PartialEq)]
enum Lookup {
    Normal,
    Error(String),
    NoLabels,
    NotFound,
}
struct Gmail {
    msgs: StdMutex<Vec<Msg>>,
    lookup: StdMutex<Lookup>,
    /// Archive calls that still fail before one succeeds.
    fail_archive: AtomicUsize,
    /// Slows the by-id lookup so two concurrent revisits overlap.
    lookup_delay_ms: AtomicUsize,
}
impl Gmail {
    fn new(msgs: &[(&str, &str, &[&str])]) -> Arc<Gmail> {
        Arc::new(Gmail {
            msgs: StdMutex::new(
                msgs.iter()
                    .map(|(id, t, l)| Msg {
                        id: (*id).into(),
                        thread: (*t).into(),
                        labels: l.iter().map(|x| (*x).to_owned()).collect(),
                        listed: true,
                    })
                    .collect(),
            ),
            lookup: StdMutex::new(Lookup::Normal),
            fail_archive: AtomicUsize::new(0),
            lookup_delay_ms: AtomicUsize::new(0),
        })
    }
    /// The owner reads the message in Gmail (not through Freddai).
    fn read(&self, id: &str) {
        self.edit(id, |m| m.labels.retain(|l| l != "UNREAD"));
    }
    fn edit(&self, id: &str, f: impl FnOnce(&mut Msg)) {
        let mut all = self.msgs.lock().unwrap();
        f(all.iter_mut().find(|m| m.id == id).unwrap());
    }
    fn add(&self, id: &str, thread: &str, labels: &[&str], listed: bool) {
        self.msgs.lock().unwrap().push(Msg {
            id: id.into(),
            thread: thread.into(),
            labels: labels.iter().map(|x| (*x).to_owned()).collect(),
            listed,
        });
    }
    fn labels(&self, id: &str) -> Vec<String> {
        self.msgs
            .lock()
            .unwrap()
            .iter()
            .find(|m| m.id == id)
            .unwrap()
            .labels
            .clone()
    }
    fn set_lookup(&self, l: Lookup) {
        *self.lookup.lock().unwrap() = l;
    }
}
fn row(m: &Msg) -> Value {
    json!({"messageId": m.id, "threadId": m.thread, "sender": "Build <ci@x.com>", "subject": "Build failed", "snippet": "Build failed on main",
        "messageTimestamp": "2026-12-15T10:00:00Z", "labelIds": m.labels})
}
fn full(m: &Msg, with_labels: bool) -> Value {
    let mut v = json!({"messageId": m.id, "threadId": m.thread, "messageText": "Build failed on main.", "messageTimestamp": "2026-12-15T10:00:00Z",
        "payload": {"headers": [{"name": "Subject", "value": "Build failed"}, {"name": "From", "value": "Build <ci@x.com>"}]}});
    if with_labels {
        v["labelIds"] = json!(m.labels);
    }
    v
}
fn connector(g: &Arc<Gmail>) -> Arc<MockConnector> {
    let g = g.clone();
    MockConnector::new(
        &[ACCOUNT],
        Box::new(move |slug, args| match slug {
            "GMAIL_FETCH_EMAILS" => {
                // The newsletter poll's query finds nothing (so it never starts an agent run).
                if args["query"]
                    .as_str()
                    .is_some_and(|q| q.contains("category:promotions"))
                {
                    return Ok(json!({"messages": []}));
                }
                let rows: Vec<Value> = g
                    .msgs
                    .lock()
                    .unwrap()
                    .iter()
                    .filter(|m| m.listed && m.labels.iter().any(|l| l == "INBOX"))
                    .map(row)
                    .collect();
                Ok(json!({"messages": rows}))
            }
            "GMAIL_FETCH_MESSAGE_BY_THREAD_ID" => {
                let delay = g.lookup_delay_ms.load(Ordering::SeqCst);
                if delay > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(delay as u64));
                }
                let tid = args["thread_id"].as_str().unwrap_or("");
                let mode = g.lookup.lock().unwrap().clone();
                match mode {
                    Lookup::Error(e) => Err(e),
                    Lookup::NotFound => Err(
                        "composio: tool reported failure: Requested entity was not found.".into(),
                    ),
                    m => {
                        let msgs: Vec<Value> = g
                            .msgs
                            .lock()
                            .unwrap()
                            .iter()
                            .filter(|x| x.thread == tid)
                            .map(|x| full(x, m == Lookup::Normal))
                            .collect();
                        Ok(json!({"messages": msgs}))
                    }
                }
            }
            // Headers of the unsubscribe step: a mailto route (answered by GMAIL_SEND_EMAIL below, no network).
            "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" => Ok(
                json!({"threadId": args["message_id"], "payload": {"headers": [{"name": "List-Unsubscribe", "value": "<mailto:bye@n.example?subject=stop>"}]}}),
            ),
            "GMAIL_ADD_LABEL_TO_EMAIL" => {
                let removes = args["remove_label_ids"]
                    .as_array()
                    .cloned()
                    .unwrap_or_default();
                if removes.iter().any(|l| l == "INBOX")
                    && g.fail_archive
                        .fetch_update(Ordering::SeqCst, Ordering::SeqCst, |n| n.checked_sub(1))
                        .is_ok()
                {
                    return Err("composio: HTTP 503: backend error".into());
                }
                let id = args["message_id"].as_str().unwrap_or("");
                let mut all = g.msgs.lock().unwrap();
                if let Some(m) = all.iter_mut().find(|m| m.id == id) {
                    m.labels
                        .retain(|l| !removes.iter().any(|r| r == l.as_str()));
                    for a in args["add_label_ids"].as_array().into_iter().flatten() {
                        if let Some(a) = a.as_str() {
                            m.labels.push(a.to_owned());
                        }
                    }
                }
                Ok(json!({}))
            }
            _ => Ok(json!({})),
        }),
    )
}

// ------------------------------------------------------------------ fixture

fn tmp() -> PathBuf {
    let d = std::env::temp_dir().join(format!(
        "scout-after-read-{}",
        uuid::Uuid::new_v4().simple()
    ));
    fs::create_dir_all(&d).unwrap();
    d
}
fn bucket_json(steps: Value, flag: Option<bool>) -> Value {
    let mut b = json!({"id": "builds", "name": "Build failures", "code": "BF", "workspaceId": null, "enabled": true, "priority": 1,
        "trigger": "new_message", "sourceIds": ["svc-ca_0"],
        "conditions": {"match": "all", "rules": [{"id": "r1", "field": "from", "op": "is", "value": "ci@x.com"}]},
        "steps": steps, "stopIf": [], "followThrough": false});
    if let Some(f) = flag {
        b["onlyAfterRead"] = json!(f);
    }
    b
}
fn nfa() -> Value {
    json!([{"id": "st1", "kind": "notify", "label": "Notify"}, {"id": "st2", "kind": "feed", "label": "Feed", "detail": "what failed"},
        {"id": "st3", "kind": "archive", "label": "Archive"}])
}
fn write_buckets(root: &Path, buckets: Value) {
    write_creating(
        root.join("scout-v6/scout-buckets.json"),
        json!({"version": 2, "buckets": buckets}).to_string(),
    )
    .unwrap();
}
fn activate(root: &Path, b: &Value, mode: ActMode) {
    let bk: Bucket = serde_json::from_value(b.clone()).unwrap();
    write_vec(
        root,
        "activations.json",
        &[Activation {
            bucket_id: bk.id.clone(),
            revision: revision_hash(&bk),
            mode,
            enforcement: Enforcement::Enforced,
            paused: false,
            activated_at: 0,
            warnings: vec![],
            account: None,
            project: None,
            source_accounts: vec![ACCOUNT.into()],
        }],
    )
    .unwrap();
}
fn inbox(items: Value) -> Value {
    json!({"version": 3, "generated": 1, "lastSyncedAt": 1, "unreadable": [],
        "sources": [{"id": "svc-ca_0", "kind": "gmail", "account": ACCOUNT, "label": "Gmail · me", "syncState": "live", "paused": false, "serviceId": "ca_0", "workspaceId": "w1"}],
        "workspaces": [{"id": "w1", "name": "Work"}], "items": items})
}
/// A temp root with one bucket (`steps`, `onlyAfterRead` = `flag`) in `mode`, the double installed, a chat double with a key.
fn setup(
    g: &Arc<Gmail>,
    steps: Value,
    flag: Option<bool>,
    mode: ActMode,
) -> (
    PathBuf,
    Runtime,
    Arc<MockConnector>,
    crate::openrouter::tests::Reqs,
) {
    let root = tmp();
    write_creating(
        root.join("scout-v6/scout-inbox.json"),
        inbox(json!([])).to_string(),
    )
    .unwrap();
    let b = bucket_json(steps, flag);
    write_buckets(&root, json!([b]));
    let rt = Runtime::open(root.clone()).unwrap();
    activate(&root, &b, mode);
    let m = connector(g);
    install(m.clone());
    let (base, _, reqs) =
        crate::openrouter::tests::serve_full(vec![("/chat/completions", 200, CHAT_OK)]);
    crate::openrouter::set_test_base(&root, &base);
    crate::openrouter::OpenRouter::new(&root)
        .set_key(Some("sk-or-test"))
        .unwrap();
    (root, rt, m, reqs)
}
fn sync(rt: &Runtime) -> Value {
    sync::run(rt, sync::SyncOptions { propose: true }).unwrap()
}

// ------------------------------------------------------------------ observations

fn props(root: &Path) -> Vec<Proposal> {
    read_vec(root, "proposals.json").unwrap()
}
fn only_prop(root: &Path) -> Proposal {
    let p = props(root);
    assert_eq!(p.len(), 1, "{p:?}");
    p.into_iter().next().unwrap()
}
fn states(p: &Proposal) -> Vec<String> {
    p.results.iter().map(|r| r.state.clone()).collect()
}
fn issue_of(root: &Path, p: &Proposal) -> Issue {
    read_vec::<Issue>(root, "issues.json")
        .unwrap()
        .into_iter()
        .find(|i| i.id == p.issue_id)
        .unwrap()
}
fn item(root: &Path, ext: &str) -> Value {
    read_file_value(root, "scout-v6/scout-inbox.json")
        .unwrap()
        .unwrap()["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["externalId"] == ext)
        .cloned()
        .unwrap()
}
fn lines(root: &Path, ext: &str, label: &str) -> usize {
    item(root, ext)["timeline"]
        .as_array()
        .map_or(0, |t| t.iter().filter(|l| l["label"] == label).count())
}
fn feed_entries(root: &Path) -> usize {
    read_file_value(root, "scout-v6/scout-feed.json")
        .unwrap()
        .map_or(0, |v| v["entries"].as_array().map_or(0, Vec::len))
}
fn notifies(root: &Path) -> usize {
    read_vec::<steps::NotifyRecord>(root, "notify.json")
        .unwrap()
        .len()
}
fn slugs(m: &MockConnector, slug: &str) -> Vec<Value> {
    m.calls
        .lock()
        .unwrap()
        .iter()
        .filter(|c| c.0 == slug)
        .map(|c| c.2.clone())
        .collect()
}
fn archive_calls(m: &MockConnector) -> usize {
    slugs(m, "GMAIL_ADD_LABEL_TO_EMAIL")
        .iter()
        .filter(|a| a["remove_label_ids"].to_string().contains("INBOX"))
        .count()
}
/// Requirement: nothing ever marks mail read. No call of any kind removes `UNREAD`.
fn assert_never_marked_read(m: &MockConnector) {
    for c in m.calls.lock().unwrap().iter() {
        assert!(
            !c.2["remove_label_ids"].to_string().contains("UNREAD"),
            "a call removed UNREAD: {c:?}"
        );
        assert!(
            !c.0.contains("READ") || c.0 == "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
            "{c:?}"
        );
    }
}
fn record(root: &Path) -> Option<ar::Record> {
    ar::records(root).unwrap().into_iter().next()
}
/// Puts a finished run back to where it stood when it was parked with the read already seen: what a host that died after
/// running the steps but before saving their results leaves on disk.
fn rewind_to_released(root: &Path, parked: &Proposal) {
    let p = parked.clone();
    update_proposal(root, &p.id, |x| *x = p.clone()).unwrap();
    let mut r = ar::Record {
        proposal_id: parked.id.clone(),
        bucket_id: parked.bucket_id.clone(),
        item_id: parked.item_id.clone(),
        account: ACCOUNT.into(),
        thread_id: Some("aa11".into()),
        message_id: "aa11".into(),
        since: 1,
        ..Default::default()
    };
    r.released_at = Some(now_ms());
    write_vec(root, "after-read.json", &[r]).unwrap();
}

// ------------------------------------------------------------------ scenarios

#[test]
fn after_read_unread_build_failure_notifies_now_waits_and_archives_once_after_read_outside_the_window(
) {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);

    // Poll 1: the notification goes out now; the mailbox is left alone.
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Executing);
    assert_eq!(states(&p), vec!["executed", "running", "running"]);
    assert!(p.results[1..].iter().all(ar::is_waiting));
    assert_eq!(notifies(&root), 1);
    assert_eq!(archive_calls(&m), 0);
    assert_eq!(feed_entries(&root), 0);
    assert_eq!(reqs.lock().unwrap().len(), 0, "no summary before the read");
    assert_eq!(issue_of(&root, &p).state, IssueState::Executing);
    let it = item(&root, "aa11");
    assert_eq!(it["status"], "new", "{it}");
    assert!(it["labels"].to_string().contains("UNREAD"));
    assert_eq!(lines(&root, "aa11", ar::WAITING_LINE), 1);
    assert_eq!(
        lines(&root, "aa11", "You were notified by Build failures"),
        1
    );
    assert!(record(&root).is_some_and(|r| r.released_at.is_none()));

    // Poll 2: still unread -> nothing new (one by-id lookup, no second line, no second notification).
    let lookups_before = slugs(&m, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID").len();
    sync(&rt);
    assert_eq!(
        slugs(&m, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID").len(),
        lookups_before + 1
    );
    assert_eq!(only_prop(&root).state, PropState::Executing);
    assert_eq!(notifies(&root), 1);
    assert_eq!(archive_calls(&m), 0);
    assert_eq!(feed_entries(&root), 0);
    assert_eq!(lines(&root, "aa11", ar::WAITING_LINE), 1);
    assert_eq!(
        record(&root).unwrap().last_outcome.as_deref(),
        Some("still_unread")
    );

    // The owner reads it in Gmail, and it is no longer returned by the windowed query.
    g.read("aa11");
    g.edit("aa11", |x| x.listed = false);
    let fetches_before = slugs(&m, "GMAIL_FETCH_EMAILS").len();
    sync(&rt);
    let lookups = slugs(&m, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID");
    assert!(
        lookups.iter().any(|a| a["thread_id"] == "aa11"),
        "looked up by id"
    );
    assert!(slugs(&m, "GMAIL_FETCH_EMAILS")[fetches_before..]
        .iter()
        .all(|a| a["query"].as_str().unwrap().starts_with("in:inbox after:")));
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Executed, "{p:?}");
    assert_eq!(states(&p), vec!["executed", "executed", "executed"]);
    assert_eq!(feed_entries(&root), 1);
    assert_eq!(archive_calls(&m), 1);
    assert!(!g.labels("aa11").contains(&"INBOX".to_owned()));
    assert_eq!(notifies(&root), 1);
    assert_eq!(issue_of(&root, &p).state, IssueState::Handled);
    let it = item(&root, "aa11");
    assert_eq!(it["status"], "handled");
    assert_eq!(
        lines(&root, "aa11", "You were notified by Build failures"),
        1,
        "{it}"
    );
    assert_eq!(lines(&root, "aa11", "Archived by Build failures"), 1);
    assert_eq!(
        lines(&root, "aa11", "Posted to the Feed by Build failures"),
        1
    );
    assert!(record(&root).is_none(), "the deferral is over");

    // Further polls: nothing more.
    sync(&rt);
    sync(&rt);
    assert_eq!(archive_calls(&m), 1);
    assert_eq!(feed_entries(&root), 1);
    assert_eq!(notifies(&root), 1);
    assert_eq!(reqs.lock().unwrap().len(), 1);
    assert_eq!(props(&root).len(), 1);
    assert_never_marked_read(&m);
    uninstall();
}

#[test]
fn after_read_survives_a_restart_before_the_read_and_one_between_read_detected_and_completion() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    let parked = only_prop(&root);
    assert_eq!(parked.state, PropState::Executing);
    // Restart while waiting: the deferral is on disk.
    drop(rt);
    let rt = Runtime::open(root.clone()).unwrap();
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Executing);
    assert_eq!(archive_calls(&m), 0);
    g.read("aa11");
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Executed);
    assert_eq!(
        (archive_calls(&m), feed_entries(&root), notifies(&root)),
        (1, 1, 1)
    );

    // A host that died after the read was seen and the steps ran, but before their results were saved: the next start
    // looks again (the mail is still read) and finishes without a second archive call or a second Feed entry.
    rewind_to_released(&root, &parked);
    // The provider still shows it read and in the inbox (the archive call's effect is what the claim recorded).
    g.edit("aa11", |x| x.labels = vec!["INBOX".into()]);
    drop(rt);
    let rt = Runtime::open(root.clone()).unwrap();
    let lookups = slugs(&m, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID").len();
    let out = ar::revisit_all(&rt, "host_timer");
    assert_eq!(out["released"], 1, "{out}");
    // A fresh read-state lookup, then the feed step reads the body again.
    assert_eq!(
        slugs(&m, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID").len(),
        lookups + 2
    );
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Executed, "{p:?}");
    assert_eq!(
        archive_calls(&m),
        1,
        "the archive claim replays, no second call"
    );
    assert_eq!(feed_entries(&root), 1);
    assert_eq!(notifies(&root), 1);
    assert_eq!(
        lines(&root, "aa11", "You were notified by Build failures"),
        1
    );
    assert!(record(&root).is_none());
    sync(&rt);
    assert_eq!(
        (archive_calls(&m), feed_entries(&root), notifies(&root)),
        (1, 1, 1)
    );
    assert_never_marked_read(&m);
    uninstall();
}

#[test]
fn after_read_unknown_read_state_stays_deferred_surfaces_each_new_error_once_and_a_later_success_releases(
) {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.read("aa11");
    // A lookup error: read in Gmail, but Scout cannot know that -> stays deferred.
    g.set_lookup(Lookup::Error("composio: HTTP 429: rate limited".into()));
    sync(&rt);
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Executing);
    assert_eq!(archive_calls(&m), 0);
    assert_eq!(feed_entries(&root), 0);
    assert_eq!(
        lines(&root, "aa11", ar::UNKNOWN_LINE),
        1,
        "shown once, not every poll"
    );
    assert!(p.results[1..]
        .iter()
        .all(|r| r.error.as_deref().is_some_and(|e| e.contains("HTTP 429"))));
    assert!(issue_of(&root, &p).note.unwrap().contains("HTTP 429"));
    let rec = record(&root).unwrap();
    assert_eq!(rec.last_outcome.as_deref(), Some("unknown"));
    assert!(rec.released_at.is_none());
    // Missing labels: a different reason -> shown again, still not read.
    g.set_lookup(Lookup::NoLabels);
    sync(&rt);
    sync(&rt);
    assert_eq!(lines(&root, "aa11", ar::UNKNOWN_LINE), 2);
    assert_eq!(only_prop(&root).state, PropState::Executing);
    assert_eq!(archive_calls(&m), 0);
    // The provider answers again: released once, the error is cleared.
    g.set_lookup(Lookup::Normal);
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Executed, "{p:?}");
    assert!(p.results.iter().all(|r| r.error.is_none()), "{p:?}");
    assert_eq!((archive_calls(&m), feed_entries(&root)), (1, 1));
    assert_eq!(lines(&root, "aa11", ar::UNKNOWN_LINE), 2);
    assert_never_marked_read(&m);
    uninstall();
}

#[test]
fn after_read_an_unread_reply_on_a_read_thread_keeps_it_in_the_inbox() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    // The first message is read, but a reply arrived on the same thread and is unread.
    g.read("aa11");
    g.add("bb22", "aa11", &["INBOX", "UNREAD"], true);
    sync(&rt);
    sync(&rt);
    assert_eq!(
        props(&root).len(),
        1,
        "the reply joins the thread's item, no second proposal"
    );
    assert_eq!(only_prop(&root).state, PropState::Executing);
    assert_eq!(archive_calls(&m), 0);
    assert_eq!(feed_entries(&root), 0);
    assert_eq!(
        record(&root).unwrap().last_outcome.as_deref(),
        Some("still_unread")
    );
    // Reading the reply too releases it.
    g.read("bb22");
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Executed);
    assert_eq!(feed_entries(&root), 1);
    assert_never_marked_read(&m);
    uninstall();
}

#[test]
fn after_read_an_archive_that_fails_after_the_read_is_loud_and_the_owner_retry_completes_without_a_second_feed_entry(
) {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.read("aa11");
    g.fail_archive.store(1, Ordering::SeqCst);
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Partial, "{p:?}");
    assert_eq!(states(&p), vec!["executed", "executed", "failed"]);
    assert!(p.results[2].error.as_deref().unwrap().contains("HTTP 503"));
    assert_eq!(issue_of(&root, &p).state, IssueState::Open);
    let it = item(&root, "aa11");
    assert_eq!(it["status"], "needs_review");
    assert_eq!(
        lines(&root, "aa11", "Build failures could not finish"),
        1,
        "{it}"
    );
    assert!(g.labels("aa11").contains(&"INBOX".to_owned()));
    assert_eq!(feed_entries(&root), 1);
    assert!(record(&root).is_none());
    // More polls do not retry by themselves.
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Partial);
    // The owner retries: the read is checked again, only the archive runs.
    let out = host_call(
        &rt,
        "scout_auto_respond",
        &json!({"id": p.id, "decision": "approve"}),
    )
    .unwrap();
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    assert_eq!(feed_entries(&root), 1, "no second Feed entry");
    assert_eq!(
        reqs.lock().unwrap().len(),
        1,
        "the summary was not asked for again"
    );
    assert_eq!(notifies(&root), 1);
    assert!(!g.labels("aa11").contains(&"INBOX".to_owned()));
    assert_eq!(item(&root, "aa11")["status"], "handled");
    assert_never_marked_read(&m);
    uninstall();
}

#[test]
fn after_read_a_retry_while_the_mail_is_unread_again_parks_instead_of_archiving() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.read("aa11");
    g.fail_archive.store(1, Ordering::SeqCst);
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Partial);
    // The owner marks it unread again in Gmail, then presses retry: nothing is archived, the archive waits again.
    g.edit("aa11", |x| x.labels.push("UNREAD".into()));
    let out = host_call(
        &rt,
        "scout_auto_respond",
        &json!({"id": p.id, "decision": "approve"}),
    )
    .unwrap();
    assert_eq!(out["proposal"]["state"], "executing", "{out}");
    assert_eq!(archive_calls(&m), 1, "only the failed attempt");
    assert!(g.labels("aa11").contains(&"INBOX".to_owned()));
    g.read("aa11");
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Executed);
    assert_eq!(feed_entries(&root), 1);
    assert_never_marked_read(&m);
    uninstall();
}

#[test]
fn after_read_sync_and_host_timer_revisits_together_run_the_steps_once() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.read("aa11");
    g.lookup_delay_ms.store(150, Ordering::SeqCst);
    let fetches = slugs(&m, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID").len();
    let barrier = Arc::new(std::sync::Barrier::new(2));
    let spawn = |which: &'static str| {
        let (rt, m, b) = (rt.clone(), m.clone(), barrier.clone());
        std::thread::spawn(move || {
            // The connector double is per thread.
            install(m);
            b.wait();
            let out = if which == "sync" {
                sync::run(&rt, sync::SyncOptions { propose: true }).unwrap()
            } else {
                newsletter_poll::scheduled_check(&rt)
            };
            uninstall();
            out
        })
    };
    let a = spawn("sync");
    let b = spawn("timer");
    let (a, b) = (a.join().unwrap(), b.join().unwrap());
    g.lookup_delay_ms.store(0, Ordering::SeqCst);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Executed, "sync: {a}, timer: {b}");
    // Exactly one revisit looked the thread up and ran the steps: one read-state lookup plus the Feed's one body read.
    // Without the per-proposal guard both would look up (and both would run the Feed): 4 fetches.
    assert_eq!(
        slugs(&m, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID").len() - fetches,
        2,
        "sync: {a}, timer: {b}"
    );
    let (a, b) = (a["afterRead"].clone(), b);
    let won = |v: &Value| v["released"] == 1;
    let lost = |v: &Value| v.is_null() || v["checked"] == 0 || v["busy"] == 1 || v["skipped"] == 1;
    assert!(
        (won(&a) && lost(&b)) || (won(&b) && lost(&a)),
        "one released, the other was busy or found nothing left: sync {a}, timer {b}"
    );
    assert_eq!(archive_calls(&m), 1);
    assert_eq!(feed_entries(&root), 1);
    assert_eq!(notifies(&root), 1);
    sync(&rt);
    newsletter_poll::scheduled_check(&rt);
    assert_eq!(
        (archive_calls(&m), feed_entries(&root), notifies(&root)),
        (1, 1, 1)
    );
    assert_never_marked_read(&m);
    uninstall();
}

#[test]
fn after_read_a_disabled_deleted_or_changed_bucket_ends_the_deferral_and_runs_nothing() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    for (change, expect) in [
        ("flag_off", "\"Only after marked as read\" was turned off"),
        ("disabled", "the bucket was turned off"),
        ("deleted", "the bucket was deleted"),
        ("steps_changed", "the bucket's rule changed"),
    ] {
        let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
        let (root, rt, m, reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
        sync(&rt);
        assert_eq!(only_prop(&root).state, PropState::Executing);
        let mut b = bucket_json(nfa(), Some(true));
        match change {
            "flag_off" => b["onlyAfterRead"] = json!(false),
            "disabled" => b["enabled"] = json!(false),
            "steps_changed" => b["steps"].as_array_mut().unwrap().truncate(2),
            _ => {}
        }
        write_buckets(
            &root,
            if change == "deleted" {
                json!([])
            } else {
                json!([b])
            },
        );
        g.read("aa11");
        sync(&rt);
        let p = props(&root)
            .into_iter()
            .find(|x| x.state != PropState::Pending)
            .unwrap();
        assert_eq!(p.state, PropState::Stale, "{change}: {p:?}");
        assert_eq!(
            states(&p),
            vec!["executed", "skipped", "skipped"],
            "{change}"
        );
        assert!(
            p.results[2].error.as_deref().unwrap().contains(expect),
            "{change}: {p:?}"
        );
        assert_eq!(archive_calls(&m), 0, "{change}");
        assert_eq!(feed_entries(&root), 0, "{change}");
        assert_eq!(reqs.lock().unwrap().len(), 0, "{change}");
        assert_eq!(lines(&root, "aa11", ar::ENDED_LINE), 1, "{change}");
        assert!(
            item(&root, "aa11")["timeline"]
                .as_array()
                .unwrap()
                .iter()
                .any(|l| l["label"] == ar::ENDED_LINE
                    && l["detail"].as_str().unwrap_or("").contains(expect)),
            "{change}: the line says why"
        );
        assert!(record(&root).is_none(), "{change}");
        // Later checks do not run the old steps either.
        sync(&rt);
        assert_eq!(archive_calls(&m), 0, "{change}");
        assert_never_marked_read(&m);
        uninstall();
    }
}

#[test]
fn after_read_training_approval_while_unread_runs_notify_and_the_mailbox_steps_wait_for_the_read() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Training);
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Pending, "Training holds everything");
    assert_eq!(notifies(&root), 0);
    let out = host_call(
        &rt,
        "scout_auto_respond",
        &json!({"id": p.id, "decision": "approve"}),
    )
    .unwrap();
    assert_eq!(out["proposal"]["state"], "executing", "{out}");
    assert_eq!(out["waiting_for_read"], true);
    let p = only_prop(&root);
    assert_eq!(states(&p), vec!["executed", "running", "running"]);
    assert_eq!(notifies(&root), 1);
    assert_eq!((archive_calls(&m), feed_entries(&root)), (0, 0));
    // Approving again changes nothing; a check while unread runs nothing.
    host_call(
        &rt,
        "scout_auto_respond",
        &json!({"id": p.id, "decision": "approve"}),
    )
    .unwrap();
    sync(&rt);
    assert_eq!((archive_calls(&m), feed_entries(&root)), (0, 0));
    g.read("aa11");
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Executed);
    assert_eq!(
        (archive_calls(&m), feed_entries(&root), notifies(&root)),
        (1, 1, 1)
    );
    assert_never_marked_read(&m);
    uninstall();
}

#[test]
fn after_read_the_newsletter_path_never_unsubscribes_or_archives_unread_mail() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let steps = json!([{"id": "u1", "kind": "unsubscribe", "label": "Unsubscribe"}, {"id": "a1", "kind": "archive", "label": "Archive"}]);
    let (root, rt, m, _reqs) = setup(&g, steps.clone(), Some(true), ActMode::Automatic);
    // The mail is already in Scout (as the newsletter agent run reads it); the run files its proposal through
    // `freddai_scout_propose` = `propose_inner`, exactly as below.
    let it = json!({"id": "gmail:me@x.com:aa11", "sourceId": "svc-ca_0", "externalId": "aa11", "externalThreadId": "aa11", "type": "email",
        "title": "Weekly digest", "workspaceId": "w1", "status": "new", "lane": "focus", "receivedAt": 1, "labels": ["INBOX", "UNREAD"],
        "from": {"name": "Build", "email": "ci@x.com"}, "data": {"kind": "email", "account": ACCOUNT, "thread": []}, "ownerBucketId": "builds"});
    write_creating(
        root.join("scout-v6/scout-inbox.json"),
        inbox(json!([it])).to_string(),
    )
    .unwrap();
    let bucket = load_bucket(&root, "builds").unwrap();
    assert!(newsletter_poll_eligible(
        &bucket,
        &activation_for(&root, "builds").unwrap().unwrap()
    ));
    let act = activation_for(&root, "builds").unwrap().unwrap();
    let iref = ItemRef {
        item_id: "gmail:me@x.com:aa11".into(),
        source_id: "svc-ca_0".into(),
        external_id: "aa11".into(),
        source_version: "aa11".into(),
    };
    let actions = json!([{"step_id": "u1", "kind": "unsubscribe", "account": ACCOUNT, "args": {"account": ACCOUNT, "message_id": "aa11"}},
        {"step_id": "a1", "kind": "archive", "account": ACCOUNT, "args": {"account": ACCOUNT, "message_ids": ["aa11"]}}]);
    let out = propose_inner(
        &rt,
        &root,
        &bucket,
        &act,
        &iref,
        &actions,
        &json!([]),
        None,
        None,
    )
    .unwrap();
    assert_eq!(out["proposal"]["state"], "executing", "{out}");
    // The timer's scheduled check (newsletter poll + revisit) while unread: nothing.
    newsletter_poll::scheduled_check(&rt);
    newsletter_poll::scheduled_check(&rt);
    assert!(
        slugs(&m, "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID").is_empty(),
        "no unsubscribe lookup"
    );
    assert!(
        slugs(&m, "GMAIL_SEND_EMAIL").is_empty(),
        "no unsubscribe mail"
    );
    assert_eq!(archive_calls(&m), 0);
    assert_eq!(only_prop(&root).state, PropState::Executing);
    // Read: the next scheduled check runs both, once.
    g.read("aa11");
    let out = newsletter_poll::scheduled_check(&rt);
    assert_eq!(out["released"], 1, "{out}");
    assert_eq!(archive_calls(&m), 1);
    assert_eq!(
        slugs(&m, "GMAIL_SEND_EMAIL").len(),
        1,
        "one unsubscribe mail"
    );
    assert_eq!(only_prop(&root).state, PropState::Executed);
    newsletter_poll::scheduled_check(&rt);
    assert_eq!(archive_calls(&m), 1);
    assert_eq!(slugs(&m, "GMAIL_SEND_EMAIL").len(), 1);
    assert_never_marked_read(&m);
    uninstall();
}
fn newsletter_poll_eligible(b: &Bucket, a: &Activation) -> bool {
    // Mirrors `newsletter_poll::eligible`: a flagged unsubscribe+archive bucket is still polled (its runs park).
    b.enabled
        && a.mode == ActMode::Automatic
        && a.revision == revision_hash(b)
        && b.steps
            .iter()
            .map(|s| s.kind.as_str())
            .eq(["unsubscribe", "archive"])
}

#[test]
fn after_read_read_and_already_archived_by_the_user_posts_the_feed_once_and_calls_no_archive() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    // The owner reads and archives it in Gmail; the reconcile pass closes the item.
    g.edit("aa11", |x| x.labels.clear());
    g.edit("aa11", |x| x.labels.push("CATEGORY_UPDATES".into()));
    let mut st = read_file_value(&root, "scout-v6/scout-sync.json")
        .unwrap()
        .unwrap();
    st["svc-ca_0"]["lastReconciledAt"] = json!(0);
    write_creating(root.join("scout-v6/scout-sync.json"), st.to_string()).unwrap();
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Executed, "{p:?}");
    assert_eq!(feed_entries(&root), 1);
    assert_eq!(archive_calls(&m), 0, "already archived: no provider call");
    assert_eq!(
        lines(
            &root,
            "aa11",
            "Already out of the inbox, so Build failures did not archive it again"
        ),
        1
    );
    let undo: Vec<UndoEntry> = read_vec(&root, UNDO_FILE).unwrap();
    assert!(
        !undo
            .iter()
            .flat_map(|u| &u.steps)
            .any(|s| s.kind == "archive" && s.undo.is_some()),
        "an undo must not put the user's own archive back: {undo:?}"
    );
    assert_eq!(item(&root, "aa11")["status"], "handled");
    sync(&rt);
    assert_eq!((archive_calls(&m), feed_entries(&root)), (0, 1));
    assert_never_marked_read(&m);
    uninstall();
}

#[test]
fn after_read_a_message_gone_from_the_provider_ends_the_deferral_with_a_line() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.set_lookup(Lookup::NotFound);
    sync(&rt);
    let p = only_prop(&root);
    // Its mailbox steps never ran: nothing reads as executed or handled.
    assert_eq!(p.state, PropState::Stale);
    assert_eq!(issue_of(&root, &p).state, IssueState::Stale);
    assert_eq!(states(&p), vec!["executed", "skipped", "skipped"]);
    assert!(p.results[1]
        .error
        .as_deref()
        .unwrap()
        .contains("no longer exists"));
    assert_eq!(lines(&root, "aa11", ar::ENDED_LINE), 1);
    assert_eq!((archive_calls(&m), feed_entries(&root)), (0, 0));
    assert!(record(&root).is_none());
    uninstall();
}

#[test]
fn after_read_unflagged_bucket_runs_exactly_as_before() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    for flag in [None, Some(false)] {
        let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
        let (root, rt, m, reqs) = setup(&g, nfa(), flag, ActMode::Automatic);
        let out = sync(&rt);
        assert!(out.get("afterRead").is_none(), "{out}");
        let p = only_prop(&root);
        assert_eq!(p.state, PropState::Executed, "{flag:?}: {p:?}");
        assert_eq!(states(&p), vec!["executed", "executed", "executed"]);
        // The same calls as before this condition existed: the window fetch, the reconcile fetch, the Feed's body read,
        // one archive. No read-state lookup, no deferral record.
        assert_eq!(
            m.slugs(),
            vec![
                "GMAIL_FETCH_EMAILS",
                "GMAIL_FETCH_EMAILS",
                "GMAIL_FETCH_MESSAGE_BY_THREAD_ID",
                "GMAIL_ADD_LABEL_TO_EMAIL"
            ],
            "{flag:?}"
        );
        assert_eq!(
            (archive_calls(&m), feed_entries(&root), notifies(&root)),
            (1, 1, 1)
        );
        assert_eq!(reqs.lock().unwrap().len(), 1);
        assert!(!dir(&root).join("after-read.json").exists());
        assert_eq!(lines(&root, "aa11", ar::WAITING_LINE), 0);
        assert_eq!(item(&root, "aa11")["status"], "handled");
        sync(&rt);
        assert_eq!(
            (archive_calls(&m), feed_entries(&root), notifies(&root)),
            (1, 1, 1)
        );
        assert_never_marked_read(&m);
        uninstall();
    }
}

/// The hash as it was computed before `onlyAfterRead` existed (a copy of the old `revision_hash` body).
fn legacy_revision_hash(b: &Bucket) -> String {
    let canon = sort_keys(&json!({
        "trigger": b.trigger,
        "sourceIds": b.source_ids,
        "conditions": {"match": b.conditions.match_mode, "rules": b.conditions.rules.iter().map(|r| json!({"field": r.field, "op": r.op, "value": r.value})).collect::<Vec<_>>()},
        "skillCheck": b.skill_check.as_ref().map(|s| json!({"skill": s.skill, "question": s.question})),
        "skill": b.skill,
        "steps": b.steps.iter().map(|s| { let mut v = json!({"kind": s.kind, "label": s.label, "detail": s.detail.clone().unwrap_or_default(), "tool": s.tool.clone().unwrap_or_default(), "asksIfUnsure": s.asks_if_unsure}); if s.enabled == Some(false) { v["enabled"] = json!(false); }
        if let Some(t) = s.note_title.as_deref().filter(|t| !t.is_empty()) { v["noteTitle"] = json!(t); }
        if let Some(t) = s.note_workspace_id.as_deref().filter(|t| !t.is_empty()) { v["noteWorkspaceId"] = json!(t); }
        if let Some(t) = s.skill_name.as_deref().filter(|t| !t.is_empty()) { v["skillName"] = json!(t); }
        if let Some(t) = s.snooze_rule.as_deref().filter(|t| !t.is_empty()) { v["snoozeRule"] = json!(t); }
        if let Some(t) = s.snooze_at { v["snoozeAt"] = json!(t); }
        if !s.recipients.is_empty() { v["recipients"] = json!(s.recipients); } v }).collect::<Vec<_>>(),
        "stopIf": b.stop_if,
        "followThrough": b.follow_through,
        "projectId": Value::Null,
        "workspaceId": b.workspace_id,
    }));
    sha_hex(&[&serde_json::to_string(&canon).unwrap_or_default()])
}

#[test]
fn after_read_revision_hash_is_unchanged_for_existing_buckets_and_changes_only_when_set() {
    let absent: Bucket = serde_json::from_value(bucket_json(nfa(), None)).unwrap();
    let off: Bucket = serde_json::from_value(bucket_json(nfa(), Some(false))).unwrap();
    let on: Bucket = serde_json::from_value(bucket_json(nfa(), Some(true))).unwrap();
    assert!(!absent.only_after_read && !off.only_after_read && on.only_after_read);
    assert_eq!(revision_hash(&absent), legacy_revision_hash(&absent));
    assert_eq!(revision_hash(&off), revision_hash(&absent));
    // Pinned: this bucket's hash as every build before the condition computed it.
    assert_eq!(
        revision_hash(&absent),
        "78e9a6105295d62f43cf5bab1ce324eae1992c4a3fb0b6b447208ae9d51ca071"
    );
    assert_ne!(revision_hash(&on), revision_hash(&absent));
    // Never written back when off, so a file round trip stays byte-identical for existing buckets.
    assert!(serde_json::to_value(&absent)
        .unwrap()
        .get("onlyAfterRead")
        .is_none());
    assert_eq!(serde_json::to_value(&on).unwrap()["onlyAfterRead"], true);
    // The write validator names the field.
    let root = tmp();
    let mut bad = bucket_json(nfa(), None);
    bad["onlyAfterRead"] = json!("yes");
    let e = one_inbox::validate_buckets_write(
        &root,
        &json!({"version": 2, "buckets": [bad]}).to_string(),
    )
    .unwrap_err();
    assert!(e.contains("buckets[0].onlyAfterRead"), "{e}");
}

#[test]
fn after_read_read_state_rules() {
    let t = |msgs: Value| json!({"thread_id": "t", "messages": msgs});
    let m = |labels: Value| json!({"id": "x", "labels": labels});
    assert_eq!(
        ar::classify_thread(&t(json!([m(json!(["INBOX", "UNREAD"]))]))),
        ReadState::Unread { unread: 1 }
    );
    assert_eq!(
        ar::classify_thread(&t(json!([m(json!(["INBOX"]))]))),
        ReadState::Read {
            out_of_inbox: false
        }
    );
    // A newer unread reply still in the inbox: not read.
    assert_eq!(
        ar::classify_thread(&t(json!([
            m(json!(["INBOX"])),
            m(json!(["INBOX", "UNREAD"]))
        ]))),
        ReadState::Unread { unread: 1 }
    );
    // Read and archived by the user.
    assert_eq!(
        ar::classify_thread(&t(json!([m(json!(["CATEGORY_UPDATES"]))]))),
        ReadState::Read { out_of_inbox: true }
    );
    // Archived (or filtered past the inbox) while still unread: unread.
    assert_eq!(
        ar::classify_thread(&t(json!([m(json!(["UNREAD", "CATEGORY_UPDATES"]))]))),
        ReadState::Unread { unread: 1 }
    );
    // The first message read in the inbox, an unread reply that skipped the inbox: unread.
    assert_eq!(
        ar::classify_thread(&t(json!([m(json!(["INBOX"])), m(json!(["UNREAD"]))]))),
        ReadState::Unread { unread: 1 }
    );
    // An unread message in Trash or Spam does not hold the thread.
    assert_eq!(
        ar::classify_thread(&t(json!([
            m(json!(["INBOX"])),
            m(json!(["UNREAD", "TRASH"])),
            m(json!(["UNREAD", "SPAM"]))
        ]))),
        ReadState::Read {
            out_of_inbox: false
        }
    );
    assert!(matches!(
        ar::classify_thread(&t(json!([m(json!([]))]))),
        ReadState::Unknown(_)
    ));
    assert!(matches!(
        ar::classify_thread(&t(json!([]))),
        ReadState::Unknown(_)
    ));
    assert!(matches!(
        ar::classify_thread(&json!({"x": 1})),
        ReadState::Unknown(_)
    ));
    assert!(matches!(
        ar::classify_thread(&t(json!([{"id": "x"}]))),
        ReadState::Unknown(_)
    ));
    assert!(ar::is_not_found(
        "composio: tool reported failure: Requested entity was not found."
    ));
    assert!(ar::is_not_found(
        "google: GMAIL_FETCH_MESSAGE_BY_THREAD_ID: HTTP 404: Requested entity was not found."
    ));
    // A 404 without the provider's "does not exist" wording is not proof (a wrong route, a proxy, ...).
    assert!(!ar::is_not_found("composio: HTTP 404: Not Found"));
    assert!(ar::is_not_found("imap: thread 18c not found in All Mail"));
    assert!(!ar::is_not_found("composio: HTTP 429: rate limited"));
    assert!(!ar::is_not_found(
        "No connected Gmail account found for me@x.com"
    ));
    for k in ["archive", "delete", "label", "unsubscribe", "feed"] {
        assert!(ar::is_deferred_kind(k));
    }
    for k in [
        "notify",
        "snooze",
        "create_task",
        "match_issue",
        "read_thread",
        "draft_reply",
        "send",
        "forward",
        "log",
    ] {
        assert!(!ar::is_deferred_kind(k), "{k}");
    }
}

// ------------------------------------------------------------------ review follow-ups

fn set_paused(root: &Path, paused: bool) {
    let mut acts: Vec<Activation> = read_vec(root, "activations.json").unwrap();
    acts[0].paused = paused;
    write_vec(root, "activations.json", &acts).unwrap();
}
fn thread_fetches(m: &MockConnector) -> usize {
    slugs(m, "GMAIL_FETCH_MESSAGE_BY_THREAD_ID").len()
}
fn errors_text(out: &Value) -> String {
    out["errors"].to_string()
}

#[test]
fn after_read_a_crash_after_the_feed_then_unread_again_waits_and_archives_once_after_the_next_read()
{
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.read("aa11");
    // A revisit saw the read and posted the Feed entry, then the host died before the archive and before any result was
    // saved: on disk the run is still parked (feed + archive waiting) and the record says a read was seen.
    let p = only_prop(&root);
    let bucket = load_bucket(&root, "builds").unwrap();
    let proof = ensure_may_execute(&root, &p.id, "test")
        .map_err(|b| b.message)
        .unwrap();
    let feed = p.actions.iter().find(|a| a.kind == "feed").unwrap();
    feed_step(&proof, &root, &bucket, &p, feed).unwrap();
    let mut recs = ar::records(&root).unwrap();
    recs[0].released_at = Some(now_ms());
    write_vec(&root, "after-read.json", &recs).unwrap();
    assert_eq!(feed_entries(&root), 1);
    // The owner marks it unread again before the next check: nothing more runs.
    g.edit("aa11", |x| x.labels.push("UNREAD".into()));
    drop(rt);
    let rt = Runtime::open(root.clone()).unwrap();
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Executing, "{p:?}");
    assert_eq!(
        archive_calls(&m),
        0,
        "no archive on mail that is unread again"
    );
    assert_eq!(feed_entries(&root), 1);
    // Read again: the archive runs once, the Feed entry stays one.
    g.read("aa11");
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Executed);
    assert_eq!(
        (archive_calls(&m), feed_entries(&root), notifies(&root)),
        (1, 1, 1)
    );
    sync(&rt);
    assert_eq!(archive_calls(&m), 1);
    assert_never_marked_read(&m);
    uninstall();
}

#[test]
fn after_read_an_unreadable_after_read_file_is_reported_left_untouched_and_nothing_runs() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.read("aa11");
    let path = dir(&root).join("after-read.json");
    fs::write(&path, b"{ not json").unwrap();
    let out = sync(&rt);
    assert!(
        errors_text(&out).contains("Checking emails that wait to be read")
            && errors_text(&out).contains("after-read.json"),
        "{out}"
    );
    assert_eq!(fs::read(&path).unwrap(), b"{ not json", "left untouched");
    assert_eq!(only_prop(&root).state, PropState::Executing);
    assert_eq!((archive_calls(&m), feed_entries(&root)), (0, 0));
    // The timer reports it the same way.
    assert!(errors_text(&newsletter_poll::scheduled_check(&rt)).contains("after-read.json"));
    // Repaired: the next check runs it.
    fs::write(&path, b"[]").unwrap();
    let out = sync(&rt);
    assert!(out.get("errors").is_none(), "{out}");
    assert_eq!(only_prop(&root).state, PropState::Executed);
    assert_eq!((archive_calls(&m), feed_entries(&root)), (1, 1));
    uninstall();
}

#[test]
fn after_read_a_generic_404_keeps_the_run_parked_and_is_shown() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.read("aa11");
    g.set_lookup(Lookup::Error("composio: HTTP 404: Not Found".into()));
    sync(&rt);
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Executing);
    assert_eq!(lines(&root, "aa11", ar::UNKNOWN_LINE), 1);
    assert_eq!(lines(&root, "aa11", ar::ENDED_LINE), 0);
    assert!(p.results[2].error.as_deref().unwrap().contains("HTTP 404"));
    assert_eq!(archive_calls(&m), 0);
    g.set_lookup(Lookup::Normal);
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Executed);
    assert_eq!(archive_calls(&m), 1);
    uninstall();
}

#[test]
fn after_read_an_unreadable_buckets_file_or_a_missing_item_keeps_the_run_parked_and_reports_it() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.read("aa11");
    let buckets = root.join("scout-v6/scout-buckets.json");
    let good = fs::read(&buckets).unwrap();
    fs::write(&buckets, b"{ broken").unwrap();
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Executing, "not ended: {p:?}");
    assert_eq!(lines(&root, "aa11", ar::UNKNOWN_LINE), 1);
    assert!(issue_of(&root, &p)
        .note
        .unwrap()
        .contains("scout-buckets.json"));
    assert_eq!(archive_calls(&m), 0);
    fs::write(&buckets, &good).unwrap();
    // The item vanished from the inbox file (an outside write): parked, reported, never ended.
    let inbox_path = root.join("scout-v6/scout-inbox.json");
    let full_inbox = fs::read(&inbox_path).unwrap();
    let mut v: Value = serde_json::from_slice(&full_inbox).unwrap();
    v["items"] = json!([]);
    fs::write(&inbox_path, v.to_string()).unwrap();
    let out = ar::revisit_all(&rt, "host_timer");
    // The guard's unknown_item check keeps it parked; showing that on the item fails (the item is gone), so it comes back
    // to the caller instead.
    assert!(errors_text(&out).contains("not found"), "{out}");
    assert_eq!(only_prop(&root).state, PropState::Executing);
    fs::write(&inbox_path, &full_inbox).unwrap();
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Executed);
    assert_eq!(archive_calls(&m), 1);
    uninstall();
}

#[cfg(unix)]
#[test]
fn after_read_a_lookup_error_whose_line_could_not_be_written_is_shown_at_the_next_check() {
    use std::os::unix::fs::PermissionsExt;
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, _m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.set_lookup(Lookup::Error("composio: HTTP 503: backend error".into()));
    // The inbox file cannot be written for this check: the line fails, so the error must not count as shown.
    let v6 = root.join("scout-v6");
    fs::set_permissions(&v6, fs::Permissions::from_mode(0o555)).unwrap();
    let out = ar::revisit_all(&rt, "host_timer");
    fs::set_permissions(&v6, fs::Permissions::from_mode(0o755)).unwrap();
    assert!(out.get("errors").is_some(), "{out}");
    assert_eq!(lines(&root, "aa11", ar::UNKNOWN_LINE), 0);
    assert!(record(&root).unwrap().last_error.is_none());
    // The next check shows it (once).
    ar::revisit_all(&rt, "host_timer");
    ar::revisit_all(&rt, "host_timer");
    assert_eq!(lines(&root, "aa11", ar::UNKNOWN_LINE), 1);
    assert!(record(&root)
        .unwrap()
        .last_error
        .unwrap()
        .contains("HTTP 503"));
    uninstall();
}

#[test]
fn after_read_a_retry_that_parks_after_a_failed_first_pass_still_shows_the_waiting_line() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let steps = json!([{"id": "rt", "kind": "read_thread", "label": "Read thread"}, {"id": "st1", "kind": "notify", "label": "Notify"},
        {"id": "st2", "kind": "feed", "label": "Feed"}, {"id": "st3", "kind": "archive", "label": "Archive"}]);
    let (root, rt, m, _reqs) = setup(&g, steps, Some(true), ActMode::Automatic);
    // The first pass fails at its first step (the thread cannot be read), so nothing parks and no waiting line is written.
    g.set_lookup(Lookup::Error("composio: HTTP 503: backend error".into()));
    sync(&rt);
    let p = only_prop(&root);
    assert_eq!(p.state, PropState::Failed, "{p:?}");
    assert_eq!(lines(&root, "aa11", ar::WAITING_LINE), 0);
    // The owner retries while the mail is still unread: the run parks and says why.
    g.set_lookup(Lookup::Normal);
    let out = host_call(
        &rt,
        "scout_auto_respond",
        &json!({"id": p.id, "decision": "approve"}),
    )
    .unwrap();
    assert_eq!(out["proposal"]["state"], "executing", "{out}");
    assert_eq!(lines(&root, "aa11", ar::WAITING_LINE), 1);
    assert_eq!(notifies(&root), 1);
    assert_eq!(archive_calls(&m), 0);
    g.read("aa11");
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Executed);
    assert_eq!(lines(&root, "aa11", ar::WAITING_LINE), 1);
    assert_eq!(archive_calls(&m), 1);
    uninstall();
}

#[test]
fn after_read_a_manual_run_on_a_waiting_email_is_refused_and_files_no_second_proposal() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    let rev = revision_hash(&load_bucket(&root, "builds").unwrap());
    let e = host_call(
        &rt,
        "scout_auto_run_item",
        &json!({"bucket_id": "builds", "revision": rev, "item_id": "gmail:me@x.com:aa11", "request_id": "manual-1"}),
    )
    .unwrap_err();
    assert!(e.contains("waiting until it is marked as read"), "{e}");
    assert_eq!(props(&root).len(), 1);
    assert_eq!(notifies(&root), 1);
    g.read("aa11");
    sync(&rt);
    assert_eq!(props(&root).len(), 1);
    assert_eq!(
        (archive_calls(&m), feed_entries(&root), notifies(&root)),
        (1, 1, 1)
    );
    uninstall();
}

#[test]
fn after_read_a_paused_bucket_stays_parked_without_a_lookup_and_resumes_with_a_fresh_check() {
    let _s = sync::TEST_SERIAL.lock().unwrap_or_else(|e| e.into_inner());
    let g = Gmail::new(&[("aa11", "aa11", &["INBOX", "UNREAD"])]);
    let (root, rt, m, _reqs) = setup(&g, nfa(), Some(true), ActMode::Automatic);
    sync(&rt);
    g.read("aa11");
    set_paused(&root, true);
    let before = thread_fetches(&m);
    sync(&rt);
    newsletter_poll::scheduled_check(&rt);
    assert_eq!(thread_fetches(&m), before, "no lookup while paused");
    assert_eq!(only_prop(&root).state, PropState::Executing);
    assert_eq!(archive_calls(&m), 0);
    // Unread again while paused, then resumed: the resumed check looks again and waits.
    g.edit("aa11", |x| x.labels.push("UNREAD".into()));
    set_paused(&root, false);
    sync(&rt);
    assert_eq!(thread_fetches(&m), before + 1, "one fresh lookup");
    assert_eq!(only_prop(&root).state, PropState::Executing);
    g.read("aa11");
    sync(&rt);
    assert_eq!(only_prop(&root).state, PropState::Executed);
    assert_eq!(archive_calls(&m), 1);
    uninstall();
}
