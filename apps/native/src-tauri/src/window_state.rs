//! Local native window geometry, independent of accounts and webview storage.
use serde::{Deserialize, Serialize};
use std::{
    collections::HashMap,
    fs,
    path::PathBuf,
    sync::{Arc, Condvar, Mutex, OnceLock},
    time::{Duration, Instant},
};
use tauri::{PhysicalPosition, PhysicalSize, WebviewWindow};

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub(crate) struct Rect {
    pub(crate) x: i32,
    pub(crate) y: i32,
    pub(crate) width: u32,
    pub(crate) height: u32,
}

fn fits(r: Rect, area: Rect) -> bool {
    r.width > 0
        && r.height > 0
        && r.x >= area.x
        && r.y >= area.y
        && i64::from(r.x) + i64::from(r.width) <= i64::from(area.x) + i64::from(area.width)
        && i64::from(r.y) + i64::from(r.height) <= i64::from(area.y) + i64::from(area.height)
}

pub(crate) fn recover(r: Rect, areas: &[Rect], primary: usize) -> Rect {
    if areas.iter().any(|a| fits(r, *a)) {
        return r;
    }
    let Some(area) = areas.get(primary).or_else(|| areas.first()) else {
        return r;
    };
    let width = r.width.max(1).min(area.width);
    let height = r.height.max(1).min(area.height);
    Rect {
        x: area.x + ((area.width - width) / 2) as i32,
        y: area.y + ((area.height - height) / 2) as i32,
        width,
        height,
    }
}

pub(crate) fn geometry(window: &WebviewWindow) -> Option<Rect> {
    let pos = window.outer_position().ok()?;
    let size = window.outer_size().ok()?;
    Some(Rect {
        x: pos.x,
        y: pos.y,
        width: size.width,
        height: size.height,
    })
}

pub(crate) fn areas(window: &WebviewWindow) -> Option<(Vec<Rect>, usize)> {
    let monitors = window.available_monitors().ok()?;
    let primary = window.primary_monitor().ok().flatten();
    let index = monitors
        .iter()
        .position(|m| {
            primary
                .as_ref()
                .is_some_and(|p| p.position() == m.position())
        })
        .unwrap_or(0);
    Some((
        monitors
            .iter()
            .map(|m| {
                let a = m.work_area();
                Rect {
                    x: a.position.x,
                    y: a.position.y,
                    width: a.size.width,
                    height: a.size.height,
                }
            })
            .collect(),
        index,
    ))
}

pub(crate) fn apply(window: &WebviewWindow, rect: Rect) {
    // Saved bounds include decorations; set_size takes the inner size.
    let border = window
        .outer_size()
        .ok()
        .zip(window.inner_size().ok())
        .map(|(o, i)| {
            (
                o.width.saturating_sub(i.width),
                o.height.saturating_sub(i.height),
            )
        })
        .unwrap_or_default();
    let _ = window.set_size(PhysicalSize::new(
        rect.width.saturating_sub(border.0).max(1),
        rect.height.saturating_sub(border.1).max(1),
    ));
    let _ = window.set_position(PhysicalPosition::new(rect.x, rect.y));
}

// ---- Shared event hub -------------------------------------------------------------------------
// One worker thread serves every tracked window. Window events schedule a debounced (trailing)
// wake for that window's handler; display reconfiguration wakes every handler. No per-window
// threads and no idle ticking on macOS.

/// Quiet period after the last event before a handler runs.
const DEBOUNCE: Duration = Duration::from_millis(300);
/// Non-macOS only: no display-change callback is wired there, so check for display changes slowly.
#[cfg(not(target_os = "macos"))]
const DISPLAY_FALLBACK: Duration = Duration::from_secs(10);
const DISPLAYS: &str = "\0displays";

#[derive(Clone, Copy, Debug, PartialEq)]
pub(crate) enum Wake {
    /// The window (or its geometry) changed.
    Changed,
    /// The set of displays may have changed.
    Displays,
}

pub(crate) type Handler = Arc<dyn Fn(Wake) + Send + Sync>;

/// Pure trailing-debounce bookkeeping: keys become due `delay` after their last `touch`.
#[derive(Default)]
pub(crate) struct Schedule {
    due: HashMap<String, Instant>,
}
impl Schedule {
    pub(crate) fn touch(&mut self, key: &str, now: Instant, delay: Duration) {
        self.due.insert(key.to_owned(), now + delay);
    }
    pub(crate) fn take_due(&mut self, now: Instant) -> Vec<String> {
        let ready: Vec<String> = self
            .due
            .iter()
            .filter(|(_, at)| **at <= now)
            .map(|(k, _)| k.clone())
            .collect();
        for key in &ready {
            self.due.remove(key);
        }
        ready
    }
    pub(crate) fn next(&self) -> Option<Instant> {
        self.due.values().copied().min()
    }
    pub(crate) fn forget(&mut self, key: &str) {
        self.due.remove(key);
    }
}

