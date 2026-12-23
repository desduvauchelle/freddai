//! Mechanism proof: the turn-end watchdog kill takes down a dev server that stayed in the agent's process
//! group, but not one that moved to its own session. Also covers `watchdog::listeners_in_group`.
#[cfg(unix)]
mod unix {
    use std::{
        net::{SocketAddr, TcpListener, TcpStream},
        os::unix::process::CommandExt,
        process::{Command, Stdio},
        time::{Duration, Instant},
    };

    #[test]
    #[ignore]
    fn watchdog_worker() {
        let group = std::env::var("FREDDAI_TEST_GROUP")
            .unwrap()
            .parse()
            .unwrap();
        freddai_core::watchdog::watch(std::io::stdin(), group);
    }

    fn free_port() -> u16 {
        TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port()
    }
    fn open(port: u16) -> bool {
        let a: SocketAddr = ([127, 0, 0, 1], port).into();
        TcpStream::connect_timeout(&a, Duration::from_millis(200)).is_ok()
    }
    fn wait_for(f: impl Fn() -> bool, secs: u64) -> bool {
        let end = Instant::now() + Duration::from_secs(secs);
        while Instant::now() < end {
            if f() {
                return true;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        f()
    }

    /// Kills everything this test started, even when an assertion fails.
    struct Fixture {
        parent: std::process::Child,
        port_a: u16,
        port_b: u16,
    }
    impl Fixture {
        fn start() -> Self {
            let (port_a, port_b) = (free_port(), free_port());
            let script = r#"python3 -m http.server "$1" --bind 127.0.0.1 >/dev/null 2>&1 &
python3 -c 'import os,sys; os.setsid(); os.execvp("python3", ["python3","-m","http.server",sys.argv[1],"--bind","127.0.0.1"])' "$2" >/dev/null 2>&1 &
sleep 60"#;
            let parent = Command::new("sh")
                .args(["-c", script, "sh", &port_a.to_string(), &port_b.to_string()])
                .stdin(Stdio::null())
                .stdout(Stdio::null())
                .stderr(Stdio::null())
                .process_group(0)
                .spawn()
                .unwrap();
            let f = Self {
                parent,
                port_a,
                port_b,
            };
            assert!(
                wait_for(|| open(port_a) && open(port_b), 10),
                "servers did not start"
            );
            f
        }
        fn group(&self) -> u32 {
            self.parent.id()
        }
    }
    impl Drop for Fixture {
        fn drop(&mut self) {
            unsafe { libc::kill(-(self.parent.id() as i32), libc::SIGKILL) };
            let _ = self.parent.wait();
            // Server B is its own session leader: its pgid == its pid. Find it by port and kill that group.
            if let Ok(o) = Command::new("/usr/sbin/lsof")
                .args([
                    "-nP",
                    &format!("-iTCP:{}", self.port_b),
                    "-sTCP:LISTEN",
                    "-t",
                ])
                .output()
            {
                for pid in String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .filter_map(|l| l.parse::<i32>().ok())
                {
                    unsafe {
                        if libc::getpgid(pid) == pid {
                            libc::kill(-pid, libc::SIGKILL);
                        }
                    }
                }
            }
        }
    }

    #[test]
    fn group_kill_takes_same_group_server_but_not_setsid_server() {
        let f = Fixture::start();
        // Same mechanics as watchdog::Guard: helper with a piped stdin lease; dropping the lease runs the kill.
        let mut watcher = Command::new(std::env::current_exe().unwrap())
            .args(["--ignored", "--exact", "unix::watchdog_worker"])
            .env("FREDDAI_TEST_GROUP", f.group().to_string())
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        assert!(open(f.port_a) && open(f.port_b));
        drop(watcher.stdin.take());
        let _ = watcher.wait();
        assert!(
            wait_for(|| !open(f.port_a), 3),
            "server A (same group) should have been killed"
        );
        std::thread::sleep(Duration::from_secs(2));
        assert!(open(f.port_b), "server B (own session) should survive");
    }

    #[test]
    fn listeners_in_group_reports_same_group_server_only() {
        let f = Fixture::start();
        let l = freddai_core::watchdog::listeners_in_group(f.group());
        assert!(
            l.iter()
                .any(|(_, port, cmd)| *port == f.port_a && cmd.to_lowercase().contains("python")),
            "{l:?}"
        );
        assert!(!l.iter().any(|(_, port, _)| *port == f.port_b), "{l:?}");
    }
}
