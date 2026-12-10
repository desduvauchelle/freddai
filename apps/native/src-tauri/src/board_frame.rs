//! Serves agent-authored Board HTML to a sandboxed iframe through a private custom scheme (`freddai-board`).
//!
//! Board HTML is untrusted. It is held in memory only (never written to disk), addressed by an unguessable token,
//! and answered with its own response CSP: scripts may run, but there is no network of any kind and no nested
//! frames, and the iframe's `sandbox` gives it an opaque origin. The app's own CSP is not weakened.
//!
//! Platform gate: the frame is only proven isolated from the app's IPC on WKWebView (macOS/iOS). wry's WebView2 backend ignores
//! `for_main_frame_only` (init scripts reach every frame), and on Android wry injects its scripts into custom-protocol HTML, so a
//! board could reach app IPC there. On Windows and Android `board_frame_put` refuses and the scheme answers 404.
//! Compiled for desktop and mobile; it must not depend on `freddai_core`.
use serde_json::{json, Value};
use std::{
    collections::VecDeque,
    sync::{Mutex, OnceLock},
};
use tauri::http::Response;

pub const SCHEME: &str = "freddai-board";
pub const MAX_HTML_BYTES: usize = 2_097_152;
const MAX_ENTRIES: usize = 12;
const CSP: &str = "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; sandbox allow-scripts";

struct Entry {
    token: String,
    html: String,
    nonce: String,
}
static STORE: OnceLock<Mutex<VecDeque<Entry>>> = OnceLock::new();
fn store() -> &'static Mutex<VecDeque<Entry>> {
    STORE.get_or_init(Default::default)
}

/// The per-platform form of the custom scheme URL (WebView2 and Android serve custom schemes over http).
fn frame_url(token: &str) -> String {
    if cfg!(any(target_os = "windows", target_os = "android")) {
        format!("http://{SCHEME}.localhost/{token}")
    } else {
        format!("{SCHEME}://localhost/{token}")
    }
}

fn valid_nonce(nonce: &str) -> bool {
    (16..=128).contains(&nonce.len())
        && nonce
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

/// Stores the board and returns its token. Oldest entries are evicted beyond the cap.
fn put(html: String, nonce: String) -> Result<String, String> {
    if html.is_empty() {
        return Err("Board is empty".into());
    }
    if html.len() > MAX_HTML_BYTES {
        return Err("Board is larger than 2 MiB".into());
    }
    if !valid_nonce(&nonce) {
        return Err("Invalid board nonce".into());
    }
    let token = crate::companion_crypto::random();
    let mut entries = store()
        .lock()
        .map_err(|_| "Board store unavailable".to_string())?;
    while entries.len() >= MAX_ENTRIES {
        entries.pop_front();
    }
    entries.push_back(Entry {
        token: token.clone(),
        html,
        nonce,
    });
    Ok(token)
}

#[tauri::command]
pub fn board_frame_put(html: String, nonce: String) -> Result<Value, String> {
    #[cfg(any(target_os = "windows", target_os = "android"))]
    {
        let _ = (&html, &nonce);
        static LOGGED: std::sync::Once = std::sync::Once::new();
        LOGGED.call_once(|| {
            eprintln!(
                "ev=boards.frame_refused platform={} reason=sandbox_not_isolated_from_app_ipc",
                std::env::consts::OS
            )
        });
        return Err("Boards cannot be displayed on this platform yet: the board sandbox is not isolated from the app here.".into());
    }
    #[cfg(not(any(target_os = "windows", target_os = "android")))]
    put(html, nonce).map(|token| json!({"url": frame_url(&token)}))
}

/// Best effort: unknown or malformed URLs are ignored.
#[tauri::command]
pub fn board_frame_drop(url: String) {
    let token = url.rsplit('/').next().unwrap_or("");
    if token.is_empty() {
        return;
    }
    if let Ok(mut entries) = store().lock() {
        entries.retain(|e| e.token != token);
    }
}

/// Bridge injected ahead of the board's own scripts. The nonce lives only in this closure; the script element removes itself
/// so board scripts cannot read it, and `postMessage` is captured before any board script runs.
fn bridge(nonce: &str) -> String {
    let nonce_json = serde_json::to_string(nonce).unwrap_or_else(|_| "\"\"".into());
    format!(
        r##"<script>(function(){{
var nonce={nonce_json};
var post=window.parent.postMessage.bind(window.parent);
var self=document.currentScript;if(self&&self.parentNode)self.parentNode.removeChild(self);
function send(type,extra){{var m={{source:"freddai-board",nonce:nonce,type:type}};if(extra)for(var k in extra)m[k]=extra[k];post(m,"*");}}
window.addEventListener("click",function(e){{
if(!e.isTrusted)return;
var n=e.target;while(n&&!(n.tagName&&n.tagName.toLowerCase()==="a"&&n.hasAttribute("href")))n=n.parentNode;
if(!n)return;
var raw=n.getAttribute("href")||"";
if(raw.charAt(0)==="#")return;
e.preventDefault();
send("link",{{href:String(n.href||raw),raw:raw}});
}},true);
window.addEventListener("keydown",function(e){{
if(!e.isTrusted||e.key!=="Escape")return;
send("escape");
}},true);
window.addEventListener("DOMContentLoaded",function(){{send("ready");}});
}})();</script>"##
    )
}

