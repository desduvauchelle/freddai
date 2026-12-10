/// Mobile composer commands exposed through the paired Mac transport.
pub(crate) fn validate(operation: &str) -> Result<(), String> {
    // An older iPhone/iPad app still sends the pre-rename `bug_walk_*` upload operations (served as `show_and_tell_*`).
    let renamed = operation
        .strip_prefix("bug_walk_")
        .map(|rest| format!("show_and_tell_{rest}"));
    let operation = renamed.as_deref().unwrap_or(operation);
    if is_desktop_only(operation) {
        return Err("desktop-only operation".into());
    }
    if let Some(reason) = scout_refused_reason(operation) {
        return Err(reason.into());
    }
    if !SCOUT_PHONE_OPERATIONS.contains(&operation)
        && ![
            "thread_history",
            "tool_text",
            "vscode_available",
            "open_project_vscode",
            "save_model_configuration",
            "browse_folders",
            "create_folder",
            "add_project",
            "update_project_organization",
            "update_project_email_accounts",
            "set_project_hidden",
            "set_project_pinned",
            "resume_thread",
            "move_project",
            "save_workspaces",
            "generated_file",
            "models",
            "queue",
            "upload",
            "voice",
            "transcribe",
            "vanity_stats",
            "day_summary",
            "summarize_day",
            "save_schedule",
            "schedule_action",
            "google_capability",
            "gmail_cards_capability",
            "gmail_card_message",
            "gmail_card_draft_get",
            "gmail_card_draft_save",
            "gmail_card_draft_send",
            "google_accounts",
            "google_disconnect",
            "google_triggers",
            "google_trigger_save",
            "google_trigger_delete",
            "email_followups_status",
            "voice_connection",
            "local_speech",
            "commander_settings_get",
            "commander_settings_save",
            "commander_state",
            "commander_proposals",
            "commander_proposal_respond",
            "commander_review_action",
            "commander_todos",
            "commander_todo_save",
            "commander_notes",
            "commander_note_read",
            "commander_note_write",
            "commander_note_delete",
            "manager_ensure",
            "client_log",
            "commander_activity",
            "commander_profile",
            "commander_profile_save",
            "commander_revision_restore",
            "preview_open",
            "show_and_tell_begin",
            "show_and_tell_chunk",
            "show_and_tell_finish",
            "show_and_tell_status",
            "show_and_tell_upload_status",
            "push_token",
            "vault_list",
            "vault_operations",
            "vault_handoffs",
            "vault_handoff_resolve",
            "boards_list",
            "boards_get",
            "boards_refresh",
            "boards_action",
            "pages_list",
            "pages_get",
            "pages_refresh",
            "pages_action",
        ]
        .contains(&operation)
    {
        return Err("Unknown composer operation".into());
    }
    Ok(())
}

