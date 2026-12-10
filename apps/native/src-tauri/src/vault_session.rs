//! Signed-in sessions for saved website logins. Each credential owns a WKWebsiteDataStore
//! (`sha256("freddai-browser-session:vault:<handle>")[..16]`, hashed exactly like `browser_view`)
//! in which the user signs in by hand (`browser::vault_login_window`). Agent browsers use
//! per-thread stores, so a fill copies the matching cookies across (see `vault_worker`).
use serde_json::{json, Value};
use sha2::{Digest, Sha256};

pub(crate) fn event(name: &str, detail: Value) {
    eprintln!("{}", json!({"event": name, "detail": detail}));
}

/// The browser-session string of a credential's own sign-in store.
pub(crate) fn session_name(handle: &str) -> String {
    format!("vault:{handle}")
}

/// Same derivation as `browser_view`'s `data_store_identifier`.
pub(crate) fn store_identifier(session: &str) -> [u8; 16] {
    let hash = Sha256::digest(format!("freddai-browser-session:{session}").as_bytes());
    let mut id = [0; 16];
    id.copy_from_slice(&hash[..16]);
    id
}

/// RFC 6265 domain-match: does a cookie with `cookie_domain` (a leading dot is ignored) get sent
/// to `host`? Exact match, or `host` is a subdomain of the cookie domain. IP hosts match exactly only.
pub(crate) fn cookie_domain_matches(cookie_domain: &str, host: &str) -> bool {
    let d = cookie_domain
        .trim()
        .trim_start_matches('.')
        .to_ascii_lowercase();
    let h = host.trim().trim_end_matches('.').to_ascii_lowercase();
    if d.is_empty() || h.is_empty() {
        return false;
    }
    if h == d {
        return true;
    }
    if h.parse::<std::net::IpAddr>().is_ok() || h.contains(':') {
        return false;
    }
    h.len() > d.len() && h.ends_with(&d) && h.as_bytes()[h.len() - d.len() - 1] == b'.'
}

