use super::*;

fn tmp() -> PathBuf {
    let d = std::env::temp_dir().join(format!("scout-one-inbox-{}", uuid::Uuid::new_v4().simple()));
    fs::create_dir_all(&d).unwrap();
    d
}
fn item(id: &str, source: &str, owner: Option<&str>, status: &str) -> Value {
    let mut v = json!({"id": id, "sourceId": source, "title": "t", "workspaceId": "", "type": "email", "status": status, "receivedAt": 1,
        "data": {"kind": "email", "account": "x"}});
    if let Some(o) = owner {
        v["ownerBucketId"] = json!(o);
        v["classifier"] = json!({"bucketsRev": "r"});
    }
    v
}
fn inbox(items: Vec<Value>) -> Value {
    json!({"version": 3, "generated": 1, "lastSyncedAt": 1, "unreadable": [],
        "sources": [
            {"id": "svc-a", "kind": "gmail", "account": "a@x.com", "label": "A", "syncState": "live", "paused": false},
            {"id": "svc-b", "kind": "gmail", "account": "B@x.com", "label": "B", "syncState": "live", "paused": false},
            {"id": "svc-c", "kind": "gmail", "account": "c@x.com", "label": "C", "syncState": "live", "paused": false}],
        "workspaces": [], "items": items})
}
fn bucket(id: &str, sources: Value) -> Value {
    json!({"id": id, "name": format!("Bucket {id}"), "code": "BB", "workspaceId": null, "enabled": true, "priority": 1, "trigger": "new_message",
        "sourceIds": sources, "conditions": {"match": "all", "rules": [{"id": "r1", "field": "from", "op": "is", "value": "x"}]},
        "steps": [], "stopIf": [], "followThrough": false})
}
fn put(root: &Path, name: &str, v: &Value) {
    crate::scout_auto::write_creating(root.join(name), v.to_string()).unwrap();
}
fn setup(items: Vec<Value>, buckets: Vec<Value>) -> PathBuf {
    let root = tmp();
    put(&root, "scout-v6/scout-inbox.json", &inbox(items));
    put(
        &root,
        "scout-v6/scout-buckets.json",
        &json!({"version": 2, "buckets": buckets, "rulesLearned": [], "settings": {}}),
    );
    root
}
fn rev(b: &Value) -> String {
    revision_hash(&serde_json::from_value::<Bucket>(b.clone()).unwrap())
}
fn activation(b: &Value, accounts: Value) -> Value {
    json!({"bucket_id": b["id"], "revision": rev(b), "mode": "training", "enforcement": "enforced", "paused": false, "activated_at": 1,
        "warnings": [], "account": null, "project": null, "source_accounts": accounts})
}
fn proposal(id: &str, b: &Value, item_id: &str, state: &str) -> Value {
    json!({"id": id, "request_id": format!("r-{id}"), "issue_id": format!("i-{id}"), "bucket_id": b["id"], "bucket_revision": rev(b), "item_id": item_id,
        "evidence": [], "actions": [], "stop_reason": null, "state": state, "created_at": 1, "decided_at": null, "approved_revision": null,
        "run_thread": null, "results": []})
}
fn issue(
    id: &str,
    b: &Value,
    item_id: &str,
    source: &str,
    state: &str,
    prop: Option<&str>,
) -> Value {
    json!({"id": format!("i-{id}"), "bucket_id": b["id"], "item_id": item_id, "source_id": source, "external_id": "e", "source_version": "v",
        "state": state, "occurrences": 1, "first_seen": 1, "last_seen": 1, "snoozed_until": null, "proposal_id": prop, "note": null})
}
fn read(root: &Path, name: &str) -> Value {
    serde_json::from_str(&fs::read_to_string(root.join(name)).unwrap()).unwrap()
}

