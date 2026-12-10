//! In-memory Gmail for tests: one message store with Gmail's label model (a message has labels; a "mailbox" is a view),
//! UIDs that differ per mailbox (so code cannot assume one UID everywhere), and a tiny `X-GM-RAW` evaluator.
use super::wire::*;
use mailparse::{parse_mail, MailHeaderMap};
use std::{
    collections::HashMap,
    sync::{Arc, Mutex},
    time::Duration,
};

pub const ALL: &str = "[Gmail]/Alle Nachrichten";
pub const DRAFTS: &str = "[Gmail]/Entw\u{fc}rfe";
pub const TRASH: &str = "[Gmail]/Papierkorb";
pub const SENT: &str = "[Gmail]/Gesendet";
pub const SPAM: &str = "[Gmail]/Spam";

#[derive(Clone)]
pub struct FakeMsg {
    pub seq: u32,
    pub msgid: u64,
    pub thrid: u64,
    pub labels: Vec<String>,
    pub flags: Vec<String>,
    pub internal_ms: i64,
    pub raw: Vec<u8>,
}

#[derive(Default)]
pub struct FakeState {
    pub msgs: Vec<FakeMsg>,
    pub user_labels: Vec<String>,
    pub sent: Vec<(String, Vec<String>, Vec<u8>)>,
    /// Every call, e.g. `store_labels All add [\\Inbox]`.
    pub log: Vec<String>,
    /// When set, only these `(email, password)` pairs can log in.
    pub logins: Option<HashMap<String, String>>,
    pub opens: u32,
    /// SMTP accepted the mail but it never shows up in All Mail.
    pub hide_sent: bool,
    /// `COPY ... Trash` does not trash (forces the label strategy).
    pub copy_to_trash_is_noop: bool,
    /// `STORE -X-GM-LABELS \Trash` does not restore (forces the COPY strategy).
    pub unlabel_trash_is_noop: bool,
    /// `STORE +X-GM-LABELS \\Trash` does not trash.
    pub label_trash_is_noop: bool,
    /// Sessions currently open (opened and not yet dropped) and the highest value that ever was.
    pub live: u32,
    pub max_live: u32,
    /// Every `search` sleeps this long (without holding the state lock) so parallel calls really overlap.
    pub op_delay_ms: u64,
    /// The next `search` fails once (the session that saw it must not be reused).
    pub fail_next_search: bool,
    /// `noop` fails (a pooled session that went stale).
    pub noop_fails: bool,
    pub noops: u32,
    pub invalidations: u32,
    /// How many times LIST was issued (the mailbox map is cached per session).
    pub lists: u32,
    /// Messages (by X-GM-MSGID) that SEARCH finds but FETCH no longer returns (expunged in between).
    pub vanish_on_fetch: Vec<u64>,
    /// FETCH returns the metadata but no preview body.
    pub no_preview: bool,
    pub fail_store_flags: bool,
    /// Deleting a draft only removes it from Drafts; the message stays in All Mail.
    pub delete_keeps_in_all: bool,
    next: u64,
}

