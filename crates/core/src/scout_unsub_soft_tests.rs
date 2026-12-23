// Included into `scout_auto::tests` (include! at its end): tests of scout_unsub_soft.rs with the helpers of that module.

const SS_HTTP_500: &str = "Unsubscribe page returned HTTP 500 Internal Server Error";
const SS_HTTP_400: &str = "Unsubscribe page returned HTTP 400 Bad Request";
const SS_NO_FORM: &str = "Page did not confirm unsubscribe or offer a single supported unsubscribe action (it showed no unsubscribe form or confirmation text) (the mail provider hid the List-Unsubscribe URL, so one-click was not possible)";
const SS_TIMEOUT: &str = "Unsubscribe page at n.example could not be reached (timed out)";
const SS_UNKNOWN: &str = "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID: Message not found.";
const SS_CARRIED: &str = "Freddai restarted while this thread was waiting for you. Answer the request to resume the agent, or send a message to continue without it.";

type SsErr = std::sync::Arc<Mutex<Option<String>>>;
type SsFlag = std::sync::Arc<std::sync::atomic::AtomicBool>;
fn ss_err(e: Option<&str>) -> SsErr {
    std::sync::Arc::new(Mutex::new(e.map(str::to_owned)))
}
fn ss_set(e: &SsErr, v: Option<&str>) {
    *e.lock().unwrap() = v.map(str::to_owned);
}
/// A mailbox whose unsubscribe fetch fails with `err` (None: it works, by mailto) and whose archive can be made to fail.
fn ss_mock(err: SsErr, archive_fails: SsFlag) -> std::sync::Arc<MockConnector> {
    MockConnector::new(
        &["other@x.com", "me@x.com"],
        Box::new(move |slug, _| match slug {
            "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" => match err.lock().unwrap().clone() {
                Some(e) => Err(e),
                None => {
                    // The sender's page works: a web route that answers 200 (no network in tests).
                    crate::scout_mail::test_support::set_web(Some(Ok(200)));
                    Ok(
                        json!({"payload":{"headers":[{"name":"List-Unsubscribe","value":"<https://n.example/u?t=1>"},{"name":"List-Unsubscribe-Post","value":"List-Unsubscribe=One-Click"}]}}),
                    )
                }
            },
            "GMAIL_ADD_LABEL_TO_EMAIL"
                if archive_fails.load(std::sync::atomic::Ordering::SeqCst) =>
            {
                Err("composio: archive refused".into())
            }
            _ => Ok(json!({})),
        }),
    )
}
fn ss_flag(v: bool) -> SsFlag {
    std::sync::Arc::new(std::sync::atomic::AtomicBool::new(v))
}
/// `(item id, external id (hex), sender)` rows in the inbox of source s1 (me@x.com).
fn ss_world(b: &Bucket, items: &[(&str, &str, &str)]) -> (PathBuf, crate::runtime::Runtime) {
    let root = tmp();
    crate::scout_auto::write_creating(
        root.join("scout-v6/scout-buckets.json"),
        json!({"version":2,"buckets":[b]}).to_string(),
    )
    .unwrap();
    let rows: Vec<Value> = items
        .iter()
        .map(|(id, ext, from)| {
            json!({"id":id,"sourceId":"s1","title":"Weekly digest","workspaceId":"w","type":"email","status":"new","lane":"backlog","receivedAt":5,
                "labels":["INBOX"],"externalId":ext,"externalThreadId":ext,"from":{"name":"News","email":from},"data":{"kind":"email","thread":[{"id":ext}]}})
        })
        .collect();
    let inbox = json!({"version":3,"generated":1,"sources":[{"id":"s1","kind":"gmail","account":"me@x.com"}],"workspaces":[],"items":rows});
    crate::scout_auto::write_creating(root.join("scout-v6/scout-inbox.json"), inbox.to_string())
        .unwrap();
    let rt = crate::runtime::Runtime::open(root.clone()).unwrap();
    (root, rt)
}
fn ss_activate(root: &Path, b: &Bucket, mode: ActMode) {
    let act = Activation {
        bucket_id: b.id.clone(),
        revision: revision_hash(b),
        mode,
        enforcement: Enforcement::Enforced,
        paused: false,
        activated_at: 0,
        warnings: vec![],
        account: None,
        project: None,
        source_accounts: vec!["me@x.com".into()],
    };
    let mut all: Vec<Activation> = read_vec(root, "activations.json").unwrap();
    all.push(act);
    write_vec(root, "activations.json", &all).unwrap();
}
fn ss_run(rt: &crate::runtime::Runtime, b: &Bucket, item: &str, req: &str, approved: bool) -> Value {
    let mut a = json!({"bucket_id": b.id, "revision": revision_hash(b), "item_id": item, "request_id": req});
    if approved {
        a["user_approved"] = json!(true);
    }
    host_call(rt, "scout_auto_run_item", &a).unwrap()
}
fn ss_prop(root: &Path, item: &str) -> Proposal {
    read_vec::<Proposal>(root, "proposals.json")
        .unwrap()
        .into_iter()
        .find(|p| p.item_id == item)
        .unwrap_or_else(|| panic!("no proposal for {item}"))
}
fn ss_issue(root: &Path, p: &Proposal) -> Issue {
    read_vec::<Issue>(root, "issues.json")
        .unwrap()
        .into_iter()
        .find(|i| i.id == p.issue_id)
        .unwrap()
}
fn ss_muted(root: &Path) -> Vec<MutedSender> {
    read_vec(root, "muted_senders.json").unwrap()
}
fn ss_events(name: &str) -> Vec<Value> {
    crate::scout_log::captured()
        .into_iter()
        .filter(|e| e["event"] == name)
        .collect()
}
fn ss_unsub_ev(p: &Proposal) -> Value {
    p.results[0].evidence.clone().unwrap()["unsubscribe"].clone()
}
/// Proposes item `id` (external id `ext`) in bucket `b` the way the host sync does.
fn ss_propose(rt: &crate::runtime::Runtime, root: &Path, b: &Bucket, id: &str, ext: &str) -> Value {
    let act = active_activation(root, b).unwrap().expect("active");
    let item = ItemRef {
        item_id: id.into(),
        source_id: "s1".into(),
        external_id: ext.into(),
        source_version: "v1".into(),
    };
    let steps = if b.steps.iter().any(|s| s.kind == "use_skill") {
        json!([{"step_id":"st1","args":{"account":"me@x.com","message_id":ext}},{"step_id":"st2","args":{"skill":"tone"}},{"step_id":"st3","args":{"account":"me@x.com","message_ids":[ext]}}])
    } else {
        json!([{"step_id":"st1","args":{"account":"me@x.com","message_id":ext}},{"step_id":"st2","args":{"account":"me@x.com","message_ids":[ext]}}])
    };
    propose_inner(rt, root, b, &act, &item, &steps, &json!([]), None, None).unwrap()
}
fn ss_fetches(m: &MockConnector) -> usize {
    count(m, "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID")
}

