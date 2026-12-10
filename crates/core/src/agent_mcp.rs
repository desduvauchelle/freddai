//! A single server list translated to each harness's session-local transport.
use crate::connectors::{McpServerSpec, McpTransport, ToolAccess};
use serde_json::{json, Value};
use std::{
    path::{Path, PathBuf},
    process::Command,
};

/// A connector transport as a list entry. Stdio keeps the bundled-server shape; HTTP carries
/// `type`, `url` and ACP-style `[{name,value}]` headers (Claude/Codex convert them below).
fn spec_entry(spec: &McpServerSpec) -> Value {
    match &spec.transport {
        McpTransport::Stdio { command, args, env } => json!({
            "name": spec.name, "command": command, "args": args,
            "env": env.iter().map(|(k, v)| json!({"name": k, "value": v})).collect::<Vec<_>>(),
        }),
        McpTransport::Http { url, headers } => json!({
            "name": spec.name, "type": "http", "url": url,
            "headers": headers.iter().map(|(k, v)| json!({"name": k, "value": v})).collect::<Vec<_>>(),
        }),
    }
}
fn is_http(server: &Value) -> bool {
    server["type"] == "http"
}
fn header_map(server: &Value) -> serde_json::Map<String, Value> {
    server["headers"]
        .as_array()
        .map(|a| a.as_slice())
        .unwrap_or(&[])
        .iter()
        .filter_map(|h| Some((h["name"].as_str()?.to_owned(), h["value"].clone())))
        .collect()
}

/// Connector servers for a launch. Errors are returned so the thread fails to start with the
/// reason; a launch never silently drops the services server.
fn connector_servers(root: &Path, restricted: bool) -> Result<Vec<Value>, String> {
    let Some(connector) = crate::connectors::active(root) else {
        return Ok(Vec::new());
    };
    if !connector.configured() {
        return Ok(Vec::new());
    }
    let fail = |error: String| {
        eprintln!(
            "{}",
            json!({"event": "connectors.mcp_unavailable", "provider": connector.id(), "error": error})
        );
        format!(
            "Service connectors ({}) unavailable: {error}",
            connector.id()
        )
    };
    let access = if restricted {
        ToolAccess::ReadOnly
    } else {
        ToolAccess::Full
    };
    if restricted && !connector.enforces_read_only() {
        return Err(fail("this provider cannot restrict tools to read-only server-side, so it is not attached to restricted runs".into()));
    }
    Ok(connector
        .mcp_server(access)
        .map_err(fail)?
        .map(|s| spec_entry(&s))
        .into_iter()
        .collect())
}

