//! Token Maxing end to end against the real runtime: faked usage, a scripted agent process, a temp workspace.
//! No provider, account, Keychain or real to-do is touched.
use super::*;
use crate::token_maxing::{self as tm, Outcome, World};

fn reading(left: f64, resets_in_s: i64) -> Result<crate::usage::AccountUsage> {
    Ok(crate::usage::AccountUsage {
        windows: vec![
            crate::usage::UsageWindow {
                label: "Session".into(),
                window: "session".into(),
                used_percent: 10.0,
                resets_at: Some((now() / 1000) as i64 + 4 * 3_600),
            },
            crate::usage::UsageWindow {
                label: "All models".into(),
                window: "weekly".into(),
                used_percent: 100.0 - left,
                resets_at: Some((now() / 1000) as i64 + resets_in_s),
            },
        ],
        plan: None,
        checked_at: 0,
        reset_credits: None,
    })
}
/// The provider answers `usage` now, and the cache holds it as read `age_secs` ago.
fn usage(rt: &Runtime, account: &str, age_secs: u64, usage: Result<crate::usage::AccountUsage>) {
    test_usage::set(account, usage.clone());
    let at = std::time::Instant::now()
        .checked_sub(Duration::from_secs(age_secs))
        .unwrap();
    USAGE_CACHE
        .get_or_init(Default::default)
        .lock()
        .unwrap()
        .insert((rt.root_dir(), account.to_owned()), (at, usage));
}
fn wait(what: &str, mut ok: impl FnMut() -> bool) {
    for _ in 0..400 {
        if ok() {
            return;
        }
        std::thread::sleep(Duration::from_millis(25));
    }
    panic!("timed out waiting for {what}");
}
#[test]
fn token_maxing_runs_one_marked_to_do_on_the_pinned_account_and_stops_it_at_the_reserve() {
    let root = std::env::temp_dir().join(format!("freddai-tm-rt-{}", uuid::Uuid::new_v4()));
    let work = root.join("work");
    fs::create_dir_all(&work).unwrap();
    let rt = Runtime::open(root.join("state")).unwrap();
    let (luc, lc) = (format!("luc-{}", uuid::Uuid::new_v4()), format!("lc-{}", uuid::Uuid::new_v4()));
    {
        let mut i = rt.0.lock().unwrap();
        for (id, name) in [(&lc, "LC"), (&luc, "RS Luc")] {
            i.db.accounts.push(Account {
                id: id.clone(),
                name: name.into(),
                provider: "claude".into(),
                color: "blue".into(),
                config_home: None,
                disabled: false,
                claude_default_config: false,
            });
        }
    }
    test_usage::strict(rt.root_dir());
    let project = rt.import_project(work.to_str().unwrap(), "#fff".into()).unwrap();
    let chief = rt.ensure_commander_at(&root.join("Commander")).unwrap();
    let store = crate::commander::Store::new(&chief.path);
    let call = |method: &str, p: Value| crate::host::dispatch(&rt, method, p).unwrap();
    // Off by default, and both subscriptions are offered.
    let first = call("commander_token_maxing_get", json!({}));
    assert_eq!(first["settings"]["enabled"], false);
    assert_eq!(first["settings"]["dryRun"], true);
    assert_eq!(first["plan"]["idle"], "Token Maxing is off.");
    assert_eq!(first["accounts"].as_array().unwrap().len(), 2);
    let w = tm::RuntimeWorld { rt: &rt, store: crate::commander::Store::new(&chief.path) };
    let dir = store.dir().to_path_buf();
    assert_eq!(tm::tick_world(&w, &dir), Outcome::Off);

    let todo = store
        .todo_save(&json!({"title":"Port the save system","description":"Move saves to the new format","project":project.id}), "user")
        .unwrap();
    // RS Luc: 24% left, resets in 1 hour. LC: 38% left, resets in 2 days.
    usage(&rt, &luc, 5, reading(24.0, 3_600));
    usage(&rt, &lc, 5, reading(38.0, 2 * 86_400));
    let mut settings = first["settings"].clone();
    settings["enabled"] = json!(true);
    settings["dryRun"] = json!(false);
    settings["accounts"] = json!([lc, luc]);
    settings["marks"] = json!([todo.id]);
    let saved = call("commander_token_maxing_save", json!({"settings":settings}));
    assert_eq!(saved["todos"][0]["id"], todo.id);
    assert_eq!(saved["plan"]["accounts"][0]["code"], "outside_window");
    assert_eq!(saved["plan"]["accounts"][1]["code"], "ok");
    // Master Chief's autonomy is "propose" by default: nothing may start by itself.
    assert_eq!(saved["plan"]["items"][0]["code"], "autonomy");
    assert_eq!(saved["plan"]["items"][0]["reason"], "Autonomy policy: autonomy is set to Propose, so nothing starts on its own.");
    // Budgeted, but this project is not on the list: still held.
    crate::commander_autonomy::save_settings(&store, &json!({"autonomy":{"mode":"budgeted","allowedProjectIds":[]}})).unwrap();
    assert_eq!(
        call("commander_token_maxing_get", json!({}))["plan"]["items"][0]["reason"],
        "Autonomy policy: this project is not among the projects that may start tasks on their own."
    );
    assert!(matches!(tm::tick_world(&w, &dir), Outcome::Idle(_)));
    assert!(test_agent::launches(&rt.root_dir()).is_empty());
    crate::commander_autonomy::save_settings(
        &store,
        &json!({"autonomy":{"mode":"budgeted","allowedProjectIds":[project.id],"maxConcurrent":2,"dailyStartCap":5}}),
    )
    .unwrap();
    // A turn the owner started is running on RS Luc: Token Maxing waits.
    rt.test_push_session(json!({"id":"mine","project":project.id,"account":luc,"title":"Mine","status":"running","updated":0,"messages":[]}));
    let busy = call("commander_token_maxing_get", json!({}));
    assert_eq!(busy["plan"]["accounts"][1]["code"], "interactive", "{}", busy["plan"]);
    assert!(matches!(tm::tick_world(&w, &dir), Outcome::Idle(_)));
    rt.0.lock().unwrap().db.sessions.retain(|s| s.id != "mine");

    // The scripted agent never answers, so the thread stays running until it is stopped.
    test_agent::set(&rt.root_dir(), &["-c", "import time\ntime.sleep(120)"]);
    let Outcome::Started { thread, account, .. } = tm::tick_world(&w, &dir) else {
        panic!("expected a start: {}", call("commander_token_maxing_get", json!({}))["plan"]);
    };
    assert_eq!(account, luc);
    wait("the agent process", || !test_agent::launches(&rt.root_dir()).is_empty());
    let session = rt.snapshot().sessions.into_iter().find(|s| s.id == thread).unwrap();
    assert_eq!(session.account, luc, "exactly the chosen account");
    assert!(session.agent_pinned, "routing never moves it");
    assert_eq!(session.options.permission_mode, Some(PermissionMode::Ask), "never Full Access");
    assert_eq!(session.origin.as_ref().map(|o| o.kind.as_str()), Some(tm::ORIGIN_KIND));
    assert_eq!(session.project, project.id);
    let (_, prompt) = &test_agent::launches(&rt.root_dir())[0];
    assert!(prompt.contains("Token Maxing task") && prompt.contains("Port the save system") && prompt.contains("Never send, publish"), "{prompt}");
    let linked = store.todos().unwrap().into_iter().find(|t| t.id == todo.id).unwrap();
    assert_eq!((linked.status.as_str(), linked.thread.as_deref()), ("in_progress", Some(thread.as_str())));
    // Counted against the autonomy budget.
    assert_eq!(crate::commander_autonomy::auto_starts_today(&store, chrono::Local::now()), 1);
    let running = call("commander_token_maxing_get", json!({}));
    assert_eq!(running["running"]["thread"], thread);
    assert_eq!(running["running"]["account"], luc);
    // Still running and above the reserve: left alone. A second tick starts nothing else.
    usage(&rt, &luc, 5, reading(15.0, 3_600));
    assert_eq!(tm::tick_world(&w, &dir), Outcome::Running);
    assert_eq!(test_agent::launches(&rt.root_dir()).len(), 1);
    // The reading reaches the reserve: the thread is stopped.
    usage(&rt, &luc, 5, reading(5.0, 3_600));
    assert_eq!(tm::tick_world(&w, &dir), Outcome::Stopped("reserve"));
    wait("the thread to stop", || !rt.0.lock().unwrap().running.contains_key(&thread));
    assert!(!matches!(w.thread(&thread).unwrap().status.as_str(), "running" | "starting"));
    // Nothing restarts, and LC is never used.
    assert!(matches!(tm::tick_world(&w, &dir), Outcome::Idle(_)));
    assert_eq!(test_agent::launches(&rt.root_dir()).len(), 1);
    assert!(rt.snapshot().sessions.iter().all(|s| s.account != lc));
    let after = call("commander_token_maxing_get", json!({}));
    assert_eq!(after["running"], Value::Null);
    assert_eq!(after["items"][&todo.id]["status"], "stopped");
    assert_eq!(after["plan"]["accounts"][1]["code"], "reserve");
    // Room again (still before the reset): the SAME thread is continued on RS Luc, no second thread.
    usage(&rt, &luc, 5, reading(20.0, 3_600));
    // The scripted agent never answered; give the thread the provider session a real turn would have left.
    rt.0.lock().unwrap().db.sessions.iter_mut().find(|s| s.id == thread).unwrap().provider_id = Some("saved".into());
    let threads = rt.snapshot().sessions.len();
    // A task that was just stopped is not continued at once: its old turn is still shutting down.
    assert!(matches!(tm::tick_world(&w, &dir), Outcome::Idle(_)));
    assert_eq!(call("commander_token_maxing_get", json!({}))["plan"]["items"][0]["code"], "settling");
    wait("the stopped turn to finish", || w.thread(&thread).unwrap().status == "interrupted");
    tm::test_age_stops(&dir, tm::STOP_SETTLE_SECS);
    assert_eq!(
        tm::tick_world(&w, &dir),
        Outcome::Started { todo: todo.id.clone(), thread: thread.clone(), account: luc.clone() }
    );
    wait("the continued turn", || test_agent::launches(&rt.root_dir()).len() == 2);
    assert_eq!(rt.snapshot().sessions.len(), threads);
    let (continued, prompt) = &test_agent::launches(&rt.root_dir())[1];
    assert_eq!((continued.id.as_str(), continued.account.as_str()), (thread.as_str(), luc.as_str()));
    assert!(prompt.contains("Token Maxing: continue this to-do"), "{prompt}");
    // Pause from the settings screen: the running task is stopped on the next tick.
    let mut paused = after["settings"].clone();
    paused["paused"] = json!(true);
    call("commander_token_maxing_save", json!({"settings":paused}));
    assert_eq!(tm::tick_world(&w, &dir), Outcome::Stopped("paused"));
    wait("the paused thread to stop", || !rt.0.lock().unwrap().running.contains_key(&thread));
    assert_eq!(tm::tick_world(&w, &dir), Outcome::Idle("Paused.".into()));
    drop(w);
    drop(rt);
    tests::cleanup(&root);
}
