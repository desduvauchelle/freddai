//! Real `Wire`: a small IMAP client over rustls (imap.gmail.com:993, implicit TLS) plus SMTP through `lettre`
//! (smtp.gmail.com:465). Written directly instead of on the `imap` crate because the Gmail extensions
//! (X-GM-MSGID, X-GM-THRID, X-GM-LABELS, X-GM-RAW) are not exposed by it; the response parser below is unit tested.
use super::wire::*;
use serde_json::json;
use std::{
    io::{BufRead, BufReader, Read, Write},
    net::{TcpStream, ToSocketAddrs},
    sync::Arc,
    time::{Duration, Instant},
};

const IMAP_HOST: &str = "imap.gmail.com";
const IMAP_PORT: u16 = 993;
const SMTP_HOST: &str = "smtp.gmail.com";
/// Connect, greeting and LOGIN: one read may take this long.
const LOGIN_TIMEOUT: Duration = Duration::from_secs(20);
/// Every command after login (SEARCH, FETCH, APPEND, COPY, STORE, LIST, ...): one read or write may take this long.
const COMMAND_TIMEOUT: Duration = Duration::from_secs(90);

/// Hard bounds on what one server response may cost. Every violation is a loud `imap:` error and the session is dropped.
#[derive(Clone, Copy, Debug)]
pub struct Limits {
    pub login_read: Duration,
    /// Wall-clock budget of the whole connect + login exchange.
    pub login_deadline: Duration,
    pub command_read: Duration,
    /// Wall-clock budget of one command including all its reads (a slow drip cannot extend it).
    pub command_deadline: Duration,
    pub max_line: usize,
    pub max_literal: usize,
    pub max_total: usize,
}
impl Default for Limits {
    fn default() -> Self {
        Limits {
            login_read: LOGIN_TIMEOUT,
            login_deadline: Duration::from_secs(60),
            command_read: COMMAND_TIMEOUT,
            command_deadline: Duration::from_secs(300),
            max_line: 64 * 1024,
            max_literal: 40 * 1024 * 1024,
            max_total: 64 * 1024 * 1024,
        }
    }
}

fn human_bytes(n: usize) -> String {
    if n >= 1024 * 1024 && n.is_multiple_of(1024 * 1024) {
        format!("{} MiB", n / 1024 / 1024)
    } else if n >= 1024 && n.is_multiple_of(1024) {
        format!("{} KiB", n / 1024)
    } else {
        format!("{n} bytes")
    }
}
fn secs(d: Duration) -> String {
    format!("{}s", d.as_secs_f64())
}

pub struct RealFactory;
impl WireFactory for RealFactory {
    fn open(&self, email: &str, password: &str) -> R<Box<dyn Wire>> {
        let email = email.to_owned();
        let password = password.to_owned();
        crate::google::off_runtime(move || {
            let mut imap = Imap::connect(IMAP_HOST, IMAP_PORT)?;
            imap.login(&email, &password)?;
            Ok(Box::new(RealWire {
                imap,
                email,
                password,
            }) as Box<dyn Wire>)
        })
    }
}

fn log_failure(op: &str, error: &str) {
    eprintln!(
        "{}",
        json!({"event": "imap.failed", "op": op, "error": error})
    );
}

// ------------------------------------------------------------------ tokens

#[derive(Clone, Debug, PartialEq)]
pub enum Tok {
    Nil,
    Atom(String),
    /// Quoted string or literal.
    Str(Vec<u8>),
    List(Vec<Tok>),
}
impl Tok {
    pub fn text(&self) -> Option<String> {
        match self {
            Tok::Atom(a) => Some(a.clone()),
            Tok::Str(s) => Some(String::from_utf8_lossy(s).into_owned()),
            _ => None,
        }
    }
    fn list(&self) -> &[Tok] {
        match self {
            Tok::List(l) => l,
            _ => &[],
        }
    }
}

struct Parser<'a> {
    b: &'a [u8],
    i: usize,
}
impl Parser<'_> {
    fn ws(&mut self) {
        while self.i < self.b.len()
            && (self.b[self.i] == b' ' || self.b[self.i] == b'\r' || self.b[self.i] == b'\n')
        {
            self.i += 1;
        }
    }
    fn value(&mut self) -> R<Tok> {
        self.ws();
        let Some(&c) = self.b.get(self.i) else {
            return Err("imap: response ended where a value was expected".into());
        };
        match c {
            b'(' => {
                self.i += 1;
                let mut items = vec![];
                loop {
                    self.ws();
                    match self.b.get(self.i) {
                        None => return Err("imap: unterminated list in response".into()),
                        Some(b')') => {
                            self.i += 1;
                            return Ok(Tok::List(items));
                        }
                        _ => items.push(self.value()?),
                    }
                }
            }
            b'"' => {
                self.i += 1;
                let mut out = vec![];
                while let Some(&d) = self.b.get(self.i) {
                    self.i += 1;
                    match d {
                        b'\\' => {
                            if let Some(&e) = self.b.get(self.i) {
                                out.push(e);
                                self.i += 1;
                            }
                        }
                        b'"' => return Ok(Tok::Str(out)),
                        _ => out.push(d),
                    }
                }
                Err("imap: unterminated quoted string in response".into())
            }
            b'{' => {
                let close = self.b[self.i..]
                    .iter()
                    .position(|x| *x == b'}')
                    .ok_or("imap: bad literal header in response")?;
                let n: usize = std::str::from_utf8(&self.b[self.i + 1..self.i + close])
                    .ok()
                    .and_then(|s| s.trim_end_matches('+').parse().ok())
                    .ok_or("imap: bad literal size in response")?;
                let mut start = self.i + close + 1;
                if self.b.get(start) == Some(&b'\r') {
                    start += 1;
                }
                if self.b.get(start) == Some(&b'\n') {
                    start += 1;
                }
                let end = start + n;
                if end > self.b.len() {
                    return Err(format!(
                        "imap: literal of {n} bytes is cut short in response"
                    ));
                }
                self.i = end;
                Ok(Tok::Str(self.b[start..end].to_vec()))
            }
            _ => {
                let start = self.i;
                while let Some(&d) = self.b.get(self.i) {
                    match d {
                        b'[' => {
                            while self.i < self.b.len() && self.b[self.i] != b']' {
                                self.i += 1;
                            }
                            self.i += 1;
                        }
                        b' ' | b'(' | b')' | b'\r' | b'\n' => break,
                        _ => self.i += 1,
                    }
                }
                let a =
                    String::from_utf8_lossy(&self.b[start..self.i.min(self.b.len())]).into_owned();
                Ok(if a.eq_ignore_ascii_case("NIL") {
                    Tok::Nil
                } else {
                    Tok::Atom(a)
                })
            }
        }
    }
}

