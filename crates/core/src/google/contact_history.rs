//! CRM contact history: the mail and meetings a contact shares with the user's connected Google
//! accounts, plus a single-message reader. Built on the Gmail/Calendar clients; read-only.
//!
//! Failures are loud: a per-account, per-service failure becomes an `errors` entry carrying the
//! full message (never an empty "no history" result), and one failing account does not hide the
//! others.

use super::gmail::util::{cap_chars, enc};
use super::store::{Account, AccountStatus};
use super::{
    calendar, client::reconnect_message, gmail, list_accounts, resolve_account, Context,
    GoogleClient, Service,
};
use chrono::{Months, Utc};
use serde_json::{json, Value};

const DEFAULT_MAX_EMAILS: usize = 25;
const MAX_EMAILS: usize = 100;
const DEFAULT_MONTHS_BACK: u32 = 12;
const MONTHS_AHEAD: u32 = 3;
const MAX_DESCRIPTION: usize = 2_000;
const MAX_BODY: usize = 50_000;

// ------------------------------------------------------------------ pure helpers

/// `"Bob <Bob@X.com>"` → (`Some("Bob")`, `"bob@x.com"`); a bare address has no name.
pub fn parse_from(raw: &str) -> (Option<String>, String) {
    let raw = raw.trim();
    if let (Some(a), Some(b)) = (raw.rfind('<'), raw.rfind('>')) {
        if a < b {
            let name = raw[..a].trim().trim_matches('"').trim().to_owned();
            return (
                (!name.is_empty()).then_some(name),
                raw[a + 1..b].trim().to_lowercase(),
            );
        }
    }
    (
        None,
        raw.trim_matches(|c| c == '<' || c == '>').to_lowercase(),
    )
}

/// `"a@x.com, \"Doe, Jo\" <jo@y.com>"` → `[{name, email}]`. Commas inside quotes or `<>` do not split.
pub(crate) fn parse_addresses(raw: &str) -> Vec<Value> {
    let (mut parts, mut cur, mut quoted, mut angle) = (Vec::new(), String::new(), false, false);
    for c in raw.chars() {
        match c {
            '"' => {
                quoted = !quoted;
                cur.push(c);
            }
            '<' if !quoted => {
                angle = true;
                cur.push(c);
            }
            '>' if !quoted => {
                angle = false;
                cur.push(c);
            }
            ',' if !quoted && !angle => parts.push(std::mem::take(&mut cur)),
            _ => cur.push(c),
        }
    }
    parts.push(cur);
    parts
        .iter()
        .map(|p| p.trim())
        .filter(|p| !p.is_empty())
        .map(|p| {
            let (name, email) = parse_from(p);
            json!({"name": name.unwrap_or_default(), "email": email})
        })
        .collect()
}

/// "sent" when the From address is the queried account itself (case-insensitive), else "received".
pub(crate) fn direction(from_email: &str, account_email: &str) -> &'static str {
    if from_email.trim().eq_ignore_ascii_case(account_email.trim()) {
        "sent"
    } else {
        "received"
    }
}

/// RFC 2822 `Date` header → ms. Tolerates a trailing `(UTC)` comment. Falls back to Gmail's
/// `internalDate` (ms as a string or number); 0 when neither is usable.
pub(crate) fn email_date_ms(date_header: Option<&str>, internal_date: &Value) -> i64 {
    if let Some(h) = date_header {
        let h = h.split('(').next().unwrap_or(h).trim();
        if let Ok(d) = chrono::DateTime::parse_from_rfc2822(h) {
            return d.timestamp_millis();
        }
    }
    internal_date
        .as_str()
        .and_then(|s| s.trim().parse().ok())
        .or_else(|| internal_date.as_i64())
        .unwrap_or(0)
}

/// Calendar `start`/`end` object → (ms, allDay). `dateTime` is RFC 3339; `date` is an all-day
/// date (midnight UTC).
pub(crate) fn event_time_ms(t: &Value) -> Option<(i64, bool)> {
    if let Some(s) = t["dateTime"].as_str() {
        return chrono::DateTime::parse_from_rfc3339(s)
            .ok()
            .map(|d| (d.timestamp_millis(), false));
    }
    let d = chrono::NaiveDate::parse_from_str(t["date"].as_str()?, "%Y-%m-%d").ok()?;
    Some((d.and_hms_opt(0, 0, 0)?.and_utc().timestamp_millis(), true))
}

/// Which way an event involves the contact: an attendee, the organizer, or not at all.
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum EventMatch {
    Attendee,
    Organizer,
    None,
}

