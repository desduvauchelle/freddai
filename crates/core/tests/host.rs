#[cfg(unix)]
mod unix {
    use freddai_core::host::call;
    use serde_json::json;
    use std::{
        io::{BufRead, BufReader, Write},
        os::unix::net::UnixStream,
        path::PathBuf,
        process::{Command, Stdio},
        time::Duration,
    };
    #[test]
    #[ignore]
    fn host_worker() {
        let root = std::env::var_os("FREDDAI_TEST_HOST_ROOT").expect("test host only");
        freddai_core::host::serve(PathBuf::from(root)).unwrap();
    }

    #[test]
    #[ignore]
    fn watchdog_worker() {
        let group = std::env::var("FREDDAI_TEST_GROUP")
            .unwrap()
            .parse()
            .unwrap();
        freddai_core::watchdog::watch(std::io::stdin(), group);
    }
    #[test]
    fn watchdog_reaps_group_when_host_pipe_closes() {
        use std::os::unix::process::CommandExt;
        let mut agent = Command::new("/bin/sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .unwrap();
        let mut watcher = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "unix::watchdog_worker"])
            .env("FREDDAI_TEST_GROUP", agent.id().to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        assert!(agent.try_wait().unwrap().is_none());
        drop(watcher.stdin.take());
        assert!(watcher.wait().unwrap().success());
        assert!(!agent.wait().unwrap().success());
    }
    fn spawn(root: &std::path::Path) -> std::process::Child {
        Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "unix::host_worker"])
            .env("FREDDAI_TEST_HOST_ROOT", root)
            // Keep the built-in Commander folder out of the real home directory.
            .env("FREDDAI_COMMANDER_DIR", root.join("commander-home"))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
    }
    fn wait_ready(root: &std::path::Path) {
        for _ in 0..100 {
            if call(root, "hello", json!({})).is_ok() {
                return;
            }
            std::thread::sleep(Duration::from_millis(20));
        }
        panic!("host startup timeout")
    }
    #[test]
    fn stop_background_task_is_routed_and_errors_are_named() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut host = spawn(&root);
        wait_ready(&root);
        // Routed to the runtime (an unknown command would say so), with the same `session` field as `steer_message`.
        let missing = call(
            &root,
            "stop_background_task",
            json!({"session":"nope","task_id":"t1"}),
        )
        .unwrap_err();
        assert!(missing.contains("Thread not found"), "{missing}");
        assert!(!missing.contains("Unknown host command"), "{missing}");
        let no_task = call(&root, "stop_background_task", json!({"session":"nope"})).unwrap_err();
        assert!(no_task.contains("task_id"), "{no_task}");
        let steer = call(
            &root,
            "steer_message",
            json!({"session":"nope","prompt":"x","options":{}}),
        )
        .unwrap_err();
        assert!(steer.contains("Thread not found"), "{steer}");
        host.kill().unwrap();
        host.wait().unwrap();
        std::fs::remove_dir_all(root).unwrap();
    }
    /// A real host process with its tick loop running: Token Maxing answers over the socket, is off until saved on,
    /// refuses bad values, keeps its settings across a restart and, while off, writes and starts nothing.
    #[test]
    fn token_maxing_is_reachable_over_the_host_socket_and_off_by_default() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut host = spawn(&root);
        wait_ready(&root);
        let chief = root.join("commander-home");
        let first = call(&root, "commander_token_maxing_get", json!({})).unwrap();
        assert_eq!(first["settings"]["enabled"], false);
        assert_eq!(first["settings"]["dryRun"], true);
        assert_eq!(first["settings"]["hoursBeforeReset"], 10.0);
        assert_eq!(first["settings"]["reservePercent"], 5.0);
        assert_eq!(first["plan"]["idle"], "Token Maxing is off.");
        assert_eq!(first["running"], serde_json::Value::Null);
        assert_eq!(first["accounts"], json!([]));
        // Scoped to Master Chief: a project manager cannot reach it.
        assert!(call(&root, "commander_token_maxing_get", json!({"project":"x"}))
            .unwrap_err()
            .contains("Master Chief only"));
        // Longer than one tick of the host loop (2s): off means no file and no thread appears.
        std::thread::sleep(Duration::from_millis(2500));
        assert!(!chief.join("token_maxing.json").exists());
        assert!(!chief.join("token_maxing_state.json").exists());
        assert!(!chief.join("token_maxing.claim").exists());
        let mut bad = first["settings"].clone();
        bad["reservePercent"] = json!(2);
        let refused = call(&root, "commander_token_maxing_save", json!({"settings":bad})).unwrap_err();
        assert!(refused.contains("reservePercent must be between 5 and 90"), "{refused}");
        let mut on = first["settings"].clone();
        on["enabled"] = json!(true);
        on["hoursBeforeReset"] = json!(6);
        let saved = call(&root, "commander_token_maxing_save", json!({"settings":on})).unwrap();
        assert_eq!(saved["settings"]["enabled"], true);
        assert_eq!(saved["plan"]["idle"], "No subscription is selected.");
        host.kill().unwrap();
        host.wait().unwrap();
        let mut restarted = spawn(&root);
        wait_ready(&root);
        let again = call(&root, "commander_token_maxing_get", json!({})).unwrap();
        assert_eq!(again["settings"]["enabled"], true);
        assert_eq!(again["settings"]["hoursBeforeReset"], 6.0);
        assert_eq!(call(&root, "snapshot", json!({})).unwrap()["sessions"], json!([]));
        call(&root, "upgrade_force", json!({})).unwrap();
        assert!(restarted.wait().unwrap().success());
        std::fs::remove_dir_all(root).unwrap();
    }
    /// Ask, refuse, correct, approve, late failure and recovery through a real host process and its socket.
    /// The account's provider does not exist, so no agent can start.
    #[test]
    fn schedule_requests_are_checked_corrected_and_late_failures_reach_the_asking_chat() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let (chief_dir, work) = (root.join("commander-home"), root.join("work"));
        std::fs::create_dir_all(&chief_dir).unwrap();
        std::fs::create_dir_all(&work).unwrap();
        let account = |id: &str| json!({"id":id,"name":id,"provider":"offline-fixture","color":"#fff","path":""});
        std::fs::write(
            root.join("workspace.json"),
            serde_json::to_vec(&json!({
                "accounts":[account("chief-agent"),account("work-agent")],
                "projects":[
                    {"id":"mc","name":"Master Chief","path":chief_dir,"color":"#fff","policy":"inherit","kind":"commander"},
                    {"id":"work","name":"Work","path":work,"color":"#fff","policy":"inherit"}],
                "sessions":[{"id":"chief","project":"mc","account":"chief-agent","title":"Chief","status":"done","updated":1,"messages":[],"pending":null,"error":null}],
                "preferences":freddai_core::runtime::Database::default().preferences
            }))
            .unwrap(),
        )
        .unwrap();
        let mut host = spawn(&root);
        wait_ready(&root);
        assert_eq!(call(&root, "hello", json!({})).unwrap()["approval_failure_notices"], true);
        let save = |extra: serde_json::Value| {
            let mut args = json!({"project":"work","account":"work-agent","name":"Sprint","cron":"*/10 * * * *","timezone":"America/Los_Angeles","prompt":"Check","enabled":true,"request_id":"sprint"});
            args.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            call(&root, "mcp_tool", json!({"name":"freddai_save_schedule","arguments":args,"context":{"project":"mc","thread":"chief"}})).unwrap()
        };
        let proposals = || call(&root, "commander_proposals", json!({})).unwrap().as_array().unwrap().clone();
        let schedules = || call(&root, "snapshot", json!({})).unwrap()["schedules"].as_array().unwrap().clone();
        let answer = |held: &serde_json::Value| call(&root, "commander_proposal_respond", json!({"id":held["proposal_id"],"approve":true})).unwrap();
        let end = (chrono::Utc::now() + chrono::Duration::hours(2)).to_rfc3339();

        // Both failures from 2026-12-24: refused at once, with the correction, and the owner is not asked.
        let both = save(json!({"end_date":end,"max_runs":18}));
        let time = save(json!({"end_date":end}));
        for refused in [&both, &time] {
            assert!(refused["ok"] == false && refused.get("held").is_none(), "{refused}");
            assert_eq!(refused["error_details"]["owner_asked"], false, "{refused}");
        }
        assert!(proposals().is_empty() && schedules().is_empty());

        // The suggested correction is asked once, and saved only by the yes.
        let fix = time["error_details"]["suggested_arguments"].clone();
        let held = save(fix.clone());
        assert_eq!(held["held"], true, "{held}");
        assert_eq!(save(fix.clone())["proposal_id"], held["proposal_id"]);
        assert!(proposals().len() == 1 && schedules().is_empty());
        assert_eq!(answer(&held)["status"], "approved");
        assert_eq!(schedules().len(), 1);
        assert_eq!(schedules()[0]["enabled"], true);

        // A valid request whose agent is switched off before the yes: failed, not saved, and the asking chat is told once.
        let late = save(json!({"name":"Late","request_id":"late","max_runs":6}));
        call(&root, "set_account_enabled", json!({"account":"work-agent","enabled":false})).unwrap();
        let failed = answer(&late);
        assert_eq!(failed["status"], "failed", "{failed}");
        assert_eq!(schedules().len(), 1);
        let id = format!("commander-approval-failed-{}", late["proposal_id"].as_str().unwrap());
        let told = || {
            let s = call(&root, "snapshot", json!({})).unwrap();
            let chief = s["sessions"].as_array().unwrap().iter().find(|x| x["id"] == "chief").unwrap().to_string();
            format!("{chief}{}", s["queues"]).contains(&id)
        };
        for _ in 0..100 {
            if told() {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        assert!(told(), "the failure notice must reach the chat that asked");

        // Recovery after a crash of the host: the failure is still a failure, and a new request needs its own yes.
        call(&root, "set_account_enabled", json!({"account":"work-agent","enabled":true})).unwrap();
        host.kill().unwrap();
        host.wait().unwrap();
        let mut restarted = spawn(&root);
        wait_ready(&root);
        let again = save(json!({"name":"Late","request_id":"late","max_runs":6}));
        assert_ne!(again["proposal_id"], late["proposal_id"]);
        assert_eq!(schedules().len(), 1);
        assert_eq!(answer(&again)["status"], "approved");
        assert_eq!(schedules().len(), 2);
        let failed: Vec<_> = proposals().into_iter().filter(|p| p["status"] == "failed").collect();
        assert!(failed.len() == 1 && failed[0]["id"] == late["proposal_id"], "{failed:?}");
        call(&root, "upgrade_force", json!({})).unwrap();
        assert!(restarted.wait().unwrap().success());
        std::fs::remove_dir_all(root).unwrap();
    }
    #[test]
    fn host_is_single_owner_and_recovers_persisted_state() {
        let root = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
        let mut host = spawn(&root);
        wait_ready(&root);
        assert_eq!(
            call(&root, "hello", json!({})).unwrap()["build"].as_str(),
            std::env::current_exe().unwrap().to_str()
        );
        assert_eq!(
            call(&root, "snapshot", json!({})).unwrap()["preferences"]["use_worktree"],
            false
        );
        let folder = root.join("Dropped project");
        std::fs::create_dir_all(&folder).unwrap();
        let imported = call(
            &root,
            "import_project",
            json!({"path":folder,"color":"blue"}),
        )
        .unwrap();
        assert_eq!(imported["name"], "Dropped project");
        assert_eq!(imported["policy"], "inherit");
        assert_eq!(
            call(
                &root,
                "import_project",
                json!({"path":folder,"color":"red"})
            )
            .unwrap()["id"],
            imported["id"]
        );
        assert_eq!(
            call(&root, "snapshot", json!({})).unwrap()["projects"]
                .as_array()
                .unwrap()
                .len(),
            // The imported folder plus the built-in Commander project.
            2
        );
        call(
            &root,
            "save_preferences",
            json!({"preferences":{"last":null,"use_worktree":true}}),
        )
        .unwrap();
        let mut socket = UnixStream::connect(root.join("host.sock")).unwrap();
        writeln!(
            socket,
            "{}",
            json!({"version":"wrong","method":"snapshot","params":{}})
        )
        .unwrap();
        let mut line = String::new();
        BufReader::new(socket).read_line(&mut line).unwrap();
        assert!(line.contains("version mismatch"));
        let mut duplicate = spawn(&root);
        assert!(!duplicate.wait().unwrap().success());
        assert!(call(&root, "snapshot", json!({})).is_ok());
        host.kill().unwrap();
        host.wait().unwrap();
        let mut restarted = spawn(&root);
        wait_ready(&root);
        assert_eq!(
            call(&root, "snapshot", json!({})).unwrap()["preferences"]["use_worktree"],
            true
        );
        assert_eq!(
            call(&root, "snapshot", json!({})).unwrap()["projects"][1]["id"],
            imported["id"]
        );
        let forced = call(&root, "upgrade_force", json!({})).unwrap();
        assert_eq!(forced["interrupted"], 0);
        assert!(restarted.wait().unwrap().success());
        std::fs::remove_dir_all(root).unwrap();
    }
}
