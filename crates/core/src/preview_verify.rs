//! Loopback page check behind `freddai_share_preview`: a preview link is only handed over when the page
//! loads (status, non-empty body, optional expected text) and the same-origin assets it references load too.
//!
//! Everything stays on `127.0.0.1`: the client ignores proxies and follows redirects only to the same
//! loopback host and port.
use reqwest::{blocking::Client, redirect, StatusCode, Url};
use serde::Serialize;
use std::{
    io::Read,
    time::{Duration, Instant},
};

const REQUEST_TIMEOUT: Duration = Duration::from_secs(10);
const RETRY_EVERY: Duration = Duration::from_millis(500);
const MAX_REDIRECTS: usize = 5;
const MAX_ASSETS: usize = 30;
const MAX_PAGE_BYTES: u64 = 4 * 1024 * 1024;

#[derive(Debug, Clone, Serialize, PartialEq)]
pub struct Report {
    pub ok: bool,
    pub url: String,
    pub status: Option<u16>,
    pub title: Option<String>,
    pub bytes: usize,
    pub assets_checked: usize,
    pub failures: Vec<String>,
}

fn is_loopback_host(host: &str) -> bool {
    matches!(host, "localhost" | "127.0.0.1" | "[::1]" | "::1")
}

fn same_origin(a: &Url, b: &Url) -> bool {
    match (a.host_str(), b.host_str()) {
        (Some(x), Some(y)) => {
            a.scheme() == b.scheme()
                && a.port_or_known_default() == b.port_or_known_default()
                && (x.eq_ignore_ascii_case(y) || (is_loopback_host(x) && is_loopback_host(y)))
        }
        _ => false,
    }
}

fn retryable(status: StatusCode) -> bool {
    matches!(status.as_u16(), 502..=504)
}

/// Checks `http://127.0.0.1:<port><path>`, retrying connection errors and 502/503/504 until `wait`
/// elapses. Safe to call from inside a tokio runtime (the blocking client runs on its own thread).
pub fn verify(port: u16, path: &str, expect_text: Option<&str>, wait: Duration) -> Report {
    let path = path.to_string();
    let expect = expect_text.map(str::to_string);
    let url = format!("http://127.0.0.1:{port}{path}");
    let fallback = url.clone();
    match std::thread::spawn(move || verify_blocking(port, &path, expect.as_deref(), wait)).join() {
        Ok(report) => report,
        Err(_) => failed(fallback, "the verification thread panicked".into()),
    }
}

fn failed(url: String, why: String) -> Report {
    Report {
        ok: false,
        url,
        status: None,
        title: None,
        bytes: 0,
        assets_checked: 0,
        failures: vec![why],
    }
}

