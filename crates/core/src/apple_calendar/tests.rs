//! Tests with a scripted fake in place of osascript: no real Calendar is touched.
use super::*;
use crate::connectors::apple_mail::runner::{self, CmdError, CmdOutput};
use crate::operations::{classify, WriteClass, TEST_POLICY};
use chrono::{FixedOffset, TimeZone, Utc};
use chrono_tz::Tz;
use std::sync::Mutex;

/// Scripted Calendar: answers each op from a canned result and records every call.
#[derive(Default)]
struct FakeCalendar {
    results: Mutex<Vec<(String, Result<Value, String>)>>,
    calls: Mutex<Vec<(String, Value)>>,
}

impl FakeCalendar {
    fn with(results: Vec<(&str, Result<Value, String>)>) -> Arc<Self> {
        Arc::new(FakeCalendar {
            results: Mutex::new(
                results
                    .into_iter()
                    .map(|(o, r)| (o.to_owned(), r))
                    .collect(),
            ),
            calls: Mutex::default(),
        })
    }
    fn calls(&self) -> Vec<(String, Value)> {
        self.calls.lock().unwrap().clone()
    }
    fn count(&self, op: &str) -> usize {
        self.calls().iter().filter(|(o, _)| o == op).count()
    }
}

impl ScriptRunner for FakeCalendar {
    fn run(&self, op: &str, input: &Value) -> Result<Value, String> {
        self.calls
            .lock()
            .unwrap()
            .push((op.to_owned(), input.clone()));
        let results = self.results.lock().unwrap();
        results
            .iter()
            .find(|(o, _)| o == op)
            .map(|(_, r)| r.clone())
            .unwrap_or_else(|| Err(format!("apple_calendar: {op}: no scripted result")))
    }
}

fn la() -> Tz {
    "America/Los_Angeles".parse().unwrap()
}

fn raw_event(uid: &str, start_ms: i64, end_ms: i64) -> Value {
    json!({"uid":uid,"calendar":"Work","calendar_id":"#1","title":"Standup","start_ms":start_ms,"end_ms":end_ms,"all_day":false,
        "location":null,"notes":null,"url":null,"recurrence":null,"attendees":[]})
}

// ---- pure validation and mapping

#[test]
fn list_arguments_are_validated_loudly() {
    let ok = plan::plan_list(&json!({"start":"2026-03-01T00:00:00-05:00","end":"2026-03-15T00:00:00-05:00","calendar":" Work ","query":"stand"})).unwrap();
    assert_eq!(ok.calendar.as_deref(), Some("Work"));
    assert_eq!(ok.query.as_deref(), Some("stand"));
    assert_eq!(
        ok.start_ms,
        Utc.with_ymd_and_hms(2026, 3, 1, 5, 0, 0)
            .unwrap()
            .timestamp_millis()
    );
    assert_eq!(ok.end_ms - ok.start_ms, 14 * 86_400_000);
    for (args, needle) in [
        (json!({"end":"2026-03-15T00:00:00Z"}), "start is required"),
        (json!({"start":"2026-03-01T00:00:00Z"}), "end is required"),
        (
            json!({"start":"tomorrow","end":"2026-03-15T00:00:00Z"}),
            "RFC 3339",
        ),
        (
            json!({"start":"2026-03-01","end":"2026-03-15T00:00:00Z"}),
            "RFC 3339",
        ),
        (
            json!({"start":"2026-03-01T00:00:00","end":"2026-03-15T00:00:00Z"}),
            "offset",
        ),
        (
            json!({"start":"2026-03-15T00:00:00Z","end":"2026-03-01T00:00:00Z"}),
            "end must be after start",
        ),
        (
            json!({"start":"2026-03-01T00:00:00Z","end":"2026-03-01T00:00:00Z"}),
            "end must be after start",
        ),
        (
            json!({"start":"2026-03-01T00:00:00Z","end":"2026-05-03T00:00:01Z"}),
            "62 days",
        ),
        (
            json!({"start":"2026-03-01T00:00:00Z","end":"2026-03-02T00:00:00Z","query":5}),
            "query must be a string",
        ),
    ] {
        let e = plan::plan_list(&args).unwrap_err();
        assert!(e.contains(needle), "{args}: {e}");
    }
    // Exactly 62 days is allowed.
    assert!(
        plan::plan_list(&json!({"start":"2026-03-01T00:00:00Z","end":"2026-05-02T00:00:00Z"}))
            .is_ok()
    );
}