#[test]
fn ss_http_400_with_archive_ends_executed_unavailable_and_mutes_the_sender() {
    crate::scout_log::capture_start();
    let err = ss_err(Some(SS_HTTP_400));
    let m = ss_mock(err, ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "News@N.example")]);
    let out = ss_run(&rt, &b, "i1", "r1", false);
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    assert_eq!(step_states(&out), vec!["skipped", "executed"]);
    let p = ss_prop(&root, "i1");
    assert_eq!(p.results[0].error.as_deref(), Some(UNSUB_UNAVAILABLE));
    assert_eq!(
        ss_unsub_ev(&p),
        json!({"outcome":"unavailable","kind":"http_400","reason":SS_HTTP_400,"attempt":1,"sender":"news@n.example","muted":true,"mute_eligible":true})
    );
    assert_eq!(ss_issue(&root, &p).state, IssueState::Handled);
    assert_eq!(item(&root)["status"], "handled");
    let muted = ss_muted(&root);
    assert_eq!(muted.len(), 1);
    assert_eq!(
        (muted[0].sender.as_str(), muted[0].account.as_str(), muted[0].bucket_id.as_str(), muted[0].kind.as_str()),
        ("news@n.example", "me@x.com", "nl", "http_400")
    );
    assert_eq!(muted[0].proposal_id.as_deref(), Some(p.id.as_str()));
    assert_eq!(ss_events("scout_auto.unsubscribe_unavailable_archived_only").len(), 1);
    assert_eq!(ss_events("scout_auto.sender_muted").len(), 1);
    // The file holds the full address, never a domain.
    assert!(muted.iter().all(|m| m.sender.contains('@') && m.sender.split('@').next() != Some("")));
    uninstall();
}

#[test]
fn ss_http_500_with_archive_schedules_a_retry_and_a_due_retry_unsubscribes_once_without_touching_the_archive() {
    crate::scout_log::capture_start();
    let err = ss_err(Some(SS_HTTP_500));
    let m = ss_mock(err.clone(), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    let t0 = now_ms();
    let out = ss_run(&rt, &b, "i1", "r1", false);
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    assert_eq!(step_states(&out), vec!["skipped", "executed"]);
    let p = ss_prop(&root, "i1");
    assert_eq!(p.results[0].error.as_deref(), Some(UNSUB_RETRY_SCHEDULED));
    let u = ss_unsub_ev(&p);
    assert_eq!((u["outcome"].as_str(), u["kind"].as_str(), u["attempt"].as_u64()), (Some("retry_scheduled"), Some("http_500"), Some(1)));
    let next = u["next_retry_at"].as_i64().unwrap();
    assert!((next - t0 - 15 * 60_000).abs() < 30_000, "{next} vs {t0}");
    assert!(ss_muted(&root).is_empty(), "a passing failure does not mute");
    assert_eq!(ss_issue(&root, &p).state, IssueState::Handled);
    assert_eq!(ss_events("scout_auto.unsubscribe_retry_scheduled").len(), 1);
    // Not due yet: nothing runs.
    let fetches = ss_fetches(&m);
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, next - 1);
    assert_eq!(r["checked"], 0, "{r}");
    assert_eq!(ss_fetches(&m), fetches);
    // Due and working: only the unsubscribe op runs.
    ss_set(&err, None);
    let archives = count(&m, "GMAIL_ADD_LABEL_TO_EMAIL");
    let undo_before = read_vec::<UndoEntry>(&root, UNDO_FILE).unwrap();
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, next);
    assert_eq!(r["succeeded"], 1, "{r}");
    let p = ss_prop(&root, "i1");
    assert_eq!(p.state, PropState::Executed);
    assert_eq!(p.results[0].state, "executed");
    assert!(p.results[0].error.is_none());
    assert_eq!(p.results[1].state, "executed");
    assert_eq!(count(&m, "GMAIL_ADD_LABEL_TO_EMAIL"), archives, "archive not repeated");
    assert_eq!(read_vec::<UndoEntry>(&root, UNDO_FILE).unwrap().len(), undo_before.len());
    assert_eq!(ss_events("scout_auto.unsubscribe_retry_succeeded").len(), 1);
    // Done: a later pass has nothing to do.
    assert_eq!(unsub_soft::retry_due_unsubscribes_at(&rt, next + 10_000_000)["checked"], 0);
    uninstall();
}

#[test]
fn ss_an_uncertain_timeout_is_retried_under_a_fresh_request_id() {
    let err = ss_err(Some(SS_TIMEOUT));
    let m = ss_mock(err.clone(), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    let out = ss_run(&rt, &b, "i1", "r1", false);
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    let p = ss_prop(&root, "i1");
    let rid = run_request_id(&p.id, "st1");
    assert_eq!(claim_state(&root, &rid), Some(operations::ClaimState::Uncertain));
    ss_set(&err, None);
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, now_ms() + 16 * 60_000);
    assert_eq!(r["succeeded"], 1, "{r}");
    assert_eq!(claim_state(&root, &format!("{rid}-r1")), Some(operations::ClaimState::Executed));
    uninstall();
}

#[test]
fn ss_a_failing_retry_follows_15m_1h_6h_24h_then_is_unavailable_muted_and_loud() {
    crate::scout_log::capture_start();
    let err = ss_err(Some(SS_HTTP_500));
    let m = ss_mock(err, ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    ss_run(&rt, &b, "i1", "r1", false);
    let mut now = ss_unsub_ev(&ss_prop(&root, "i1"))["next_retry_at"].as_i64().unwrap();
    let mut seen = vec![];
    for expected_attempt in 2..=4u64 {
        let r = unsub_soft::retry_due_unsubscribes_at(&rt, now);
        assert_eq!(r["rescheduled"], 1, "{r}");
        let u = ss_unsub_ev(&ss_prop(&root, "i1"));
        assert_eq!(u["outcome"], "retry_scheduled");
        assert_eq!(u["attempt"], expected_attempt);
        let next = u["next_retry_at"].as_i64().unwrap();
        seen.push(next - now);
        now = next;
    }
    assert_eq!(seen, vec![3_600_000, 6 * 3_600_000, 24 * 3_600_000]);
    assert!(ss_muted(&root).is_empty());
    // The fifth failure ends it.
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, now);
    assert_eq!(r["unavailable"], 1, "{r}");
    let p = ss_prop(&root, "i1");
    assert_eq!(p.state, PropState::Executed);
    assert_eq!(p.results[0].error.as_deref(), Some(UNSUB_UNAVAILABLE));
    let u = ss_unsub_ev(&p);
    assert_eq!((u["outcome"].as_str(), u["kind"].as_str(), u["attempt"].as_u64(), u["muted"].as_bool()), (Some("unavailable"), Some("http_500"), Some(5), Some(true)));
    assert_eq!(ss_muted(&root).len(), 1);
    let ex = ss_events("scout_auto.unsubscribe_retry_exhausted");
    assert_eq!(ex.len(), 1);
    assert_eq!(ex[0]["level"], "error");
    assert_eq!(unsub_soft::retry_due_unsubscribes_at(&rt, now + 100_000_000_000)["checked"], 0);
    uninstall();
}

