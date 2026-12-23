//! Native, synchronous window-drag regions (macOS).
//!
//! On macOS 27 `performWindowDragWithEvent:` is only honoured when called synchronously inside the real
//! `mouseDown:` dispatch. Tauri's drag.js and any IPC command call it asynchronously, so the drag is ignored.
//! The webview reports its drag regions (and interactive "holes") via `set_drag_regions`; we swizzle
//! `mouseDown:` on `WryWebView` once and, for registered views, start the drag inline when the click lands in a
//! region and outside every hole. Unregistered views (browser child webviews) always pass through.

use serde::Deserialize;

#[derive(Debug, Clone, Copy, Deserialize, PartialEq)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    fn contains(&self, x: f64, y: f64) -> bool {
        x >= self.x && x < self.x + self.w && y >= self.y && y < self.y + self.h
    }
}

/// True when (x, y) is inside some region and inside no hole. Coordinates are top-left-origin CSS px.
pub fn point_draggable(x: f64, y: f64, regions: &[Rect], holes: &[Rect]) -> bool {
    regions.iter().any(|r| r.contains(x, y)) && !holes.iter().any(|h| h.contains(x, y))
}

/// Converts a view-space y into top-left-origin y. `flipped` views already have a top-left origin.
pub fn top_left_y(y: f64, height: f64, flipped: bool) -> f64 {
    if flipped {
        y
    } else {
        height - y
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum DoubleClickAction {
    Zoom,
    Minimize,
    Nothing,
}

/// Maps the macOS `AppleActionOnDoubleClick` default (None when unset) to an action.
pub fn double_click_action(pref: Option<&str>) -> DoubleClickAction {
    match pref {
        Some("Minimize") => DoubleClickAction::Minimize,
        Some("None") => DoubleClickAction::Nothing,
        _ => DoubleClickAction::Zoom,
    }
}

#[derive(Debug, Deserialize)]
pub struct DragRegions {
    pub regions: Vec<Rect>,
    pub holes: Vec<Rect>,
}

/// Called by the webview whenever its drag regions or interactive holes change (CSS px; AppKit points = CSS px * ui zoom).
#[tauri::command]
pub(crate) fn set_drag_regions(
    app: tauri::AppHandle,
    label: String,
    regions: Vec<Rect>,
    holes: Vec<Rect>,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    return mac::register(app, label, regions, holes);
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, label, regions, holes);
        Ok(())
    }
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use objc2::encode::{Encode, Encoding};
    use objc2::runtime::{AnyClass, AnyObject, Imp, Sel};
    use objc2::{msg_send, sel};
    use std::collections::HashMap;
    use std::ffi::{c_char, CStr};
    use std::sync::{Mutex, OnceLock};

    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Point {
        x: f64,
        y: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct Size {
        w: f64,
        h: f64,
    }
    #[repr(C)]
    #[derive(Clone, Copy)]
    struct CgRect {
        origin: Point,
        size: Size,
    }
    unsafe impl Encode for Point {
        const ENCODING: Encoding =
            Encoding::Struct("CGPoint", &[Encoding::Double, Encoding::Double]);
    }
    unsafe impl Encode for Size {
        const ENCODING: Encoding =
            Encoding::Struct("CGSize", &[Encoding::Double, Encoding::Double]);
    }
    unsafe impl Encode for CgRect {
        const ENCODING: Encoding = Encoding::Struct("CGRect", &[Point::ENCODING, Size::ENCODING]);
    }

    extern "C" {
        fn class_replaceMethod(
            cls: *const AnyClass,
            name: Sel,
            imp: Imp,
            types: *const c_char,
        ) -> Option<Imp>;
    }

    struct Entry {
        label: String,
        data: DragRegions,
    }

    static REGISTRY: Mutex<Option<HashMap<usize, Entry>>> = Mutex::new(None);
    static ORIGINAL: OnceLock<usize> = OnceLock::new();
    static HOOKED_LABELS: Mutex<Vec<String>> = Mutex::new(Vec::new());

    type MouseDownFn = unsafe extern "C" fn(*mut AnyObject, Sel, *mut AnyObject);

    fn lock_registry() -> std::sync::MutexGuard<'static, Option<HashMap<usize, Entry>>> {
        REGISTRY.lock().unwrap_or_else(|p| p.into_inner())
    }

    fn remove_label(label: &str) {
        if let Some(map) = lock_registry().as_mut() {
            map.retain(|_, e| e.label != label);
        }
        HOOKED_LABELS
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .retain(|l| l != label);
    }

    /// Installs the `mouseDown:` override on WryWebView once. Main thread only.
    fn install_once(view: *mut AnyObject) {
        if ORIGINAL.get().is_some() || view.is_null() {
            return;
        }
        // The webview's own class (wry's runtime-defined WryWebView subclass), never WKWebView itself.
        // SAFETY: `view` is the live webview pointer handed to with_webview on the main thread.
        let mut class = unsafe { (*view).class() };
        // KVO swaps a live view's isa to a generated NSKVONotifying_ subclass; patch the real class so every instance is covered.
        while class
            .name()
            .to_str()
            .is_ok_and(|n| n.starts_with("NSKVONotifying_"))
        {
            match class.superclass() {
                Some(parent) => class = parent,
                None => break,
            }
        }
        let class_name = class.name().to_str().unwrap_or("?").to_string();
        if class_name == "WKWebView" || class_name == "NSView" {
            eprintln!("[drag-debug] {{\"event\":\"native_drag.install_failed\",\"reason\":\"unexpected webview class {class_name}\"}}");
            return;
        }
        let selector = sel!(mouseDown:);
        let Some(method) = class.instance_method(selector) else {
            eprintln!("[drag-debug] {{\"event\":\"native_drag.install_failed\",\"reason\":\"no mouseDown: method\"}}");
            return;
        };
        let original = method.implementation();
        let replacement: MouseDownFn = mouse_down_override;
        // SAFETY: class_replaceMethod adds/replaces the method on WryWebView only (never on a superclass).
        unsafe {
            let imp: Imp = std::mem::transmute::<MouseDownFn, Imp>(replacement);
            class_replaceMethod(class, selector, imp, c"v@:@".as_ptr());
        }
        let _ = ORIGINAL.set(original as usize);
        eprintln!("[drag-debug] {{\"event\":\"native_drag.installed\",\"class\":{class_name:?}}}");
    }

    unsafe fn call_original(this: *mut AnyObject, cmd: Sel, event: *mut AnyObject) {
        if let Some(&imp) = ORIGINAL.get() {
            let f: MouseDownFn = std::mem::transmute::<usize, MouseDownFn>(imp);
            f(this, cmd, event);
        }
    }

    enum Decision {
        Passthrough,
        Drag { label: String, x: f64, y: f64 },
        DoubleClick { label: String, x: f64, y: f64 },
    }

    unsafe fn decide(this: *mut AnyObject, event: *mut AnyObject) -> Decision {
        if this.is_null() || event.is_null() {
            return Decision::Passthrough;
        }
        let view: &AnyObject = &*this;
        let ev: &AnyObject = &*event;
        let key = this as usize;
        // Cheap early-out for unregistered views, before any other objc calls.
        let registered = lock_registry()
            .as_ref()
            .is_some_and(|m| m.contains_key(&key));
        if !registered {
            return Decision::Passthrough;
        }
        let in_window: Point = msg_send![ev, locationInWindow];
        let none: Option<&AnyObject> = None;
        let local: Point = msg_send![view, convertPoint: in_window, fromView: none];
        let flipped: bool = msg_send![view, isFlipped];
        let bounds: CgRect = msg_send![view, bounds];
        // View points -> CSS px: the page is scaled by the app-wide interface zoom (ui_zoom.rs).
        let zoom = crate::ui_zoom::current();
        let y = top_left_y(local.y, bounds.size.h, flipped) / zoom;
        let x = local.x / zoom;
        let click_count: isize = msg_send![ev, clickCount];
        // Lock is released before any nested-event-loop call (performWindowDragWithEvent:).
        let guard = lock_registry();
        let Some(entry) = guard.as_ref().and_then(|m| m.get(&key)) else {
            return Decision::Passthrough;
        };
        if !point_draggable(x, y, &entry.data.regions, &entry.data.holes) {
            return Decision::Passthrough;
        }
        let label = entry.label.clone();
        if click_count == 2 {
            Decision::DoubleClick { label, x, y }
        } else {
            Decision::Drag { label, x, y }
        }
    }

    unsafe fn double_click_pref() -> Option<String> {
        let defaults: *mut AnyObject =
            msg_send![objc2::class!(NSUserDefaults), standardUserDefaults];
        if defaults.is_null() {
            return None;
        }
        let key: *mut AnyObject = msg_send![objc2::class!(NSString), stringWithUTF8String: c"AppleActionOnDoubleClick".as_ptr()];
        let value: *mut AnyObject = msg_send![defaults, stringForKey: key];
        if value.is_null() {
            return None;
        }
        let bytes: *const c_char = msg_send![value, UTF8String];
        if bytes.is_null() {
            return None;
        }
        Some(CStr::from_ptr(bytes).to_string_lossy().into_owned())
    }

    // Track the original grab point in screen coordinates. On macOS 27 the
    // system drag request can return without moving an overlay-titlebar window.
    unsafe fn move_with_pointer(window: *mut AnyObject, down: *mut AnyObject) {
        let style: usize = msg_send![window, styleMask];
        if style & (1 << 14) != 0 {
            return;
        } // NSWindowStyleMaskFullScreen
        let grab: Point = msg_send![down, locationInWindow];
        // NSEventMaskLeftMouseUp | NSEventMaskLeftMouseDragged
        loop {
            let next: *mut AnyObject =
                msg_send![window, nextEventMatchingMask: (1usize << 2) | (1usize << 6)];
            if next.is_null() {
                break;
            }
            let kind: usize = msg_send![next, type];
            if kind == 2 {
                break;
            }
            let local: Point = msg_send![next, locationInWindow];
            let screen: Point = msg_send![window, convertPointToScreen: local];
            let origin = Point {
                x: screen.x - grab.x,
                y: screen.y - grab.y,
            };
            let _: () = msg_send![window, setFrameOrigin: origin];
        }
    }

    unsafe extern "C" fn mouse_down_override(
        this: *mut AnyObject,
        cmd: Sel,
        event: *mut AnyObject,
    ) {
        let decision =
            std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| decide(this, event)))
                .unwrap_or(Decision::Passthrough);
        match decision {
            Decision::Passthrough => call_original(this, cmd, event),
            Decision::Drag { label, x, y } => {
                eprintln!("[drag-debug] {{\"event\":\"native_mouse_down\",\"label\":{label:?},\"point\":[{x:.1},{y:.1}],\"action\":\"drag\"}}");
                let window: *mut AnyObject = msg_send![this, window];
                if window.is_null() {
                    call_original(this, cmd, event);
                } else {
                    move_with_pointer(window, event);
                }
            }
            Decision::DoubleClick { label, x, y } => {
                let pref = double_click_pref();
                let action = double_click_action(pref.as_deref());
                eprintln!("[drag-debug] {{\"event\":\"native_mouse_down\",\"label\":{label:?},\"point\":[{x:.1},{y:.1}],\"action\":\"{}\"}}",
                    match action { DoubleClickAction::Zoom => "zoom", DoubleClickAction::Minimize => "minimize", DoubleClickAction::Nothing => "none" });
                let window: *mut AnyObject = msg_send![this, window];
                if !window.is_null() {
                    let nil: Option<&AnyObject> = None;
                    match action {
                        DoubleClickAction::Zoom => {
                            let _: () = msg_send![window, zoom: nil];
                        }
                        DoubleClickAction::Minimize => {
                            let _: () = msg_send![window, miniaturize: nil];
                        }
                        DoubleClickAction::Nothing => {}
                    }
                }
            }
        }
    }

    pub(super) fn register(
        app: tauri::AppHandle,
        label: String,
        regions: Vec<Rect>,
        holes: Vec<Rect>,
    ) -> Result<(), String> {
        use tauri::Manager;
        let window = app
            .get_webview_window(&label)
            .ok_or_else(|| format!("set_drag_regions: no window labelled {label}"))?;
        {
            let mut hooked = HOOKED_LABELS.lock().unwrap_or_else(|p| p.into_inner());
            if !hooked.contains(&label) {
                hooked.push(label.clone());
                let cleanup_label = label.clone();
                window.on_window_event(move |event| {
                    if matches!(event, tauri::WindowEvent::Destroyed) {
                        remove_label(&cleanup_label);
                    }
                });
            }
        }
        let count = (regions.len(), holes.len());
        let data = DragRegions { regions, holes };
        let entry_label = label.clone();
        window
            .with_webview(move |webview| {
                install_once(webview.inner() as *mut AnyObject);
                let key = webview.inner() as usize;
                let mut guard = lock_registry();
                let map = guard.get_or_insert_with(HashMap::new);
                map.retain(|_, e| e.label != entry_label);
                eprintln!("[drag-debug] {{\"event\":\"set_drag_regions\",\"label\":{entry_label:?},\"regions\":{},\"holes\":{}}}", count.0, count.1);
                map.insert(key, Entry { label: entry_label, data });
            })
            .map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    const R: Rect = Rect {
        x: 0.0,
        y: 0.0,
        w: 100.0,
        h: 40.0,
    };
    const H: Rect = Rect {
        x: 10.0,
        y: 5.0,
        w: 20.0,
        h: 20.0,
    };

    #[test]
    fn region_minus_holes() {
        assert!(point_draggable(50.0, 10.0, &[R], &[H]));
        assert!(!point_draggable(15.0, 10.0, &[R], &[H]));
        assert!(!point_draggable(50.0, 50.0, &[R], &[H]));
        assert!(!point_draggable(100.0, 10.0, &[R], &[]));
        assert!(!point_draggable(1.0, 1.0, &[], &[]));
    }

    #[test]
    fn flip_math() {
        assert_eq!(top_left_y(10.0, 800.0, true), 10.0);
        assert_eq!(top_left_y(10.0, 800.0, false), 790.0);
    }

    #[test]
    fn double_click_prefs() {
        assert_eq!(double_click_action(None), DoubleClickAction::Zoom);
        assert_eq!(
            double_click_action(Some("Maximize")),
            DoubleClickAction::Zoom
        );
        assert_eq!(
            double_click_action(Some("Minimize")),
            DoubleClickAction::Minimize
        );
        assert_eq!(
            double_click_action(Some("None")),
            DoubleClickAction::Nothing
        );
    }
}
