//! Follow ordinary HTML unsubscribe links and forms using only the receiving mailbox identity.
use dom_query::Document;
use reqwest::cookie::Jar;
use reqwest::header::{HeaderMap, HeaderValue};
use reqwest::{
    blocking::{Client, ClientBuilder},
    Url,
};
use std::io::Read;
use std::net::{IpAddr, ToSocketAddrs};
use std::sync::atomic::{AtomicU32, Ordering};
use std::sync::Arc;
use std::time::{Duration, Instant};

/// Lowercase, accents removed (French, Spanish, German), curly apostrophes straightened, whitespace
/// collapsed. Used to compare link and button wording across languages.
fn fold(s: &str) -> String {
    let s: String = s
        .to_lowercase()
        .chars()
        .map(|c| match c {
            '\u{2019}' | '\u{2018}' => '\'',
            'à' | 'â' | 'ä' | 'á' => 'a',
            'é' | 'è' | 'ê' | 'ë' => 'e',
            'î' | 'ï' | 'í' => 'i',
            'ô' | 'ö' | 'ó' => 'o',
            'ù' | 'û' | 'ü' | 'ú' => 'u',
            'ç' => 'c',
            'ñ' => 'n',
            c => c,
        })
        .collect();
    s.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// Wording of a footer link that leaves the list (English, French, Spanish, German).
fn is_unsubscribe_wording(folded: &str) -> bool {
    [
        "unsubscribe",
        "se desabonner",
        "desabonn",
        "desinscri",
        "ne plus recevoir",
        "darse de baja",
        "cancelar la suscripcion",
        "cancelar suscripcion",
        "abbestellen",
        "abmelden",
        "austragen",
    ]
    .iter()
    .any(|w| folded.contains(w))
}

/// Text that names a link: its visible text, title, aria-label and the alt of an image inside it.
fn link_label(a: &dom_query::Selection) -> String {
    let mut parts = vec![a.text().to_string()];
    parts.extend(a.attr("title").map(|v| v.to_string()));
    parts.extend(a.attr("aria-label").map(|v| v.to_string()));
    for img in a.select("img[alt]").iter() {
        parts.push(img.attr_or("alt", "").to_string());
    }
    fold(&parts.join(" "))
}

pub(super) fn footer(html: &str, scheme: &str) -> Option<String> {
    Document::from(html).select("a[href]").iter().find_map(|a| {
        let href = a.attr("href")?.trim().to_string();
        (is_unsubscribe_wording(&link_label(&a)) && href.starts_with(scheme)).then_some(href)
    })
}

/// Diagnostics for a message with no usable unsubscribe route: the number of links in the HTML and up to 10 whose
/// text or href mentions list-management wording (text cut to 60 chars, href reduced to host + path, no query).
pub(super) fn link_diagnostics(html: &str) -> (usize, Vec<serde_json::Value>) {
    const WORDS: [&str; 10] = [
        "unsub",
        "desabon",
        "desinscri",
        "optout",
        "opt-out",
        "opt out",
        "preferen",
        "abonnement",
        "newsletter",
        "email settings",
    ];
    let doc = Document::from(html);
    let links = doc.select("a[href]");
    let total = links.length();
    let mut out = Vec::new();
    for a in links.iter() {
        let href = a
            .attr("href")
            .map(|h| h.trim().to_string())
            .unwrap_or_default();
        let text = fold(&a.text());
        let label = link_label(&a);
        let hay = format!("{label} {} {}", fold(&href), text)
            .replace("e-mail settings", "email settings");
        if !WORDS.iter().any(|w| hay.contains(w)) {
            continue;
        }
        let shown: String = a.text().split_whitespace().collect::<Vec<_>>().join(" ");
        let shown: String = shown.chars().take(60).collect();
        let href = match Url::parse(&href) {
            Ok(u) => format!("{}{}", u.host_str().unwrap_or(""), u.path()),
            Err(_) => href.split(['?', '#']).next().unwrap_or("").to_string(),
        };
        out.push(serde_json::json!({"text": shown, "href": href}));
        if out.len() == 10 {
            break;
        }
    }
    (total, out)
}

/// A button or link that is itself the confirmation of leaving the list: the unsubscribe wording,
/// optionally led by "yes"/"oui" or ending in "me"/"moi". Anything narrower or wider ("unsubscribe
/// from X only", "update preferences", "resubscribe") is not accepted.
fn is_confirm_label(label: &str) -> bool {
    let l = fold(label);
    let l = l.trim_matches(|c: char| !c.is_alphanumeric());
    let l = ["yes, ", "yes ", "oui, ", "oui ", "si, "]
        .iter()
        .find_map(|p| l.strip_prefix(p))
        .unwrap_or(l)
        .trim();
    matches!(
        l,
        "unsubscribe"
            | "unsubscribe all"
            | "unsubscribe from all"
            | "unsubscribe from all emails"
            | "unsubscribe from this list"
            | "unsubscribe me"
            | "confirm unsubscribe"
            | "confirm unsubscription"
            | "confirm unsubscribe request"
            | "confirm my unsubscription"
            | "se desabonner"
            | "me desabonner"
            | "desabonnement"
            | "confirmer le desabonnement"
            | "confirmer mon desabonnement"
            | "se desinscrire"
            | "me desinscrire"
            | "desinscription"
            | "confirmer la desinscription"
            | "confirmer ma desinscription"
    )
}

#[derive(Debug)]
struct Visit {
    url: Url,
    form: Option<Vec<(String, String)>>,
}

fn next(html: &str, url: &Url, email: &str) -> Result<Option<Visit>, String> {
    let doc = Document::from(html);
    let scripted = doc.select("script[src], script:not([type])").exists();
    doc.select("script, style, template, noscript, [hidden], [aria-hidden=true]")
        .remove();
    let text = fold(&doc.select("body").text());
    if [
        "you have been unsubscribed",
        "you've been unsubscribed",
        "you've unsubscribed",
        "you have unsubscribed",
        "you are unsubscribed",
        "you're unsubscribed",
        "successfully unsubscribed",
        "unsubscribed successfully",
        "you are now unsubscribed",
        "you are already unsubscribed",
        // French confirmations (accents are folded away).
        "ete desabonne",
        "etes desabonne",
        "ete desinscrit",
        "etes desinscrit",
        "desabonnement a bien ete",
        "desinscription a bien ete",
        "desabonnement est confirme",
        "desinscription est confirmee",
        // Resend-style state page: the only action left is to undo.
        "resubscribe",
    ]
    .iter()
    .any(|s| text.contains(s))
    {
        return Ok(None);
    }
    let mut choices = vec![];
    for form in doc.select("form").iter() {
        if form
            .select(
                "select, textarea, input[type=checkbox], input[type=radio], input[type=password]",
            )
            .exists()
        {
            continue;
        }
        for button in form
            .select("button:not([disabled]):not([type=button]):not([type=reset]), input[type=submit]:not([disabled])")
            .iter()
        {
            let label = if button.is("input") { button.attr_or("value", "") } else { button.text() };
            if !is_confirm_label(&label) {
                continue;
            }
            let mut fields = vec![];
            let mut understood = true;
            for input in form.select("input[name]:not([disabled])").iter() {
                let name = input.attr_or("name", "").to_string();
                let val = match input.attr_or("type", "text").to_lowercase().as_str() {
                    "hidden" => input.attr_or("value", "").to_string(),
                    "email" => email.to_owned(),
                    "text" if name.to_lowercase().contains("email") => email.to_owned(),
                    "submit" => continue,
                    _ => {
                        understood = false;
                        break;
                    }
                };
                fields.push((name, val));
            }
            if !understood {
                continue;
            }
            if let Some(name) = button.attr("name") {
                fields.push((name.to_string(), button.attr_or("value", "").to_string()));
            }
            let action = button
                .attr("formaction")
                .unwrap_or_else(|| form.attr_or("action", ""));
            let mut dest = url
                .join(&action)
                .map_err(|_| "Invalid unsubscribe form action")?;
            if dest.origin() != url.origin() {
                continue;
            }
            let method = button
                .attr("formmethod")
                .unwrap_or_else(|| form.attr_or("method", "get"));
            let post = match method.to_lowercase().as_str() {
                "post" => Some(fields),
                "get" => {
                    dest.query_pairs_mut().extend_pairs(fields);
                    None
                }
                _ => continue,
            };
            choices.push(Visit {
                url: dest,
                form: post,
            });
        }
    }
    if choices.is_empty() {
        for a in doc.select("a[href]").iter() {
            if is_confirm_label(&a.text()) {
                if let Ok(dest) = url.join(&a.attr_or("href", "")) {
                    if dest.origin() == url.origin() && dest != *url {
                        choices.push(Visit {
                            url: dest,
                            form: None,
                        });
                    }
                }
            }
        }
    }
    if choices.len() == 1 {
        Ok(choices.pop())
    } else {
        let mut labels: Vec<String> = doc
            .select("button, input[type=submit], input[type=checkbox], input[type=radio], select, input[type=text], input[type=email]")
            .iter()
            .map(|b| {
                if b.is("input[type=submit]") {
                    b.attr_or("value", "").to_string()
                } else if b.is("input, select") {
                    format!("{} field", b.attr_or("type", "select"))
                } else {
                    b.text().trim().to_string()
                }
            })
            .filter(|l| !l.is_empty())
            .collect();
        labels.sort();
        labels.dedup();
        let seen = if choices.len() > 1 {
            format!(
                "it offered {} possible unsubscribe actions and none could be picked safely",
                choices.len()
            )
        } else if !labels.is_empty() {
            format!("it asked for: {}", labels.join(", "))
        } else if scripted && text.trim().len() < 80 {
            "it is built by JavaScript and shows no form or confirmation text in its HTML".into()
        } else {
            "it showed no unsubscribe form or confirmation text".into()
        };
        Err(format!(
            "Page did not confirm unsubscribe or offer a single supported unsubscribe action ({seen})"
        ))
    }
}

/// A current desktop Safari identity: some unsubscribe pages answer HTTP 400/403/500 to clients that send none.
const USER_AGENT: &str = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.2 Safari/605.1.15";
const ACCEPT: &str = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
const ACCEPT_LANGUAGE: &str = "en-US,en;q=0.9,fr;q=0.8";
/// Wait before the single in-call retry of a transient failure (5xx, 429, 408, network error).
const RETRY_DELAY: Duration = Duration::from_secs(2);

/// Client settings shared by every request of one `follow` call: browser headers and the chain's cookie jar.
/// The SSRF pinning (`resolve_to_addrs`) is added per hop by [`public_client`].
fn base_builder(jar: Arc<Jar>) -> ClientBuilder {
    let mut headers = HeaderMap::new();
    headers.insert(reqwest::header::ACCEPT, HeaderValue::from_static(ACCEPT));
    headers.insert(
        reqwest::header::ACCEPT_LANGUAGE,
        HeaderValue::from_static(ACCEPT_LANGUAGE),
    );
    Client::builder()
        .no_proxy()
        .user_agent(USER_AGENT)
        .default_headers(headers)
        .cookie_provider(jar)
        .timeout(Duration::from_secs(15))
        .redirect(reqwest::redirect::Policy::none())
}

fn public_client(url: &Url, jar: &Arc<Jar>) -> Result<Client, String> {
    let host = url.domain().ok_or("Expected public unsubscribe domain")?;
    if url.scheme() != "https"
        || url.port_or_known_default() != Some(443)
        || !url.username().is_empty()
        || url.password().is_some()
    {
        return Err("Expected public HTTPS unsubscribe URL".into());
    }
    let addrs: Vec<_> = (host, 443)
        .to_socket_addrs()
        .map_err(|_| format!("Cannot resolve unsubscribe domain ({host})"))?
        .collect();
    if addrs.is_empty()
        || addrs.iter().any(|a| match a.ip() {
            IpAddr::V4(ip) => {
                ip.is_private()
                    || ip.is_loopback()
                    || ip.is_link_local()
                    || ip.is_multicast()
                    || ip.octets()[0] == 0
                    || ip.octets()[0] >= 240
                    || ip.octets()[0] == 100 && (64..128).contains(&ip.octets()[1])
            }
            IpAddr::V6(ip) => ip.segments()[0] & 0xe000 != 0x2000,
        })
    {
        return Err("Non-public unsubscribe destination".into());
    }
    base_builder(jar.clone())
        .resolve_to_addrs(host, &addrs)
        .build()
        .map_err(|_| "Cannot open unsubscribe page".into())
}

// ------------------------------------------------------------------ logging helpers

fn is_url_safe(w: &str) -> bool {
    w.chars()
        .all(|c| c.is_ascii_alphanumeric() || "-_.~%=+/:?&#".contains(c))
}

/// Replaces anything that looks like an email address or a token (20+ url-safe characters) with a marker.
pub(super) fn redact_text(s: &str) -> String {
    s.split_whitespace()
        .map(|w| {
            let t = w.trim_matches(|c: char| !c.is_ascii_alphanumeric() && c != '@');
            if t.contains('@') {
                "[email]"
            } else if t.chars().count() >= 20 && is_url_safe(t) {
                "[token]"
            } else {
                w
            }
        })
        .collect::<Vec<_>>()
        .join(" ")
}

/// The visible text of a page (tags, scripts, styles and comments dropped), whitespace collapsed.
fn visible_text(html: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let mut out = String::new();
    let mut i = 0;
    while let Some(off) = html[i..].find('<') {
        let lt = i + off;
        out.push_str(&html[i..lt]);
        out.push(' ');
        let rest = &lower[lt..];
        let skip_to = if rest.starts_with("<!--") {
            rest.find("-->").map(|e| lt + e + 3)
        } else if rest.starts_with("<script") || rest.starts_with("<style") {
            let close = if rest.starts_with("<script") { "</script" } else { "</style" };
            rest.find(close)
                .and_then(|c| rest[c..].find('>').map(|g| lt + c + g + 1))
        } else {
            rest.find('>').map(|g| lt + g + 1)
        };
        match skip_to {
            Some(e) => i = e,
            None => {
                i = html.len();
                break;
            }
        }
    }
    out.push_str(&html[i..]);
    out.replace("&nbsp;", " ")
        .replace("&amp;", "&")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// First ~400 characters of the page's visible text with emails and tokens redacted.
fn body_snippet(html: &str) -> String {
    redact_text(&visible_text(html)).chars().take(400).collect()
}

/// The URL path with token-looking segments redacted. The query string is never logged.
fn safe_path(url: &Url) -> String {
    url.path()
        .split('/')
        .map(|seg| {
            if seg.contains('@') {
                "[email]".to_string()
            } else if is_url_safe(seg)
                && (seg.len() >= 32
                    || seg.len() >= 16 && seg.chars().any(|c| c.is_ascii_digit()))
            {
                "[token]".to_string()
            } else {
                seg.to_string()
            }
        })
        .collect::<Vec<_>>()
        .join("/")
}

/// Per-call context for log events.
struct Ctx {
    source: &'static str,
    attempts: Arc<AtomicU32>,
}

fn is_failure(outcome: &str) -> bool {
    matches!(
        outcome,
        "http_error" | "network_error" | "not_confirmed" | "blocked"
    )
}

/// One `scout.unsubscribe.attempt` event. Host and path only: never the query string or the full URL.
#[allow(clippy::too_many_arguments)]
fn attempt_event(
    source: &str,
    method: &str,
    url: &Url,
    hop: usize,
    attempt_no: u32,
    outcome: &str,
    status: Option<u16>,
    error: Option<&str>,
    elapsed_ms: u64,
    snippet: Option<&str>,
) -> serde_json::Value {
    let mut ev = serde_json::json!({
        "event": "scout.unsubscribe.attempt",
        "method": method,
        "source": source,
        "host": url.host_str().unwrap_or(""),
        "path": safe_path(url),
        "query_len": url.query().map(str::len).unwrap_or(0),
        "hop": hop,
        "attempt_no": attempt_no,
        "outcome": outcome,
        "elapsed_ms": elapsed_ms,
    });
    let o = ev.as_object_mut().expect("object");
    if let Some(s) = status {
        o.insert("status".into(), s.into());
    }
    if let Some(e) = error {
        o.insert("error".into(), redact_text(e).into());
    }
    if let Some(s) = snippet {
        o.insert("body_snippet".into(), s.into());
    }
    if is_failure(outcome) {
        o.insert("level".into(), "error".into());
    }
    ev
}

#[allow(clippy::too_many_arguments)]
fn log_attempt(
    ctx: &Ctx,
    method: &str,
    url: &Url,
    hop: usize,
    attempt_no: u32,
    outcome: &str,
    status: Option<u16>,
    error: Option<&str>,
    elapsed_ms: u64,
    snippet: Option<&str>,
) {
    crate::scout_log::event(&attempt_event(
        ctx.source, method, url, hop, attempt_no, outcome, status, error, elapsed_ms, snippet,
    ));
}

// ------------------------------------------------------------------ transport

struct Reply {
    status: reqwest::StatusCode,
    location: Option<String>,
    body: String,
    too_large: bool,
    elapsed_ms: u64,
}

/// Short human cause of a transport error, URL stripped.
fn error_cause(e: reqwest::Error) -> String {
    let e = e.without_url();
    if e.is_timeout() {
        return "timed out".into();
    }
    let kind = if e.is_connect() {
        "connection failed"
    } else if e.is_body() || e.is_decode() {
        "read failed"
    } else {
        "request failed"
    };
    let mut detail = e.to_string();
    let mut src = std::error::Error::source(&e);
    while let Some(s) = src {
        detail = s.to_string();
        src = s.source();
    }
    let detail: String = redact_text(&detail).chars().take(120).collect();
    format!("{kind}: {detail}")
}

/// A transport error or an error status is worth one more try after a short wait.
fn retryable_status(code: u16) -> bool {
    matches!(code, 408 | 429) || (500..600).contains(&code)
}

fn http_error_message(host: &str, status: reqwest::StatusCode) -> String {
    format!("Unsubscribe page at {host} returned HTTP {status}")
}

fn unreachable_message(host: &str, cause: &str) -> String {
    format!("Unsubscribe page at {host} could not be reached ({cause})")
}

/// Sends one request and reads the (capped) reply. Cookies come from the client's shared jar.
fn send_once(
    client: &Client,
    url: &Url,
    form: Option<&[(String, String)]>,
    referer: Option<&Url>,
) -> Result<Reply, String> {
    let started = Instant::now();
    let mut request = match form {
        Some(f) => client.post(url.clone()).form(f),
        None => client.get(url.clone()),
    };
    if let (Some(_), Some(r)) = (form, referer) {
        request = request
            .header(reqwest::header::REFERER, r.as_str())
            .header(reqwest::header::ORIGIN, r.origin().ascii_serialization());
    }
    let response = request.send().map_err(error_cause)?;
    let status = response.status();
    let location = response
        .headers()
        .get("location")
        .and_then(|h| h.to_str().ok())
        .map(str::to_owned);
    let mut bytes = Vec::new();
    if !status.is_redirection() {
        response
            .take(2_000_001)
            .read_to_end(&mut bytes)
            .map_err(|_| "read failed: could not read the page".to_string())?;
    }
    let too_large = bytes.len() > 2_000_000;
    bytes.truncate(2_000_000);
    Ok(Reply {
        status,
        location,
        body: String::from_utf8_lossy(&bytes).into_owned(),
        too_large,
        elapsed_ms: started.elapsed().as_millis() as u64,
    })
}

/// One logical request with a single bounded retry: HTTP 5xx/429/408 or a network error waits `delay` and is tried
/// once more; both attempts are logged. Redirects and 2xx replies are returned for the caller to interpret.
#[allow(clippy::too_many_arguments)]
fn exchange(
    make_client: &dyn Fn() -> Result<Client, String>,
    url: &Url,
    form: Option<&[(String, String)]>,
    referer: Option<&Url>,
    ctx: &Ctx,
    hop: usize,
    method: &str,
    delay: Duration,
) -> Result<Reply, String> {
    let host = url.host_str().unwrap_or("").to_string();
    for attempt_no in 1..=2u32 {
        let started = Instant::now();
        let client = match make_client() {
            Ok(c) => c,
            Err(e) => {
                let outcome = if e.starts_with("Non-public") || e.starts_with("Expected public") {
                    "blocked"
                } else {
                    "network_error"
                };
                log_attempt(ctx, method, url, hop, attempt_no, outcome, None, Some(&e), started.elapsed().as_millis() as u64, None);
                return Err(e);
            }
        };
        ctx.attempts.fetch_add(1, Ordering::Relaxed);
        let (retry, err) = match send_once(&client, url, form, referer) {
            Err(cause) => {
                log_attempt(ctx, method, url, hop, attempt_no, "network_error", None, Some(&cause), started.elapsed().as_millis() as u64, None);
                (true, unreachable_message(&host, &cause))
            }
            Ok(r) if r.status.is_redirection() || r.status.is_success() => return Ok(r),
            Ok(r) => {
                let code = r.status.as_u16();
                log_attempt(ctx, method, url, hop, attempt_no, "http_error", Some(code), None, r.elapsed_ms, Some(&body_snippet(&r.body)));
                (retryable_status(code), http_error_message(&host, r.status))
            }
        };
        if retry && attempt_no == 1 {
            std::thread::sleep(delay);
            continue;
        }
        return Err(err);
    }
    unreachable!("loop returns on the second attempt")
}

/// `source` is where the URL came from (`"header"` or `"footer"`); every HTTP request bumps `attempts`.
pub(super) fn follow(
    raw: String,
    email: String,
    one_click: bool,
    source: &'static str,
    attempts: Arc<AtomicU32>,
) -> Result<u16, String> {
    crate::google::off_runtime(move || {
        let ctx = Ctx { source, attempts };
        let jar = Arc::new(Jar::default());
        let mut visit = Visit {
            url: Url::parse(&raw).map_err(|_| "Invalid unsubscribe URL")?,
            form: one_click.then(|| vec![("List-Unsubscribe".into(), "One-Click".into())]),
        };
        let mut form_page: Option<Url> = None;
        for hop in 0..8 {
            let method = match (&visit.form, one_click && form_page.is_none()) {
                (Some(_), true) => "one_click_post",
                (Some(_), false) => "form_post",
                (None, _) => "get",
            };
            let reply = exchange(
                &|| public_client(&visit.url, &jar),
                &visit.url,
                visit.form.as_deref(),
                form_page.as_ref(),
                &ctx,
                hop,
                method,
                RETRY_DELAY,
            )?;
            let status = reply.status.as_u16();
            if reply.status.is_redirection() {
                let dest = reply
                    .location
                    .as_deref()
                    .and_then(|l| visit.url.join(l).ok())
                    .ok_or("Invalid unsubscribe redirect")?;
                log_attempt(&ctx, method, &visit.url, hop, 1, "redirect", Some(status), None, reply.elapsed_ms, None);
                if matches!(status, 307 | 308)
                    && visit.form.is_some()
                    && dest.origin() != visit.url.origin()
                {
                    return Err("Cross-site form redirect".into());
                }
                if !matches!(status, 307 | 308) {
                    visit.form = None;
                }
                visit.url = dest;
                continue;
            }
            if reply.too_large {
                let e = "Unsubscribe page too large";
                log_attempt(&ctx, method, &visit.url, hop, 1, "not_confirmed", Some(status), Some(e), reply.elapsed_ms, None);
                return Err(e.into());
            }
            let page = reply.body;
            if hop == 0 && one_click && page.trim().is_empty() {
                log_attempt(&ctx, method, &visit.url, hop, 1, "confirmed", Some(status), None, reply.elapsed_ms, None);
                return Ok(status);
            }
            if page.trim().is_empty() && visit.form.is_some() && !one_click {
                // A form POST answered with an empty body (e.g. HTTP 204): the submission carries no
                // confirmation, so load the page again and require it to show the unsubscribed state.
                log_attempt(&ctx, method, &visit.url, hop, 1, "next_action", Some(status), None, reply.elapsed_ms, None);
                let before = form_page.clone().unwrap_or_else(|| visit.url.clone());
                let again = exchange(
                    &|| public_client(&before, &jar),
                    &before,
                    None,
                    None,
                    &ctx,
                    hop,
                    "get",
                    RETRY_DELAY,
                )?;
                return match next(&again.body, &before, &email) {
                    Ok(None) => {
                        log_attempt(&ctx, "get", &before, hop, 1, "confirmed", Some(again.status.as_u16()), None, again.elapsed_ms, None);
                        Ok(status)
                    }
                    Ok(Some(_)) | Err(_) => {
                        let e = format!(
                            "Unsubscribe form was submitted (HTTP {status}, empty reply) but the page did not show an unsubscribed state afterwards"
                        );
                        log_attempt(&ctx, "get", &before, hop, 1, "not_confirmed", Some(again.status.as_u16()), Some(&e), again.elapsed_ms, Some(&body_snippet(&again.body)));
                        Err(e)
                    }
                };
            }
            let page_url = visit.url.clone();
            match next(&page, &visit.url, &email) {
                Ok(Some(n)) => {
                    log_attempt(&ctx, method, &page_url, hop, 1, "next_action", Some(status), None, reply.elapsed_ms, None);
                    form_page = n.form.is_some().then_some(page_url);
                    visit = n
                }
                Ok(None) => {
                    log_attempt(&ctx, method, &page_url, hop, 1, "confirmed", Some(status), None, reply.elapsed_ms, None);
                    return Ok(status);
                }
                Err(e) => {
                    log_attempt(&ctx, method, &page_url, hop, 1, "not_confirmed", Some(status), Some(&e), reply.elapsed_ms, Some(&body_snippet(&page)));
                    return Err(e);
                }
            }
        }
        let e = "Unsubscribe flow exceeded the navigation limit";
        log_attempt(&ctx, "get", &visit.url, 8, 1, "not_confirmed", None, Some(e), 0, None);
        Err(e.into())
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn email_form_then_confirmation() {
        let url = Url::parse("https://newsletter.example/leave").unwrap();
        let v = next("<form action='/done' method='post'><input name='email' type='email'><button>Unsubscribe</button></form>", &url, "reader@example.org").unwrap().unwrap();
        assert_eq!(v.url.path(), "/done");
        assert_eq!(
            v.form.unwrap(),
            vec![("email".into(), "reader@example.org".into())]
        );
        assert!(next(
            "<h1>You have been unsubscribed</h1>",
            &url,
            "reader@example.org"
        )
        .unwrap()
        .is_none());
        assert!(next(
            "<h1>Communication preferences</h1>",
            &url,
            "reader@example.org"
        )
        .is_err());
    }

    const EMAIL: &str = "reader@example.org";
    fn url() -> Url {
        Url::parse("https://unsubscribe.resend.example/?token=REDACTED").unwrap()
    }

    /// Resend (Zeno, Iwo Szapar): a topics form with checkboxes and an "Update" button, then a second
    /// Next.js server-action form whose only button is "Unsubscribe All".
    const RESEND_PAGE: &str = r#"<html><body><h1>Unsubscribe</h1><p>Do you want to unsubscribe?</p>
      <form method="POST" action=""><input type="hidden" name="$ACTION_REF_3" value=""/>
      <input type="hidden" name="$ACTION_3:0" value="{&quot;id&quot;:&quot;70ab&quot;,&quot;bound&quot;:&quot;$@1&quot;}"/>
      <input type="hidden" name="$ACTION_3:1" value="[&quot;TOKEN&quot;]"/><input type="hidden" name="$ACTION_KEY" value="k1"/>
      <input type="checkbox" name="topics" value="a" checked/><label>Blog post updates</label>
      <button type="submit">Update</button></form><span>Or</span>
      <form method="POST" action=""><input type="hidden" name="$ACTION_REF_2" value=""/>
      <input type="hidden" name="$ACTION_2:0" value="{&quot;id&quot;:&quot;40cc&quot;,&quot;bound&quot;:&quot;$@1&quot;}"/>
      <input type="hidden" name="$ACTION_2:1" value="[&quot;TOKEN&quot;]"/><input type="hidden" name="$ACTION_KEY" value="k2"/>
      <button type="submit">Unsubscribe All</button></form></body></html>"#;

    #[test]
    fn resend_unsubscribe_all_form_is_submitted() {
        let v = next(RESEND_PAGE, &url(), EMAIL).unwrap().unwrap();
        let f = v.form.unwrap();
        assert!(f.iter().any(|(n, _)| n == "$ACTION_REF_2"));
        assert!(f.iter().any(|(n, v)| n == "$ACTION_KEY" && v == "k2"));
        assert!(!f.iter().any(|(n, _)| n == "topics"));
    }

    /// Resend after unsubscribing: the only button left is "Resubscribe".
    #[test]
    fn resend_resubscribe_state_counts_as_confirmed() {
        let page = r#"<body><h1>Unsubscribe</h1><form method="POST"><button type="submit">Resubscribe</button></form></body>"#;
        assert!(next(page, &url(), EMAIL).unwrap().is_none());
    }

    /// LinkedIn newsletter: curly apostrophe in "You’ve unsubscribed".
    #[test]
    fn linkedin_curly_apostrophe_confirmation() {
        let page = "<body><h1>You\u{2019}ve unsubscribed</h1><p>You\u{2019}ll no longer receive emails from LinkedIn about new articles.</p><a href='https://www.linkedin.com/newsletters/1'>Subscribe again</a></body>";
        assert!(next(page, &url(), EMAIL).unwrap().is_none());
    }

    /// Circle: a JavaScript shell with no form or text. The error must say so.
    #[test]
    fn script_only_page_error_names_the_problem() {
        let page = "<html><head><script>window.A=1</script><script src='/app.js'></script><title>GenAI Circle</title></head><body><div id='root'></div></body></html>";
        let e = next(page, &url(), EMAIL).unwrap_err();
        assert!(e.contains("built by JavaScript"), "{e}");
    }

    #[test]
    fn unsupported_form_error_lists_what_the_page_asked_for() {
        let page = "<body><form><select name='why'><option>x</option></select><button>Send</button></form></body>";
        let e = next(page, &url(), EMAIL).unwrap_err();
        assert!(e.contains("it asked for:") && e.contains("Send"), "{e}");
    }

    /// Songkick (real page, token and ids replaced): one POST form whose only button is
    /// "Yes, unsubscribe me"; the page also has a "Find concerts" search button and a "Your Privacy
    /// Choices" button outside any form.
    const SONGKICK_PAGE: &str = r#"<html><body><header><button class="search-button">Find concerts</button></header>
      <h1>Unsubscribe from all emails?</h1>
      <form class="content" action="/users/1/unsubscribe?expiry=2026-12-18&amp;token=TOKEN" accept-charset="UTF-8" method="post">
      <input type="hidden" name="utf8" value="&#x2713;"/><input type="hidden" name="_method" value="put"/>
      <input type="hidden" name="authenticity_token" value="CSRF"/>
      <input type="hidden" name="utm_source" value="skemail"/><input type="hidden" name="confirm" value="1"/>
      <p><input name="commit" type="submit" value="Yes, unsubscribe me" class="btn-save"></p></form>
      <footer><button type="button" class="ot-sdk-show-settings">Your Privacy Choices</button></footer></body></html>"#;

    #[test]
    fn yes_unsubscribe_me_form_is_submitted_despite_nav_buttons() {
        let u = Url::parse("https://www.songkick.example/users/1/unsubscribe?token=TOKEN").unwrap();
        let v = next(SONGKICK_PAGE, &u, EMAIL).unwrap().unwrap();
        assert_eq!(v.url.path(), "/users/1/unsubscribe");
        let f = v.form.unwrap();
        assert!(f.contains(&("confirm".into(), "1".into())));
        assert!(f.contains(&("_method".into(), "put".into())));
        assert!(f.contains(&("commit".into(), "Yes, unsubscribe me".into())));
    }

    #[test]
    fn two_real_unsubscribe_choices_are_never_guessed() {
        let page = "<body><form method='post'><button>Yes, unsubscribe me</button></form>\
                    <form method='post' action='/other'><button>Unsubscribe</button></form></body>";
        let e = next(page, &url(), EMAIL).unwrap_err();
        assert!(e.contains("2 possible unsubscribe actions"), "{e}");
    }

    #[test]
    fn narrower_or_preference_buttons_are_not_confirmations() {
        for label in [
            "Unsubscribe from newsletters only",
            "Update preferences",
            "Yes, keep me subscribed",
        ] {
            let page = format!("<body><form method='post'><button>{label}</button></form></body>");
            assert!(next(&page, &url(), EMAIL).is_err(), "{label}");
        }
    }

    #[test]
    fn french_confirm_button_and_confirmation_page() {
        let page = "<body><form method='post'><button>Se d\u{e9}sabonner</button></form></body>";
        assert!(next(page, &url(), EMAIL).unwrap().is_some());
        let done = "<body><h1>Vous avez bien \u{e9}t\u{e9} d\u{e9}sinscrit</h1></body>";
        assert!(next(done, &url(), EMAIL).unwrap().is_none());
    }

    #[test]
    fn footer_finds_french_and_labelled_links() {
        let html = "<a href='https://x.example/a'>Accueil</a>\
            <a href='https://x.example/u?id=1'>Se d\u{e9}sinscrire</a>";
        assert_eq!(
            footer(html, "https://").unwrap(),
            "https://x.example/u?id=1"
        );
        for text in [
            "Se d\u{e9}sabonner",
            "Ne plus recevoir ces e-mails",
            "Unsubscribe",
            "D\u{e9}sinscription",
        ] {
            let html = format!("<a href='https://x.example/u'>{text}</a>");
            assert!(footer(&html, "https://").is_some(), "{text}");
        }
        let html = "<a href='https://x.example/u' title='Unsubscribe'><img alt=''></a>";
        assert!(footer(html, "https://").is_some());
        let html = "<a href='https://x.example/u'><img alt='Se d\u{e9}sabonner'></a>";
        assert!(footer(html, "https://").is_some());
        assert!(footer(
            "<a href='https://x.example/u'>Manage preferences</a>",
            "https://"
        )
        .is_none());
        assert!(footer("<a href='mailto:u@x.example'>Unsubscribe</a>", "https://").is_none());
    }

    /// LinkedIn newsletter (real confirmation page text, ids removed).
    #[test]
    fn linkedin_series_confirmation_page() {
        let page = "<html><head><title>Series email unsubscribe</title></head><body><h1>You\u{2019}ve unsubscribed</h1><p>You\u{2019}ll no longer receive emails from LinkedIn about new articles published in Create Possibilities.</p><a href='/mypreferences/d/categories/communications'>Manage other email preferences</a>Unsubscribed by accident? <a href='/newsletters/1'>Subscribe again</a></body></html>";
        assert!(next(page, &url(), EMAIL).unwrap().is_none());
    }

    // ---- transport, logging and retry (local mock server; the SSRF guard in `public_client` is not bypassed,
    // `exchange` takes the client factory so tests aim a plain client at 127.0.0.1)

    use std::io::Write;
    use std::net::TcpListener;
    use std::sync::Mutex;

    /// Serves the canned raw HTTP responses one connection at a time; returns the port and the raw requests seen.
    fn serve(responses: Vec<String>) -> (u16, Arc<Mutex<Vec<String>>>) {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let seen = Arc::new(Mutex::new(Vec::new()));
        let log = seen.clone();
        std::thread::spawn(move || {
            for resp in responses {
                let Ok((mut s, _)) = listener.accept() else { return };
                let mut buf = Vec::new();
                let mut chunk = [0u8; 4096];
                loop {
                    let n = s.read(&mut chunk).unwrap_or(0);
                    buf.extend_from_slice(&chunk[..n]);
                    let text = String::from_utf8_lossy(&buf).to_string();
                    if n == 0 {
                        break;
                    }
                    if let Some(h) = text.find("\r\n\r\n") {
                        let len = text[..h]
                            .lines()
                            .find_map(|l| l.to_lowercase().strip_prefix("content-length:").map(|v| v.trim().parse::<usize>().unwrap_or(0)))
                            .unwrap_or(0);
                        if buf.len() >= h + 4 + len {
                            break;
                        }
                    }
                }
                log.lock().unwrap().push(String::from_utf8_lossy(&buf).to_string());
                let _ = s.write_all(resp.as_bytes());
            }
        });
        (port, seen)
    }

    fn reply(status: &str, extra: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status}\r\n{extra}Content-Length: {}\r\nConnection: close\r\n\r\n{body}",
            body.len()
        )
    }

    fn ctx() -> Ctx {
        Ctx {
            source: "footer",
            attempts: Arc::new(AtomicU32::new(0)),
        }
    }

    #[test]
    fn server_error_is_retried_once_then_succeeds_and_cookies_and_headers_are_sent() {
        let (port, seen) = serve(vec![
            reply("500 Internal Server Error", "", "oops"),
            reply("200 OK", "Set-Cookie: sid=abc123; Path=/\r\n", "<p>hi</p>"),
            reply("200 OK", "", "<p>second hop</p>"),
        ]);
        let jar = Arc::new(Jar::default());
        let make = || base_builder(jar.clone()).build().map_err(|e| e.to_string());
        let url = Url::parse(&format!("http://127.0.0.1:{port}/leave?token=SECRETVALUE")).unwrap();
        let c = ctx();
        let r = exchange(&make, &url, None, None, &c, 0, "get", Duration::from_millis(10)).unwrap();
        assert_eq!(r.status.as_u16(), 200);
        assert_eq!(c.attempts.load(Ordering::Relaxed), 2, "both attempts counted");
        // Hop 2 on the same jar: a form POST carries the cookie, Origin and Referer.
        let form = vec![("List-Unsubscribe".to_string(), "One-Click".to_string())];
        let referer = Url::parse(&format!("http://127.0.0.1:{port}/leave?token=SECRETVALUE")).unwrap();
        let post = Url::parse(&format!("http://127.0.0.1:{port}/done")).unwrap();
        exchange(&make, &post, Some(&form), Some(&referer), &c, 1, "form_post", Duration::ZERO).unwrap();
        let reqs = seen.lock().unwrap().clone();
        assert_eq!(reqs.len(), 3);
        for r in &reqs {
            let l = r.to_lowercase();
            assert!(l.contains("user-agent: mozilla/5.0"), "{r}");
            assert!(l.contains(&format!("accept: {}", ACCEPT.to_lowercase())), "{r}");
            assert!(l.contains("accept-language: en-US,en;q=0.9,fr;q=0.8".to_lowercase().as_str()), "{r}");
        }
        assert!(!reqs[0].to_lowercase().contains("cookie:"));
        let l = reqs[2].to_lowercase();
        assert!(l.starts_with("post /done"));
        assert!(l.contains("cookie: sid=abc123"), "cookie set on hop 1 reaches hop 2: {l}");
        assert!(l.contains(&format!("origin: http://127.0.0.1:{port}")));
        assert!(l.contains(&format!("referer: http://127.0.0.1:{port}/leave")));
        assert!(l.contains("application/x-www-form-urlencoded"));
        assert!(reqs[2].ends_with("List-Unsubscribe=One-Click"));
    }

    #[test]
    fn persistent_server_error_gives_host_status_and_no_token() {
        let (port, seen) = serve(vec![
            reply("503 Service Unavailable", "", "down"),
            reply("503 Service Unavailable", "", "down"),
        ]);
        let jar = Arc::new(Jar::default());
        let make = || base_builder(jar.clone()).build().map_err(|e| e.to_string());
        let url = Url::parse(&format!("http://127.0.0.1:{port}/u?token=SECRETVALUE")).unwrap();
        let e = match exchange(&make, &url, None, None, &ctx(), 0, "get", Duration::from_millis(5)) {
            Err(e) => e,
            Ok(_) => panic!("expected failure"),
        };
        assert_eq!(
            e,
            "Unsubscribe page at 127.0.0.1 returned HTTP 503 Service Unavailable"
        );
        assert_eq!(seen.lock().unwrap().len(), 2, "exactly one retry");
    }

    #[test]
    fn client_error_is_not_retried() {
        let (port, seen) = serve(vec![reply("400 Bad Request", "", "<p>bad</p>")]);
        let jar = Arc::new(Jar::default());
        let make = || base_builder(jar.clone()).build().map_err(|e| e.to_string());
        let url = Url::parse(&format!("http://127.0.0.1:{port}/u")).unwrap();
        let e = match exchange(&make, &url, None, None, &ctx(), 0, "get", Duration::from_millis(5)) {
            Err(e) => e,
            Ok(_) => panic!("expected failure"),
        };
        assert!(e.contains("returned HTTP 400 Bad Request"), "{e}");
        assert_eq!(seen.lock().unwrap().len(), 1);
    }

    #[test]
    fn network_error_names_host_and_cause_and_retries() {
        let port = {
            let l = TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        }; // closed again: connections are refused
        let jar = Arc::new(Jar::default());
        let make = || base_builder(jar.clone()).build().map_err(|e| e.to_string());
        let url = Url::parse(&format!("http://127.0.0.1:{port}/u?token=SECRETVALUE")).unwrap();
        let c = ctx();
        let e = match exchange(&make, &url, None, None, &c, 0, "get", Duration::from_millis(5)) {
            Err(e) => e,
            Ok(_) => panic!("expected failure"),
        };
        assert!(e.starts_with("Unsubscribe page at 127.0.0.1 could not be reached ("), "{e}");
        assert!(!e.contains("SECRETVALUE") && !e.contains("token="), "{e}");
        assert_eq!(c.attempts.load(Ordering::Relaxed), 2);
    }

    #[test]
    fn retry_decision() {
        for c in [408, 429, 500, 502, 503, 599] {
            assert!(retryable_status(c), "{c}");
        }
        for c in [200, 301, 400, 401, 403, 404, 410] {
            assert!(!retryable_status(c), "{c}");
        }
    }

    #[test]
    fn snippet_strips_markup_and_redacts_emails_and_tokens() {
        let html = "<html><head><style>.a{color:red}</style><script>var t='SECRETSCRIPT';</script></head><body><!-- hidden --><h1>Manage   your\n emails</h1><p>Sent to reader@example.org, ref abcdefghijklmnopqrstuvwxyz0123456789 and https://x.example/u?t=SECRET1234567890</p></body></html>";
        let s = body_snippet(html);
        assert!(s.starts_with("Manage your emails Sent to"), "{s}");
        assert!(!s.contains("reader@example.org") && !s.contains("SECRET") && !s.contains("abcdefghij"), "{s}");
        assert!(s.contains("[email]") && s.contains("[token]"), "{s}");
        assert!(!s.contains("color:red") && !s.contains("hidden"));
        assert!(body_snippet(&"word ".repeat(500)).chars().count() <= 400);
    }

    #[test]
    fn attempt_event_has_host_and_path_but_never_the_query() {
        let url = Url::parse("https://news.example/unsub/Abcdefghij0123456789xyz/confirm?token=SECRETVALUE&e=a%40b.co").unwrap();
        let ev = attempt_event("header", "get", &url, 1, 2, "http_error", Some(500), None, 42, Some("snippet"));
        assert_eq!(ev["event"], "scout.unsubscribe.attempt");
        assert_eq!(ev["host"], "news.example");
        assert_eq!(ev["path"], "/unsub/[token]/confirm");
        assert_eq!(ev["query_len"], url.query().unwrap().len());
        assert_eq!(ev["level"], "error");
        assert_eq!(ev["status"], 500);
        assert_eq!(ev["source"], "header");
        assert_eq!(ev["attempt_no"], 2);
        let text = ev.to_string();
        assert!(!text.contains("SECRETVALUE") && !text.contains("token=") && !text.contains("a%40b"), "{text}");
        let ok = attempt_event("footer", "form_post", &url, 0, 1, "confirmed", Some(200), None, 1, None);
        assert!(ok.get("level").is_none());
        let err = attempt_event("footer", "get", &url, 0, 1, "network_error", None, Some("connection failed: mail me@x.org"), 1, None);
        assert!(!err.to_string().contains("me@x.org"));
    }
}
