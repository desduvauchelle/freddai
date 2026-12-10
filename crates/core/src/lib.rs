pub mod background_tasks;
pub mod carried_request;
mod claude_stream;
mod process_health;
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
mod proactive_review;
mod thread_title;

pub mod timing;
pub mod vanity_stats;

pub mod commands;

pub mod agent_config;
pub mod shared_instructions;

pub mod skills;

pub mod import;

mod agent_mcp;
pub mod commander;
pub mod commander_autonomy;
pub mod commander_profile;
mod computer_use;
pub mod mcp;
pub mod preview_grants;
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

pub mod model_levels;
pub mod task_agents;

mod agent_handoff;

pub mod apple_calendar;
pub mod apple_mail;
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
