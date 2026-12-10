import AppKit
final class ClickView: NSView {
    var on = false
    override func draw(_ r: NSRect) { (on ? NSColor.systemGreen : NSColor.systemRed).setFill(); bounds.fill() }
    override func mouseDown(with e: NSEvent) { on.toggle(); needsDisplay = true }
    override func acceptsFirstMouse(for e: NSEvent?) -> Bool { true }
    // Exposed to accessibility (without a press action) so tests can read its frame instead of guessing coordinates.
    override func isAccessibilityElement() -> Bool { true }
    override func accessibilityRole() -> NSAccessibility.Role? { .group }
    override func accessibilityLabel() -> String? { "ClickView" }
}
// Repaints with a new random colour every tick: stands in for a spinner, video or live sidebar.
final class AnimView: NSView {
    var timer: Timer?
    override func draw(_ r: NSRect) { NSColor(calibratedHue: .random(in: 0...1), saturation: 1, brightness: 1, alpha: 1).setFill(); bounds.fill() }
    override func viewDidMoveToWindow() { timer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self] _ in self?.needsDisplay = true } }
}
final class Fixture: NSObject, NSApplicationDelegate {
    var window: NSWindow!
    let label = NSTextField(labelWithString: "Count: 0")
    var count = 0
    var input: NSTextField!
    let offsetLabel = NSTextField(labelWithString: "Offset: 0")
    func applicationDidFinishLaunching(_ note: Notification) {
        window = NSWindow(contentRect: NSRect(x: 100, y: 100, width: 440, height: 240), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = CommandLine.arguments.contains("--witness") ? "Freddai Focus Witness" : "Freddai Computer Test Fixture"
        if CommandLine.arguments.contains("--witness") { window.setFrameOrigin(NSPoint(x: 650, y: 100)) }
        let button = NSButton(title: "Increment", target: self, action: #selector(increment))
        button.frame = NSRect(x: 30, y: 130, width: 150, height: 40)
        label.frame = NSRect(x: 30, y: 180, width: 200, height: 24)
        let input = NSTextField(frame: NSRect(x: 30, y: 60, width: 350, height: 30))
        input.placeholderString = "Test text"
        input.target = self; input.action = #selector(submitted)
        self.input = input
        window.contentView!.addSubview(label); window.contentView!.addSubview(button); window.contentView!.addSubview(input)
        if CommandLine.arguments.contains("--clickview") {
            window.contentView!.addSubview(ClickView(frame: NSRect(x: 340, y: 10, width: 60, height: 40)))
        }
        // --animate: animation far from the click view. --animate-near: animation inside the click view's neighbourhood.
        if CommandLine.arguments.contains("--animate") { window.contentView!.addSubview(AnimView(frame: NSRect(x: 30, y: 10, width: 200, height: 40))) }
        if CommandLine.arguments.contains("--animate-near") { window.contentView!.addSubview(AnimView(frame: NSRect(x: 340, y: 50, width: 60, height: 12))) }
        if CommandLine.arguments.contains("--scroll") {
            let scroll = NSScrollView(frame: NSRect(x: 200, y: 105, width: 220, height: 70))
            scroll.hasVerticalScroller = true
            let tv = NSTextView(frame: NSRect(x: 0, y: 0, width: 200, height: 70))
            tv.isEditable = false
            tv.string = (1...200).map { "Scroll line \($0)" }.joined(separator: "\n")
            scroll.documentView = tv
            window.contentView!.addSubview(scroll)
            // Content offset, readable through accessibility: scrolling toward the end of the text increases it.
            offsetLabel.frame = NSRect(x: 30, y: 100, width: 160, height: 20)
            window.contentView!.addSubview(offsetLabel)
            scroll.contentView.postsBoundsChangedNotifications = true
            NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification, object: scroll.contentView, queue: .main) { [weak self, weak scroll] _ in
                self?.offsetLabel.stringValue = "Offset: \(Int(scroll?.contentView.bounds.origin.y ?? 0))"
            }
        }
        window.makeFirstResponder(CommandLine.arguments.contains("--editing") ? input : button)
        // --no-activate shows the window behind everything without making it key or activating the app, so the
        // person's current app stays frontmost (used by background tests).
        if CommandLine.arguments.contains("--no-activate") {
            window.setIsVisible(true); window.orderBack(nil)
        } else {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
    }
    @objc func submitted() { label.stringValue = "Submitted: \(input.stringValue)" }
    @objc func increment() { count += 1; label.stringValue = "Count: \(count)" }
}
let app = NSApplication.shared
let delegate = Fixture()
app.delegate = delegate
app.setActivationPolicy(.regular)
app.run()
