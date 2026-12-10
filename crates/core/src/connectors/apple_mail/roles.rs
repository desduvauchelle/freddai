//! Which of an account's mailboxes plays which role (inbox, archive, sent, drafts, trash). Mail's scripting dictionary has no
//! role property for per-account mailboxes, so this uses the account type / server host (Gmail) and mailbox names, including
//! the localised names Mail shows on non-English systems. Gmail accounts expose their special folders inside a `[Gmail]` /
//! `[Google Mail]` container, and Mail may also list empty local placeholders with the same names at the top level: the
//! bracketed container wins for Gmail, the top level wins for everything else.
use super::index::BoxRef;

const INBOX: &[&str] = &[
    "inbox",
    "posteingang",
    "boîte de réception",
    "boite de reception",
    "bandeja de entrada",
    "posta in arrivo",
    "postvak in",
    "caixa de entrada",
    "innboks",
    "inkorgen",
    "indbakke",
    "saapuneet",
    "входящие",
    "受信",
    "收件箱",
    "收件匣",
    "받은편지함",
];
const ALL_MAIL: &[&str] = &[
    "all mail",
    "alle nachrichten",
    "tous les messages",
    "todos los mensajes",
    "tutti i messaggi",
    "alle berichten",
    "todo o correio",
    "todos os e-mails",
    "alla mail",
    "all e-post",
    "alle e-mails",
    "hele posten",
    "kaikki viestit",
    "wszystkie wiadomości",
    "вся почта",
    "すべてのメール",
    "全部邮件",
    "所有邮件",
    "所有郵件",
    "전체보관함",
];
const ARCHIVE: &[&str] = &[
    "archive",
    "archiv",
    "archives",
    "archivio",
    "archivo",
    "archief",
    "arquivo",
    "archived",
    "arkiv",
    "arkisto",
    "archiwum",
    "архив",
    "アーカイブ",
    "存档",
    "归档",
    "封存",
    "보관",
];
const TRASH: &[&str] = &[
    "trash",
    "deleted messages",
    "deleted items",
    "bin",
    "papierkorb",
    "gelöschte objekte",
    "gelöschte elemente",
    "corbeille",
    "éléments supprimés",
    "papelera",
    "cestino",
    "prullenbak",
    "lixeira",
    "itens excluídos",
    "kosz",
    "корзина",
    "ごみ箱",
    "废纸篓",
    "已删除邮件",
    "已刪除郵件",
    "papirkurv",
    "skräp",
    "roskakori",
    "휴지통",
];
const SENT: &[&str] = &[
    "sent",
    "sent mail",
    "sent messages",
    "sent items",
    "gesendet",
    "gesendete objekte",
    "gesendete elemente",
    "envoyés",
    "messages envoyés",
    "éléments envoyés",
    "enviados",
    "enviadas",
    "posta inviata",
    "verzonden",
    "wysłane",
    "отправленные",
    "送信済み",
    "已发送邮件",
    "已寄郵件",
    "sendt",
    "skickat",
    "lähetetyt",
    "보낸편지함",
];
const DRAFTS: &[&str] = &[
    "drafts",
    "entwürfe",
    "brouillons",
    "borradores",
    "bozze",
    "concepten",
    "rascunhos",
    "wersje robocze",
    "черновики",
    "下書き",
    "草稿",
    "utkast",
    "kladder",
    "luonnokset",
    "임시보관함",
];

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Roles {
    pub gmail: bool,
    pub inbox: Option<BoxRef>,
    pub archive: Option<BoxRef>,
    pub sent: Option<BoxRef>,
    pub drafts: Option<BoxRef>,
    pub trash: Vec<BoxRef>,
    /// Every mailbox name, for error messages.
    pub names: Vec<String>,
}

