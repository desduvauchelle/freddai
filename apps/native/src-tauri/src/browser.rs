//! Unprivileged browsing surfaces. Never grant these labels app IPC capabilities.
use sha2::{Digest, Sha256};
use tauri::{Manager, Webview};

fn label(caller: &Webview, profile: &str) -> Result<String, String> {
    if caller.label() != "main" && !caller.label().starts_with("thread-") {
        return Err("Browser controls require a workspace window".into());
    }
    if profile.is_empty() || profile.len() > 128 {
        return Err("Invalid browser session".into());
    }
    Ok(format!(
        "browser-{}-{}",
        caller.label(),
        session_hash(profile)
    ))
}
/// Hex SHA-256 of the browser session string: the suffix of its webview label (also used by `vault_worker`).
pub(crate) fn session_hash(profile: &str) -> String {
    format!("{:x}", Sha256::digest(profile.as_bytes()))
}
pub(crate) fn web_url(value: &str) -> Result<tauri::Url, String> {
    let url = tauri::Url::parse(value).map_err(|e| e.to_string())?;
    let local = cfg!(not(any(target_os = "ios", target_os = "android")))
        && url.scheme() == "freddai-preview"
        && url.host_str() == Some("localhost");
    if !(matches!(url.scheme(), "http" | "https") && url.host_str().is_some()) && !local {
        return Err("Enter an http or https URL".into());
    }
    Ok(url)
}
/// Never use `Webview::url()` here: wry unwraps `WKWebView.URL`, which is nil before the first navigation commits or after a failed load, and panics the main thread.
pub(crate) fn current_url(view: &Webview) -> Result<Option<String>, String> {
    #[cfg(target_os = "macos")]
    {
        let out = std::sync::Arc::new(std::sync::Mutex::new(None::<String>));
        let slot = out.clone();
        view.with_webview(move |pv| unsafe {
            use objc2::{msg_send, rc::Retained, runtime::AnyObject};
            let Some(web) = (pv.inner() as *mut AnyObject).as_ref() else {
                return;
            };
            let url: Option<Retained<AnyObject>> = msg_send![web, URL];
            let Some(url) = url else { return };
            let text: Option<Retained<AnyObject>> = msg_send![&*url, absoluteString];
            let Some(text) = text else { return };
            let utf8: *const std::ffi::c_char = msg_send![&*text, UTF8String];
            if !utf8.is_null() {
                *slot.lock().unwrap() = Some(
                    std::ffi::CStr::from_ptr(utf8)
                        .to_string_lossy()
                        .into_owned(),
                );
            }
        })
        .map_err(|e| e.to_string())?;
        let value = out.lock().unwrap().take();
        Ok(value)
    }
    #[cfg(not(target_os = "macos"))]
    {
        view.url()
            .map(|u| Some(u.to_string()))
            .map_err(|e| e.to_string())
    }
}
#[tauri::command]
pub async fn browser_view(
    caller: Webview,
    profile: String,
    url: Option<String>,
    bounds: Option<[f64; 4]>,
    action: String,
) -> Result<Option<String>, String> {
    let name = label(&caller, &profile)?;
    let target = url.as_deref().map(web_url).transpose()?;
    if let Some(b) = bounds {
        if b.iter().any(|v| !v.is_finite()) || b[0] < 0. || b[1] < 0. || b[2] < 1. || b[3] < 1. {
            return Err("Invalid browser bounds".into());
        }
    }
    let app = caller.app_handle().clone();
    let window = caller.window();
    let (send, receive) = tokio::sync::oneshot::channel();
    // The page sends CSS px; the native child view is placed in window points, scaled by the app-wide interface zoom.
    let zoom = crate::ui_zoom::current();
    app.clone().run_on_main_thread(move || {
        let result = (|| {
            let existing = app.get_webview(&name);
            if action == "hide" {
                if let Some(view) = existing {
                    view.hide().map_err(|e| e.to_string())?;
                    // Keep the page alive, but give its native drag destination no
                    // overlap with the workspace. Show restores the measured bounds.
                    view.set_bounds(tauri::Rect {
                        position: tauri::LogicalPosition::new(-2., -2.).into(),
                        size: tauri::LogicalSize::new(1., 1.).into(),
                    }).map_err(|e| e.to_string())?;
                }
                return Ok(None);
            }
            if action == "status" { return existing.map(|v| current_url(&v)).unwrap_or(Ok(None)); }
            let view = if let Some(view) = existing { view } else {
                #[cfg(not(target_os = "macos"))]
                return Err("Embedded sessions currently require macOS 14 or later".into());
                #[cfg(target_os = "macos")]
                {
                    let version = std::process::Command::new("/usr/bin/sw_vers").arg("-productVersion").output().map_err(|e| e.to_string())?;
                    let major = String::from_utf8_lossy(&version.stdout).split('.').next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
                    if major < 14 { return Err("Isolated browser sessions require macOS 14 or later. Use Open externally on this Mac.".into()); }
                    let target = target.clone().ok_or("Open a URL first")?;
                    let b = bounds.ok_or("Browser bounds required")?;
                    let b = b.map(|v| v * zoom);
                    let hash = Sha256::digest(format!("freddai-browser-session:{profile}").as_bytes());
                    let mut store = [0; 16]; store.copy_from_slice(&hash[..16]);
                    // A `freddai://` link inside the embedded page goes to the same deep-link router as an OS-opened link; it never navigates the page.
                    let nav_app = app.clone();
                    let window_app = app.clone();
                    let builder = tauri::webview::WebviewBuilder::new(&name, tauri::WebviewUrl::External(target))
                        .data_store_identifier(store)
                        .on_navigation(move |u| {
                            if u.scheme().eq_ignore_ascii_case("freddai") { crate::deep_link::handle(&nav_app, u.as_str()); return false; }
                            matches!(u.scheme(), "http" | "https") || (u.scheme() == "freddai-preview" && u.host_str() == Some("localhost"))
                        })
                        .on_new_window(move |u, _| {
                            if u.scheme().eq_ignore_ascii_case("freddai") { crate::deep_link::handle(&window_app, u.as_str()); }
                            tauri::webview::NewWindowResponse::Deny
                        });
                    window.add_child(builder, tauri::LogicalPosition::new(b[0], b[1]), tauri::LogicalSize::new(b[2], b[3])).map_err(|e| e.to_string())?
                }
            };
            if let Some(b) = bounds.map(|b| b.map(|v| v * zoom)) {
                view.set_bounds(tauri::Rect { position: tauri::LogicalPosition::new(b[0], b[1]).into(), size: tauri::LogicalSize::new(b[2], b[3]).into() }).map_err(|e| e.to_string())?;
            }
            match action.as_str() {
                "navigate" => view.navigate(target.ok_or("URL required")?).map_err(|e| e.to_string())?,
                "back" => view.eval("history.back()").map_err(|e| e.to_string())?,
                "forward" => view.eval("history.forward()").map_err(|e| e.to_string())?,
                "reload" => view.reload().map_err(|e| e.to_string())?,
                "show" => (),
                _ => return Err("Unknown browser action".into()),
            }
            view.show().map_err(|e| e.to_string())?;
            Ok(None)
        })();
        let _ = send.send(result);
    }).map_err(|e| e.to_string())?;
    receive.await.map_err(|e| e.to_string())?
}

