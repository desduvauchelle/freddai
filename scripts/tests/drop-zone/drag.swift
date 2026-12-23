// Real OS-level file drag from a Finder window into the Freddai window (CGEvents).
// Usage: swift drag.swift <drop|cancel-escape|cancel-out> [options]   (see README.md)
// Exercises Tauri's native drag events (tauri://drag-enter/over/leave/drop).
import Cocoa
import ApplicationServices

struct Opts {
    var mode = "drop"
    var files = ["notes.txt"]
    var hold = 1.0
    var shot: String? = nil
    var record: String? = nil
    var recordSeconds = 4
    var finderBounds: CGRect? = nil
    var target: CGPoint? = nil          // absolute screen point
    var targetRel: CGPoint? = nil       // fraction of the Freddai window (0..1, 0..1)
    var dir = ""
    var app = "Freddai"
    var dryRun = false
}

func die(_ m: String) -> Never { FileHandle.standardError.write(Data("drag: ERROR \(m)\n".utf8)); exit(1) }
func log(_ m: String) { FileHandle.standardError.write(Data("drag: \(m)\n".utf8)) }

func parseNums(_ s: String, _ n: Int) -> [Double] {
    let v = s.split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
    if v.count != n { die("expected \(n) comma-separated numbers, got '\(s)'") }
    return v
}

