//! Pure parts of the Apple Calendar tools: argument validation and normalisation (RFC 3339 / all-day dates to epoch
//! milliseconds) and mapping of the script's raw events to the tool result. No I/O, generic over the time zone so tests can
//! pin it.
use chrono::{DateTime, Duration, NaiveDate, SecondsFormat, TimeZone, Utc};
use serde_json::{json, Value};

pub const MAX_WINDOW_DAYS: i64 = 62;
pub const MAX_NOTES_CHARS: usize = 2000;
const MAX_TITLE_CHARS: usize = 500;
const MAX_LOCATION_CHARS: usize = 500;
const MAX_CREATE_NOTES_CHARS: usize = 20_000;

type R<T> = Result<T, String>;

#[derive(Debug, PartialEq)]
pub struct ListPlan {
    pub start_ms: i64,
    pub end_ms: i64,
    pub calendar: Option<String>,
    pub query: Option<String>,
}

#[derive(Debug, PartialEq)]
pub struct CreatePlan {
    pub calendar: Option<String>,
    pub title: String,
    pub start_ms: i64,
    pub end_ms: i64,
    pub all_day: bool,
    pub location: Option<String>,
    pub notes: Option<String>,
}

fn opt<'a>(args: &'a Value, key: &str) -> R<Option<&'a str>> {
    match args.get(key) {
        None | Some(Value::Null) => Ok(None),
        Some(Value::String(s)) => Ok(Some(s.trim()).filter(|s| !s.is_empty())),
        Some(_) => Err(format!("{key} must be a string")),
    }
}

fn req<'a>(args: &'a Value, key: &str) -> R<&'a str> {
    opt(args, key)?.ok_or_else(|| format!("{key} is required"))
}

fn capped(args: &Value, key: &str, max: usize) -> R<Option<String>> {
    let v = opt(args, key)?;
    if let Some(s) = v {
        if s.chars().count() > max {
            return Err(format!("{key} is longer than {max} characters"));
        }
    }
    Ok(v.map(str::to_owned))
}

/// RFC 3339 date-time with an offset to epoch milliseconds.
pub fn rfc3339_ms(what: &str, v: &str) -> R<i64> {
    DateTime::parse_from_rfc3339(v)
        .map(|d| d.with_timezone(&Utc).timestamp_millis())
        .map_err(|_| format!("{what} must be an RFC 3339 date-time with an offset, like 2026-03-01T09:00:00-05:00 (got {v})"))
}

fn date_only(what: &str, v: &str) -> R<NaiveDate> {
    if v.len() != 10 {
        return Err(format!(
            "{what} must be a YYYY-MM-DD date for an all-day event (got {v})"
        ));
    }
    NaiveDate::parse_from_str(v, "%Y-%m-%d")
        .map_err(|_| format!("{what} must be a YYYY-MM-DD date for an all-day event (got {v})"))
}

fn local_midnight_ms<Tz: TimeZone>(tz: &Tz, date: NaiveDate) -> R<i64> {
    let naive = date.and_hms_opt(0, 0, 0).expect("midnight exists");
    tz.from_local_datetime(&naive)
        .earliest()
        .map(|d| d.timestamp_millis())
        .ok_or_else(|| format!("local midnight of {date} does not exist in this time zone; pick a timed event instead"))
}

/// `list_events` arguments: `start` and `end` (RFC 3339, end after start, at most 62 days apart), optional `calendar` and `query`.
pub fn plan_list(args: &Value) -> R<ListPlan> {
    let start_ms = rfc3339_ms("start", req(args, "start")?)?;
    let end_ms = rfc3339_ms("end", req(args, "end")?)?;
    if end_ms <= start_ms {
        return Err("end must be after start".into());
    }
    if end_ms - start_ms > Duration::days(MAX_WINDOW_DAYS).num_milliseconds() {
        return Err(format!(
            "the window between start and end is longer than {MAX_WINDOW_DAYS} days; Calendar's scripting is slow, ask for a shorter window (or several)"
        ));
    }
    Ok(ListPlan {
        start_ms,
        end_ms,
        calendar: opt(args, "calendar")?.map(str::to_owned),
        query: capped(args, "query", 200)?,
    })
}