fn verify_blocking(port: u16, path: &str, expect: Option<&str>, wait: Duration) -> Report {
    let start_url = format!("http://127.0.0.1:{port}{path}");
    let origin = match Url::parse(&start_url) {
        Ok(u) => u,
        Err(e) => return failed(start_url, format!("invalid URL: {e}")),
    };
    let origin_for_policy = origin.clone();
    let policy = redirect::Policy::custom(move |attempt| {
        if attempt.previous().len() > MAX_REDIRECTS {
            attempt.error(format!("more than {MAX_REDIRECTS} redirects"))
        } else if same_origin(&origin_for_policy, attempt.url()) {
            attempt.follow()
        } else {
            let target = attempt.url().to_string();
            attempt.error(format!("redirects to {target}, which is not this server"))
        }
    });
    let client = match Client::builder()
        .no_proxy()
        .timeout(REQUEST_TIMEOUT)
        .redirect(policy)
        .build()
    {
        Ok(c) => c,
        Err(e) => return failed(start_url, format!("cannot build the HTTP client: {e}")),
    };

    let deadline = Instant::now() + wait;
    let mut last: String;
    let response = loop {
        match client.get(origin.clone()).send() {
            Ok(r) if retryable(r.status()) => last = format!("HTTP {}", r.status().as_u16()),
            Ok(r) => break r,
            Err(e) if e.is_redirect() => return failed(start_url, redirect_message(&e)),
            Err(e) => last = describe_error(&e),
        }
        if Instant::now() + RETRY_EVERY > deadline {
            return failed(
                start_url,
                format!("no usable response within {}s: {last}", wait.as_secs()),
            );
        }
        std::thread::sleep(RETRY_EVERY);
    };

    let final_url = response.url().clone();
    let status = response.status();
    let is_html_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.to_ascii_lowercase().contains("html"));
    let mut body = Vec::new();
    if let Err(e) = response.take(MAX_PAGE_BYTES).read_to_end(&mut body) {
        let mut r = failed(
            final_url.to_string(),
            format!("cannot read the page body: {e}"),
        );
        r.status = Some(status.as_u16());
        return r;
    }
    let text = String::from_utf8_lossy(&body).into_owned();
    let mut report = Report {
        ok: false,
        url: final_url.to_string(),
        status: Some(status.as_u16()),
        title: None,
        bytes: body.len(),
        assets_checked: 0,
        failures: vec![],
    };
    if status.as_u16() >= 400 {
        report
            .failures
            .push(format!("page returned HTTP {}", status.as_u16()));
    }
    if body.iter().all(u8::is_ascii_whitespace) {
        report.failures.push("page body is empty".into());
    }
    if let Some(expected) = expect.filter(|e| !e.is_empty()) {
        if !text.to_lowercase().contains(&expected.to_lowercase()) {
            report.failures.push(format!(
                "page does not contain the expected text {expected:?}"
            ));
        }
    }
    let looks_html = is_html_type || {
        let head = text
            .trim_start()
            .get(..64.min(text.trim_start().len()))
            .unwrap_or("");
        let head = head.to_ascii_lowercase();
        head.starts_with("<!doctype html") || head.starts_with("<html")
    };
    if looks_html && status.as_u16() < 400 {
        let scan = scan_html(&text);
        report.title = scan.title;
        let mut seen = std::collections::HashSet::new();
        let mut urls = Vec::new();
        for raw in scan.assets {
            let Some(u) = resolve_asset(&final_url, &raw) else {
                continue;
            };
            if seen.insert(u.to_string()) {
                urls.push(u);
            }
            if urls.len() >= MAX_ASSETS {
                break;
            }
        }
        for u in urls {
            report.assets_checked += 1;
            if let Some(why) = check_asset(&client, &u) {
                report.failures.push(format!("asset {u} -> {why}"));
            }
        }
    }
    report.ok = report.failures.is_empty();
    report
}

fn redirect_message(e: &reqwest::Error) -> String {
    let mut msg = e.to_string();
    let mut src = std::error::Error::source(e);
    while let Some(s) = src {
        msg = format!("{msg}: {s}");
        src = s.source();
    }
    format!("redirect refused: {msg}")
}

fn describe_error(e: &reqwest::Error) -> String {
    if e.is_timeout() {
        "timed out".into()
    } else if e.is_connect() {
        "connection refused".into()
    } else {
        e.to_string()
    }
}

/// `None` when the asset loads; otherwise the status or error text.
fn check_asset(client: &Client, url: &Url) -> Option<String> {
    let mut last = String::new();
    for attempt in 0..2 {
        match client.get(url.clone()).send() {
            Ok(r) if retryable(r.status()) => last = r.status().as_u16().to_string(),
            Ok(r) if r.status().as_u16() >= 400 => return Some(r.status().as_u16().to_string()),
            Ok(_) => return None,
            Err(e) if e.is_redirect() => return Some(redirect_message(&e)),
            Err(e) => last = describe_error(&e),
        }
        if attempt == 0 {
            std::thread::sleep(RETRY_EVERY);
        }
    }
    Some(last)
}

fn resolve_asset(base: &Url, raw: &str) -> Option<Url> {
    let raw = raw.trim().replace("&amp;", "&");
    let lower = raw.to_ascii_lowercase();
    if raw.is_empty()
        || raw.starts_with('#')
        || ["data:", "blob:", "javascript:", "mailto:", "about:"]
            .iter()
            .any(|p| lower.starts_with(p))
    {
        return None;
    }
    let mut u = base.join(&raw).ok()?;
    if !matches!(u.scheme(), "http" | "https") || !same_origin(base, &u) {
        return None;
    }
    u.set_fragment(None);
    Some(u)
}

#[derive(Default)]
struct Scan {
    title: Option<String>,
    assets: Vec<String>,
}

