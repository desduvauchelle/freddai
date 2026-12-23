//! Manual check: `cargo run -p freddai-core --example shared_instructions_sync -- <provider> <account_home>`
//! Syncs ~/.claude/CLAUDE.md into the provider's instruction file using the REAL home. Use a scratch
//! account_home when trying it.
fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [provider, account_home] = args.as_slice() else {
        eprintln!("usage: shared_instructions_sync <provider> <account_home>");
        std::process::exit(2);
    };
    let user_home = freddai_core::platform::home_dir().expect("no home directory");
    let root = std::env::var_os("FREDDAI_ROOT")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|| user_home.join("Library/Application Support/com.freddai.desktop"));
    let backups = root.join("agent-config-backups");
    match freddai_core::shared_instructions::sync(
        provider,
        std::path::Path::new(account_home),
        &user_home,
        &backups,
    ) {
        Ok(list) if list.is_empty() => println!("no target for provider {provider}"),
        Ok(list) => {
            for s in list {
                println!("{} changed={} repaired={}", s.path.display(), s.changed, s.repaired)
            }
        }
        Err(e) => {
            eprintln!("error: {e}");
            std::process::exit(1)
        }
    }
}
