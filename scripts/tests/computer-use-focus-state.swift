import AppKit
// Prints the desktop focus state as one JSON line. With --serve it stays alive and prints one line per line read on
// stdin. Harnesses that sample often MUST use --serve: every short-lived process that asks macOS about windows leaves
// file descriptors open in the system tccd for a while, and ~100 quick spawns exhaust its 256 limit, after which tccd
// answers "unknown" and the helper under test wrongly reports that Screen Recording is missing.
func state() -> String {
    let p=CGEvent(source:nil)!.location
    let windows = CGWindowListCopyWindowInfo(.optionOnScreenOnly, kCGNullWindowID) as? [[String:Any]] ?? []
    let overlays = windows.filter { $0[kCGWindowName as String] as? String == "Freddai Agent Cursor" }.compactMap { $0[kCGWindowNumber as String] as? Int }
    let pid = NSWorkspace.shared.frontmostApplication!.processIdentifier
    // Topmost normal window of the frontmost app (window number only: no titles or contents are read).
    let front = windows.first { ($0[kCGWindowOwnerPID as String] as? Int32) == pid && ($0[kCGWindowLayer as String] as? Int) == 0 }?[kCGWindowNumber as String] as? Int ?? 0
    let data=try! JSONSerialization.data(withJSONObject:["pid":pid,"mouse":[p.x,p.y],"overlays":overlays,"front_window":front])
    return String(decoding:data,as:UTF8.self)
}
if CommandLine.arguments.contains("--serve") {
    // The main run loop must run so NSWorkspace keeps frontmostApplication current; stdin is read off the main thread.
    setvbuf(stdout, nil, _IOLBF, 0)
    Thread.detachNewThread {
        while readLine() != nil { DispatchQueue.main.sync { print(state()) } }
        exit(0)
    }
    RunLoop.main.run()
} else {
    print(state())
}
