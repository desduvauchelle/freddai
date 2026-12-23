//! Only the signed desktop UI can start this operation. Pixels go directly to the
//! local worker host over its owner-only socket, never through a webview.
use crate::desktop::Host;
use base64::Engine;
use serde_json::json;
use std::sync::Mutex;

extern "C" {
    fn call_window_indicator(enabled: i32);
    fn confirm_call_window() -> i32;
    fn capture_call_window(
        onset: f64,
        output: *mut u8,
        length: *mut usize,
        app: *mut u8,
        app_cap: usize,
        name: *mut u8,
        name_cap: usize,
    ) -> i32;
}

static GRANT: Mutex<Option<(String, String)>> = Mutex::new(None);

const SUPPORTED: &str = "Freddai, TextEdit, Preview, Finder, Keynote, Pages, Numbers, VS Code, Xcode";

/// Code -> (log reason name, user message). Pure so every code stays tested. Codes match call_window.m.
fn describe(code: i32, app_name: &str) -> (&'static str, String) {
    let fixed = |name, text: &str| (name, text.to_owned());
    match code {
        1 => fixed("screen_recording_denied", "Allow Freddai in System Settings → Privacy & Security → Screen & System Audio Recording. Restart after the call if prompted."),
        2 => fixed("accessibility_denied", "Allow Freddai in System Settings → Privacy & Security → Accessibility to check for protected fields."),
        3 => fixed("macos_too_old", "Window sharing requires macOS 14 or newer."),
        5 => fixed("skipped_unspecified", "Skipped a protected, excluded or unidentified window."),
        6 => fixed("changed_or_late", "Skipped a changed window or late capture."),
        10 => fixed("session_unavailable", "Skipped: the screen is locked or asleep."),
        11 => fixed("secure_input", "Skipped: secure keyboard entry is on (a password field or Terminal's Secure Keyboard Entry)."),
        12 => fixed("no_active_app", "Skipped: no active app in front."),
        13 => {
            let app = if app_name.trim().is_empty() { "This app" } else { app_name.trim() };
            ("app_not_supported", format!("Skipped: {app} is not supported for window sharing. Supported: {SUPPORTED}."))
        }
        14 => fixed("untitled_window", "Skipped: the front window has no title."),
        15 => fixed("sensitive_title", "Skipped: the window title looks sensitive."),
        16 => fixed("window_not_shareable", "Skipped: the front window is not shareable."),
        17 => fixed("focus_unknown", "Skipped: could not confirm which window has focus."),
        18 => fixed("not_standard_window", "Skipped: the front window is a panel or dialog, not a normal window."),
        19 => fixed("protected_field", "Skipped: a protected text field has focus."),
        20 => fixed("no_window", "Skipped: no window found in front."),
        _ => fixed("capture_failed", "Window capture failed. Check screen recording access."),
    }
}

fn text(buffer: &[u8]) -> String {
    let end = buffer.iter().position(|b| *b == 0).unwrap_or(buffer.len());
    String::from_utf8_lossy(&buffer[..end]).into_owned()
}

/// Logs every non-zero code as a named event. Never logs a window title or pixels.
fn check(code: i32, app: &str, name: &str) -> Result<(), String> {
    if code == 0 {
        return Ok(());
    }
    let (reason, message) = describe(code, name);
    let app = if app.is_empty() { "none" } else { app };
    eprintln!("ev=call_window.capture_skipped code={code} reason={reason} app={app}");
    Err(message)
}