/// Host of a normalized origin such as `https://login.example.com:8443`.
pub(crate) fn origin_host(origin: &str) -> Option<String> {
    tauri::Url::parse(origin)
        .ok()
        .and_then(|u| u.host_str().map(|h| h.to_owned()))
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc2::{class, msg_send, rc::Retained, runtime::AnyObject};
    use std::sync::{
        atomic::{AtomicUsize, Ordering},
        Mutex,
    };
    use tauri::{AppHandle, Manager, Webview};

    /// `NSUUID` from the 16 identifier bytes (hex string form round-trips the raw bytes).
    unsafe fn uuid(id: [u8; 16]) -> Option<Retained<AnyObject>> {
        let hex: String = id.iter().map(|b| format!("{b:02X}")).collect();
        let text = format!(
            "{}-{}-{}-{}-{}",
            &hex[0..8],
            &hex[8..12],
            &hex[12..16],
            &hex[16..20],
            &hex[20..32]
        );
        let c = std::ffi::CString::new(text).ok()?;
        let ns: Option<Retained<AnyObject>> =
            msg_send![class!(NSString), stringWithUTF8String: c.as_ptr()];
        let ns = ns?;
        let alloc: objc2::rc::Allocated<AnyObject> = msg_send![class!(NSUUID), alloc];
        let out: Option<Retained<AnyObject>> = msg_send![alloc, initWithUUIDString: &*ns];
        out
    }

    unsafe fn string_of(ns: *mut AnyObject) -> Option<String> {
        let ns = ns.as_ref()?;
        let utf8: *const std::ffi::c_char = msg_send![ns, UTF8String];
        if utf8.is_null() {
            None
        } else {
            Some(
                std::ffi::CStr::from_ptr(utf8)
                    .to_string_lossy()
                    .into_owned(),
            )
        }
    }

    /// Main thread only.
    unsafe fn cookie_store_of_identifier(id: [u8; 16]) -> Result<Retained<AnyObject>, String> {
        let uuid = uuid(id).ok_or("Could not build the session store identifier")?;
        let store: Option<Retained<AnyObject>> =
            msg_send![class!(WKWebsiteDataStore), dataStoreForIdentifier: &*uuid];
        let store = store
            .ok_or("The signed-in session store is unavailable (macOS 14 or later is required)")?;
        let cookies: Option<Retained<AnyObject>> = msg_send![&*store, httpCookieStore];
        cookies.ok_or_else(|| "The session store has no cookie store".to_owned())
    }

    /// Copy every cookie of the `vault:<handle>` store that domain-matches `host` into `view`'s
    /// store. Resolves with the number copied once every `setCookie` has completed.
    pub(crate) async fn copy_cookies(
        app: &AppHandle,
        view: &Webview,
        handle: &str,
        host: &str,
    ) -> Result<usize, String> {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<usize, String>>();
        let tx = std::sync::Arc::new(Mutex::new(Some(tx)));
        let id = store_identifier(&session_name(handle));
        let host = host.to_owned();
        let view = view.clone();
        let tx2 = tx.clone();
        let (start_tx, start_rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        app.run_on_main_thread(move || {
            let started = view
                .with_webview(move |pv| unsafe {
                    use block2::RcBlock;
                    let finish = move |r: Result<usize, String>| {
                        if let Some(tx) = tx2.lock().ok().and_then(|mut s| s.take()) {
                            let _ = tx.send(r);
                        }
                    };
                    let fail = |e: String| finish.clone()(Err(e));
                    let Some(web) = (pv.inner() as *mut AnyObject).as_ref() else {
                        return fail("Browser view unavailable".into());
                    };
                    let source = match cookie_store_of_identifier(id) {
                        Ok(s) => s,
                        Err(e) => return fail(e),
                    };
                    let cfg: Option<Retained<AnyObject>> = msg_send![web, configuration];
                    let ds: Option<Retained<AnyObject>> = match &cfg {
                        Some(c) => msg_send![&**c, websiteDataStore],
                        None => None,
                    };
                    let target: Option<Retained<AnyObject>> = match &ds {
                        Some(d) => msg_send![&**d, httpCookieStore],
                        None => None,
                    };
                    let Some(target) = target else {
                        return fail("The browser view has no cookie store".into());
                    };
                    let block = RcBlock::new(move |array: *mut AnyObject| {
                        let Some(array) = array.as_ref() else {
                            return finish(Ok(0));
                        };
                        let n: usize = msg_send![array, count];
                        let mut matching: Vec<*mut AnyObject> = Vec::new();
                        for i in 0..n {
                            let cookie: *mut AnyObject = msg_send![array, objectAtIndex: i];
                            let domain: *mut AnyObject = msg_send![&*cookie, domain];
                            if string_of(domain).is_some_and(|d| cookie_domain_matches(&d, &host)) {
                                matching.push(cookie);
                            }
                        }
                        if matching.is_empty() {
                            return finish(Ok(0));
                        }
                        let total = matching.len();
                        let pending = std::sync::Arc::new(AtomicUsize::new(total));
                        let finish = finish.clone();
                        for cookie in matching {
                            let pending = pending.clone();
                            let finish = finish.clone();
                            let done = RcBlock::new(move || {
                                if pending.fetch_sub(1, Ordering::SeqCst) == 1 {
                                    finish(Ok(total));
                                }
                            });
                            let _: () =
                                msg_send![&*target, setCookie: cookie, completionHandler: &*done];
                        }
                    });
                    let _: () = msg_send![&*source, getAllCookies: &*block];
                })
                .map_err(|e| e.to_string());
            let _ = start_tx.send(started);
        })
        .map_err(|e| e.to_string())?;
        start_rx.await.map_err(|e| e.to_string())??;
        match tokio::time::timeout(std::time::Duration::from_secs(10), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("Cookie copy was dropped".into()),
            Err(_) => Err("Timed out copying the signed-in session".into()),
        }
    }

    /// Remove the `vault:<handle>` data store (macOS 14+). Closes its sign-in window first (a store in use cannot be removed).
    async fn remove_once(app: &AppHandle, handle: &str) -> Result<(), String> {
        let id = store_identifier(&session_name(handle));
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        let label = format!("vault-login-{handle}");
        let app2 = app.clone();
        app.run_on_main_thread(move || unsafe {
            use block2::RcBlock;
            if let Some(w) = app2.get_webview_window(&label) { let _ = w.destroy(); }
            let Some(uuid) = uuid(id) else { let _ = tx.send(Err("Could not build the session store identifier".into())); return };
            let slot = Mutex::new(Some(tx));
            let block = RcBlock::new(move |error: *mut AnyObject| {
                let Some(tx) = slot.lock().ok().and_then(|mut s| s.take()) else { return };
                let r = match error.as_ref() {
                    None => Ok(()),
                    Some(e) => {
                        let d: *mut AnyObject = msg_send![e, localizedDescription];
                        Err(string_of(d).unwrap_or_else(|| "unknown error".into()))
                    }
                };
                let _ = tx.send(r);
            });
            let _: () = msg_send![class!(WKWebsiteDataStore), removeDataStoreForIdentifier: &*uuid, completionHandler: &*block];
        }).map_err(|e| e.to_string())?;
        match tokio::time::timeout(std::time::Duration::from_secs(5), rx).await {
            Ok(Ok(r)) => r,
            Ok(Err(_)) => Err("Store removal was dropped".into()),
            Err(_) => Err("Timed out removing the session store".into()),
        }
    }

    /// Never fails the caller: success and failure are both logged.
    pub(crate) async fn remove_store(app: &AppHandle, handle: &str) {
        let mut last = String::new();
        for attempt in 0..3 {
            match remove_once(app, handle).await {
                Ok(()) => return event("vault.session_store_removed", json!({"handle": handle})),
                Err(e) => last = e,
            }
            if attempt < 2 {
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            }
        }
        event(
            "vault.session_store_remove_failed",
            json!({"handle": handle, "error": last}),
        );
    }
}
#[cfg(target_os = "macos")]
pub(crate) use mac::{copy_cookies, remove_store};

/// Session stores exist only on macOS; nothing to remove elsewhere.
#[cfg(not(target_os = "macos"))]
pub(crate) async fn remove_store(_app: &tauri::AppHandle, _handle: &str) {}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_domains_match_per_rfc6265() {
        let host = "login.example.com";
        assert!(cookie_domain_matches(".example.com", host));
        assert!(cookie_domain_matches("example.com", host));
        assert!(cookie_domain_matches("login.example.com", host));
        assert!(cookie_domain_matches(".LOGIN.example.com", host));
        assert!(cookie_domain_matches("example.com", "example.com"));
        assert!(!cookie_domain_matches("evil-example.com", "example.com"));
        assert!(!cookie_domain_matches(".evil-example.com", host));
        assert!(
            !cookie_domain_matches("api.example.com", host),
            "sibling subdomain"
        );
        assert!(
            !cookie_domain_matches("a.login.example.com", host),
            "child subdomain"
        );
        assert!(!cookie_domain_matches("example.com.evil.test", host));
        assert!(!cookie_domain_matches("com", "example.org"));
        assert!(!cookie_domain_matches("", host));
        assert!(!cookie_domain_matches(".", host));
        assert!(!cookie_domain_matches("example.com", "evilexample.com"));
        // IP hosts match exactly only.
        assert!(cookie_domain_matches("127.0.0.1", "127.0.0.1"));
        assert!(!cookie_domain_matches("0.0.1", "127.0.0.1"));
    }

    #[test]
    fn store_identifier_matches_browser_view_hashing() {
        let id = store_identifier("vault:cred-abc");
        let hash = Sha256::digest("freddai-browser-session:vault:cred-abc".as_bytes());
        assert_eq!(&id[..], &hash[..16]);
        assert_ne!(store_identifier("vault:a"), store_identifier("thread:t:a"));
        assert_eq!(
            origin_host("https://login.example.com:8443").as_deref(),
            Some("login.example.com")
        );
    }
}