#[test]
fn write_of_a_multi_account_bucket_is_rejected_with_the_field_path() {
    let doc = json!({"version": 2, "buckets": [
        bucket("b0", json!(["svc-a"])), bucket("b1", json!(["svc-b"])), bucket("b2", json!(["svc-c"])),
        bucket("b3", json!(["svc-a", "svc-b", "svc-c"]))]});
    let e = validate_buckets_doc(&doc, None, None).unwrap_err();
    assert_eq!(
        e,
        "buckets[3].sourceIds: a bucket belongs to exactly one inbox (got 3)"
    );
    // Through the same entry point the desktop/phone/satellite writes use.
    let root = setup(vec![], vec![]);
    let e = validate_buckets_write(&root, &doc.to_string()).unwrap_err();
    assert_eq!(
        e,
        "buckets[3].sourceIds: a bucket belongs to exactly one inbox (got 3)"
    );
    let ok = json!({"version": 2, "buckets": [bucket("b0", json!(["svc-a"]))]});
    validate_buckets_write(&root, &ok.to_string()).unwrap();
}

#[test]
fn enabled_bucket_with_no_inbox_is_rejected_but_a_suggestion_may_be_unbound() {
    let doc = json!({"buckets": [bucket("b0", json!([]))]});
    let e = validate_buckets_doc(&doc, None, None).unwrap_err();
    assert_eq!(
        e,
        "buckets[0].sourceIds: an enabled bucket belongs to exactly one inbox (got 0)"
    );
    let mut sug = bucket("s", json!([]));
    sug["enabled"] = json!(false);
    sug["suggested"] = json!(true);
    let mut off = bucket("o", json!([]));
    off["enabled"] = json!(false);
    validate_buckets_doc(&json!({"buckets": [sug, off]}), None, None).unwrap();
}

#[test]
fn an_unknown_inbox_is_refused_only_when_the_bucket_sources_are_new_or_changed() {
    let known: HashSet<String> = ["svc-a".to_owned()].into();
    let prev = json!({"buckets": [bucket("old", json!(["svc-gone"]))]});
    let same = json!({"buckets": [bucket("old", json!(["svc-gone"]))]});
    validate_buckets_doc(&same, Some(&prev), Some(&known)).unwrap();
    let moved = json!({"buckets": [bucket("old", json!(["svc-other"]))]});
    let e = validate_buckets_doc(&moved, Some(&prev), Some(&known)).unwrap_err();
    assert!(
        e.starts_with("buckets[0].sourceIds[0]: \"svc-other\""),
        "{e}"
    );
}