pub(crate) fn event_match(event: &Value, email: &str) -> EventMatch {
    let is = |v: &Value| {
        v.as_str()
            .is_some_and(|e| e.trim().eq_ignore_ascii_case(email))
    };
    if event["attendees"]
        .as_array()
        .is_some_and(|a| a.iter().any(|x| is(&x["email"])))
    {
        EventMatch::Attendee
    } else if is(&event["organizer"]["email"]) {
        EventMatch::Organizer
    } else {
        EventMatch::None
    }
}

fn nonempty(v: &Value) -> Option<String> {
    v.as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
}

/// A `gmail::search` message summary → the CRM email shape.
pub(crate) fn map_email(m: &Value, account: &str) -> Value {
    let from_raw = m["from"].as_str().unwrap_or("");
    let (name, from_email) = parse_from(from_raw);
    json!({
        "id": m["id"], "threadId": m["threadId"], "account": account,
        "subject": m["subject"].as_str().unwrap_or(""),
        "from": {"name": name.unwrap_or_default(), "email": from_email},
        "to": parse_addresses(m["to"].as_str().unwrap_or("")),
        "cc": parse_addresses(m["cc"].as_str().unwrap_or("")),
        "date": email_date_ms(m["date"].as_str(), &m["internalDate"]),
        "snippet": m["snippet"].as_str().unwrap_or(""),
        "hasAttachments": m["hasAttachments"].as_bool().unwrap_or(false),
        "direction": direction(&from_email, account),
    })
}

/// A `calendar::events` event → the CRM meeting shape, or `None` when the contact is not involved
/// (or the event has no usable start).
pub(crate) fn map_meeting(e: &Value, account: &str, email: &str) -> Option<Value> {
    if event_match(e, email) == EventMatch::None {
        return None;
    }
    let (start, all_day) = event_time_ms(&e["start"])?;
    let end = event_time_ms(&e["end"]).map(|x| x.0).unwrap_or(start);
    let attendees: Vec<Value> = e["attendees"]
        .as_array()
        .map(|a| {
            a.iter()
                .filter_map(|x| {
                    let mut o = json!({"email": nonempty(&x["email"])?});
                    if let Some(n) = nonempty(&x["displayName"]) {
                        o["name"] = json!(n);
                    }
                    if let Some(r) = nonempty(&x["responseStatus"]) {
                        o["responseStatus"] = json!(r);
                    }
                    Some(o)
                })
                .collect()
        })
        .unwrap_or_default();
    let mut m = json!({
        "id": e["id"], "account": account, "title": e["summary"].as_str().unwrap_or(""),
        "start": start, "end": end, "allDay": all_day, "attendees": attendees,
    });
    if let Some(o) = nonempty(&e["organizer"]["email"]) {
        m["organizer"] = json!(o);
    }
    if let Some(l) = nonempty(&e["location"]) {
        m["location"] = json!(l);
    }
    if let Some(d) = nonempty(&e["description"]) {
        m["description"] = json!(cap_chars(&d, MAX_DESCRIPTION).0);
    }
    for (k, f) in [("htmlLink", "htmlLink"), ("hangoutLink", "hangoutLink")] {
        if let Some(l) = nonempty(&e[f]) {
            m[k] = json!(l);
        }
    }
    Some(m)
}

// ------------------------------------------------------------------ assembly

/// Fetch closures: `(account email, contact email) -> Result<items>`. Production uses Gmail and
/// Calendar; tests inject canned results or failures.
pub(crate) struct Fetchers<'a> {
    /// Gmail message summaries.
    pub mail: &'a dyn Fn(&str, &str) -> Result<Vec<Value>, String>,
    /// Calendar events (already `map_event` shaped), unfiltered.
    pub calendar: &'a dyn Fn(&str, &str) -> Result<Vec<Value>, String>,
}

fn err_entry(account: &str, service: &str, message: &str) -> Value {
    json!({"account": account, "service": service, "message": message})
}

