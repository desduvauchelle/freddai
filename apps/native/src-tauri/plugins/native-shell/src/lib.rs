#![cfg(any(target_os = "ios", target_os = "android"))]
//! Native mobile navigation and composer around the shared Tauri WebView.
use serde::{Deserialize, Serialize};
use tauri::{
    ipc::Channel,
    plugin::{Builder, PluginHandle, TauriPlugin},
    AppHandle, Manager, Runtime,
};

#[cfg(target_os = "ios")]
tauri::ios_plugin_binding!(init_plugin_native_shell);

pub struct NativeShell<R: Runtime>(PluginHandle<R>);

#[derive(Serialize)]
struct RegisterListener {
    event: String,
    handler: Channel<serde_json::Value>,
}
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RemoveListener {
    event: String,
    channel_id: u32,
}
#[derive(Serialize, Deserialize)]
struct Empty {}

#[tauri::command]
async fn ping<R: Runtime>(app: AppHandle<R>) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("ping", Empty {})
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn set_mode<R: Runtime>(
    app: AppHandle<R>,
    mode: String,
    force_light: Option<bool>,
    title: Option<String>,
    placeholder: Option<String>,
    thread_sheet: Option<bool>,
    thread_sheet_depth: Option<usize>,
    thread_sheet_key: Option<String>,
    back: Option<bool>,
    call: Option<serde_json::Value>,
    composer_hidden: Option<bool>,
    draft_key: Option<String>,
    draft_text: Option<String>,
) -> Result<(), String> {
    app.state::<NativeShell<R>>().0
        .run_mobile_plugin("setMode", serde_json::json!({"mode": mode, "forceLight": force_light.unwrap_or(false), "title": title, "placeholder": placeholder, "threadSheet": thread_sheet.unwrap_or(false), "threadSheetDepth": thread_sheet_depth, "threadSheetKey": thread_sheet_key, "back": back.unwrap_or(false), "call": call, "composerHidden": composer_hidden.unwrap_or(false), "draftKey": draft_key, "draftText": draft_text}))
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn set_connection<R: Runtime>(
    app: AppHandle<R>,
    state: String,
    message: Option<String>,
    detail: Option<String>,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "setConnection",
            serde_json::json!({"state": state, "message": message, "detail": detail}),
        )
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn set_dashboard<R: Runtime>(
    app: AppHandle<R>,
    model: serde_json::Value,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("setDashboard", serde_json::json!({"model": model}))
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn set_thread_meta<R: Runtime>(
    app: AppHandle<R>,
    meta: serde_json::Value,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("setThreadMeta", serde_json::json!({"meta": meta}))
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn set_composer_text<R: Runtime>(
    app: AppHandle<R>,
    text: String,
    files: Option<serde_json::Value>,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "setComposerText",
            serde_json::json!({"text": text, "files": files}),
        )
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn call_control<R: Runtime>(
    app: AppHandle<R>,
    action: String,
    text: Option<String>,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "callControl",
            serde_json::json!({"action": action, "text": text}),
        )
        .map_err(|e| e.to_string())
}
/// Light haptic tick for web interactions (approval Yes/No, card expand). `kind`: "selection" (default), "light", "success", "warning", "error".
#[tauri::command]
async fn haptic<R: Runtime>(app: AppHandle<R>, kind: Option<String>) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("haptic", serde_json::json!({"kind": kind}))
        .map_err(|e| e.to_string())
}
/// Voice dictation UI: `enabled` shows the mic button, `state` is "idle" or "transcribing".
#[tauri::command]
async fn set_voice<R: Runtime>(
    app: AppHandle<R>,
    enabled: bool,
    state: Option<String>,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "setVoice",
            serde_json::json!({"enabled": enabled, "state": state}),
        )
        .map_err(|e| e.to_string())
}
/// Appends dictated text to whatever is currently in the native composer; `submit` then sends it exactly like tapping Send.
#[tauri::command]
async fn append_composer_text<R: Runtime>(
    app: AppHandle<R>,
    text: String,
    submit: Option<bool>,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "appendComposerText",
            serde_json::json!({"text": text, "submit": submit.unwrap_or(false)}),
        )
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn discard_files<R: Runtime>(app: AppHandle<R>, paths: Vec<String>) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("discardFiles", serde_json::json!({"paths": paths}))
        .map_err(|e| e.to_string())
}
/// Native action sheet; resolves `{picked, id}` once the user chooses or dismisses it.
#[tauri::command]
async fn pick_option<R: Runtime>(
    app: AppHandle<R>,
    title: String,
    options: serde_json::Value,
    selected: Option<String>,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "pickOption",
            serde_json::json!({"title": title, "options": options, "selected": selected}),
        )
        .map_err(|e| e.to_string())
}
/// Native full-screen image viewer over the whole app; resolves `{}` only once the viewer is dismissed.
/// Action taps arrive as the `imageViewerAction` event with `{id}`.
#[tauri::command]
async fn present_image<R: Runtime>(
    app: AppHandle<R>,
    src: String,
    title: String,
    caption: Option<String>,
    actions: serde_json::Value,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "presentImage",
            serde_json::json!({"src": src, "title": title, "caption": caption, "actions": actions}),
        )
        .map_err(|e| e.to_string())
}
/// Native full-screen PDF viewer (PDFKit); resolves `{}` once dismissed. `data_base64` is the whole file.
#[tauri::command]
async fn present_pdf<R: Runtime>(
    app: AppHandle<R>,
    name: String,
    data_base64: String,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "presentPdf",
            serde_json::json!({"name": name, "dataBase64": data_base64}),
        )
        .map_err(|e| e.to_string())
}
/// Updates the one-line status under the actions of the open image viewer (no-op when none is open).
#[tauri::command]
async fn image_viewer_status<R: Runtime>(
    app: AppHandle<R>,
    message: String,
    error: bool,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "imageViewerStatus",
            serde_json::json!({"message": message, "error": error}),
        )
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn show_and_tell_recording_available<R: Runtime>(
    app: AppHandle<R>,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("showAndTellRecordingAvailable", Empty {})
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn start_show_and_tell_recording<R: Runtime>(
    app: AppHandle<R>,
    microphone: Option<bool>,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "startShowAndTellRecording",
            serde_json::json!({"microphone": microphone.unwrap_or(false)}),
        )
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn stop_show_and_tell_recording<R: Runtime>(
    app: AppHandle<R>,
    preview: Option<String>,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("stopShowAndTellRecording", serde_json::json!({"preview": preview}))
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn cancel_show_and_tell_recording<R: Runtime>(app: AppHandle<R>) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("cancelShowAndTellRecording", Empty {})
        .map_err(|e| e.to_string())
}
/// Photos video picker; resolves `{picked, video?}`.
#[tauri::command]
async fn pick_show_and_tell_video<R: Runtime>(
    app: AppHandle<R>,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("pickShowAndTellVideo", Empty {})
        .map_err(|e| e.to_string())
}
/// Requests notification permission and registers with APNs; resolves `{granted}`. The token arrives as the `pushToken` event.
#[tauri::command]
async fn register_for_push<R: Runtime>(app: AppHandle<R>) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("registerForPush", Empty {})
        .map_err(|e| e.to_string())
}
/// Reconciles the CloudKit query subscriptions for the given pair ids (docs/cloudkit-push.md); resolves
/// `{state, detail?, subscribed?, created?, deleted?}`. `cloudKitNotEnabled` when the build lacks the iCloud entitlement.
#[tauri::command]
async fn reconcile_cloud_push<R: Runtime>(
    app: AppHandle<R>,
    pairs: Vec<String>,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("reconcileCloudPush", serde_json::json!({"pairs": pairs}))
        .map_err(|e| e.to_string())
}
/// Resolves `{thread}` from a notification tapped before the WebView attached its listeners, and clears it.
#[tauri::command]
async fn consume_pending_notification<R: Runtime>(
    app: AppHandle<R>,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("consumePendingNotification", Empty {})
        .map_err(|e| e.to_string())
}
/// Lifts the WebView into a full-screen native overlay above every native presentation (so web sheets/dialogs are not clipped
/// by the thread sheet, nav bar or composer) and puts it back on `open: false`. Idempotent; resolves `{}` once laid out.
/// `sheet` hosts it in a real iOS sheet instead (WebSheetViewController.swift); `locked` keeps a swipe from closing that sheet.
#[tauri::command]
async fn set_web_overlay<R: Runtime>(
    app: AppHandle<R>,
    open: bool,
    sheet: Option<bool>,
    locked: Option<bool>,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin(
            "setWebOverlay",
            serde_json::json!({"open": open, "sheet": sheet.unwrap_or(false), "locked": locked.unwrap_or(false)}),
        )
        .map_err(|e| e.to_string())
}
/// Writes the Boards widget snapshot (a JSON string) into the App Group container and reloads the widget timelines when the
/// content changed; resolves `{changed}`. iOS only: other platforms never call it (the Android shell answers `{changed: false}`).
#[tauri::command]
async fn set_widget_boards<R: Runtime>(
    app: AppHandle<R>,
    json: String,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("setWidgetBoards", serde_json::json!({"json": json}))
        .map_err(|e| e.to_string())
}
/// Tells the native shell which thread a live Master Chief call is on (`None` when it ended) so iOS shows no foreground banner or sound for that thread's pushes.
#[tauri::command]
async fn set_call_presence<R: Runtime>(
    app: AppHandle<R>,
    thread_id: Option<String>,
) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("setCallPresence", serde_json::json!({"threadId": thread_id}))
        .map_err(|e| e.to_string())
}
/// Removes the Boards widget snapshot (re-pair, sign-out, boards unavailable) and reloads the widget timelines.
#[tauri::command]
async fn clear_widget_boards<R: Runtime>(app: AppHandle<R>) -> Result<serde_json::Value, String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("clearWidgetBoards", Empty {})
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn register_listener<R: Runtime>(
    app: AppHandle<R>,
    event: String,
    handler: Channel<serde_json::Value>,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("registerListener", RegisterListener { event, handler })
        .map_err(|e| e.to_string())
}
#[tauri::command]
async fn remove_listener<R: Runtime>(
    app: AppHandle<R>,
    event: String,
    channel_id: u32,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("removeListener", RemoveListener { event, channel_id })
        .map_err(|e| e.to_string())
}