#[test]
fn migration_narrows_to_the_inbox_with_most_items_is_idempotent_and_backs_up() {
    let b = bucket("m", json!(["svc-a", "svc-b", "svc-c"]));
    let mut items = vec![item("a1", "svc-a", Some("m"), "new")];
    for n in 0..3 {
        items.push(item(&format!("b{n}"), "svc-b", Some("m"), "new"));
    }
    items.push(item("c1", "svc-c", Some("m"), "handled"));
    let tie = bucket("t", json!(["svc-c", "svc-a"]));
    let root = setup(items, vec![b.clone(), tie]);
    let before = fs::read_to_string(root.join("scout-v6/scout-buckets.json")).unwrap();
    let r = migrate_one_inbox(&root).unwrap().expect("something to do");
    assert_eq!(r.narrowed.len(), 2);
    let n = &r.narrowed[0];
    assert_eq!(
        (n.kept_source.as_str(), n.kept_account.as_str()),
        ("svc-b", "b@x.com")
    );
    assert_eq!(n.dropped_sources, vec!["svc-a", "svc-c"]);
    assert_eq!(
        r.narrowed[1].kept_source, "svc-c",
        "a tie keeps the first listed inbox"
    );
    let file = read(&root, "scout-v6/scout-buckets.json");
    assert_eq!(file["buckets"][0]["sourceIds"], json!(["svc-b"]));
    assert_eq!(file["buckets"][1]["sourceIds"], json!(["svc-c"]));
    assert_eq!(file["version"], 2);
    // The other inboxes' mail, finished or not, is detached.
    let inb = read(&root, "scout-v6/scout-inbox.json");
    let owner = |id: &str| {
        inb["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["id"] == id)
            .unwrap()["ownerBucketId"]
            .clone()
    };
    assert_eq!(owner("a1"), Value::Null);
    assert_eq!(owner("c1"), Value::Null);
    assert_eq!(owner("b0"), json!("m"));
    // Backup holds the pre-migration file byte for byte.
    let dir = r.backup.clone().unwrap();
    assert_eq!(
        fs::read_to_string(dir.join("scout-buckets.json")).unwrap(),
        before
    );
    // Second run: nothing to do, no second backup.
    assert!(migrate_one_inbox(&root).unwrap().is_none());
    assert_eq!(
        fs::read_dir(root.join("scout-v6/backups")).unwrap().count(),
        1
    );
}

#[test]
fn cleanup_releases_finished_foreign_items_strips_foreign_examples_and_stales_open_work() {
    let mut b = bucket("k", json!(["svc-a"]));
    b["examples"] = json!({"positive": ["a1", "b1", "gmail:b@x.com:zz", "gmail:a@x.com:zz"], "negative": ["b2", "a2"],
        "archived": [{"messageId": "m1", "account": "a@x.com"}, {"messageId": "m2", "account": "B@x.com"}, {"messageId": "m3"}]});
    let items = vec![
        item("a1", "svc-a", Some("k"), "new"),
        item("a2", "svc-a", None, "new"),
        item("b1", "svc-b", Some("k"), "handled"),
        item("b2", "svc-b", Some("k"), "done"),
        item("b3", "svc-b", Some("k"), "new"),
    ];
    let root = setup(items, vec![b.clone()]);
    put(
        &root,
        "scout-v6/scout-automation/activations.json",
        &json!([activation(&b, json!(["a@x.com", "b@x.com", "c@x.com"]))]),
    );
    put(
        &root,
        "scout-v6/scout-automation/proposals.json",
        &json!([
            proposal("pa", &b, "a1", "pending"),
            proposal("pb", &b, "b3", "pending"),
            proposal("pe", &b, "b1", "executed")
        ]),
    );
    put(
        &root,
        "scout-v6/scout-automation/issues.json",
        &json!([
            issue("pa", &b, "a1", "svc-a", "proposed", Some("pa")),
            issue("pb", &b, "b3", "svc-b", "proposed", Some("pb")),
            issue("pe", &b, "b1", "svc-b", "handled", Some("pe")),
            issue("open", &b, "b3", "svc-b", "open", None)
        ]),
    );
    migrate_one_inbox(&root).unwrap().unwrap();
    let inb = read(&root, "scout-v6/scout-inbox.json");
    let get = |id: &str| {
        inb["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|i| i["id"] == id)
            .unwrap()
            .clone()
    };
    // Finished item of another account: owner gone, status kept. Own item keeps the bucket.
    assert!(get("b1").get("ownerBucketId").is_none());
    assert_eq!(get("b1")["status"], "handled");
    assert!(get("b2").get("ownerBucketId").is_none());
    assert_eq!(get("b2")["status"], "done");
    assert!(get("b3").get("ownerBucketId").is_none());
    assert_eq!(get("a1")["ownerBucketId"], "k");
    // Examples.
    let bk = &read(&root, "scout-v6/scout-buckets.json")["buckets"][0];
    assert_eq!(
        bk["examples"]["positive"],
        json!(["a1", "gmail:a@x.com:zz"])
    );
    assert_eq!(bk["examples"]["negative"], json!(["a2"]));
    assert_eq!(
        bk["examples"]["archived"],
        json!([{"messageId": "m1", "account": "a@x.com"}, {"messageId": "m3"}])
    );
    // Open work of the other account is stale; own work and history are untouched.
    let props = read(&root, "scout-v6/scout-automation/proposals.json");
    let st = |id: &str| {
        props
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == id)
            .unwrap()["state"]
            .clone()
    };
    assert_eq!(
        (st("pa"), st("pb"), st("pe")),
        (json!("pending"), json!("stale"), json!("executed"))
    );
    let iss = read(&root, "scout-v6/scout-automation/issues.json");
    let ist = |id: &str| {
        iss.as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == id)
            .unwrap()["state"]
            .clone()
    };
    assert_eq!(
        (ist("i-pa"), ist("i-pb"), ist("i-pe"), ist("i-open")),
        (
            json!("proposed"),
            json!("stale"),
            json!("handled"),
            json!("stale")
        )
    );
    // The activation's snapshot is the bucket's one account, and its revision (so every approval) is the same as before.
    let acts = read(&root, "scout-v6/scout-automation/activations.json");
    assert_eq!(acts[0]["source_accounts"], json!(["a@x.com"]));
    assert_eq!(acts[0]["revision"], json!(rev(&b)));
    assert_eq!(
        rev(&b),
        rev(bk),
        "examples and the activation snapshot are outside the revision hash"
    );
    assert_eq!(
        props
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["id"] == "pa")
            .unwrap()["bucket_revision"],
        json!(rev(&b))
    );
}

