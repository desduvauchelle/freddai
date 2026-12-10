//! A scripted in-memory Mail for tests: implements the same JSON protocol as the JavaScript scripts (`scripts.rs`), so all mapping
//! logic above `ScriptRunner` runs without Mail. It also models Gmail's behaviour that an inbox message is ALSO in All Mail.
use super::runner::ScriptRunner;
use mailparse::{parse_mail, MailHeaderMap};
use serde_json::{json, Value};
use std::sync::Mutex;

type R<T> = Result<T, String>;

#[derive(Clone, Debug)]
pub struct FMsg {
    pub account: String,
    pub name: String,
    pub container: Option<String>,
    pub rfc: String,
    pub source: String,
    pub ms: i64,
    pub unread: bool,
    pub num: i64,
}

pub struct FAccount {
    pub id: String,
    pub name: String,
    pub email: String,
    pub kind: String,
    pub host: String,
    pub enabled: bool,
    pub boxes: Vec<(String, Option<String>)>,
}

#[derive(Default)]
pub struct State {
    pub accounts: Vec<FAccount>,
    pub msgs: Vec<FMsg>,
    pub calls: Vec<(String, Value)>,
    /// op -> error text returned instead of running the op.
    pub fail: Vec<(String, String)>,
    /// `move` verification fails: the message does not arrive.
    pub move_is_noop: bool,
    /// Saving a draft gives the new draft no Message-ID.
    pub draft_without_id: bool,
    pub sent: Vec<Value>,
    pub next_num: i64,
}

pub struct FakeMail {
    pub st: Mutex<State>,
}

pub const GMAIL_ACCOUNT: &str = "ACC-GMAIL-0001";
pub const ICLOUD_ACCOUNT: &str = "ACC-ICLOUD-0002";

fn bx(name: &str, container: Option<&str>) -> (String, Option<String>) {
    (name.to_owned(), container.map(str::to_owned))
}

pub fn source(
    rfc: &str,
    from: &str,
    subject: &str,
    refs: Option<&str>,
    irt: Option<&str>,
    body: &str,
) -> String {
    let mut s = format!("From: {from}\nTo: me@example.com\nSubject: {subject}\nMessage-ID: <{rfc}>\nDate: Tue, 05 Mar 2024 14:30:00 +0100\n");
    if let Some(r) = refs {
        s.push_str(&format!("References: {r}\n"));
    }
    if let Some(r) = irt {
        s.push_str(&format!("In-Reply-To: {r}\n"));
    }
    s.push_str(&format!(
        "MIME-Version: 1.0\nContent-Type: text/plain; charset=utf-8\n\n{body}\n"
    ));
    s
}

impl FakeMail {
    /// A Gmail account (All Mail in `[Gmail]`, plus local placeholders) and an iCloud account (Archive).
    pub fn new() -> FakeMail {
        let gmail = FAccount {
            id: GMAIL_ACCOUNT.into(),
            name: "Work".into(),
            email: "me@gmail.com".into(),
            kind: "imap".into(),
            host: "imap.gmail.com".into(),
            enabled: true,
            boxes: vec![
                bx("All Mail", Some("[Gmail]")),
                bx("Drafts", Some("[Gmail]")),
                bx("Sent Mail", Some("[Gmail]")),
                bx("Trash", Some("[Gmail]")),
                bx("Spam", Some("[Gmail]")),
                bx("Trash", None),
                bx("INBOX", None),
            ],
        };
        let icloud = FAccount {
            id: ICLOUD_ACCOUNT.into(),
            name: "iCloud".into(),
            email: "Me@iCloud.com".into(),
            kind: "iCloud".into(),
            host: "imap.mail.me.com".into(),
            enabled: true,
            boxes: vec![
                bx("Archive", None),
                bx("INBOX", None),
                bx("Drafts", None),
                bx("Sent Messages", None),
                bx("Junk", None),
            ],
        };
        let off = FAccount {
            id: "ACC-OFF".into(),
            name: "Disabled".into(),
            email: "off@x.com".into(),
            kind: "imap".into(),
            host: "x".into(),
            enabled: false,
            boxes: vec![],
        };
        FakeMail {
            st: Mutex::new(State {
                accounts: vec![gmail, icloud, off],
                next_num: 100,
                ..Default::default()
            }),
        }
    }