/// Scout operations a phone may call. Names are the desktop command names; the composer `input` is the host payload
/// (the `params` object of the desktop command, never wrapped). The `scout_*_read` / `scout_file_*` file operations are answered by the
/// Mac's app process against `<root>/scout-v6/` and go through the same file allowlist as the desktop (`scout_files.rs`).
pub(crate) const SCOUT_PHONE_OPERATIONS: &[&str] = &[
    // Reads
    "scout_auto_state",
    "scout_auto_proposals",
    "scout_auto_run_status",
    "scout_feed_list",
    "scout_notes_list",
    "scout_notes_get",
    "scout_inbox_read",
    "scout_sources_read",
    "scout_file_read",
    "scout_mail_thread",
    "scout_list_archived",
    "openrouter_status",
    "openrouter_decision_models",
    "connectors_status",
    "connectors_provider",
    // Writes
    "scout_auto_respond",
    "scout_auto_issue_action",
    "scout_auto_undo",
    "scout_auto_activate",
    "scout_auto_pause",
    "scout_auto_delete_bucket",
    "scout_auto_run_item",
    "scout_sync_now",
    "scout_notes_mark_read",
    "scout_sources_write",
    "scout_file_write",
    "openrouter_check_model",
];
/// Files a phone may replace through `scout_file_write` (narrower than the desktop list: the inbox and the checks file are written by the host's sync, never by a phone).
pub(crate) const SCOUT_PHONE_WRITABLE_FILES: &[&str] = &[
    "scout-buckets.json",
    "scout-sources.json",
    "scout-source-prefs.json",
];
pub(crate) const SCOUT_UPDATE_MAC: &str = "Update Freddai on your Mac to use Scout";
/// Scout operations a phone must never run, with the readable reason shown to the user.
pub(crate) fn scout_refused_reason(operation: &str) -> Option<&'static str> {
    if operation.starts_with("scout_skill_") {
        return Some("Scout skills can only be changed in Freddai on your Mac.");
    }
    match operation {
        "scout_import_run" | "scout_import_status" => Some("Importing Scout data only runs in Freddai on your Mac."),
        "openrouter_set_key" | "connectors_set_credential" | "connectors_connect" | "connectors_disconnect" | "connectors_set_provider" =>
            Some("API keys and account sign-ins stay on your Mac. Set this up in Freddai on your Mac."),
        "scout_mail_send" | "scout_mail_draft" => Some("Writing or sending mail from Scout is not available on your phone. Use Freddai on your Mac."),
        _ => None,
    }
}
pub(crate) fn is_scout_phone_operation(operation: &str) -> bool {
    SCOUT_PHONE_OPERATIONS.contains(&operation)
}

/// Methods only the desktop process may call (vault writes and the fill worker). Companions and
/// satellites must refuse these: a phone never saves, deletes or fills website logins.
#[cfg(any(target_os = "ios", target_os = "android"))]
pub(crate) fn is_desktop_only(method: &str) -> bool {
    MOBILE_DESKTOP_ONLY.contains(&method)
}

/// Mobile builds do not link `freddai_core`; this list is pinned to the core consts by a desktop test.
#[cfg(any(target_os = "ios", target_os = "android", test))]
const MOBILE_DESKTOP_ONLY: &[&str] = &[
    "vault_save",
    "vault_delete",
    "vault_fill_next",
    "vault_fill_report",
    "browser_request_next",
    "browser_request_report",
    "crm_save_contact",
    "crm_archive_contact",
    "crm_delete_contact",
    "crm_add_activity",
    "crm_update_activity",
    "crm_delete_activity",
];

#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(crate) fn is_desktop_only(method: &str) -> bool {
    freddai_core::vault::DESKTOP_ONLY.contains(&method)
        || freddai_core::crm::DESKTOP_ONLY.contains(&method)
        || freddai_core::browser_bridge::DESKTOP_ONLY.contains(&method)
}

/// Whether the running background host answers the google_* operations. Older hosts omit the flag.
pub(crate) fn google_capability(hello: &serde_json::Value) -> serde_json::Value {
    serde_json::json!({"supported": hello["google_accounts"].as_u64().is_some_and(|v| v >= 1)})
}

/// Whether the running background host answers the gmail_card_* operations. Older hosts omit the flag.
pub(crate) fn gmail_cards_capability(hello: &serde_json::Value) -> serde_json::Value {
    serde_json::json!({"supported": hello["gmail_cards"].as_u64().is_some_and(|v| v >= 1)})
}