#[test]
fn narrowing_keeps_the_approval_of_the_kept_inboxs_pending_proposal() {
    let b = bucket("n", json!(["svc-a", "svc-b"]));
    let root = setup(
        vec![
            item("a1", "svc-a", Some("n"), "new"),
            item("a2", "svc-a", Some("n"), "new"),
        ],
        vec![b.clone()],
    );
    put(
        &root,
        "scout-v6/scout-automation/activations.json",
        &json!([activation(&b, json!(["a@x.com", "b@x.com"]))]),
    );
    put(
        &root,
        "scout-v6/scout-automation/proposals.json",
        &json!([proposal("p", &b, "a1", "pending")]),
    );
    put(
        &root,
        "scout-v6/scout-automation/issues.json",
        &json!([issue("p", &b, "a1", "svc-a", "proposed", Some("p"))]),
    );
    let r = migrate_one_inbox(&root).unwrap().unwrap();
    assert_eq!(r.narrowed[0].kept_source, "svc-a");
    let nb = read(&root, "scout-v6/scout-buckets.json")["buckets"][0].clone();
    let props = read(&root, "scout-v6/scout-automation/proposals.json");
    assert_eq!(props[0]["state"], "pending");
    assert_eq!(
        props[0]["bucket_revision"],
        json!(rev(&nb)),
        "narrowing only removes scope, so the pending proposal follows the new revision"
    );
    // mark_stale compares with the current revision: nothing goes stale.
    mark_stale(&root, None, "").unwrap();
    assert_eq!(
        read(&root, "scout-v6/scout-automation/proposals.json")[0]["state"],
        "pending"
    );
}

#[test]
fn a_bucket_with_several_inboxes_matches_nothing_and_is_logged() {
    let b = bucket("m", json!(["svc-a", "svc-b"]));
    let mut it = item("x", "svc-a", None, "new");
    it["from"] = json!({"email": "x"});
    assert!(crate::scout_match::matching_buckets(&it, &[b.clone()], &[]).is_empty());
    assert!(!crate::scout_match::bucket_covers_source(
        &["svc-a", "svc-b"],
        "svc-a"
    ));
    assert!(multi_source_blocked("test", "m", &["svc-a", "svc-b"]));
    assert!(!multi_source_blocked("test", "m", &["svc-a"]));
    // The classifier candidates drop it too.
    let one = bucket("o", json!(["svc-a"]));
    assert!(crate::scout_match::bucket_covers_source(
        &["svc-a"],
        "svc-a"
    ));
    let _ = one;
}

