//! Standalone preview supervisor: `freddai-preview-supervisor <root> <port> <cwd> <command>`.
//! The app itself acts as the supervisor through `--freddai-preview-supervise`; this binary exists
//! for integration tests (`FREDDAI_PREVIEW_SUPERVISOR`) and ops use.
fn main() {
    freddai_core::preview_supervisor::main_from_args(std::env::args().skip(1).collect())
}
