//! Start time of the current macOS console login session, and of arbitrary processes.
//!
//! A WindowServer crash logs the user out and back in without a reboot. Processes detached from
//! the GUI (`setsid`, reparented to launchd) survive that, but they stay bound to the old login
//! session and can no longer reach per-session services (Keychain, CFPreferences). `loginwindow`
//! is relaunched at every login, so its start time is the start of the current login session.
//! A process that started more than a small margin before that predates the session.
use std::time::{Duration, SystemTime, UNIX_EPOCH};

/// A process must start this much before the login session to count as predating it, so clock
/// rounding and the ordering of processes started during login never read as stale.
pub(crate) const LOGIN_MARGIN: Duration = Duration::from_secs(2);

/// True only when the process started more than `LOGIN_MARGIN` before the login session began.
pub(crate) fn predates_login_session(process_start: SystemTime, login_start: SystemTime) -> bool {
    match login_start.duration_since(process_start) {
        Ok(gap) => gap > LOGIN_MARGIN,
        Err(_) => false,
    }
}

/// Milliseconds since the Unix epoch, for structured log lines.
pub(crate) fn epoch_ms(t: SystemTime) -> u64 {
    t.duration_since(UNIX_EPOCH).map_or(0, |d| d.as_millis() as u64)
}

#[cfg(target_os = "macos")]
fn bsd_info(pid: u32) -> Option<libc::proc_bsdinfo> {
    let mut info: libc::proc_bsdinfo = unsafe { std::mem::zeroed() };
    let size = std::mem::size_of::<libc::proc_bsdinfo>() as libc::c_int;
    let n = unsafe {
        libc::proc_pidinfo(
            pid as libc::c_int,
            libc::PROC_PIDTBSDINFO,
            0,
            &mut info as *mut _ as *mut libc::c_void,
            size,
        )
    };
    (n == size).then_some(info)
}

#[cfg(target_os = "macos")]
fn start_time(info: &libc::proc_bsdinfo) -> Option<SystemTime> {
    if info.pbi_start_tvsec == 0 {
        return None;
    }
    Some(UNIX_EPOCH + Duration::new(info.pbi_start_tvsec, (info.pbi_start_tvusec as u32).saturating_mul(1000)))
}

/// When `pid` started, or None when the process is gone or cannot be inspected.
#[cfg(target_os = "macos")]
pub(crate) fn process_started(pid: u32) -> Option<SystemTime> {
    start_time(&bsd_info(pid)?)
}
#[cfg(not(target_os = "macos"))]
pub(crate) fn process_started(_pid: u32) -> Option<SystemTime> {
    None
}

#[cfg(target_os = "macos")]
fn all_pids() -> Vec<libc::pid_t> {
    // Unlike `proc_listpids`, `proc_listallpids` returns a pid COUNT (not bytes) from both calls.
    let count = unsafe { libc::proc_listallpids(std::ptr::null_mut(), 0) };
    if count <= 0 {
        return vec![];
    }
    // Leave room for processes that start between the two calls.
    let mut pids = vec![0 as libc::pid_t; count as usize + 64];
    let got = unsafe {
        libc::proc_listallpids(
            pids.as_mut_ptr() as *mut libc::c_void,
            (pids.len() * std::mem::size_of::<libc::pid_t>()) as libc::c_int,
        )
    };
    if got <= 0 {
        return vec![];
    }
    pids.truncate(got as usize);
    pids.retain(|p| *p > 0);
    pids
}

#[cfg(target_os = "macos")]
fn comm_is(info: &libc::proc_bsdinfo, name: &str) -> bool {
    let bytes: Vec<u8> = info.pbi_comm.iter().take_while(|c| **c != 0).map(|c| *c as u8).collect();
    bytes == name.as_bytes()
}

/// Start of the current console login session: the newest `loginwindow` owned by this uid.
#[cfg(target_os = "macos")]
pub(crate) fn console_login_started() -> Option<SystemTime> {
    let uid = unsafe { libc::getuid() };
    all_pids()
        .into_iter()
        .filter_map(|pid| bsd_info(pid as u32))
        .filter(|i| i.pbi_uid == uid && comm_is(i, "loginwindow"))
        .filter_map(|i| start_time(&i))
        .max()
}
#[cfg(not(target_os = "macos"))]
pub(crate) fn console_login_started() -> Option<SystemTime> {
    None
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(secs: u64) -> SystemTime {
        UNIX_EPOCH + Duration::from_secs(secs)
    }

    #[test]
    fn process_started_well_before_login_is_stale() {
        assert!(predates_login_session(at(1_000), at(2_000)));
        assert!(predates_login_session(at(1_000), at(1_003)));
    }

    #[test]
    fn process_started_after_login_is_not_stale() {
        assert!(!predates_login_session(at(2_000), at(1_000)));
        assert!(!predates_login_session(at(1_000), at(1_000)));
    }

    #[test]
    fn process_within_the_margin_is_not_stale() {
        assert!(!predates_login_session(at(1_999), at(2_000)));
        assert!(!predates_login_session(at(1_998), at(2_000))); // exactly the margin
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn own_process_start_time_is_known_and_recent() {
        let t = process_started(std::process::id()).expect("own start time");
        assert!(t <= SystemTime::now());
        assert!(process_started(u32::MAX - 1).is_none());
    }

    /// loginwindow exists in any logged-in GUI session; headless runners legitimately report None.
    #[cfg(target_os = "macos")]
    #[test]
    fn console_login_start_is_not_in_the_future() {
        if let Some(t) = console_login_started() {
            assert!(t <= SystemTime::now());
            eprintln!("console_login_started_ms={}", epoch_ms(t));
        }
    }
}