impl FakeState {
    pub fn add(
        &mut self,
        raw: &[u8],
        labels: &[&str],
        flags: &[&str],
        internal_ms: i64,
        thrid: Option<u64>,
    ) -> u64 {
        self.next += 1;
        let msgid = 0x18c0_0000_0000_0000 + self.next * 0x1111;
        let seq = self.next as u32;
        self.msgs.push(FakeMsg {
            seq,
            msgid,
            thrid: thrid.unwrap_or(msgid),
            labels: labels.iter().map(|s| (*s).into()).collect(),
            flags: flags.iter().map(|s| (*s).into()).collect(),
            internal_ms,
            raw: raw.to_vec(),
        });
        msgid
    }
    pub fn msg(&self, msgid: u64) -> &FakeMsg {
        self.msgs
            .iter()
            .find(|m| m.msgid == msgid)
            .expect("fake message")
    }
    pub fn labels_of(&self, msgid: u64) -> Vec<String> {
        self.msg(msgid).labels.clone()
    }
    fn has(m: &FakeMsg, l: &str) -> bool {
        m.labels.iter().any(|x| x.eq_ignore_ascii_case(l))
    }
    fn ord(mailbox: &str) -> u32 {
        match mailbox {
            ALL => 1,
            DRAFTS => 2,
            TRASH => 3,
            SENT => 4,
            "INBOX" => 5,
            SPAM => 7,
            _ => 6,
        }
    }
    fn uid(mailbox: &str, m: &FakeMsg) -> u32 {
        m.seq * 10 + Self::ord(mailbox)
    }
    fn in_mailbox(mailbox: &str, m: &FakeMsg) -> bool {
        let gone = Self::has(m, "\\Trash") || Self::has(m, "\\Spam");
        match mailbox {
            ALL => !gone,
            DRAFTS => Self::has(m, "\\Draft"),
            TRASH => Self::has(m, "\\Trash"),
            SENT => Self::has(m, "\\Sent"),
            SPAM => Self::has(m, "\\Spam"),
            "INBOX" => Self::has(m, "\\Inbox") && !gone,
            other => Self::has(m, other),
        }
    }
    fn by_uid(&self, mailbox: &str, uid: u32) -> Option<usize> {
        self.msgs
            .iter()
            .position(|m| Self::uid(mailbox, m) == uid && Self::in_mailbox(mailbox, m))
    }
    fn matches(m: &FakeMsg, q: &str) -> bool {
        let p = parse_mail(&m.raw).expect("fake raw parses");
        let hay = String::from_utf8_lossy(&m.raw).to_lowercase();
        for t in q.split_whitespace() {
            let (neg, t) = match t.strip_prefix('-') {
                Some(r) => (true, r),
                None => (false, t),
            };
            let t = t.trim_matches(|c| c == '{' || c == '}' || c == '(' || c == ')');
            let ok = if let Some((k, v)) = t.split_once(':') {
                let v = v.to_lowercase();
                match k {
                    "in" => match v.as_str() {
                        "inbox" => Self::has(m, "\\Inbox"),
                        "sent" => Self::has(m, "\\Sent"),
                        "drafts" => Self::has(m, "\\Draft"),
                        "trash" => Self::has(m, "\\Trash"),
                        "spam" => Self::has(m, "\\Spam"),
                        _ => false,
                    },
                    "rfc822msgid" => {
                        p.headers.get_first_value("Message-ID").map(|x| {
                            x.trim()
                                .trim_matches(|c| c == '<' || c == '>')
                                .to_lowercase()
                        }) == Some(v)
                    }
                    "from" | "to" | "subject" => p
                        .headers
                        .get_first_value(k)
                        .unwrap_or_default()
                        .to_lowercase()
                        .contains(&v),
                    "is" if v == "unread" => !m.flags.iter().any(|f| f == "\\Seen"),
                    "label" => Self::has(m, &v),
                    _ => true,
                }
            } else {
                hay.contains(&t.to_lowercase())
            };
            if ok == neg {
                return false;
            }
        }
        true
    }
    fn thread_for(&self, raw: &[u8]) -> Option<u64> {
        let p = parse_mail(raw).ok()?;
        let irt = p.headers.get_first_value("In-Reply-To")?;
        let irt = irt.trim().trim_matches(|c| c == '<' || c == '>').to_owned();
        self.msgs
            .iter()
            .find(|m| {
                parse_mail(&m.raw)
                    .ok()
                    .and_then(|q| q.headers.get_first_value("Message-ID"))
                    .map(|x| x.trim().trim_matches(|c| c == '<' || c == '>').to_owned())
                    == Some(irt.clone())
            })
            .map(|m| m.thrid)
    }
}

pub struct FakeFactory {
    pub state: Arc<Mutex<FakeState>>,
}
impl FakeFactory {
    pub fn new() -> Arc<Self> {
        Arc::new(FakeFactory {
            state: Arc::new(Mutex::new(FakeState::default())),
        })
    }
    pub fn st(&self) -> std::sync::MutexGuard<'_, FakeState> {
        self.state.lock().unwrap()
    }
}
impl WireFactory for FakeFactory {
    fn open(&self, email: &str, password: &str) -> R<Box<dyn Wire>> {
        let mut s = self.state.lock().unwrap();
        s.opens += 1;
        if let Some(l) = &s.logins {
            if l.get(email).map(String::as_str) != Some(password) {
                return Err("imap: login failed: server said: NO [AUTHENTICATIONFAILED] Invalid credentials (Failure)".into());
            }
        }
        s.live += 1;
        s.max_live = s.max_live.max(s.live);
        Ok(Box::new(FakeWire {
            state: self.state.clone(),
        }))
    }
    fn retry_delay(&self) -> Duration {
        Duration::ZERO
    }
}