fn scan_html(html: &str) -> Scan {
    let lower = html.to_ascii_lowercase();
    let bytes = html.as_bytes();
    let mut scan = Scan::default();
    let mut i = 0;
    while let Some(off) = lower[i..].find('<') {
        let start = i + off;
        if lower[start..].starts_with("<!--") {
            i = lower[start + 4..]
                .find("-->")
                .map_or(lower.len(), |e| start + 4 + e + 3);
            continue;
        }
        let name_start = start + 1;
        let name_end = lower[name_start..]
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '-'))
            .map_or(lower.len(), |e| name_start + e);
        let name = &lower[name_start..name_end];
        if name.is_empty() {
            i = name_start;
            continue;
        }
        let (attrs, tag_end) = parse_attrs(bytes, name_end);
        let attr = |n: &str| attrs.iter().find(|(k, _)| k == n).map(|(_, v)| v.as_str());
        match name {
            "script" => {
                if let Some(src) = attr("src") {
                    scan.assets.push(src.to_string());
                }
                i = lower[tag_end..]
                    .find("</script")
                    .map_or(lower.len(), |e| tag_end + e);
                continue;
            }
            "style" => {
                i = lower[tag_end..]
                    .find("</style")
                    .map_or(lower.len(), |e| tag_end + e);
                continue;
            }
            "link" => {
                let rel = attr("rel").unwrap_or("").to_ascii_lowercase();
                if ["stylesheet", "modulepreload", "preload", "icon"]
                    .iter()
                    .any(|k| rel.contains(k))
                {
                    if let Some(href) = attr("href") {
                        scan.assets.push(href.to_string());
                    }
                }
            }
            "img" => {
                if let Some(src) = attr("src") {
                    scan.assets.push(src.to_string());
                }
            }
            "title" if scan.title.is_none() => {
                let end = lower[tag_end..]
                    .find("</title")
                    .map_or(lower.len(), |e| tag_end + e);
                let t = html[tag_end..end]
                    .split_whitespace()
                    .collect::<Vec<_>>()
                    .join(" ");
                if !t.is_empty() {
                    scan.title = Some(t.chars().take(200).collect());
                }
                i = end;
                continue;
            }
            _ => {}
        }
        i = tag_end.max(name_end);
    }
    scan
}