pub fn is_gmail(host: &str, boxes: &[BoxRef]) -> bool {
    let h = host.to_ascii_lowercase();
    h.contains("gmail.com")
        || h.contains("googlemail.com")
        || boxes.iter().any(|b| {
            matches!(
                b.container.as_deref(),
                Some("[Gmail]") | Some("[Google Mail]")
            )
        })
}

fn is_special_container(c: &Option<String>) -> bool {
    c.as_deref().is_some_and(|c| c.starts_with('['))
}

fn matches_any(name: &str, set: &[&str]) -> bool {
    let n = name.trim().to_lowercase();
    set.contains(&n.as_str())
}

/// Candidates named like `set`, best first: Gmail prefers the bracketed container, others the top level.
fn find_all(boxes: &[BoxRef], set: &[&str], gmail: bool) -> Vec<BoxRef> {
    let mut c: Vec<BoxRef> = boxes
        .iter()
        .filter(|b| matches_any(&b.name, set))
        .cloned()
        .collect();
    c.sort_by_key(|b| {
        let special = is_special_container(&b.container);
        let top = b.container.is_none();
        match (gmail, special, top) {
            (true, true, _) => 0,
            (true, false, true) => 1,
            (false, _, true) => 0,
            (false, true, _) => 2,
            _ => 1,
        }
    });
    c
}

pub fn resolve(host: &str, boxes: &[BoxRef]) -> Roles {
    let gmail = is_gmail(host, boxes);
    let first = |set: &[&str]| find_all(boxes, set, gmail).into_iter().next();
    let inbox = find_all(boxes, INBOX, false)
        .into_iter()
        .find(|b| b.container.is_none());
    // Gmail: All Mail. Everything else: a mailbox named Archive. A Gmail account that also has an "Archive" label still archives to All Mail.
    let archive = if gmail {
        first(ALL_MAIL)
    } else {
        first(ARCHIVE)
    };
    let mut trash: Vec<BoxRef> = find_all(boxes, TRASH, gmail);
    if gmail {
        // Only the real server-side Trash; the local top-level placeholders ("Deleted Messages", "Trash") are not where Gmail puts it.
        if trash.iter().any(|b| is_special_container(&b.container)) {
            trash.retain(|b| is_special_container(&b.container));
        }
    }
    Roles {
        gmail,
        inbox,
        archive,
        sent: first(SENT),
        drafts: first(DRAFTS),
        trash,
        names: boxes.iter().map(|b| b.name.clone()).collect(),
    }
}

