// Spike fixture: button that increments a counter and writes it to /tmp/bgclick-count.txt.
// Logs every mouse event it receives (type, locationInWindow, windowNumber) to /tmp/bgclick-events.log.
// Does NOT activate itself.
import AppKit
let countFile = "/tmp/bgclick-count.txt"
let eventLog = "/tmp/bgclick-events.log"
func appendLog(_ s: String) {
    if let h = FileHandle(forWritingAtPath: eventLog) { h.seekToEndOfFile(); h.write((s + "\n").data(using: .utf8)!); try? h.close() }
    else { try? (s + "\n").write(toFile: eventLog, atomically: true, encoding: .utf8) }
}
final class SpyApp: NSApplication {
    override func sendEvent(_ e: NSEvent) {
        switch e.type {
        case .leftMouseDown, .leftMouseUp, .mouseMoved:
            appendLog("\(e.type.rawValue) loc=\(e.locationInWindow) win=\(e.windowNumber) subtype=\(e.subtype.rawValue)")
        default: break
        }
        super.sendEvent(e)
    }
}
final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let label = NSTextField(labelWithString: "Count: 0")
    var count = 0
    func applicationDidFinishLaunching(_ note: Notification) {
        window = NSWindow(contentRect: NSRect(x: 300, y: 300, width: 440, height: 240), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = "BGClick Fixture"
        let button = NSButton(title: "Increment", target: self, action: #selector(increment))
        button.frame = NSRect(x: 30, y: 130, width: 150, height: 40)
        label.frame = NSRect(x: 30, y: 180, width: 200, height: 24)
        window.contentView!.addSubview(label); window.contentView!.addSubview(button)
        window.orderFront(nil)   // no activate
        try? "0".write(toFile: countFile, atomically: true, encoding: .utf8)
        try? "".write(toFile: eventLog, atomically: true, encoding: .utf8)
        print("window number \(window.windowNumber) frame \(window.frame)")
    }
    @objc func increment() {
        count += 1; label.stringValue = "Count: \(count)"
        try? "\(count)".write(toFile: countFile, atomically: true, encoding: .utf8)
    }
}
let app = SpyApp.shared
let delegate = Fixture()
app.delegate = delegate
app.setActivationPolicy(.accessory) // accessory: no Dock tile (a Dock-visible fixture leaves a stale tile behind when killed)
app.run()