/// Desktop-only: the sign-in window of a saved website login. A separate top-level window (no app
/// IPC capability: its label is in no capability file) that uses the credential's own data store
/// (`vault:<handle>`); the fill worker later copies those cookies into the thread's browser.
#[tauri::command]
pub async fn vault_login_window(
    app: tauri::AppHandle,
    host: tauri::State<'_, crate::desktop::Host>,
    handle: String,
) -> Result<(), String> {
    use tauri::Emitter;
    let log = |name: &str, detail: serde_json::Value| {
        eprintln!("{}", serde_json::json!({"event": name, "detail": detail}))
    };
    let result = async {
        if handle.is_empty() || handle.len() > 64 || !handle.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_') {
            return Err("Invalid login".to_string());
        }
        let listed = crate::desktop::rpc(host.inner().clone(), "vault_list", serde_json::json!({})).await?;
        let origin = listed["credentials"].as_array()
            .and_then(|rows| rows.iter().find(|c| c["handle"] == handle.as_str()))
            .and_then(|c| c["origin"].as_str().map(str::to_owned))
            .ok_or_else(|| format!("Unknown login {handle}"))?;
        let target = web_url(&origin)?;
        if !matches!(target.scheme(), "http" | "https") { return Err("Enter an http or https URL".into()); }
        let hostname = target.host_str().unwrap_or("").to_owned();
        let label = format!("vault-login-{handle}");
        let (send, receive) = tokio::sync::oneshot::channel();
        let app2 = app.clone();
        let handle2 = handle.clone();
        app.run_on_main_thread(move || {
            let result = (|| -> Result<bool, String> {
                if let Some(existing) = app2.get_webview_window(&label) {
                    let _ = existing.unminimize();
                    existing.show().map_err(|e| e.to_string())?;
                    existing.set_focus().map_err(|e| e.to_string())?;
                    return Ok(false);
                }
                #[cfg(not(target_os = "macos"))]
                return Err("Embedded sessions currently require macOS 14 or later".into());
                #[cfg(target_os = "macos")]
                {
                    let version = std::process::Command::new("/usr/bin/sw_vers").arg("-productVersion").output().map_err(|e| e.to_string())?;
                    let major = String::from_utf8_lossy(&version.stdout).split('.').next().and_then(|v| v.parse::<u32>().ok()).unwrap_or(0);
                    if major < 14 { return Err("Isolated browser sessions require macOS 14 or later. Use Open externally on this Mac.".into()); }
                    let store = crate::vault_session::store_identifier(&crate::vault_session::session_name(&handle2));
                    let nav_app = app2.clone();
                    let nav_label = label.clone();
                    let close_app = app2.clone();
                    let close_handle = handle2.clone();
                    let window = tauri::WebviewWindowBuilder::new(&app2, &label, tauri::WebviewUrl::External(target))
                        .title(format!("Sign in to {hostname}"))
                        .inner_size(1000., 760.)
                        .data_store_identifier(store)
                        .on_navigation(|u| matches!(u.scheme(), "http" | "https"))
                        .on_new_window(move |url, _| {
                            // OAuth popups: load them in this same window instead of denying.
                            if matches!(url.scheme(), "http" | "https") {
                                if let Some(w) = nav_app.get_webview_window(&nav_label) { let _ = w.navigate(url); }
                            }
                            tauri::webview::NewWindowResponse::Deny
                        })
                        .build().map_err(|e| e.to_string())?;
                    window.on_window_event(move |event| {
                        if matches!(event, tauri::WindowEvent::Destroyed) {
                            eprintln!("{}", serde_json::json!({"event": "vault_login_window.closed", "detail": {"handle": close_handle}}));
                            if let Err(e) = close_app.emit("vault-login-window-closed", serde_json::json!({"handle": close_handle})) {
                                eprintln!("{}", serde_json::json!({"event": "vault_login_window.failed", "detail": {"handle": close_handle, "reason": format!("close event not delivered: {e}")}}));
                            }
                        }
                    });
                    Ok(true)
                }
            })();
            let _ = send.send(result);
        }).map_err(|e| e.to_string())?;
        receive.await.map_err(|e| e.to_string())?.map(|opened| (opened, origin))
    }.await;
    match result {
        Ok((opened, origin)) => {
            log(
                "vault_login_window.opened",
                serde_json::json!({"handle": handle, "origin": origin, "created": opened}),
            );
            Ok(())
        }
        Err(reason) => {
            log(
                "vault_login_window.failed",
                serde_json::json!({"handle": handle, "reason": reason}),
            );
            Err(reason)
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn accepts_only_web_navigation() {
        for value in [
            "http://localhost:3000/login",
            "https://example.com",
            "freddai-preview://localhost/abc/a.html",
        ] {
            assert!(web_url(value).is_ok());
        }
        for value in [
            "file:///etc/passwd",
            "freddai-preview://evil/abc/a.html",
            "javascript:alert(1)",
            "tauri://localhost",
            "data:text/html,x",
            "relative",
        ] {
            assert!(web_url(value).is_err());
        }
    }
}