impl Roles {
    pub fn inbox(&self) -> Result<BoxRef, String> {
        self.inbox.clone().ok_or_else(|| {
            format!(
                "apple_mail: no inbox mailbox found in this account; mailboxes: {:?}",
                self.names
            )
        })
    }
    pub fn archive(&self) -> Result<BoxRef, String> {
        self.archive.clone().ok_or_else(|| {
            format!(
                "apple_mail: no archive mailbox found for this {} account (looked for {}); mailboxes: {:?}",
                if self.gmail { "Gmail" } else { "non-Gmail" },
                if self.gmail { "All Mail" } else { "a mailbox named Archive" },
                self.names
            )
        })
    }
    pub fn drafts(&self) -> Result<BoxRef, String> {
        self.drafts.clone().ok_or_else(|| {
            format!(
                "apple_mail: no Drafts mailbox found in this account; mailboxes: {:?}",
                self.names
            )
        })
    }
    pub fn is_inbox(&self, b: &BoxRef) -> bool {
        self.inbox.as_ref() == Some(b)
    }
    pub fn is_archive(&self, b: &BoxRef) -> bool {
        self.archive.as_ref() == Some(b)
    }
    pub fn is_sent(&self, b: &BoxRef) -> bool {
        self.sent.as_ref() == Some(b)
    }
    pub fn is_drafts(&self, b: &BoxRef) -> bool {
        self.drafts.as_ref() == Some(b)
    }
    pub fn is_trash(&self, b: &BoxRef) -> bool {
        self.trash.contains(b)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn b(name: &str, container: Option<&str>) -> BoxRef {
        BoxRef {
            name: name.into(),
            container: container.map(str::to_owned),
        }
    }

    #[test]
    fn gmail_account_uses_all_mail_in_the_bracket_container_and_ignores_local_placeholders() {
        let boxes = vec![
            b("All Mail", Some("[Google Mail]")),
            b("Drafts", Some("[Google Mail]")),
            b("Sent Mail", Some("[Google Mail]")),
            b("Trash", Some("[Google Mail]")),
            b("Spam", Some("[Google Mail]")),
            b("Deleted Messages", None),
            b("Drafts", None),
            b("Sent Messages", None),
            b("Trash", None),
            b("INBOX", None),
            b("Work", None),
        ];
        let r = resolve("imap.gmail.com", &boxes);
        assert!(r.gmail);
        assert_eq!(r.inbox, Some(b("INBOX", None)));
        assert_eq!(r.archive, Some(b("All Mail", Some("[Google Mail]"))));
        assert_eq!(r.sent, Some(b("Sent Mail", Some("[Google Mail]"))));
        assert_eq!(r.drafts, Some(b("Drafts", Some("[Google Mail]"))));
        assert_eq!(r.trash, vec![b("Trash", Some("[Google Mail]"))]);
        assert!(r.is_trash(&b("Trash", Some("[Google Mail]"))) && !r.is_trash(&b("Trash", None)));
    }

    #[test]
    fn gmail_detected_by_container_even_without_a_known_host() {
        let boxes = vec![b("Alle Nachrichten", Some("[Gmail]")), b("INBOX", None)];
        let r = resolve("imap.example.org", &boxes);
        assert!(r.gmail);
        assert_eq!(r.archive, Some(b("Alle Nachrichten", Some("[Gmail]"))));
    }

    #[test]
    fn icloud_and_plain_imap_archive_is_a_mailbox_named_archive() {
        let boxes = vec![
            b("Archive", None),
            b("INBOX", None),
            b("Drafts", None),
            b("Sent Messages", None),
            b("Junk", None),
        ];
        let r = resolve("imap.mail.me.com", &boxes);
        assert!(!r.gmail);
        assert_eq!(r.archive, Some(b("Archive", None)));
        assert_eq!(r.sent, Some(b("Sent Messages", None)));
        assert!(
            r.trash.is_empty(),
            "iCloud lists no Trash mailbox; Mail's own trash mailbox is used for verification"
        );
        let de = resolve(
            "outlook.office365.com",
            &[
                b("Archiv", None),
                b("Posteingang", None),
                b("Gesendete Elemente", None),
            ],
        );
        assert_eq!(de.archive, Some(b("Archiv", None)));
        assert_eq!(de.inbox, Some(b("Posteingang", None)));
        assert_eq!(de.sent, Some(b("Gesendete Elemente", None)));
    }

    #[test]
    fn no_archive_is_a_loud_error_listing_the_mailbox_names() {
        let r = resolve("imap.example.org", &[b("INBOX", None), b("Receipts", None)]);
        let e = r.archive().unwrap_err();
        assert!(
            e.starts_with("apple_mail: no archive mailbox")
                && e.contains("Receipts")
                && e.contains("INBOX"),
            "{e}"
        );
        let g = resolve("imap.gmail.com", &[b("INBOX", None)])
            .archive()
            .unwrap_err();
        assert!(g.contains("All Mail") && g.contains("Gmail"), "{g}");
    }

    #[test]
    fn a_gmail_account_with_an_archive_label_still_archives_to_all_mail() {
        let r = resolve(
            "imap.gmail.com",
            &[
                b("Archive", None),
                b("All Mail", Some("[Gmail]")),
                b("INBOX", None),
            ],
        );
        assert_eq!(r.archive, Some(b("All Mail", Some("[Gmail]"))));
    }
}