/// Parses attributes from `pos` (just after the tag name) up to the closing `>`; returns them with the
/// index after the `>`. Names are lowercased, values keep their case.
fn parse_attrs(b: &[u8], mut pos: usize) -> (Vec<(String, String)>, usize) {
    let mut attrs = Vec::new();
    let n = b.len();
    while pos < n {
        while pos < n && (b[pos].is_ascii_whitespace() || b[pos] == b'/') {
            pos += 1;
        }
        if pos >= n {
            break;
        }
        if b[pos] == b'>' {
            return (attrs, pos + 1);
        }
        let name_start = pos;
        while pos < n && !b[pos].is_ascii_whitespace() && !matches!(b[pos], b'=' | b'>' | b'/') {
            pos += 1;
        }
        let name = String::from_utf8_lossy(&b[name_start..pos]).to_ascii_lowercase();
        while pos < n && b[pos].is_ascii_whitespace() {
            pos += 1;
        }
        let mut value = String::new();
        if pos < n && b[pos] == b'=' {
            pos += 1;
            while pos < n && b[pos].is_ascii_whitespace() {
                pos += 1;
            }
            if pos < n && (b[pos] == b'"' || b[pos] == b'\'') {
                let q = b[pos];
                pos += 1;
                let vs = pos;
                while pos < n && b[pos] != q {
                    pos += 1;
                }
                value = String::from_utf8_lossy(&b[vs..pos]).into_owned();
                pos = (pos + 1).min(n);
            } else {
                let vs = pos;
                while pos < n && !b[pos].is_ascii_whitespace() && b[pos] != b'>' {
                    pos += 1;
                }
                value = String::from_utf8_lossy(&b[vs..pos]).into_owned();
            }
        }
        if !name.is_empty() {
            attrs.push((name, value));
        }
    }
    (attrs, n)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::Write,
        net::TcpListener,
        sync::{
            atomic::{AtomicUsize, Ordering},
            Arc,
        },
    };

    type Reply = (u16, &'static str, String);

    /// A tiny HTTP/1.1 server (one thread per connection, `Connection: close`) answering through `handler(path, hit_number)`.
    fn serve(handler: impl Fn(&str, usize) -> Reply + Send + Sync + 'static) -> u16 {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let handler = Arc::new(handler);
        let hits = Arc::new(AtomicUsize::new(0));
        std::thread::spawn(move || {
            for stream in listener.incoming().flatten() {
                let handler = handler.clone();
                let hits = hits.clone();
                std::thread::spawn(move || {
                    let mut stream = stream;
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]).to_string();
                    let path = req.split_whitespace().nth(1).unwrap_or("/").to_string();
                    let hit = hits.fetch_add(1, Ordering::SeqCst);
                    let (status, extra, body) = handler(&path, hit);
                    let head = format!(
                        "HTTP/1.1 {status} X\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n",
                        body.len()
                    );
                    let _ = stream.write_all(head.as_bytes());
                    let _ = stream.write_all(body.as_bytes());
                });
            }
        });
        port
    }
    fn html(body: &str) -> Reply {
        (200, "Content-Type: text/html\r\n", body.to_string())
    }
    const SECS5: Duration = Duration::from_secs(5);

    const PAGE: &str = "<!doctype html><html><head><title> My  App </title>\
        <link rel=\"stylesheet\" href=\"/a.css\"><link rel=\"icon\" href=\"data:,\">\
        <script type=\"module\" src=\"/a.js\"></script><script src=\"https://cdn.example/x.js\"></script>\
        <!-- <img src=\"/commented.png\"> --></head><body>hello world<img src='/a.css'></body></html>";

    #[test]
    fn page_with_working_assets_is_ok() {
        let port = serve(|path, _| match path {
            "/" => html(PAGE),
            "/a.css" => (200, "Content-Type: text/css\r\n", "body{}".into()),
            "/a.js" => (200, "Content-Type: text/javascript\r\n", "1".into()),
            _ => (404, "", "no".into()),
        });
        let r = verify(port, "/", Some("HELLO"), SECS5);
        assert!(r.ok, "{r:?}");
        assert_eq!(r.status, Some(200));
        assert_eq!(r.title.as_deref(), Some("My App"));
        assert_eq!(
            r.assets_checked, 2,
            "a.css de-duplicated, external/data/comment skipped"
        );
    }

    #[test]
    fn missing_asset_fails_and_is_named() {
        let port = serve(|path, _| match path {
            "/" => html("<html><link rel=stylesheet href=/missing.css><body>x</body></html>"),
            _ => (404, "", "no".into()),
        });
        let r = verify(port, "/", None, SECS5);
        assert!(!r.ok);
        assert!(
            r.failures
                .iter()
                .any(|f| f.contains("/missing.css") && f.contains("404")),
            "{r:?}"
        );
    }

    #[test]
    fn server_error_empty_body_and_wrong_text_fail() {
        let port = serve(|_, _| (500, "", "boom".into()));
        let r = verify(port, "/", None, SECS5);
        assert!(!r.ok && r.status == Some(500), "{r:?}");
        let port = serve(|_, _| html(""));
        let r = verify(port, "/", None, SECS5);
        assert!(
            !r.ok && r.failures.iter().any(|f| f.contains("empty")),
            "{r:?}"
        );
        let port = serve(|_, _| html("<html><body>other app</body></html>"));
        let r = verify(port, "/", Some("my app"), SECS5);
        assert!(
            !r.ok && r.failures.iter().any(|f| f.contains("expected text")),
            "{r:?}"
        );
    }

    #[test]
    fn nothing_listening_fails_within_the_wait() {
        let port = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let t = Instant::now();
        let r = verify(port, "/", None, Duration::from_secs(2));
        assert!(!r.ok && r.status.is_none(), "{r:?}");
        assert!(t.elapsed() < Duration::from_secs(6), "{:?}", t.elapsed());
    }

    #[test]
    fn redirects_only_within_the_same_server() {
        let other = serve(|_, _| html("<html>elsewhere</html>"));
        let port = serve(move |path, _| match path {
            "/" => (302, "Location: /home\r\n", String::new()),
            "/home" => html("<html><title>Home</title>home</html>"),
            _ => (404, "", "no".into()),
        });
        let r = verify(port, "/", None, SECS5);
        assert!(r.ok && r.title.as_deref() == Some("Home"), "{r:?}");
        assert!(r.url.ends_with("/home"), "{r:?}");
        let away = serve(move |_, _| {
            (
                302,
                Box::leak(format!("Location: http://127.0.0.1:{other}/\r\n").into_boxed_str()),
                String::new(),
            )
        });
        let r = verify(away, "/", None, SECS5);
        assert!(!r.ok, "{r:?}");
        assert!(
            r.failures
                .iter()
                .any(|f| f.contains(&format!("127.0.0.1:{other}"))),
            "{r:?}"
        );
    }

    #[test]
    fn gateway_errors_are_retried_until_the_page_loads() {
        let port = serve(|_, hit| {
            if hit < 2 {
                (503, "", "compiling".into())
            } else {
                html("<html>ready</html>")
            }
        });
        let r = verify(port, "/", None, SECS5);
        assert!(r.ok, "{r:?}");
    }
}
