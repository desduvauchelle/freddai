//! Standalone windows that show one board and nothing else (`index.html?board=<id>`).
use sha2::{Digest, Sha256};

/// Host params for the board list used to look a title up: archived boards included, no HTML loaded.
pub(crate) fn list_params() -> serde_json::Value {
    serde_json::json!({"includeArchived": true})
}

/// The window title for `board` from a `boards_list` reply, or a loud error when it is missing.
pub(crate) fn title_in(list: &serde_json::Value, board: &str) -> Result<String, String> {
    let found = list["boards"]
        .as_array()
        .and_then(|boards| boards.iter().find(|b| b["id"].as_str() == Some(board)))
        .ok_or("Board no longer exists")?;
    Ok(found["title"].as_str().unwrap_or("Board").to_owned())
}

/// Hashing gives arbitrary host IDs a stable, valid Tauri window label.
pub(crate) fn label_for(board: &str) -> String {
    format!("board-{:x}", Sha256::digest(board.as_bytes()))
}

pub(crate) fn window_config(
    mut config: tauri::utils::config::WindowConfig,
    board: &str,
    title: &str,
) -> Result<tauri::utils::config::WindowConfig, String> {
    config.label = label_for(board);
    config.title = format!("{title} — Freddai");
    config.width = 520.;
    config.height = 760.;
    // A dashboard can sit in a narrow strip beside other work; the main window's 640 minimum would forbid that.
    config.min_width = Some(320.);
    config.min_height = Some(320.);
    config.resizable = true;
    config.visible = true;
    let mut url = tauri::Url::parse("http://localhost/index.html").map_err(|e| e.to_string())?;
    url.query_pairs_mut().append_pair("board", board);
    config.url =
        tauri::WebviewUrl::App(format!("index.html?{}", url.query().unwrap_or_default()).into());
    Ok(config)
}

/// Opens the board's window, or focuses it when it already exists.
pub(crate) async fn open(
    app: tauri::AppHandle,
    base: tauri::utils::config::WindowConfig,
    board: String,
    title: &str,
) -> Result<(), String> {
    let config = window_config(base, &board, title)?;
    let (send, receive) = tokio::sync::oneshot::channel();
    let window_app = app.clone();
    // WebKit configuration and window creation must run on the main thread, including the
    // existing-window lookup/focus so simultaneous opens cannot race to create one label.
    app.run_on_main_thread(move || {
        let _ = send.send(crate::app_windows::open_config_on_main_thread(
            window_app, config,
        ));
    })
    .map_err(|e| format!("Could not schedule board window: {e}"))?;
    receive
        .await
        .map_err(|e| format!("Board window creation interrupted: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn title_in_finds_board_or_fails_loudly() {
        let list = json!({"boards": [{"id": "a", "title": "Pipeline"}, {"id": "b"}]});
        assert_eq!(title_in(&list, "a").unwrap(), "Pipeline");
        assert_eq!(title_in(&list, "b").unwrap(), "Board");
        assert_eq!(title_in(&list, "c").unwrap_err(), "Board no longer exists");
        assert_eq!(
            title_in(&json!({}), "a").unwrap_err(),
            "Board no longer exists"
        );
    }

    #[test]
    fn label_is_stable_valid_and_distinct_from_thread_labels() {
        let label = label_for("id / ?&=# café");
        assert_eq!(label, label_for("id / ?&=# café"));
        assert_ne!(label, label_for("other"));
        assert!(label.starts_with("board-"));
        assert!(label.chars().all(|c| c.is_ascii_alphanumeric() || c == '-'));
        assert_ne!(label, crate::thread_windows::label_for("id / ?&=# café"));
    }

    #[test]
    fn config_routes_exact_id_with_dashboard_size() {
        let mut base = tauri::utils::config::WindowConfig::default();
        base.visible = false;
        base.min_width = Some(640.);
        let id = "board / ?&=# café";
        let config = window_config(base, id, "Pipeline").unwrap();
        assert_eq!(config.label, label_for(id));
        assert_eq!(config.title, "Pipeline — Freddai");
        assert!(config.visible && config.resizable);
        assert_eq!((config.width, config.height), (520., 760.));
        assert_eq!(config.min_width, Some(320.));
        let tauri::WebviewUrl::App(path) = config.url else {
            panic!("Expected bundled app URL")
        };
        let url = tauri::Url::parse(&format!("http://localhost/{}", path.display())).unwrap();
        assert_eq!(url.path(), "/index.html");
        assert_eq!(
            url.query_pairs().collect::<Vec<_>>(),
            vec![("board".into(), id.into())]
        );
    }
}