/// `manager`: a project manager never gets the user's connected services (mail, calendar, chat, files).
pub(crate) fn servers_for(
    root: &Path,
    project: &str,
    thread: &str,
    restricted: bool,
    manager: bool,
) -> Result<Vec<Value>, String> {
    servers_for_scoped(root, project, thread, restricted, manager, false)
}
/// [`servers_for`] for a Scout skill or chat thread when `guarded`: the `services` server is the read-only form
/// (as for restricted runs) and the computer-control server is never attached.
pub(crate) fn servers_for_scoped(
    root: &Path,
    project: &str,
    thread: &str,
    restricted: bool,
    manager: bool,
    guarded: bool,
) -> Result<Vec<Value>, String> {
    let Ok(exe) = std::env::current_exe() else {
        return Ok(Vec::new());
    };
    let mut servers = local_servers(
        &exe,
        root,
        project,
        thread,
        crate::computer_use::helper(&exe),
        guarded,
    );
    if !manager {
        servers.extend(connector_servers(root, restricted || guarded)?);
    }
    Ok(servers)
}
#[cfg(test)]
pub(crate) fn add_args_for_test(
    cmd: &mut Command,
    provider: &str,
    servers: &[Value],
    dir: &Path,
    thread: &str,
    guarded: bool,
) {
    add_args_scoped(cmd, provider, servers, dir, thread, false, guarded).unwrap();
}
#[cfg(test)]
pub(crate) fn local_servers_for_test(helper: Option<PathBuf>, guarded: bool) -> Vec<Value> {
    local_servers(
        Path::new("/app"),
        Path::new("/root"),
        "p",
        "t",
        helper,
        guarded,
    )
}
/// The bundled servers: Freddai's own tools and, unless the thread is guarded, the computer-control helper.
fn local_servers(
    exe: &Path,
    root: &Path,
    project: &str,
    thread: &str,
    computer_helper: Option<PathBuf>,
    guarded: bool,
) -> Vec<Value> {
    let mut servers =
        vec![json!({"name":"freddai","command":exe,"args":["--mcp",root,project,thread],"env":[]})];
    if let Some(helper) = computer_helper.filter(|_| !guarded) {
        servers.push(json!({"name":"freddai_computer","command":helper,"args":[],"env":[]}));
    }
    servers
}
#[allow(clippy::too_many_arguments)]
pub(crate) fn configure(
    cmd: &mut Command,
    provider: &str,
    root: &Path,
    project: &str,
    thread: &str,
    restricted: bool,
    commander: bool,
    manager: bool,
    guarded: bool,
) -> Result<(), String> {
    // Changing the bundled helper must also invalidate detached host caches.
    cmd.env("FREDDAI_COMPUTER_BUILD", crate::computer_use::fingerprint());
    add_args_scoped(
        cmd,
        provider,
        &servers_for_scoped(root, project, thread, restricted, manager, guarded)?,
        &root.join("connectors"),
        thread,
        commander,
        guarded,
    )
}
/// Env var carrying one header value to Codex (`env_http_headers`), so secrets never reach argv.
fn header_env(server: &str, header: &str) -> String {
    if header.eq_ignore_ascii_case("x-api-key") {
        return format!("FREDDAI_{}_KEY", server.to_ascii_uppercase());
    }
    let clean: String = header
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() {
                c.to_ascii_uppercase()
            } else {
                '_'
            }
        })
        .collect();
    format!("FREDDAI_{}_HDR_{clean}", server.to_ascii_uppercase())
}
#[cfg(test)]
fn add_args(
    cmd: &mut Command,
    provider: &str,
    servers: &[Value],
    dir: &Path,
    thread: &str,
    commander: bool,
) -> Result<(), String> {
    add_args_scoped(cmd, provider, servers, dir, thread, commander, false)
}
/// `guarded` (Scout skill / chat thread): Claude gets no blanket `--allowedTools mcp__services` (Freddai answers
/// the narrow reads itself and everything else prompts); Codex keeps no standing approval for any server tool.
fn add_args_scoped(
    cmd: &mut Command,
    provider: &str,
    servers: &[Value],
    dir: &Path,
    thread: &str,
    commander: bool,
    guarded: bool,
) -> Result<(), String> {
    match provider {
        "codex" => {
            for server in servers {
                let name = server["name"].as_str().unwrap();
                if is_http(server) {
                    cmd.arg("-c")
                        .arg(format!("mcp_servers.{name}.url={}", server["url"]));
                    // `env_http_headers` maps header name to an env var; values go in the process
                    // environment, never argv.
                    let mut table = Vec::new();
                    for (header, value) in header_map(server) {
                        let var = header_env(name, &header);
                        cmd.env(&var, value.as_str().unwrap_or_default());
                        table.push(format!("{}={}", Value::String(header), Value::String(var)));
                    }
                    if !table.is_empty() {
                        cmd.arg("-c").arg(format!(
                            "mcp_servers.{name}.env_http_headers={{{}}}",
                            table.join(",")
                        ));
                    }
                    // Composio filters writes server-side for read-only sessions, so its tools may
                    // run without a prompt (non-interactive runs cannot answer one). A guarded Scout
                    // thread prompts instead: Freddai answers the reads it can classify, the owner the rest.
                    let mode = if guarded { "prompt" } else { "approve" };
                    cmd.arg("-c").arg(format!(
                        "mcp_servers.{name}.default_tools_approval_mode=\"{mode}\""
                    ));
                } else {
                    for key in ["command", "args"] {
                        cmd.arg("-c")
                            .arg(format!("mcp_servers.{name}.{key}={}", server[key]));
                    }
                }
                cmd.arg("-c")
                    .arg(format!("mcp_servers.{name}.enabled=true"));
                // The commander gets the whole freddai server pre-approved, matching Claude's
                // `--allowedTools mcp__freddai`: Codex's own prompt would be a redundant second
                // layer, because outward actions are still held by Freddai's host action gate.
                // Other threads only get standing permission for local bookkeeping; outward
                // actions and other servers retain their provider approval policy.
                if name == "freddai" {
                    if commander {
                        cmd.arg("-c")
                            .arg("mcp_servers.freddai.default_tools_approval_mode=\"approve\"");
                    } else {
                        for tool in crate::commander::TODO_BOOKKEEPING_TOOLS {
                            cmd.arg("-c").arg(format!(
                                "mcp_servers.freddai.tools.{tool}.approval_mode=\"approve\""
                            ));
                        }
                    }
                }
            }
        }
        "claude" | "ollama" | "openrouter" => {
            let configs: serde_json::Map<String, Value> = servers
                .iter()
                .map(|s| {
                    let config = if is_http(s) {
                        json!({"type":"http","url":s["url"],"headers":header_map(s)})
                    } else {
                        json!({"command":s["command"],"args":s["args"]})
                    };
                    (s["name"].as_str().unwrap().into(), config)
                })
                .collect();
            let config = json!({"mcpServers":configs}).to_string();
            if servers
                .iter()
                .any(|s| is_http(s) && !header_map(s).is_empty())
            {
                // Header values are secrets: pass a 0600 file path, not inline JSON (argv is
                // visible to `ps`). Overwritten on every launch of the thread.
                let path = write_private(dir, &format!("mcp-{thread}.json"), &config)?;
                cmd.arg("--mcp-config").arg(path);
                // Composio filters writes server-side for ReadOnly (restricted) sessions, so allowing
                // the whole server is safe; a non-interactive run cannot answer a permission prompt.
                // A guarded Scout thread is the exception: a tool the provider has no read-only hint for
                // would pass that filter, so every call goes through Freddai's own read check.
                if !guarded {
                    cmd.arg("--allowedTools").arg("mcp__services");
                }
            } else {
                cmd.arg("--mcp-config").arg(config);
            }
        }
        // ACP receives this exact list in session/new AND session/load, not CLI flags.
        _ => {}
    }
    Ok(())
}
fn write_private(dir: &Path, file: &str, content: &str) -> Result<PathBuf, String> {
    use std::io::Write;
    let file: String = file
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || "-_.".contains(c) {
                c
            } else {
                '_'
            }
        })
        .collect();
    std::fs::create_dir_all(dir).map_err(|e| format!("Cannot create {}: {e}", dir.display()))?;
    let path = dir.join(file);
    let mut opts = std::fs::OpenOptions::new();
    opts.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut f = opts
        .open(&path)
        .map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = f.set_permissions(std::fs::Permissions::from_mode(0o600));
    }
    f.write_all(content.as_bytes())
        .map_err(|e| format!("Cannot write {}: {e}", path.display()))?;
    Ok(path)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn todo_tools_have_standing_permission_only_on_bundled_server() {
        let servers = vec![
            json!({"name":"freddai","command":"/app","args":["--mcp"]}),
            json!({"name":"freddai_computer","command":"/computer","args":[]}),
        ];
        let mut cmd = Command::new("unused");
        add_args(
            &mut cmd,
            "codex",
            &servers,
            Path::new("/nonexistent"),
            "t",
            false,
        )
        .unwrap();
        let args: Vec<_> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
        let config = args.chunks(2).map(|p| p[1]).collect::<Vec<_>>().join("\n");
        let doc: toml_edit::DocumentMut = config.parse().unwrap();
        for name in [
            "freddai_todo_add",
            "freddai_todo_update",
            "freddai_review_result",
        ] {
            assert_eq!(
                doc.get("mcp_servers")
                    .and_then(|v| v.get("freddai"))
                    .and_then(|v| v.get("tools"))
                    .and_then(|v| v.get(name))
                    .and_then(|v| v.get("approval_mode"))
                    .and_then(|v| v.as_str()),
                Some("approve")
            );
        }
        assert!(!config.contains("default_tools_approval_mode"));
        assert!(!config.contains("freddai_computer.tools"));
        assert!(!config.contains("freddai_start_task.approval_mode"));
    }
    #[test]
    fn commander_gets_server_wide_approval_on_codex() {
        let servers = vec![
            json!({"name":"freddai","command":"/app","args":["--mcp"]}),
            json!({"name":"freddai_computer","command":"/computer","args":[]}),
        ];
        let mut cmd = Command::new("unused");
        add_args(
            &mut cmd,
            "codex",
            &servers,
            Path::new("/nonexistent"),
            "t",
            true,
        )
        .unwrap();
        let args: Vec<_> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
        let doc: toml_edit::DocumentMut = args
            .chunks(2)
            .map(|p| p[1])
            .collect::<Vec<_>>()
            .join("\n")
            .parse()
            .unwrap();
        assert_eq!(
            doc["mcp_servers"]["freddai"]["default_tools_approval_mode"].as_str(),
            Some("approve")
        );
        assert!(doc["mcp_servers"]["freddai"].get("tools").is_none());
        assert!(doc["mcp_servers"]["freddai_computer"]
            .get("default_tools_approval_mode")
            .is_none());
    }
    #[test]
    fn non_commander_codex_keeps_per_tool_bookkeeping_approval_only() {
        let servers = vec![json!({"name":"freddai","command":"/app","args":["--mcp"]})];
        let mut cmd = Command::new("unused");
        add_args(
            &mut cmd,
            "codex",
            &servers,
            Path::new("/nonexistent"),
            "t",
            false,
        )
        .unwrap();
        let args: Vec<_> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
        let doc: toml_edit::DocumentMut = args
            .chunks(2)
            .map(|p| p[1])
            .collect::<Vec<_>>()
            .join("\n")
            .parse()
            .unwrap();
        assert!(doc["mcp_servers"]["freddai"]
            .get("default_tools_approval_mode")
            .is_none());
        assert_eq!(
            doc["mcp_servers"]["freddai"]["tools"]["freddai_todo_add"]["approval_mode"].as_str(),
            Some("approve")
        );
    }
    fn http_spec() -> McpServerSpec {
        McpServerSpec {
            name: "services".into(),
            transport: McpTransport::Http {
                url: "https://mcp.example/s/1".into(),
                headers: [("x-api-key".to_string(), "k\"1".to_string())].into(),
            },
        }
    }
    #[test]
    fn http_server_is_translated_for_claude_codex_and_acp() {
        let entry = spec_entry(&http_spec());
        let list = vec![
            json!({"name":"freddai","command":"/app","args":["--mcp"],"env":[]}),
            entry.clone(),
        ];
        let mut claude = Command::new("unused");
        let dir = std::env::temp_dir().join(format!("freddai-mcp-{}", uuid::Uuid::new_v4()));
        add_args(&mut claude, "claude", &list, &dir, "th1", false).unwrap();
        let args: Vec<_> = claude.get_args().map(|a| a.to_str().unwrap()).collect();
        // The key is in a 0600 file, never in argv.
        assert!(
            args.iter()
                .all(|a| !a.contains("k\"1") && !a.contains("k\\\"1")),
            "{args:?}"
        );
        assert_eq!(args[0], "--mcp-config");
        let path = Path::new(args[1]);
        assert_eq!(path, dir.join("mcp-th1.json"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                std::fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }
        assert_eq!(&args[2..], ["--allowedTools", "mcp__services"]);
        let v: Value = serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap();
        assert_eq!(
            v["mcpServers"]["services"],
            json!({"type":"http","url":"https://mcp.example/s/1","headers":{"x-api-key":"k\"1"}})
        );
        assert_eq!(
            v["mcpServers"]["freddai"],
            json!({"command":"/app","args":["--mcp"]})
        );
        let mut codex = Command::new("unused");
        add_args(
            &mut codex,
            "codex",
            &list,
            Path::new("/nonexistent"),
            "th1",
            false,
        )
        .unwrap();
        let args: Vec<_> = codex.get_args().map(|a| a.to_str().unwrap()).collect();
        assert!(
            args.iter()
                .all(|a| !a.contains("k\"1") && !a.contains("k\\\"1")),
            "{args:?}"
        );
        let envs: Vec<_> = codex
            .get_envs()
            .filter_map(|(k, v)| Some((k.to_str()?, v?.to_str()?)))
            .collect();
        assert!(envs.contains(&("FREDDAI_SERVICES_KEY", "k\"1")));
        let doc: toml_edit::DocumentMut = args
            .chunks(2)
            .map(|p| p[1])
            .collect::<Vec<_>>()
            .join("\n")
            .parse()
            .unwrap();
        assert_eq!(
            doc["mcp_servers"]["services"]["url"].as_str(),
            Some("https://mcp.example/s/1")
        );
        assert_eq!(
            doc["mcp_servers"]["services"]["env_http_headers"]["x-api-key"].as_str(),
            Some("FREDDAI_SERVICES_KEY")
        );
        assert_eq!(
            doc["mcp_servers"]["services"]["default_tools_approval_mode"].as_str(),
            Some("approve")
        );
        assert!(doc["mcp_servers"]["services"].get("command").is_none());
        assert_eq!(
            doc["mcp_servers"]["services"]["enabled"].as_bool(),
            Some(true)
        );
        assert!(doc["mcp_servers"]["freddai"]
            .get("default_tools_approval_mode")
            .is_none());
        let acp =
            crate::acp::session_with_mcp("/cwd", None, &json!({"protocolVersion":1}), list.clone())
                .unwrap();
        assert_eq!(
            acp["params"]["mcpServers"][1],
            json!({"name":"services","type":"http","url":"https://mcp.example/s/1","headers":[{"name":"x-api-key","value":"k\"1"}]})
        );
    }
    #[test]
    fn stdio_spec_entry_matches_the_bundled_shape() {
        let spec = McpServerSpec {
            name: "x".into(),
            transport: McpTransport::Stdio {
                command: "/c".into(),
                args: vec!["a".into()],
                env: vec![],
            },
        };
        assert_eq!(
            spec_entry(&spec),
            json!({"name":"x","command":"/c","args":["a"],"env":[]})
        );
    }
    #[test]
    fn all_harnesses_receive_the_same_session_scoped_server_list() {
        let list = vec![
            json!({"name":"freddai","command":"/Apps/odd \" name.app/native","args":["--mcp","/workspace with spaces","p","thread"],"env":[]}),
        ];
        for provider in [
            "codex",
            "claude",
            "gemini",
            "antigravity",
            "grok",
            "opencode",
            "cursor",
            "copilot",
        ] {
            let mut cmd = Command::new("unused");
            cmd.arg("existing");
            add_args(
                &mut cmd,
                provider,
                &list,
                Path::new("/nonexistent"),
                "t",
                false,
            )
            .unwrap();
            let args: Vec<_> = cmd.get_args().map(|a| a.to_str().unwrap()).collect();
            assert_eq!(args[0], "existing");
            if provider == "codex" {
                let mut combined = String::new();
                for pair in args[1..].chunks(2) {
                    assert_eq!(pair[0], "-c");
                    combined.push_str(pair[1]);
                    combined.push('\n');
                }
                let doc: toml_edit::DocumentMut = combined.parse().unwrap();
                assert_eq!(
                    doc["mcp_servers"]["freddai"]["command"].as_str(),
                    list[0]["command"].as_str()
                );
                assert_eq!(
                    doc["mcp_servers"]["freddai"]["args"]
                        .as_array()
                        .unwrap()
                        .len(),
                    4
                );
            } else if provider == "claude" {
                let v: Value = serde_json::from_str(args[2]).unwrap();
                assert_eq!(v["mcpServers"]["freddai"]["args"], list[0]["args"]);
            } else {
                assert_eq!(args.len(), 1);
                for resume in [None, Some("existing-thread")] {
                    let v = crate::acp::session_with_mcp(
                        "/cwd",
                        resume,
                        &json!({"protocolVersion":1,"agentCapabilities":{"loadSession":true}}),
                        list.clone(),
                    )
                    .unwrap();
                    assert_eq!(v["params"]["mcpServers"], json!(list));
                    assert_eq!(
                        v["method"],
                        if resume.is_some() {
                            "session/load"
                        } else {
                            "session/new"
                        }
                    );
                }
            }
        }
    }
}