#[derive(Default)]
struct HubState {
    handlers: HashMap<String, Handler>,
    schedule: Schedule,
}
struct Hub {
    state: Mutex<HubState>,
    wake: Condvar,
}

fn hub() -> &'static Hub {
    static HUB: OnceLock<&'static Hub> = OnceLock::new();
    HUB.get_or_init(|| {
        let hub: &'static Hub = Box::leak(Box::new(Hub {
            state: Mutex::default(),
            wake: Condvar::new(),
        }));
        std::thread::spawn(move || hub.run());
        #[cfg(target_os = "macos")]
        display_callback::register();
        hub
    })
}

impl Hub {
    fn run(&self) {
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            let now = Instant::now();
            #[allow(unused_mut)] // only the non-macOS display fallback pushes onto it
            let mut due = state.schedule.take_due(now);
            if due.is_empty() {
                let next = state
                    .schedule
                    .next()
                    .map(|at| at.saturating_duration_since(now));
                #[cfg(target_os = "macos")]
                let timeout = next;
                #[cfg(not(target_os = "macos"))]
                let timeout = Some(next.map_or(DISPLAY_FALLBACK, |n| n.min(DISPLAY_FALLBACK)));
                let timed_out = match timeout {
                    Some(t) => {
                        let (g, r) = self
                            .wake
                            .wait_timeout(state, t)
                            .unwrap_or_else(|e| e.into_inner());
                        state = g;
                        r.timed_out()
                    }
                    None => {
                        state = self.wake.wait(state).unwrap_or_else(|e| e.into_inner());
                        false
                    }
                };
                #[cfg(not(target_os = "macos"))]
                if timed_out && state.schedule.next().is_none_or(|at| at > Instant::now()) {
                    due.push(DISPLAYS.to_owned());
                }
                #[cfg(target_os = "macos")]
                let _ = timed_out;
                if due.is_empty() {
                    continue;
                }
            }
            let mut jobs: Vec<(Handler, Wake)> = vec![];
            for key in due {
                if key == DISPLAYS {
                    jobs.extend(state.handlers.values().map(|h| (h.clone(), Wake::Displays)));
                } else if let Some(h) = state.handlers.get(&key) {
                    jobs.push((h.clone(), Wake::Changed));
                }
            }
            drop(state);
            for (handler, wake) in jobs {
                handler(wake);
            }
            state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        }
    }
}

/// Registers (or replaces) the handler for `key`.
pub(crate) fn register(key: &str, handler: Handler) {
    hub()
        .state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .handlers
        .insert(key.to_owned(), handler);
}
pub(crate) fn unregister(key: &str) {
    let mut state = hub().state.lock().unwrap_or_else(|e| e.into_inner());
    state.handlers.remove(key);
    state.schedule.forget(key);
}
/// Runs `key`'s handler once events stop arriving for the debounce period.
pub(crate) fn schedule(key: &str) {
    let hub = hub();
    hub.state
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .schedule
        .touch(key, Instant::now(), DEBOUNCE);
    hub.wake.notify_one();
}
/// Display configuration changed: every handler runs with `Wake::Displays` after the debounce.
pub(crate) fn notify_displays() {
    schedule(DISPLAYS);
}

/// True for window events that can change a window's geometry or the monitor it sits on.
pub(crate) fn is_geometry_event(event: &tauri::WindowEvent) -> bool {
    matches!(
        event,
        tauri::WindowEvent::Moved(_)
            | tauri::WindowEvent::Resized(_)
            | tauri::WindowEvent::ScaleFactorChanged { .. }
    )
}

#[cfg(target_os = "macos")]
mod display_callback {
    use std::ffi::c_void;
    const BEGIN_CONFIGURATION: u32 = 1; // kCGDisplayBeginConfigurationFlag
    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        fn CGDisplayRegisterReconfigurationCallback(
            callback: extern "C" fn(u32, u32, *mut c_void),
            user: *mut c_void,
        ) -> i32;
    }
    extern "C" fn on_reconfigure(_display: u32, flags: u32, _user: *mut c_void) {
        // Called once at the start and once per display when the change completes.
        if flags & BEGIN_CONFIGURATION == 0 {
            super::notify_displays();
        }
    }
    pub(super) fn register() {
        let status = unsafe {
            CGDisplayRegisterReconfigurationCallback(on_reconfigure, std::ptr::null_mut())
        };
        if status != 0 {
            eprintln!(
                "{}",
                serde_json::json!({"event": "window_state.display_callback_failed", "status": status})
            );
        }
    }
}

struct Tracked {
    last_saved: Option<Rect>,
    previous_areas: (Vec<Rect>, usize),
}

