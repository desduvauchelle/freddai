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
    "reconcile_cloud_push",
    "consume_pending_notification",
    "set_web_overlay",
    "set_widget_boards",
    "clear_widget_boards",
    "set_call_presence",
    "haptic",
];

fn main() {
    // SwiftPM resolves this local package outside the plugin's watched ios/ tree.
    println!("cargo:rerun-if-changed=../../../cloud-push/Package.swift");
    println!("cargo:rerun-if-changed=../../../cloud-push/Sources");
    tauri_plugin::Builder::new(COMMANDS)
        .ios_path("ios")
        .android_path("android")
        .build();
}
