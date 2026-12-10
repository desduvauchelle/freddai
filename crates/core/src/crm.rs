//! Persisted CRM: contacts and activities (notes, tasks, calls, meetings, emails).
//!
//! Storage: `<root>/crm/contacts.json` and `<root>/crm/activities.json`, written atomically with
//! private file mode. One static lock serialises every read-modify-write. A missing file is an
//! empty list; a corrupt file is a loud error naming the path (never silently reset).

use crate::google::store::write_atomic;
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    fs,
    path::{Path, PathBuf},
    sync::{Mutex, MutexGuard},
};

type R<T> = Result<T, String>;

/// Host methods that only the desktop process may call (CRM writes).
pub const DESKTOP_ONLY: [&str; 6] = [
    "crm_save_contact",
    "crm_archive_contact",
    "crm_delete_contact",
    "crm_add_activity",
    "crm_update_activity",
    "crm_delete_activity",
];
/// Host methods companions may call too (reads).
pub const COMPANION_ALLOWED: [&str; 2] = ["crm_list_contacts", "crm_get_contact"];

static LOCK: Mutex<()> = Mutex::new(());

fn lock() -> MutexGuard<'static, ()> {
    LOCK.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

fn short_id(prefix: &str) -> String {
    format!(
        "{prefix}-{}",
        &uuid::Uuid::new_v4().simple().to_string()[..12]
    )
}

