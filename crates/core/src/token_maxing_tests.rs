//! Token Maxing against a simulated clock, usage and threads. No runtime, no provider, no real to-do is touched.
use super::*;
use std::sync::Mutex as M;

const T0: i64 = 1_800_000_000;
const HOUR: i64 = 3_600;
const DAY: i64 = 86_400;

#[derive(Default)]
struct Sim {
    now: i64,
    accounts: Vec<AccountInput>,
    /// What a live provider read returns, when it differs from the cached reading.
    live: BTreeMap<String, Reading>,
    todos: Vec<TodoInput>,
    projects: Vec<ProjectInput>,
    threads: BTreeMap<String, ThreadState>,
    starts: Vec<Start>,
    stops: Vec<String>,
    patches: Vec<(String, Value)>,
    live_reads: Vec<String>,
    input_reads: usize,
    events: Vec<Value>,
}
struct Fake(M<Sim>, PathBuf);
impl Fake {
    fn new() -> Self {
        let dir = std::env::temp_dir().join(format!("freddai-token-maxing-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        Fake(
            M::new(Sim {
                now: T0,
                projects: vec![project("p1", "Sky Between Us"), project("p2", "LiveCase")],
                todos: vec![todo("t1", "Port the save system", "p1"), todo("t2", "Write importer tests", "p2")],
                ..Default::default()
            }),
            dir,
        )
    }
    fn dir(&self) -> &Path {
        &self.1
    }
    fn sim<T>(&self, f: impl FnOnce(&mut Sim) -> T) -> T {
        f(&mut self.0.lock().unwrap())
    }
    fn settings(&self, f: impl FnOnce(&mut Settings)) -> Settings {
        let mut s = load_settings(self.dir()).unwrap();
        f(&mut s);
        save_settings(self.dir(), &serde_json::to_value(&s).unwrap()).unwrap()
    }
    /// On, live (not a dry run), with the given accounts and marks.
    fn on(&self, accounts: &[&str], marks: &[&str]) -> Settings {
        self.settings(|s| {
            s.enabled = true;
            s.dry_run = false;
            s.accounts = accounts.iter().map(|a| a.to_string()).collect();
            s.marks = marks.iter().map(|m| m.to_string()).collect();
        })
    }
    fn tick(&self) -> Outcome {
        tick_world(self, self.dir())
    }
    fn set(&self, account: &str, reading: Reading) {
        self.sim(|s| s.accounts.iter_mut().find(|a| a.id == account).unwrap().reading = reading);
    }
    /// Lets the settle time after a stop pass.
    fn settle(&self) {
        self.sim(|s| s.now += STOP_SETTLE_SECS);
    }
    fn state(&self) -> State {
        load_state(self.dir()).unwrap()
    }
    fn claim(&self) -> Option<Claim> {
        read_claim(self.dir()).unwrap()
    }
    fn plan(&self) -> Plan {
        let s = load_settings(self.dir()).unwrap();
        let now = self.sim(|x| x.now);
        plan(now, &s, &self.state(), &self.inputs(&s, None, None), self.claim().as_ref())
    }
}
impl Drop for Fake {
    fn drop(&mut self) {
        let _ = fs::remove_dir_all(&self.1);
    }
}
impl World for Fake {
    fn now(&self) -> i64 {
        self.sim(|s| s.now)
    }
    fn inputs(&self, settings: &Settings, _exclude: Option<&str>, live: Option<&str>) -> Inputs {
        self.sim(|s| {
            s.input_reads += 1;
            if let Some(id) = live {
                s.live_reads.push(id.to_owned());
                if let Some(reading) = s.live.get(id).cloned() {
                    s.accounts.iter_mut().find(|a| a.id == id).unwrap().reading = reading;
                }
            }
            Inputs {
                accounts: s.accounts.iter().filter(|a| settings.accounts.contains(&a.id)).cloned().collect(),
                todos: s.todos.clone(),
                projects: s.projects.clone(),
            }
        })
    }
    fn thread(&self, id: &str) -> Option<ThreadState> {
        self.sim(|s| s.threads.get(id).cloned())
    }
    fn start(&self, start: &Start) -> Result<String, String> {
        // A real start takes a moment: gives a concurrent tick every chance to race.
        std::thread::sleep(std::time::Duration::from_millis(20));
        self.sim(|s| {
            let id = start.resume.clone().unwrap_or_else(|| format!("thread-{}", s.starts.len() + 1));
            s.threads.insert(
                id.clone(),
                ThreadState { status: "running".into(), pending: false, account: start.account.clone() },
            );
            s.starts.push(start.clone());
            Ok(id)
        })
    }
    fn stop(&self, thread: &str) -> Result<(), String> {
        self.sim(|s| {
            s.threads.get_mut(thread).unwrap().status = "interrupted".into();
            s.stops.push(thread.to_owned());
        });
        Ok(())
    }
    fn todo_patch(&self, todo: &str, patch: Value) -> Result<(), String> {
        self.sim(|s| {
            let t = s.todos.iter_mut().find(|t| t.id == todo).unwrap();
            if let Some(status) = patch["status"].as_str() {
                t.status = status.into();
            }
            if let Some(thread) = patch["thread"].as_str() {
                t.thread = Some(thread.into());
            }
            s.patches.push((todo.to_owned(), patch));
        });
        Ok(())
    }
    fn log(&self, event: Value) {
        self.sim(|s| s.events.push(event));
    }
}
fn project(id: &str, name: &str) -> ProjectInput {
    ProjectInput { id: id.into(), name: name.into(), busy: 0, hold: None }
}
fn todo(id: &str, title: &str, project: &str) -> TodoInput {
    TodoInput {
        id: id.into(),
        title: title.into(),
        description: Some(format!("Details for {title}")),
        project: Some(project.into()),
        status: "open".into(),
        thread: None,
    }
}
fn window(label: &str, kind: &str, left: f64, resets_at: i64) -> UsageWindow {
    UsageWindow { label: label.into(), window: kind.into(), used_percent: 100.0 - left, resets_at: Some(resets_at) }
}
/// A Claude-shaped reading: weekly quota with `left` percent resetting at `resets_at`, and a roomy session window.
fn weekly(left: f64, resets_at: i64, age_s: u64) -> Reading {
    Reading::Known {
        windows: vec![
            window("Session", "session", 90.0, T0 + 4 * HOUR),
            window("All models", "weekly", left, resets_at),
        ],
        age_s,
    }
}
fn account(id: &str, name: &str, reading: Reading) -> AccountInput {
    AccountInput { id: id.into(), name: name.into(), disabled: false, reading, held: 0.0, interactive: 0 }
}
/// The case from the brief: RS Luc has 24% left and resets in 1 hour; LC has 38% left and resets in 2 days.
fn luc_and_lc() -> Fake {
    let f = Fake::new();
    f.sim(|s| {
        s.accounts = vec![
            account("lc", "LC", weekly(38.0, T0 + 2 * DAY, 20)),
            account("luc", "RS Luc", weekly(24.0, T0 + HOUR, 20)),
        ]
    });
    f
}
fn verdict<'a>(p: &'a Plan, account: &str) -> &'a AccountVerdict {
    p.accounts.iter().find(|a| a.account == account).unwrap()
}
fn item<'a>(p: &'a Plan, todo: &str) -> &'a ItemVerdict {
    p.items.iter().find(|i| i.todo == todo).unwrap()
}