/// Parses `* <n> FETCH (...)` into `Meta`. `None` for lines without a UID (unsolicited flag updates).
pub fn parse_fetch(line: &[u8]) -> R<Option<Meta>> {
    let head_end = line
        .iter()
        .take(64)
        .position(|b| *b == b'(')
        .ok_or("imap: FETCH response has no data list")?;
    let mut p = Parser {
        b: line,
        i: head_end,
    };
    let list = p.value()?;
    let items = list.list();
    let mut m = Meta::default();
    let mut have_uid = false;
    for pair in items.chunks(2) {
        let [k, v] = pair else { continue };
        let key = k.text().unwrap_or_default().to_ascii_uppercase();
        match key.as_str() {
            "UID" => {
                m.uid = v
                    .text()
                    .and_then(|t| t.parse().ok())
                    .ok_or("imap: FETCH UID is not a number")?;
                have_uid = true;
            }
            "X-GM-MSGID" => {
                m.msgid = v
                    .text()
                    .and_then(|t| t.parse().ok())
                    .ok_or("imap: X-GM-MSGID is not a number")?
            }
            "X-GM-THRID" => {
                m.thrid = v
                    .text()
                    .and_then(|t| t.parse().ok())
                    .ok_or("imap: X-GM-THRID is not a number")?
            }
            "X-GM-LABELS" => {
                m.labels = v
                    .list()
                    .iter()
                    .filter_map(Tok::text)
                    .map(|l| utf7_decode(&l))
                    .collect()
            }
            "FLAGS" => m.flags = v.list().iter().filter_map(Tok::text).collect(),
            "INTERNALDATE" => {
                let t = v.text().unwrap_or_default();
                m.internal_ms = chrono::DateTime::parse_from_str(t.trim(), "%d-%b-%Y %H:%M:%S %z")
                    .map(|d| d.timestamp_millis())
                    .map_err(|e| format!("imap: bad INTERNALDATE {t:?}: {e}"))?;
            }
            k if k.starts_with("BODY[") => {
                if let Tok::Str(b) = v {
                    m.body = Some(b.clone());
                }
            }
            _ => {}
        }
    }
    Ok(have_uid.then_some(m))
}

/// Parses `* LIST (\attrs) "/" name`.
pub fn parse_list(line: &[u8]) -> R<MailboxInfo> {
    let start = line
        .windows(6)
        .position(|w| w.eq_ignore_ascii_case(b" LIST "))
        .ok_or("imap: not a LIST response")?
        + 6;
    let mut p = Parser { b: line, i: start };
    let attrs = p.value()?.list().iter().filter_map(Tok::text).collect();
    p.value()?;
    let name = p
        .value()?
        .text()
        .ok_or("imap: LIST response without a mailbox name")?;
    Ok(MailboxInfo {
        name: utf7_decode(&name),
        attrs,
    })
}

fn parse_search(lines: &[Vec<u8>]) -> Vec<u32> {
    let mut out = vec![];
    for l in lines {
        let t = String::from_utf8_lossy(l);
        if let Some(rest) = t.trim_end().strip_prefix("* SEARCH") {
            out.extend(
                rest.split_whitespace()
                    .filter_map(|n| n.parse::<u32>().ok()),
            );
        }
    }
    out.sort_unstable();
    out.dedup();
    out
}

// ------------------------------------------------------------------ connection

type Tls = rustls::StreamOwned<rustls::ClientConnection, TcpStream>;

/// The byte stream an `Imap` runs over: TLS in production, plain TCP in the scripted-server tests.
pub trait Transport: Read + Write + Send {
    fn set_timeout(&mut self, d: Duration) -> std::io::Result<()>;
}
impl Transport for TcpStream {
    fn set_timeout(&mut self, d: Duration) -> std::io::Result<()> {
        self.set_read_timeout(Some(d))?;
        self.set_write_timeout(Some(d))
    }
}
impl Transport for Tls {
    fn set_timeout(&mut self, d: Duration) -> std::io::Result<()> {
        self.sock.set_timeout(d)
    }
}

enum Part {
    Text(String),
    Literal(Vec<u8>),
}
struct Cmd(Vec<Part>);
impl Cmd {
    fn new(text: &str) -> Self {
        Cmd(vec![Part::Text(text.to_owned())])
    }
    fn text(mut self, t: &str) -> Self {
        self.0.push(Part::Text(t.to_owned()));
        self
    }
    /// An IMAP astring: quoted when plain ASCII, a literal otherwise.
    fn astring(mut self, s: &str) -> Self {
        if s.chars().all(|c| ('\u{20}'..='\u{7e}').contains(&c)) {
            self.0.push(Part::Text(format!(
                "\"{}\"",
                s.replace('\\', "\\\\").replace('"', "\\\"")
            )));
        } else {
            self.0.push(Part::Literal(s.as_bytes().to_vec()));
        }
        self
    }
    fn mailbox(self, name: &str) -> Self {
        self.astring(&utf7_encode(name))
    }
    /// A label as it appears in an X-GM-LABELS list: system labels (`\Inbox`) are bare atoms. A lone `\` is not a system
    /// label (the remainder must be non-empty) and is sent as a quoted string.
    fn label(self, l: &str) -> Self {
        match l.strip_prefix('\\') {
            Some(rest) if !rest.is_empty() && rest.chars().all(|c| c.is_ascii_alphanumeric()) => {
                self.text(l)
            }
            _ => self.astring(&utf7_encode(l)),
        }
    }
}

struct Reply {
    untagged: Vec<Vec<u8>>,
}

pub struct Imap {
    io: BufReader<Box<dyn Transport>>,
    tag: u32,
    selected: Option<(String, bool)>,
    limits: Limits,
    /// Per-command state, reset by `begin`.
    read_timeout: Duration,
    deadline: Instant,
    deadline_len: Duration,
    total: usize,
    /// Set after a transport-level failure (timeout, limit, closed connection): the stream is out of sync, nothing more is sent.
    dead: Option<String>,
}

