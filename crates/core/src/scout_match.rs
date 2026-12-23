//! Deterministic Scout bucket matching, a port of `matchBucket` / `evalCondition` / `triggerFits` /
//! `ownerFor` in `packages/app/src/desktop/scout/model.ts`. It works on the same JSON the UI reads
//! (`scout-v6/scout-buckets.json` buckets, `scout-v6/scout-inbox.json` items and sources), so the two matchers can share
//! test vectors (`tests/fixtures/scout_match_vectors.json`): change one, change both.
//!
//! No LLM and no I/O. `skillCheck`, `description` and examples are never consulted: a bucket with no
//! code conditions matches nothing (the triage agent routes those).
use serde_json::Value;

/// Same normalisation as the TS `lc`: lower-case, curly single quotes to `'`.
fn lc(s: &str) -> String {
    s.to_lowercase().replace(['\u{2018}', '\u{2019}'], "'")
}
fn s<'a>(v: &'a Value, k: &str) -> Option<&'a str> {
    v[k].as_str()
}
fn nonempty_lc(parts: Vec<Option<&str>>) -> Vec<String> {
    parts
        .into_iter()
        .flatten()
        .filter(|x| !x.is_empty())
        .map(lc)
        .collect()
}
fn messages_of(item: &Value) -> Vec<&Value> {
    let d = &item["data"];
    let key = match d["kind"].as_str() {
        Some("email") => "thread",
        Some("slack") => "replies",
        _ => return vec![],
    };
    d[key]
        .as_array()
        .map(|a| a.iter().collect())
        .unwrap_or_default()
}
fn body_text(item: &Value) -> String {
    let d = &item["data"];
    let mut parts: Vec<&str> = vec![
        s(item, "title").unwrap_or(""),
        s(item, "preview").unwrap_or(""),
    ];
    parts.extend(messages_of(item).iter().map(|m| s(m, "body").unwrap_or("")));
    let extra = match d["kind"].as_str() {
        Some("slack") => "text",
        Some("code") => "report",
        Some("event") => "description",
        Some("meeting") => "summary",
        Some("note") => "body",
        Some("notification") => "body",
        Some("todo") => "description",
        _ => "",
    };
    if !extra.is_empty() {
        parts.push(s(d, extra).unwrap_or(""));
    }
    lc(&parts.join("\n"))
}
fn attachments_of(item: &Value) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for m in messages_of(item) {
        out.extend(
            m["attachments"]
                .as_array()
                .into_iter()
                .flatten()
                .map(|a| lc(s(a, "name").unwrap_or(""))),
        );
    }
    out.extend(
        item["draft"]["attachments"]
            .as_array()
            .into_iter()
            .flatten()
            .map(|a| lc(s(a, "name").unwrap_or(""))),
    );
    out
}

fn field_values(field: &str, item: &Value, sources: &[Value]) -> Vec<String> {
    let src = sources
        .iter()
        .find(|x| s(x, "id").is_some() && s(x, "id") == s(item, "sourceId"));
    let from = &item["from"];
    let has_from = from.is_object();
    let is_email = item["data"]["kind"] == "email";
    match field {
        "from" => nonempty_lc(vec![s(from, "email"), s(from, "name")]),
        "sender" => {
            let full = has_from.then(|| {
                format!(
                    "{} <{}>",
                    s(from, "name").unwrap_or("undefined"),
                    s(from, "email").unwrap_or("")
                )
            });
            let mut v = nonempty_lc(vec![s(from, "email"), s(from, "name"), s(from, "company")]);
            v.extend(full.filter(|x| !x.is_empty()).map(|x| lc(&x)));
            v
        }
        "to" => {
            let mut v = nonempty_lc(vec![
                src.and_then(|x| s(x, "account")),
                if is_email {
                    s(&item["data"], "account")
                } else {
                    None
                },
            ]);
            if is_email {
                if let Some(first) = item["data"]["thread"].as_array().and_then(|a| a.first()) {
                    v.extend(
                        first["to"]
                            .as_array()
                            .into_iter()
                            .flatten()
                            .filter_map(Value::as_str)
                            .filter(|x| !x.is_empty())
                            .map(lc),
                    );
                }
            }
            v
        }
        "subject_body" => vec![body_text(item)],
        "source" => {
            let nick = src.and_then(|x| s(x, "nickname")).map(str::trim);
            nonempty_lc(vec![
                s(item, "sourceId"),
                src.and_then(|x| s(x, "label")),
                nick,
                src.and_then(|x| s(x, "account")),
            ])
        }
        "attachment" => attachments_of(item),
        _ => vec![],
    }
}