// ------------------------------------------------------------------ model

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Contact {
    pub id: String,
    pub first_name: String,
    pub last_name: String,
    pub email: Option<String>,
    pub phone: Option<String>,
    pub company: Option<String>,
    pub job_title: Option<String>,
    pub linkedin: Option<String>,
    pub location: Option<String>,
    pub source: Option<String>,
    pub owner: Option<String>,
    #[serde(default)]
    pub tags: Vec<String>,
    pub notes: Option<String>,
    #[serde(default)]
    pub do_not_contact: bool,
    pub created_at: i64,
    pub updated_at: i64,
    pub archived_at: Option<i64>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ActivityKind {
    Note,
    Task,
    Call,
    Meeting,
    Email,
}

impl ActivityKind {
    fn parse(s: &str) -> R<Self> {
        match s.trim().to_lowercase().as_str() {
            "note" => Ok(Self::Note),
            "task" => Ok(Self::Task),
            "call" => Ok(Self::Call),
            "meeting" => Ok(Self::Meeting),
            "email" => Ok(Self::Email),
            other => Err(format!(
                "supply kind as note, task, call, meeting or email (got \"{other}\")"
            )),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Activity {
    pub id: String,
    pub contact_id: String,
    pub kind: ActivityKind,
    pub title: Option<String>,
    pub body: Option<String>,
    pub at: i64,
    pub due_at: Option<i64>,
    pub completed_at: Option<i64>,
    pub duration_min: Option<i64>,
    #[serde(default)]
    pub attendees: Vec<String>,
    #[serde(default)]
    pub important: bool,
    pub direction: Option<String>,
    pub created_by: String,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ContactListItem {
    pub contact: Contact,
    pub next_task: Option<Activity>,
    pub last_activity: Option<Activity>,
    pub open_task_count: i64,
}

#[derive(Serialize, Deserialize)]
struct ContactsFile {
    version: u32,
    contacts: Vec<Contact>,
}
#[derive(Serialize, Deserialize)]
struct ActivitiesFile {
    version: u32,
    activities: Vec<Activity>,
}

// ------------------------------------------------------------------ storage

fn contacts_path(root: &Path) -> PathBuf {
    root.join("crm").join("contacts.json")
}
fn activities_path(root: &Path) -> PathBuf {
    root.join("crm").join("activities.json")
}

fn read_file<T: for<'de> Deserialize<'de>>(path: &Path, empty: T) -> R<T> {
    match fs::read_to_string(path) {
        Ok(t) if t.trim().is_empty() => Ok(empty),
        Ok(t) => serde_json::from_str(&t).map_err(|e| {
            format!(
                "CRM file {} is corrupt ({e}). Fix or move it aside; it was not modified.",
                path.display()
            )
        }),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(empty),
        Err(e) => Err(format!("Cannot read {}: {e}", path.display())),
    }
}

fn read_contacts(root: &Path) -> R<Vec<Contact>> {
    Ok(read_file(
        &contacts_path(root),
        ContactsFile {
            version: 1,
            contacts: vec![],
        },
    )?
    .contacts)
}
fn read_activities(root: &Path) -> R<Vec<Activity>> {
    Ok(read_file(
        &activities_path(root),
        ActivitiesFile {
            version: 1,
            activities: vec![],
        },
    )?
    .activities)
}
fn write_contacts(root: &Path, contacts: Vec<Contact>) -> R<()> {
    let bytes = serde_json::to_vec_pretty(&ContactsFile {
        version: 1,
        contacts,
    })
    .map_err(|e| e.to_string())?;
    write_atomic(&contacts_path(root), &bytes, true)
}
fn write_activities(root: &Path, activities: Vec<Activity>) -> R<()> {
    let bytes = serde_json::to_vec_pretty(&ActivitiesFile {
        version: 1,
        activities,
    })
    .map_err(|e| e.to_string())?;
    write_atomic(&activities_path(root), &bytes, true)
}

// ------------------------------------------------------------------ helpers

fn norm_email(s: &str) -> String {
    s.trim().to_lowercase()
}

/// Trimmed string or None when blank.
fn clean(s: &str) -> Option<String> {
    let t = s.trim();
    (!t.is_empty()).then(|| t.to_owned())
}

fn opt_str(v: &Value, key: &str) -> R<Option<String>> {
    match v {
        Value::Null => Ok(None),
        Value::String(s) => Ok(clean(s)),
        _ => Err(format!("{key} must be a string or null")),
    }
}

fn opt_i64(v: &Value, key: &str) -> R<Option<i64>> {
    match v {
        Value::Null => Ok(None),
        Value::Number(n) => n
            .as_i64()
            .or_else(|| n.as_f64().map(|f| f as i64))
            .map(Some)
            .ok_or_else(|| format!("{key} must be a number")),
        _ => Err(format!("{key} must be a number or null")),
    }
}

fn str_list(v: &Value, key: &str) -> R<Vec<String>> {
    match v {
        Value::Null => Ok(vec![]),
        Value::Array(a) => {
            let mut out: Vec<String> = Vec::new();
            for x in a {
                let s = x
                    .as_str()
                    .ok_or_else(|| format!("{key} must be an array of strings"))?;
                if let Some(s) = clean(s) {
                    if !out.iter().any(|o| o.eq_ignore_ascii_case(&s)) {
                        out.push(s);
                    }
                }
            }
            Ok(out)
        }
        _ => Err(format!("{key} must be an array of strings")),
    }
}

fn as_object<'a>(v: &'a Value, what: &str) -> R<&'a Map<String, Value>> {
    v.as_object()
        .ok_or_else(|| format!("supply {what} as an object"))
}

fn dup_email(contacts: &[Contact], email: &str, except: Option<&str>) -> R<()> {
    if let Some(c) = contacts.iter().find(|c| {
        c.archived_at.is_none()
            && Some(c.id.as_str()) != except
            && c.email.as_deref() == Some(email)
    }) {
        return Err(format!(
            "A contact with email {email} already exists (id {})",
            c.id
        ));
    }
    Ok(())
}

const CONTACT_KEYS: [&str; 14] = [
    "id",
    "firstName",
    "lastName",
    "email",
    "phone",
    "company",
    "jobTitle",
    "linkedin",
    "location",
    "source",
    "owner",
    "tags",
    "notes",
    "doNotContact",
];

fn apply_contact_fields(c: &mut Contact, o: &Map<String, Value>) -> R<()> {
    for (k, v) in o {
        match k.as_str() {
            "id" => {}
            "firstName" => c.first_name = opt_str(v, k)?.unwrap_or_default(),
            "lastName" => c.last_name = opt_str(v, k)?.unwrap_or_default(),
            "email" => c.email = opt_str(v, k)?.map(|e| norm_email(&e)),
            "phone" => c.phone = opt_str(v, k)?,
            "company" => c.company = opt_str(v, k)?,
            "jobTitle" => c.job_title = opt_str(v, k)?,
            "linkedin" => c.linkedin = opt_str(v, k)?,
            "location" => c.location = opt_str(v, k)?,
            "source" => c.source = opt_str(v, k)?,
            "owner" => c.owner = opt_str(v, k)?,
            "notes" => {
                c.notes = match v {
                    Value::Null => None,
                    Value::String(s) => (!s.trim().is_empty()).then(|| s.clone()),
                    _ => return Err("notes must be a string or null".into()),
                }
            }
            "tags" => c.tags = str_list(v, k)?,
            "doNotContact" => {
                c.do_not_contact = match v {
                    Value::Null => false,
                    Value::Bool(b) => *b,
                    _ => return Err("doNotContact must be a boolean".into()),
                }
            }
            other => return Err(format!("unknown field {other}")),
        }
    }
    Ok(())
}

fn is_open_task(a: &Activity) -> bool {
    a.kind == ActivityKind::Task && a.completed_at.is_none()
}

fn find_contact<'a>(
    contacts: &'a [Contact],
    id: Option<&str>,
    email: Option<&str>,
) -> R<&'a Contact> {
    if let Some(id) = id.map(str::trim).filter(|s| !s.is_empty()) {
        return contacts
            .iter()
            .find(|c| c.id == id)
            .ok_or_else(|| format!("No contact with id {id}"));
    }
    if let Some(email) = email.map(norm_email).filter(|s| !s.is_empty()) {
        return contacts
            .iter()
            .find(|c| c.email.as_deref() == Some(email.as_str()) && c.archived_at.is_none())
            .or_else(|| {
                contacts
                    .iter()
                    .find(|c| c.email.as_deref() == Some(email.as_str()))
            })
            .ok_or_else(|| format!("No contact with email {email}"));
    }
    Err("supply id or email".into())
}

fn matches_query(c: &Contact, q: &str) -> bool {
    let q = q.trim().to_lowercase();
    if q.is_empty() {
        return true;
    }
    let has = |s: &str| s.to_lowercase().contains(&q);
    has(&c.first_name)
        || has(&c.last_name)
        || has(&format!("{} {}", c.first_name, c.last_name))
        || c.email.as_deref().is_some_and(has)
        || c.company.as_deref().is_some_and(has)
        || c.tags.iter().any(|t| has(t))
}

// ------------------------------------------------------------------ operations

pub fn list_contacts(
    root: &Path,
    query: Option<&str>,
    include_archived: bool,
) -> R<Vec<ContactListItem>> {
    let _g = lock();
    let contacts = read_contacts(root)?;
    let activities = read_activities(root)?;
    let now = now_ms();
    let mut items: Vec<ContactListItem> = contacts
        .into_iter()
        .filter(|c| include_archived || c.archived_at.is_none())
        .filter(|c| query.map_or(true, |q| matches_query(c, q)))
        .map(|contact| {
            let mine: Vec<&Activity> = activities
                .iter()
                .filter(|a| a.contact_id == contact.id)
                .collect();
            let mut open: Vec<&Activity> =
                mine.iter().copied().filter(|a| is_open_task(a)).collect();
            open.sort_by_key(|a| (a.due_at.is_none(), a.due_at.unwrap_or(0), a.at));
            let last_activity = mine
                .iter()
                .copied()
                .filter(|a| !is_open_task(a))
                .max_by_key(|a| a.at)
                .cloned();
            ContactListItem {
                open_task_count: open.len() as i64,
                next_task: open.first().map(|a| (*a).clone()),
                last_activity,
                contact,
            }
        })
        .collect();
    let overdue = |i: &ContactListItem| {
        i.next_task
            .as_ref()
            .and_then(|t| t.due_at)
            .is_some_and(|d| d < now)
    };
    let recency = |i: &ContactListItem| {
        i.last_activity
            .as_ref()
            .map_or(i.contact.updated_at, |a| a.at)
    };
    items.sort_by(|a, b| {
        overdue(b)
            .cmp(&overdue(a))
            .then_with(|| recency(b).cmp(&recency(a)))
    });
    Ok(items)
}

pub fn get_contact(
    root: &Path,
    id: Option<&str>,
    email: Option<&str>,
) -> R<(Contact, Vec<Activity>)> {
    let _g = lock();
    let contacts = read_contacts(root)?;
    let c = find_contact(&contacts, id, email)?.clone();
    let mut acts: Vec<Activity> = read_activities(root)?
        .into_iter()
        .filter(|a| a.contact_id == c.id)
        .collect();
    acts.sort_by(|a, b| {
        b.at.cmp(&a.at)
            .then_with(|| b.created_at.cmp(&a.created_at))
    });
    Ok((c, acts))
}

pub fn save_contact(root: &Path, input: &Value) -> R<Contact> {
    let o = as_object(input, "contact")?;
    for k in o.keys() {
        if !CONTACT_KEYS.contains(&k.as_str()) {
            return Err(format!("unknown field {k}"));
        }
    }
    let _g = lock();
    let mut contacts = read_contacts(root)?;
    let now = now_ms();
    let id = o
        .get("id")
        .and_then(Value::as_str)
        .map(str::trim)
        .filter(|s| !s.is_empty());
    if o.get("id").is_some_and(|v| !v.is_null() && !v.is_string()) {
        return Err("id must be a string".into());
    }
    let saved = match id {
        None => {
            let mut c = Contact {
                id: short_id("ct"),
                first_name: String::new(),
                last_name: String::new(),
                email: None,
                phone: None,
                company: None,
                job_title: None,
                linkedin: None,
                location: None,
                source: None,
                owner: None,
                tags: vec![],
                notes: None,
                do_not_contact: false,
                created_at: now,
                updated_at: now,
                archived_at: None,
            };
            apply_contact_fields(&mut c, o)?;
            if c.first_name.is_empty() && c.email.is_none() {
                return Err("supply firstName or email".into());
            }
            if let Some(e) = &c.email {
                dup_email(&contacts, e, None)?;
            }
            contacts.push(c.clone());
            c
        }
        Some(id) => {
            let idx = contacts
                .iter()
                .position(|c| c.id == id)
                .ok_or_else(|| format!("No contact with id {id}"))?;
            let mut c = contacts[idx].clone();
            apply_contact_fields(&mut c, o)?;
            if c.first_name.is_empty() && c.email.is_none() {
                return Err("supply firstName or email".into());
            }
            if let Some(e) = &c.email {
                if c.archived_at.is_none() {
                    dup_email(&contacts, e, Some(id))?;
                }
            }
            c.updated_at = now;
            contacts[idx] = c.clone();
            c
        }
    };
    write_contacts(root, contacts)?;
    Ok(saved)
}

pub fn archive_contact(root: &Path, id: &str, archived: bool) -> R<Contact> {
    let _g = lock();
    let mut contacts = read_contacts(root)?;
    let idx = contacts
        .iter()
        .position(|c| c.id == id)
        .ok_or_else(|| format!("No contact with id {id}"))?;
    if !archived {
        if let Some(e) = contacts[idx].email.clone() {
            dup_email(&contacts, &e, Some(id))?;
        }
    }
    let now = now_ms();
    contacts[idx].archived_at = archived.then_some(now);
    contacts[idx].updated_at = now;
    let c = contacts[idx].clone();
    write_contacts(root, contacts)?;
    Ok(c)
}

pub fn delete_contact(root: &Path, id: &str) -> R<()> {
    let _g = lock();
    let mut contacts = read_contacts(root)?;
    let before = contacts.len();
    contacts.retain(|c| c.id != id);
    if contacts.len() == before {
        return Err(format!("No contact with id {id}"));
    }
    let mut acts = read_activities(root)?;
    acts.retain(|a| a.contact_id != id);
    // Activities first: if the second write fails, the contact remains and the delete can be retried.
    write_activities(root, acts)?;
    write_contacts(root, contacts)
}

pub fn add_activity(root: &Path, input: &Value) -> R<Activity> {
    let o = as_object(input, "activity")?;
    const KEYS: [&str; 11] = [
        "contactId",
        "kind",
        "title",
        "body",
        "at",
        "dueAt",
        "durationMin",
        "attendees",
        "important",
        "direction",
        "createdBy",
    ];
    for k in o.keys() {
        if !KEYS.contains(&k.as_str()) {
            return Err(format!("unknown field {k}"));
        }
    }
    let get = |k: &str| o.get(k).unwrap_or(&Value::Null);
    let contact_id = opt_str(get("contactId"), "contactId")?.ok_or("missing contactId")?;
    let kind = ActivityKind::parse(opt_str(get("kind"), "kind")?.as_deref().unwrap_or(""))?;
    let title = opt_str(get("title"), "title")?;
    let body = match get("body") {
        Value::String(s) => (!s.trim().is_empty()).then(|| s.clone()),
        Value::Null => None,
        _ => return Err("body must be a string or null".into()),
    };
    match kind {
        ActivityKind::Note => {
            if body.is_none() {
                return Err("supply body for a note".into());
            }
        }
        _ => {
            if title.is_none() {
                return Err(format!(
                    "supply title for a {}",
                    format!("{:?}", kind).to_lowercase()
                ));
            }
        }
    }
    let direction = opt_str(get("direction"), "direction")?.map(|d| d.to_lowercase());
    if let Some(d) = &direction {
        if kind != ActivityKind::Email {
            return Err("supply direction only for email activities".into());
        }
        if d != "sent" && d != "received" {
            return Err("supply direction as sent or received".into());
        }
    }
    let created_by = match opt_str(get("createdBy"), "createdBy")?.as_deref() {
        None | Some("user") => "user",
        Some("agent") => "agent",
        Some(_) => return Err("supply createdBy as user or agent".into()),
    };
    let now = now_ms();
    let a = Activity {
        id: short_id("act"),
        contact_id: contact_id.clone(),
        kind,
        title,
        body,
        at: opt_i64(get("at"), "at")?.unwrap_or(now),
        due_at: opt_i64(get("dueAt"), "dueAt")?,
        completed_at: None,
        duration_min: opt_i64(get("durationMin"), "durationMin")?,
        attendees: str_list(get("attendees"), "attendees")?,
        important: get("important").as_bool().unwrap_or(false),
        direction,
        created_by: created_by.into(),
        created_at: now,
        updated_at: now,
    };
    let _g = lock();
    let mut contacts = read_contacts(root)?;
    let idx = contacts
        .iter()
        .position(|c| c.id == contact_id)
        .ok_or_else(|| format!("No contact with id {contact_id}"))?;
    let mut acts = read_activities(root)?;
    acts.push(a.clone());
    write_activities(root, acts)?;
    contacts[idx].updated_at = now;
    write_contacts(root, contacts)?;
    Ok(a)
}

pub fn update_activity(root: &Path, id: &str, patch: &Value) -> R<Activity> {
    let o = as_object(patch, "patch")?;
    let _g = lock();
    let mut acts = read_activities(root)?;
    let idx = acts
        .iter()
        .position(|a| a.id == id)
        .ok_or_else(|| format!("No activity with id {id}"))?;
    let mut a = acts[idx].clone();
    for (k, v) in o {
        match k.as_str() {
            "title" => a.title = opt_str(v, k)?,
            "body" => {
                a.body = match v {
                    Value::Null => None,
                    Value::String(s) => (!s.trim().is_empty()).then(|| s.clone()),
                    _ => return Err("body must be a string or null".into()),
                }
            }
            "at" => a.at = opt_i64(v, k)?.ok_or("at cannot be null")?,
            "dueAt" => a.due_at = opt_i64(v, k)?,
            "completedAt" => a.completed_at = opt_i64(v, k)?,
            "durationMin" => a.duration_min = opt_i64(v, k)?,
            "attendees" => a.attendees = str_list(v, k)?,
            "important" => {
                a.important = match v {
                    Value::Null => false,
                    Value::Bool(b) => *b,
                    _ => return Err("important must be a boolean".into()),
                }
            }
            other => return Err(format!("unknown patch field {other}")),
        }
    }
    a.updated_at = now_ms();
    acts[idx] = a.clone();
    write_activities(root, acts)?;
    Ok(a)
}

pub fn delete_activity(root: &Path, id: &str) -> R<()> {
    let _g = lock();
    let mut acts = read_activities(root)?;
    let before = acts.len();
    acts.retain(|a| a.id != id);
    if acts.len() == before {
        return Err(format!("No activity with id {id}"));
    }
    write_activities(root, acts)
}

// ------------------------------------------------------------------ host methods

pub fn is_host_command(method: &str) -> bool {
    DESKTOP_ONLY.contains(&method) || COMPANION_ALLOWED.contains(&method)
}

fn id_param<'a>(p: &'a Value, key: &str) -> R<&'a str> {
    p[key]
        .as_str()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| format!("missing {key}"))
}