fn tls_config() -> R<Arc<rustls::ClientConfig>> {
    let mut roots = rustls::RootCertStore::empty();
    roots.extend(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let cfg = rustls::ClientConfig::builder_with_provider(Arc::new(
        rustls::crypto::ring::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|e| format!("imap: TLS setup failed: {e}"))?
    .with_root_certificates(roots)
    .with_no_client_auth();
    Ok(Arc::new(cfg))
}

impl Imap {
    pub fn connect(host: &str, port: u16) -> R<Self> {
        let limits = Limits::default();
        let addrs: Vec<_> = (host, port)
            .to_socket_addrs()
            .map_err(|e| format!("imap: cannot resolve {host}: {e}"))?
            .collect();
        let mut last = format!("imap: no address for {host}");
        let mut tcp = None;
        for a in addrs {
            match TcpStream::connect_timeout(&a, limits.login_read) {
                Ok(s) => {
                    tcp = Some(s);
                    break;
                }
                Err(e) => last = format!("imap: cannot connect to {host}:{port}: {e}"),
            }
        }
        let mut tcp = tcp.ok_or(last)?;
        tcp.set_timeout(limits.login_read)
            .map_err(|e| format!("imap: cannot set timeouts: {e}"))?;
        let name = rustls::pki_types::ServerName::try_from(host.to_owned())
            .map_err(|e| format!("imap: bad server name {host}: {e}"))?;
        let conn = rustls::ClientConnection::new(tls_config()?, name)
            .map_err(|e| format!("imap: TLS handshake with {host} failed: {e}"))?;
        Self::over(Box::new(rustls::StreamOwned::new(conn, tcp)), limits)
            .map_err(|e| format!("{e} (while connecting to {host}:{port})"))
    }

    /// Runs the protocol over any stream and reads the server greeting. Production passes TLS; tests pass plain TCP.
    pub fn over(stream: Box<dyn Transport>, limits: Limits) -> R<Self> {
        let mut me = Imap {
            io: BufReader::new(stream),
            tag: 0,
            selected: None,
            limits,
            read_timeout: limits.login_read,
            deadline: Instant::now() + limits.login_deadline,
            deadline_len: limits.login_deadline,
            total: 0,
            dead: None,
        };
        me.begin(limits.login_read, limits.login_deadline);
        let greeting = me.read_line().inspect_err(|e| log_failure("greeting", e))?;
        let g = String::from_utf8_lossy(&greeting).into_owned();
        if !g.starts_with("* OK") && !g.starts_with("* PREAUTH") {
            let e = format!("imap: server greeting was not OK: {}", g.trim());
            log_failure("greeting", &e);
            return Err(e);
        }
        Ok(me)
    }

    fn begin(&mut self, read: Duration, deadline: Duration) {
        self.read_timeout = read;
        self.deadline = Instant::now() + deadline;
        self.deadline_len = deadline;
        self.total = 0;
    }

    /// A limit violation: logged as a structured event, returned as a loud error naming the limit.
    fn limit(&self, name: &str, detail: String) -> String {
        eprintln!(
            "{}",
            json!({"event": "imap.limit_exceeded", "limit": name, "detail": detail})
        );
        format!("imap: {detail}")
    }

    /// Before every read or write: enforce the wall-clock deadline and arm the socket timeout.
    fn arm(&mut self) -> R<()> {
        let left = self.deadline.saturating_duration_since(Instant::now());
        if left.is_zero() {
            return Err(self.limit(
                "deadline",
                format!(
                    "the command ran past its overall deadline of {} (deadline limit)",
                    secs(self.deadline_len)
                ),
            ));
        }
        let t = self.read_timeout.min(left).max(Duration::from_millis(1));
        self.io
            .get_mut()
            .set_timeout(t)
            .map_err(|e| format!("imap: cannot set the timeout: {e}"))
    }

    fn io_err(&self, what: &str, e: std::io::Error) -> String {
        use std::io::ErrorKind::{TimedOut, WouldBlock};
        if matches!(e.kind(), WouldBlock | TimedOut) {
            if Instant::now() >= self.deadline {
                return self.limit(
                    "deadline",
                    format!(
                        "the command ran past its overall deadline of {} (deadline limit)",
                        secs(self.deadline_len)
                    ),
                );
            }
            format!(
                "imap: timed out after {} waiting for the server ({what})",
                secs(self.read_timeout)
            )
        } else {
            format!("imap: {what} failed: {e}")
        }
    }

    fn count(&mut self, n: usize) -> R<()> {
        self.total += n;
        if self.total > self.limits.max_total {
            return Err(self.limit(
                "total",
                format!(
                    "the response to one command exceeded the {} total limit",
                    human_bytes(self.limits.max_total)
                ),
            ));
        }
        Ok(())
    }

    /// One line including its `\n`, at most `max_line` bytes.
    fn read_line(&mut self) -> R<Vec<u8>> {
        let mut line = vec![];
        loop {
            self.arm()?;
            let (take, done) = match self.io.fill_buf() {
                Ok([]) => {
                    return Err(if line.is_empty() {
                        "imap: connection closed by the server".into()
                    } else {
                        "imap: connection closed by the server in the middle of a response line"
                            .into()
                    })
                }
                Ok(buf) => {
                    let (take, done) = match buf.iter().position(|b| *b == b'\n') {
                        Some(i) => (i + 1, true),
                        None => (buf.len(), false),
                    };
                    if line.len() + take <= self.limits.max_line {
                        line.extend_from_slice(&buf[..take]);
                    }
                    (take, done)
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(self.io_err("read", e)),
            };
            if line.len() + take > self.limits.max_line {
                return Err(self.limit(
                    "line",
                    format!(
                        "a response line is longer than the {} line limit",
                        human_bytes(self.limits.max_line)
                    ),
                ));
            }
            self.io.consume(take);
            self.count(take)?;
            if done {
                return Ok(line);
            }
        }
    }

    /// Appends exactly `n` literal bytes to `out`, read incrementally (nothing is allocated up front).
    fn read_literal(&mut self, n: usize, out: &mut Vec<u8>) -> R<()> {
        if n > self.limits.max_literal {
            return Err(self.limit(
                "literal",
                format!(
                    "a server literal of {n} bytes is over the {} literal limit",
                    human_bytes(self.limits.max_literal)
                ),
            ));
        }
        out.reserve(n.min(64 * 1024));
        let mut left = n;
        while left > 0 {
            self.arm()?;
            let take = match self.io.fill_buf() {
                Ok([]) => {
                    return Err(format!(
                        "imap: connection closed by the server inside a {n} byte literal ({left} bytes missing)"
                    ))
                }
                Ok(buf) => {
                    let take = buf.len().min(left);
                    out.extend_from_slice(&buf[..take]);
                    take
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
                Err(e) => return Err(self.io_err(&format!("reading a {n} byte literal"), e)),
            };
            self.io.consume(take);
            left -= take;
            self.count(take)?;
        }
        Ok(())
    }

    /// One full untagged response including its literals.
    fn read_response_line(&mut self) -> R<Vec<u8>> {
        let mut full = self.read_line()?;
        loop {
            let t = full.strip_suffix(b"\r\n").unwrap_or(&full);
            let Some(open) = t
                .iter()
                .rposition(|b| *b == b'{')
                .filter(|_| t.last() == Some(&b'}'))
            else {
                return Ok(full);
            };
            let Some(n) = std::str::from_utf8(&t[open + 1..t.len() - 1])
                .ok()
                .and_then(|s| s.parse::<usize>().ok())
            else {
                return Ok(full);
            };
            self.read_literal(n, &mut full)?;
            full.extend(self.read_line()?);
        }
    }

    /// Runs one command. Errors are `imap: <op>: server said: <tagged status text>` and are logged.
    fn run(&mut self, op: &str, cmd: Cmd) -> R<Reply> {
        self.begin(self.limits.command_read, self.limits.command_deadline);
        self.run_inner(cmd).map_err(|e| {
            let e = format!("imap: {op}: {}", e.trim_start_matches("imap: "));
            log_failure(op, &e);
            e
        })
    }

    /// A command that changes mailbox state (STORE, COPY, APPEND, EXPUNGE): whatever was selected is stale afterwards,
    /// so the next command re-issues SELECT/EXAMINE.
    fn run_mut(&mut self, op: &str, cmd: Cmd) -> R<Reply> {
        let r = self.run(op, cmd);
        self.selected = None;
        r
    }

    fn run_inner(&mut self, cmd: Cmd) -> R<Reply> {
        if let Some(d) = &self.dead {
            return Err(format!(
                "imap: the session was closed after an earlier failure ({})",
                d.trim_start_matches("imap: ")
            ));
        }
        let r = self.run_unchecked(cmd);
        if let Err(e) = &r {
            if !e.starts_with("server said:") {
                self.dead = Some(e.clone());
            }
        }
        r
    }

    fn run_unchecked(&mut self, cmd: Cmd) -> R<Reply> {
        self.tag += 1;
        let tag = format!("S{:04}", self.tag);
        let mut buf = format!("{tag} ").into_bytes();
        for part in cmd.0 {
            match part {
                Part::Text(t) => buf.extend(t.bytes()),
                Part::Literal(bytes) => {
                    buf.extend(format!("{{{}}}\r\n", bytes.len()).bytes());
                    self.write_all(&buf)?;
                    buf.clear();
                    loop {
                        let l = self.read_line()?;
                        if l.starts_with(b"+") {
                            break;
                        }
                        if l.starts_with(tag.as_bytes()) {
                            return Err(status_error(&l, &tag));
                        }
                        if l.starts_with(b"* BYE") {
                            return Err(format!(
                                "server closed the connection: {}",
                                String::from_utf8_lossy(&l).trim()
                            ));
                        }
                    }
                    buf.extend(bytes);
                }
            }
        }
        buf.extend(b"\r\n");
        self.write_all(&buf)?;
        let mut untagged = vec![];
        loop {
            let line = self.read_response_line()?;
            if line.starts_with(tag.as_bytes()) {
                let t = String::from_utf8_lossy(&line[tag.len()..])
                    .trim()
                    .to_ascii_uppercase();
                return if t.starts_with("OK") {
                    Ok(Reply { untagged })
                } else {
                    Err(status_error(&line, &tag))
                };
            }
            if line.starts_with(b"* BYE") {
                return Err(format!(
                    "server closed the connection: {}",
                    String::from_utf8_lossy(&line).trim()
                ));
            }
            untagged.push(line);
        }
    }

    fn write_all(&mut self, b: &[u8]) -> R<()> {
        self.arm()?;
        let r = {
            let s = self.io.get_mut();
            s.write_all(b).and_then(|_| s.flush())
        };
        r.map_err(|e| self.io_err("write", e))
    }

    pub fn login(&mut self, user: &str, password: &str) -> R<()> {
        // The command line carries the password; errors below only ever contain the server's reply text.
        self.begin(self.limits.login_read, self.limits.login_deadline);
        match self.run_inner(Cmd::new("LOGIN ").astring(user).text(" ").astring(password)) {
            Ok(_) => Ok(()),
            Err(e) => {
                let msg = e.replace(password, "***");
                log_failure("login", &msg);
                Err(format!(
                    "imap: login failed: {}",
                    msg.trim_start_matches("imap: ")
                ))
            }
        }
    }

    fn select(&mut self, mailbox: &str, write: bool) -> R<()> {
        if let Some((m, w)) = &self.selected {
            if m == mailbox && (*w || !write) {
                return Ok(());
            }
        }
        let verb = if write { "SELECT " } else { "EXAMINE " };
        self.selected = None;
        self.run(
            &format!("select {mailbox}"),
            Cmd::new(verb).mailbox(mailbox),
        )?;
        self.selected = Some((mailbox.to_owned(), write));
        Ok(())
    }
}

fn status_error(line: &[u8], tag: &str) -> String {
    let t = String::from_utf8_lossy(&line[tag.len().min(line.len())..])
        .trim()
        .to_owned();
    format!("server said: {t}")
}

fn uid_set(uids: &[u32]) -> String {
    uids.iter()
        .map(u32::to_string)
        .collect::<Vec<_>>()
        .join(",")
}

fn is_fetch(l: &[u8]) -> bool {
    l.windows(7).take(24).any(|w| w == b" FETCH ")
}

pub struct RealWire {
    imap: Imap,
    email: String,
    password: String,
}

impl Wire for RealWire {
    fn list_mailboxes(&mut self) -> R<Vec<MailboxInfo>> {
        let r = self
            .imap
            .run("list mailboxes", Cmd::new("LIST \"\" \"*\""))?;
        r.untagged
            .iter()
            .filter(|l| l.starts_with(b"* LIST"))
            .map(|l| parse_list(l))
            .collect()
    }
    fn create_mailbox(&mut self, name: &str) -> R<()> {
        self.imap
            .run_mut(
                &format!("create label {name}"),
                Cmd::new("CREATE ").mailbox(name),
            )
            .map(|_| ())
    }
    fn search(&mut self, mailbox: &str, q: &Search) -> R<Vec<u32>> {
        self.imap.select(mailbox, false)?;
        let cmd = match q {
            Search::All => Cmd::new("UID SEARCH ALL"),
            Search::Raw(s) => Cmd::new("UID SEARCH X-GM-RAW ").astring(s),
            Search::MsgId(n) => Cmd::new(&format!("UID SEARCH X-GM-MSGID {n}")),
            Search::ThrId(n) => Cmd::new(&format!("UID SEARCH X-GM-THRID {n}")),
        };
        let r = self.imap.run(&format!("search in {mailbox}"), cmd)?;
        Ok(parse_search(&r.untagged))
    }
    fn fetch_meta(
        &mut self,
        mailbox: &str,
        uids: &[u32],
        preview_bytes: Option<u32>,
    ) -> R<Vec<Meta>> {
        if uids.is_empty() {
            return Ok(vec![]);
        }
        self.imap.select(mailbox, false)?;
        let body = preview_bytes
            .map(|n| format!(" BODY.PEEK[]<0.{n}>"))
            .unwrap_or_default();
        let cmd = Cmd::new(&format!(
            "UID FETCH {} (UID X-GM-MSGID X-GM-THRID X-GM-LABELS FLAGS INTERNALDATE{body})",
            uid_set(uids)
        ));
        let r = self
            .imap
            .run(&format!("fetch metadata in {mailbox}"), cmd)?;
        let mut out = vec![];
        for l in r.untagged.iter().filter(|l| is_fetch(l)) {
            if let Some(m) = parse_fetch(l)? {
                out.push(m);
            }
        }
        Ok(out)
    }
    fn fetch_raw(&mut self, mailbox: &str, uid: u32) -> R<Vec<u8>> {
        self.imap.select(mailbox, false)?;
        let r = self.imap.run(
            &format!("fetch message in {mailbox}"),
            Cmd::new(&format!("UID FETCH {uid} (UID BODY.PEEK[])")),
        )?;
        for l in r.untagged.iter().filter(|l| is_fetch(l)) {
            if let Some(m) = parse_fetch(l)? {
                if m.uid == uid {
                    return m
                        .body
                        .ok_or_else(|| format!("imap: fetch message in {mailbox}: server returned no body for UID {uid}"));
                }
            }
        }
        Err(format!(
            "imap: fetch message in {mailbox}: UID {uid} was not returned (deleted meanwhile?)"
        ))
    }
    fn store_labels(&mut self, mailbox: &str, uids: &[u32], add: bool, labels: &[String]) -> R<()> {
        self.imap.select(mailbox, true)?;
        let mut cmd = Cmd::new(&format!(
            "UID STORE {} {}X-GM-LABELS (",
            uid_set(uids),
            if add { "+" } else { "-" }
        ));
        for (i, l) in labels.iter().enumerate() {
            if i > 0 {
                cmd = cmd.text(" ");
            }
            cmd = cmd.label(l);
        }
        self.imap
            .run_mut(&format!("store labels in {mailbox}"), cmd.text(")"))
            .map(|_| ())
    }
    fn store_flags(&mut self, mailbox: &str, uids: &[u32], add: bool, flags: &[String]) -> R<()> {
        self.imap.select(mailbox, true)?;
        let cmd = Cmd::new(&format!(
            "UID STORE {} {}FLAGS.SILENT ({})",
            uid_set(uids),
            if add { "+" } else { "-" },
            flags.join(" ")
        ));
        self.imap
            .run_mut(&format!("store flags in {mailbox}"), cmd)
            .map(|_| ())
    }
    fn copy(&mut self, mailbox: &str, uid: u32, dest: &str) -> R<()> {
        self.imap.select(mailbox, true)?;
        self.imap
            .run_mut(
                &format!("copy {mailbox} to {dest}"),
                Cmd::new(&format!("UID COPY {uid} ")).mailbox(dest),
            )
            .map(|_| ())
    }
    fn append(&mut self, mailbox: &str, flags: &[String], raw: &[u8]) -> R<()> {
        let mut cmd = Cmd::new("APPEND ")
            .mailbox(mailbox)
            .text(&format!(" ({}) ", flags.join(" ")));
        cmd.0.push(Part::Literal(raw.to_vec()));
        self.imap
            .run_mut(&format!("append to {mailbox}"), cmd)
            .map(|_| ())
    }
    fn delete(&mut self, mailbox: &str, uid: u32) -> R<()> {
        self.imap.select(mailbox, true)?;
        self.imap.run_mut(
            &format!("flag deleted in {mailbox}"),
            Cmd::new(&format!("UID STORE {uid} +FLAGS.SILENT (\\Deleted)")),
        )?;
        // The STORE invalidated the selection; the expunge needs the mailbox selected again.
        self.imap.select(mailbox, true)?;
        self.imap
            .run_mut(
                &format!("expunge in {mailbox}"),
                Cmd::new(&format!("UID EXPUNGE {uid}")),
            )
            .map(|_| ())
    }
    fn send(&mut self, from: &str, recipients: &[String], raw: &[u8]) -> R<()> {
        use lettre::{
            address::Envelope, transport::smtp::authentication::Credentials, Address,
            SmtpTransport, Transport,
        };
        let parse = |a: &str| {
            a.parse::<Address>()
                .map_err(|e| format!("imap: send: bad address {a:?}: {e}"))
        };
        let env = Envelope::new(
            Some(parse(from)?),
            recipients.iter().map(|r| parse(r)).collect::<R<Vec<_>>>()?,
        )
        .map_err(|e| format!("imap: send: bad envelope: {e}"))?;
        let mailer = SmtpTransport::relay(SMTP_HOST)
            .map_err(|e| format!("imap: send: cannot set up {SMTP_HOST}: {e}"))?
            .credentials(Credentials::new(self.email.clone(), self.password.clone()))
            .timeout(Some(COMMAND_TIMEOUT))
            .build();
        let raw = raw.to_vec();
        let r = mailer.send_raw(&env, &raw);
        r.map(|_| ()).map_err(|e| {
            let msg = e.to_string().replace(&self.password, "***");
            log_failure("smtp send", &msg);
            format!("imap: send over {SMTP_HOST}: {msg}")
        })
    }
    fn noop(&mut self) -> R<()> {
        self.imap.run("noop", Cmd::new("NOOP")).map(|_| ())
    }
    fn invalidate_selection(&mut self) {
        self.imap.selected = None;
    }
}

impl RealWire {
    /// Wraps an already logged-in `Imap` (also used by the scripted-server tests).
    #[cfg(test)]
    fn over(imap: Imap) -> Self {
        RealWire {
            imap,
            email: "me@gmail.com".into(),
            password: "unused".into(),
        }
    }
}

impl Drop for RealWire {
    fn drop(&mut self) {
        if self.imap.dead.is_none() {
            self.imap
                .begin(Duration::from_secs(5), Duration::from_secs(5));
            let _ = self.imap.write_all(b"ZZZZ LOGOUT\r\n");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fetch_with_gmail_extensions_and_literal() {
        let mut line = b"* 7 FETCH (UID 42 X-GM-MSGID 1278455344230334865 X-GM-THRID 1266894439832287888 X-GM-LABELS (\\Inbox \\Sent \"Muy Importante\" &AOk-t&AOk-) FLAGS (\\Seen $Forwarded) INTERNALDATE \"05-Mar-2024 14:30:00 +0100\" BODY[]<0> {11}\r\n".to_vec();
        line.extend(b"Subject: hi");
        line.extend(b")\r\n");
        let m = parse_fetch(&line).unwrap().unwrap();
        assert_eq!(m.uid, 42);
        assert_eq!(m.msgid, 1278455344230334865);
        assert_eq!(m.thrid, 1266894439832287888);
        assert_eq!(
            m.labels,
            ["\\Inbox", "\\Sent", "Muy Importante", "\u{e9}t\u{e9}"]
        );
        assert_eq!(m.flags, ["\\Seen", "$Forwarded"]);
        assert_eq!(m.internal_ms, 1709645400000);
        assert_eq!(m.body.as_deref(), Some(&b"Subject: hi"[..]));
    }

    #[test]
    fn fetch_literal_containing_parens_and_without_uid() {
        let mut line = b"* 1 FETCH (UID 5 BODY[] {9}\r\n".to_vec();
        line.extend(b") { \" ( x");
        line.extend(b")\r\n");
        assert_eq!(
            parse_fetch(&line).unwrap().unwrap().body.unwrap(),
            b") { \" ( x"
        );
        assert!(parse_fetch(b"* 3 FETCH (FLAGS (\\Seen))\r\n")
            .unwrap()
            .is_none());
    }

    #[test]
    fn list_and_search_parsing() {
        let m =
            parse_list(b"* LIST (\\HasNoChildren \\All) \"/\" \"[Gmail]/All Mail\"\r\n").unwrap();
        assert_eq!(
            m,
            MailboxInfo {
                name: "[Gmail]/All Mail".into(),
                attrs: vec!["\\HasNoChildren".into(), "\\All".into()]
            }
        );
        let m = parse_list(b"* LIST (\\HasNoChildren) \"/\" \"R&AOk-unions\"\r\n").unwrap();
        assert_eq!(m.name, "R\u{e9}unions");
        let m = parse_list(b"* LIST () \"/\" INBOX\r\n").unwrap();
        assert_eq!(m.name, "INBOX");
        assert_eq!(
            parse_search(&[b"* SEARCH 5 2 9\r\n".to_vec(), b"* SEARCH\r\n".to_vec()]),
            [2, 5, 9]
        );
    }

    #[test]
    fn command_quoting_uses_literals_for_non_ascii() {
        let c = Cmd::new("UID SEARCH X-GM-RAW ").astring("from:a \"b\" \\");
        assert!(matches!(&c.0[1], Part::Text(t) if t == "\"from:a \\\"b\\\" \\\\\""));
        let c = Cmd::new("X ").astring("caf\u{e9}\r\n");
        assert!(matches!(&c.0[1], Part::Literal(_)));
    }

    #[test]
    fn a_lone_backslash_is_not_a_system_label() {
        let c = Cmd::new("X ").label("\\");
        assert!(
            matches!(&c.0[1], Part::Text(t) if t == "\"\\\\\""),
            "a lone backslash must be a quoted string, got {:?}",
            c.0.iter()
                .map(|p| match p {
                    Part::Text(t) => t.clone(),
                    Part::Literal(_) => "<lit>".into(),
                })
                .collect::<Vec<_>>()
        );
        let c = Cmd::new("X ").label("\\Inbox");
        assert!(matches!(&c.0[1], Part::Text(t) if t == "\\Inbox"));
        let c = Cmd::new("X ").label("\\In-box");
        assert!(matches!(&c.0[1], Part::Text(t) if t.starts_with('"')));
    }

    // ------------------------------------------------------------ scripted-server tests (plain TCP on 127.0.0.1)

    use std::net::TcpListener;

    enum Step {
        /// The client must send exactly this line (without CRLF).
        Expect(String),
        /// The client must send exactly these bytes.
        ExpectBytes(Vec<u8>),
        Send(Vec<u8>),
        /// The client must send nothing for this many ms (proves it waits for the `+` continuation).
        Quiet(u64),
        /// Sends the bytes one at a time with this pause (a slow drip).
        Drip(Vec<u8>, u64),
        /// Keeps the connection open and silent.
        Hang(u64),
    }
    fn send(t: &str) -> Step {
        Step::Send(t.as_bytes().to_vec())
    }
    fn expect(t: &str) -> Step {
        Step::Expect(t.to_owned())
    }
    struct Server {
        port: u16,
        handle: std::thread::JoinHandle<Result<(), String>>,
    }
    fn serve(script: Vec<Step>) -> Server {
        let l = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = l.local_addr().unwrap().port();
        let handle = std::thread::spawn(move || {
            let (mut st, _) = l.accept().map_err(|e| e.to_string())?;
            st.set_read_timeout(Some(Duration::from_secs(5))).ok();
            let mut rd = BufReader::new(st.try_clone().map_err(|e| e.to_string())?);
            for (n, step) in script.into_iter().enumerate() {
                match step {
                    Step::Expect(want) => {
                        let mut line = String::new();
                        let got = rd
                            .read_line(&mut line)
                            .map_err(|e| format!("step {n}: waiting for {want:?}: {e}"))?;
                        if got == 0 {
                            return Err(format!(
                                "step {n}: client closed while the server waited for {want:?}"
                            ));
                        }
                        if line.trim_end_matches("\r\n") != want {
                            return Err(format!(
                                "step {n}: expected {want:?}, client sent {line:?}"
                            ));
                        }
                    }
                    Step::ExpectBytes(want) => {
                        let mut got = vec![0u8; want.len()];
                        rd.read_exact(&mut got)
                            .map_err(|e| format!("step {n}: reading {} bytes: {e}", want.len()))?;
                        if got != want {
                            return Err(format!("step {n}: client sent other bytes than expected"));
                        }
                    }
                    Step::Send(b) => {
                        let _ = st.write_all(&b);
                    }
                    Step::Quiet(ms) => {
                        st.set_read_timeout(Some(Duration::from_millis(ms))).ok();
                        let mut b = [0u8; 1];
                        match st.peek(&mut b) {
                            Ok(k) if k > 0 => {
                                return Err(format!(
                                    "step {n}: the client sent data before the server allowed it"
                                ))
                            }
                            _ => {}
                        }
                        st.set_read_timeout(Some(Duration::from_secs(5))).ok();
                    }
                    Step::Drip(bytes, ms) => {
                        for b in bytes {
                            if st.write_all(&[b]).is_err() {
                                break;
                            }
                            std::thread::sleep(Duration::from_millis(ms));
                        }
                    }
                    Step::Hang(ms) => std::thread::sleep(Duration::from_millis(ms)),
                }
            }
            Ok(())
        });
        Server { port, handle }
    }
    fn client(port: u16, limits: Limits) -> R<Imap> {
        let tcp = TcpStream::connect(("127.0.0.1", port)).unwrap();
        Imap::over(Box::new(tcp), limits)
    }
    fn fast() -> Limits {
        Limits {
            command_read: Duration::from_millis(200),
            command_deadline: Duration::from_secs(5),
            ..Limits::default()
        }
    }
    /// Closes the client side, then proves the server saw exactly the scripted conversation.
    fn finish(srv: Server, client: impl Sized) {
        drop(client);
        srv.handle
            .join()
            .unwrap()
            .expect("the client followed the script");
    }
    const GREETING: &str = "* OK Gimap ready for requests from 127.0.0.1 x1\r\n";

    #[test]
    fn greeting_then_login_ok() {
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 LOGIN \"me@gmail.com\" \"secret\""),
            send("* CAPABILITY IMAP4rev1 X-GM-EXT-1\r\nS0001 OK me@gmail.com authenticated (Success)\r\n"),
        ]);
        let mut im = client(srv.port, Limits::default()).unwrap();
        im.login("me@gmail.com", "secret").unwrap();
        finish(srv, im);
    }

    #[test]
    fn a_greeting_that_is_not_ok_is_an_error() {
        let srv = serve(vec![send("* BYE go away\r\n")]);
        let e = client(srv.port, Limits::default()).err().unwrap();
        assert!(
            e.starts_with("imap:") && e.contains("greeting") && e.contains("go away"),
            "{e}"
        );
        finish(srv, ());
    }

    #[test]
    fn login_no_reports_the_server_text_and_never_the_password() {
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 LOGIN \"me@gmail.com\" \"hunter2pass\""),
            // A server that echoes the credentials back must still not leak the password.
            send(
                "S0001 NO [AUTHENTICATIONFAILED] Invalid credentials for hunter2pass (Failure)\r\n",
            ),
        ]);
        let mut im = client(srv.port, Limits::default()).unwrap();
        let e = im.login("me@gmail.com", "hunter2pass").unwrap_err();
        assert!(e.starts_with("imap: login failed:"), "{e}");
        assert!(
            e.contains("AUTHENTICATIONFAILED") && e.contains("Invalid credentials"),
            "{e}"
        );
        assert!(
            !e.contains("hunter2pass"),
            "the password leaked into the error: {e}"
        );
        finish(srv, im);
    }

    #[test]
    fn login_quotes_quote_backslash_and_space_in_the_password() {
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 LOGIN \"me@gmail.com\" \"a\\\"b\\\\c d\""),
            send("S0001 OK authenticated\r\n"),
        ]);
        let mut im = client(srv.port, Limits::default()).unwrap();
        im.login("me@gmail.com", "a\"b\\c d").unwrap();
        finish(srv, im);
    }

    #[test]
    fn uid_fetch_literal_with_crlf_inside_is_read_by_length() {
        let body = b"Subject: hi\r\n\r\nline two\r\n* 9 FETCH (not a response)\r\n";
        let mut fetch = format!(
            "* 1 FETCH (UID 42 X-GM-MSGID 1278455344230334865 X-GM-THRID 1266894439832287888 X-GM-LABELS (\\Inbox) FLAGS (\\Seen) INTERNALDATE \"05-Mar-2024 14:30:00 +0100\" BODY[]<0> {{{}}}\r\n",
            body.len()
        )
        .into_bytes();
        fetch.extend(body);
        fetch.extend(b")\r\nS0002 OK Success\r\n");
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 EXAMINE \"INBOX\""),
            send("* 5 EXISTS\r\nS0001 OK [READ-ONLY] INBOX selected. (Success)\r\n"),
            expect("S0002 UID FETCH 42 (UID X-GM-MSGID X-GM-THRID X-GM-LABELS FLAGS INTERNALDATE BODY.PEEK[]<0.100>)"),
            Step::Send(fetch),
        ]);
        let mut w = RealWire::over(client(srv.port, fast()).unwrap());
        let metas = w.fetch_meta("INBOX", &[42], Some(100)).unwrap();
        assert_eq!(metas.len(), 1);
        assert_eq!(metas[0].uid, 42);
        assert_eq!(metas[0].body.as_deref(), Some(&body[..]));
        finish(srv, w);
    }

    #[test]
    fn append_waits_for_the_continuation_before_sending_the_literal() {
        let raw = b"Subject: x\r\n\r\nbody\r\n".to_vec();
        let srv = serve(vec![
            send(GREETING),
            expect(&format!(
                "S0001 APPEND \"[Gmail]/Drafts\" (\\Draft) {{{}}}",
                raw.len()
            )),
            Step::Quiet(150),
            send("+ Ready for literal data\r\n"),
            Step::ExpectBytes(raw.clone()),
            expect(""),
            send("S0001 OK [APPENDUID 1 7] (Success)\r\n"),
        ]);
        let mut w = RealWire::over(client(srv.port, fast()).unwrap());
        w.append("[Gmail]/Drafts", &["\\Draft".into()], &raw)
            .unwrap();
        finish(srv, w);
    }

    #[test]
    fn append_refused_before_the_continuation_is_an_error() {
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 APPEND \"Nope\" () {3}"),
            send("S0001 NO [TRYCREATE] Nope does not exist (Failure)\r\n"),
        ]);
        let mut w = RealWire::over(client(srv.port, fast()).unwrap());
        let e = w.append("Nope", &[], b"abc").unwrap_err();
        assert!(
            e.starts_with("imap: append to Nope:") && e.contains("TRYCREATE"),
            "{e}"
        );
        finish(srv, w);
    }

    #[test]
    fn server_bye_mid_command_is_an_error_and_the_session_stays_closed() {
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 LIST \"\" \"*\""),
            send("* LIST () \"/\" INBOX\r\n* BYE Gmail is shutting down\r\n"),
        ]);
        let mut w = RealWire::over(client(srv.port, fast()).unwrap());
        let e = w.list_mailboxes().unwrap_err();
        assert!(
            e.starts_with("imap: list mailboxes:")
                && e.contains("closed the connection")
                && e.contains("BYE"),
            "{e}"
        );
        let again = w.list_mailboxes().unwrap_err();
        assert!(again.contains("closed after an earlier failure"), "{again}");
        finish(srv, w);
    }

    #[test]
    fn a_literal_cut_short_by_a_closed_connection_is_an_error() {
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 EXAMINE \"INBOX\""),
            send("S0001 OK done\r\n"),
            expect("S0002 UID FETCH 7 (UID BODY.PEEK[])"),
            send("* 1 FETCH (UID 7 BODY[] {100}\r\nonly a few bytes"),
        ]);
        let mut w = RealWire::over(client(srv.port, fast()).unwrap());
        let e = w.fetch_raw("INBOX", 7).unwrap_err();
        assert!(
            e.starts_with("imap: fetch message in INBOX:") && e.contains("100 byte literal"),
            "{e}"
        );
        finish(srv, w);
    }

    #[test]
    fn a_silent_server_times_out_naming_the_command_and_the_duration() {
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 LIST \"\" \"*\""),
            Step::Hang(1500),
        ]);
        let mut w = RealWire::over(client(srv.port, fast()).unwrap());
        let t = Instant::now();
        let e = w.list_mailboxes().unwrap_err();
        assert!(
            t.elapsed() < Duration::from_secs(1),
            "the timeout did not fire in time"
        );
        assert!(
            e.starts_with("imap: list mailboxes:") && e.contains("timed out after 0.2s"),
            "{e}"
        );
        finish(srv, w);
    }

    #[test]
    fn a_response_line_over_the_cap_is_an_error() {
        let mut huge = b"* LIST (\\All) \"/\" \"".to_vec();
        huge.extend(std::iter::repeat_n(b'a', 70_000));
        huge.extend(b"\"\r\n");
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 LIST \"\" \"*\""),
            Step::Send(huge),
        ]);
        let mut w = RealWire::over(client(srv.port, fast()).unwrap());
        let e = w.list_mailboxes().unwrap_err();
        assert!(
            e.starts_with("imap: list mailboxes:") && e.contains("64 KiB line limit"),
            "{e}"
        );
        finish(srv, w);
    }

    #[test]
    fn literal_total_and_deadline_limits_are_loud() {
        // Literal over the cap: refused from its header, nothing is allocated for it.
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 LIST \"\" \"*\""),
            send("* LIST () \"/\" {100}\r\n"),
        ]);
        let lim = Limits {
            max_literal: 10,
            ..fast()
        };
        let mut w = RealWire::over(client(srv.port, lim).unwrap());
        let e = w.list_mailboxes().unwrap_err();
        assert!(
            e.contains("100 bytes") && e.contains("10 bytes literal limit"),
            "{e}"
        );
        finish(srv, w);
        // Many small untagged lines add up past the total cap.
        let mut lines = vec![send(GREETING), expect("S0001 LIST \"\" \"*\"")];
        for _ in 0..30 {
            lines.push(send("* LIST () \"/\" INBOX\r\n"));
        }
        let srv = serve(lines);
        let lim = Limits {
            max_total: 200,
            ..fast()
        };
        let mut w = RealWire::over(client(srv.port, lim).unwrap());
        let e = w.list_mailboxes().unwrap_err();
        assert!(e.contains("200 bytes total limit"), "{e}");
        finish(srv, w);
        // A slow drip never trips the per-read timeout but cannot outlive the overall deadline.
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 LIST \"\" \"*\""),
            Step::Drip(b"* LIST () \"/\" INBOXINBOXINBOX".to_vec(), 40),
        ]);
        let lim = Limits {
            command_read: Duration::from_millis(500),
            command_deadline: Duration::from_millis(250),
            ..Limits::default()
        };
        let mut w = RealWire::over(client(srv.port, lim).unwrap());
        let e = w.list_mailboxes().unwrap_err();
        assert!(e.contains("deadline"), "{e}");
        finish(srv, w);
    }

    #[test]
    fn list_decodes_modified_utf7_names_and_special_use_flags() {
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 LIST \"\" \"*\""),
            send("* LIST (\\HasNoChildren) \"/\" \"INBOX\"\r\n* LIST (\\HasNoChildren \\Drafts) \"/\" \"[Gmail]/Entw&APw-rfe\"\r\n* LIST (\\HasNoChildren \\All) \"/\" \"[Gmail]/Alle Nachrichten\"\r\n* LIST (\\HasNoChildren) \"/\" \"&AOk-t&AOk- &- Co\"\r\nS0001 OK Success\r\n"),
        ]);
        let mut w = RealWire::over(client(srv.port, fast()).unwrap());
        let boxes = w.list_mailboxes().unwrap();
        assert_eq!(boxes.len(), 4);
        assert_eq!(boxes[1].name, "[Gmail]/Entw\u{fc}rfe");
        assert!(boxes[1].has_attr("\\Drafts"));
        assert!(boxes[2].has_attr("\\all") && boxes[2].name == "[Gmail]/Alle Nachrichten");
        assert_eq!(boxes[3].name, "\u{e9}t\u{e9} & Co");
        finish(srv, w);
    }

    #[test]
    fn selection_is_reissued_after_a_mutating_command_and_after_invalidate() {
        let ok = |n: u32| send(&format!("S{n:04} OK done\r\n"));
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 EXAMINE \"INBOX\""),
            ok(1),
            expect("S0002 UID SEARCH ALL"),
            send("* SEARCH 1 2\r\nS0002 OK done\r\n"),
            // Same mailbox again: no new EXAMINE (nothing changed).
            expect("S0003 UID SEARCH ALL"),
            send("* SEARCH 1 2\r\nS0003 OK done\r\n"),
            expect("S0004 SELECT \"INBOX\""),
            ok(4),
            expect("S0005 UID STORE 1 +FLAGS.SILENT (\\Seen)"),
            ok(5),
            // The STORE made the selected state stale: the next read must EXAMINE again.
            expect("S0006 EXAMINE \"INBOX\""),
            ok(6),
            expect("S0007 UID SEARCH ALL"),
            send("* SEARCH 1 2 3\r\nS0007 OK done\r\n"),
            // Explicit invalidation (a pooled session being reused, or a locate retry).
            expect("S0008 EXAMINE \"INBOX\""),
            ok(8),
            expect("S0009 UID SEARCH ALL"),
            send("* SEARCH 1 2 3 4\r\nS0009 OK done\r\n"),
        ]);
        let mut w = RealWire::over(client(srv.port, fast()).unwrap());
        assert_eq!(w.search("INBOX", &Search::All).unwrap(), [1, 2]);
        assert_eq!(w.search("INBOX", &Search::All).unwrap(), [1, 2]);
        w.store_flags("INBOX", &[1], true, &["\\Seen".into()])
            .unwrap();
        assert_eq!(
            w.search("INBOX", &Search::All).unwrap(),
            [1, 2, 3],
            "re-EXAMINEd after STORE"
        );
        w.invalidate_selection();
        assert_eq!(w.search("INBOX", &Search::All).unwrap(), [1, 2, 3, 4]);
        finish(srv, w);
    }

    #[test]
    fn delete_selects_again_between_the_store_and_the_expunge() {
        let ok = |n: u32| send(&format!("S{n:04} OK done\r\n"));
        let srv = serve(vec![
            send(GREETING),
            expect("S0001 SELECT \"Drafts\""),
            ok(1),
            expect("S0002 UID STORE 9 +FLAGS.SILENT (\\Deleted)"),
            ok(2),
            expect("S0003 SELECT \"Drafts\""),
            ok(3),
            expect("S0004 UID EXPUNGE 9"),
            ok(4),
            expect("S0005 NOOP"),
            ok(5),
        ]);
        let mut w = RealWire::over(client(srv.port, fast()).unwrap());
        w.delete("Drafts", 9).unwrap();
        w.noop().unwrap();
        finish(srv, w);
    }
}
