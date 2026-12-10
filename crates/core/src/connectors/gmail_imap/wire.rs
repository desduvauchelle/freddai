//! The seam between Gmail mapping logic and the network. `Wire` is one logged-in session; `WireFactory` opens
//! sessions. The real implementation is `imap_client::RealFactory`; tests use `fake::FakeFactory`.
use std::time::Duration;

pub type R<T> = Result<T, String>;

/// One entry of IMAP `LIST`. `attrs` are as the server sent them (`\All`, `\Drafts`, `\HasNoChildren`, ...).
#[derive(Clone, Debug, PartialEq)]
pub struct MailboxInfo {
    pub name: String,
    pub attrs: Vec<String>,
}
impl MailboxInfo {
    pub fn has_attr(&self, attr: &str) -> bool {
        self.attrs.iter().any(|a| a.eq_ignore_ascii_case(attr))
    }
}

/// Gmail FETCH data of one message in one mailbox.
#[derive(Clone, Debug, Default)]
pub struct Meta {
    pub uid: u32,
    /// X-GM-MSGID
    pub msgid: u64,
    /// X-GM-THRID
    pub thrid: u64,
    /// X-GM-LABELS, decoded (system labels keep their backslash: `\Inbox`).
    pub labels: Vec<String>,
    /// IMAP FLAGS (`\Seen`, `\Draft`, ...).
    pub flags: Vec<String>,
    /// INTERNALDATE in epoch milliseconds.
    pub internal_ms: i64,
    /// The first bytes of the message when a preview was requested.
    pub body: Option<Vec<u8>>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Search {
    All,
    /// `X-GM-RAW`: the Gmail web search syntax.
    Raw(String),
    MsgId(u64),
    ThrId(u64),
}

/// One authenticated Gmail session (IMAP, plus SMTP for `send`). All methods block.
pub trait Wire: Send {
    fn list_mailboxes(&mut self) -> R<Vec<MailboxInfo>>;
    fn create_mailbox(&mut self, name: &str) -> R<()>;
    /// UIDs in ascending order.
    fn search(&mut self, mailbox: &str, q: &Search) -> R<Vec<u32>>;
    /// Metadata of `uids`; with `preview_bytes` also the first bytes of each message (never marks it read).
    fn fetch_meta(
        &mut self,
        mailbox: &str,
        uids: &[u32],
        preview_bytes: Option<u32>,
    ) -> R<Vec<Meta>>;
    /// The whole RFC 822 message (BODY.PEEK[], never marks it read).
    fn fetch_raw(&mut self, mailbox: &str, uid: u32) -> R<Vec<u8>>;
    /// `UID STORE +/-X-GM-LABELS`. Labels are IMAP names (`\Inbox`, `My Label`).
    fn store_labels(&mut self, mailbox: &str, uids: &[u32], add: bool, labels: &[String]) -> R<()>;
    /// `UID STORE +/-FLAGS`.
    fn store_flags(&mut self, mailbox: &str, uids: &[u32], add: bool, flags: &[String]) -> R<()>;
    fn copy(&mut self, mailbox: &str, uid: u32, dest: &str) -> R<()>;
    fn append(&mut self, mailbox: &str, flags: &[String], raw: &[u8]) -> R<()>;
    /// Flags the message `\Deleted` and expunges exactly that UID. Only used on Drafts.
    fn delete(&mut self, mailbox: &str, uid: u32) -> R<()>;
    /// Submits `raw` over SMTP to `recipients` (envelope; Bcc is only ever here).
    fn send(&mut self, from: &str, recipients: &[String], raw: &[u8]) -> R<()>;
    /// A `NOOP`: proves the session is still alive (used when a pooled session is checked out).
    fn noop(&mut self) -> R<()> {
        Ok(())
    }
    /// Forgets which mailbox is selected so the next command re-issues SELECT/EXAMINE and sees the server's current state
    /// (after an SMTP send or an APPEND, or when a pooled session is reused).
    fn invalidate_selection(&mut self) {}
}

pub trait WireFactory: Send + Sync {
    /// Connects and logs in. The error is the server's own text, prefixed `imap:`.
    fn open(&self, email: &str, password: &str) -> R<Box<dyn Wire>>;
    /// Pause between look-ups of a just-sent or just-appended message.
    fn retry_delay(&self) -> Duration {
        Duration::from_millis(700)
    }
}

// ------------------------------------------------------------------ ids

/// Gmail API id of an `X-GM-MSGID` / `X-GM-THRID`: lowercase hex.
pub fn hex_id(n: u64) -> String {
    format!("{n:x}")
}
/// Back from a Gmail API id to the IMAP number (decimal in `SEARCH X-GM-MSGID <n>`).
pub fn parse_hex_id(s: &str) -> R<u64> {
    u64::from_str_radix(s.trim(), 16)
        .map_err(|_| format!("imap: {s:?} is not a Gmail id (hex of a 64-bit number)"))
}

// ------------------------------------------------------------------ modified UTF-7 (RFC 3501 5.1.3)

const B64: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+,";

pub fn utf7_encode(s: &str) -> String {
    let mut out = String::new();
    let mut run: Vec<u16> = vec![];
    let flush = |run: &mut Vec<u16>, out: &mut String| {
        if run.is_empty() {
            return;
        }
        let bytes: Vec<u8> = run.iter().flat_map(|u| u.to_be_bytes()).collect();
        out.push('&');
        for chunk in bytes.chunks(3) {
            let n = chunk.len();
            let v = (u32::from(chunk[0]) << 16)
                | (u32::from(*chunk.get(1).unwrap_or(&0)) << 8)
                | u32::from(*chunk.get(2).unwrap_or(&0));
            for i in 0..=n {
                out.push(B64[((v >> (18 - 6 * i)) & 63) as usize] as char);
            }
        }
        out.push('-');
        run.clear();
    };
    for c in s.chars() {
        if ('\u{20}'..='\u{7e}').contains(&c) {
            flush(&mut run, &mut out);
            if c == '&' {
                out.push_str("&-");
            } else {
                out.push(c);
            }
        } else {
            let mut buf = [0u16; 2];
            run.extend_from_slice(c.encode_utf16(&mut buf));
        }
    }
    flush(&mut run, &mut out);
    out
}

pub fn utf7_decode(s: &str) -> String {
    let mut out = String::new();
    let mut it = s.chars().peekable();
    while let Some(c) = it.next() {
        if c != '&' {
            out.push(c);
            continue;
        }
        let mut b64 = String::new();
        for d in it.by_ref() {
            if d == '-' {
                break;
            }
            b64.push(d);
        }
        if b64.is_empty() {
            out.push('&');
            continue;
        }
        let mut bytes: Vec<u8> = vec![];
        let (mut acc, mut bits) = (0u32, 0);
        for d in b64.bytes() {
            let Some(v) = B64.iter().position(|x| *x == d) else {
                continue;
            };
            acc = (acc << 6) | v as u32;
            bits += 6;
            if bits >= 8 {
                bits -= 8;
                bytes.push(((acc >> bits) & 0xff) as u8);
            }
        }
        let units: Vec<u16> = bytes
            .chunks_exact(2)
            .map(|p| u16::from_be_bytes([p[0], p[1]]))
            .collect();
        out.push_str(&String::from_utf16_lossy(&units));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hex_decimal_round_trip() {
        let dec: u64 = 1278455344230334865;
        let hex = hex_id(dec);
        assert_eq!(hex, "11bdfc5cae0c8191");
        assert_eq!(parse_hex_id(&hex).unwrap(), dec);
        assert_eq!(parse_hex_id("FF").unwrap(), 255);
        assert_eq!(hex_id(u64::MAX), "ffffffffffffffff");
        assert_eq!(parse_hex_id("ffffffffffffffff").unwrap(), u64::MAX);
        assert!(parse_hex_id("zz").unwrap_err().contains("not a Gmail id"));
        assert!(parse_hex_id("1ffffffffffffffff").is_err());
    }

    #[test]
    fn utf7_round_trip() {
        for s in [
            "Inbox",
            "A & B",
            "Réunions",
            "日本語/ラベル",
            "[Gmail]/Alle Nachrichten",
            "emoji 😀 x",
        ] {
            assert_eq!(utf7_decode(&utf7_encode(s)), s, "{s}");
        }
        assert_eq!(utf7_encode("A & B"), "A &- B");
        assert_eq!(
            utf7_encode("~peter/mail/\u{53f0}\u{5317}/\u{65e5}\u{672c}\u{8a9e}"),
            "~peter/mail/&U,BTFw-/&ZeVnLIqe-"
        );
        assert_eq!(utf7_decode("&Jjo-"), "\u{263a}");
    }
}