/// Entry point used by `host::dispatch` for the `crm_*` methods.
pub fn host_call(root: &Path, method: &str, p: &Value) -> R<Value> {
    match method {
        "crm_list_contacts" => Ok(
            json!({"items": list_contacts(root, p["query"].as_str(), p["includeArchived"].as_bool().unwrap_or(false))?}),
        ),
        "crm_get_contact" => {
            let (contact, activities) = get_contact(root, p["id"].as_str(), p["email"].as_str())?;
            Ok(json!({"contact": contact, "activities": activities}))
        }
        "crm_save_contact" => Ok(json!(save_contact(root, &p["contact"])?)),
        "crm_archive_contact" => Ok(json!(archive_contact(
            root,
            id_param(p, "id")?,
            p["archived"].as_bool().ok_or("missing archived")?
        )?)),
        "crm_delete_contact" => {
            delete_contact(root, id_param(p, "id")?).map(|_| json!({"deleted": true}))
        }
        "crm_add_activity" => Ok(json!(add_activity(root, p)?)),
        "crm_update_activity" => Ok(json!(update_activity(
            root,
            id_param(p, "id")?,
            &p["patch"]
        )?)),
        "crm_delete_activity" => {
            delete_activity(root, id_param(p, "id")?).map(|_| json!({"deleted": true}))
        }
        other => Err(format!("Unknown CRM method {other}")),
    }
}