#[test]
fn ss_a_paused_bucket_or_an_undone_proposal_is_never_retried() {
    let err = ss_err(Some(SS_HTTP_500));
    let m = ss_mock(err.clone(), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example"), ("i2", "bb", "o@n.example")]);
    ss_run(&rt, &b, "i1", "r1", false);
    let first = ss_prop(&root, "i1");
    let due = ss_unsub_ev(&first)["next_retry_at"].as_i64().unwrap() + 1;
    ss_set(&err, None);
    // Paused (an activation that is paused): skipped, nothing is called.
    ss_activate(&root, &b, ActMode::Automatic);
    set_activation(&root, |a| a.paused = true);
    let fetches = ss_fetches(&m);
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, due);
    assert_eq!((r["checked"].as_u64(), r["skipped"].as_u64()), (Some(1), Some(1)), "{r}");
    assert_eq!(ss_fetches(&m), fetches);
    // Undone proposals are not Executed any more.
    update_proposal(&root, &first.id, |p| p.state = PropState::Undone).unwrap();
    set_activation(&root, |a| a.paused = false);
    assert_eq!(unsub_soft::retry_due_unsubscribes_at(&rt, due)["checked"], 0);
    assert_eq!(ss_fetches(&m), fetches);
    // Message gone: skipped and logged, nothing called.
    crate::scout_log::capture_start();
    ss_set(&err, Some(SS_HTTP_500));
    ss_run(&rt, &b, "i2", "r2", false);
    let due2 = ss_unsub_ev(&ss_prop(&root, "i2"))["next_retry_at"].as_i64().unwrap() + 1;
    let mut inbox = read_file_value(&root, "scout-v6/scout-inbox.json").unwrap().unwrap();
    inbox["items"].as_array_mut().unwrap().retain(|i| i["id"] != "i2");
    crate::scout_auto::write_creating(root.join("scout-v6/scout-inbox.json"), inbox.to_string()).unwrap();
    let f2 = ss_fetches(&m);
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, due2);
    assert_eq!(r["skipped"], 1, "{r}");
    assert_eq!(ss_fetches(&m), f2);
    assert_eq!(ss_events("scout_auto.unsubscribe_retry_skipped")[0]["reason"], "message_gone");
    // The step ended quietly: not due again, nothing muted, no log on the next tick.
    let u = ss_unsub_ev(&ss_prop(&root, "i2"));
    assert_eq!((u["outcome"].as_str(), u["kind"].as_str(), u["muted"].as_bool()), (Some("unavailable"), Some("message_gone"), Some(false)));
    assert!(ss_muted(&root).is_empty());
    assert_eq!(unsub_soft::retry_due_unsubscribes_at(&rt, due2 + 1)["checked"], 0);
    assert_eq!(ss_events("scout_auto.unsubscribe_retry_skipped").len(), 1);
    uninstall();
}