/// UI-gating capabilities of the host that is actually running, read from its `hello` (the host
/// can be older than this app until it restarts). `Null` when the host cannot be asked: the failure
/// is logged and the UI then offers nothing, rather than guessing. Hello is cached for a few seconds per root.
#[cfg(not(any(target_os = "ios", target_os = "android")))]
pub(crate) fn host_capabilities(root: &std::path::Path) -> serde_json::Value {
    use std::{
        collections::HashMap,
        sync::Mutex,
        time::{Duration, Instant},
    };
    static CACHE: Mutex<Option<HashMap<std::path::PathBuf, (Instant, serde_json::Value)>>> =
        Mutex::new(None);
    let cached = CACHE.lock().ok().and_then(|c| {
        c.as_ref()?
            .get(root)
            .filter(|(at, _)| at.elapsed() < Duration::from_secs(5))
            .map(|(_, hello)| hello.clone())
    });
    let hello = match cached {
        Some(hello) => hello,
        None => match freddai_core::host::call(root, "hello", serde_json::json!({})) {
            Ok(hello) => {
                if let Ok(mut cache) = CACHE.lock() {
                    cache
                        .get_or_insert_with(HashMap::new)
                        .insert(root.to_path_buf(), (Instant::now(), hello.clone()));
                }
                hello
            }
            Err(error) => {
                eprintln!(
                    "{}",
                    serde_json::json!({"event":"host_capabilities.hello_failed","error":error})
                );
                return serde_json::Value::Null;
            }
        },
    };
    capabilities_from_hello(&hello)
}
pub(crate) fn capabilities_from_hello(hello: &serde_json::Value) -> serde_json::Value {
    // `task_routing` is the host's account-list capability; a host that does not report it supports one account per category (1).
    let mut caps = serde_json::json!({"schedule_model_sequence": hello["schedule_model_sequence"] == true, "task_routing": hello["task_routing"].as_u64().unwrap_or(1)});
    // Present only when the host answers the phone's Scout operations; absent on older hosts.
    if hello["scout_phone"].as_u64().is_some_and(|v| v >= 1) {
        caps["scout"] = serde_json::json!(true);
    }
    // Present only when the host serves Boards (agent-authored HTML documents); absent on older hosts so the UI hides Boards.
    // A host from before the rename reports the same thing as `pages`.
    if hello["boards"] == true || hello["pages"] == true {
        caps["boards"] = serde_json::json!(true);
    }
    // Present only when the host stores and forwards message quotes (replies that reference an earlier message).
    if hello["quotes"] == true {
        caps["quotes"] = serde_json::json!(true);
    }
    // Present only when the host serves the `wait_change` long poll behind the desktop change push.
    if hello["wait_change"].as_u64().is_some_and(|v| v >= 1) {
        caps["wait_change"] = serde_json::json!(true);
    }
    caps
}
/// The error a Scout operation gets from a host that does not offer them yet.
pub(crate) fn require_scout_support(capabilities: &serde_json::Value) -> Result<(), String> {
    if capabilities["scout"] == true {
        Ok(())
    } else {
        Err(SCOUT_UPDATE_MAC.into())
    }
}
pub(crate) fn require_schedule_end_support(hello: &serde_json::Value) -> Result<(), String> {
    if hello["schedule_end_dates"] == true {
        return Ok(());
    }
    Err("The background host needs its update to enforce end dates. Let active work finish so it can update, then save again.".into())
}
pub(crate) fn require_schedule_run_limit_support(hello: &serde_json::Value) -> Result<(), String> {
    if hello["schedule_run_limits"] == true {
        return Ok(());
    }
    Err("The background host needs its update to enforce run limits. Let active work finish so it can update, then save again.".into())
}
pub(crate) fn require_schedule_delivery_support(hello: &serde_json::Value) -> Result<(), String> {
    if hello["schedule_delivery"] == true {
        return Ok(());
    }
    Err("The background host needs its update for routine notifications and thread reuse. Let active work finish so it can update, then save again.".into())
}
pub(crate) fn require_schedule_model_sequence_support(
    hello: &serde_json::Value,
) -> Result<(), String> {
    if hello["schedule_model_sequence"] == true {
        return Ok(());
    }
    Err("The background host needs its update for routine model sequences. Let active work finish so it can update, then save again.".into())
}
pub(crate) fn schedule_has_models(schedule: &serde_json::Value) -> bool {
    schedule["models"].as_array().is_some_and(|m| !m.is_empty())
}
pub(crate) fn schedule_needs_hello(schedule: &serde_json::Value) -> bool {
    schedule_has_models(schedule)
        || !schedule["end_date"].is_null()
        || !schedule["max_runs"].is_null()
        || schedule["new_chat"] == false
        || !schedule["notifications"].is_null()
}
pub(crate) fn require_schedule_support(
    schedule: &serde_json::Value,
    hello: &serde_json::Value,
) -> Result<(), String> {
    if !schedule["end_date"].is_null() {
        require_schedule_end_support(hello)?;
    }
    if !schedule["max_runs"].is_null() {
        require_schedule_run_limit_support(hello)?;
    }
    if schedule["new_chat"] == false || !schedule["notifications"].is_null() {
        require_schedule_delivery_support(hello)?;
    }
    if schedule_has_models(schedule) {
        require_schedule_model_sequence_support(hello)?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use serde_json::json;
    #[test]
    fn schedule_end_support_rejects_older_hosts() {
        assert!(super::require_schedule_end_support(&json!({"version":"2"})).is_err());
        assert!(super::require_schedule_end_support(&json!({"schedule_end_dates":false})).is_err());
        assert!(super::require_schedule_end_support(&json!({"schedule_end_dates":true})).is_ok());
    }
    #[test]
    fn schedule_run_limit_support_rejects_older_hosts() {
        assert!(
            super::require_schedule_run_limit_support(&json!({"schedule_end_dates":true})).is_err()
        );
        assert!(
            super::require_schedule_run_limit_support(&json!({"schedule_run_limits":true})).is_ok()
        );
    }
    #[test]
    fn schedule_delivery_support_rejects_older_hosts() {
        assert!(
            super::require_schedule_delivery_support(&json!({"schedule_run_limits":true})).is_err()
        );
        assert!(
            super::require_schedule_delivery_support(&json!({"schedule_delivery":false})).is_err()
        );
        assert!(
            super::require_schedule_delivery_support(&json!({"schedule_delivery":true})).is_ok()
        );
    }
    #[test]
    fn schedule_model_sequence_support_rejects_older_hosts() {
        let with_models = json!({"models":[{"account":"a"}]});
        assert!(super::schedule_needs_hello(&with_models));
        assert!(!super::schedule_needs_hello(&json!({"models":[]})));
        assert!(
            super::require_schedule_support(&with_models, &json!({"schedule_delivery":true}))
                .is_err()
        );
        assert!(super::require_schedule_support(
            &with_models,
            &json!({"schedule_model_sequence":false})
        )
        .is_err());
        assert!(super::require_schedule_support(
            &with_models,
            &json!({"schedule_model_sequence":true})
        )
        .is_ok());
        assert!(super::require_schedule_support(&json!({"models":[]}), &json!({})).is_ok());
    }
    #[test]
    fn host_capabilities_reflect_the_hello_flag() {
        assert_eq!(
            super::capabilities_from_hello(&json!({"schedule_model_sequence":true})),
            json!({"schedule_model_sequence":true,"task_routing":1})
        );
        assert_eq!(
            super::capabilities_from_hello(&json!({"task_routing":2})),
            json!({"schedule_model_sequence":false,"task_routing":2})
        );
        assert_eq!(
            super::capabilities_from_hello(&json!({"schedule_delivery":true})),
            json!({"schedule_model_sequence":false,"task_routing":1})
        );
        assert_eq!(
            super::capabilities_from_hello(&json!({"schedule_model_sequence":1})),
            json!({"schedule_model_sequence":false,"task_routing":1})
        );
    }
    #[test]
    fn scout_operations_are_allowed_for_phones() {
        for op in super::SCOUT_PHONE_OPERATIONS {
            assert_eq!(super::validate(op), Ok(()), "{op}");
        }
        for op in [
            "scout_auto_state",
            "scout_auto_proposals",
            "scout_auto_run_status",
            "scout_feed_list",
            "scout_notes_list",
            "scout_notes_get",
            "scout_inbox_read",
            "scout_sources_read",
            "scout_file_read",
            "scout_mail_thread",
            "scout_list_archived",
            "openrouter_status",
            "openrouter_decision_models",
            "connectors_status",
            "connectors_provider",
            "scout_auto_respond",
            "scout_auto_issue_action",
            "scout_auto_undo",
            "scout_auto_activate",
            "scout_auto_pause",
            "scout_auto_delete_bucket",
            "scout_auto_run_item",
            "scout_sync_now",
            "scout_notes_mark_read",
            "scout_sources_write",
            "scout_file_write",
            "openrouter_check_model",
        ] {
            assert_eq!(super::validate(op), Ok(()), "{op}");
            assert!(super::is_scout_phone_operation(op), "{op}");
        }
        assert_eq!(super::SCOUT_PHONE_OPERATIONS.len(), 27);
    }
    #[test]
    fn scout_secrets_oauth_skills_import_and_mail_composition_stay_on_the_mac() {
        for op in [
            "scout_skill_list",
            "scout_skill_read_text",
            "scout_skill_write_text",
            "scout_skill_upload",
            "scout_skill_replace",
            "scout_skill_delete",
            "scout_skill_mkdir",
            "scout_skill_create_from_shared",
            "scout_skill_read_bytes",
            "scout_import_run",
            "scout_import_status",
            "openrouter_set_key",
            "connectors_set_credential",
            "connectors_connect",
            "connectors_disconnect",
            "connectors_set_provider",
            "scout_mail_send",
            "scout_mail_draft",
        ] {
            let error = super::validate(op).unwrap_err();
            assert_ne!(
                error, "Unknown composer operation",
                "{op} needs a specific error"
            );
            assert!(!super::is_scout_phone_operation(op), "{op}");
        }
        assert!(super::validate("openrouter_set_key")
            .unwrap_err()
            .contains("stay on your Mac"));
        assert!(super::validate("scout_mail_send")
            .unwrap_err()
            .contains("not available on your phone"));
        assert!(super::validate("scout_skill_upload")
            .unwrap_err()
            .contains("skills"));
        // Anything else stays unknown.
        assert_eq!(
            super::validate("scout_notes_restore"),
            Err("Unknown composer operation".into())
        );
        assert_eq!(
            super::validate("scout_mail_archive"),
            Err("Unknown composer operation".into())
        );
    }
    #[test]
    fn boards_operations_reach_the_mac_and_need_the_host_flag() {
        for op in [
            "boards_list",
            "boards_get",
            "boards_refresh",
            "boards_action",
        ] {
            assert_eq!(super::validate(op), Ok(()));
        }
        // An older phone build still sends the pre-rename names; the host answers them (and logs them).
        for op in ["pages_list", "pages_get", "pages_refresh", "pages_action"] {
            assert_eq!(super::validate(op), Ok(()));
        }
        assert_eq!(
            super::validate("boards_delete_all"),
            Err("Unknown composer operation".into())
        );
        assert_eq!(
            super::capabilities_from_hello(&json!({"boards":true})),
            json!({"schedule_model_sequence":false,"task_routing":1,"boards":true})
        );
        // A host from before the rename reports `pages: true`; the app only knows `boards`.
        assert_eq!(
            super::capabilities_from_hello(&json!({"pages":true})),
            json!({"schedule_model_sequence":false,"task_routing":1,"boards":true})
        );
        assert_eq!(
            super::capabilities_from_hello(&json!({"quotes":true})),
            json!({"schedule_model_sequence":false,"task_routing":1,"quotes":true})
        );
        assert_eq!(
            super::capabilities_from_hello(&json!({"quotes":1})),
            json!({"schedule_model_sequence":false,"task_routing":1})
        );
        assert_eq!(
            super::capabilities_from_hello(&json!({"boards":1})),
            json!({"schedule_model_sequence":false,"task_routing":1})
        );
        assert_eq!(
            super::capabilities_from_hello(&json!({"version":"2"})),
            json!({"schedule_model_sequence":false,"task_routing":1})
        );
    }
    #[test]
    fn scout_needs_the_host_flag() {
        assert_eq!(
            super::capabilities_from_hello(&json!({"scout_phone":1})),
            json!({"schedule_model_sequence":false,"task_routing":1,"scout":true})
        );
        assert_eq!(
            super::capabilities_from_hello(&json!({"scout_phone":0})),
            json!({"schedule_model_sequence":false,"task_routing":1})
        );
        assert_eq!(
            super::capabilities_from_hello(&json!({"scout_phone":true})),
            json!({"schedule_model_sequence":false,"task_routing":1})
        );
        assert_eq!(
            super::require_scout_support(&super::capabilities_from_hello(&json!({"version":"2"}))),
            Err("Update Freddai on your Mac to use Scout".into())
        );
        assert_eq!(
            super::require_scout_support(&json!(null)),
            Err("Update Freddai on your Mac to use Scout".into())
        );
        assert_eq!(
            super::require_scout_support(&super::capabilities_from_hello(
                &json!({"scout_phone":1})
            )),
            Ok(())
        );
    }
    #[test]
    fn phone_approval_of_send_and_forward_proposals_is_forwarded_to_the_host() {
        // No guard sits between the phone and the host for `scout_auto_respond`: the phone shows the outgoing message first, then approves.
        assert_eq!(super::validate("scout_auto_respond"), Ok(()));
        assert!(super::is_scout_phone_operation("scout_auto_respond"));
        assert_eq!(super::scout_refused_reason("scout_auto_respond"), None);
        // The mail composition operations stay refused.
        assert!(super::scout_refused_reason("scout_mail_send").is_some());
        assert!(super::scout_refused_reason("scout_mail_draft").is_some());
    }
    #[test]
    fn gmail_cards_capability_needs_the_host_flag() {
        assert_eq!(
            super::gmail_cards_capability(&json!({"google_accounts":1})),
            json!({"supported":false})
        );
        assert_eq!(
            super::gmail_cards_capability(&json!({"gmail_cards":true})),
            json!({"supported":false})
        );
        assert_eq!(
            super::gmail_cards_capability(&json!({"gmail_cards":1})),
            json!({"supported":true})
        );
        for op in [
            "gmail_cards_capability",
            "gmail_card_message",
            "gmail_card_draft_get",
            "gmail_card_draft_save",
            "gmail_card_draft_send",
        ] {
            assert_eq!(super::validate(op), Ok(()), "{op}");
        }
    }
    #[test]
    fn google_capability_needs_the_host_flag() {
        assert_eq!(
            super::google_capability(&json!({"version":"2","schedule_delivery":true})),
            json!({"supported":false})
        );
        assert_eq!(
            super::google_capability(&json!({"google_accounts":0})),
            json!({"supported":false})
        );
        assert_eq!(
            super::google_capability(&json!({"google_accounts":true})),
            json!({"supported":false})
        );
        assert_eq!(
            super::google_capability(&json!({"google_accounts":1})),
            json!({"supported":true})
        );
    }
    #[test]
    fn summary_reads_and_explicit_generation_reach_the_mac() {
        assert_eq!(super::validate("day_summary"), Ok(()));
        assert_eq!(super::validate("summarize_day"), Ok(()));
    }
    #[test]
    fn show_and_tell_upload_operations_reach_the_mac() {
        for op in [
            "show_and_tell_begin",
            "show_and_tell_chunk",
            "show_and_tell_finish",
            "show_and_tell_status",
            "show_and_tell_upload_status",
        ] {
            assert_eq!(super::validate(op), Ok(()));
        }
        assert!(super::validate("show_and_tell_start").is_err());
        // Legacy names from an older companion app.
        for op in [
            "bug_walk_begin",
            "bug_walk_chunk",
            "bug_walk_finish",
            "bug_walk_status",
            "bug_walk_upload_status",
        ] {
            assert_eq!(super::validate(op), Ok(()));
        }
        assert!(super::validate("bug_walk_start").is_err());
    }
    #[test]
    fn local_speech_operation_reaches_the_mac() {
        assert_eq!(super::validate("local_speech"), Ok(()));
        assert!(super::validate("local_speech_x").is_err());
        assert!(super::validate("local_voice").is_err());
    }
    #[test]
    fn commander_operations_reach_the_mac() {
        for op in [
            "voice_connection",
            "commander_settings_get",
            "commander_settings_save",
            "commander_state",
            "commander_proposals",
            "commander_proposal_respond",
            "commander_review_action",
            "commander_todos",
            "commander_todo_save",
            "commander_notes",
            "commander_note_read",
            "commander_note_write",
            "commander_note_delete",
            "manager_ensure",
            "client_log",
            "commander_activity",
            "commander_profile",
            "commander_profile_save",
            "commander_revision_restore",
        ] {
            assert_eq!(super::validate(op), Ok(()));
        }
        // Memory and settings stay desktop-only.
        assert!(super::validate("commander_memory_save").is_err());
        assert!(super::validate("commander_procedure_save").is_err());
        assert!(super::validate("commander_settings_set").is_err());
    }
    #[test]
    fn google_accounts_and_triggers_reach_the_mac_but_credentials_do_not() {
        for op in [
            "google_capability",
            "google_accounts",
            "google_disconnect",
            "google_triggers",
            "google_trigger_save",
            "google_trigger_delete",
            "email_followups_status",
        ] {
            assert_eq!(super::validate(op), Ok(()));
        }
        // The OAuth redirect lands on the Mac, and the client secret never leaves it.
        for op in [
            "google_config_get",
            "google_config_set",
            "google_connect_start",
            "google_connect_status",
        ] {
            assert!(super::validate(op).is_err(), "{op} must stay Mac-only");
        }
    }
    #[test]
    fn preview_open_reaches_the_mac() {
        assert_eq!(super::validate("preview_open"), Ok(()));
    }
    #[test]
    fn vault_handoffs_and_reads_reach_the_mac_but_writes_and_fills_do_not() {
        for op in freddai_core::vault::COMPANION_ALLOWED {
            assert_eq!(super::validate(op), Ok(()), "{op}");
        }
        assert_eq!(super::validate("vault_handoff_resolve"), Ok(()));
        for op in [
            "vault_save",
            "vault_delete",
            "vault_fill_next",
            "vault_fill_report",
        ] {
            assert_eq!(
                super::validate(op),
                Err("desktop-only operation".to_string()),
                "{op}"
            );
            assert!(super::is_desktop_only(op));
        }
        for op in ["browser_request_next", "browser_request_report"] {
            assert_eq!(
                super::validate(op),
                Err("desktop-only operation".to_string()),
                "{op}"
            );
            assert!(super::is_desktop_only(op));
        }
    }
    #[test]
    fn mobile_desktop_only_list_matches_core() {
        for m in super::MOBILE_DESKTOP_ONLY {
            assert!(super::is_desktop_only(m), "{m}");
        }
        for m in freddai_core::vault::DESKTOP_ONLY
            .iter()
            .chain(freddai_core::browser_bridge::DESKTOP_ONLY.iter())
            .chain(freddai_core::crm::DESKTOP_ONLY.iter())
        {
            assert!(
                super::MOBILE_DESKTOP_ONLY.contains(m),
                "{m} missing from MOBILE_DESKTOP_ONLY"
            );
        }
    }
    #[test]
    fn rejects_unrelated_host_commands() {
        assert!(super::validate("snapshot").is_err());
        assert!(super::validate("shell").is_err());
    }
}
