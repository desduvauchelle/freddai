use super::*;
use crate::mcp::{dispatch, Context};
fn ctx(rt: &Runtime, root: &Path) -> Context {
    let c = rt.ensure_commander_at(&root.join("chief")).unwrap();
    Context {
        project: Some(c.id),
        thread: None,
    }
}
#[test]
fn chief_scout_config_and_boundaries() {
    let (root, rt, _) = guard_setup("archive", None);
    let path = root.join("scout-v6/scout-inbox.json");
    let mut inbox = read_file_value(&root, "scout-v6/scout-inbox.json")
        .unwrap()
        .unwrap();
    inbox["sources"]
        .as_array_mut()
        .unwrap()
        .push(json!({"id":"other","kind":"gmail","account":"other@example.org"}));
    write_private_atomic(&path, inbox.to_string().as_bytes()).unwrap();
    let c = ctx(&rt, &root);
    for n in [chief::READ, chief::EDIT, chief::DECIDE] {
        assert!(crate::mcp::tools_for(true).iter().any(|v| v["name"] == n));
        assert!(!crate::mcp::tools_listed_manager(true)
            .iter()
            .any(|v| v["name"] == n));
        assert!(!crate::mcp::tools_for(false).iter().any(|v| v["name"] == n));
    }
    assert!(dispatch(
        &rt,
        chief::READ,
        json!({}),
        &Context {
            project: Some("p".into()),
            thread: None
        }
    )
    .is_err());
    let read = |a| dispatch(&rt, chief::READ, a, &c).unwrap();
    let edit = |a| dispatch(&rt, chief::EDIT, a, &c).unwrap();
    let first = read(json!({}));
    assert_eq!(first["sources"].as_array().unwrap().len(), 2);
    let create = json!({"operation":"create","source_id":"other","patch":{"name":"Bills"},"config_revision":first["config_revision"]});
    let created = edit(create.clone());
    let id = &created["saved"]["id"];
    assert!(id.is_string(), "{created}");
    assert_eq!(edit(create)["ok"], false);
    let rules =
        json!({"match":"any","rules":[{"id":"r","field":"from","op":"contains","value":"news"}]});
    let mut args = json!({"operation":"update","bucket_id":id,"source_id":"s1","patch":{"name":"News","conditions":rules},"config_revision":created["config_revision"]});
    assert_eq!(edit(args.clone())["ok"], false);
    args["source_id"] = json!("other");
    let updated = edit(args);
    assert_eq!(updated["saved"]["name"], "News", "{updated}");
    let detail = read(json!({"bucket_id":id,"source_id":"other"}));
    assert_eq!(detail["buckets"][0]["conditions"], rules);
    assert_eq!(
        read(json!({"source_id":"other","item_id":"i1"}))["ok"],
        false
    );
    assert_eq!(read(json!({"source_id":"s1","bucket_id":id}))["ok"], false);
    let settings = edit(
        json!({"operation":"settings","config_revision":detail["config_revision"],"patch":{"classifierModel":"fixture"}}),
    );
    assert_eq!(
        read(json!({}))["settings"]["classifierModel"],
        "fixture",
        "{settings}"
    );
}
#[test]
fn chief_scout_decisions() {
    for kind in ["draft_reply", "delete", "assignment"] {
        for decision in ["approve", "reject"] {
            let m = guard_mail();
            install(m.clone());
            let (root, rt, b) = guard_setup(
                if kind == "assignment" {
                    "archive"
                } else {
                    kind
                },
                Some(ActMode::Training),
            );
            let c = ctx(&rt, &root);
            {
                patch_item(&root, "i1", |i| {
                    i.insert("ownerBucketId".into(), json!(b.id));
                })
                .unwrap();
            }
            if kind != "assignment" {
                drive(Entry::ProposeInner, &rt, &root, &b, kind).unwrap();
            }
            let list = dispatch(&rt, chief::READ, json!({"pending":true}), &c).unwrap();
            assert_eq!(list["total"], 1, "{list}");
            let d = dispatch(
                &rt,
                chief::READ,
                json!({"source_id":"s1","item_id":"i1"}),
                &c,
            )
            .unwrap();
            assert!(!d.to_string().contains("exec_args"));
            if kind == "draft_reply" {
                assert!(d.to_string().contains("Thanks, got it."), "{d}")
            }
            let r = &d["detail"]["reviews"][0];
            let mut args = json!({"decision":decision,"item_id":"i1","source_id":"s1","bucket_id":b.id,"review":r["review"]});
            if kind != "assignment" {
                args["proposal_id"] = r["proposal_id"].clone()
            }
            let mut wrong = args.clone();
            wrong["source_id"] = json!("other");
            assert!(chief::review(&rt, &wrong).is_err());
            assert!(chief::call(&rt, chief::DECIDE, &args, false).is_err());
            let held = dispatch(&rt, chief::DECIDE, args.clone(), &c).unwrap();
            assert_eq!(held["held"], true, "{held}");
            assert!(mutating(&m).is_empty());
            let done =
                crate::commander::respond(&rt, held["proposal_id"].as_str().unwrap(), true, None)
                    .unwrap();
            assert!(done.error.is_none(), "{:?}", done.error);
            assert_eq!(
                mutating(&m).is_empty(),
                decision == "reject",
                "{kind} {decision} {:?}",
                done.result
            );
            assert!(chief::review(&rt, &args).is_err());
            let remaining = dispatch(&rt, chief::READ, json!({"pending":true}), &c).unwrap();
            assert_eq!(remaining["total"], 0, "{kind} {decision} {remaining}");
            uninstall();
        }
    }
}