// ------------------------------------------------------------------ tests

#[cfg(test)]
mod tests {
    use super::*;

    fn root() -> PathBuf {
        let p = std::env::temp_dir().join(format!(
            "freddai-crm-test-{}",
            uuid::Uuid::new_v4().simple()
        ));
        fs::create_dir_all(&p).unwrap();
        p
    }
    fn mk(root: &Path, v: Value) -> Contact {
        save_contact(root, &v).unwrap()
    }
    fn task(root: &Path, cid: &str, title: &str, due: Option<i64>) -> Activity {
        add_activity(
            root,
            &json!({"contactId": cid, "kind": "task", "title": title, "dueAt": due}),
        )
        .unwrap()
    }

    #[test]
    fn create_list_get_roundtrip() {
        let r = root();
        let c = mk(
            &r,
            json!({"firstName": "Maya", "lastName": "Lee", "email": "maya@x.com", "tags": ["vip"]}),
        );
        assert!(c.id.starts_with("ct-") && c.id.len() == 15);
        let items = list_contacts(&r, None, false).unwrap();
        assert_eq!(items.len(), 1);
        assert_eq!(items[0].contact, c);
        let (got, acts) = get_contact(&r, Some(&c.id), None).unwrap();
        assert_eq!(got, c);
        assert!(acts.is_empty());
        let v = host_call(&r, "crm_get_contact", &json!({"id": c.id})).unwrap();
        assert_eq!(v["contact"]["phone"], Value::Null);
        assert_eq!(v["contact"]["doNotContact"], false);
        assert!(get_contact(&r, Some("ct-nope"), None)
            .unwrap_err()
            .contains("No contact with id ct-nope"));
        assert!(get_contact(&r, None, Some("zz@x.com"))
            .unwrap_err()
            .contains("No contact with email zz@x.com"));
        assert_eq!(
            get_contact(&r, None, None).unwrap_err(),
            "supply id or email"
        );
        assert_eq!(
            save_contact(&r, &json!({"lastName": "Only"})).unwrap_err(),
            "supply firstName or email"
        );
    }

