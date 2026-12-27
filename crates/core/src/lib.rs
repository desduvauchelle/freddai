// Crate-local `eprintln!`/`eprint!` that shadow std's. std's versions panic when stderr cannot be
// written (e.g. ENOSPC on a full disk, with stderr redirected to native.log), which aborts the app.
// Logging must never take the process down, so write errors are dropped. Defined at the
// top of lib.rs and main.rs (not via include!, which makes them ambiguous with the prelude), before any `mod`, so every module sees these instead of the prelude's.
#[allow(unused_macros)]
macro_rules! eprintln {
    () => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stderr());
    }};
    ($($arg:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::writeln!(::std::io::stderr(), $($arg)*);
    }};
}

#[allow(unused_macros)]
macro_rules! eprint {
    ($($arg:tt)*) => {{
        use ::std::io::Write as _;
        let _ = ::std::write!(::std::io::stderr(), $($arg)*);
    }};
}

#[cfg(test)]
mod stderr_macro_tests {
    #[test]
    fn eprint_macros_compile_with_any_arguments() {
        eprintln!();
        eprintln!("plain");
        eprintln!("{} and {}", 1, "two");
        let named = 3;
        eprintln!("inline {named}");
        eprint!("no newline {}", 4);
    }
}

pub mod background_tasks;
pub mod carried_request;
pub mod chief_hold_release;
mod claude_stream;
mod process_health;
mod auth_diagnostics;
pub mod protocol;
mod reasoning;
pub mod runtime;
mod turn_gate;

pub mod login;

pub mod usage;

pub mod attachments;
pub mod host;
pub mod schedules;
pub mod worktrees;

pub mod acp;

pub mod watchdog;

pub mod models;

pub mod conversation_usage;

pub mod commit_message;
pub mod day_summary;
pub mod send_dispatch;
mod thread_title;

pub mod call_debug;
mod call_wire;
#[cfg(target_os = "macos")]
pub mod recording_retention;
pub mod call_focus;
mod call_window;
pub mod timing;
pub mod vanity_stats;

pub mod commands;

pub mod agent_config;
pub mod mcp_auth;
pub mod shared_instructions;

pub mod skills;

pub mod import;
mod private_thread;

mod agent_mcp;
pub mod commander;
pub mod commander_autonomy;
pub mod token_maxing;
pub mod commander_profile;
pub mod report_back;
mod start_guard;
mod computer_use;
pub mod mcp;
pub mod preview_grants;
pub mod preview_supervisor;
pub mod preview_verify;
pub mod project_move;
pub mod project_server;

pub mod google;
pub mod platform;
#[cfg(windows)]
pub mod windows_process;

pub mod generated_files;

pub mod message_media;
pub mod message_text;
pub mod notice_text;
pub mod workspace_store;

pub mod desktop_snapshot;
pub mod thread_reply;

pub mod model_levels;
pub mod task_account;
pub mod task_agents;
pub mod routing;

mod agent_handoff;
mod chief_context;
#[cfg(test)]
mod chief_reply_check;

pub mod apple_calendar;
pub mod apple_mail;
pub mod board_data;
pub mod boards;
pub mod browser_bridge;
pub mod connected_apps;
pub mod connectors;
pub mod crm;
pub mod execution;
pub mod known_secrets;
pub mod mail_tools;
pub mod mcp_boards;
pub mod mcp_crm;
pub mod mcp_preview;
pub mod mcp_permissions;
pub mod whatsapp_groups;
pub mod openrouter;
pub mod operations;
pub mod procedures;
pub mod provider_capabilities;
pub mod recall;
pub mod redact;
#[cfg(test)]
mod scenarios;
pub mod scout_auto;
pub mod scout_classify;
pub mod scout_feed;
pub mod scout_form_draft;
pub mod scout_import;
pub mod scout_log;
pub mod scout_mail;
pub mod scout_mail_host;
pub mod scout_match;
pub mod scout_migrate;
pub mod scout_notes;
pub mod scout_safeguard;
pub mod scout_skill_files;
pub mod vault;
pub mod voice_dictionary;
#[cfg(target_os = "macos")]
pub mod whatsapp;