/// Build the response for `email` over `all` connected accounts. `requested` narrows to one
/// account (which must be connected). Per-account failures land in `errors`.
pub(crate) fn assemble(
    all: &[Account],
    requested: Option<&str>,
    email: &str,
    f: &Fetchers,
) -> Result<Value, String> {
    if all.is_empty() {
        return Ok(
            json!({"connected": false, "accounts": [], "emails": [], "meetings": [], "errors": []}),
        );
    }
    let scope: Vec<&Account> = match requested.map(str::trim).filter(|s| !s.is_empty()) {
        Some(r) => {
            let a = all
                .iter()
                .find(|a| a.email.eq_ignore_ascii_case(r))
                .ok_or_else(|| {
                    format!(
                        "Google account {r} is not connected. Connected accounts: {}.",
                        all.iter()
                            .map(|a| a.email.as_str())
                            .collect::<Vec<_>>()
                            .join(", ")
                    )
                })?;
            vec![a]
        }
        None => all.iter().collect(),
    };
    let (mut emails, mut meetings, mut errors, mut queried) =
        (Vec::new(), Vec::new(), Vec::new(), Vec::new());
    for (service, name) in [(Service::Gmail, "gmail"), (Service::Calendar, "calendar")] {
        let granted: Vec<&&Account> = scope.iter().filter(|a| a.has_service(service)).collect();
        if granted.is_empty() {
            // Never an empty success that looks like "no history".
            let who = scope
                .iter()
                .map(|a| a.email.as_str())
                .collect::<Vec<_>>()
                .join(", ");
            errors.push(err_entry(
                "",
                name,
                &format!("No connected Google account ({who}) has granted {name} access. Reconnect it in Settings → Connected accounts and tick {name}."),
            ));
        }
        for a in granted {
            if a.status == AccountStatus::NeedsReauth {
                let detail = a
                    .last_error
                    .as_deref()
                    .unwrap_or("access was revoked or expired");
                errors.push(err_entry(
                    &a.email,
                    name,
                    &reconnect_message(&a.email, detail),
                ));
                continue;
            }
            if !queried.iter().any(|q: &&Account| q.email == a.email) {
                queried.push(*a);
            }
            let res = if service == Service::Gmail {
                (f.mail)(&a.email, email)
            } else {
                (f.calendar)(&a.email, email)
            };
            match res {
                Err(m) => errors.push(err_entry(&a.email, name, &m)),
                Ok(items) if service == Service::Gmail => {
                    emails.extend(items.iter().map(|m| map_email(m, &a.email)))
                }
                Ok(items) => {
                    meetings.extend(items.iter().filter_map(|e| map_meeting(e, &a.email, email)))
                }
            }
        }
    }
    emails.sort_by_key(|e: &Value| std::cmp::Reverse(e["date"].as_i64().unwrap_or(0)));
    meetings.sort_by_key(|m: &Value| std::cmp::Reverse(m["start"].as_i64().unwrap_or(0)));
    let accounts: Vec<Value> = queried
        .iter()
        .map(|a| json!({"email": a.email, "services": a.services.iter().map(|s| match s { Service::Gmail => "gmail", Service::Calendar => "calendar", Service::Drive => "drive" }).collect::<Vec<_>>()}))
        .collect();
    Ok(
        json!({"connected": true, "accounts": accounts, "emails": emails, "meetings": meetings, "errors": errors}),
    )
}

// ------------------------------------------------------------------ host operations

/// `crm_contact_history {email, account?, maxEmails?, monthsBack?}`.
pub fn contact_history(ctx: &Context, p: &Value) -> Result<Value, String> {
    let email = p["email"]
        .as_str()
        .map(|s| s.trim().to_lowercase())
        .filter(|s| !s.is_empty())
        .ok_or("supply email")?;
    let max = p["maxEmails"]
        .as_u64()
        .map(|n| n as usize)
        .unwrap_or(DEFAULT_MAX_EMAILS)
        .clamp(1, MAX_EMAILS);
    let months = p["monthsBack"]
        .as_u64()
        .map(|n| n.min(1200) as u32)
        .unwrap_or(DEFAULT_MONTHS_BACK);
    let all = list_accounts(&ctx.root)?;
    let now = Utc::now();
    let time_min = now
        .checked_sub_months(Months::new(months))
        .unwrap_or(now)
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let time_max = now
        .checked_add_months(Months::new(MONTHS_AHEAD))
        .unwrap_or(now)
        .to_rfc3339_opts(chrono::SecondsFormat::Secs, true);
    let mail = |account: &str, who: &str| -> Result<Vec<Value>, String> {
        let client = GoogleClient::with_context(ctx.clone(), account);
        let q = format!("from:{who} OR to:{who} OR cc:{who}");
        let r = gmail::search(&client, Some(&q), None, max, None)?;
        Ok(r["messages"].as_array().cloned().unwrap_or_default())
    };
    let cal = |account: &str, who: &str| -> Result<Vec<Value>, String> {
        let client = GoogleClient::with_context(ctx.clone(), account);
        let args =
            json!({"query": who, "time_min": time_min, "time_max": time_max, "max_results": 100});
        let r = calendar::events(&client, &args)?;
        Ok(r["events"].as_array().cloned().unwrap_or_default())
    };
    assemble(
        &all,
        p["account"].as_str(),
        &email,
        &Fetchers {
            mail: &mail,
            calendar: &cal,
        },
    )
}

