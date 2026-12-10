//! Desktop worker for the credential broker (`freddai_core::vault`) and the browser request
//! bridge (`freddai_core::browser_bridge`). Started once at app setup. It polls the detached host
//! (`vault_fill_next`, `browser_request_next`; 500 ms while an embedded browser webview exists,
//! 3 s otherwise, 10 s after 3 consecutive rpc errors) and executes leased items in the webview of
//! the item's `browser_session` (label `browser-<caller>-<sha256(session)>`, see `browser.rs`).
//!
//! # How JS results get back to Rust (decision)
//! The browser webviews deliberately have NO app IPC, so results come back through WKWebView's own
//! `evaluateJavaScript:completionHandler:` (option (a)), called with `msg_send!` and a `block2`
//! block from the main thread. Chosen over the `freddai-result://` navigation-capture trick because
//! it needs no cooperation from (or changes to) the page-facing `on_navigation` policy, a page cannot
//! intercept or forge it by navigating, and the completion handler carries a typed NSString.
//! The cost is one new direct dependency (`block2`, already in the lockfile via objc2).
//! Payloads over 1.5 MB are refused.
//!
//! # Safety properties
//! - The origin is verified twice before any typing: from `WKWebView.URL` in Rust, and inside the
//!   injected script via `location.origin`.
//! - The secret is read here (never over the socket), embedded into the script as a JSON string
//!   literal, and never logged or placed in an error string. The script's reply contains booleans
//!   only.
//! - Every leased id is remembered; if the host hands the same id out again, it is reported
//!   `failed` (`uncertain` for submits, by the vault) instead of being executed twice.
//! - Non-macOS targets run a no-op worker that logs once.
use crate::host_changes::Wait;
use serde_json::{json, Value};

/// Largest JS reply accepted from a page.
pub(crate) const MAX_PAYLOAD: usize = 1_500_000;

/// Suffix of the webview label for a browser session (the label is `browser-<caller>-<this>`).
pub(crate) fn label_suffix(session: &str) -> String {
    crate::browser::session_hash(session)
}

/// A JS string literal for `s` (JSON string plus the two line separators JSON leaves raw).
pub(crate) fn js_string(s: &str) -> String {
    serde_json::to_string(s)
        .unwrap_or_else(|_| "\"\"".into())
        .replace('\u{2028}', "\\u2028")
        .replace('\u{2029}', "\\u2029")
}

