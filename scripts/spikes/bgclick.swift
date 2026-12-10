// Spike: deliver a mouse click to a NON-frontmost app's window without focus change or pointer move.
// usage: bgclick <pid> <globalX> <globalY> <method> [windowID]
//   coordinates: global screen points, top-left origin (CGWindowList / AX space).
//   methods: plain-pid | stamped-pid | sl | sl-primer | sl-then-pid   (env CLICKS=2 for double click)
// Never uses CGEvent.post(tap:). Reports frontmost pid + pointer before/after.
import AppKit
import ApplicationServices

typealias SLPostToPidFn = @convention(c) (pid_t, UnsafeMutableRawPointer) -> Void
typealias SetWinLocFn = @convention(c) (UnsafeMutableRawPointer, Double, Double) -> Void
typealias SetIntFieldFn = @convention(c) (UnsafeMutableRawPointer, UInt32, Int64) -> Void

let sk = dlopen("/System/Library/PrivateFrameworks/SkyLight.framework/SkyLight", RTLD_LAZY | RTLD_GLOBAL)
func sym<T>(_ name: String, _ t: T.Type) -> T? {
    guard let p = dlsym(UnsafeMutableRawPointer(bitPattern: -2) /* RTLD_DEFAULT */, name) else { return nil }
    return unsafeBitCast(p, to: t)
}
let slPost = sym("SLEventPostToPid", SLPostToPidFn.self)
let setWinLoc = sym("CGEventSetWindowLocation", SetWinLocFn.self)
let slSetInt = sym("SLEventSetIntegerValueField", SetIntFieldFn.self)

typealias PostRecFn = @convention(c) (UnsafeRawPointer, UnsafePointer<UInt8>) -> Int32
typealias ConnIDFn = @convention(c) () -> UInt32
typealias WinOwnerFn = @convention(c) (UInt32, UInt32, UnsafeMutablePointer<UInt32>) -> Int32
typealias ConnPSNFn = @convention(c) (UInt32, UnsafeMutableRawPointer) -> Int32
let slpsPostRecord = sym("SLPSPostEventRecordTo", PostRecFn.self)
let cgsMainCID = sym("CGSMainConnectionID", ConnIDFn.self)
let slsWinOwner = sym("SLSGetWindowOwner", WinOwnerFn.self)
let slsConnPSN = sym("SLSGetConnectionPSN", ConnPSNFn.self)
func focusRecord(_ wid: UInt32, focus: Bool) -> [UInt8] {
    var b = [UInt8](repeating: 0, count: 0xF8)
    b[0x04] = 0xF8; b[0x08] = 0x0D
    withUnsafeBytes(of: wid.littleEndian) { for i in 0..<4 { b[0x3C + i] = $0[i] } }
    b[0x8A] = focus ? 0x01 : 0x02
    return b
}
func postFocusRecord(wid: UInt32, focus: Bool) -> Int32 {
    guard let post = slpsPostRecord, let cid = cgsMainCID, let owner = slsWinOwner, let connPSN = slsConnPSN else { return -999 }
    var ownerCID: UInt32 = 0
    guard owner(cid(), wid, &ownerCID) == 0 else { return -998 }
    var psn = [UInt8](repeating: 0, count: 8)
    guard connPSN(ownerCID, &psn) == 0 else { return -997 }
    let rec = focusRecord(wid, focus: focus)
    return psn.withUnsafeBytes { post($0.baseAddress!, rec) }
}

func front() -> (pid_t, String) {
    let a = NSWorkspace.shared.frontmostApplication
    return (a?.processIdentifier ?? -1, a?.localizedName ?? "?")
}
func pointer() -> CGPoint { NSEvent.mouseLocation }

let args = CommandLine.arguments
guard args.count >= 5, let pid = pid_t(args[1]), let gx = Double(args[2]), let gy = Double(args[3]) else {
    print("usage: bgclick <pid> <x> <y> <method> [windowID]"); exit(2)
}
let method = args[4]
print("AXIsProcessTrusted=\(AXIsProcessTrusted()) SLEventPostToPid=\(slPost != nil) CGEventSetWindowLocation=\(setWinLoc != nil) SLEventSetIntegerValueField=\(slSetInt != nil)")

// Find target window
var wid: UInt32 = args.count > 5 ? UInt32(args[5]) ?? 0 : 0
var bounds = CGRect.zero
let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
for w in list {
    guard (w[kCGWindowOwnerPID as String] as? Int32) == pid, (w[kCGWindowLayer as String] as? Int) == 0,
          let n = w[kCGWindowNumber as String] as? UInt32,
          let bd = w[kCGWindowBounds as String] as? [String: CGFloat] else { continue }
    let r = CGRect(x: bd["X"] ?? 0, y: bd["Y"] ?? 0, width: bd["Width"] ?? 0, height: bd["Height"] ?? 0)
    if (wid != 0 && n == wid) || (wid == 0 && r.contains(CGPoint(x: gx, y: gy))) { wid = n; bounds = r; break }
}
guard wid != 0 else { print("no window of pid \(pid) contains point"); exit(3) }
let wx = gx - bounds.minX, wy = gy - bounds.minY
print("target window \(wid) bounds \(bounds) windowLocal=(\(wx),\(wy))")

let (fp0, fn0) = front(); let p0 = pointer()
print("BEFORE front=\(fp0) \(fn0) pointer=\(p0)")

let src = CGEventSource(stateID: .hidSystemState)
let group = Int64(Date().timeIntervalSince1970) & 0xFFFF