#[test]
fn ss_unknown_errors_and_unsubscribe_only_proposals_stay_real_failures() {
    let err = ss_err(Some(SS_UNKNOWN));
    let m = ss_mock(err.clone(), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    let out = ss_run(&rt, &b, "i1", "r1", false);
    assert_eq!(out["proposal"]["state"], "partial", "{out}");
    assert_eq!(step_states(&out), vec!["failed", "executed"]);
    assert!(ss_muted(&root).is_empty());
    assert_eq!(ss_issue(&root, &ss_prop(&root, "i1")).state, IssueState::Open);
    // No archive step: even a definitive 400 is a failure.
    ss_set(&err, Some(SS_HTTP_400));
    let only = nl_bucket(serde_json::from_str(UNSUB_ONLY).unwrap());
    let (root2, rt2) = ss_world(&only, &[("i1", "aa", "n@n.example")]);
    let out = ss_run(&rt2, &only, "i1", "r1", false);
    assert_eq!(out["proposal"]["state"], "failed", "{out}");
    assert_eq!(step_states(&out), vec!["failed"]);
    assert!(ss_muted(&root2).is_empty());
    uninstall();
}

#[test]
fn ss_a_soft_unsubscribe_never_hides_a_failed_archive() {
    let err = ss_err(Some(SS_HTTP_400));
    let m = ss_mock(err.clone(), ss_flag(true));
    install(m.clone());
    // Unsubscribe first, archive second.
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    let out = ss_run(&rt, &b, "i1", "r1", false);
    assert_ne!(out["proposal"]["state"], "executed", "{out}");
    assert_eq!(step_states(&out), vec!["skipped", "failed"], "{out}");
    assert_eq!(ss_issue(&root, &ss_prop(&root, "i1")).state, IssueState::Open);
    // The archive did not run, so the sender is not muted.
    assert!(ss_muted(&root).is_empty());
    assert_eq!(ss_unsub_ev(&ss_prop(&root, "i1"))["muted"], false);
    assert!(ss_unsub_ev(&ss_prop(&root, "i1")).get("mute_pending").is_none());
    // Archive first, unsubscribe second.
    let rev = nl_bucket(json!([{"id":"st2","kind":"archive","label":"Archive"},{"id":"st1","kind":"unsubscribe","label":"Unsubscribe"}]));
    let (_r2, rt2) = ss_world(&rev, &[("i1", "aa", "n@n.example")]);
    let out = ss_run(&rt2, &rev, "i1", "r1", false);
    assert_ne!(out["proposal"]["state"], "executed", "{out}");
    uninstall();
}

#[test]
fn ss_a_muted_sender_is_archived_by_the_host_without_unsubscribing_and_unmuting_restores_the_normal_run() {
    crate::scout_log::capture_start();
    let err = ss_err(Some(SS_HTTP_400));
    let m = ss_mock(err, ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(
        &b,
        &[("i1", "aa", "n@n.example"), ("i2", "bb", "n@n.example"), ("i3", "cc", "n@n.example"), ("i4", "dd", "other@n.example")],
    );
    ss_activate(&root, &b, ActMode::Automatic);
    // First mail: the host unsubscribes, gets a 400, archives and mutes.
    let first = ss_propose(&rt, &root, &b, "i1", "aa");
    assert_eq!(first["proposal"]["state"], "executed", "{first}");
    assert_eq!(first["proposal"]["approval_origin"], "automatic");
    assert_eq!(ss_muted(&root).len(), 1);
    let fetches = ss_fetches(&m);
    // Second mail of the same sender: archived with origin sender_mute, unsubscribe not called.
    let second = ss_propose(&rt, &root, &b, "i2", "bb");
    assert_eq!(second["proposal"]["state"], "executed", "{second}");
    assert_eq!(second["proposal"]["approval_origin"], "sender_mute");
    assert_eq!(step_states(&second), vec!["skipped", "executed"]);
    assert_eq!(ss_fetches(&m), fetches, "no unsubscribe attempt for a muted sender");
    let p2 = ss_prop(&root, "i2");
    assert_eq!(p2.approval_origin, ApprovalOrigin::SenderMute);
    assert_eq!(p2.decided_by.as_deref(), Some("automatic"));
    assert_eq!(
        ss_unsub_ev(&p2),
        json!({"outcome":"unavailable","kind":"http_400","reason":MUTED_REASON_FOR_TESTS,"sender":"n@n.example","muted":true})
    );
    assert!(read_vec::<UndoEntry>(&root, UNDO_FILE).unwrap().iter().any(|e| e.proposal_id == p2.id));
    assert_eq!(ss_issue(&root, &p2).state, IssueState::Handled);
    assert_eq!(ss_muted(&root)[0].archived_count, 1);
    assert_eq!(ss_events("scout_auto.sender_mute_archived").len(), 1);
    // The claim ledger says why the host archived it.
    let claim = operations::by_request_id(&root, &run_request_id(&p2.id, "st2")).unwrap().unwrap();
    assert_eq!(claim.policy.scout.unwrap().approval_origin, "sender_mute");
    // The RPCs.
    let list = host_call(&rt, "scout_auto_muted_senders", &json!({})).unwrap();
    assert_eq!(list.as_array().unwrap().len(), 1);
    // A different sender in the same bucket is not muted.
    let other = ss_propose(&rt, &root, &b, "i4", "dd");
    assert_eq!(ss_prop(&root, "i4").approval_origin, ApprovalOrigin::Automatic, "{other}");
    // Unmute: the next mail of that sender is a normal run again.
    let left = host_call(&rt, "scout_auto_unmute_sender", &json!({"sender":"N@n.example","account":"me@x.com","bucket_id":"nl"})).unwrap();
    assert_eq!(ss_muted(&root).iter().filter(|m| m.sender == "n@n.example").count(), 0, "{left}");
    assert_eq!(ss_events("scout_auto.sender_unmuted").len(), 1);
    let f = ss_fetches(&m);
    let third = ss_propose(&rt, &root, &b, "i3", "cc");
    assert_eq!(ss_prop(&root, "i3").approval_origin, ApprovalOrigin::Automatic, "{third}");
    assert!(ss_fetches(&m) > f, "the unsubscribe is attempted again");
    uninstall();
}
const MUTED_REASON_FOR_TESTS: &str = "sender muted after an earlier unsubscribe was unavailable";

#[test]
fn ss_a_muted_sender_in_another_bucket_or_with_a_skill_step_is_a_normal_pending_proposal() {
    let err = ss_err(Some(SS_HTTP_400));
    let m = ss_mock(err, ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let mut other = b.clone();
    other.id = "nl2".into();
    let mut skill = nl_bucket(json!([{"id":"st1","kind":"unsubscribe","label":"Unsubscribe"},{"id":"st2","kind":"use_skill","label":"Tone","skillName":"tone"},{"id":"st3","kind":"archive","label":"Archive"}]));
    skill.id = "nl3".into();
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example"), ("i2", "bb", "n@n.example"), ("i3", "cc", "n@n.example")]);
    crate::scout_auto::write_creating(
        root.join("scout-v6/scout-buckets.json"),
        json!({"version":2,"buckets":[b, other, skill]}).to_string(),
    )
    .unwrap();
    write_skill(&root, "nl3", "tone");
    ss_activate(&root, &b, ActMode::Automatic);
    ss_activate(&root, &other, ActMode::Training);
    ss_activate(&root, &skill, ActMode::Automatic);
    ss_propose(&rt, &root, &b, "i1", "aa");
    assert_eq!(ss_muted(&root).len(), 1);
    // The same sender muted for bucket nl3 too, by hand.
    let mut rows = ss_muted(&root);
    let mut r3 = rows[0].clone();
    r3.bucket_id = "nl3".into();
    rows.push(r3);
    write_vec(&root, "muted_senders.json", &rows).unwrap();
    let fetches = ss_fetches(&m);
    // Another bucket (Training): pending, nothing ran.
    let out = ss_propose(&rt, &root, &other, "i2", "bb");
    assert_eq!(out["proposal"]["state"], "pending", "{out}");
    assert_eq!(ss_fetches(&m), fetches);
    // A bucket with a skill step: held, never auto-run by the mute rule.
    let out = ss_propose(&rt, &root, &skill, "i3", "cc");
    assert_eq!(out["proposal"]["state"], "pending", "{out}");
    assert_ne!(out["proposal"]["approval_origin"], "sender_mute");
    let act = active_activation(&root, &skill).unwrap().unwrap();
    let prop = ss_prop(&root, "i3");
    assert!(unsub_soft::sender_mute_applies(&root, &skill, &act, &prop).is_none());
    assert_eq!(ss_fetches(&m), fetches);
    uninstall();
}

#[test]
fn ss_only_full_addresses_are_ever_muted() {
    crate::scout_log::capture_start();
    for (s, want) in [
        ("n.example", None),
        ("@n.example", None),
        ("n@n", None),
        ("News <n@n.example>", None),
        ("a@b.c, d@e.f", None),
        ("N@N.Example", Some("n@n.example")),
    ] {
        assert_eq!(unsub_soft::valid_sender(s).as_deref(), want, "{s}");
    }
    let m = ss_mock(ss_err(Some(SS_HTTP_400)), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    // A sender that is only a domain: archived, not muted, and said so.
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n.example")]);
    let out = ss_run(&rt, &b, "i1", "r1", false);
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    assert!(ss_muted(&root).is_empty());
    assert_eq!(ss_events("scout_auto.sender_mute_skipped").len(), 1);
    assert_eq!(ss_unsub_ev(&ss_prop(&root, "i1"))["muted"], false);
    uninstall();
}

// ---- skill threads cut off by a restart ----

#[test]
fn ss_a_carried_over_skill_thread_waits_for_the_owner_and_finishes_when_they_answer() {
    crate::scout_log::capture_start();
    assert!(crate::runtime::is_carried_over_error(SS_CARRIED), "the literal must stay in sync with runtime.rs");
    let m = skill_mail();
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(SKILL_STEPS).unwrap());
    let (root, rt) = parked(&b);
    set_session(&rt, "skill-t", "interrupted", Some(SS_CARRIED));
    resume_skill_proposal(&rt, "p1").unwrap();
    resume_skill_proposal(&rt, "p1").unwrap();
    let p = ss_prop(&root, "i1");
    assert_eq!(p.state, PropState::Executing);
    assert_eq!(p.results[0].state, "running");
    assert!(p.results[0].error.is_none());
    assert_eq!(p.results[0].evidence, Some(json!({"thread":"skill-t","waiting_for":"owner"})));
    assert_eq!(ss_issue(&root, &p).state, IssueState::Executing);
    assert_eq!(ss_events("scout_auto.skill_thread_waiting_for_owner").len(), 1, "once per transition");
    // The owner answers: the thread runs, then finishes.
    set_session(&rt, "skill-t", "running", None);
    resume_skill_proposal(&rt, "p1").unwrap();
    assert_eq!(ss_prop(&root, "i1").results[0].evidence, Some(json!({"thread":"skill-t"})));
    set_session(&rt, "skill-t", "done", None);
    on_turn_finished(&rt, "skill-t");
    let p = ss_prop(&root, "i1");
    assert_eq!(p.state, PropState::Executed, "{:?}", p.results);
    assert_eq!(ss_issue(&root, &p).state, IssueState::Handled);
    uninstall();
}

#[test]
fn ss_a_proposal_failed_by_a_restart_heals_when_its_thread_finished_and_a_late_finish_heals_it_at_once() {
    crate::scout_log::capture_start();
    let m = skill_mail();
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(SKILL_STEPS).unwrap());
    let (root, rt) = parked(&b);
    // What the old build left behind: the step failed with the carried text, the archive had run.
    let fail = |root: &Path| {
        update_proposal(root, "p1", |p| {
            p.state = PropState::Failed;
            p.results = vec![
                StepResult { error: Some(SS_CARRIED.into()), evidence: Some(json!({"thread":"skill-t"})), ..StepResult::new("st1", None, "failed") },
                StepResult::new("st2", Some("c".into()), "executed"),
            ];
        })
        .unwrap();
        let iid = read_vec::<Proposal>(root, "proposals.json").unwrap()[0].issue_id.clone();
        set_issue(root, &iid, |i| {
            i.state = IssueState::Open;
            i.note = Some(SS_CARRIED.into());
        })
        .unwrap();
    };
    fail(&root);
    // Thread still interrupted + carried: the step goes back to waiting for the owner, no longer a failure.
    set_session(&rt, "skill-t", "interrupted", Some(SS_CARRIED));
    assert_eq!(reconcile_skill_proposals(&rt), vec!["p1".to_owned()]);
    let p = ss_prop(&root, "i1");
    assert_eq!((p.state, p.results[0].state.as_str()), (PropState::Executing, "running"));
    assert_eq!(p.results[0].evidence.as_ref().unwrap()["waiting_for"], "owner");
    assert_ne!(ss_issue(&root, &p).state, IssueState::Open);
    assert_eq!(ss_events("scout_auto.skill_step_reconciled")[0]["outcome"], "waiting_for_owner");
    // Real-data case 1: failed, thread finished at 08:16.
    fail(&root);
    set_session(&rt, "skill-t", "done", None);
    assert_eq!(reconcile_skill_proposals(&rt), vec!["p1".to_owned()]);
    let p = ss_prop(&root, "i1");
    assert_eq!(p.state, PropState::Executed, "{:?}", p.results);
    assert_eq!(states(&root), vec!["executed", "executed"]);
    assert_eq!(ss_issue(&root, &p).state, IssueState::Handled);
    assert!(m.slugs().is_empty(), "the archive that already ran is not repeated: {:?}", m.slugs());
    let ev = ss_events("scout_auto.skill_step_reconciled");
    assert_eq!(ev.last().unwrap()["prior_error"], SS_CARRIED);
    // Idempotent.
    assert!(reconcile_skill_proposals(&rt).is_empty());
    assert_eq!(ss_prop(&root, "i1").state, PropState::Executed);
    // A thread that finishes after its step was marked failed heals through the turn-end hook.
    fail(&root);
    on_turn_finished(&rt, "skill-t");
    assert_eq!(ss_prop(&root, "i1").state, PropState::Executed);
    uninstall();
}

#[test]
fn ss_a_thread_cut_off_by_a_restart_is_resumed_at_most_once_and_then_fails_loudly() {
    crate::scout_log::capture_start();
    let m = skill_mail();
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(SKILL_STEPS).unwrap());
    let (root, rt) = parked(&b);
    let cut = "Freddai closed during this turn. Inspect changes before resuming.";
    set_session(&rt, "skill-t", "interrupted", Some(cut));
    resume_skill_proposal(&rt, "p1").unwrap();
    let tried = ss_events("scout_auto.skill_thread_auto_resumed").len() + ss_events("scout_auto.skill_thread_auto_resume_failed").len();
    assert_eq!(tried, 1, "one automatic resume attempt");
    let p = ss_prop(&root, "i1");
    assert_eq!(p.results[0].evidence.as_ref().unwrap()["auto_resumed"], true);
    // Interrupted again (or the resume could not start): the step fails, and no second resume is made.
    if p.results[0].state == "running" {
        set_session(&rt, "skill-t", "interrupted", Some(cut));
        resume_skill_proposal(&rt, "p1").unwrap();
    }
    let p = ss_prop(&root, "i1");
    assert_eq!(p.results[0].state, "failed", "{:?}", p.results);
    assert!(p.results[0].error.is_some());
    assert_eq!(
        ss_events("scout_auto.skill_thread_auto_resumed").len() + ss_events("scout_auto.skill_thread_auto_resume_failed").len(),
        1
    );
    uninstall();
}

// ---- old partial unsubscribe proposals ----

/// Three partial proposals as the owner's machine has them: archive executed, unsubscribe failed with the old text.
fn ss_legacy_world() -> (PathBuf, crate::runtime::Runtime, Bucket, std::sync::Arc<MockConnector>, SsErr) {
    let err = ss_err(Some(SS_UNKNOWN));
    let m = ss_mock(err.clone(), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "a@n.example"), ("i2", "bb", "b@n.example"), ("i3", "cc", "c@n.example")]);
    for (n, (item, legacy)) in [("i1", SS_HTTP_500), ("i2", SS_HTTP_400), ("i3", SS_NO_FORM)].into_iter().enumerate() {
        let out = ss_run(&rt, &b, item, &format!("r{n}"), false);
        assert_eq!(out["proposal"]["state"], "partial", "{out}");
        let id = ss_prop(&root, item).id;
        update_proposal(&root, &id, |p| p.results[0].error = Some(legacy.into())).unwrap();
    }
    (root, rt, b, m, err)
}