/// Script that types the credential. Returns a JSON string `{ok, username, password, error?}`
/// with booleans only (never the values).
pub(crate) fn fill_script(
    origin: &str,
    username: &str,
    password: &str,
    selectors: &freddai_core::vault::Selectors,
    submit: bool,
) -> String {
    let sel_u = selectors
        .username
        .as_deref()
        .map(js_string)
        .unwrap_or_else(|| "null".into());
    let sel_p = selectors
        .password
        .as_deref()
        .map(js_string)
        .unwrap_or_else(|| "null".into());
    format!(
        r#"(function(expected,u,p,selU,selP,submit){{
try{{
if(location.origin!==expected)return JSON.stringify({{ok:false,error:'origin_mismatch'}});
function vis(e){{if(!e||e.disabled||e.readOnly)return false;var r=e.getBoundingClientRect();var s=getComputedStyle(e);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none';}}
function q(s){{if(!s)return null;try{{return document.querySelector(s);}}catch(x){{return null;}}}}
function setv(el,v){{el.focus();var d=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value');if(d&&d.set)d.set.call(el,v);else el.value=v;el.dispatchEvent(new Event('input',{{bubbles:true}}));el.dispatchEvent(new Event('change',{{bubbles:true}}));}}
var inputs=Array.prototype.slice.call(document.querySelectorAll('input'));
var pw=q(selP)||inputs.filter(function(e){{return e.type==='password'&&vis(e);}})[0]||null;
var un=q(selU);
if(!un){{
var texty=inputs.filter(function(e){{var t=(e.getAttribute('type')||'text').toLowerCase();return (t==='text'||t==='email'||t==='tel')&&vis(e);}});
if(pw){{var before=texty.filter(function(e){{return !!(e.compareDocumentPosition(pw)&Node.DOCUMENT_POSITION_FOLLOWING);}});un=before.length?before[before.length-1]:null;}}
if(!un){{un=texty.filter(function(e){{return (e.getAttribute('autocomplete')||'').indexOf('username')>=0;}})[0]||(pw?null:texty[0])||null;}}
}}
if(!un&&!pw)return JSON.stringify({{ok:false,filled:false,error:'no login fields found'}});
if(!pw)return JSON.stringify({{ok:false,filled:false,reason:'no password field',error:'no password field'}});
if(un&&u)setv(un,u);
if(p)setv(pw,p);
if(submit){{
var field=pw;var form=field.form;
if(form&&form.hasAttribute('action')){{var fo=null;try{{fo=new URL(form.getAttribute('action'),location.href).origin;}}catch(x){{fo=null;}}if(fo!==location.origin)return JSON.stringify({{ok:false,filled:true,reason:'form posts to another origin',error:'form posts to another origin'}});}}
if(form&&typeof form.requestSubmit==='function')form.requestSubmit();
else if(form)form.submit();
else{{['keydown','keypress','keyup'].forEach(function(t){{field.dispatchEvent(new KeyboardEvent(t,{{key:'Enter',code:'Enter',keyCode:13,which:13,bubbles:true}}));}});}}
}}
return JSON.stringify({{ok:true,filled:true,username:!!un,password:!!pw}});
}}catch(x){{return JSON.stringify({{ok:false,error:'script error'}});}}
}})({origin},{user},{pass},{sel_u},{sel_p},{submit})"#,
        origin = js_string(origin),
        user = js_string(username),
        pass = js_string(password),
        submit = if submit { "true" } else { "false" },
    )
}

/// Script that collects the page for `freddai_browser_read`.
pub(crate) const READ_SCRIPT: &str = r#"(function(){try{var MT=40000,ML=100;var t=(document.body&&document.body.innerText)||'';var tr=t.length>MT;if(tr)t=t.slice(0,MT);var links=[];var as=document.querySelectorAll('a[href]');for(var i=0;i<as.length&&links.length<ML;i++){var a=as[i];var h=a.href;if(!/^https?:/i.test(h))continue;links.push({text:(a.innerText||a.getAttribute('aria-label')||'').trim().slice(0,200),href:h.slice(0,2000)});}return JSON.stringify({url:location.href,title:document.title||'',text:t,truncated:tr,links:links});}catch(e){return JSON.stringify({error:'read failed'});}})()"#;

/// Parse and bound a JS reply.
pub(crate) fn parse_js_reply(reply: &str) -> Result<Value, String> {
    if reply.len() > MAX_PAYLOAD {
        return Err("The page result is too large".into());
    }
    let v: Value = serde_json::from_str(reply)
        .map_err(|_| "The page returned an unreadable result".to_owned())?;
    if let Some(e) = v["error"].as_str() {
        return Err(e.to_owned());
    }
    Ok(v)
}

/// What to report for a fill given the script reply.
#[derive(Debug, PartialEq)]
pub(crate) enum FillOutcome {
    Done,
    OriginMismatch,
    Failed(String),
    /// Typed but deliberately not submitted (the form posts to another origin): `failed`, never `uncertain`.
    FailedBeforeSubmit(String),
}
pub(crate) fn fill_outcome(reply: &Result<String, String>) -> FillOutcome {
    match reply {
        Err(e) => FillOutcome::Failed(e.clone()),
        Ok(text) => match serde_json::from_str::<Value>(text) {
            Ok(v) if v["ok"] == true && v["filled"] != false => FillOutcome::Done,
            Ok(v) if v["error"] == "origin_mismatch" => FillOutcome::OriginMismatch,
            Ok(v) if v["reason"] == "form posts to another origin" => {
                FillOutcome::FailedBeforeSubmit("form posts to another origin".into())
            }
            Ok(v) => FillOutcome::Failed(v["error"].as_str().unwrap_or("fill failed").to_owned()),
            Err(_) => FillOutcome::Failed("The page returned an unreadable result".into()),
        },
    }
}

/// Script reporting the page origin and whether a visible password field exists.
pub(crate) const PAGE_STATE_SCRIPT: &str = r#"(function(){try{function vis(e){if(!e||e.disabled)return false;var r=e.getBoundingClientRect();var s=getComputedStyle(e);return r.width>0&&r.height>0&&s.visibility!=='hidden'&&s.display!=='none';}var pw=Array.prototype.slice.call(document.querySelectorAll('input[type=password]')).some(vis);return JSON.stringify({origin:location.origin,password_field:pw});}catch(x){return JSON.stringify({error:'script error'});}})()"#;

/// What to do after the signed-in session was applied and the page reloaded.
#[derive(Debug, PartialEq)]
pub(crate) enum SessionOutcome {
    /// Signed in: nothing to type.
    Applied,
    /// A login form is showing and there is no password to use.
    Expired,
    /// The page left the credential's origin and a password exists: type nothing.
    OriginMismatch,
    /// A login form is showing and a password is saved: run the normal fill.
    Fill,
}
pub(crate) fn session_outcome(
    same_origin: bool,
    password_field: bool,
    has_password: bool,
) -> SessionOutcome {
    match (same_origin, password_field, has_password) {
        (true, false, _) => SessionOutcome::Applied,
        (true, true, true) => SessionOutcome::Fill,
        (true, true, false) | (false, _, false) => SessionOutcome::Expired,
        (false, _, true) => SessionOutcome::OriginMismatch,
    }
}

/// Bounded memory of leased ids so the same one is never executed twice.
#[derive(Default)]
pub(crate) struct Seen(Vec<String>);
impl Seen {
    /// True the first time `id` is seen.
    pub(crate) fn first(&mut self, id: &str) -> bool {
        if self.0.iter().any(|s| s == id) {
            return false;
        }
        self.0.push(id.to_owned());
        if self.0.len() > 256 {
            self.0.remove(0);
        }
        true
    }
}

/// Poll interval for the next tick.
pub(crate) fn poll_interval(browser_open: bool, consecutive_errors: u32) -> std::time::Duration {
    std::time::Duration::from_millis(if consecutive_errors >= 3 {
        10_000
    } else if browser_open {
        500
    } else {
        3_000
    })
}

/// Longest single wait for a backend change; the host clamps to 25 s.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const CHANGE_WAIT: std::time::Duration = std::time::Duration::from_secs(25);
/// Floor between two polls so a streaming turn (a revision bump per token) cannot become an RPC per token.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const MIN_TICK_GAP: std::time::Duration = std::time::Duration::from_millis(250);

/// Pause before the next poll, given how the change wait ended and how long the tick plus wait took.
/// Nothing during a fill needs a fast cadence: `fill` runs to completion inside one tick and reports its own
/// result, and a request enqueued while it ran moves the revision, so the next wait returns at once.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn after_wait(
    wait: &Result<Wait, String>,
    browser_open: bool,
    errors: u32,
    since_tick: std::time::Duration,
) -> std::time::Duration {
    match wait {
        Ok(Wait::Changed | Wait::Quiet) => MIN_TICK_GAP.saturating_sub(since_tick),
        Ok(Wait::Unsupported) | Err(_) => {
            poll_interval(browser_open, errors).saturating_sub(since_tick)
        }
    }
}