/// `create_event` arguments. Timed: `start` and `end` RFC 3339. All-day (`all_day: true`): `start` is YYYY-MM-DD and `end` an
/// optional exclusive YYYY-MM-DD (default: the next day). There is deliberately no attendees argument: nobody is invited.
pub fn plan_create<Tz: TimeZone>(args: &Value, tz: &Tz) -> R<CreatePlan> {
    let title = capped(args, "title", MAX_TITLE_CHARS)?.ok_or("title is required")?;
    let all_day = match args.get("all_day") {
        None | Some(Value::Null) => false,
        Some(Value::Bool(b)) => *b,
        Some(_) => return Err("all_day must be true or false".into()),
    };
    let (start_ms, end_ms) = if all_day {
        let start = date_only("start", req(args, "start")?)?;
        let end = match opt(args, "end")? {
            Some(e) => date_only("end", e)?,
            None => start + Duration::days(1),
        };
        if end <= start {
            return Err("end must be after start (for an all-day event end is exclusive: the day after the last day)".into());
        }
        // Calendar stores an all-day event as local midnight to 23:59:59 of its last day.
        (
            local_midnight_ms(tz, start)?,
            local_midnight_ms(tz, end)? - 1000,
        )
    } else {
        let (s, e) = (req(args, "start")?, req(args, "end")?);
        if date_only("start", s).is_ok() || date_only("end", e).is_ok() {
            return Err("start and end are dates only: pass all_day: true for an all-day event, or full RFC 3339 date-times".into());
        }
        let (s, e) = (rfc3339_ms("start", s)?, rfc3339_ms("end", e)?);
        if e <= s {
            return Err("end must be after start".into());
        }
        (s, e)
    };
    Ok(CreatePlan {
        calendar: opt(args, "calendar")?.map(str::to_owned),
        title,
        start_ms,
        end_ms,
        all_day,
        location: capped(args, "location", MAX_LOCATION_CHARS)?,
        notes: capped(args, "notes", MAX_CREATE_NOTES_CHARS)?,
    })
}

fn at<Tz: TimeZone>(tz: &Tz, ms: i64) -> Option<DateTime<Tz>> {
    tz.timestamp_millis_opt(ms).single()
}

fn timed_string<Tz: TimeZone>(tz: &Tz, ms: i64) -> Value {
    at(tz, ms).map_or(Value::Null, |d| {
        json!(d.to_rfc3339_opts(SecondsFormat::Secs, false))
    })
}

/// All-day events are reported as dates with an EXCLUSIVE end (like Google): Calendar's own end is 23:59:59 of the last day.
fn all_day_dates<Tz: TimeZone>(tz: &Tz, start_ms: i64, end_ms: i64) -> (Value, Value) {
    let (Some(s), Some(e)) = (at(tz, start_ms), at(tz, end_ms)) else {
        return (Value::Null, Value::Null);
    };
    let start = s.date_naive();
    let mut end = e.date_naive();
    if e.time() >= chrono::NaiveTime::from_hms_opt(23, 59, 0).expect("valid time") || end <= start {
        end += Duration::days(1);
    }
    (json!(start.to_string()), json!(end.to_string()))
}

/// Maps one raw script event (see `scripts.rs`) to the tool result shape.
pub fn map_event<Tz: TimeZone>(raw: &Value, tz: &Tz) -> R<Value> {
    let (Some(s), Some(e)) = (raw["start_ms"].as_i64(), raw["end_ms"].as_i64()) else {
        return Err("an event has no start or end date".into());
    };
    let all_day = raw["all_day"].as_bool().unwrap_or(false);
    let (start, end) = if all_day {
        all_day_dates(tz, s, e)
    } else {
        (timed_string(tz, s), timed_string(tz, e))
    };
    let (notes, notes_truncated) = match raw["notes"].as_str() {
        Some(n) if n.chars().count() > MAX_NOTES_CHARS => (
            json!(n.chars().take(MAX_NOTES_CHARS).collect::<String>()),
            true,
        ),
        Some(n) => (json!(n), false),
        None => (Value::Null, false),
    };
    let attendees: Vec<Value> = raw["attendees"]
        .as_array()
        .map(|a| {
            a.iter()
                .map(|x| json!({"name":x["name"],"email":x["email"],"status":x["status"]}))
                .collect()
        })
        .unwrap_or_default();
    let recurrence = raw["recurrence"].as_str().filter(|r| !r.is_empty());
    Ok(json!({
        "id": raw["uid"], "calendar": raw["calendar"], "calendar_id": raw["calendar_id"], "title": raw["title"],
        "start": start, "end": end, "all_day": all_day,
        "location": raw["location"], "notes": notes, "notes_truncated": notes_truncated,
        "attendees": attendees, "url": raw["url"],
        "recurring": recurrence.is_some(), "recurrence": recurrence,
    }))
}