/// Advances past whitespace and HTML comments.
fn skip_trivia(html: &str, mut at: usize) -> usize {
    loop {
        let rest = &html[at..];
        let trimmed = rest.trim_start();
        at += rest.len() - trimmed.len();
        if trimmed.starts_with("<!--") {
            match trimmed.find("-->") {
                Some(end) => at += end + 3,
                None => return at,
            }
        } else {
            return at;
        }
    }
}
fn skip_tag(html: &str, lower: &str, at: usize, name: &str) -> Option<usize> {
    let rest = &lower[at..];
    let open = format!("<{name}");
    if !rest.starts_with(&open) {
        return None;
    }
    // Must be the whole tag name (`<head>`/`<head ...>`, not `<header>`).
    if !matches!(
        rest.as_bytes().get(open.len()),
        Some(b'>' | b' ' | b'\t' | b'\n' | b'\r' | b'/' | b'\x0c')
    ) {
        return None;
    }
    html[at..].find('>').map(|i| at + i + 1)
}

/// Inserts `script` where it cannot push the document into quirks mode: after the doctype (and after an immediately following
/// `<html>` / `<head>` start tag when present). Without a doctype the board is quirks anyway, so it is prepended.
fn inject(html: &str, script: &str) -> String {
    let lower = html.to_ascii_lowercase();
    let start = skip_trivia(html, if html.starts_with('\u{feff}') { 3 } else { 0 });
    let mut at = None;
    if lower[start..].starts_with("<!doctype") {
        if let Some(end) = html[start..].find('>') {
            let mut pos = start + end + 1;
            at = Some(pos);
            for name in ["html", "head"] {
                let probe = skip_trivia(html, pos);
                if let Some(next) = skip_tag(html, &lower, probe, name) {
                    pos = next;
                    at = Some(pos);
                } else {
                    break;
                }
            }
        }
    }
    let at = at.unwrap_or(0);
    format!("{}{}{}", &html[..at], script, &html[at..])
}