#[test]
fn it_is_off_by_default_with_ten_hours_five_percent_and_a_dry_run() {
    let s = Settings::default();
    assert!(!s.enabled && !s.paused && s.dry_run);
    assert_eq!((s.hours_before_reset, s.reserve_percent), (10.0, 5.0));
    assert!(s.accounts.is_empty() && s.marks.is_empty());
    assert!(validate(&s).is_ok());
    // The reserve can be raised, never set below what routing itself keeps back.
    assert!(validate(&Settings { reserve_percent: 4.0, ..s.clone() }).is_err());
    assert!(validate(&Settings { reserve_percent: 20.0, hours_before_reset: 6.0, ..s.clone() }).is_ok());
    assert!(validate(&Settings { hours_before_reset: 0.0, ..s.clone() }).is_err());
    assert!(validate(&Settings { marks: vec!["a".into(), "a".into()], ..s }).is_err());
}
#[test]
fn off_starts_nothing_and_reads_nothing() {
    let f = luc_and_lc();
    f.settings(|s| {
        s.accounts = vec!["luc".into()];
        s.marks = vec!["t1".into()];
    });
    assert_eq!(f.tick(), Outcome::Off);
    assert_eq!(f.sim(|s| (s.input_reads, s.starts.len(), s.live_reads.len())), (0, 0, 0));
    assert!(f.claim().is_none());
    // The screen still shows what would be next, and says it is off.
    let p = f.plan();
    assert_eq!(p.idle.as_deref(), Some("Token Maxing is off."));
    assert_eq!(p.next.unwrap().account, "luc");
}
#[test]
fn rs_luc_with_24_percent_and_one_hour_wins_over_lc_with_38_percent_and_two_days() {
    let f = luc_and_lc();
    f.on(&["lc", "luc"], &["t1", "t2"]);
    let p = f.plan();
    let luc = verdict(&p, "luc");
    assert!(luc.eligible, "{luc:?}");
    assert_eq!((luc.remaining, luc.resets_in_s, luc.budget), (Some(24.0), Some(HOUR), Some(19.0)));
    let lc = verdict(&p, "lc");
    assert_eq!((lc.eligible, lc.code), (false, "outside_window"));
    assert_eq!(lc.reason, "Resets in 2 days; Token Maxing starts 10h before the reset.");
    let next = p.next.clone().unwrap();
    assert_eq!((next.account_name.as_str(), next.todo.as_str(), next.reset_at), ("RS Luc", "t1", T0 + HOUR));
    assert_eq!(p.idle, None);

    assert_eq!(
        f.tick(),
        Outcome::Started { todo: "t1".into(), thread: "thread-1".into(), account: "luc".into() }
    );
    let start = f.sim(|s| s.starts[0].clone());
    assert_eq!((start.account.as_str(), start.project.as_str(), start.resume), ("luc", "p1", None));
    // Rechecked against the provider for exactly the chosen account before it started.
    assert_eq!(f.sim(|s| s.live_reads.clone()), ["luc"]);
    // The to-do is linked and in progress; the claim names the account and the reset.
    assert_eq!(f.sim(|s| (s.todos[0].status.clone(), s.todos[0].thread.clone())), ("in_progress".into(), Some("thread-1".into())));
    let claim = f.claim().unwrap();
    assert_eq!((claim.account.as_str(), claim.reset_at, claim.remaining_at_start), ("luc", T0 + HOUR, 24.0));
    // One at a time: the second marked to-do waits, and LC is never used.
    for _ in 0..5 {
        f.sim(|s| s.now += 30);
        assert_eq!(f.tick(), Outcome::Running);
    }
    assert_eq!(f.sim(|s| s.starts.len()), 1);
    assert!(f.sim(|s| s.starts.iter().all(|x| x.account == "luc")));
    let p = f.plan();
    assert_eq!(p.idle.as_deref(), Some("One task at a time: \"Port the save system\" is running."));
    assert_eq!((item(&p, "t1").code, item(&p, "t1").reason.as_str(), p.next.clone()), ("running", "Running now.", None));
}
#[test]
fn the_window_is_configurable() {
    let f = luc_and_lc();
    f.on(&["lc", "luc"], &["t1"]);
    // 72 hours before the reset: LC (2 days) is inside too, but RS Luc still goes first (it resets sooner).
    f.settings(|s| s.hours_before_reset = 72.0);
    let p = f.plan();
    assert!(verdict(&p, "lc").eligible && verdict(&p, "luc").eligible);
    assert_eq!(p.next.unwrap().account, "luc");
    // 30 minutes of margin is not possible; one hour is the minimum, and RS Luc at exactly one hour is inside it.
    f.settings(|s| s.hours_before_reset = 1.0);
    assert!(verdict(&f.plan(), "luc").eligible);
    f.sim(|s| s.now -= 60);
    assert_eq!(verdict(&f.plan(), "luc").code, "outside_window");
}
#[test]
fn a_dry_run_decides_and_reports_but_starts_nothing() {
    let f = luc_and_lc();
    f.on(&["lc", "luc"], &["t1"]);
    f.settings(|s| s.dry_run = true);
    let Outcome::WouldStart(next) = f.tick() else { panic!("expected a dry-run decision") };
    assert_eq!((next.account.as_str(), next.todo.as_str()), ("luc", "t1"));
    assert_eq!(f.sim(|s| (s.starts.len(), s.patches.len(), s.live_reads.len())), (0, 0, 0));
    assert!(f.claim().is_none());
    assert_eq!(f.sim(|s| s.todos[0].status.clone()), "open");
    let log = f.state().log;
    assert_eq!(log.last().unwrap().text, "Dry run: would start \"Port the save system\" on RS Luc (24% left, resets in 1h).");
    // Repeating the same decision does not fill the log.
    f.tick();
    assert_eq!(f.state().log.len(), log.len());
}
#[test]
fn only_a_fresh_reliable_reading_starts_work() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1"]);
    // 5 minutes is the limit routing uses for "verified".
    f.set("luc", weekly(24.0, T0 + HOUR, 300));
    assert!(verdict(&f.plan(), "luc").eligible);
    f.set("luc", weekly(24.0, T0 + HOUR, 301));
    let v = f.plan();
    let v = verdict(&v, "luc");
    assert_eq!(v.code, "stale");
    assert_eq!(v.reason, "The last reading is 5m old (24% left then); a reading at most 5m old is needed.");
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    // A failed read (Claude's usage endpoint answering 429) is not a reading.
    f.set("luc", Reading::Unknown("Claude is limiting how often usage can be checked (HTTP 429)".into()));
    assert_eq!(verdict(&f.plan(), "luc").code, "unread");
    f.set("luc", Reading::AuthExpired);
    assert_eq!(verdict(&f.plan(), "luc").code, "sign_in");
    f.set("luc", Reading::Unmetered);
    assert_eq!(verdict(&f.plan(), "luc").code, "unmetered");
    // A reading with no reset time cannot place the window.
    f.set("luc", Reading::Known { windows: vec![UsageWindow { label: "All models".into(), window: "weekly".into(), used_percent: 76.0, resets_at: None }], age_s: 5 });
    assert_eq!(verdict(&f.plan(), "luc").code, "no_reset");
    // A reading taken before a reset that has passed since says nothing about the new window.
    f.set("luc", weekly(24.0, T0 - 60, 30));
    assert_eq!(verdict(&f.plan(), "luc").reason, "The last reading is from before the reset; waiting for a new one.");
    for _ in 0..3 {
        assert!(matches!(f.tick(), Outcome::Idle(_)));
    }
    assert_eq!(f.sim(|s| s.starts.len()), 0);
    // A disabled or deleted account is never used.
    f.set("luc", weekly(24.0, T0 + HOUR, 5));
    f.sim(|s| s.accounts[1].disabled = true);
    assert_eq!(verdict(&f.plan(), "luc").code, "disabled");
    f.on(&["ghost"], &["t1"]);
    assert_eq!(verdict(&f.plan(), "ghost").code, "missing");
}
#[test]
fn every_quota_window_is_respected_not_only_the_weekly_one() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1"]);
    let reading = |session: f64, weekly: f64, opus: f64| Reading::Known {
        windows: vec![
            window("Session", "session", session, T0 + 2 * HOUR),
            window("All models", "weekly", weekly, T0 + HOUR),
            window("Opus only", "weekly", opus, T0 + HOUR),
        ],
        age_s: 10,
    };
    // Plenty of weekly quota, but the 5-hour session window is at its reserve.
    f.set("luc", reading(4.0, 24.0, 60.0));
    let p = f.plan();
    let v = verdict(&p, "luc");
    assert_eq!((v.code, v.remaining, v.tightest.as_deref()), ("reserve", Some(4.0), Some("Session")));
    assert_eq!(v.reason, "4% left on Session; the 5% reserve is kept.");
    // The reset that decides the window is still the weekly one.
    assert_eq!(v.reset_at, Some(T0 + HOUR));
    // A model-scoped weekly window that is nearly used up counts the same way.
    f.set("luc", reading(80.0, 24.0, 8.0));
    let p = f.plan();
    let v = verdict(&p, "luc");
    assert_eq!((v.code, v.tightest.as_deref()), ("low_headroom", Some("Opus only")));
    assert_eq!(v.reason, "8% left on Opus only: less than 5 points above the 5% reserve.");
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    // Points routing already holds for scheduled runs and other runs in flight are not Token Maxing's to spend.
    f.set("luc", reading(80.0, 24.0, 60.0));
    f.sim(|s| s.accounts[1].held = 15.0);
    let p = f.plan();
    let v = verdict(&p, "luc");
    assert_eq!((v.code, v.budget), ("low_headroom", Some(4.0)));
    assert!(v.reason.contains("15 points held for other work"), "{}", v.reason);
    f.sim(|s| s.accounts[1].held = 10.0);
    assert_eq!(verdict(&f.plan(), "luc").budget, Some(9.0));
    assert!(matches!(f.tick(), Outcome::Started { .. }));
}
#[test]
fn the_reading_is_taken_again_from_the_provider_right_before_starting() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1"]);
    // The cached reading says 24% left; the provider now says 6%.
    f.sim(|s| {
        s.live.insert("luc".into(), weekly(6.0, T0 + HOUR, 0));
    });
    let Outcome::Idle(why) = f.tick() else { panic!("must not start") };
    assert_eq!(why, "RS Luc: 6% left on All models: less than 5 points above the 5% reserve.");
    assert_eq!(f.sim(|s| (s.starts.len(), s.live_reads.clone())), (0, vec!["luc".to_string()]));
    assert!(f.claim().is_none(), "the claim is released when the recheck refuses");
    assert_eq!(f.sim(|s| s.todos[0].status.clone()), "open");
    // The provider stops answering at the recheck: nothing starts on the older reading either.
    f.set("luc", weekly(24.0, T0 + HOUR, 20));
    f.sim(|s| {
        s.live.insert("luc".into(), Reading::Unknown("HTTP 429".into()));
    });
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    assert_eq!(f.sim(|s| s.starts.len()), 0);
    // The start uses the rechecked numbers.
    f.set("luc", weekly(24.0, T0 + HOUR, 20));
    f.sim(|s| {
        s.live.insert("luc".into(), weekly(21.0, T0 + HOUR, 0));
    });
    assert!(matches!(f.tick(), Outcome::Started { .. }));
    assert_eq!(f.claim().unwrap().remaining_at_start, 21.0);
}
#[test]
fn concurrent_ticks_start_exactly_one_task() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1", "t2"]);
    std::thread::scope(|scope| {
        for _ in 0..12 {
            scope.spawn(|| f.tick());
        }
    });
    assert_eq!(f.sim(|s| s.starts.len()), 1, "one start, however many ticks ran at once");
    assert_eq!(f.sim(|s| s.starts[0].todo.clone()), "t1");
    assert_eq!(f.state().windows[0].started, 1);
}
#[test]
fn a_second_process_cannot_claim_while_one_task_is_claimed() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1", "t2"]);
    let claim = |todo: &str| Claim {
        todo: todo.into(),
        title: todo.into(),
        project: "p1".into(),
        account: "luc".into(),
        thread: None,
        request_id: "r".into(),
        started_at: T0,
        reset_at: T0 + HOUR,
        remaining_at_start: 24.0,
    };
    // The claim file is created atomically: many simultaneous claimants, one winner (no in-process lock involved).
    let (dir, claim) = (f.dir(), &claim);
    let won: Vec<bool> = std::thread::scope(|scope| {
        let handles: Vec<_> = ["t1", "t2", "t1", "t2", "t1", "t2"]
            .into_iter()
            .map(|t| scope.spawn(move || acquire_claim(dir, &claim(t)).unwrap()))
            .collect();
        handles.into_iter().map(|h| h.join().unwrap()).collect()
    });
    assert_eq!(won.iter().filter(|w| **w).count(), 1);
    // While that foreign claim is fresh this process starts nothing.
    assert_eq!(f.tick(), Outcome::Running);
    assert_eq!(f.sim(|s| s.starts.len()), 0);
    // A claim that never got a thread (its process died mid-start) is dropped after two minutes, not kept forever.
    f.sim(|s| s.now += 121);
    assert_eq!(f.tick(), Outcome::Released("claim_dropped"));
    assert!(f.claim().is_none());
}
#[test]
fn a_running_task_stops_at_the_reserve_and_nothing_restarts_below_it() {
    let f = luc_and_lc();
    f.on(&["luc", "lc"], &["t1", "t2"]);
    f.settings(|s| s.max_task_points = 50.0);
    assert!(matches!(f.tick(), Outcome::Started { .. }));
    // Usage is read while it runs: 24 -> 17 -> 9 keeps going.
    for left in [17.0, 9.0] {
        f.sim(|s| s.now += 120);
        f.set("luc", weekly(left, T0 + HOUR, 15));
        assert_eq!(f.tick(), Outcome::Running);
    }
    assert!(f.sim(|s| s.stops.is_empty()));
    // 5% left is the reserve: stopped, on exactly that thread.
    f.sim(|s| s.now += 120);
    f.set("luc", weekly(5.0, T0 + HOUR, 15));
    assert_eq!(f.tick(), Outcome::Stopped("reserve"));
    assert_eq!(f.sim(|s| s.stops.clone()), ["thread-1"]);
    assert!(f.claim().is_none());
    let state = f.state();
    assert_eq!(state.items["t1"].status, "stopped");
    assert_eq!(state.items["t1"].note.as_deref(), Some("5% left; the 5% reserve is kept."));
    // Exhausted: nothing else starts on RS Luc, and LC (38%, 2 days) is not used as a fallback.
    for _ in 0..4 {
        f.sim(|s| s.now += 30);
        assert_eq!(f.tick(), Outcome::Idle("No selected subscription can be used right now.".into()));
    }
    assert_eq!(f.sim(|s| s.starts.len()), 1);
    let p = f.plan();
    assert_eq!(verdict(&p, "luc").code, "reserve");
    assert_eq!(verdict(&p, "lc").code, "outside_window");
    // The stopped to-do says where it stands instead of looking ready for another account.
    assert_eq!(item(&p, "t1").code, "bound_account");
    assert_eq!(item(&p, "t1").reason, "Started on RS Luc and only continues there; it is never moved to another account.");
}
#[test]
fn a_reading_past_the_reserve_or_fully_used_also_stops_it() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1"]);
    f.tick();
    // The provider reports more than 100% used (overage territory): treated as nothing left.
    f.set("luc", Reading::Known { windows: vec![UsageWindow { label: "All models".into(), window: "weekly".into(), used_percent: 104.0, resets_at: Some(T0 + HOUR) }], age_s: 5 });
    assert_eq!(f.tick(), Outcome::Stopped("reserve"));
    assert_eq!(f.plan().accounts[0].remaining, Some(0.0));
}
#[test]
fn a_running_task_stops_when_readings_go_stale_or_missing() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1"]);
    f.tick();
    // Ten minutes without a new reading is tolerated while running; more is not.
    f.set("luc", weekly(20.0, T0 + HOUR, 600));
    assert_eq!(f.tick(), Outcome::Running);
    f.set("luc", weekly(20.0, T0 + HOUR, 601));
    assert_eq!(f.tick(), Outcome::Stopped("stale"));
    assert_eq!(f.state().items["t1"].note.as_deref(), Some("The newest usage reading is 10m old."));
    // With no reading at all it is not continued.
    f.set("luc", Reading::Unknown("HTTP 429".into()));
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    // A fresh reading brings it back, once the stopped turn has had a minute to shut down: the same thread is
    // continued, on the same account.
    f.set("luc", weekly(20.0, T0 + HOUR, 10));
    assert_eq!(item(&f.plan(), "t1").code, "settling");
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    f.settle();
    assert_eq!(f.tick(), Outcome::Started { todo: "t1".into(), thread: "thread-1".into(), account: "luc".into() });
    assert_eq!(f.sim(|s| s.starts[1].resume.clone()), Some("thread-1".to_string()));
    f.set("luc", Reading::Unknown("HTTP 429".into()));
    assert_eq!(f.tick(), Outcome::Stopped("stale"));
}
#[test]
fn the_reset_stops_the_task_and_the_new_window_starts_from_zero() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1", "t2"]);
    f.settings(|s| {
        s.max_tasks_per_window = 1;
        s.max_task_minutes = 120;
    });
    f.tick();
    assert_eq!(f.state().windows, [WindowCount { account: "luc".into(), reset_at: T0 + HOUR, started: 1 }]);
    // One second before the reset it still runs; at the reset it stops, whatever the (old) reading says.
    f.sim(|s| s.now = T0 + HOUR - 1);
    f.set("luc", weekly(15.0, T0 + HOUR, 30));
    assert_eq!(f.tick(), Outcome::Running);
    f.sim(|s| s.now = T0 + HOUR);
    assert_eq!(f.tick(), Outcome::Stopped("reset"));
    assert_eq!(f.state().items["t1"].note.as_deref(), Some("The quota reset; normal routing is back."));
    // Right after the rollover only the pre-reset reading exists: nothing starts on it.
    f.sim(|s| s.now += 60);
    assert_eq!(verdict(&f.plan(), "luc").code, "stale");
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    // The new week: 100% left, resets in 7 days. Outside the window, so normal routing owns the account again.
    let next_reset = T0 + HOUR + 7 * DAY;
    f.set("luc", weekly(100.0, next_reset, 10));
    let p = f.plan();
    assert_eq!(verdict(&p, "luc").code, "outside_window");
    assert_eq!(p.next, None);
    assert_eq!(f.sim(|s| s.starts.len()), 1);
    // Ten hours before the next reset it opens again, and the per-window count does not carry over.
    f.sim(|s| s.now = next_reset - 9 * HOUR);
    f.set("luc", Reading::Known { windows: vec![window("All models", "weekly", 40.0, next_reset)], age_s: 10 });
    assert_eq!(f.tick(), Outcome::Started { todo: "t1".into(), thread: "thread-1".into(), account: "luc".into() });
    assert_eq!(f.state().windows, [WindowCount { account: "luc".into(), reset_at: next_reset, started: 1 }]);
}
#[test]
fn a_reading_that_shows_the_new_window_stops_a_task_started_in_the_old_one() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1"]);
    f.tick();
    // The provider rolled over a little earlier than announced: the task belongs to a window that is gone.
    f.sim(|s| s.now = T0 + HOUR - 120);
    f.set("luc", weekly(24.0, T0 + HOUR - 300, 20));
    assert_eq!(f.tick(), Outcome::Stopped("reset"));
}
#[test]
fn it_yields_to_interactive_work_and_continues_only_in_the_same_thread_on_the_same_account() {
    let f = luc_and_lc();
    f.on(&["luc", "lc"], &["t1"]);
    f.settings(|s| s.hours_before_reset = 72.0);
    // Denis is working on RS Luc: nothing starts there. LC is inside the 72h window and free, so it takes the task.
    f.sim(|s| s.accounts[1].interactive = 1);
    let p = f.plan();
    assert_eq!((verdict(&p, "luc").code, verdict(&p, "luc").reason.as_str()), ("interactive", "You are working on this account right now."));
    assert_eq!(f.tick(), Outcome::Started { todo: "t1".into(), thread: "thread-1".into(), account: "lc".into() });
    // He starts a turn on LC while it runs: the task is stopped at once.
    f.sim(|s| s.accounts[0].interactive = 1);
    assert_eq!(f.tick(), Outcome::Stopped("yield"));
    assert_eq!(f.sim(|s| s.stops.clone()), ["thread-1"]);
    // RS Luc becomes free, LC stays busy: the task is NOT moved over to RS Luc.
    f.sim(|s| s.accounts[1].interactive = 0);
    f.settle();
    let p = f.plan();
    assert!(verdict(&p, "luc").eligible);
    assert_eq!((p.next.clone(), item(&p, "t1").code), (None, "bound_account"));
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    // LC is free again: continued in the same thread, on LC.
    f.sim(|s| s.accounts[0].interactive = 0);
    assert_eq!(f.tick(), Outcome::Started { todo: "t1".into(), thread: "thread-1".into(), account: "lc".into() });
    let resumed = f.sim(|s| s.starts[1].clone());
    assert_eq!((resumed.resume.as_deref(), resumed.account.as_str()), (Some("thread-1"), "lc"));
    assert!(resumed.prompt.starts_with("Token Maxing: continue this to-do"));
    assert_eq!(f.sim(|s| s.threads.len()), 1, "no duplicate thread for the same to-do");
    // Continuing is bounded too.
    for _ in 0..MAX_RESUMES {
        f.sim(|s| s.accounts[0].interactive = 1);
        f.tick();
        f.sim(|s| s.accounts[0].interactive = 0);
        f.settle();
        f.tick();
    }
    assert_eq!(item(&f.plan(), "t1").code, "resume_cap");
    assert_eq!(f.sim(|s| s.starts.len()), 1 + MAX_RESUMES as usize);
}
#[test]
fn each_task_has_a_time_budget_a_usage_budget_and_a_cap_per_window() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1", "t2"]);
    f.sim(|s| s.accounts[1].reading = weekly(60.0, T0 + 9 * HOUR, 10));
    f.settings(|s| {
        s.max_task_minutes = 30;
        s.max_task_points = 8.0;
        s.max_tasks_per_window = 2;
    });
    // Usage budget: 60 -> 53 is inside 8 points, 52 is not.
    f.tick();
    f.set("luc", weekly(53.0, T0 + 9 * HOUR, 10));
    assert_eq!(f.tick(), Outcome::Running);
    f.set("luc", weekly(52.0, T0 + 9 * HOUR, 10));
    assert_eq!(f.tick(), Outcome::Stopped("usage_budget"));
    // t1 continues (second start of this window); its time budget is 30 minutes.
    f.settle();
    assert!(matches!(f.tick(), Outcome::Started { .. }));
    f.sim(|s| s.now += 29 * 60);
    assert_eq!(f.tick(), Outcome::Running);
    f.sim(|s| s.now += 60);
    assert_eq!(f.tick(), Outcome::Stopped("time_budget"));
    // Two starts were made before this reset: that is the cap, although 52% is left.
    let p = f.plan();
    assert_eq!((verdict(&p, "luc").code, verdict(&p, "luc").reason.as_str()), ("window_cap", "2 tasks were already started before this reset (the limit)."));
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    assert_eq!(f.sim(|s| s.starts.len()), 2);
}
#[test]
fn approvals_stay_with_the_owner_and_the_autonomy_policy_is_respected() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1", "t2"]);
    // Master Chief autonomy is "propose", or the project is not on the allowed list: nothing starts there.
    f.sim(|s| s.projects[0].hold = Some("autonomy mode is propose".into()));
    let p = f.plan();
    assert_eq!((item(&p, "t1").code, item(&p, "t1").reason.as_str()), ("autonomy", "Autonomy policy: autonomy mode is propose."));
    // The next marked to-do, in an allowed project, goes instead.
    assert_eq!(f.tick(), Outcome::Started { todo: "t2".into(), thread: "thread-1".into(), account: "luc".into() });
    // The agent asks for approval: Token Maxing neither answers nor stops it; the to-do waits for the owner.
    f.sim(|s| s.threads.get_mut("thread-1").unwrap().pending = true);
    assert_eq!(f.tick(), Outcome::Released("waiting_user"));
    assert!(f.sim(|s| s.stops.is_empty()));
    assert_eq!(f.sim(|s| s.threads["thread-1"].pending), true);
    let p = f.plan();
    assert_eq!((item(&p, "t2").code, item(&p, "t2").reason.as_str()), ("waiting_user", "Waiting for your answer in its thread."));
    // It is not started a second time while it waits.
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    assert_eq!(f.sim(|s| s.starts.len()), 1);
    // The rules given to the agent forbid destructive and outward actions.
    let prompt = f.sim(|s| s.starts[0].prompt.clone());
    for rule in ["Never send, publish, post, deploy, push, merge, pay, delete data", "Do not start other threads", "local and reversible", "To-do: Write importer tests", "Details for Write importer tests"] {
        assert!(prompt.contains(rule), "missing {rule:?} in {prompt}");
    }
}
#[test]
fn to_dos_run_in_priority_order_and_never_twice_or_into_other_work() {
    let f = luc_and_lc();
    f.sim(|s| s.todos.push(todo("t3", "Tidy the docs", "p1")));
    // t2 first, by the owner's order.
    f.on(&["luc"], &["t2", "t3", "t1", "missing"]);
    assert_eq!(f.plan().next.unwrap().todo, "t2");
    // Someone else already works on t2 (a thread is linked to it): skipped, never duplicated.
    f.sim(|s| {
        s.todos[1].status = "in_progress".into();
        s.todos[1].thread = Some("someone-else".into());
    });
    let p = f.plan();
    assert_eq!((item(&p, "t2").code, item(&p, "t2").reason.as_str()), ("in_progress", "Already being worked on in another thread."));
    // Another thread is running in project p1: t3 and t1 would collide with it.
    f.sim(|s| s.projects[0].busy = 1);
    let p = f.plan();
    assert_eq!((item(&p, "t3").code, item(&p, "t1").code, item(&p, "missing").code), ("project_busy", "project_busy", "gone"));
    assert_eq!(p.idle.as_deref(), Some("No marked to-do can start right now."));
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    f.sim(|s| s.projects[0].busy = 0);
    assert_eq!(f.tick(), Outcome::Started { todo: "t3".into(), thread: "thread-1".into(), account: "luc".into() });
    // Finished: the to-do goes to the owner for review and is not picked again; the next one starts.
    f.sim(|s| s.threads.get_mut("thread-1").unwrap().status = "done".into());
    assert_eq!(f.tick(), Outcome::Finished);
    assert_eq!(f.sim(|s| s.todos[2].status.clone()), "needs_review");
    assert_eq!(item(&f.plan(), "t3").code, "finished");
    assert_eq!(f.tick(), Outcome::Started { todo: "t1".into(), thread: "thread-2".into(), account: "luc".into() });
    // A closed or unprojected to-do is never started.
    f.sim(|s| {
        s.todos[1] = TodoInput { status: "done".into(), ..todo("t2", "x", "p2") };
        s.todos.push(TodoInput { project: None, ..todo("t4", "No project", "") });
    });
    f.settings(|s| s.marks.push("t4".into()));
    let p = f.plan();
    assert_eq!((item(&p, "t2").code, item(&p, "t4").code), ("closed", "no_project"));
}
#[test]
fn a_failed_run_ends_there_with_no_other_account_and_no_endless_retries() {
    let f = luc_and_lc();
    f.on(&["luc", "lc"], &["t1"]);
    f.settings(|s| s.hours_before_reset = 72.0);
    for attempt in 1..=MAX_FAILURES {
        assert_eq!(f.tick(), Outcome::Started { todo: "t1".into(), thread: "thread-1".into(), account: "luc".into() }, "attempt {attempt}");
        // The turn fails (for example the provider's usage limit): nothing is continued anywhere.
        f.sim(|s| s.threads.get_mut("thread-1").unwrap().status = "failed".into());
        assert_eq!(f.tick(), Outcome::Released("failed"));
    }
    let p = f.plan();
    assert_eq!((item(&p, "t1").code, item(&p, "t1").reason.as_str()), ("failed", "Failed 2 times; it needs a look."));
    assert!(matches!(f.tick(), Outcome::Idle(_)));
    assert!(f.sim(|s| s.starts.iter().all(|x| x.account == "luc")), "LC was eligible the whole time and never used");
    assert_eq!(f.sim(|s| s.threads.len()), 1);
}
#[test]
fn pause_and_off_stop_the_running_task_and_a_user_stop_is_final() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1", "t2"]);
    f.tick();
    f.settings(|s| s.paused = true);
    assert_eq!(f.tick(), Outcome::Stopped("paused"));
    assert_eq!(f.tick(), Outcome::Idle("Paused.".into()));
    assert_eq!(f.sim(|s| s.starts.len()), 1);
    // Resuming picks the same to-do up again.
    f.settings(|s| s.paused = false);
    f.settle();
    assert!(matches!(f.tick(), Outcome::Started { .. }));
    // Turned off while a task runs: stopped on the next tick, then nothing at all.
    f.settings(|s| s.enabled = false);
    assert_eq!(f.tick(), Outcome::Stopped("turned_off"));
    assert_eq!(f.tick(), Outcome::Off);
    // Deselecting the subscription does the same.
    f.settings(|s| s.enabled = true);
    f.settle();
    assert!(matches!(f.tick(), Outcome::Started { .. }));
    f.settings(|s| s.accounts.clear());
    assert_eq!(f.tick(), Outcome::Stopped("deselected"));
    assert_eq!(f.tick(), Outcome::Idle("No subscription is selected.".into()));
    // The owner pressing Stop in the thread is respected: Token Maxing does not start it again.
    f.on(&["luc"], &["t2"]);
    let Outcome::Started { thread, .. } = f.tick() else { panic!("t2 should start") };
    f.sim(|s| s.threads.get_mut(&thread).unwrap().status = "interrupted".into());
    assert_eq!(f.tick(), Outcome::Released("stopped_by_user"));
    assert_eq!(item(&f.plan(), "t2").code, "stopped_by_user");
    assert!(matches!(f.tick(), Outcome::Idle(_)));
}
#[test]
fn unreadable_files_stop_everything_instead_of_guessing() {
    let f = luc_and_lc();
    f.on(&["luc"], &["t1"]);
    fs::write(f.dir().join(SETTINGS_FILE), "{ not json").unwrap();
    assert!(matches!(f.tick(), Outcome::Error(_)));
    assert_eq!(f.sim(|s| s.starts.len()), 0);
    assert_eq!(fs::read_to_string(f.dir().join(SETTINGS_FILE)).unwrap(), "{ not json", "left untouched");
    // An out-of-range value written by hand is refused the same way.
    fs::write(f.dir().join(SETTINGS_FILE), r#"{"enabled":true,"dryRun":false,"reservePercent":0,"accounts":["luc"],"marks":["t1"]}"#).unwrap();
    assert!(matches!(f.tick(), Outcome::Error(_)));
    assert_eq!(f.sim(|s| s.starts.len()), 0);
}
