//! Account-scoped metadata only; never creates a thread or starts a turn.
use serde_json::{json, Value};
use std::{
    io::{BufRead, BufReader, Write},
    process::{Command, Stdio},
    sync::mpsc,
    time::{Duration, Instant},
};

pub fn read(mut cmd: Command) -> Result<Value, String> {
    cmd.args(["app-server", "--stdio"]);
    query(cmd, Duration::from_secs(60))
}
fn query(mut cmd: Command, timeout: Duration) -> Result<Value, String> {
    cmd.stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    let (mut child, job) = crate::windows_process::spawn(&mut cmd).map_err(|e| e.to_string())?;
    #[cfg(not(windows))]
    let mut child = cmd
        .spawn()
        .map_err(|_| "Could not load apps. Check the Codex CLI installation.")?;
    let mut input = child.stdin.take().unwrap();
    let output = child.stdout.take().unwrap();
    let (tx, rx) = mpsc::channel();
    let reader = std::thread::spawn(move || {
        for line in BufReader::new(output).lines().map_while(Result::ok) {
            if tx.send(line).is_err() {
                break;
            }
        }
    });
    let result = (|| {
        let mut send = |v: Value| -> Result<(), String> {
            writeln!(input, "{v}")
                .and_then(|_| input.flush())
                .map_err(|_| "Codex metadata connection closed.".into())
        };
        send(
            json!({"id":1,"method":"initialize","params":{"clientInfo":{"name":"freddai","version":"0.1.0"},"capabilities":{"experimentalApi":true}}}),
        )?;
        let deadline = Instant::now() + timeout;
        let mut initialized = false;
        let mut apps = Vec::new();
        let mut account = Value::Null;
        let mut cursors = std::collections::HashSet::new();
        loop {
            let line = rx
                .recv_timeout(deadline.saturating_duration_since(Instant::now()))
                .map_err(|_| "Connection discovery timed out. Reopen Agents & sources to retry.")?;
            let Ok(v) = serde_json::from_str::<Value>(&line) else {
                continue;
            };
            if !v["error"].is_null() {
                return Err(
                    "Connection discovery is unavailable. Reopen Agents & sources to retry.".into(),
                );
            }
            if v["id"] == 1 && !initialized {
                initialized = true;
                send(json!({"method":"initialized"}))?;
                send(json!({"id":3,"method":"account/read","params":{"refreshToken":false}}))?;
            } else if v["id"] == 3 && initialized {
                account = v["result"]["account"].clone();
                send(json!({"id":2,"method":"app/list","params":{"forceRefetch":true}}))?;
            } else if v["id"] == 2 && initialized {
                let rows = v["result"]["data"]
                    .as_array()
                    .ok_or("Invalid app catalog")?;
                apps.extend(rows.iter().cloned());
                if let Some(cursor) = v["result"]["nextCursor"].as_str().filter(|c| !c.is_empty()) {
                    if !cursors.insert(cursor.to_owned()) {
                        return Err("Connection discovery repeated a page cursor".into());
                    }
                    send(json!({"id":2,"method":"app/list","params":{"cursor":cursor}}))?;
                } else {
                    return Ok(json!({"account":account,"data":apps}));
                }
            }
        }
    })();
    drop(input);
    #[cfg(windows)]
    drop(job);
    crate::runtime::terminate(&mut child);
    let _ = reader.join();
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    fn fake(script: &str) -> Command {
        let mut cmd = Command::new("python3");
        cmd.args(["-u", "-c", script]);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        cmd
    }
    #[test]
    fn metadata_only_handshake_and_pagination() {
        let cmd = fake(
            r#"import json,sys
def read(): return json.loads(sys.stdin.readline())
def out(v): print(json.dumps(v),flush=True)
v=read(); assert v['method']=='initialize' and v['params']['capabilities']['experimentalApi']
out({'id':1,'result':{}})
assert read()['method']=='initialized'
v=read(); assert v['method']=='account/read' and v['params']=={'refreshToken':False}
out({'id':3,'result':{'account':{'email':'fixture@example.test'}}})
v=read(); assert v['method']=='app/list' and v['params']=={'forceRefetch':True}
out({'id':2,'result':{'data':[{'id':'gmail','name':'Gmail'}],'nextCursor':'next'}})
v=read(); assert v['method']=='app/list' and v['params']=={'cursor':'next'}
out({'id':2,'result':{'data':[{'id':'calendar','name':'Google Calendar'}],'nextCursor':None}})
"#,
        );
        let result = query(cmd, Duration::from_secs(2)).unwrap();
        assert_eq!(result["account"]["email"], "fixture@example.test");
        assert_eq!(result["data"].as_array().unwrap().len(), 2);
    }
    #[test]
    fn provider_failure_and_timeout_are_errors() {
        let cmd = fake(
            r#"import json,sys
sys.stdin.readline()
print(json.dumps({'id':1,'error':{'message':'fixture error'}}),flush=True)
"#,
        );
        assert!(query(cmd, Duration::from_secs(2))
            .unwrap_err()
            .contains("unavailable"));
        let cmd = fake("import time; time.sleep(5)");
        assert!(query(cmd, Duration::from_millis(50))
            .unwrap_err()
            .contains("timed out"));
    }
}