/// One rule against one item. Unknown fields or ops never match (the TS switch would return `undefined`).
pub fn eval_condition(rule: &Value, item: &Value, sources: &[Value]) -> bool {
    let field = s(rule, "field").unwrap_or("");
    let op = s(rule, "op").unwrap_or("");
    let vals = field_values(field, item, sources);
    let v = lc(s(rule, "value").unwrap_or("")).trim().to_owned();
    let list: Vec<String> = v
        .split(',')
        .map(|x| x.trim().to_owned())
        .filter(|x| !x.is_empty())
        .collect();
    if field == "attachment" && (op == "is" || op == "is_not") {
        let has = !vals.is_empty();
        let want = !["no", "none", "false"].contains(&v.as_str());
        return (op == "is") == (has == want);
    }
    let is = vals.contains(&v);
    let contains = vals.iter().any(|x| x.contains(&v));
    let mentions = vals
        .iter()
        .any(|x| list.iter().any(|l| x.contains(l.as_str())));
    let is_in = vals
        .iter()
        .any(|x| list.iter().any(|l| x == l || x.ends_with(l.as_str())));
    match op {
        "is" => is,
        "is_not" => !is,
        "is_in" => is_in,
        "contains" => contains,
        "doesnt_contain" => !contains,
        "mentions" => mentions,
        "doesnt_mention" => !mentions,
        _ => false,
    }
}

pub fn trigger_fits(bucket: &Value, item: &Value) -> bool {
    let ty = s(item, "type").unwrap_or("");
    match s(bucket, "trigger").unwrap_or("") {
        "any" => true,
        "call_ends" => ty == "meeting",
        "invite_arrives" => {
            ty == "event"
                || (ty == "email"
                    && s(item, "title")
                        .unwrap_or("")
                        .to_lowercase()
                        .contains("invite"))
        }
        "new_message" => ty != "event" && ty != "meeting",
        _ => false,
    }
}

/// THE source-scope rule: a bucket's rules apply ONLY to mail from an inbox listed in its `sourceIds`. The one predicate behind
/// ownership (`match_bucket`, `matching_buckets`, the classifier candidate set, `alsoFits`), release and every acting path
/// (propose, run, execute, notes, backfill, activate). An unbound bucket (empty list) covers nothing, and an item with no source
/// is covered by no bucket. TS twin: `bucketCoversSource` in model.ts.
pub fn bucket_covers_source<S: AsRef<str>>(source_ids: &[S], source_id: &str) -> bool {
    // A bucket belongs to exactly one inbox: a list with several is invalid and covers nothing (callers log it with `multi_source_blocked`).
    source_ids.len() == 1 && !source_id.is_empty() && source_ids.iter().any(|x| x.as_ref() == source_id)
}

