#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(not(target_os = "ios"))]
fn main() {
    let args: Vec<String> = std::env::args().collect();
    if args.get(1).map(String::as_str) == Some("--mcp") {
        let root = args.get(2).map(std::path::PathBuf::from).or_else(|| {
            std::env::var_os("HOME").map(|home| {
                std::path::PathBuf::from(home)
                    .join("Library/Application Support/com.freddai.desktop")
            })
        });
        let Some(root) = root else {
            eprintln!("Supply the Freddai workspace path after --mcp");
            std::process::exit(1);
        };
        let context = freddai_core::mcp::Context {
            project: args.get(3).cloned(),
            thread: args.get(4).cloned(),
        };
        if let Err(error) = freddai_core::mcp::run(&root, context) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    if args.get(1).map(String::as_str) == Some("--watch-process") {
        if let Some(group) = args.get(2).and_then(|s| s.parse::<i32>().ok()) {
            freddai_core::watchdog::watch(std::io::stdin(), group);
        }
        return;
    }
    if args.get(1).map(String::as_str) == Some("--host") {
        let root = std::path::PathBuf::from(args.get(2).expect("Missing host workspace"));
        #[cfg(target_os = "macos")]
        freddai_native_lib::start_awake_monitor(root.clone());
        let error_root = root.clone();
        if let Err(e) = freddai_core::host::serve(root) {
            eprintln!("{e}");
            // Exit code 3: workspace storage (open, migration or one-time import) failed. The host
            // never starts with empty state; the desktop app reports this distinctly.
            let storage = e.starts_with("storage.");
            if storage {
                // Hands the named `storage.*` code to the desktop (storage_upgrade::START_ERROR_FILE).
                if let Err(werr) = std::fs::write(error_root.join("storage-error.txt"), &e) {
                    eprintln!(
                        "{}",
                        serde_json::json!({"event": "storage.error_record_failed", "reason": werr.to_string()})
                    );
                }
            }
            std::process::exit(if storage { 3 } else { 1 })
        }
        return;
    }
    #[cfg(target_os = "macos")]
    if args.get(1).map(String::as_str) == Some("--companion-server") {
        let root = std::path::PathBuf::from(args.get(2).expect("Missing workspace"));
        if let Err(error) = freddai_native_lib::serve_companion(root) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        return;
    }
    #[cfg(target_os = "macos")]
    if args.get(1).map(String::as_str) == Some("--companion-relay") {
        let root = std::path::PathBuf::from(args.get(2).expect("Missing workspace"));
        let url = args
            .get(3)
            .expect("Missing relay URL (empty disables remote access)");
        if let Err(error) = freddai_native_lib::configure_companion_relay(&root, url) {
            eprintln!("{error}");
            std::process::exit(1);
        }
        println!("Companion relay configuration saved");
        return;
    }
    // Preserve startup diagnostics when Finder provides no terminal stderr.
    #[cfg(target_os = "macos")]
    if let Some(home) = std::env::var_os("HOME") {
        use std::os::fd::AsRawFd;
        use std::os::unix::fs::OpenOptionsExt;
        let dir = std::path::PathBuf::from(home).join("Library/Logs/Freddai");
        if std::fs::create_dir_all(&dir).is_ok() {
            let path = dir.join("native.log");
            if std::fs::metadata(&path).is_ok_and(|meta| meta.len() > 1024 * 1024) {
                let _ = std::fs::rename(&path, dir.join("native.previous.log"));
            }
            if let Ok(log) = std::fs::OpenOptions::new()
                .create(true)
                .append(true)
                .mode(0o600)
                .open(path)
            {
                unsafe {
                    libc::dup2(log.as_raw_fd(), libc::STDERR_FILENO);
                }
                eprintln!(
                    "Freddai startup pid={} time={:?}",
                    std::process::id(),
                    std::time::SystemTime::now()
                );
            }
        }
    }
    freddai_native_lib::run();
}

#[cfg(target_os = "ios")]
fn main() {
    freddai_native_lib::run();
}
