//! Storage dry run on a COPY of the workspace (never the live app-data directory).
//!
//! `cargo run --release -p freddai-core --example storage_dry_run -- legacy <dir>`: the previous load
//! path (parse all of `workspace.json` into memory); prints time and memory.
//! `... -- open <dir>`: this build's start (import `workspace.json` or migrate a v1 `workspace.db`
//! to v2, then load thread rows only); prints time, memory, sizes and the time to open the
//! largest thread.
use rusqlite::Connection;
use std::{path::PathBuf, time::Instant};

fn peak_rss_mb() -> f64 {
    let mut usage: libc::rusage = unsafe { std::mem::zeroed() };
    unsafe { libc::getrusage(libc::RUSAGE_SELF, &mut usage) };
    // macOS reports bytes, Linux kilobytes.
    if cfg!(target_os = "macos") {
        usage.ru_maxrss as f64 / 1048576.0
    } else {
        usage.ru_maxrss as f64 / 1024.0
    }
}
fn current_rss_mb() -> f64 {
    let out = std::process::Command::new("ps")
        .args(["-o", "rss=", "-p", &std::process::id().to_string()])
        .output()
        .unwrap();
    String::from_utf8_lossy(&out.stdout)
        .trim()
        .parse::<f64>()
        .unwrap_or(0.0)
        / 1024.0
}

fn main() {
    let args: Vec<String> = std::env::args().collect();
    let (mode, dir) = (args[1].as_str(), PathBuf::from(&args[2]));
    assert!(
        !dir.to_string_lossy().contains("com.freddai.desktop"),
        "never run on the live app-data dir"
    );
    match mode {
        "legacy" => {
            let started = Instant::now();
            let bytes = std::fs::read(dir.join("workspace.json")).unwrap();
            let db: freddai_core::runtime::Database = serde_json::from_slice(&bytes).unwrap();
            drop(bytes);
            let messages: usize = db.sessions.iter().map(|s| s.messages.len()).sum();
            println!(
                "LEGACY load_ms={} threads={} messages={messages} rss_after_load_mb={:.0} peak_rss_mb={:.0}",
                started.elapsed().as_millis(), db.sessions.len(), current_rss_mb(), peak_rss_mb()
            );
        }
        "open" => {
            let started = Instant::now();
            let rt = freddai_core::runtime::Runtime::open(dir.clone()).unwrap();
            let open_ms = started.elapsed().as_millis();
            let rss_after_start = current_rss_mb();
            let conn = Connection::open_with_flags(
                dir.join("workspace.db"),
                rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY,
            )
            .unwrap();
            let q = |sql: &str| conn.query_row(sql, [], |r| r.get::<_, i64>(0)).unwrap();
            let (threads, messages, outputs) = (
                q("SELECT COUNT(*) FROM sessions"),
                q("SELECT COUNT(*) FROM messages"),
                q("SELECT COUNT(*) FROM tool_outputs"),
            );
            let row_bytes = q("SELECT COALESCE(SUM(length(body)),0) FROM messages");
            let preview_rows = q("SELECT COALESCE(SUM(length(body)),0) FROM messages WHERE json_extract(body,'$.full') IS NOT NULL");
            let stored = q("SELECT COALESCE(SUM(length(body)),0) FROM tool_outputs");
            let original = q("SELECT COALESCE(SUM(bytes),0) FROM tool_outputs");
            let largest: String = conn
                .query_row("SELECT session_id FROM messages GROUP BY session_id ORDER BY SUM(length(body)) DESC LIMIT 1", [], |r| r.get(0))
                .unwrap();
            // The largest thread in the old format (where tool output was inline).
            let started = Instant::now();
            let loaded = rt.thread_messages(&largest).map(|m| m.len()).unwrap_or(0);
            let open_largest_ms = started.elapsed().as_millis();
            let started = Instant::now();
            let (snap, ..) = rt.snapshot_for_desktop(0, None, &[largest.clone()], None);
            let snapshot_ms = started.elapsed().as_millis();
            rt.flush().unwrap();
            println!(
                "OPEN start_ms={open_ms} rss_after_start_mb={rss_after_start:.0} peak_rss_mb={:.0} threads={threads} messages={messages} \
                 tool_outputs={outputs} db_file_bytes={} message_row_bytes={row_bytes} preview_row_bytes={preview_rows} \
                 stored_compressed_bytes={stored} stored_original_bytes={original} largest_thread={largest} largest_messages={loaded} \
                 open_largest_ms={open_largest_ms} desktop_snapshot_ms={snapshot_ms} desktop_snapshot_bytes={} rss_after_open_mb={:.0}",
                peak_rss_mb(),
                std::fs::metadata(dir.join("workspace.db")).unwrap().len(),
                snap.to_string().len(),
                current_rss_mb()
            );
        }
        other => panic!("unknown mode {other}"),
    }
}