#[cfg(not(target_os = "macos"))]
pub fn start(_app: &tauri::AppHandle) {
    eprintln!(
        "{}",
        json!({"event": "vault_worker.unsupported", "detail": "the embedded browser fill/read worker is macOS only"})
    );
}

#[cfg(target_os = "macos")]
pub use imp::start;

#[cfg(target_os = "macos")]
mod imp {
    use super::*;
    use crate::desktop::{rpc, Host};
    use crate::host_changes::{ChangeWaiter, Wait};
    use freddai_core::browser_bridge::{BrowserRequest, Kind};
    use freddai_core::vault::FillOperation;
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Manager, Webview};

    pub fn start(app: &AppHandle) {
        let app = app.clone();
        let host = app.state::<Host>().inner().clone();
        tauri::async_runtime::spawn(run(app, host));
    }

    fn event(name: &str, detail: Value) {
        eprintln!("{}", json!({"event": name, "detail": detail}));
    }

    async fn run(app: AppHandle, host: Host) {
        let mut errors: u32 = 0;
        let mut seen_fill = Seen::default();
        let mut seen_req = Seen::default();
        let mut waiter = ChangeWaiter::new("vault_worker");
        // Adopt the host's current revision before the first poll so a request enqueued meanwhile is not slept through.
        waiter = prime(waiter, &host.root).await;
        loop {
            let tick: Result<(), String> = async {
                match rpc(host.clone(), "vault_fill_next", json!({})).await? {
                    Value::Null => {}
                    v => {
                        let op: FillOperation = serde_json::from_value(v)
                            .map_err(|e| format!("Unreadable fill operation: {e}"))?;
                        let first = seen_fill.first(&op.id);
                        fill(&app, &host, op, first).await;
                    }
                }
                match rpc(host.clone(), "browser_request_next", json!({})).await? {
                    Value::Null => {}
                    v => {
                        let req: BrowserRequest = serde_json::from_value(v)
                            .map_err(|e| format!("Unreadable browser request: {e}"))?;
                        let first = seen_req.first(&req.id);
                        browser_request(&app, &host, req, first).await;
                    }
                }
                Ok(())
            }
            .await;
            match tick {
                Ok(()) => {
                    if errors >= 3 {
                        event("vault_worker.recovered", json!({}));
                    }
                    errors = 0;
                }
                Err(e) => {
                    errors += 1;
                    if errors == 3 {
                        event(
                            "vault_worker.rpc_failing",
                            json!({"error": e, "retry_ms": 10_000}),
                        );
                    }
                }
            }
            // Wake when the backend changes (fill and browser requests are enqueued under a revision bump) instead of
            // polling. Failing hosts keep the 10 s backoff; hosts without `wait_change` keep the old 500 ms / 3 s poll.
            let ticked = Instant::now();
            let open = app.webviews().keys().any(|l| l.starts_with("browser-"));
            let pause = if errors >= 3 {
                poll_interval(open, errors)
            } else {
                let (w, outcome) = wait(waiter, &host.root).await;
                waiter = w;
                after_wait(&outcome, open, errors, ticked.elapsed())
            };
            if !pause.is_zero() {
                tokio::time::sleep(pause).await;
            }
        }
    }

    /// `ChangeWaiter` blocks, so it runs on the blocking pool and is handed back with the outcome.
    async fn wait(
        mut waiter: ChangeWaiter,
        root: &std::path::Path,
    ) -> (ChangeWaiter, Result<Wait, String>) {
        let root = root.to_path_buf();
        tauri::async_runtime::spawn_blocking(move || {
            let outcome = waiter.wait(&|m, p| freddai_core::host::call(&root, m, p), CHANGE_WAIT);
            (waiter, outcome)
        })
        .await
        .unwrap_or_else(|e| {
            (
                ChangeWaiter::new("vault_worker"),
                Err(format!("change wait task failed: {e}")),
            )
        })
    }

    async fn prime(mut waiter: ChangeWaiter, root: &std::path::Path) -> ChangeWaiter {
        let root = root.to_path_buf();
        tauri::async_runtime::spawn_blocking(move || {
            waiter.prime(&|m, p| freddai_core::host::call(&root, m, p));
            waiter
        })
        .await
        .unwrap_or_else(|_| ChangeWaiter::new("vault_worker"))
    }

    /// Report with a few retries; a failed report is logged (the host lease/expiry will resolve it).
    async fn report(host: &Host, method: &'static str, params: Value, id: &str) {
        for attempt in 0..3 {
            match rpc(host.clone(), method, params.clone()).await {
                Ok(_) => return,
                Err(e) if attempt == 2 => event(
                    "vault_worker.report_failed",
                    json!({"method": method, "id": id, "error": e}),
                ),
                Err(_) => tokio::time::sleep(Duration::from_millis(500)).await,
            }
        }
    }

    async fn report_fill(
        host: &Host,
        id: &str,
        state: &str,
        observed_url: Option<String>,
        error: Option<&str>,
    ) {
        report(
            host,
            "vault_fill_report",
            json!({"id": id, "state": state, "observed_url": observed_url, "error": error}),
            id,
        )
        .await;
    }
    async fn report_request(
        host: &Host,
        id: &str,
        state: &str,
        result: Option<Value>,
        error: Option<&str>,
    ) {
        report(
            host,
            "browser_request_report",
            json!({"id": id, "state": state, "result": result, "error": error}),
            id,
        )
        .await;
    }

    // `find_view` matches any session string (thread:… or project:…): the label suffix is its hash.
    const NOT_OPEN: &str = "browser session is not open; ask the user to open the Browser pane with this session selected (Project for project:<id>:default)";

    fn find_view(app: &AppHandle, session: &str) -> Option<Webview> {
        let suffix = format!("-{}", label_suffix(session));
        app.webviews()
            .into_iter()
            .find(|(label, _)| label.starts_with("browser-") && label.ends_with(&suffix))
            .map(|(_, v)| v)
    }

    async fn on_main<T: Send + 'static>(
        app: &AppHandle,
        f: impl FnOnce() -> T + Send + 'static,
    ) -> Result<T, String> {
        let (tx, rx) = tokio::sync::oneshot::channel();
        app.run_on_main_thread(move || {
            let _ = tx.send(f());
        })
        .map_err(|e| e.to_string())?;
        rx.await.map_err(|e| e.to_string())
    }

    async fn url_of(app: &AppHandle, view: &Webview) -> Result<Option<String>, String> {
        let view = view.clone();
        on_main(app, move || crate::browser::current_url(&view)).await?
    }

    /// Run `script` in the page and return its string result (the script must return a string).
    async fn eval(
        app: &AppHandle,
        view: &Webview,
        script: String,
        timeout: Duration,
    ) -> Result<String, String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<String, String>>();
        let view = view.clone();
        let started = on_main(app, move || {
            view.with_webview(move |pv| unsafe {
                evaluate(pv.inner() as *mut objc2::runtime::AnyObject, &script, tx)
            })
            .map_err(|e| e.to_string())
        })
        .await?;
        started?;
        match tokio::time::timeout(timeout, rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("The page did not return a result".into()),
            Err(_) => Err("Timed out waiting for the page".into()),
        }
    }

    /// Main thread only. Never put the script text in an error: it can contain a secret.
    unsafe fn evaluate(
        web: *mut objc2::runtime::AnyObject,
        script: &str,
        tx: tokio::sync::oneshot::Sender<Result<String, String>>,
    ) {
        use block2::RcBlock;
        use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
        let send = |tx: tokio::sync::oneshot::Sender<Result<String, String>>,
                    r: Result<String, String>| {
            let _ = tx.send(r);
        };
        let Some(web) = web.as_ref() else {
            return send(tx, Err("Browser view unavailable".into()));
        };
        let Ok(c) = std::ffi::CString::new(script) else {
            return send(tx, Err("Unsupported character in script".into()));
        };
        let ns: Option<Retained<AnyObject>> =
            msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()];
        let Some(ns) = ns else {
            return send(tx, Err("Could not build script".into()));
        };
        let slot = std::sync::Mutex::new(Some(tx));
        let block = RcBlock::new(move |result: *mut AnyObject, error: *mut AnyObject| {
            let Some(tx) = slot.lock().ok().and_then(|mut s| s.take()) else {
                return;
            };
            let reply = if !error.is_null() {
                Err("The page script failed".to_owned())
            } else if result.is_null() {
                Err("The page script returned nothing".to_owned())
            } else {
                let is_string: bool = msg_send![&*result, isKindOfClass: class!(NSString)];
                if !is_string {
                    Err("The page script returned a non-string".to_owned())
                } else {
                    let utf8: *const std::ffi::c_char = msg_send![&*result, UTF8String];
                    if utf8.is_null() {
                        Err("Unreadable page result".to_owned())
                    } else {
                        Ok(std::ffi::CStr::from_ptr(utf8)
                            .to_string_lossy()
                            .into_owned())
                    }
                }
            };
            let _ = tx.send(reply);
        });
        let _: () = msg_send![web, evaluateJavaScript: &*ns, completionHandler: &*block];
    }

    /// Wait for a new document: readyState alone is racy right after navigate()/reload(), so settle first.
    async fn wait_loaded(app: &AppHandle, view: &Webview) {
        tokio::time::sleep(Duration::from_millis(600)).await;
        for _ in 0..40 {
            if let Ok(state) = eval(
                app,
                view,
                "document.readyState".into(),
                Duration::from_secs(3),
            )
            .await
            {
                if state == "complete" {
                    break;
                }
            }
            tokio::time::sleep(Duration::from_millis(250)).await;
        }
        // Login forms are often rendered by script just after load.
        tokio::time::sleep(Duration::from_millis(500)).await;
    }

    async fn fill(app: &AppHandle, host: &Host, op: FillOperation, first: bool) {
        let id = op.id.clone();
        if !first {
            return report_fill(
                host,
                &id,
                "failed",
                None,
                Some("This worker already handled this operation; not filling twice"),
            )
            .await;
        }
        let Some(view) = find_view(app, &op.browser_session) else {
            return report_fill(host, &id, "failed", None, Some(NOT_OPEN)).await;
        };
        let url = match url_of(app, &view).await {
            Ok(Some(u)) => u,
            _ => {
                return report_fill(
                    host,
                    &id,
                    "failed",
                    None,
                    Some("The browser page has no URL yet"),
                )
                .await
            }
        };
        if !freddai_core::vault::same_origin(&url, &op.origin) {
            return report_fill(
                host,
                &id,
                "origin_mismatch",
                Some(url),
                Some("The live page is not the credential's origin; nothing was typed"),
            )
            .await;
        }
        let root = host.root.clone();
        let handle = op.handle.clone();
        let loaded = tauri::async_runtime::spawn_blocking(move || -> Result<Option<(freddai_core::vault::Secret, freddai_core::vault::Selectors, bool)>, String> {
            let Some(secret) = freddai_core::vault::secret_for(&root, &handle)? else { return Ok(None) };
            let credential = freddai_core::vault::credentials(&root)?.into_iter().find(|c| c.handle == handle);
            let has_password = credential.as_ref().map(|c| c.has_password).unwrap_or(!secret.password.is_empty());
            Ok(Some((secret, credential.map(|c| c.selectors).unwrap_or_default(), has_password)))
        })
        .await
        .map_err(|e| e.to_string())
        .and_then(|r| r);
        let (secret, selectors, has_password) = match loaded {
            Ok(Some(x)) => x,
            Ok(None) => {
                return report_fill(
                    host,
                    &id,
                    "failed",
                    Some(url),
                    Some("The stored secret for this login is missing"),
                )
                .await
            }
            Err(e) => return report_fill(host, &id, "failed", Some(url), Some(&e)).await,
        };
        // Copy the signed-in session (cookies of the credential's host) into this thread's browser, then reload.
        // The origin was verified above; cookies are never copied into a page of another origin.
        let mut url = url;
        let mut session_copied = 0;
        let host_name = crate::vault_session::origin_host(&op.origin).unwrap_or_default();
        match crate::vault_session::copy_cookies(app, &view, &op.handle, &host_name).await {
            Ok(count) => {
                session_copied = count;
                event(
                    "vault_worker.session_copied",
                    json!({"handle": op.handle, "count": count}),
                );
            }
            Err(e) => {
                event(
                    "vault_worker.session_copy_failed",
                    json!({"handle": op.handle, "error": e}),
                );
                if !has_password {
                    return report_fill(
                        host,
                        &id,
                        "failed",
                        Some(url),
                        Some(&format!("Could not apply the signed-in session: {e}")),
                    )
                    .await;
                }
            }
        }
        if session_copied == 0 && !has_password {
            return report_fill(
                host,
                &id,
                "failed",
                Some(url),
                Some(freddai_core::vault::NO_SESSION_ERROR),
            )
            .await;
        }
        if session_copied > 0 {
            let v = view.clone();
            if let Err(e) = on_main(app, move || v.reload().map_err(|e| e.to_string()))
                .await
                .and_then(|r| r)
            {
                return report_fill(
                    host,
                    &id,
                    "failed",
                    Some(url),
                    Some(&format!(
                        "Could not reload the page after applying the session: {e}"
                    )),
                )
                .await;
            }
            wait_loaded(app, &view).await;
            url = url_of(app, &view).await.ok().flatten().unwrap_or(url);
            let page = eval(
                app,
                &view,
                PAGE_STATE_SCRIPT.to_owned(),
                Duration::from_secs(5),
            )
            .await
            .and_then(|r| parse_js_reply(&r));
            let (same, password_field) = match page {
                Ok(v) => (
                    freddai_core::vault::same_origin(&url, &op.origin),
                    v["password_field"] == true,
                ),
                Err(e) => {
                    return report_fill(
                        host,
                        &id,
                        "failed",
                        Some(url),
                        Some(&format!(
                            "Could not read the page after applying the session: {e}"
                        )),
                    )
                    .await
                }
            };
            match session_outcome(same, password_field, has_password) {
                SessionOutcome::Applied => return report_fill(host, &id, "session_applied", Some(url), None).await,
                SessionOutcome::Expired => return report_fill(host, &id, "failed", Some(url), Some(freddai_core::vault::SESSION_EXPIRED_ERROR)).await,
                SessionOutcome::OriginMismatch => return report_fill(host, &id, "origin_mismatch", Some(url), Some("The page moved to another origin after applying the session; nothing was typed")).await,
                SessionOutcome::Fill => {}
            }
        }
        let origin =
            freddai_core::vault::normalize_origin(&op.origin).unwrap_or_else(|_| op.origin.clone());
        let script = fill_script(
            &origin,
            &secret.username,
            &secret.password,
            &selectors,
            op.submit,
        );
        drop(secret);
        let reply = eval(app, &view, script, Duration::from_secs(10)).await;
        match fill_outcome(&reply) {
            FillOutcome::OriginMismatch => {
                report_fill(
                    host,
                    &id,
                    "origin_mismatch",
                    Some(url),
                    Some("The page origin changed before typing; nothing was typed"),
                )
                .await
            }
            FillOutcome::Failed(e) => {
                report_fill(
                    host,
                    &id,
                    if op.submit { "uncertain" } else { "failed" },
                    Some(url),
                    Some(&e),
                )
                .await
            }
            FillOutcome::FailedBeforeSubmit(e) => {
                report_fill(host, &id, "failed", Some(url), Some(&e)).await
            }
            FillOutcome::Done => {
                tokio::time::sleep(Duration::from_millis(400)).await;
                let observed = url_of(app, &view).await.ok().flatten().unwrap_or(url);
                report_fill(
                    host,
                    &id,
                    if op.submit { "submitted" } else { "filled" },
                    Some(observed),
                    None,
                )
                .await;
            }
        }
    }

    async fn browser_request(app: &AppHandle, host: &Host, req: BrowserRequest, first: bool) {
        let id = req.id.clone();
        if !first {
            return report_request(
                host,
                &id,
                "failed",
                None,
                Some("This worker already handled this request"),
            )
            .await;
        }
        let Some(view) = find_view(app, &req.browser_session) else {
            return report_request(host, &id, "failed", None, Some(NOT_OPEN)).await;
        };
        if let Kind::Navigate { url } = &req.kind {
            let target = match crate::browser::web_url(url) {
                Ok(t) => t,
                Err(e) => return report_request(host, &id, "failed", None, Some(&e)).await,
            };
            let v = view.clone();
            match on_main(app, move || v.navigate(target).map_err(|e| e.to_string())).await {
                Ok(Ok(())) => {}
                Ok(Err(e)) | Err(e) => {
                    return report_request(host, &id, "failed", None, Some(&e)).await
                }
            }
            wait_loaded(app, &view).await;
        }
        let script = match &req.kind {
            Kind::Navigate { .. } => {
                r#"JSON.stringify({url:location.href,title:document.title||''})"#.to_owned()
            }
            Kind::Read => READ_SCRIPT.to_owned(),
        };
        match eval(app, &view, script, Duration::from_secs(10))
            .await
            .and_then(|r| parse_js_reply(&r))
        {
            Ok(result) => report_request(host, &id, "done", Some(result), None).await,
            Err(e) => report_request(host, &id, "failed", None, Some(&e)).await,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use freddai_core::vault::Selectors;

    #[test]
    fn label_hash_matches_browser_rs() {
        // sha256("thread:t1:default"), computed independently with `shasum -a 256`.
        assert_eq!(
            label_suffix("thread:t1:default"),
            "6b3c8a24e7b586c3d1872efed8159159af99c282715d12791dcecccc4ff7232a"
        );
        assert_eq!(label_suffix("x").len(), 64);
        assert_ne!(label_suffix("a"), label_suffix("b"));
    }

    #[test]
    fn js_literals_escape_quotes_backslashes_and_newlines() {
        let secret = "pa\"ss\\w'ord\nline\u{2028}";
        let lit = js_string(secret);
        assert!(lit.starts_with('"') && lit.ends_with('"'));
        assert!(!lit.contains('\n') && !lit.contains('\u{2028}'));
        let sel = Selectors {
            username: Some("#u".into()),
            password: Some("input[name=\"p\"]".into()),
        };
        let script = fill_script("https://a.test", "us\"er", secret, &sel, true);
        assert!(script.contains(&lit), "escaped literal embedded");
        assert!(script.contains(&js_string("us\"er")));
        assert!(!script.contains(secret), "raw secret never appears");
        assert!(!script.contains("us\"er"), "raw username never appears");
        assert!(script.contains(&js_string("input[name=\"p\"]")));
        assert!(script.contains("requestSubmit"));
        assert!(
            script.contains("no password field")
                && script.contains("form posts to another origin")
                && script.contains("filled:false")
        );
        assert!(script.trim_end().ends_with(",true)"));
        let plain = fill_script("https://a.test", "u", "p", &Selectors::default(), false);
        assert!(plain.trim_end().ends_with(",null,null,false)"));
    }

    #[test]
    fn origin_comparison_uses_vault_rules() {
        use freddai_core::vault::same_origin;
        assert!(same_origin(
            "https://Example.com:443/login?x=1",
            "https://example.com"
        ));
        assert!(!same_origin(
            "https://example.com.evil.test/",
            "https://example.com"
        ));
        assert!(!same_origin("http://example.com/", "https://example.com"));
        assert!(!same_origin("about:blank", "https://example.com"));
    }

    #[test]
    fn js_replies_are_parsed_and_bounded() {
        assert_eq!(
            parse_js_reply(r#"{"url":"https://a.test","title":"t"}"#).unwrap()["title"],
            "t"
        );
        assert_eq!(
            parse_js_reply(r#"{"error":"read failed"}"#).unwrap_err(),
            "read failed"
        );
        assert!(parse_js_reply("not json").is_err());
        assert!(parse_js_reply(&"x".repeat(MAX_PAYLOAD + 1))
            .unwrap_err()
            .contains("too large"));
        assert_eq!(
            fill_outcome(&Ok(r#"{"ok":true,"username":true,"password":true}"#.into())),
            FillOutcome::Done
        );
        assert_eq!(
            fill_outcome(&Ok(r#"{"ok":false,"error":"origin_mismatch"}"#.into())),
            FillOutcome::OriginMismatch
        );
        assert_eq!(
            fill_outcome(&Ok(r#"{"ok":false,"error":"no login fields found"}"#.into())),
            FillOutcome::Failed("no login fields found".into())
        );
        assert!(matches!(
            fill_outcome(&Err("Timed out waiting for the page".into())),
            FillOutcome::Failed(_)
        ));
        assert!(matches!(
            fill_outcome(&Ok("garbage".into())),
            FillOutcome::Failed(_)
        ));
        // A page without a password field is a failure, never a success.
        assert_eq!(fill_outcome(&Ok(r#"{"ok":false,"filled":false,"reason":"no password field","error":"no password field"}"#.into())), FillOutcome::Failed("no password field".into()));
        assert!(matches!(
            fill_outcome(&Ok(r#"{"ok":true,"filled":false}"#.into())),
            FillOutcome::Failed(_)
        ));
        assert_eq!(fill_outcome(&Ok(r#"{"ok":false,"filled":true,"reason":"form posts to another origin","error":"form posts to another origin"}"#.into())), FillOutcome::FailedBeforeSubmit("form posts to another origin".into()));
    }

    #[test]
    fn session_outcomes() {
        assert_eq!(session_outcome(true, false, false), SessionOutcome::Applied);
        assert_eq!(session_outcome(true, false, true), SessionOutcome::Applied);
        assert_eq!(session_outcome(true, true, true), SessionOutcome::Fill);
        assert_eq!(session_outcome(true, true, false), SessionOutcome::Expired);
        assert_eq!(
            session_outcome(false, false, false),
            SessionOutcome::Expired
        );
        assert_eq!(
            session_outcome(false, true, true),
            SessionOutcome::OriginMismatch
        );
        assert!(PAGE_STATE_SCRIPT.contains("password_field"));
    }

    #[test]
    fn leased_ids_are_never_handled_twice_and_polling_backs_off() {
        let mut seen = Seen::default();
        assert!(seen.first("a"));
        assert!(!seen.first("a"));
        assert!(seen.first("b"));
        use std::time::Duration;
        assert_eq!(poll_interval(true, 0), Duration::from_millis(500));
        assert_eq!(poll_interval(false, 2), Duration::from_millis(3000));
        assert_eq!(poll_interval(true, 3), Duration::from_millis(10_000));
    }

    #[test]
    fn after_wait_wakes_on_change_and_keeps_old_cadence_only_without_wait_change() {
        use std::time::Duration;
        let ms = Duration::from_millis;
        assert_eq!(
            after_wait(&Ok(Wait::Quiet), true, 0, ms(25_000)),
            Duration::ZERO
        );
        assert_eq!(
            after_wait(&Ok(Wait::Changed), false, 0, ms(10)),
            ms(240),
            "streaming bumps are rate-limited"
        );
        assert_eq!(
            after_wait(&Ok(Wait::Unsupported), true, 0, ms(5)),
            ms(495),
            "older host: 500 ms with a browser open"
        );
        assert_eq!(
            after_wait(&Ok(Wait::Unsupported), false, 0, ms(0)),
            ms(3_000)
        );
        assert_eq!(after_wait(&Err("down".into()), false, 1, ms(0)), ms(3_000));
    }
}