#[test]
fn ss_the_three_legacy_partial_proposals_are_reclassified_without_a_network_call_and_only_once() {
    crate::scout_log::capture_start();
    let (root, rt, _b, m, err) = ss_legacy_world();
    let fetches = ss_fetches(&m);
    let done = reconcile_soft_unsubscribes(&rt);
    assert_eq!(done.len(), 3, "{done:?}");
    assert_eq!(ss_fetches(&m), fetches, "no network call");
    for item in ["i1", "i2", "i3"] {
        let p = ss_prop(&root, item);
        assert_eq!(p.state, PropState::Executed, "{item}");
        assert_eq!(ss_issue(&root, &p).state, IssueState::Handled);
    }
    let u1 = ss_unsub_ev(&ss_prop(&root, "i1"));
    assert_eq!((u1["outcome"].as_str(), u1["kind"].as_str(), u1["attempt"].as_u64()), (Some("retry_scheduled"), Some("http_500"), Some(1)));
    assert!(u1["next_retry_at"].as_i64().unwrap() <= now_ms());
    let u2 = ss_unsub_ev(&ss_prop(&root, "i2"));
    assert_eq!((u2["outcome"].as_str(), u2["kind"].as_str(), u2["muted"].as_bool()), (Some("unavailable"), Some("http_400"), Some(true)));
    let u3 = ss_unsub_ev(&ss_prop(&root, "i3"));
    assert_eq!((u3["outcome"].as_str(), u3["kind"].as_str(), u3["muted"].as_bool()), (Some("unavailable"), Some("no_form"), Some(true)));
    let senders: Vec<String> = ss_muted(&root).into_iter().map(|m| m.sender).collect();
    assert_eq!(senders, vec!["b@n.example", "c@n.example"]);
    assert_eq!(ss_events("scout_auto.unsubscribe_reclassified").len(), 3);
    assert_eq!(item(&root)["status"], "handled");
    // Idempotent.
    assert!(reconcile_soft_unsubscribes(&rt).is_empty());
    assert_eq!(ss_muted(&root).len(), 2);
    // The 500 one is picked up by the next re-attempt pass (the sender's server works now).
    ss_set(&err, None);
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, now_ms() + 1);
    assert_eq!(r["succeeded"], 1, "{r}");
    assert_eq!(ss_prop(&root, "i1").results[0].state, "executed");
    uninstall();
}