#[tauri::command]
pub async fn call_window(
    window: tauri::WebviewWindow,
    h: tauri::State<'_, Host>,
    action: String,
    grant: String,
    onset: Option<i64>,
) -> Result<String, String> {
    let label = window.label().to_owned();
    if label != "main" && !label.starts_with("thread-") {
        return Err("Window sharing is limited to Mac calls.".into());
    }
    let root = h.root.clone();
    let key = (label, grant.clone());
    if action == "enable" {
        let (tx, rx) = std::sync::mpsc::channel();
        window
            .run_on_main_thread(move || {
                // SAFETY: NSAlert requires the main queue. No pointers cross this boundary.
                let _ = tx.send(unsafe { confirm_call_window() });
            })
            .map_err(|e| e.to_string())?;
        return tauri::async_runtime::spawn_blocking(move || {
            let code = rx
                .recv()
                .map_err(|_| "Window sharing confirmation failed.")?;
            if code == 4 {
                return Ok(String::new());
            }
            check(code, "", "")?;
            let mut active = GRANT.lock().unwrap();
            if active.is_some() {
                return Err("Window sharing is active in another call.".into());
            }
            window
                .run_on_main_thread(|| unsafe { call_window_indicator(1) })
                .map_err(|e| e.to_string())?;
            *active = Some(key);
            Ok(grant)
        })
        .await
        .map_err(|e| e.to_string())?;
    }
    tauri::async_runtime::spawn_blocking(move || {
        let authorized = || GRANT.lock().unwrap().as_ref() == Some(&key);
        if action == "disable" {
            {
                let mut active = GRANT.lock().unwrap();
                if active.as_ref() == Some(&key) {
                    active.take();
                    window
                        .run_on_main_thread(|| unsafe { call_window_indicator(0) })
                        .map_err(|e| e.to_string())?;
                }
            }
            freddai_core::host::call(&root, "call_window_clear", json!({"grant":grant}))?;
            return Ok(String::new());
        }
        if action != "capture" || !authorized() {
            return Err("Window sharing is off.".into());
        }
        let onset = onset.ok_or("Missing speech start.")?;
        let mut bytes = vec![0; 1_200_000];
        let mut len = 0;
        let (mut app, mut name) = ([0u8; 256], [0u8; 256]);
        // SAFETY: capture_call_window writes at most 1,200,000 bytes and NUL-terminates both text buffers within their caps.
        let code = unsafe {
            capture_call_window(
                onset as f64 / 1000.,
                bytes.as_mut_ptr(),
                &mut len,
                app.as_mut_ptr(),
                app.len(),
                name.as_mut_ptr(),
                name.len(),
            )
        };
        let (app, name) = (text(&app), text(&name));
        check(code, &app, &name)?;
        eprintln!(
            "ev=call_window.captured bytes={len} app={}",
            if app.is_empty() { "none" } else { &app }
        );
        if !authorized() {
            return Err("Window sharing stopped.".into());
        }
        let data = base64::engine::general_purpose::STANDARD.encode(&bytes[..len]);
        let token = freddai_core::host::call(
            &root,
            "call_window_stage",
            json!({"grant":grant,"onset":onset,"data":data}),
        )
        .map_err(|_| {
            "Couldn't deliver the window to the local host. Check for a pending host update."
        })?;
        token
            .as_str()
            .map(str::to_owned)
            .ok_or("Window delivery failed.".into())
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn every_skip_code_has_a_distinct_name_and_message() {
        let mut names = std::collections::HashSet::new();
        let mut messages = std::collections::HashSet::new();
        for code in 10..=20 {
            let (name, message) = describe(code, "Safari");
            assert!(!name.is_empty() && !message.is_empty(), "code {code}");
            assert!(names.insert(name), "duplicate name {name}");
            assert!(messages.insert(message.clone()), "duplicate message {message}");
            assert!(!message.contains('\u{2014}'), "no em-dash in {message}");
        }
    }

    #[test]
    fn unsupported_app_message_names_the_app() {
        let (name, message) = describe(13, "Google Chrome");
        assert_eq!(name, "app_not_supported");
        assert!(message.contains("Google Chrome") && message.contains("TextEdit"));
        assert!(describe(13, " ").1.starts_with("Skipped: This app"));
    }

    #[test]
    fn unknown_code_falls_back() {
        assert_eq!(describe(99, "").0, "capture_failed");
        assert_eq!(describe(7, "").0, "capture_failed");
        assert_eq!(describe(5, "").0, "skipped_unspecified");
    }

    #[test]
    fn check_passes_zero_and_rejects_others() {
        assert!(check(0, "", "").is_ok());
        assert!(check(15, "com.apple.TextEdit", "TextEdit").unwrap_err().contains("sensitive"));
    }

    #[test]
    fn text_stops_at_nul() {
        assert_eq!(text(b"com.apple.x\0junk"), "com.apple.x");
        assert_eq!(text(b""), "");
    }
}
