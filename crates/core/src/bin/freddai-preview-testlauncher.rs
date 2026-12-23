//! Test helper: `freddai-preview-testlauncher <root> <port> <cwd> <command>` starts a managed preview
//! through `preview_grants::start_command` and exits, to prove the server outlives its launcher.
fn main() {
    let a: Vec<String> = std::env::args().skip(1).collect();
    let [root, port, cwd, command] = a.as_slice() else {
        eprintln!("usage: <root> <port> <cwd> <command>");
        std::process::exit(2)
    };
    let port: u16 = port.parse().expect("port");
    let state = freddai_core::preview_grants::start_command(
        std::path::Path::new(root),
        port,
        command,
        std::path::Path::new(cwd),
        std::time::Duration::from_secs(20),
    );
    println!("{state:?}");
    std::process::exit(
        if state == freddai_core::preview_grants::ServerState::Listening {
            0
        } else {
            1
        },
    )
}