#[test]
fn ss_a_paused_bucket_is_reclassified_but_never_retried() {
    let (root, rt, b, m, _err) = ss_legacy_world();
    ss_activate(&root, &b, ActMode::Automatic);
    set_activation(&root, |a| a.paused = true);
    assert_eq!(reconcile_soft_unsubscribes(&rt).len(), 3);
    let fetches = ss_fetches(&m);
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, now_ms() + 1);
    assert_eq!(r["skipped"], 1, "{r}");
    assert_eq!(ss_fetches(&m), fetches);
    uninstall();
}

#[test]
fn ss_the_owner_retry_of_a_legacy_partial_goes_through_the_soft_path_and_ends_executed() {
    let err = ss_err(Some(SS_UNKNOWN));
    let m = ss_mock(err.clone(), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    let first = ss_run(&rt, &b, "i1", "r1", false);
    assert_eq!(first["proposal"]["state"], "partial", "{first}");
    let id = ss_prop(&root, "i1").id;
    update_proposal(&root, &id, |p| p.results[0].error = Some(SS_HTTP_400.into())).unwrap();
    // The owner presses Retry; the page still says 400.
    ss_set(&err, Some(SS_HTTP_400));
    let again = ss_run(&rt, &b, "i1", "r1", true);
    assert_eq!(again["retried"], true, "{again}");
    assert_eq!(again["proposal"]["state"], "executed", "{again}");
    assert_eq!(step_states(&again), vec!["skipped", "executed"]);
    assert_eq!(ss_muted(&root).len(), 1);
    assert_eq!(count(&m, "GMAIL_ADD_LABEL_TO_EMAIL"), 1, "archive not repeated");
    uninstall();
}

#[test]
fn ss_a_retry_whose_mail_was_deleted_ends_quietly_and_never_mutes() {
    crate::scout_log::capture_start();
    let err = ss_err(Some(SS_HTTP_500));
    let m = ss_mock(err.clone(), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    ss_run(&rt, &b, "i1", "r1", false);
    let due = ss_unsub_ev(&ss_prop(&root, "i1"))["next_retry_at"].as_i64().unwrap();
    ss_set(&err, Some(SS_UNKNOWN)); // the engine's "Message not found."
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, due);
    assert_eq!(r["skipped"], 1, "{r}");
    let p = ss_prop(&root, "i1");
    assert_eq!(p.state, PropState::Executed);
    assert_eq!(p.results[0].state, "skipped");
    let u = ss_unsub_ev(&p);
    assert_eq!((u["outcome"].as_str(), u["kind"].as_str(), u["muted"].as_bool()), (Some("unavailable"), Some("message_gone"), Some(false)));
    assert!(ss_muted(&root).is_empty());
    assert_eq!(ss_events("scout_auto.unsubscribe_retry_skipped").len(), 1);
    let f = ss_fetches(&m);
    assert_eq!(unsub_soft::retry_due_unsubscribes_at(&rt, due + 100_000_000)["checked"], 0);
    assert_eq!(ss_fetches(&m), f);
    uninstall();
}

#[test]
fn ss_an_unknown_retry_error_keeps_retrying_never_mutes_and_ends_as_a_real_failure() {
    crate::scout_log::capture_start();
    let err = ss_err(Some(SS_HTTP_500));
    let m = ss_mock(err.clone(), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    ss_run(&rt, &b, "i1", "r1", false);
    let mut now = ss_unsub_ev(&ss_prop(&root, "i1"))["next_retry_at"].as_i64().unwrap();
    ss_set(&err, Some("composio: connector authentication expired"));
    let mut gaps = vec![];
    for attempt in 2..=4u64 {
        let r = unsub_soft::retry_due_unsubscribes_at(&rt, now);
        assert_eq!(r["rescheduled"], 1, "{r}");
        let p = ss_prop(&root, "i1");
        assert_eq!((p.state, p.results[0].state.as_str()), (PropState::Executed, "skipped"));
        let u = ss_unsub_ev(&p);
        assert_eq!((u["outcome"].as_str(), u["attempt"].as_u64()), (Some("retry_scheduled"), Some(attempt)));
        let next = u["next_retry_at"].as_i64().unwrap();
        gaps.push(next - now);
        now = next;
    }
    assert_eq!(gaps, vec![3_600_000, 6 * 3_600_000, 24 * 3_600_000]);
    assert!(ss_muted(&root).is_empty());
    // Out of attempts with the error still unknown: a failed step, a partial proposal, an open issue.
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, now);
    assert_eq!(r["failed"], 1, "{r}");
    let p = ss_prop(&root, "i1");
    assert_eq!(p.state, PropState::Partial);
    assert_eq!(p.results[0].state, "failed");
    assert!(p.results[0].error.as_deref().unwrap().contains("authentication expired"));
    assert_eq!(p.results[1].state, "executed");
    assert_eq!(ss_issue(&root, &p).state, IssueState::Open);
    assert_eq!(item(&root)["status"], "needs_review");
    assert!(ss_muted(&root).is_empty(), "an unknown error never mutes");
    let errs = ss_events("scout_auto.unsubscribe_retry_error");
    assert_eq!(errs.len(), 4);
    assert!(errs.iter().all(|e| e["level"] == "error" && e["error"].as_str().unwrap().contains("authentication expired")));
    assert_eq!(unsub_soft::retry_due_unsubscribes_at(&rt, now + 100_000_000_000)["checked"], 0);
    uninstall();
}

#[test]
fn ss_a_muted_sender_is_archived_by_the_host_in_a_training_bucket_too() {
    crate::scout_log::capture_start();
    let m = ss_mock(ss_err(Some(SS_HTTP_400)), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example"), ("i2", "bb", "n@n.example"), ("i3", "cc", "x@n.example")]);
    ss_activate(&root, &b, ActMode::Training);
    // Nothing is muted yet: a Training proposal waits for the owner.
    let waiting = ss_propose(&rt, &root, &b, "i3", "cc");
    assert_eq!(waiting["proposal"]["state"], "pending", "{waiting}");
    // The owner approves the first mail of n@: unsubscribe 400, archived, muted.
    let first = ss_run(&rt, &b, "i1", "r1", true);
    assert_eq!(first["proposal"]["state"], "executed", "{first}");
    assert_eq!(ss_muted(&root).len(), 1);
    let fetches = ss_fetches(&m);
    // The next mail of that sender is archived at once, without the owner and without an unsubscribe attempt.
    let out = ss_propose(&rt, &root, &b, "i2", "bb");
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    assert_eq!(out["proposal"]["approval_origin"], "sender_mute");
    assert_eq!(step_states(&out), vec!["skipped", "executed"]);
    assert_eq!(ss_fetches(&m), fetches);
    let p2 = ss_prop(&root, "i2");
    assert!(p2.held_reason.is_none());
    assert!(read_vec::<UndoEntry>(&root, UNDO_FILE).unwrap().iter().any(|e| e.proposal_id == p2.id));
    assert_eq!(ss_muted(&root)[0].archived_count, 1);
    assert_eq!(ss_events("scout_auto.sender_mute_archived").len(), 1);
    uninstall();
}

#[test]
fn ss_a_muted_sender_is_never_unsubscribed_again_even_when_the_run_is_not_auto_approved() {
    let m = ss_mock(ss_err(None), ss_flag(false));
    install(m.clone());
    // An extra active step (not passive): the mute rule does not auto-run it, but the unsubscribe is still skipped.
    let b = nl_bucket(json!([{"id":"st1","kind":"unsubscribe","label":"Unsubscribe"},{"id":"st2","kind":"archive","label":"Archive"},{"id":"st3","kind":"create_task","label":"Task"}]));
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example"), ("i2", "bb", "n@n.example")]);
    ss_activate(&root, &b, ActMode::Training);
    write_vec(
        &root,
        "muted_senders.json",
        &[MutedSender {
            sender: "n@n.example".into(),
            account: "me@x.com".into(),
            bucket_id: "nl".into(),
            kind: "http_400".into(),
            reason: "x".into(),
            created_at: 1,
            proposal_id: None,
            archived_count: 0,
        }],
    )
    .unwrap();
    // Proposed: stays pending (extra step), nothing ran.
    let pending = ss_propose(&rt, &root, &b, "i2", "bb");
    assert_eq!(pending["proposal"]["state"], "pending", "{pending}");
    assert_eq!(ss_fetches(&m), 0);
    // The owner approves it: archive and task run, the unsubscribe is skipped, not attempted.
    let out = ss_run(&rt, &b, "i1", "r1", true);
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    assert_eq!(step_states(&out), vec!["skipped", "executed", "executed"]);
    assert_eq!(ss_fetches(&m), 0, "the unsubscribe was not attempted");
    let u = ss_unsub_ev(&ss_prop(&root, "i1"));
    assert_eq!((u["outcome"].as_str(), u["muted"].as_bool()), (Some("unavailable"), Some(true)));
    uninstall();
}

#[test]
fn ss_an_automatic_retry_never_sends_an_email_even_when_a_mailto_route_exists() {
    crate::scout_log::capture_start();
    let err = ss_err(Some(SS_HTTP_500));
    let headers: std::sync::Arc<Mutex<bool>> = Default::default();
    let (e2, h2) = (err.clone(), headers.clone());
    let m = MockConnector::new(
        &["other@x.com", "me@x.com"],
        Box::new(move |slug, _| match slug {
            "GMAIL_FETCH_MESSAGE_BY_MESSAGE_ID" => match e2.lock().unwrap().clone() {
                Some(e) => Err(e),
                None if *h2.lock().unwrap() => Ok(
                    json!({"payload":{"headers":[{"name":"List-Unsubscribe","value":"<https://unsub.invalid/u?x=1>, <mailto:bye@n.example?subject=stop>"}]}}),
                ),
                None => Ok(json!({"payload":{"headers":[]}})),
            },
            _ => Ok(json!({})),
        }),
    );
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example"), ("i2", "bb", "o@n.example")]);
    ss_run(&rt, &b, "i1", "r1", false);
    let due = ss_unsub_ev(&ss_prop(&root, "i1"))["next_retry_at"].as_i64().unwrap();
    // The page is down and the mail also advertises a mailto address: the retry must not send.
    ss_set(&err, None);
    *headers.lock().unwrap() = true;
    let r = unsub_soft::retry_due_unsubscribes_at(&rt, due);
    assert_eq!(r["checked"], 1, "{r}");
    assert_eq!(count(&m, "GMAIL_SEND_EMAIL"), 0, "an automatic retry never sends: {:?}", m.slugs());
    let ev = ss_events("scout.unsubscribe.result");
    assert!(ev.iter().any(|e| e["mailto_skipped"] == true), "{ev:?}");
    // The first, owner-approved run keeps today's behaviour: the mailto goes out once.
    let first = ss_run(&rt, &b, "i2", "r2", false);
    assert_eq!(first["proposal"]["state"], "executed", "{first}");
    assert_eq!(count(&m, "GMAIL_SEND_EMAIL"), 1);
    uninstall();
}

#[test]
fn ss_a_soft_unsubscribe_does_not_hold_back_the_later_steps() {
    let m = ss_mock(ss_err(Some(SS_HTTP_400)), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(json!([{"id":"st1","kind":"unsubscribe","label":"Unsubscribe"},{"id":"st3","kind":"create_task","label":"Task"},{"id":"st2","kind":"archive","label":"Archive"}]));
    let (_root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    let out = ss_run(&rt, &b, "i1", "r1", false);
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    assert_eq!(step_states(&out), vec!["skipped", "executed", "executed"], "{out}");
    uninstall();
}

#[test]
fn ss_a_mute_decided_before_the_archive_ran_is_applied_when_a_later_pass_archives() {
    let archive_fails = ss_flag(true);
    let m = ss_mock(ss_err(Some(SS_HTTP_400)), archive_fails.clone());
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    let out = ss_run(&rt, &b, "i1", "r1", false);
    assert_ne!(out["proposal"]["state"], "executed", "{out}");
    assert!(ss_muted(&root).is_empty());
    let u = ss_unsub_ev(&ss_prop(&root, "i1"));
    assert_eq!((u["muted"].as_bool(), u["mute_eligible"].as_bool()), (Some(false), Some(true)));
    // The archive works now; the run continues from the stored results (the unsubscribe result stands).
    archive_fails.store(false, std::sync::atomic::Ordering::SeqCst);
    let id = ss_prop(&root, "i1").id;
    update_proposal(&root, &id, |p| p.state = PropState::Approved).unwrap();
    ss_activate(&root, &b, ActMode::Automatic);
    let fetches = ss_fetches(&m);
    execute(&rt, &id).unwrap();
    let p = ss_prop(&root, "i1");
    assert_eq!(p.state, PropState::Executed, "{:?}", p.results);
    assert_eq!(ss_fetches(&m), fetches, "the stored unsubscribe outcome stands");
    assert_eq!(ss_muted(&root).len(), 1);
    assert_eq!(ss_unsub_ev(&p)["muted"], true);
    uninstall();
}

#[test]
fn ss_the_muted_skip_needs_an_archive_step() {
    let m = ss_mock(ss_err(None), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(UNSUB_ONLY).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    write_vec(
        &root,
        "muted_senders.json",
        &[MutedSender { sender: "n@n.example".into(), account: "me@x.com".into(), bucket_id: "nl".into(), kind: "http_400".into(), reason: "x".into(), created_at: 1, proposal_id: None, archived_count: 0 }],
    )
    .unwrap();
    let out = ss_run(&rt, &b, "i1", "r1", false);
    assert_eq!(out["proposal"]["state"], "executed", "{out}");
    assert_eq!(ss_fetches(&m), 1, "without an archive step the unsubscribe is attempted");
    uninstall();
}

#[test]
fn ss_a_due_retry_that_cannot_run_is_deferred_once_and_a_vanished_bucket_ends_it() {
    crate::scout_log::capture_start();
    let err = ss_err(Some(SS_HTTP_500));
    let m = ss_mock(err.clone(), ss_flag(false));
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(NL_STEPS).unwrap());
    let (root, rt) = ss_world(&b, &[("i1", "aa", "n@n.example")]);
    ss_run(&rt, &b, "i1", "r1", false);
    let due = ss_unsub_ev(&ss_prop(&root, "i1"))["next_retry_at"].as_i64().unwrap();
    ss_activate(&root, &b, ActMode::Automatic);
    set_activation(&root, |a| a.paused = true);
    let f = ss_fetches(&m);
    unsub_soft::retry_due_unsubscribes_at(&rt, due);
    let u = ss_unsub_ev(&ss_prop(&root, "i1"));
    assert_eq!(u["attempt"], 1, "a deferral is not an attempt");
    assert_eq!(u["next_retry_at"].as_i64().unwrap(), due + 6 * 3_600_000);
    // Not due again on the next tick: nothing is looked at, nothing is logged.
    assert_eq!(unsub_soft::retry_due_unsubscribes_at(&rt, due + 60_000)["checked"], 0);
    assert_eq!(ss_events("scout_auto.unsubscribe_retry_skipped").len(), 1);
    assert_eq!(ss_fetches(&m), f);
    // The bucket is deleted: the step ends as unavailable (bucket_gone), nothing muted.
    crate::scout_auto::write_creating(root.join("scout-v6/scout-buckets.json"), json!({"version":2,"buckets":[]}).to_string()).unwrap();
    unsub_soft::retry_due_unsubscribes_at(&rt, due + 7 * 3_600_000);
    let u = ss_unsub_ev(&ss_prop(&root, "i1"));
    assert_eq!((u["outcome"].as_str(), u["kind"].as_str(), u["muted"].as_bool()), (Some("unavailable"), Some("bucket_gone"), Some(false)));
    assert!(ss_muted(&root).is_empty());
    assert_eq!(unsub_soft::retry_due_unsubscribes_at(&rt, due + 100_000_000_000)["checked"], 0);
    uninstall();
}

#[test]
fn ss_a_blocked_skill_heal_is_logged_once_and_does_not_flip_the_proposal_every_pass() {
    crate::scout_log::capture_start();
    let m = skill_mail();
    install(m.clone());
    let b = nl_bucket(serde_json::from_str(SKILL_STEPS).unwrap());
    let (root, rt) = parked(&b);
    update_proposal(&root, "p1", |p| {
        p.state = PropState::Failed;
        p.results = vec![
            StepResult { error: Some(SS_CARRIED.into()), evidence: Some(json!({"thread":"skill-t"})), ..StepResult::new("st1", None, "failed") },
            StepResult::new("st2", Some("c".into()), "executed"),
        ];
    })
    .unwrap();
    set_session(&rt, "skill-t", "done", None);
    set_activation(&root, |a| a.paused = true);
    for _ in 0..3 {
        assert!(reconcile_skill_proposals(&rt).is_empty());
        assert_eq!(ss_prop(&root, "i1").state, PropState::Failed);
    }
    assert_eq!(ss_events("scout_auto.skill_step_reconcile_blocked").len(), 1);
    assert_eq!(ss_prop(&root, "i1").results[0].evidence.as_ref().unwrap()["reconcile_blocked"], "bucket_paused");
    // Resumed: it heals.
    set_activation(&root, |a| a.paused = false);
    assert_eq!(reconcile_skill_proposals(&rt), vec!["p1".to_owned()]);
    assert_eq!(ss_prop(&root, "i1").state, PropState::Executed);
    assert!(ss_prop(&root, "i1").results[0].evidence.as_ref().unwrap().get("reconcile_blocked").is_none());
    uninstall();
}

#[test]
fn ss_the_mail_sync_runs_no_network_retries_but_the_host_timer_does() {
    let (_root, rt, _b, m, _err) = ss_legacy_world();
    let f = ss_fetches(&m);
    let out = unsub_soft::run_periodic(&rt, "sync", false);
    assert_eq!(out["reclassified"], 3, "{out}");
    assert_eq!(ss_fetches(&m), f, "the sync made no network call");
    unsub_soft::run_periodic(&rt, "host_timer", true);
    assert!(ss_fetches(&m) > f, "the timer retries what is due");
    uninstall();
}
