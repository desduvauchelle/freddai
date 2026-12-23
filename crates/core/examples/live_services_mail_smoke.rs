//! Read-only smoke check of the services mail tools against the real provider (no desktop app needed).
//! `FREDDAI_LIVE_MAIL_ACCOUNT=<address> FREDDAI_ROOT=<app data root> cargo run -p freddai-core --example live_services_mail_smoke -- [thread_id message_id]`
//! Uses the macOS Keychain Composio key through the normal connector path. Prints ids, labels, counts and notices only:
//! never bodies, snippets or keys. Search/read only.
use freddai_core::scout_mail::agent_read;
use serde_json::{json, Value};

fn main() {
    let account = std::env::var("FREDDAI_LIVE_MAIL_ACCOUNT").expect("FREDDAI_LIVE_MAIL_ACCOUNT");
    let root = std::path::PathBuf::from(std::env::var("FREDDAI_ROOT").expect("FREDDAI_ROOT"));
    let mut args = std::env::args().skip(1);
    let thread = args.next().unwrap_or_else(|| "1a25fef384f1751e".into());
    let message = args.next().unwrap_or_else(|| "1a26340cb452cf7c".into());
    let run = |label: &str, extra: Value| {
        let mut a = json!({"account": account});
        a.as_object_mut()
            .unwrap()
            .extend(extra.as_object().unwrap().clone());
        match agent_read(&root, &a) {
            Err(e) => println!("LIVE {label}: ERROR {e}"),
            Ok(r) => {
                let rows: Vec<Value> = r["messages"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(|m| json!({"id": m["id"], "thread_id": m["thread_id"], "date": m["date"], "labels": m["labels"], "draft": m["draft"]}))
                    .collect();
                println!(
                    "LIVE {label}: {}",
                    json!({"message_count": r["message_count"], "message_id": r["message_id"], "query_used": r["query_used"],
                        "default_scope_applied": r["default_scope_applied"], "returned": r["returned"],
                        "result_size_estimate": r["result_size_estimate"], "has_more": r["has_more"],
                        "dropped_rows": r["dropped_rows"], "notice": r["notice"], "rows": rows})
                );
            }
        }
    };
    run("thread", json!({"thread_id": thread}));
    run("message", json!({"message_id": message}));
    run("search_default", json!({}));
    run(
        "search_octopus",
        json!({"query": "from:octopusonline.com newer_than:3d"}),
    );
}