pub fn init<R: Runtime>() -> TauriPlugin<R> {
    Builder::new("native-shell")
        .invoke_handler(tauri::generate_handler![
            call_control,
            ping,
            set_mode,
            set_connection,
            set_composer_text,
            discard_files,
            pick_option,
            present_image,
            present_pdf,
            image_viewer_status,
            set_dashboard,
            set_thread_meta,
            set_voice,
            append_composer_text,
            register_listener,
            remove_listener,
            show_and_tell_recording_available,
            start_show_and_tell_recording,
            stop_show_and_tell_recording,
            cancel_show_and_tell_recording,
            pick_show_and_tell_video,
            register_for_push,
            reconcile_cloud_push,
            consume_pending_notification,
            set_web_overlay,
            set_widget_boards,
            clear_widget_boards,
            set_call_presence,
            haptic
        ])
        .setup(|app, api| {
            #[cfg(target_os = "ios")]
            {
                let handle = api.register_ios_plugin(init_plugin_native_shell)?;
                app.manage(NativeShell(handle));
            }
            #[cfg(target_os = "android")]
            {
                let handle =
                    api.register_android_plugin("com.freddai.shell", "NativeShellPlugin")?;
                app.manage(NativeShell(handle));
            }
            Ok(())
        })
        .build()
}