func mk(_ type: CGEventType, _ pt: CGPoint) -> CGEvent {
    CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: pt, mouseButton: .left)!
}
func stamp(_ e: CGEvent, local: CGPoint, clickState: Int64, phase: Int64? = nil) {
    let p = Unmanaged.passUnretained(e).toOpaque()
    setWinLoc?(p, Double(local.x), Double(local.y))
    guard let set = slSetInt else { return }
    if let ph = phase { set(p, 0, ph) }
    set(p, 1, clickState); set(p, 3, 0); set(p, 7, 3)
    set(p, 40, Int64(pid))
    set(p, 51, Int64(wid)); set(p, 58, group); set(p, 91, Int64(wid)); set(p, 92, Int64(wid))
}
func post(_ e: CGEvent, sl: Bool, pub: Bool) {
    if sl, let f = slPost { f(pid, Unmanaged.passUnretained(e).toOpaque()) }
    if pub { e.postToPid(pid) }
}
func pause(_ ms: Int) { usleep(UInt32(ms * 1000)) }

let target = CGPoint(x: gx, y: gy)
let local = CGPoint(x: wx, y: wy)
switch method {
case "plain-pid":
    let d = mk(.leftMouseDown, target), u = mk(.leftMouseUp, target)
    d.setIntegerValueField(.mouseEventClickState, value: 1); u.setIntegerValueField(.mouseEventClickState, value: 1)
    post(d, sl: false, pub: true); pause(50); post(u, sl: false, pub: true)
case "stamped-pid", "sl", "sl-then-pid":
    let sl = method != "stamped-pid", pub = method != "sl"
    let m = mk(.mouseMoved, target); stamp(m, local: local, clickState: 0, phase: 2)
    post(m, sl: sl, pub: pub); pause(15)
    let clicks = Int(ProcessInfo.processInfo.environment["CLICKS"] ?? "1") ?? 1
    for i in 1...clicks {
        let d = mk(.leftMouseDown, target); stamp(d, local: local, clickState: Int64(i), phase: 3)
        d.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        post(d, sl: sl, pub: pub); pause(50)
        let u = mk(.leftMouseUp, target); stamp(u, local: local, clickState: Int64(i), phase: 3)
        u.setIntegerValueField(.mouseEventClickState, value: Int64(i))
        post(u, sl: sl, pub: pub); pause(60)
    }
case "sl-primer":
    let off = CGPoint(x: -1, y: -1)
    let m = mk(.mouseMoved, target); stamp(m, local: local, clickState: 0, phase: 2); post(m, sl: true, pub: false); pause(15)
    let pd = mk(.leftMouseDown, off); stamp(pd, local: CGPoint(x: -1, y: -1), clickState: 1, phase: 1); post(pd, sl: true, pub: false); pause(15)
    let pu = mk(.leftMouseUp, off); stamp(pu, local: CGPoint(x: -1, y: -1), clickState: 1, phase: 2); post(pu, sl: true, pub: false); pause(30)
    let d = mk(.leftMouseDown, target); stamp(d, local: local, clickState: 1, phase: 3); post(d, sl: true, pub: false); pause(50)
    let u = mk(.leftMouseUp, target); stamp(u, local: local, clickState: 1, phase: 3); post(u, sl: true, pub: false)
case "focusrec-sl", "focusrec-pid":
    // focus record only + stamped click via SL or public postToPid (no offscreen primer)
    let sl = method == "focusrec-sl"
    print("focus record status:", postFocusRecord(wid: wid, focus: true)); pause(120)
    let m = mk(.mouseMoved, target); stamp(m, local: local, clickState: 0, phase: 2); post(m, sl: sl, pub: !sl); pause(15)
    let d = mk(.leftMouseDown, target); stamp(d, local: local, clickState: 1, phase: 3); post(d, sl: sl, pub: !sl); pause(50)
    let u = mk(.leftMouseUp, target); stamp(u, local: local, clickState: 1, phase: 3); post(u, sl: sl, pub: !sl); pause(100)
    print("defocus record status:", postFocusRecord(wid: wid, focus: false))
case "sl-focusrec":
    // focus-without-raise: focus record (0x8a=1) to target PSN only (NO defocus to the front app), then primer+click, then defocus record to target.
    print("focus record status:", postFocusRecord(wid: wid, focus: true)); pause(120)
    let off = CGPoint(x: -1, y: -1)
    let m = mk(.mouseMoved, target); stamp(m, local: local, clickState: 0, phase: 2); post(m, sl: true, pub: false); pause(15)
    let pd = mk(.leftMouseDown, off); stamp(pd, local: off, clickState: 1, phase: 1); post(pd, sl: true, pub: false); pause(15)
    let pu = mk(.leftMouseUp, off); stamp(pu, local: off, clickState: 1, phase: 2); post(pu, sl: true, pub: false); pause(30)
    let d = mk(.leftMouseDown, target); stamp(d, local: local, clickState: 1, phase: 3); post(d, sl: true, pub: false); pause(50)
    let u = mk(.leftMouseUp, target); stamp(u, local: local, clickState: 1, phase: 3); post(u, sl: true, pub: false); pause(100)
    print("defocus record status:", postFocusRecord(wid: wid, focus: false))
default: print("unknown method"); exit(2)
}
pause(400)
let (fp1, fn1) = front(); let p1 = pointer()
print("AFTER  front=\(fp1) \(fn1) pointer=\(p1)")
print("RESULT method=\(method) frontChanged=\(fp0 != fp1) pointerMoved=\(p0 != p1)")
if fp0 != fp1 { print("!!! FRONTMOST CHANGED") }
