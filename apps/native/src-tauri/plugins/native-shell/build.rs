const COMMANDS: &[&str] = &[
    "call_control",
    "ping",
    "set_mode",
    "set_connection",
    "set_composer_text",
    "discard_files",
    "pick_option",
    "present_image",
    "present_pdf",
    "image_viewer_status",
    "set_threads",
    "set_dashboard",
    "set_thread_meta",
    "set_voice",
    "append_composer_text",
    "register_listener",
    "remove_listener",
    "show_and_tell_recording_available",
    "start_show_and_tell_recording",
    "stop_show_and_tell_recording",
    "cancel_show_and_tell_recording",
    "pick_show_and_tell_video",
    "register_for_push",
    "consume_pending_notification",
    "set_web_overlay",
];

fn main() {
    tauri_plugin::Builder::new(COMMANDS)
        .ios_path("ios")
        .android_path("android")
        .build();
}
