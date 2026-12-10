//! Manual probe: `cargo run -p freddai-core --example skills_sync -- <provider> <account_home>`.
//! Projects the shared skills for one provider and prints the notes. Uses the real home and
//! Freddai root: only point it at throwaway homes when testing.
use std::path::PathBuf;

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let [provider, account_home] = args.as_slice() else {
        eprintln!("usage: skills_sync <provider> <account_home>");
        std::process::exit(2);
    };
    let Some(home) = freddai_core::platform::home_dir() else {
        eprintln!("cannot locate the home directory");
        std::process::exit(1);
    };
    let root = std::env::var_os("FREDDAI_ROOT")
        .map(PathBuf::from)
        .unwrap_or_else(|| home.join("freddai-root-unset"));
    match freddai_core::skills::sync_for_provider(
        &root,
        &home,
        provider,
        &PathBuf::from(account_home),
    ) {
        Ok(notes) if notes.is_empty() => println!("in sync (no notes)"),
        Ok(notes) => notes.iter().for_each(|n| println!("{n}")),
        Err(e) => {
            eprintln!("{e}");
            std::process::exit(1);
        }
    }
}