func parse() -> Opts {
    var o = Opts()
    var a = Array(CommandLine.arguments.dropFirst())
    o.dir = URL(fileURLWithPath: #filePath).deletingLastPathComponent().appendingPathComponent("fixtures").path
    if o.dir.hasPrefix("/") == false || !FileManager.default.fileExists(atPath: o.dir) {
        o.dir = FileManager.default.currentDirectoryPath + "/fixtures"
    }
    guard let m = a.first, ["drop", "cancel-escape", "cancel-out"].contains(m) else {
        die("first argument must be drop | cancel-escape | cancel-out")
    }
    o.mode = m; a.removeFirst()
    while !a.isEmpty {
        let k = a.removeFirst()
        func val() -> String { if a.isEmpty { die("\(k) needs a value") }; return a.removeFirst() }
        switch k {
        case "--files": o.files = val().split(separator: ",").map(String.init)
        case "--hold": o.hold = Double(val()) ?? { die("bad --hold") }()
        case "--shot": o.shot = val()
        case "--record": o.record = val()
        case "--record-seconds": o.recordSeconds = Int(val()) ?? { die("bad --record-seconds") }()
        case "--finder-bounds": let v = parseNums(val(), 4); o.finderBounds = CGRect(x: v[0], y: v[1], width: v[2], height: v[3])
        case "--target": let v = parseNums(val(), 2); o.target = CGPoint(x: v[0], y: v[1])
        case "--target-rel": let v = parseNums(val(), 2); o.targetRel = CGPoint(x: v[0], y: v[1])
        case "--dir": o.dir = val()
        case "--app": o.app = val()
        case "--dry-run": o.dryRun = true
        default: die("unknown option \(k)")
        }
    }
    return o
}

// MARK: windows

struct WinInfo { let number: Int; let owner: String; let pid: pid_t; let bounds: CGRect; let layer: Int }

func windowsFrontToBack() -> [WinInfo] {
    guard let list = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else { return [] }
    return list.compactMap { d in
        guard let n = d[kCGWindowNumber as String] as? Int, let owner = d[kCGWindowOwnerName as String] as? String,
              let pid = d[kCGWindowOwnerPID as String] as? Int32, let b = d[kCGWindowBounds as String] as? [String: CGFloat],
              let layer = d[kCGWindowLayer as String] as? Int else { return nil }
        return WinInfo(number: n, owner: owner, pid: pid, bounds: CGRect(x: b["X"] ?? 0, y: b["Y"] ?? 0, width: b["Width"] ?? 0, height: b["Height"] ?? 0), layer: layer)
    }
}

func mainWindow(owner: String) -> WinInfo? {
    windowsFrontToBack().filter { $0.owner == owner && $0.layer == 0 && $0.bounds.width > 300 }
        .max { $0.bounds.width * $0.bounds.height < $1.bounds.width * $1.bounds.height }
}

func topWindow(at p: CGPoint) -> WinInfo? {
    windowsFrontToBack().first { $0.layer == 0 && $0.bounds.contains(p) }
}

// MARK: accessibility

func axAttr(_ e: AXUIElement, _ a: String) -> CFTypeRef? {
    var v: CFTypeRef?
    return AXUIElementCopyAttributeValue(e, a as CFString, &v) == .success ? v : nil
}
func axChildren(_ e: AXUIElement) -> [AXUIElement] { (axAttr(e, kAXChildrenAttribute) as? [AXUIElement]) ?? [] }
func axString(_ e: AXUIElement, _ a: String) -> String? { axAttr(e, a) as? String }
func axFrame(_ e: AXUIElement) -> CGRect? {
    guard let p = axAttr(e, kAXPositionAttribute), let s = axAttr(e, kAXSizeAttribute) else { return nil }
    var pt = CGPoint.zero, sz = CGSize.zero
    guard AXValueGetValue(p as! AXValue, .cgPoint, &pt), AXValueGetValue(s as! AXValue, .cgSize, &sz) else { return nil }
    return CGRect(origin: pt, size: sz)
}
func axFind(_ root: AXUIElement, depth: Int = 0, max: Int = 14, _ pred: (AXUIElement) -> Bool) -> AXUIElement? {
    if pred(root) { return root }
    if depth >= max { return nil }
    for c in axChildren(root) { if let f = axFind(c, depth: depth + 1, max: max, pred) { return f } }
    return nil
}

// MARK: events

let src = CGEventSource(stateID: .hidSystemState)
func post(_ type: CGEventType, _ p: CGPoint) {
    CGEvent(mouseEventSource: src, mouseType: type, mouseCursorPosition: p, mouseButton: .left)?.post(tap: .cghidEventTap)
}
func moveSteps(from a: CGPoint, to b: CGPoint, type: CGEventType, steps: Int = 40, delayMs: UInt32 = 10) {
    for i in 1...steps {
        let t = Double(i) / Double(steps)
        let e = t < 0.5 ? 2 * t * t : 1 - pow(-2 * t + 2, 2) / 2   // ease in-out
        post(type, CGPoint(x: a.x + (b.x - a.x) * e, y: a.y + (b.y - a.y) * e))
        usleep(delayMs * 1000)
    }
}
// Keep the drag session alive while holding (tiny jitter every 40ms), calling `mid` once halfway.
func hold(at p: CGPoint, seconds: Double, mid: (() -> Void)? = nil) {
    let ticks = max(1, Int(seconds / 0.04)); var fired = false
    for i in 0..<ticks {
        post(.leftMouseDragged, CGPoint(x: p.x + (i % 2 == 0 ? 1 : 0), y: p.y))
        usleep(40_000)
        if !fired && i >= ticks / 2 { fired = true; mid?() }
    }
    if !fired { mid?() }
    post(.leftMouseDragged, p)
}
func pressEscape() {
    CGEvent(keyboardEventSource: src, virtualKey: 53, keyDown: true)?.post(tap: .cghidEventTap)
    usleep(30_000)
    CGEvent(keyboardEventSource: src, virtualKey: 53, keyDown: false)?.post(tap: .cghidEventTap)
}

func osascript(_ s: String) -> String {
    let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/bin/osascript"); p.arguments = ["-e", s]
    let out = Pipe(), err = Pipe(); p.standardOutput = out; p.standardError = err
    try? p.run(); p.waitUntilExit()
    if p.terminationStatus != 0 { die("osascript failed: \(String(data: err.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8) ?? "")") }
    return String(data: out.fileHandleForReading.readDataToEndOfFile(), encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
}

// MARK: main

let o = parse()
log("plan: mode=\(o.mode) files=\(o.files) hold=\(o.hold)s shot=\(o.shot ?? "-") record=\(o.record ?? "-") dir=\(o.dir)")
if o.dryRun { log("dry-run: nothing touched"); exit(0) }

guard AXIsProcessTrusted() else { die("Accessibility permission missing for the terminal/host running this tool (needed for AX lookups and posting mouse events)") }
for f in o.files where !FileManager.default.fileExists(atPath: o.dir + "/" + f) { die("fixture not found: \(o.dir)/\(f)") }
guard let freddai = mainWindow(owner: o.app) else { die("no on-screen \(o.app) window found") }
let screen = NSScreen.main!.frame
let originalPointer = CGEvent(source: nil)?.location ?? .zero
let originalFront = NSWorkspace.shared.frontmostApplication

// Finder window: open the folder, list view, bounds beside Freddai, select files.
let fb: CGRect = o.finderBounds ?? {
    let w: CGFloat = 380, h: CGFloat = 220
    if screen.width - freddai.bounds.maxX >= w + 10 { return CGRect(x: freddai.bounds.maxX + 5, y: freddai.bounds.minY + 60, width: w, height: h) }
    if freddai.bounds.minX >= w + 10 { return CGRect(x: freddai.bounds.minX - w - 5, y: freddai.bounds.minY + 60, width: w, height: h) }
    log("no free screen space beside \(o.app); Finder window will overlap it at the top-right (pass --finder-bounds to override)")
    return CGRect(x: freddai.bounds.maxX - w - 20, y: freddai.bounds.minY + 40, width: w, height: h)
}()
let folderName = URL(fileURLWithPath: o.dir).lastPathComponent
let items = o.files.map { "item \"\($0)\" of folder POSIX file \"\(o.dir)\"" }.joined(separator: ", ")
_ = osascript("""
tell application "Finder"
  activate
  open (POSIX file "\(o.dir)" as alias)
  set w to front window
  set current view of w to list view
  set bounds of w to {\(Int(fb.minX)), \(Int(fb.minY)), \(Int(fb.maxX)), \(Int(fb.maxY))}
  select {\(items)}
end tell
""")
usleep(700_000)

// Locate the first selected file's name cell via AX.
guard let finderWin = windowsFrontToBack().first(where: { $0.owner == "Finder" && $0.layer == 0 && abs($0.bounds.minX - fb.minX) < 6 && abs($0.bounds.minY - fb.minY) < 40 }) else { die("Finder fixtures window not found on screen") }
let finderAX = AXUIElementCreateApplication(finderWin.pid)
guard let axWins = axAttr(finderAX, kAXWindowsAttribute) as? [AXUIElement],
      let axWin = axWins.first(where: { axString($0, kAXTitleAttribute) == folderName }) else { die("Finder AX window '\(folderName)' not found") }
let first = o.files[0]
let base = (first as NSString).deletingPathExtension
guard let cell = axFind(axWin, { e in
    guard axString(e, kAXRoleAttribute) == "AXStaticText" else { return false }
    let v = axString(e, kAXValueAttribute); return v == first || v == base
}), let cellFrame = axFrame(cell) else { die("could not find '\(first)' row in Finder via AX (is the window in list view?)") }
let startPoint = CGPoint(x: cellFrame.midX, y: cellFrame.midY)

// Target: composer text area of the app window via AX, else bottom centre of the window.
let freddaiAX = AXUIElementCreateApplication(freddai.pid)
var target = o.target
if target == nil, let r = o.targetRel {
    target = CGPoint(x: freddai.bounds.minX + freddai.bounds.width * r.x, y: freddai.bounds.minY + freddai.bounds.height * r.y)
}
if target == nil, let wins = axAttr(freddaiAX, kAXWindowsAttribute) as? [AXUIElement] {
    for w in wins {
        if let ta = axFind(w, max: 30, { e in
            let r = axString(e, kAXRoleAttribute); return (r == "AXTextArea" || r == "AXTextField") && (axFrame(e).map { $0.width > 200 && freddai.bounds.contains(CGPoint(x: $0.midX, y: $0.midY)) } ?? false)
        }), let f = axFrame(ta) { target = CGPoint(x: f.midX, y: f.midY); log("target from composer AX element: \(target!)"); break }
    }
}
let drop = target ?? { log("composer not found via AX; using window bottom-centre"); return CGPoint(x: freddai.bounds.midX, y: freddai.bounds.maxY - 90) }()

// Both ends must be topmost, otherwise the drag would land on something else.
guard let atStart = topWindow(at: startPoint), atStart.owner == "Finder" else { die("Finder row is covered by \(topWindow(at: startPoint)?.owner ?? "nothing"); pass --finder-bounds") }
guard let atDrop = topWindow(at: drop), atDrop.owner == o.app else { die("drop point \(drop) is covered by \(topWindow(at: drop)?.owner ?? "nothing") (other Finder windows raised by activate?); pass --target / --finder-bounds") }

// Optional recording (starts before the drag).
var recorder: Process? = nil
if let rec = o.record {
    let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    let r = freddai.bounds
    p.arguments = ["-v", "-V", String(o.recordSeconds), "-R", "\(Int(r.minX)),\(Int(r.minY)),\(Int(r.width)),\(Int(r.height))", rec]
    try? p.run(); recorder = p; usleep(800_000)
}

func shoot() {
    guard let path = o.shot else { return }
    let p = Process(); p.executableURL = URL(fileURLWithPath: "/usr/sbin/screencapture")
    p.arguments = ["-x", "-l", String(freddai.number), path]
    try? p.run(); p.waitUntilExit()
    log("screenshot -> \(path)")
}

log("drag \(first) \(startPoint) -> \(drop) mode=\(o.mode)")
CGWarpMouseCursorPosition(startPoint); usleep(80_000)
post(.mouseMoved, startPoint); usleep(80_000)
post(.leftMouseDown, startPoint); usleep(120_000)
moveSteps(from: startPoint, to: CGPoint(x: startPoint.x + 12, y: startPoint.y + 4), type: .leftMouseDragged, steps: 6)  // exceed drag threshold
moveSteps(from: CGPoint(x: startPoint.x + 12, y: startPoint.y + 4), to: drop, type: .leftMouseDragged, steps: 60)

switch o.mode {
case "drop":
    hold(at: drop, seconds: o.hold, mid: shoot)
    post(.leftMouseUp, drop)
case "cancel-escape":
    hold(at: drop, seconds: o.hold, mid: shoot)
    pressEscape(); usleep(200_000)
    post(.leftMouseUp, drop)
case "cancel-out":
    hold(at: drop, seconds: o.hold, mid: shoot)
    moveSteps(from: drop, to: startPoint, type: .leftMouseDragged, steps: 50)
    hold(at: startPoint, seconds: 0.3)
    post(.leftMouseUp, startPoint)
default: break
}
usleep(400_000)
CGWarpMouseCursorPosition(originalPointer)
post(.mouseMoved, originalPointer)
if let f = originalFront, f.bundleIdentifier != "com.apple.finder" { f.activate() }
if let r = recorder { r.waitUntilExit(); log("recording -> \(o.record!)") }
log("done; pointer restored to \(originalPointer)")