pub struct FakeWire {
    state: Arc<Mutex<FakeState>>,
}
impl Drop for FakeWire {
    fn drop(&mut self) {
        if let Ok(mut s) = self.state.lock() {
            s.live = s.live.saturating_sub(1);
        }
    }
}
impl FakeWire {
    fn s(&self) -> std::sync::MutexGuard<'_, FakeState> {
        self.state.lock().unwrap()
    }
}

impl Wire for FakeWire {
    fn list_mailboxes(&mut self) -> R<Vec<MailboxInfo>> {
        let mut s = self.s();
        s.lists += 1;
        let mb = |n: &str, a: &[&str]| MailboxInfo {
            name: n.into(),
            attrs: a.iter().map(|x| (*x).into()).collect(),
        };
        let mut v = vec![
            mb("INBOX", &["\\HasNoChildren"]),
            mb("[Gmail]", &["\\Noselect", "\\HasChildren"]),
            mb(ALL, &["\\All", "\\HasNoChildren"]),
            mb(DRAFTS, &["\\Drafts"]),
            mb(TRASH, &["\\Trash"]),
            mb(SENT, &["\\Sent"]),
            mb(SPAM, &["\\Junk"]),
            mb("[Gmail]/Starred", &["\\Flagged"]),
        ];
        v.extend(s.user_labels.iter().map(|l| mb(l, &["\\HasNoChildren"])));
        Ok(v)
    }
    fn create_mailbox(&mut self, name: &str) -> R<()> {
        let mut s = self.s();
        if s.user_labels.iter().any(|l| l == name) {
            return Err(format!(
                "imap: create label {name}: server said: NO [ALREADYEXISTS] Duplicate folder name {name} (Failure)"
            ));
        }
        s.user_labels.push(name.into());
        Ok(())
    }
    fn noop(&mut self) -> R<()> {
        let mut s = self.s();
        s.noops += 1;
        if s.noop_fails {
            return Err("imap: noop: server closed the connection: * BYE idle timeout".into());
        }
        Ok(())
    }
    fn invalidate_selection(&mut self) {
        self.s().invalidations += 1;
    }
    fn search(&mut self, mailbox: &str, q: &Search) -> R<Vec<u32>> {
        let delay = {
            let mut s = self.s();
            if std::mem::take(&mut s.fail_next_search) {
                return Err(
                    "imap: search: timed out after 90s waiting for the server (read)".into(),
                );
            }
            s.op_delay_ms
        };
        if delay > 0 {
            std::thread::sleep(Duration::from_millis(delay));
        }
        let s = self.s();
        let mut out: Vec<u32> = s
            .msgs
            .iter()
            .filter(|m| FakeState::in_mailbox(mailbox, m))
            .filter(|m| match q {
                Search::All => true,
                Search::Raw(r) => FakeState::matches(m, r),
                Search::MsgId(n) => m.msgid == *n,
                Search::ThrId(n) => m.thrid == *n,
            })
            .map(|m| FakeState::uid(mailbox, m))
            .collect();
        out.sort_unstable();
        Ok(out)
    }
    fn fetch_meta(
        &mut self,
        mailbox: &str,
        uids: &[u32],
        preview_bytes: Option<u32>,
    ) -> R<Vec<Meta>> {
        let s = self.s();
        Ok(uids
            .iter()
            .filter_map(|u| s.by_uid(mailbox, *u))
            .filter(|i| !s.vanish_on_fetch.contains(&s.msgs[*i].msgid))
            .map(|i| {
                let m = &s.msgs[i];
                Meta {
                    uid: FakeState::uid(mailbox, m),
                    msgid: m.msgid,
                    thrid: m.thrid,
                    labels: m.labels.clone(),
                    flags: m.flags.clone(),
                    internal_ms: m.internal_ms,
                    body: preview_bytes
                        .filter(|_| !s.no_preview)
                        .map(|n| m.raw[..(n as usize).min(m.raw.len())].to_vec()),
                }
            })
            .collect())
    }
    fn fetch_raw(&mut self, mailbox: &str, uid: u32) -> R<Vec<u8>> {
        let s = self.s();
        s.by_uid(mailbox, uid)
            .map(|i| s.msgs[i].raw.clone())
            .ok_or_else(|| format!("imap: fetch message in {mailbox}: UID {uid} not found"))
    }
    fn store_labels(&mut self, mailbox: &str, uids: &[u32], add: bool, labels: &[String]) -> R<()> {
        let mut s = self.s();
        s.log.push(format!(
            "store_labels {mailbox} {} {labels:?}",
            if add { "add" } else { "remove" }
        ));
        let noop_untrash = s.unlabel_trash_is_noop;
        let label_noop = s.label_trash_is_noop;
        for u in uids {
            let i = s
                .by_uid(mailbox, *u)
                .ok_or_else(|| format!("imap: store labels in {mailbox}: UID {u} not found"))?;
            for l in labels {
                if l == "\\Trash" && (if add { label_noop } else { noop_untrash }) {
                    continue;
                }
                let m = &mut s.msgs[i];
                if add {
                    if !FakeState::has(m, l) {
                        m.labels.push(l.clone());
                    }
                    if l == "\\Trash" || l == "\\Spam" {
                        m.labels.retain(|x| x != "\\Inbox");
                    }
                } else {
                    m.labels.retain(|x| !x.eq_ignore_ascii_case(l));
                }
            }
        }
        Ok(())
    }
    fn store_flags(&mut self, mailbox: &str, uids: &[u32], add: bool, flags: &[String]) -> R<()> {
        let mut s = self.s();
        s.log.push(format!(
            "store_flags {mailbox} {} {flags:?}",
            if add { "add" } else { "remove" }
        ));
        if s.fail_store_flags {
            return Err(format!(
                "imap: store flags in {mailbox}: server said: NO [SERVERBUG] flag store refused"
            ));
        }
        for u in uids {
            let i = s
                .by_uid(mailbox, *u)
                .ok_or_else(|| format!("imap: store flags in {mailbox}: UID {u} not found"))?;
            for f in flags {
                let m = &mut s.msgs[i];
                if add {
                    if !m.flags.contains(f) {
                        m.flags.push(f.clone());
                    }
                } else {
                    m.flags.retain(|x| x != f);
                }
            }
        }
        Ok(())
    }
    fn copy(&mut self, mailbox: &str, uid: u32, dest: &str) -> R<()> {
        let mut s = self.s();
        s.log.push(format!("copy {mailbox} -> {dest}"));
        let i = s
            .by_uid(mailbox, uid)
            .ok_or_else(|| format!("imap: copy: UID {uid} not found in {mailbox}"))?;
        match dest {
            TRASH if s.copy_to_trash_is_noop => {}
            TRASH => {
                let m = &mut s.msgs[i];
                m.labels.push("\\Trash".into());
                m.labels.retain(|x| x != "\\Inbox");
            }
            ALL => {
                let m = &mut s.msgs[i];
                m.labels.retain(|x| x != "\\Trash");
            }
            other => s.msgs[i].labels.push(other.into()),
        }
        Ok(())
    }
    fn append(&mut self, mailbox: &str, flags: &[String], raw: &[u8]) -> R<()> {
        let mut s = self.s();
        s.log.push(format!("append {mailbox} {flags:?}"));
        let thr = s.thread_for(raw);
        let (labels, fl): (&[&str], Vec<&str>) = if mailbox == DRAFTS {
            (&["\\Draft"], vec!["\\Draft", "\\Seen"])
        } else {
            (&[], vec!["\\Seen"])
        };
        s.add(raw, labels, &fl, 1_700_000_000_000, thr);
        Ok(())
    }
    fn delete(&mut self, mailbox: &str, uid: u32) -> R<()> {
        let mut s = self.s();
        s.log.push(format!("delete {mailbox}"));
        let i = s
            .by_uid(mailbox, uid)
            .ok_or_else(|| format!("imap: delete: UID {uid} not found in {mailbox}"))?;
        if s.delete_keeps_in_all {
            let m = &mut s.msgs[i];
            m.labels.retain(|x| x != "\\Draft");
            m.flags.retain(|x| x != "\\Draft");
            return Ok(());
        }
        s.msgs.remove(i);
        Ok(())
    }
    fn send(&mut self, from: &str, recipients: &[String], raw: &[u8]) -> R<()> {
        let mut s = self.s();
        s.log.push(format!("send from {from} to {recipients:?}"));
        s.sent
            .push((from.into(), recipients.to_vec(), raw.to_vec()));
        if !s.hide_sent {
            let thr = s.thread_for(raw);
            s.add(raw, &["\\Sent"], &["\\Seen"], 1_700_000_100_000, thr);
        }
        Ok(())
    }
}