type Reply = (u16, Vec<(&'static str, String)>, Vec<u8>);

/// Pure request handling, kept separate from the Tauri types so it can be tested.
pub fn respond(method: &str, path: &str) -> Reply {
    let plain = |status: u16, text: &str| {
        (
            status,
            vec![
                ("Content-Type", "text/plain; charset=utf-8".to_string()),
                ("Cache-Control", "no-store".into()),
                ("X-Content-Type-Options", "nosniff".into()),
            ],
            text.as_bytes().to_vec(),
        )
    };
    if cfg!(any(target_os = "windows", target_os = "android")) {
        return plain(404, "Board unavailable");
    }
    if method != "GET" {
        return plain(405, "Method not allowed");
    }
    let token = path.trim_start_matches('/');
    let found = store().lock().ok().and_then(|entries| {
        entries
            .iter()
            .find(|e| e.token == token)
            .map(|e| (e.html.clone(), e.nonce.clone()))
    });
    let Some((html, nonce)) = found else {
        return plain(404, "Board unavailable");
    };
    let body = inject(&html, &bridge(&nonce)).into_bytes();
    (
        200,
        vec![
            ("Content-Type", "text/html; charset=utf-8".into()),
            ("Content-Security-Policy", CSP.into()),
            ("Cache-Control", "no-store".into()),
            ("X-Content-Type-Options", "nosniff".into()),
            ("Referrer-Policy", "no-referrer".into()),
        ],
        body,
    )
}

pub fn protocol(method: &str, path: &str) -> Response<Vec<u8>> {
    let (status, headers, body) = respond(method, path);
    let mut builder = Response::builder().status(status);
    for (name, value) in headers {
        builder = builder.header(name, value);
    }
    builder
        .body(body)
        .unwrap_or_else(|_| Response::new(Vec::new()))
}

#[cfg(test)]
mod tests {
    use super::*;
    // The store is process-global and the eviction test fills it; serialize the tests that use it.
    static SERIAL: std::sync::Mutex<()> = std::sync::Mutex::new(());
    const NONCE: &str = "abcDEF0123456789_-xyz";
    fn header<'a>(reply: &'a Reply, name: &str) -> Option<&'a str> {
        reply
            .1
            .iter()
            .find(|(n, _)| *n == name)
            .map(|(_, v)| v.as_str())
    }
    fn text(reply: &Reply) -> String {
        String::from_utf8(reply.2.clone()).unwrap()
    }
    fn get(token: &str) -> Reply {
        respond("GET", &format!("/{token}"))
    }

    #[test]
    fn round_trip_serves_bridge_then_html_with_locked_down_headers() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let token = put(
            "<!doctype html><html><body><p>hi</p></body></html>".into(),
            NONCE.into(),
        )
        .unwrap();
        let reply = get(&token);
        assert_eq!(reply.0, 200);
        assert_eq!(
            header(&reply, "Content-Type"),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(header(&reply, "Content-Security-Policy"), Some("default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'; frame-src 'none'; object-src 'none'; sandbox allow-scripts"));
        assert_eq!(header(&reply, "Cache-Control"), Some("no-store"));
        assert_eq!(header(&reply, "X-Content-Type-Options"), Some("nosniff"));
        assert_eq!(header(&reply, "Referrer-Policy"), Some("no-referrer"));
        let body = text(&reply);
        assert!(body.contains("<p>hi</p>") && body.contains(&format!("var nonce=\"{NONCE}\";")));
        assert!(body.contains("isTrusted") && body.contains("charAt(0)===\"#\""));
    }
    #[test]
    fn bridge_forwards_only_trusted_escape_keydowns() {
        let script = bridge(NONCE);
        // Capture-phase keydown on window, trusted only, and exactly one key name.
        assert!(script.contains("window.addEventListener(\"keydown\""));
        assert!(script.contains("if(!e.isTrusted||e.key!==\"Escape\")return;"));
        assert!(script.contains("send(\"escape\");"));
        // No other key is ever named and the key itself is never posted.
        let keydown = &script[script.find("window.addEventListener(\"keydown\"").unwrap()..];
        let keydown = &keydown[..keydown
            .find("window.addEventListener(\"DOMContentLoaded\"")
            .unwrap()];
        assert_eq!(keydown.matches("e.key").count(), 1);
        assert!(
            !keydown.contains("preventDefault")
                && !keydown.contains("e.code")
                && !keydown.contains("keyCode")
        );
        assert!(
            keydown.trim_end().ends_with("},true);"),
            "listener must use the capture phase: {keydown}"
        );
    }
    #[test]
    fn unknown_token_is_404_and_other_methods_are_405() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        assert_eq!(get("nope").0, 404);
        assert_eq!(get("").0, 404);
        let token = put("<p>x</p>".into(), NONCE.into()).unwrap();
        for method in ["POST", "PUT", "DELETE", "HEAD", "OPTIONS"] {
            assert_eq!(respond(method, &format!("/{token}")).0, 405, "{method}");
        }
        assert!(header(&get("nope"), "Content-Security-Policy").is_none());
    }
    #[test]
    fn store_keeps_the_newest_twelve_and_drop_removes() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let first = put("<p>first</p>".into(), NONCE.into()).unwrap();
        let mut last = String::new();
        for i in 0..MAX_ENTRIES {
            last = put(format!("<p>{i}</p>"), NONCE.into()).unwrap();
        }
        assert_eq!(get(&first).0, 404, "oldest entry is evicted");
        assert_eq!(get(&last).0, 200);
        assert!(store().lock().unwrap().len() <= MAX_ENTRIES);
        board_frame_drop(frame_url(&last));
        assert_eq!(get(&last).0, 404);
        board_frame_drop("garbage".into());
    }
    #[test]
    fn put_validates_size_and_nonce() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        assert!(put(String::new(), NONCE.into()).is_err());
        assert!(put("x".repeat(MAX_HTML_BYTES), NONCE.into()).is_ok());
        assert!(put("x".repeat(MAX_HTML_BYTES + 1), NONCE.into()).is_err());
        for bad in [
            "short",
            &"a".repeat(129),
            "abcdefghijklmnop\"</script>",
            "abcdefghijklmnop space",
            "abcdefghijklmnop;alert(1)",
            "abcdefghijklmnop\u{e9}\u{e9}",
        ] {
            assert!(put("<p>x</p>".into(), bad.into()).is_err(), "{bad}");
        }
        assert!(put("<p>x</p>".into(), "a".repeat(16)).is_ok());
        assert!(put("<p>x</p>".into(), "a".repeat(128)).is_ok());
    }
    #[test]
    fn put_command_returns_an_unguessable_platform_url() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let value = board_frame_put("<p>x</p>".into(), NONCE.into()).unwrap();
        let url = value["url"].as_str().unwrap();
        let token = url.rsplit('/').next().unwrap();
        assert_eq!(token.len(), 64);
        assert!(token.bytes().all(|b| b.is_ascii_hexdigit()));
        if cfg!(any(target_os = "windows", target_os = "android")) {
            assert!(url.starts_with("http://freddai-board.localhost/"));
        } else {
            assert!(url.starts_with("freddai-board://localhost/"));
        }
        assert_eq!(get(token).0, 200);
        assert_ne!(
            token,
            board_frame_put("<p>x</p>".into(), NONCE.into()).unwrap()["url"]
                .as_str()
                .unwrap()
                .rsplit('/')
                .next()
                .unwrap()
        );
    }
    #[test]
    fn bridge_keeps_the_doctype_first_so_the_board_stays_in_standards_mode() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let script = bridge(NONCE);
        let out = inject("<!DOCTYPE html>\n<html lang=\"en\">\n<head><title>t</title></head><body></body></html>", &script);
        assert!(out.starts_with("<!DOCTYPE html>"));
        assert!(
            out.find("<script>").unwrap() > out.find("<head>").unwrap(),
            "inside the head"
        );
        assert!(out.find("<script>").unwrap() < out.find("<title>").unwrap());
        // `<header>` is not `<head>`; comment and BOM before the doctype are tolerated.
        let out = inject(
            "\u{feff}<!-- c -->\n<!doctype html><header>x</header>",
            &script,
        );
        assert!(out.starts_with("\u{feff}<!-- c -->\n<!doctype html><script>"));
        let out = inject(
            "<!doctype html><!-- c --><HTML><HEAD><meta charset=utf-8></HEAD>",
            &script,
        );
        assert!(out.contains("<HEAD><script>"));
        // No doctype: prepended. Unterminated doctype: prepended.
        assert!(inject("<p>x</p>", &script).starts_with("<script>"));
        assert!(inject("<!doctype html", &script).starts_with("<script>"));
        // The script itself is a single element with no closing-tag injection from the nonce.
        assert_eq!(script.matches("</script>").count(), 1);
    }
    #[test]
    fn multibyte_html_is_never_split() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let script = bridge(NONCE);
        let html = "<!doctype html><html><head>\u{1F600}<title>\u{e9}</title></head><body>\u{4e2d}\u{6587}</body></html>";
        let out = inject(html, &script);
        assert!(out.contains("\u{1F600}") && out.contains("\u{4e2d}\u{6587}"));
    }
}