    #[test]
    fn duplicate_email_rejected() {
        let r = root();
        let a = mk(&r, json!({"email": "a@x.com"}));
        let e = save_contact(&r, &json!({"email": "A@X.com "})).unwrap_err();
        assert!(e.contains("already exists") && e.contains(&a.id), "{e}");
        let b = mk(&r, json!({"email": "b@x.com"}));
        let e = save_contact(&r, &json!({"id": b.id, "email": "a@x.com"})).unwrap_err();
        assert!(e.contains("already exists"), "{e}");
    }

    #[test]
    fn update_null_clears_and_untouched_keys_stay() {
        let r = root();
        let c = mk(
            &r,
            json!({"firstName": "Maya", "company": "Acme", "phone": "123"}),
        );
        let u = save_contact(&r, &json!({"id": c.id, "company": null})).unwrap();
        assert_eq!(u.company, None);
        assert_eq!(u.phone.as_deref(), Some("123"));
        assert_eq!(u.first_name, "Maya");
        assert!(u.updated_at >= c.updated_at);
    }

    #[test]
    fn unknown_field_rejected() {
        let r = root();
        assert_eq!(
            save_contact(&r, &json!({"firstName": "A", "bogus": 1})).unwrap_err(),
            "unknown field bogus"
        );
        let c = mk(&r, json!({"firstName": "A"}));
        assert_eq!(
            save_contact(&r, &json!({"id": c.id, "bogus": 1})).unwrap_err(),
            "unknown field bogus"
        );
        let a = task(&r, &c.id, "t", None);
        assert!(update_activity(&r, &a.id, &json!({"nope": 1}))
            .unwrap_err()
            .contains("unknown patch field nope"));
    }

