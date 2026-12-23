use sha2::{Digest, Sha256};
use tauri::Manager;

/// Host params for a summary snapshot: every visible session, no transcript loaded.
/// The full `snapshot` serializes every transcript and can exceed the host message cap.
pub(crate) fn summary_snapshot_params() -> serde_json::Value {
    serde_json::json!({"revision": 0, "hostId": null, "openThreads": []})
}

/// The window title for `session` from a snapshot reply, or a loud error when it is missing.
pub(crate) fn title_in(snapshot: &serde_json::Value, session: &str) -> Result<String, String> {
    let thread = snapshot["sessions"]
        .as_array()
        .and_then(|sessions| sessions.iter().find(|t| t["id"].as_str() == Some(session)))
        .ok_or("Thread no longer exists")?;
    Ok(thread["title"].as_str().unwrap_or("Thread").to_owned())
}

/// Hashing gives arbitrary host IDs a stable, valid Tauri window label.
pub(crate) fn label_for(session: &str) -> String {
    format!("thread-{:x}", Sha256::digest(session.as_bytes()))
}

pub(crate) fn window_config(
    mut config: tauri::utils::config::WindowConfig,
    label: String,
    session: &str,
    title: &str,
) -> Result<tauri::utils::config::WindowConfig, String> {
    config.label = label;
    config.title = format!("{title} — Freddai");
    config.width = 960.;
    config.visible = true;
    let mut url = tauri::Url::parse("http://localhost/index.html").map_err(|e| e.to_string())?;
    url.query_pairs_mut().append_pair("thread", session);
    config.url =
        tauri::WebviewUrl::App(format!("index.html?{}", url.query().unwrap_or_default()).into());
    Ok(config)
}

/// Called from the async IPC command after looking up the thread on the shared host.
pub(crate) async fn open(
    app: tauri::AppHandle,
    base: tauri::utils::config::WindowConfig,
    session: String,
    title: &str,
) -> Result<(), String> {
    let (send, receive) = tokio::sync::oneshot::channel();
    let window_app = app.clone();
    let title = title.to_owned();
    // IPC commands run on Tokio workers. WebKit configuration and window creation
    // must run on the main thread, including the existing-window lookup/focus so
    // simultaneous opens cannot race to create the same label.
    app.run_on_main_thread(move || {
        let result = open_on_main_thread(window_app, base, session, &title);
        let _ = send.send(result);
    })
    .map_err(|e| format!("Could not schedule thread window: {e}"))?;
    receive
        .await
        .map_err(|e| format!("Thread window creation interrupted: {e}"))?
}

fn open_on_main_thread(
    app: tauri::AppHandle,
    base: tauri::utils::config::WindowConfig,
    session: String,
    title: &str,
) -> Result<(), String> {
    let label = label_for(&session);
    if let Some(window) = app.get_webview_window(&label) {
        window.unminimize().map_err(|e| e.to_string())?;
        window.show().map_err(|e| e.to_string())?;
        return window.set_focus().map_err(|e| e.to_string());
    }
    let config = window_config(base, label, &session, title)?;
    let builder =
        tauri::WebviewWindowBuilder::from_config(&app, &config).map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    let builder = builder.with_webview_configuration(crate::writing_tools::configuration());
    let window = builder.build().map_err(|e| e.to_string())?;
    #[cfg(target_os = "macos")]
    crate::writing_tools::install(&window).map_err(|e| e.to_string())?;
    crate::ui_zoom::apply(&window);
    window.set_focus().map_err(|e| e.to_string())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn summary_params_load_no_transcripts() {
        let p = summary_snapshot_params();
        assert_eq!(p["revision"], 0);
        assert_eq!(p["openThreads"], json!([]));
    }

    #[test]
    fn title_in_finds_thread_or_fails_loudly() {
        let snap = json!({"sessions": [{"id": "a", "title": "Alpha"}, {"id": "b"}]});
        assert_eq!(title_in(&snap, "a").unwrap(), "Alpha");
        assert_eq!(title_in(&snap, "b").unwrap(), "Thread");
        assert_eq!(title_in(&snap, "c").unwrap_err(), "Thread no longer exists");
        assert_eq!(
            title_in(&json!({}), "a").unwrap_err(),
            "Thread no longer exists"
        );
    }
}