/// Same body the old 1 s loop ran: skip while minimized/maximized/fullscreen, recover on display
/// change, save when the rect changed.
fn sync(window: &WebviewWindow, path: &std::path::Path, tracked: &mut Tracked) {
    if window.is_minimized().unwrap_or(true)
        || window.is_maximized().unwrap_or(true)
        || window.is_fullscreen().unwrap_or(true)
    {
        return;
    }
    let Some(mut rect) = geometry(window) else {
        return;
    };
    let Some(current_areas) = areas(window) else {
        return;
    };
    if current_areas != tracked.previous_areas {
        rect = recover(rect, &current_areas.0, current_areas.1);
        apply(window, rect);
        tracked.previous_areas = current_areas.clone();
    }
    if !current_areas.0.is_empty() && Some(rect) != tracked.last_saved {
        let temporary = path.with_extension("json.tmp");
        if let Ok(bytes) = serde_json::to_vec(&rect) {
            if fs::write(&temporary, bytes).is_ok() && fs::rename(&temporary, path).is_ok() {
                tracked.last_saved = Some(rect);
            }
        }
    }
}

pub fn install(window: WebviewWindow, root: PathBuf) {
    let path = root.join("window-state.json");
    let saved = fs::read(&path)
        .ok()
        .and_then(|bytes| serde_json::from_slice::<Rect>(&bytes).ok())
        .filter(|r| r.width > 0 && r.height > 0);
    let previous_areas = areas(&window).unwrap_or_default();
    if let Some(rect) = saved.or_else(|| geometry(&window)) {
        apply(&window, recover(rect, &previous_areas.0, previous_areas.1));
    }
    let _ = window.show();
    // Geometry events schedule a debounced save; display changes (also while idle) wake every
    // tracked window. Do not fight intentional window dragging: only recover when displays change.
    let key = format!("window-state:{}", window.label());
    let tracked = Mutex::new(Tracked {
        last_saved: saved,
        previous_areas,
    });
    let handle = window.clone();
    register(
        &key,
        Arc::new(move |_wake| {
            sync(
                &handle,
                &path,
                &mut tracked.lock().unwrap_or_else(|e| e.into_inner()),
            )
        }),
    );
    window.on_window_event(move |event| {
        if is_geometry_event(event) {
            schedule(&key);
        } else if matches!(event, tauri::WindowEvent::Destroyed) {
            unregister(&key);
        }
    });
}

#[cfg(test)]
mod hub_tests {
    use super::*;
    #[test]
    fn trailing_debounce_only_fires_after_quiet_period() {
        let (t0, d) = (Instant::now(), Duration::from_millis(300));
        let mut s = Schedule::default();
        s.touch("a", t0, d);
        s.touch("a", t0 + Duration::from_millis(200), d); // a new event pushes the deadline out
        assert!(s.take_due(t0 + Duration::from_millis(400)).is_empty());
        assert_eq!(s.next(), Some(t0 + Duration::from_millis(500)));
        assert_eq!(s.take_due(t0 + Duration::from_millis(500)), ["a"]);
        assert!(s.take_due(t0 + Duration::from_secs(5)).is_empty() && s.next().is_none());
    }
    #[test]
    fn keys_debounce_independently_and_forget_cancels() {
        let (t0, d) = (Instant::now(), Duration::from_millis(300));
        let mut s = Schedule::default();
        s.touch("a", t0, d);
        s.touch("b", t0 + Duration::from_millis(100), d);
        assert_eq!(s.take_due(t0 + d), ["a"]);
        s.forget("b");
        assert!(s.take_due(t0 + Duration::from_secs(1)).is_empty());
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const INTERNAL: Rect = Rect {
        x: 0,
        y: 25,
        width: 1440,
        height: 850,
    };
    #[test]
    fn keeps_visible_bounds_including_negative_display_coordinates() {
        let external = Rect {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let r = Rect {
            x: -1800,
            y: 100,
            width: 1100,
            height: 760,
        };
        assert_eq!(recover(r, &[INTERNAL, external], 0), r);
    }
    #[test]
    fn disconnected_display_recenters_and_shrinks() {
        let r = Rect {
            x: 2000,
            y: 100,
            width: 1800,
            height: 1000,
        };
        assert_eq!(recover(r, &[INTERNAL], 0), INTERNAL);
    }
    #[test]
    fn partial_offscreen_window_is_centered_inside_work_area() {
        let r = Rect {
            x: 1300,
            y: -10,
            width: 1100,
            height: 760,
        };
        assert_eq!(
            recover(r, &[INTERNAL], 0),
            Rect {
                x: 170,
                y: 70,
                width: 1100,
                height: 760
            }
        );
        assert_eq!(recover(r, &[], 0), r);
    }
}
