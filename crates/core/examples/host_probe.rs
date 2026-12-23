//! Account-free integration harness. Each invocation uses an explicitly supplied temporary root.
fn main() {
    freddai_core::preview_supervisor::maybe_run_from_argv();
    if let Ok(exe) = std::env::current_exe() {
        freddai_core::preview_grants::set_supervisor(
            exe,
            vec![freddai_core::preview_supervisor::SUPERVISE_FLAG.to_string()],
        );
    }
    let args: Vec<String> = std::env::args().collect();
    let root = std::path::PathBuf::from(args.get(2).expect("workspace path"));
    let result = if args[1] == "--host" {
        freddai_core::host::serve(root).map(|_| serde_json::Value::Null)
    } else {
        freddai_core::host::call(&root, &args[1], serde_json::json!({}))
    };
    match result {
        Ok(value) => println!("{value}"),
        Err(error) => {
            eprintln!("{error}");
            std::process::exit(1);
        }
    }
}