    #[test]
    fn task_is_next_task_then_completes_into_last_activity() {
        let r = root();
        let c = mk(&r, json!({"firstName": "Maya"}));
        let t = task(&r, &c.id, "Send deck", Some(now_ms() + 100_000));
        let it = &list_contacts(&r, None, false).unwrap()[0];
        assert_eq!(it.open_task_count, 1);
        assert_eq!(it.next_task.as_ref().unwrap().id, t.id);
        assert!(it.last_activity.is_none());
        update_activity(&r, &t.id, &json!({"completedAt": now_ms()})).unwrap();
        let it = &list_contacts(&r, None, false).unwrap()[0];
        assert_eq!(it.open_task_count, 0);
        assert!(it.next_task.is_none());
        assert_eq!(it.last_activity.as_ref().unwrap().id, t.id);
        let re = update_activity(&r, &t.id, &json!({"completedAt": null})).unwrap();
        assert_eq!(re.completed_at, None);
        assert_eq!(
            list_contacts(&r, None, false).unwrap()[0].open_task_count,
            1
        );
    }

    #[test]
    fn overdue_sorts_first() {
        let r = root();
        let calm = mk(&r, json!({"firstName": "Calm"}));
        add_activity(
            &r,
            &json!({"contactId": calm.id, "kind": "note", "body": "hi"}),
        )
        .unwrap();
        let late = mk(&r, json!({"firstName": "Late"}));
        task(&r, &late.id, "overdue", Some(1_000));
        let newer = mk(&r, json!({"firstName": "Newer"}));
        add_activity(&r, &json!({"contactId": newer.id, "kind": "note", "body": "newer", "at": now_ms() + 5_000})).unwrap();
        let names: Vec<_> = list_contacts(&r, None, false)
            .unwrap()
            .into_iter()
            .map(|i| i.contact.first_name)
            .collect();
        assert_eq!(names, vec!["Late", "Newer", "Calm"]);
    }