    pub fn with<T>(&self, f: impl FnOnce(&mut State) -> T) -> T {
        f(&mut self.st.lock().unwrap())
    }

    #[allow(clippy::too_many_arguments)]
    pub fn add(
        &self,
        account: &str,
        name: &str,
        container: Option<&str>,
        rfc: &str,
        source: String,
        ms: i64,
        unread: bool,
    ) {
        self.with(|s| {
            s.next_num += 1;
            let num = s.next_num;
            s.msgs.push(FMsg {
                account: account.into(),
                name: name.into(),
                container: container.map(str::to_owned),
                rfc: rfc.into(),
                source,
                ms,
                unread,
                num,
            });
        });
    }

    /// A Gmail message that carries the Inbox label: it is in INBOX and in All Mail.
    pub fn add_gmail_inbox(&self, rfc: &str, source: String, ms: i64, unread: bool) {
        self.add(
            GMAIL_ACCOUNT,
            "INBOX",
            None,
            rfc,
            source.clone(),
            ms,
            unread,
        );
        self.add(
            GMAIL_ACCOUNT,
            "All Mail",
            Some("[Gmail]"),
            rfc,
            source,
            ms,
            unread,
        );
    }

    pub fn fail_op(&self, op: &str, err: &str) {
        self.with(|s| s.fail.push((op.into(), err.into())));
    }

    pub fn calls_of(&self, op: &str) -> Vec<Value> {
        self.with(|s| {
            s.calls
                .iter()
                .filter(|(o, _)| o == op)
                .map(|(_, v)| v.clone())
                .collect()
        })
    }

    pub fn in_box(&self, account: &str, name: &str, container: Option<&str>, rfc: &str) -> bool {
        self.with(|s| {
            s.msgs.iter().any(|m| {
                m.account == account
                    && m.name == name
                    && m.container.as_deref() == container
                    && m.rfc == rfc
            })
        })
    }
}

fn desc(v: &Value) -> (String, Option<String>) {
    (
        v["name"].as_str().unwrap_or("").to_owned(),
        v["container"].as_str().map(str::to_owned),
    )
}

fn hdr(src: &str, name: &str) -> String {
    parse_mail(src.as_bytes())
        .ok()
        .and_then(|p| p.headers.get_first_value(name))
        .unwrap_or_default()
}

fn matches(c: &Value, subj: &str, snd: &str) -> bool {
    let (s, f) = (subj.to_lowercase(), snd.to_lowercase());
    let v = c["v"].as_str().unwrap_or("").to_lowercase();
    match c["t"].as_str().unwrap_or("") {
        "text" => s.contains(&v) || f.contains(&v),
        "from" => f.contains(&v),
        "subject" => s.contains(&v),
        "not" => !matches(&c["c"], subj, snd),
        "and" => c["c"]
            .as_array()
            .unwrap()
            .iter()
            .all(|x| matches(x, subj, snd)),
        "or" => c["c"]
            .as_array()
            .unwrap()
            .iter()
            .any(|x| matches(x, subj, snd)),
        other => panic!("fake: unknown clause {other}"),
    }
}