#[test]
fn suggestions_name_one_inbox_and_cannot_mix_accounts() {
    let inb = inbox(vec![
        item("a1", "svc-a", None, "new"),
        item("a2", "svc-a", None, "new"),
        item("b1", "svc-b", None, "new"),
    ]);
    let sug = |extra: Value, ids: Value| {
        let mut s = json!({"name": "N", "code": "NN", "summary": "s", "why": "w", "conditions": [], "steps": [], "matchedItemIds": ids});
        for (k, v) in extra.as_object().unwrap() {
            s[k] = v.clone();
        }
        json!([s])
    };
    let strict = |_: &str| true;
    let v = |s: &Value| validate_suggested(s, &inb["items"], &inb["sources"], &strict);
    v(&sug(json!({"account": "svc-a"}), json!(["a1", "a2"]))).unwrap();
    v(&sug(json!({"account": "A@x.com"}), json!(["a1"]))).unwrap();
    let e = v(&sug(json!({}), json!(["a1"]))).unwrap_err();
    assert!(
        e.starts_with("suggestedBuckets[0].account: required"),
        "{e}"
    );
    let e = v(&sug(json!({"account": "svc-a"}), json!(["a1", "b1"]))).unwrap_err();
    assert_eq!(
        e,
        "suggestedBuckets[0].matchedItemIds[1]: \"b1\" is from another inbox than suggestedBuckets[0].account; a suggestion covers one inbox only"
    );
    let e = v(&sug(json!({"account": "nobody@x.com"}), json!([]))).unwrap_err();
    assert!(e.contains("is not an inbox"), "{e}");
    // A stored suggestion without an account (older builds) still validates in the whole-file check.
    validate_suggested(
        &sug(json!({}), json!(["a1", "b1"])),
        &inb["items"],
        &inb["sources"],
        &|_| false,
    )
    .unwrap();
}