    #[test]
    fn delete_contact_removes_activities() {
        let r = root();
        let a = mk(&r, json!({"firstName": "A"}));
        let b = mk(&r, json!({"firstName": "B"}));
        task(&r, &a.id, "x", None);
        task(&r, &b.id, "y", None);
        assert_eq!(
            host_call(&r, "crm_delete_contact", &json!({"id": a.id})).unwrap(),
            json!({"deleted": true})
        );
        let acts = read_activities(&r).unwrap();
        assert_eq!(acts.len(), 1);
        assert_eq!(acts[0].contact_id, b.id);
        assert!(get_contact(&r, Some(&a.id), None).is_err());
    }

    #[test]
    fn corrupt_contacts_file_errors_with_path() {
        let r = root();
        fs::create_dir_all(r.join("crm")).unwrap();
        fs::write(contacts_path(&r), "{not json").unwrap();
        let e = list_contacts(&r, None, false).unwrap_err();
        assert!(e.contains("contacts.json"), "{e}");
        assert!(save_contact(&r, &json!({"firstName": "A"}))
            .unwrap_err()
            .contains("contacts.json"));
        assert_eq!(fs::read_to_string(contacts_path(&r)).unwrap(), "{not json");
    }

    #[test]
    fn query_matches_company_and_tag() {
        let r = root();
        mk(&r, json!({"firstName": "A", "company": "Globex Corp"}));
        mk(&r, json!({"firstName": "B", "tags": ["Investor"]}));
        mk(&r, json!({"firstName": "C"}));
        assert_eq!(list_contacts(&r, Some("globex"), false).unwrap().len(), 1);
        assert_eq!(
            list_contacts(&r, Some("INVEST"), false).unwrap()[0]
                .contact
                .first_name,
            "B"
        );
        assert_eq!(list_contacts(&r, Some("zzz"), false).unwrap().len(), 0);
    }