impl State {
    fn find(&self, account: &str, search: &Value, rfc: &str) -> Option<usize> {
        let all: Vec<(String, Option<String>)> = self
            .msgs
            .iter()
            .filter(|m| m.account == account)
            .map(|m| (m.name.clone(), m.container.clone()))
            .collect();
        for s in search.as_array().into_iter().flatten() {
            let cands: Vec<(String, Option<String>)> =
                if s == "*" { all.clone() } else { vec![desc(s)] };
            for d in cands {
                if let Some(i) = self.msgs.iter().position(|m| {
                    m.account == account
                        && (m.name.clone(), m.container.clone()) == d
                        && m.rfc == rfc
                }) {
                    return Some(i);
                }
            }
        }
        None
    }
    fn acct(&self, id: &str) -> R<&FAccount> {
        self.accounts
            .iter()
            .find(|a| a.id == id)
            .ok_or_else(|| format!("account {id} is not in Mail"))
    }
}

impl ScriptRunner for FakeMail {
    fn run(&self, op: &str, input: &Value) -> R<Value> {
        let mut s = self.st.lock().unwrap();
        s.calls.push((op.to_owned(), input.clone()));
        if let Some((_, e)) = s.fail.iter().find(|(o, _)| o == op) {
            return Err(e.clone());
        }
        let account = input["account"].as_str().unwrap_or("").to_owned();
        match op {
            "accounts" => Ok(
                json!({"accounts": s.accounts.iter().map(|a| json!({"id": a.id, "name": a.name, "type": a.kind, "host": a.host, "emails": [a.email], "enabled": a.enabled})).collect::<Vec<_>>()}),
            ),
            "mailboxes" => {
                let a = s.acct(&account)?;
                Ok(
                    json!({"type": a.kind, "host": a.host, "emails": [a.email], "moveDeletedToTrash": true, "mailboxes": a.boxes.iter().map(|(n, c)| json!({"name": n, "container": c})).collect::<Vec<_>>()}),
                )
            }
            "list" => {
                let b = desc(&input["mailbox"]);
                let excl: Vec<String> = input["exclude"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .flat_map(|d| {
                        let d = desc(d);
                        s.msgs
                            .iter()
                            .filter(|m| {
                                m.account == account && (m.name.clone(), m.container.clone()) == d
                            })
                            .map(|m| m.rfc.clone())
                            .collect::<Vec<_>>()
                    })
                    .collect();
                let after = input["afterMs"].as_i64();
                let before_ms = input["beforeMs"].as_i64();
                let bound = input["before"].as_object().map(|o| {
                    (
                        o["ms"].as_i64().unwrap(),
                        o["rfc"].as_str().unwrap().to_owned(),
                    )
                });
                let clauses = input["clauses"].as_array().cloned().unwrap_or_default();
                let mut rows: Vec<Value> = vec![];
                for m in s
                    .msgs
                    .iter()
                    .filter(|m| m.account == account && (m.name.clone(), m.container.clone()) == b)
                {
                    if after.is_some_and(|a| m.ms <= a)
                        || before_ms.is_some_and(|a| m.ms >= a)
                        || excl.contains(&m.rfc)
                    {
                        continue;
                    }
                    if let Some((bms, brfc)) = &bound {
                        if m.ms > *bms || (m.ms == *bms && m.rfc >= *brfc) {
                            continue;
                        }
                    }
                    let (subj, snd) = (hdr(&m.source, "Subject"), hdr(&m.source, "From"));
                    if !clauses.iter().all(|c| matches(c, &subj, &snd)) {
                        continue;
                    }
                    rows.push(json!({"rfc": m.rfc, "ms": m.ms, "subject": subj, "sender": snd, "unread": m.unread, "id": m.num, "box": input["mailbox"]}));
                }
                rows.sort_by(|a, b| {
                    b["ms"]
                        .as_i64()
                        .cmp(&a["ms"].as_i64())
                        .then(b["rfc"].as_str().cmp(&a["rfc"].as_str()))
                });
                rows.truncate(input["limit"].as_u64().unwrap() as usize + 1);
                Ok(json!({"rows": rows, "skippedWithoutMessageId": 0}))
            }
            "sources" => {
                let items: Vec<Value> = input["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .map(|it| {
                        let d = desc(&it["box"]);
                        match s
                            .msgs
                            .iter()
                            .find(|m| m.account == account && (m.name.clone(), m.container.clone()) == d && m.rfc == it["rfc"].as_str().unwrap())
                        {
                            Some(m) => json!({"rfc": m.rfc, "found": true, "source": m.source, "ms": m.ms, "unread": m.unread}),
                            None => json!({"rfc": it["rfc"], "found": false}),
                        }
                    })
                    .collect();
                Ok(json!({"items": items}))
            }
            "message" => match s.find(&account, &input["search"], input["rfc"].as_str().unwrap()) {
                None => Ok(json!({"found": false})),
                Some(i) => {
                    let m = &s.msgs[i];
                    let mut out = json!({"found": true, "box": {"name": m.name, "container": m.container}, "ms": m.ms, "unread": m.unread});
                    if input["source"] == json!(true) {
                        out["source"] = json!(m.source);
                    }
                    Ok(out)
                }
            },
            "move" => {
                let rfc = input["rfc"].as_str().unwrap().to_owned();
                let Some(i) = s.find(&account, &input["search"], &rfc) else {
                    return Ok(json!({"found": false}));
                };
                let from = (s.msgs[i].name.clone(), s.msgs[i].container.clone());
                let to = desc(&input["to"]);
                let from_j = json!({"name": from.0, "container": from.1});
                if from == to {
                    return Ok(json!({"found": true, "changed": false, "from": from_j}));
                }
                let copy = input["mode"] == json!("copy");
                if !s.move_is_noop {
                    let already = s.msgs.iter().any(|m| {
                        m.account == account
                            && (m.name.clone(), m.container.clone()) == to
                            && m.rfc == rfc
                    });
                    if copy {
                        if !already {
                            let mut c = s.msgs[i].clone();
                            c.name = to.0.clone();
                            c.container = to.1.clone();
                            s.next_num += 1;
                            c.num = s.next_num;
                            s.msgs.push(c);
                        }
                    } else if already {
                        s.msgs.remove(i);
                    } else {
                        s.msgs[i].name = to.0.clone();
                        s.msgs[i].container = to.1.clone();
                    }
                }
                let in_dest = s.msgs.iter().any(|m| {
                    m.account == account
                        && (m.name.clone(), m.container.clone()) == to
                        && m.rfc == rfc
                });
                let in_src = s.msgs.iter().any(|m| {
                    m.account == account
                        && (m.name.clone(), m.container.clone()) == from
                        && m.rfc == rfc
                });
                Ok(
                    json!({"found": true, "changed": true, "from": from_j, "inDestination": in_dest, "stillInSource": in_src}),
                )
            }
            "trash" => {
                let rfc = input["rfc"].as_str().unwrap().to_owned();
                let Some(i) = s.find(&account, &input["search"], &rfc) else {
                    return Ok(json!({"found": false}));
                };
                let from = (s.msgs[i].name.clone(), s.msgs[i].container.clone());
                let trash: Vec<(String, Option<String>)> = input["trash"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .map(desc)
                    .collect();
                let from_j = json!({"name": from.0, "container": from.1});
                if trash.contains(&from) {
                    return Ok(
                        json!({"found": true, "changed": false, "from": from_j, "inTrash": true}),
                    );
                }
                let target = trash
                    .first()
                    .cloned()
                    .unwrap_or(("Deleted Messages".into(), None));
                // Gmail: deleting from INBOX removes the Inbox instance and trashes the message; its All Mail instance goes with it.
                let is_gmail = s.acct(&account)?.host.contains("gmail");
                if is_gmail {
                    s.msgs.retain(|m| !(m.account == account && m.rfc == rfc));
                    let mut c = FMsg {
                        account: account.clone(),
                        name: target.0.clone(),
                        container: target.1.clone(),
                        rfc: rfc.clone(),
                        source: String::new(),
                        ms: 0,
                        unread: false,
                        num: 0,
                    };
                    s.next_num += 1;
                    c.num = s.next_num;
                    c.source = "From: gone@x\nSubject: trashed\n\n".into();
                    s.msgs.push(c);
                } else {
                    s.msgs[i].name = target.0.clone();
                    s.msgs[i].container = target.1.clone();
                }
                Ok(
                    json!({"found": true, "changed": true, "from": from_j, "inTrash": !s.move_is_noop}),
                )
            }
            "mark" => {
                let Some(i) = s.find(&account, &input["search"], input["rfc"].as_str().unwrap())
                else {
                    return Ok(json!({"found": false}));
                };
                s.msgs[i].unread = input["read"] != json!(true);
                Ok(json!({"found": true, "read": !s.msgs[i].unread}))
            }
            "create_mailbox" => {
                let name = input["name"].as_str().unwrap().to_owned();
                let a = s
                    .accounts
                    .iter_mut()
                    .find(|a| a.id == account)
                    .ok_or("no account")?;
                if a.boxes.iter().any(|(n, c)| *n == name && c.is_none()) {
                    return Ok(json!({"created": false, "box": {"name": name, "container": null}}));
                }
                a.boxes.push((name.clone(), None));
                Ok(json!({"created": true, "box": {"name": name, "container": null}}))
            }
            "compose" => {
                let kind = input["kind"].as_str().unwrap().to_owned();
                if kind != "new" {
                    let Some(_) =
                        s.find(&account, &input["search"], input["rfc"].as_str().unwrap())
                    else {
                        return Ok(json!({"found": false}));
                    };
                }
                if input["send"] == json!(true) {
                    s.sent.push(input.clone());
                    return Ok(json!({"found": true, "sent": true}));
                }
                s.next_num += 1;
                let num = s.next_num;
                let rfc = format!("draft-{num}@fake.local");
                let d = desc(&input["drafts"]);
                let src = format!(
                    "From: me@example.com\nSubject: {}\n{}\n{}",
                    input["subject"].as_str().unwrap_or(""),
                    if s.draft_without_id {
                        String::new()
                    } else {
                        format!("Message-ID: <{rfc}>")
                    },
                    input["body"].as_str().unwrap_or("")
                );
                let no_id = s.draft_without_id;
                s.msgs.push(FMsg {
                    account: account.clone(),
                    name: d.0.clone(),
                    container: d.1.clone(),
                    rfc: if no_id { String::new() } else { rfc.clone() },
                    source: src,
                    ms: 0,
                    unread: false,
                    num,
                });
                Ok(
                    json!({"found": true, "sent": false, "saved": true, "newDrafts": 1, "draftRfc": if no_id { "".to_owned() } else { rfc }, "draftBox": input["drafts"]}),
                )
            }
            "delete_draft" => {
                let rfc = input["rfc"].as_str().unwrap().to_owned();
                let d = desc(&input["drafts"]);
                match s.msgs.iter().position(|m| {
                    m.account == account
                        && (m.name.clone(), m.container.clone()) == d
                        && m.rfc == rfc
                }) {
                    None => Ok(json!({"found": false})),
                    Some(i) => {
                        s.msgs.remove(i);
                        Ok(json!({"found": true, "deleted": true}))
                    }
                }
            }
            "sent_scan" => {
                let b = desc(&input["box"]);
                let root = input["root"].as_str().unwrap();
                let after = input["afterMs"].as_i64().unwrap();
                let items: Vec<Value> = s
                    .msgs
                    .iter()
                    .filter(|m| {
                        m.account == account
                            && (m.name.clone(), m.container.clone()) == b
                            && m.ms > after
                    })
                    .filter(|m| {
                        m.rfc == root
                            || hdr(&m.source, "References").contains(root)
                            || hdr(&m.source, "In-Reply-To").contains(root)
                    })
                    .map(|m| json!({"rfc": m.rfc, "ms": m.ms, "id": m.num}))
                    .collect();
                Ok(json!({"items": items}))
            }
            other => Err(format!("fake: unknown op {other}")),
        }
    }
}