/// Proof run on a COPY of real data: `SCOUT_PROOF_ROOT=/tmp/scout-v6-proof cargo test -p freddai-core proof_on_a_copy -- --ignored --nocapture`.
/// Prints, per bucket, its account and how many owned items / examples / open proposals / issues belong to another account (counts only).
#[test]
#[ignore]
fn proof_on_a_copy_of_real_data() {
    let root = PathBuf::from(std::env::var("SCOUT_PROOF_ROOT").expect("SCOUT_PROOF_ROOT"));
    assert!(
        root.starts_with("/tmp"),
        "never run this against the live store"
    );
    let audit = |label: &str| {
        let inb = read(&root, "scout-v6/scout-inbox.json");
        let lk = lookup_from(&inb);
        let bk = read(&root, "scout-v6/scout-buckets.json");
        let props: Vec<Value> = read(&root, "scout-v6/scout-automation/proposals.json")
            .as_array()
            .cloned()
            .unwrap_or_default();
        let issues: Vec<Value> = read(&root, "scout-v6/scout-automation/issues.json")
            .as_array()
            .cloned()
            .unwrap_or_default();
        let acts: Vec<Value> = read(&root, "scout-v6/scout-automation/activations.json")
            .as_array()
            .cloned()
            .unwrap_or_default();
        println!("== {label}\nbucket | account | sources | foreign owned items | foreign examples | open foreign proposals | open foreign issues | activation accounts");
        let (mut t_items, mut t_ex, mut t_p, mut t_i) = (0, 0, 0, 0);
        for b in bk["buckets"].as_array().unwrap() {
            let id = b["id"].as_str().unwrap();
            let ids = source_ids_of(b);
            let sid = ids.first().cloned().unwrap_or_default();
            let acct = lk.account.get(&sid).cloned().unwrap_or_default();
            let foreign_items = inb["items"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|i| {
                    i["ownerBucketId"].as_str() == Some(id)
                        && i["sourceId"].as_str() != Some(sid.as_str())
                })
                .count();
            let mut fx = 0;
            if ids.is_empty() {
                // Unbound: foreign = every example outside the inbox that holds most of them.
                let mut c: HashMap<String, usize> = HashMap::new();
                for k in ["positive", "negative"] {
                    for e in b["examples"][k].as_array().into_iter().flatten() {
                        if let Some(s) = lk.item_source.get(e.as_str().unwrap_or("")) {
                            *c.entry(s.clone()).or_default() += 1;
                        }
                    }
                }
                let tot: usize = c.values().sum();
                fx = tot - c.values().copied().max().unwrap_or(0);
            }
            for k in ["positive", "negative"] {
                if ids.is_empty() {
                    break;
                }
                for e in b["examples"][k].as_array().into_iter().flatten() {
                    if let Some(s) = lk.item_source.get(e.as_str().unwrap_or("")) {
                        if *s != sid {
                            fx += 1;
                        }
                    }
                }
            }
            for e in b["examples"]["archived"].as_array().into_iter().flatten() {
                if e["account"]
                    .as_str()
                    .is_some_and(|a| !a.is_empty() && !a.eq_ignore_ascii_case(&acct))
                {
                    fx += 1;
                }
            }
            let fp = props
                .iter()
                .filter(|p| {
                    p["bucket_id"] == id
                        && matches!(p["state"].as_str(), Some("pending" | "approved"))
                        && lk
                            .item_source
                            .get(p["item_id"].as_str().unwrap_or(""))
                            .is_some_and(|s| *s != sid)
                })
                .count();
            let fi = issues
                .iter()
                .filter(|i| {
                    i["bucket_id"] == id
                        && matches!(
                            i["state"].as_str(),
                            Some("open" | "proposed" | "approved" | "snoozed")
                        )
                        && i["source_id"].as_str().is_some_and(|s| s != sid)
                })
                .count();
            let act = acts
                .iter()
                .find(|a| a["bucket_id"] == id)
                .map(|a| a["source_accounts"].to_string())
                .unwrap_or_else(|| "-".into());
            println!(
                "{} {} | {} | {} | {} | {} | {} | {} | {}",
                &id[..id.len().min(12)],
                b["name"].as_str().unwrap_or(""),
                if acct.is_empty() {
                    "(unbound)".into()
                } else {
                    acct
                },
                ids.len(),
                foreign_items,
                fx,
                fp,
                fi,
                act
            );
            t_items += foreign_items;
            t_ex += fx;
            t_p += fp;
            t_i += fi;
        }
        let mut t_s = 0;
        for sg in inb["suggestedBuckets"].as_array().into_iter().flatten() {
            let acct = sg["account"].as_str().unwrap_or("");
            let sid = lk
                .account
                .iter()
                .find(|(i, a)| i.as_str() == acct || a.eq_ignore_ascii_case(acct))
                .map(|(i, _)| i.clone());
            let foreign = sg["matchedItemIds"]
                .as_array()
                .into_iter()
                .flatten()
                .filter(|m| {
                    sid.as_ref()
                        .is_none_or(|s| lk.item_source.get(m.as_str().unwrap_or("")) != Some(s))
                })
                .count();
            println!(
                "suggestion {} | account={} | matched items from another inbox: {foreign}",
                sg["name"],
                if acct.is_empty() { "(none)" } else { acct }
            );
            t_s += foreign;
        }
        t_i += t_s;
        println!(
            "TOTAL foreign: items={t_items} examples={t_ex} open proposals={t_p} open issues={t_i}"
        );
        (t_items, t_ex, t_p, t_i)
    };
    audit("BEFORE");
    let r = migrate_one_inbox(&root).unwrap();
    println!("report: {r:?}");
    let after = audit("AFTER");
    assert_eq!(after, (0, 0, 0, 0));
    assert!(
        migrate_one_inbox(&root).unwrap().is_none(),
        "second run is a no-op"
    );
}

// ------------------------------------------------ null / absent `examples` must never be turned into `{positive: null, ...}`

#[test]
fn strip_foreign_examples_leaves_null_and_absent_examples_untouched() {
    let mut with_null = bucket("n", json!(["svc-a"]));
    with_null["examples"] = Value::Null;
    let absent = bucket("x", json!(["svc-a"]));
    // Unbound bucket (no inbox) takes the other path, `keep_majority_inbox`.
    let mut unbound_null = bucket("u", json!([]));
    unbound_null["examples"] = Value::Null;
    let unbound_absent = bucket("v", json!([]));
    let mut doc = json!({"version": 2, "buckets": [with_null, absent, unbound_null, unbound_absent], "rulesLearned": []});
    let before = doc.clone();
    let removed = strip_foreign_examples(&mut doc, &inbox(vec![]));
    assert_eq!(removed, 0);
    assert_eq!(doc, before, "nothing inserted, nothing changed");
    assert!(doc["buckets"][0]["examples"].is_null());
    assert!(doc["buckets"][1].get("examples").is_none());
    assert!(doc["buckets"][2]["examples"].is_null());
    assert!(doc["buckets"][3].get("examples").is_none());
}