#[test]
fn rfc3339_offsets_convert_to_the_same_instant() {
    let a = plan::rfc3339_ms("start", "2026-03-01T09:00:00-05:00").unwrap();
    let b = plan::rfc3339_ms("start", "2026-03-01T14:00:00Z").unwrap();
    let c = plan::rfc3339_ms("start", "2026-03-01T15:00:00+01:00").unwrap();
    assert_eq!(a, b);
    assert_eq!(b, c);
    assert_eq!(
        a,
        Utc.with_ymd_and_hms(2026, 3, 1, 14, 0, 0)
            .unwrap()
            .timestamp_millis()
    );
}

#[test]
fn create_arguments_are_validated_and_normalised() {
    let tz = la();
    let timed = plan::plan_create(
        &json!({"title":" Lunch ","start":"2026-03-01T12:00:00-08:00","end":"2026-03-01T13:00:00-08:00","calendar":"Home","location":"Cafe","notes":"n"}),
        &tz,
    )
    .unwrap();
    assert_eq!(
        (
            timed.title.as_str(),
            timed.all_day,
            timed.calendar.as_deref()
        ),
        ("Lunch", false, Some("Home"))
    );
    assert_eq!(timed.end_ms - timed.start_ms, 3_600_000);
    for (args, needle) in [
        (
            json!({"start":"2026-03-01T12:00:00Z","end":"2026-03-01T13:00:00Z"}),
            "title is required",
        ),
        (
            json!({"title":"x","end":"2026-03-01T13:00:00Z"}),
            "start is required",
        ),
        (
            json!({"title":"x","start":"2026-03-01T12:00:00Z"}),
            "end is required",
        ),
        (
            json!({"title":"x","start":"2026-03-01T13:00:00Z","end":"2026-03-01T12:00:00Z"}),
            "end must be after start",
        ),
        (
            json!({"title":"x","start":"2026-03-01","end":"2026-03-02"}),
            "all_day: true",
        ),
        (
            json!({"title":"x","start":"nope","end":"2026-03-01T12:00:00Z"}),
            "RFC 3339",
        ),
        (
            json!({"title":"x","start":"2026-03-01T12:00:00Z","end":"2026-03-01T13:00:00Z","all_day":"yes"}),
            "all_day must be",
        ),
        (
            json!({"title":"x".repeat(501),"start":"2026-03-01T12:00:00Z","end":"2026-03-01T13:00:00Z"}),
            "title is longer",
        ),
        (
            json!({"title":"x","all_day":true,"start":"2026-03-01T12:00:00Z"}),
            "YYYY-MM-DD",
        ),
        (
            json!({"title":"x","all_day":true,"start":"2026-03-05","end":"2026-03-05"}),
            "end must be after start",
        ),
        (json!({"title":"x","all_day":true}), "start is required"),
    ] {
        let e = plan::plan_create(&args, &tz).unwrap_err();
        assert!(e.contains(needle), "{args}: {e}");
    }
}

#[test]
fn all_day_events_use_local_midnight_to_the_last_second_of_the_last_day() {
    let tz = la();
    // 2026-03-08 is the US spring-forward day: that local day is only 23 hours long.
    let one = plan::plan_create(
        &json!({"title":"Day","all_day":true,"start":"2026-03-08"}),
        &tz,
    )
    .unwrap();
    assert_eq!(
        one.start_ms,
        Utc.with_ymd_and_hms(2026, 3, 8, 8, 0, 0)
            .unwrap()
            .timestamp_millis()
    ); // 00:00 PST
    assert_eq!(
        one.end_ms,
        Utc.with_ymd_and_hms(2026, 3, 9, 7, 0, 0)
            .unwrap()
            .timestamp_millis()
            - 1000
    ); // 23:59:59 PDT
    let three = plan::plan_create(
        &json!({"title":"Trip","all_day":true,"start":"2026-03-10","end":"2026-03-13"}),
        &tz,
    )
    .unwrap();
    let end = tz.timestamp_millis_opt(three.end_ms).unwrap();
    assert_eq!(
        end.format("%Y-%m-%d %H:%M:%S").to_string(),
        "2026-03-12 23:59:59"
    );
    // Same dates in a zone east of UTC land on a different instant.
    let paris: Tz = "Europe/Paris".parse().unwrap();
    let p = plan::plan_create(
        &json!({"title":"Day","all_day":true,"start":"2026-03-10"}),
        &paris,
    )
    .unwrap();
    assert_eq!(
        p.start_ms,
        Utc.with_ymd_and_hms(2026, 3, 9, 23, 0, 0)
            .unwrap()
            .timestamp_millis()
    );
}