/// `crm_gmail_message {account, messageId}`.
pub fn gmail_message(ctx: &Context, p: &Value) -> Result<Value, String> {
    let message_id = p["messageId"]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or("supply messageId")?;
    let account = resolve_account(
        &ctx.root,
        Some(p["account"].as_str().ok_or("supply account")?),
    )?;
    gmail::util::require_service(&ctx.root, &account, Service::Gmail)?;
    let client = GoogleClient::with_context(ctx.clone(), &account);
    let m = gmail::read(&client, Some(message_id), None)?;
    let addrs = |k: &str| parse_addresses(m[k].as_str().unwrap_or(""));
    let from = m["from"]
        .as_str()
        .map(parse_from)
        .map(|(n, e)| json!({"name": n.unwrap_or_default(), "email": e}))
        .unwrap_or(json!({"name": "", "email": ""}));
    let thread_id = m["threadId"].as_str().unwrap_or("");
    Ok(json!({
        "id": m["id"], "threadId": m["threadId"], "subject": m["subject"].as_str().unwrap_or(""),
        "from": from, "to": addrs("to"), "cc": addrs("cc"),
        "date": email_date_ms(m["date"].as_str(), &Value::Null),
        "body": cap_chars(m["body"].as_str().unwrap_or(""), MAX_BODY).0,
        "htmlLink": format!("https://mail.google.com/mail/u/0/#all/{}", enc(thread_id)),
    }))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::google::test_support::{Response, TestEnv};

    fn acct(email: &str, services: &[Service], status: AccountStatus) -> Account {
        Account {
            email: email.into(),
            name: "".into(),
            services: services.to_vec(),
            status,
            last_error: Some("revoked".into()),
            connected_at: "".into(),
        }
    }

    #[test]
    fn direction_is_case_insensitive() {
        assert_eq!(direction("Me@X.com", "me@x.com"), "sent");
        assert_eq!(direction("bob@y.com", "me@x.com"), "received");
    }

    #[test]
    fn attendee_filter() {
        let e = json!({"attendees":[{"email":"Bob@Y.com"}],"organizer":{"email":"org@x.com"}});
        assert_eq!(event_match(&e, "bob@y.com"), EventMatch::Attendee);
        assert_eq!(event_match(&e, "org@x.com"), EventMatch::Organizer);
        assert_eq!(event_match(&e, "zed@y.com"), EventMatch::None);
    }

    #[test]
    fn date_parsing() {
        assert_eq!(
            email_date_ms(Some("Tue, 1 Jul 2025 10:00:00 +0000 (UTC)"), &Value::Null),
            1_751_364_000_000
        );
        assert_eq!(
            email_date_ms(Some("garbage"), &json!("1751364000000")),
            1_751_364_000_000
        );
        assert_eq!(email_date_ms(None, &json!(5)), 5);
        assert_eq!(email_date_ms(None, &Value::Null), 0);
    }

    #[test]
    fn event_times() {
        assert_eq!(
            event_time_ms(&json!({"dateTime":"2025-07-01T12:00:00+02:00"})),
            Some((1_751_364_000_000, false))
        );
        assert_eq!(
            event_time_ms(&json!({"date":"2025-07-01"})),
            Some((1_751_328_000_000, true))
        );
        assert_eq!(event_time_ms(&json!({})), None);
    }

    #[test]
    fn address_lists_split_on_commas_outside_quotes() {
        let a = parse_addresses("a@x.com, \"Doe, Jo\" <Jo@Y.com>");
        assert_eq!(
            a,
            vec![
                json!({"name":"","email":"a@x.com"}),
                json!({"name":"Doe, Jo","email":"jo@y.com"})
            ]
        );
        assert!(parse_addresses("").is_empty());
    }

    #[test]
    fn no_accounts_is_connected_false() {
        let env = TestEnv::new(|_| Response::json(500, json!({})));
        let out = contact_history(&env.ctx, &json!({"email":"a@b.com"})).unwrap();
        assert_eq!(
            out,
            json!({"connected":false,"accounts":[],"emails":[],"meetings":[],"errors":[]})
        );
        assert_eq!(
            contact_history(&env.ctx, &json!({"email":"  "})).unwrap_err(),
            "supply email"
        );
    }

    #[test]
    fn every_service_failed_is_loud_not_empty() {
        let all = [acct(
            "me@x.com",
            &[Service::Gmail, Service::Calendar],
            AccountStatus::Ok,
        )];
        let mail = |_: &str, _: &str| Err("Google API error: HTTP 403 quota".to_string());
        let cal = |_: &str, _: &str| Err("Google API error: HTTP 500 boom".to_string());
        let out = assemble(
            &all,
            None,
            "bob@y.com",
            &Fetchers {
                mail: &mail,
                calendar: &cal,
            },
        )
        .unwrap();
        assert_eq!(out["connected"], true);
        assert_eq!(out["emails"], json!([]));
        assert_eq!(out["errors"].as_array().unwrap().len(), 2);
        assert!(out["errors"][0]["message"]
            .as_str()
            .unwrap()
            .contains("403"));
    }

    #[test]
    fn partial_failure_keeps_other_results_and_reauth_is_an_error() {
        let all = [
            acct(
                "me@x.com",
                &[Service::Gmail, Service::Calendar],
                AccountStatus::Ok,
            ),
            acct("old@x.com", &[Service::Gmail], AccountStatus::NeedsReauth),
        ];
        let mail = |_: &str, _: &str| {
            Ok(vec![
                json!({"id":"1","threadId":"t","from":"Bob <bob@y.com>","to":"me@x.com","date":"Tue, 1 Jul 2025 10:00:00 +0000"}),
                json!({"id":"2","threadId":"t","from":"me@x.com","to":"Bob <bob@y.com>","cc":"c@z.com","date":"Wed, 2 Jul 2025 10:00:00 +0000"}),
            ])
        };
        let cal = |_: &str, _: &str| Err("calendar down".to_string());
        let out = assemble(
            &all,
            None,
            "bob@y.com",
            &Fetchers {
                mail: &mail,
                calendar: &cal,
            },
        )
        .unwrap();
        let emails = out["emails"].as_array().unwrap();
        assert_eq!(emails.len(), 2);
        assert_eq!(emails[0]["id"], "2");
        assert_eq!(emails[0]["direction"], "sent");
        assert_eq!(emails[1]["direction"], "received");
        let errs = out["errors"].as_array().unwrap();
        assert!(errs
            .iter()
            .any(|e| e["service"] == "calendar" && e["message"] == "calendar down"));
        assert!(errs.iter().any(|e| e["account"] == "old@x.com"
            && e["message"].as_str().unwrap().contains("reconnected")));
        assert_eq!(out["accounts"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn meetings_are_filtered_and_sorted() {
        let all = [acct("me@x.com", &[Service::Calendar], AccountStatus::Ok)];
        let mail = |_: &str, _: &str| Ok(vec![]);
        let cal = |_: &str, _: &str| {
            Ok(vec![
                json!({"id":"a","summary":"Old","start":{"date":"2025-01-01"},"end":{"date":"2025-01-02"},"attendees":[{"email":"BOB@y.com","displayName":"Bob","responseStatus":"accepted"}]}),
                json!({"id":"b","summary":"New","start":{"dateTime":"2025-07-01T12:00:00+02:00"},"end":{"dateTime":"2025-07-01T13:00:00+02:00"},"organizer":{"email":"bob@y.com"},"attendees":[]}),
                json!({"id":"c","summary":"Other","start":{"date":"2025-03-01"},"end":{"date":"2025-03-02"},"attendees":[{"email":"zed@y.com"}]}),
            ])
        };
        let out = assemble(
            &all,
            Some("ME@x.com"),
            "bob@y.com",
            &Fetchers {
                mail: &mail,
                calendar: &cal,
            },
        )
        .unwrap();
        let m = out["meetings"].as_array().unwrap();
        assert_eq!(
            m.iter()
                .map(|x| x["id"].as_str().unwrap())
                .collect::<Vec<_>>(),
            ["b", "a"]
        );
        assert_eq!(m[1]["allDay"], true);
        assert_eq!(m[1]["attendees"][0]["name"], "Bob");
        // The gmail service is not granted: that is reported, not silently empty.
        assert!(out["errors"]
            .as_array()
            .unwrap()
            .iter()
            .any(|e| e["service"] == "gmail"));
    }

    #[test]
    fn unknown_requested_account_errors() {
        let all = [acct("me@x.com", &[Service::Gmail], AccountStatus::Ok)];
        let f = |_: &str, _: &str| Ok(vec![]);
        let err = assemble(
            &all,
            Some("nobody@x.com"),
            "bob@y.com",
            &Fetchers {
                mail: &f,
                calendar: &f,
            },
        )
        .unwrap_err();
        assert!(err.contains("not connected"));
    }
}