/// Guard (see `scout_auto::one_inbox`): true, with a named error event, when the bucket JSON lists more than one source.
pub fn multi_source_value(site: &str, bucket: &Value) -> bool {
    let ids: Vec<&str> = bucket["sourceIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    crate::scout_auto::one_inbox::multi_source_blocked(site, s(bucket, "id").unwrap_or(""), &ids)
}

/// Would `bucket` catch `item`? (`matchBucket(...).matches` with the skill double-check assumed true.)
pub fn match_bucket(bucket: &Value, item: &Value, sources: &[Value]) -> bool {
    if !trigger_fits(bucket, item) {
        return false;
    }
    let ids: Vec<&str> = bucket["sourceIds"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    if !bucket_covers_source(&ids, s(item, "sourceId").unwrap_or("")) {
        return false;
    }
    let rules = bucket["conditions"]["rules"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or(&[]);
    if rules.is_empty() {
        return false;
    }
    if s(&bucket["conditions"], "match") == Some("all") {
        rules.iter().all(|r| eval_condition(r, item, sources))
    } else {
        rules.iter().any(|r| eval_condition(r, item, sources))
    }
}

/// Ids of every enabled, accepted (not `suggested`) bucket that matches, lowest priority number first
/// (stable: file order breaks ties, like the TS `sort`). The first is the owner.
pub fn matching_buckets(item: &Value, buckets: &[Value], sources: &[Value]) -> Vec<String> {
    let mut live: Vec<&Value> = buckets
        .iter()
        .filter(|b| b["enabled"] == true && b["suggested"] != true)
        .filter(|b| !multi_source_value("match", b))
        .collect();
    live.sort_by(|a, b| {
        a["priority"]
            .as_f64()
            .unwrap_or(0.0)
            .partial_cmp(&b["priority"].as_f64().unwrap_or(0.0))
            .unwrap_or(std::cmp::Ordering::Equal)
    });
    live.into_iter()
        .filter(|b| !user_excluded(b, item))
        .filter(|b| match_bucket(b, item, sources))
        .filter_map(|b| s(b, "id").map(str::to_owned))
        .collect()
}
/// True when the user took this email out of `bucket` (its id is in the bucket's `examples.negative`). That exclusion is durable:
/// no rule, classifier or suggestion may put the email back; only an explicit "Add to bucket" (which moves it to positive) clears it.
pub fn user_excluded(bucket: &Value, item: &Value) -> bool {
    let Some(id) = item["id"].as_str() else {
        return false;
    };
    bucket["examples"]["negative"]
        .as_array()
        .is_some_and(|l| l.iter().any(|x| x.as_str() == Some(id)))
}
/// `ownerFor`: the first matching bucket id.
pub fn owner_for(item: &Value, buckets: &[Value], sources: &[Value]) -> Option<String> {
    matching_buckets(item, buckets, sources).into_iter().next()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn bucket_covers_source_is_strict_empty_matches_nothing() {
        assert!(!bucket_covers_source::<&str>(&[], "A"));
        assert!(!bucket_covers_source::<&str>(&[], ""));
        assert!(bucket_covers_source(&["B"], "B"));
        // A bucket belongs to exactly one inbox: a list of several covers nothing.
        assert!(!bucket_covers_source(&["A", "B"], "B"));
        assert!(!bucket_covers_source(&["A"], "B"));
        assert!(!bucket_covers_source(&["A"], ""));
    }

    #[test]
    fn a_bucket_the_user_removed_the_email_from_never_matches_it_again() {
        let mut b = json!({"id": "b1", "name": "B", "enabled": true, "suggested": false, "priority": 1, "trigger": "any", "sourceIds": ["s"], "conditions": {"match": "all", "rules": [{"field": "from", "op": "contains", "value": "a@b.com"}]}, "steps": []});
        let item = json!({"id": "m1", "sourceId": "s", "type": "email", "title": "x", "from": {"email": "a@b.com"}});
        let before = matching_buckets(&item, &[b.clone()], &[]);
        assert_eq!(
            before,
            vec!["b1".to_owned()],
            "fixture must match when nothing is excluded"
        );
        b["examples"] = json!({"positive": [], "negative": ["m1"]});
        assert!(matching_buckets(&item, &[b], &[]).is_empty());
    }

    fn mail_bucket(id: &str, prio: f64, sources: &[&str]) -> Value {
        json!({"id": id, "name": id, "enabled": true, "suggested": false, "priority": prio, "trigger": "new_message", "sourceIds": sources, "workspaceId": null,
            "conditions": {"match": "all", "rules": [{"field": "from", "op": "contains", "value": "a@b.com"}]}, "steps": []})
    }
    fn mail_from(source: &str) -> Value {
        json!({"id": format!("m-{source}"), "sourceId": source, "type": "email", "title": "x", "from": {"email": "a@b.com"}})
    }

    #[test]
    fn two_buckets_on_one_inbox_give_one_owner_by_priority_then_file_order() {
        let buckets = vec![
            mail_bucket("late", 5.0, &["A"]),
            mail_bucket("early", 1.0, &["A"]),
            mail_bucket("tie_a", 7.0, &["A"]),
            mail_bucket("tie_b", 7.0, &["A"]),
        ];
        let item = mail_from("A");
        assert_eq!(
            matching_buckets(&item, &buckets, &[]),
            vec!["early", "late", "tie_a", "tie_b"]
        );
        assert_eq!(owner_for(&item, &buckets, &[]).as_deref(), Some("early"));
        let ties = vec![buckets[3].clone(), buckets[2].clone()];
        assert_eq!(
            owner_for(&item, &ties, &[]).as_deref(),
            Some("tie_b"),
            "file order breaks a priority tie"
        );
    }

    #[test]
    fn buckets_with_identical_rules_on_different_inboxes_never_see_each_others_mail() {
        let buckets = vec![
            mail_bucket("on_a", 1.0, &["A"]),
            mail_bucket("on_b", 2.0, &["B"]),
        ];
        assert_eq!(
            matching_buckets(&mail_from("A"), &buckets, &[]),
            vec!["on_a"]
        );
        assert_eq!(
            matching_buckets(&mail_from("B"), &buckets, &[]),
            vec!["on_b"]
        );
        let flipped = vec![
            mail_bucket("on_a", 2.0, &["A"]),
            mail_bucket("on_b", 1.0, &["B"]),
        ];
        assert_eq!(
            matching_buckets(&mail_from("A"), &flipped, &[]),
            vec!["on_a"],
            "the other inbox's better priority does not take A's mail"
        );
        assert!(matching_buckets(&mail_from("C"), &buckets, &[]).is_empty());
    }

    #[test]
    fn an_unbound_bucket_never_owns_or_blocks() {
        let mut missing = mail_bucket("missing_key", 0.0, &[]);
        missing.as_object_mut().unwrap().remove("sourceIds");
        let buckets = vec![
            mail_bucket("unbound", 0.0, &[]),
            missing,
            mail_bucket("scoped", 9.0, &["A"]),
        ];
        assert_eq!(
            matching_buckets(&mail_from("A"), &buckets, &[]),
            vec!["scoped"]
        );
        assert!(matching_buckets(&mail_from("B"), &buckets, &[]).is_empty());
        assert!(
            matching_buckets(&mail_from(""), &buckets, &[]).is_empty(),
            "mail with no source is covered by no bucket"
        );
    }

    #[test]
    fn workspace_id_has_no_effect_on_matching() {
        for ws in [json!(null), json!("w-other"), json!("w")] {
            let mut b = mail_bucket("b", 1.0, &["A"]);
            b["workspaceId"] = ws.clone();
            let mut item = mail_from("A");
            item["workspaceId"] = json!("w");
            assert_eq!(
                matching_buckets(&item, &[b], &[]),
                vec!["b"],
                "workspaceId {ws}"
            );
        }
    }

    #[test]
    fn missing_priority_sorts_as_zero() {
        let mut nop = mail_bucket("nop", 0.0, &["A"]);
        nop.as_object_mut().unwrap().remove("priority");
        let buckets = vec![
            mail_bucket("five", 5.0, &["A"]),
            nop.clone(),
            mail_bucket("neg", -1.0, &["A"]),
        ];
        assert_eq!(
            matching_buckets(&mail_from("A"), &buckets, &[]),
            vec!["neg", "nop", "five"]
        );
    }

    const VECTORS: &str = include_str!("../tests/fixtures/scout_match_vectors.json");

    #[test]
    fn shared_vectors_match_the_ts_matcher_expectations() {
        let v: Value = serde_json::from_str(VECTORS).unwrap();
        let sources = v["sources"].as_array().unwrap().clone();
        let cases = v["match"].as_array().unwrap();
        assert!(cases.len() >= 40, "vector file shrank: {}", cases.len());
        for c in cases {
            let got = match_bucket(&c["bucket"], &c["item"], &sources);
            assert_eq!(
                got,
                c["expect"].as_bool().unwrap(),
                "match case {}",
                c["name"]
            );
        }
        let owners = v["owner"].as_array().unwrap();
        assert!(!owners.is_empty());
        for c in owners {
            let buckets = c["buckets"].as_array().unwrap();
            let got = owner_for(&c["item"], buckets, &sources);
            assert_eq!(
                got.as_deref(),
                c["expect"].as_str(),
                "owner case {}",
                c["name"]
            );
        }
    }

    #[test]
    fn bucket_without_code_conditions_matches_nothing() {
        let b = json!({"id":"b","enabled":true,"priority":1,"trigger":"any","sourceIds":[],"conditions":{"match":"all","rules":[]},"description":"everything","skillCheck":{"skill":"x","question":"y"}});
        let item = json!({"id":"i","sourceId":"s","type":"email","title":"hi","data":{"kind":"email","account":"a@b.c","thread":[]}});
        assert!(!match_bucket(&b, &item, &[]));
        assert_eq!(owner_for(&item, &[b], &[]), None);
    }
}