/// Rust-only preview presentation bridge (not exposed to the WebView, so no permission entries).
/// Presents a full-screen native web view on `url`; resolves once it is on screen.
pub fn present_preview<R: Runtime>(
    app: &AppHandle<R>,
    url: &str,
    title: &str,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "presentPreview",
            serde_json::json!({"url": url, "title": title}),
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
}
/// Shows or updates the status banner of the open preview (`error` styles it as a failure).
pub fn preview_status<R: Runtime>(
    app: &AppHandle<R>,
    message: &str,
    error: bool,
) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "previewStatus",
            serde_json::json!({"message": message, "error": error}),
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
}
/// Clears the preview banner only if it still shows exactly `message` (used for transient confirmations).
pub fn preview_status_clear<R: Runtime>(app: &AppHandle<R>, message: &str) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "previewStatus",
            serde_json::json!({"message": "", "error": false, "onlyIfShowing": message}),
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
}
/// Registers `handler` for the native `previewDismissed` event (user closed the preview).
pub fn on_preview_dismissed<R: Runtime, F: Fn() + Send + Sync + 'static>(
    app: &AppHandle<R>,
    handler: F,
) -> Result<(), String> {
    let handler = Channel::<serde_json::Value>::new(move |_| {
        handler();
        Ok(())
    });
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "registerListener",
            RegisterListener {
                event: "previewDismissed".into(),
                handler,
            },
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Registers `handler` for the native `previewOpenExternal` event: the user tapped "Open in Mac's default browser"
/// in the native Preview. The payload is the page's current `path?query#fragment` (untrusted; the handler rebuilds the
/// Mac URL from the origin it requested and the Mac re-validates everything).
pub fn on_preview_open_external<R: Runtime, F: Fn(String) + Send + Sync + 'static>(
    app: &AppHandle<R>,
    handler: F,
) -> Result<(), String> {
    let handler = Channel::<serde_json::Value>::new(move |body| {
        let path = match body {
            tauri::ipc::InvokeResponseBody::Json(json) => serde_json::from_str::<serde_json::Value>(&json)
                .ok()
                .and_then(|v| v.get("path").and_then(|p| p.as_str()).map(str::to_owned)),
            _ => None,
        };
        match path {
            Some(path) => handler(path),
            None => eprintln!(
                "{}",
                serde_json::json!({"event": "preview.open_external_payload_invalid"})
            ),
        }
        Ok(())
    });
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "registerListener",
            RegisterListener {
                event: "previewOpenExternal".into(),
                handler,
            },
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Registers `handler` for the native `deepLink` event: a `freddai://` URL tapped in the native Preview web view.
/// The raw URL string is untrusted; the handler must validate it.
pub fn on_deep_link<R: Runtime, F: Fn(String) + Send + Sync + 'static>(
    app: &AppHandle<R>,
    handler: F,
) -> Result<(), String> {
    let handler = Channel::<serde_json::Value>::new(move |body| {
        match body {
            tauri::ipc::InvokeResponseBody::Json(json) => {
                match serde_json::from_str::<serde_json::Value>(&json) {
                    Ok(v) => match v.get("url").and_then(|u| u.as_str()) {
                        Some(url) => handler(url.to_owned()),
                        None => eprintln!(
                            "{}",
                            serde_json::json!({"event": "deep_link.preview_payload_invalid"})
                        ),
                    },
                    Err(_) => eprintln!(
                        "{}",
                        serde_json::json!({"event": "deep_link.preview_payload_invalid"})
                    ),
                }
            }
            _ => eprintln!(
                "{}",
                serde_json::json!({"event": "deep_link.preview_payload_invalid"})
            ),
        }
        Ok(())
    });
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin::<serde_json::Value>(
            "registerListener",
            RegisterListener {
                event: "deepLink".into(),
                handler,
            },
        )
        .map(|_| ())
        .map_err(|e| e.to_string())
}

/// Rust-only credential storage bridge. Never exposed in the WebView invoke handler.
#[cfg(target_os = "android")]
pub fn read_credential<R: Runtime>(app: &AppHandle<R>) -> Result<Option<String>, String> {
    #[derive(Deserialize)]
    struct Stored {
        value: Option<String>,
    }
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin::<Stored>("readCredential", Empty {})
        .map(|stored| stored.value)
        .map_err(|_| "Cannot read Android pairing credentials".into())
}
#[cfg(target_os = "android")]
pub fn write_credential<R: Runtime>(app: &AppHandle<R>, value: &str) -> Result<(), String> {
    app.state::<NativeShell<R>>()
        .0
        .run_mobile_plugin("writeCredential", serde_json::json!({"value": value}))
        .map_err(|_| "Cannot save Android pairing credentials".into())
}