#[test]
fn mapping_renders_timed_all_day_notes_attendees_and_recurrence() {
    let tz = la();
    let start = Utc
        .with_ymd_and_hms(2026, 3, 1, 17, 0, 0)
        .unwrap()
        .timestamp_millis();
    let mut raw = raw_event("U1", start, start + 1_800_000);
    raw["notes"] = json!("n".repeat(plan::MAX_NOTES_CHARS + 50));
    raw["attendees"] = json!([{"name":"Ann","email":"ann@x.com","status":"accepted"}]);
    raw["recurrence"] = json!("FREQ=WEEKLY;INTERVAL=1");
    raw["location"] = json!("Room 4");
    let e = plan::map_event(&raw, &tz).unwrap();
    assert_eq!(e["id"], "U1");
    assert_eq!(e["start"], "2026-03-01T09:00:00-08:00");
    assert_eq!(e["end"], "2026-03-01T09:30:00-08:00");
    assert_eq!(
        e["notes"].as_str().unwrap().chars().count(),
        plan::MAX_NOTES_CHARS
    );
    assert_eq!(e["notes_truncated"], true);
    assert_eq!(
        e["attendees"][0],
        json!({"name":"Ann","email":"ann@x.com","status":"accepted"})
    );
    assert_eq!(
        (e["recurring"].clone(), e["recurrence"].clone()),
        (json!(true), json!("FREQ=WEEKLY;INTERVAL=1"))
    );
    assert_eq!(e["location"], "Room 4");

    // Same instant, a different zone.
    let tokyo = FixedOffset::east_opt(9 * 3600).unwrap();
    assert_eq!(
        plan::map_event(&raw, &tokyo).unwrap()["start"],
        "2026-03-02T02:00:00+09:00"
    );

    // A three-day all-day event: Calendar's end is 23:59:59 of the last day; the result's end is exclusive.
    let s = tz
        .with_ymd_and_hms(2026, 3, 10, 0, 0, 0)
        .unwrap()
        .timestamp_millis();
    let en = tz
        .with_ymd_and_hms(2026, 3, 12, 23, 59, 59)
        .unwrap()
        .timestamp_millis();
    let mut all_day = raw_event("U2", s, en);
    all_day["all_day"] = json!(true);
    let m = plan::map_event(&all_day, &tz).unwrap();
    assert_eq!(
        (
            m["start"].clone(),
            m["end"].clone(),
            m["recurring"].clone(),
            m["notes_truncated"].clone()
        ),
        (
            json!("2026-03-10"),
            json!("2026-03-13"),
            json!(false),
            json!(false)
        )
    );
    // An end at the next local midnight is already exclusive.
    let mut midnight = raw_event(
        "U3",
        s,
        tz.with_ymd_and_hms(2026, 3, 11, 0, 0, 0)
            .unwrap()
            .timestamp_millis(),
    );
    midnight["all_day"] = json!(true);
    assert_eq!(
        plan::map_event(&midnight, &tz).unwrap()["end"],
        "2026-03-11"
    );

    assert!(plan::map_event(&json!({"uid":"x"}), &tz).is_err());
}

// ---- tool layer with the fake