    #[test]
    fn emails_are_normalised() {
        let r = root();
        let c = mk(&r, json!({"email": " Maya@X.com "}));
        assert_eq!(c.email.as_deref(), Some("maya@x.com"));
        assert_eq!(
            get_contact(&r, None, Some(" MAYA@x.com")).unwrap().0.id,
            c.id
        );
    }

    #[test]
    fn activity_validation_and_archive() {
        let r = root();
        let c = mk(&r, json!({"firstName": "A"}));
        for (v, want) in [
            (json!({"contactId": c.id, "kind": "note"}), "supply body"),
            (json!({"contactId": c.id, "kind": "call"}), "supply title"),
            (
                json!({"contactId": c.id, "kind": "call", "title": "x", "direction": "sent"}),
                "supply direction only",
            ),
            (
                json!({"contactId": c.id, "kind": "email", "title": "x", "direction": "up"}),
                "supply direction",
            ),
            (
                json!({"contactId": "ct-nope", "kind": "note", "body": "x"}),
                "No contact with id ct-nope",
            ),
            (json!({"kind": "note", "body": "x"}), "missing contactId"),
        ] {
            let e = add_activity(&r, &v).unwrap_err();
            assert!(e.contains(want), "{e}");
        }
        let a = archive_contact(&r, &c.id, true).unwrap();
        assert!(a.archived_at.is_some());
        assert!(list_contacts(&r, None, false).unwrap().is_empty());
        assert_eq!(list_contacts(&r, None, true).unwrap().len(), 1);
        assert!(archive_contact(&r, &c.id, false)
            .unwrap()
            .archived_at
            .is_none());
    }
}