#[test]
fn strip_foreign_examples_handles_already_damaged_null_lists_without_panic_or_change() {
    let mut b = bucket("d", json!(["svc-a"]));
    b["examples"] = json!({"positive": null, "negative": null, "archived": null});
    let mut doc = json!({"version": 2, "buckets": [b], "rulesLearned": []});
    let before = doc.clone();
    assert_eq!(strip_foreign_examples(&mut doc, &inbox(vec![])), 0);
    assert_eq!(doc, before);
}

#[test]
fn repair_null_examples_restores_pre_damage_form_and_leaves_real_data_alone() {
    let mut all_null = bucket("a", json!(["svc-a"]));
    all_null["examples"] = json!({"positive": null, "negative": null, "archived": null});
    let mut no_archived_key = bucket("b", json!(["svc-a"]));
    no_archived_key["examples"] = json!({"positive": null, "negative": null});
    let mut has_archived = bucket("c", json!(["svc-a"]));
    has_archived["examples"] = json!({"positive": null, "negative": null, "archived": [{"messageId": "m1"}]});
    let mut one_null = bucket("d", json!(["svc-a"]));
    one_null["examples"] = json!({"positive": ["a1"], "negative": null, "archived": null});
    let mut good = bucket("e", json!(["svc-a"]));
    good["examples"] = json!({"positive": ["a1"], "negative": [], "archived": []});
    let mut real_null = bucket("f", json!(["svc-a"]));
    real_null["examples"] = Value::Null;
    let mut doc = json!({"version": 2, "buckets": [all_null, no_archived_key, has_archived, one_null, good.clone(), real_null, bucket("g", json!([]))], "rulesLearned": []});
    assert_eq!(repair_null_examples(&mut doc), 4);
    assert!(doc["buckets"][0]["examples"].is_null());
    assert!(doc["buckets"][1]["examples"].is_null());
    assert_eq!(doc["buckets"][2]["examples"], json!({"positive": [], "negative": [], "archived": [{"messageId": "m1"}]}));
    assert_eq!(doc["buckets"][3]["examples"], json!({"positive": ["a1"], "negative": []}));
    assert_eq!(doc["buckets"][4], good);
    assert!(doc["buckets"][5]["examples"].is_null());
    assert!(doc["buckets"][6].get("examples").is_none());
    assert_eq!(repair_null_examples(&mut doc), 0, "idempotent");
}

#[test]
fn enforce_repairs_null_examples_only_when_it_writes_anyway() {
    // Damaged bucket plus a foreign example: the pass writes, and the repair rides along.
    let mut dmg = bucket("dmg", json!(["svc-a"]));
    dmg["examples"] = json!({"positive": null, "negative": null, "archived": null});
    let mut foreign = bucket("fx", json!(["svc-a"]));
    foreign["examples"] = json!({"positive": ["b1"], "negative": []});
    let root = setup(vec![item("b1", "svc-b", None, "new")], vec![dmg.clone(), foreign]);
    enforce(&root).unwrap();
    let doc = read(&root, "scout-v6/scout-buckets.json");
    assert!(doc["buckets"][0]["examples"].is_null(), "repaired in the write that happened");
    assert_eq!(doc["buckets"][1]["examples"], json!({"positive": [], "negative": []}));

    // Damaged bucket alone: nothing else to write, so the file is not rewritten just for the repair.
    let root = setup(vec![], vec![dmg]);
    let path = root.join("scout-v6/scout-buckets.json");
    let before = fs::read_to_string(&path).unwrap();
    enforce(&root).unwrap();
    assert_eq!(fs::read_to_string(&path).unwrap(), before);
}