#[test]
fn list_calendars_shape() {
    let fake = FakeCalendar::with(vec![(
        "list_calendars",
        Ok(
            json!({"calendars":[{"index":0,"name":"Home","writable":true},{"index":1,"name":"Holidays","writable":false}]}),
        ),
    )]);
    let v = list_calendars(&*fake).unwrap();
    assert_eq!(
        v,
        json!({"calendars":[{"id":"#0","name":"Home","writable":true},{"id":"#1","name":"Holidays","writable":false}]})
    );
}

#[test]
fn list_events_maps_sorts_and_flags_partial_scans() {
    let late = Utc
        .with_ymd_and_hms(2026, 3, 2, 17, 0, 0)
        .unwrap()
        .timestamp_millis();
    let early = Utc
        .with_ymd_and_hms(2026, 3, 1, 17, 0, 0)
        .unwrap()
        .timestamp_millis();
    let fake = FakeCalendar::with(vec![(
        "list_events",
        Ok(
            json!({"events":[raw_event("B", late, late + 1000), raw_event("A", early, early + 1000)],"scanned_calendars":1,
            "skipped_calendars":[{"calendar":"Big","id":"#13","events_in_calendar":3516}],"ms":123}),
        ),
    )]);
    let args = json!({"start":"2026-03-01T00:00:00Z","end":"2026-03-08T00:00:00Z","calendar":"Work","query":"stand"});
    let v = list_events(&*fake, &args, &la()).unwrap();
    assert_eq!(
        v["events"]
            .as_array()
            .unwrap()
            .iter()
            .map(|e| e["id"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["A", "B"]
    );
    assert_eq!(
        (
            v["count"].clone(),
            v["partial"].clone(),
            v["recurring_events_expanded"].clone()
        ),
        (json!(2), json!(true), json!(false))
    );
    assert_eq!(v["skipped_calendars"][0]["id"], "#13");
    assert!(v["warning"].as_str().unwrap().contains("NOT scanned"));
    let (op, input) = fake.calls().remove(0);
    assert_eq!(op, "list_events");
    assert_eq!(
        (input["calendar"].clone(), input["query"].clone()),
        (json!("Work"), json!("stand"))
    );
    assert_eq!(
        input["end_ms"].as_i64().unwrap() - input["start_ms"].as_i64().unwrap(),
        7 * 86_400_000
    );
    assert_eq!(input["budget_ms"], SCAN_BUDGET_MS);
}

#[test]
fn list_events_rejects_bad_arguments_before_calling_calendar() {
    let fake = FakeCalendar::with(vec![]);
    for args in [
        json!({}),
        json!({"start":"2026-03-01T00:00:00Z","end":"2026-03-01T00:00:00Z"}),
        json!({"start":"2026-03-01T00:00:00Z","end":"2026-06-01T00:00:00Z"}),
    ] {
        let e = list_events(&*fake, &args, &la()).unwrap_err();
        assert!(e.starts_with("apple_calendar: list_events: "), "{e}");
    }
    assert!(fake.calls().is_empty());
}

#[test]
fn script_failures_and_garbage_are_loud_errors_naming_the_operation() {
    let fake = FakeCalendar::with(vec![
        ("list_events", Err("something broke".into())),
        ("list_calendars", Ok(json!({"nope":1}))),
    ]);
    let args = json!({"start":"2026-03-01T00:00:00Z","end":"2026-03-02T00:00:00Z"});
    let e = list_events(&*fake, &args, &la()).unwrap_err();
    assert_eq!(e, "apple_calendar: list_events: something broke");
    let e = list_calendars(&*fake).unwrap_err();
    assert!(
        e.starts_with("apple_calendar: list_calendars: ") && e.contains("no calendars list"),
        "{e}"
    );
}

#[test]
fn create_event_sends_normalised_input_and_returns_the_id() {
    let fake = FakeCalendar::with(vec![(
        "create_event",
        Ok(json!({"uid":"NEW-1","calendar":"Home","calendar_id":"#0"})),
    )]);
    let args = json!({"calendar":"Home","title":"Lunch","start":"2026-03-01T12:00:00-08:00","end":"2026-03-01T13:00:00-08:00","location":"Cafe","notes":"Bring cards"});
    let v = create_event(&*fake, &args, &la()).unwrap();
    assert_eq!(
        (v["id"].clone(), v["calendar"].clone(), v["title"].clone()),
        (json!("NEW-1"), json!("Home"), json!("Lunch"))
    );
    assert_eq!(
        (v["start"].clone(), v["end"].clone()),
        (
            json!("2026-03-01T12:00:00-08:00"),
            json!("2026-03-01T13:00:00-08:00")
        )
    );
    let (_, input) = fake.calls().remove(0);
    assert!(input.get("attendees").is_none());
    assert_eq!(
        (
            input["title"].clone(),
            input["location"].clone(),
            input["notes"].clone(),
            input["all_day"].clone()
        ),
        (
            json!("Lunch"),
            json!("Cafe"),
            json!("Bring cards"),
            json!(false)
        )
    );
    // An event without an id is reported, not hidden.
    let fake = FakeCalendar::with(vec![(
        "create_event",
        Ok(json!({"uid":null,"calendar":"Home","calendar_id":"#0"})),
    )]);
    let v = create_event(&*fake, &args, &la()).unwrap();
    assert_eq!(v["id"], Value::Null);
    assert!(v["warning"]
        .as_str()
        .unwrap()
        .contains("did not report its id"));
    // Validation happens before Calendar is called.
    let fake = FakeCalendar::with(vec![]);
    assert!(create_event(
        &*fake,
        &json!({"title":"x","start":"2026-03-01T12:00:00Z","end":"2026-03-01T11:00:00Z"}),
        &la()
    )
    .unwrap_err()
    .starts_with("apple_calendar: create_event: "));
    assert!(fake.calls().is_empty());
}

// ---- catalog, classification, gating, idempotency through the MCP dispatcher

fn names(tools: Vec<Value>) -> Vec<String> {
    tools
        .iter()
        .map(|t| t["name"].as_str().unwrap().to_owned())
        .collect()
}

#[test]
fn tools_are_listed_only_on_scout_bridges_and_the_regular_catalog_is_unchanged() {
    let regular = names(crate::mcp::tools_listed_with(false, true, false));
    assert!(!regular
        .iter()
        .any(|n| n.starts_with("freddai_apple_calendar_") || n.starts_with("freddai_scout_")));
    let scout = names(crate::mcp::scout_tools());
    for n in TOOL_NAMES {
        assert!(scout.contains(&n.to_owned()), "{n}");
    }
    // The probe drives tools/list.
    let input = "{\"jsonrpc\":\"2.0\",\"id\":1,\"method\":\"initialize\",\"params\":{\"protocolVersion\":\"2025-03-26\"}}\n{\"jsonrpc\":\"2.0\",\"method\":\"notifications/initialized\"}\n{\"jsonrpc\":\"2.0\",\"id\":2,\"method\":\"tools/list\"}\n";
    for on in [false, true] {
        let mut out = Vec::new();
        crate::mcp::serve_with_scout(
            input.as_bytes(),
            &mut out,
            false,
            false,
            None,
            None,
            Some(Box::new(move || on)),
            |_, _| unreachable!(),
        )
        .unwrap();
        let reply: Value = String::from_utf8(out)
            .unwrap()
            .lines()
            .map(|l| serde_json::from_str::<Value>(l).unwrap())
            .find(|v| v["id"] == 2)
            .unwrap();
        let listed = names(reply["result"]["tools"].as_array().unwrap().clone());
        assert_eq!(listed.iter().any(|n| n == TOOL_NAMES[1]), on);
        assert!(
            listed.iter().any(|n| n == "freddai_scout_propose"),
            "scout bridge lists the scout tools"
        );
    }
}

#[test]
fn enabled_follows_the_connectors_provider_on_macos() {
    let root =
        std::env::temp_dir().join(format!("scout-applecal-{}", uuid::Uuid::new_v4().simple()));
    std::fs::create_dir_all(&root).unwrap();
    // No file means the default provider (composio).
    assert!(!enabled(&root));
    for (provider, expect) in [
        ("apple_mail", true),
        ("google", false),
        ("imap", false),
        ("none", false),
        ("composio", false),
    ] {
        std::fs::write(
            root.join("connectors.json"),
            json!({"provider": provider}).to_string(),
        )
        .unwrap();
        assert_eq!(
            enabled(&root),
            expect && cfg!(target_os = "macos"),
            "{provider}"
        );
    }
    let _ = std::fs::remove_dir_all(root);
}

#[test]
fn schemas_and_classification_follow_the_google_create_tool() {
    let tools = crate::mcp::scout_tools();
    let spec = |n: &str| tools.iter().find(|t| t["name"] == n).unwrap().clone();
    for n in [TOOL_NAMES[0], TOOL_NAMES[1]] {
        assert_eq!(classify(n), WriteClass::Read, "{n}");
        assert_eq!(spec(n)["annotations"]["readOnlyHint"], true);
        assert!(spec(n)["inputSchema"]["properties"]
            .get("request_id")
            .is_none());
    }
    let create = spec(TOOL_NAMES[2]);
    assert_eq!(classify(TOOL_NAMES[2]), WriteClass::Change);
    assert_eq!(
        classify("freddai_calendar_event_create"),
        WriteClass::Change
    );
    assert_eq!(create["annotations"]["readOnlyHint"], false);
    let props = create["inputSchema"]["properties"].as_object().unwrap();
    assert!(props.contains_key("request_id"));
    assert!(
        !props.keys().any(|k| k.contains("attendee")),
        "creating must not invite anyone"
    );
    let desc = create["description"].as_str().unwrap();
    assert!(desc.contains("Never invites anyone") && desc.contains("held for the user's approval"));
    let list = spec(TOOL_NAMES[1])["description"]
        .as_str()
        .unwrap()
        .to_owned();
    assert!(list.contains("NOT expanded") && list.contains("62 days") && list.contains("slow"));
}

struct Env {
    root: std::path::PathBuf,
    rt: crate::runtime::Runtime,
    fake: Arc<FakeCalendar>,
}
impl Env {
    fn new(provider: &str, results: Vec<(&str, Result<Value, String>)>) -> Env {
        // These tools are callable only from Scout threads.
        crate::operations::TEST_SCOUT_RUN.with(|f| f.set(true));
        let root =
            std::env::temp_dir().join(format!("scout-applecal-{}", uuid::Uuid::new_v4().simple()));
        std::fs::create_dir_all(&root).unwrap();
        std::fs::write(
            root.join("connectors.json"),
            json!({"provider": provider}).to_string(),
        )
        .unwrap();
        let fake = FakeCalendar::with(results);
        let shared: Arc<dyn ScriptRunner> = fake.clone();
        TEST_RUNNER.with(|r| *r.borrow_mut() = Some(shared));
        TEST_POLICY.with(|p| *p.borrow_mut() = None);
        Env {
            rt: crate::runtime::Runtime::open(root.clone()).unwrap(),
            root,
            fake,
        }
    }
}
impl Drop for Env {
    fn drop(&mut self) {
        TEST_RUNNER.with(|r| *r.borrow_mut() = None);
        TEST_POLICY.with(|p| *p.borrow_mut() = None);
        let _ = std::fs::remove_dir_all(&self.root);
    }
}

fn created() -> Result<Value, String> {
    Ok(json!({"uid":"NEW-1","calendar":"Home","calendar_id":"#0"}))
}
fn create_args(request_id: &str) -> Value {
    json!({"calendar":"Home","title":"Lunch","start":"2026-03-01T12:00:00-08:00","end":"2026-03-01T13:00:00-08:00","request_id":request_id})
}

#[cfg(target_os = "macos")]
#[test]
fn dispatch_runs_the_tools_through_the_envelope() {
    let env = Env::new(
        "apple_mail",
        vec![
            (
                "list_calendars",
                Ok(json!({"calendars":[{"index":0,"name":"Home","writable":true}]})),
            ),
            ("create_event", created()),
        ],
    );
    let ctx = crate::mcp::Context::default();
    let cals = crate::mcp::dispatch(&env.rt, TOOL_NAMES[0], json!({}), &ctx).unwrap();
    assert_eq!(cals["calendars"][0]["id"], "#0");
    // Unknown arguments and a missing required one are rejected by the shared schema validation.
    assert!(crate::mcp::dispatch(
        &env.rt,
        TOOL_NAMES[1],
        json!({"start":"2026-03-01T00:00:00Z"}),
        &ctx
    )
    .is_err());
    assert!(crate::mcp::dispatch(
        &env.rt,
        TOOL_NAMES[2],
        json!({"title":"x","start":"2026-03-01T00:00:00Z","attendees":["a@b.com"]}),
        &ctx
    )
    .unwrap_err()
    .contains("Unknown argument: attendees"));
    assert_eq!(env.fake.count("create_event"), 0);

    // Idempotency: the same request_id writes once and replays; different arguments under the same id are refused.
    let first = crate::mcp::dispatch(&env.rt, TOOL_NAMES[2], create_args("r1"), &ctx).unwrap();
    assert_eq!(first["id"], "NEW-1");
    let again = crate::mcp::dispatch(&env.rt, TOOL_NAMES[2], create_args("r1"), &ctx).unwrap();
    assert_eq!(again["id"], "NEW-1");
    assert_eq!(env.fake.count("create_event"), 1);
    let mut other = create_args("r1");
    other["title"] = json!("Dinner");
    assert!(crate::mcp::dispatch(&env.rt, TOOL_NAMES[2], other, &ctx)
        .unwrap_err()
        .contains("already used with different arguments"));
    assert_eq!(env.fake.count("create_event"), 1);
}

#[cfg(target_os = "macos")]
#[test]
fn restricted_runs_are_held_exactly_like_the_google_create_tool() {
    use crate::operations::{Mode, Policy};
    let env = Env::new(
        "apple_mail",
        vec![
            ("create_event", created()),
            ("list_calendars", Ok(json!({"calendars":[]}))),
        ],
    );
    let ctx = crate::mcp::Context::default();
    TEST_POLICY.with(|p| {
        *p.borrow_mut() = Some(Policy {
            mode: Mode::Training,
            run: None,
        })
    });
    let held = crate::mcp::dispatch(&env.rt, TOOL_NAMES[2], create_args("t1"), &ctx).unwrap();
    assert_eq!(held["held"], true);
    assert_eq!(
        held["reason"],
        "Training mode: this change waits for your review"
    );
    assert_eq!(
        env.fake.count("create_event"),
        0,
        "Calendar was not touched"
    );
    // The Google create tool is held with the identical reason (same envelope, same class).
    assert_eq!(
        classify("freddai_calendar_event_create"),
        classify(TOOL_NAMES[2])
    );
    // Reads stay available in a restricted run.
    assert!(crate::mcp::dispatch(&env.rt, TOOL_NAMES[0], json!({}), &ctx).is_ok());
    // Automatic mode without an approved action holds it too.
    TEST_POLICY.with(|p| {
        *p.borrow_mut() = Some(Policy {
            mode: Mode::Automatic { approved: vec![] },
            run: None,
        })
    });
    let held = crate::mcp::dispatch(&env.rt, TOOL_NAMES[2], create_args("t2"), &ctx).unwrap();
    assert_eq!(held["reason"], "Not part of the approved rule revision");
    assert_eq!(env.fake.count("create_event"), 0);
}

#[cfg(target_os = "macos")]
#[test]
fn calls_fail_loudly_unless_the_provider_is_apple_mail() {
    let env = Env::new(
        "google",
        vec![("list_calendars", Ok(json!({"calendars":[]})))],
    );
    let e = crate::mcp::dispatch(
        &env.rt,
        TOOL_NAMES[0],
        json!({}),
        &crate::mcp::Context::default(),
    )
    .unwrap_err();
    assert!(
        e.starts_with("apple_calendar: list_calendars: ") && e.contains("Apple Mail"),
        "{e}"
    );
    assert_eq!(env.fake.count("list_calendars"), 0);
}

// ---- runner mapping

#[test]
fn permission_error_names_calendar() {
    let exact = "Scout is not allowed to control Calendar. Allow it in System Settings → Privacy & Security → Automation → Scout → Calendar.";
    for raw in [
        "execution error: Error: Error: Not authorized to send Apple events to Calendar. (-1743)",
        "Calendar.app: Not authorized to send Apple events to Calendar. (-1743)",
    ] {
        assert_eq!(
            runner::map_failure_for(runner::CALENDAR, "list_events", raw),
            format!("apple_calendar: list_events: {exact}")
        );
    }
    let failed = CmdOutput {
        success: false,
        stdout: vec![],
        stderr: b"execution error: Not authorized to send Apple events to Calendar. (-1743)"
            .to_vec(),
    };
    assert_eq!(
        runner::interpret_for(runner::CALENDAR, "create_event", Ok(failed), TIMEOUT).unwrap_err(),
        format!("apple_calendar: create_event: {exact}")
    );
    let doc = CmdOutput {
        success: true,
        stdout: br#"{"ok":false,"error":"Error: Not authorized to send Apple events to Calendar. (-1743)"}"#.to_vec(),
        stderr: vec![],
    };
    assert!(
        runner::interpret_for(runner::CALENDAR, "list_calendars", Ok(doc), TIMEOUT)
            .unwrap_err()
            .contains("Scout → Calendar")
    );
    // Mail's mapping is unchanged.
    assert!(runner::map_failure(
        "accounts",
        "Not authorized to send Apple events to Mail. (-1743)"
    )
    .contains("control Mail"));
}

#[test]
fn timeouts_and_calendar_errors_name_the_operation() {
    assert_eq!(
        runner::interpret_for(runner::CALENDAR, "list_events", Err(CmdError::Timeout), TIMEOUT).unwrap_err(),
        "apple_calendar: list_events: timed out after 60s waiting for Calendar; the osascript process was killed"
    );
    let m = runner::map_failure_for(
        runner::CALENDAR,
        "create_event",
        "Calendar got an error: AppleEvent timed out. (-1712)",
    );
    assert!(
        m.starts_with("apple_calendar: create_event: Calendar did not answer in time"),
        "{m}"
    );
    let m = runner::map_failure_for(
        runner::CALENDAR,
        "list_events",
        "execution error: Error: Error: Can't get object. (-1728)",
    );
    assert!(
        m.starts_with("apple_calendar: list_events: Calendar could not find"),
        "{m}"
    );
    let m = runner::interpret_for(
        runner::CALENDAR,
        "list_events",
        Err(CmdError::Spawn("cannot start /usr/bin/osascript: x".into())),
        TIMEOUT,
    )
    .unwrap_err();
    assert!(m.starts_with("apple_calendar: list_events: "), "{m}");
    #[cfg(unix)]
    {
        // A hung child is killed at the hard timeout.
        let t0 = std::time::Instant::now();
        assert!(matches!(
            runner::run_command("/bin/sleep", &["30".into()], Duration::from_millis(200)),
            Err(CmdError::Timeout)
        ));
        assert!(t0.elapsed() < Duration::from_secs(5));
    }
    assert_eq!(TIMEOUT, Duration::from_secs(60));
}

// ---- the embedded scripts

#[test]
fn every_operation_has_a_script_and_never_activates_calendar() {
    for op in scripts::OPS {
        let src = scripts::full_script(op).unwrap_or_else(|| panic!("{op}"));
        assert!(
            !src.contains("activate(") && !src.contains(".show("),
            "{op} must not bring Calendar to the front"
        );
        assert!(src.contains("function run(argv)"));
    }
    assert!(scripts::full_script("nope").is_none());
}

/// Every embedded script must at least compile as JavaScript for Automation.
#[cfg(target_os = "macos")]
#[test]
fn every_script_compiles_with_osacompile() {
    let dir = std::env::temp_dir().join(format!(
        "scout-applecal-osacompile-{}",
        uuid::Uuid::new_v4().simple()
    ));
    std::fs::create_dir_all(&dir).unwrap();
    for op in scripts::OPS {
        let src = dir.join(format!("{op}.js"));
        let out = dir.join(format!("{op}.scpt"));
        std::fs::write(&src, scripts::full_script(op).unwrap()).unwrap();
        let r = std::process::Command::new("/usr/bin/osacompile")
            .args(["-l", "JavaScript", "-o"])
            .arg(&out)
            .arg(&src)
            .output()
            .unwrap();
        assert!(
            r.status.success(),
            "{op}: {}",
            String::from_utf8_lossy(&r.stderr)
        );
    }
    let _ = std::fs::remove_dir_all(dir);
}
