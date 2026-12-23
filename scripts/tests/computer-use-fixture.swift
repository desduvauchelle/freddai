import AppKit
import WebKit
final class ClickView: NSView {
    var on = false
    override func draw(_ r: NSRect) { (on ? NSColor.systemGreen : NSColor.systemRed).setFill(); bounds.fill() }
    var clicks = 0
    override func mouseDown(with e: NSEvent) { on.toggle(); clicks += 1; needsDisplay = true }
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

// ---- Live-test extensions (scripts/tests/computer-use-live-*.py) --------------------------------------------------
// --lab      adds spread-out buttons, a prefilled/selected field, a secure field, a search field, a sheet and counters
// --large    1500 pt wide window so the screenshot exceeds 1280 px (downscaled); --lab alone is 900x520 (scale 1)
// --many     (implies --lab, --large) 128 interleaved enabled/disabled/static-text controls on the right
// --web      (implies --lab) WKWebView with an <input> and a contenteditable (local inline HTML, no network)
// --spinner  (implies --lab) indeterminate NSProgressIndicator animating continuously
// --origin X,Y  window origin; --float  window level floating (covers windows below it); --witness second fixture
// --regular  show a Dock tile like an ordinary app (default is accessory: no Dock tile, see the bottom of this file)
// SIGUSR1 closes the window (process stays alive); SIGUSR2 moves and resizes it.
// State is mirrored to /tmp/cu-live/state-<pid>.json every 100 ms so tests can read the truth without the helper.
func fixtureFlag(_ f: String) -> Bool { CommandLine.arguments.contains(f) }
func fixtureOption(_ f: String) -> String? {
    guard let i = CommandLine.arguments.firstIndex(of: f), i + 1 < CommandLine.arguments.count else { return nil }
    return CommandLine.arguments[i + 1]
}
final class Fixture: NSObject, NSApplicationDelegate, NSTextFieldDelegate, NSSearchFieldDelegate, WKScriptMessageHandler {
    var window: NSWindow!
    let label = NSTextField(labelWithString: "Count: 0")
    var count = 0
    var input: NSTextField!
    let offsetLabel = NSTextField(labelWithString: "Offset: 0")
    // lab state
    var lab: Bool { fixtureFlag("--lab") || fixtureFlag("--many") || fixtureFlag("--web") || fixtureFlag("--spinner") }
    var counts: [String: Int] = [:]
    var events: [String] = []
    var submits = 0
    var submittedText = ""
    var manyLast = ""
    var sheetState = "none"
    var webState: [String: String] = [:]
    var prefilled: NSTextField?
    var secure: NSSecureTextField?
    var search: NSSearchField?
    var clickView: ClickView?
    var target: NSButton?
    var sheet: NSWindow?
    var lastJSON = Data()
    func note(_ e: String) { events.append(e); if events.count > 200 { events.removeFirst() } }
    func applicationDidFinishLaunching(_ note: Notification) {
        let large = fixtureFlag("--large") || fixtureFlag("--many")
        var w: CGFloat = large ? 1500 : (lab ? 900 : 440)
        var h: CGFloat = large ? 640 : (lab ? 520 : 240)
        if fixtureFlag("--many") { h = 700; w = 1500 }
        let origin = fixtureOption("--origin").flatMap { o -> NSPoint? in let p = o.split(separator: ",").compactMap { Double($0) }; return p.count == 2 ? NSPoint(x: p[0], y: p[1]) : nil } ?? NSPoint(x: 100, y: 100)
        window = NSWindow(contentRect: NSRect(x: origin.x, y: origin.y, width: w, height: h), styleMask: [.titled, .closable], backing: .buffered, defer: false)
        window.title = fixtureFlag("--witness") ? "Freddai Focus Witness" : "Freddai Computer Test Fixture"
        if fixtureFlag("--witness") && fixtureOption("--origin") == nil { window.setFrameOrigin(NSPoint(x: 650, y: 100)) }
        if fixtureFlag("--float") { window.level = .floating }
        window.isReleasedWhenClosed = false
        let cv = window.contentView!
        // y positions given from the TOP of the content view (AppKit's origin is bottom-left).
        func place(_ v: NSView, x: CGFloat, top: CGFloat, w: CGFloat, h: CGFloat) { v.frame = NSRect(x: x, y: self.window.contentView!.bounds.height - top - h, width: w, height: h); cv.addSubview(v) }
        func mk(_ title: String, _ id: String, _ action: Selector) -> NSButton {
            let b = NSButton(title: title, target: self, action: action); b.identifier = NSUserInterfaceItemIdentifier(id); return b
        }
        let button = NSButton(title: "Increment", target: self, action: #selector(increment))
        let input = NSTextField(frame: NSRect(x: 30, y: 60, width: 350, height: 30))
        input.placeholderString = "Test text"
        input.target = self; input.action = #selector(submitted)
        input.delegate = self
        self.input = input
        if lab {
            place(label, x: 30, top: 20, w: 200, h: 24)
            place(button, x: 30, top: 60, w: 150, h: 40)
            place(input, x: 30, top: 120, w: 350, h: 30)
            let tr = mk("Top Right", "btn.TR", #selector(labPressed(_:))); place(tr, x: w - 150, top: 20, w: 120, h: 30)
            let br = mk("Bottom Right", "btn.BR", #selector(labPressed(_:))); place(br, x: w - 150, top: h - 60, w: 130, h: 30)
            let ce = mk("Centre", "btn.C", #selector(labPressed(_:))); place(ce, x: w / 2 - 60 + (fixtureFlag("--many") ? 0 : 150), top: h / 2 - 15 + (fixtureFlag("--many") ? 120 : 0), w: 120, h: 30)
            let mut = mk("Mutate", "btn.mutate", #selector(mutate)); place(mut, x: 200, top: 62, w: 100, h: 30)
            let tgt = mk("Target", "btn.target", #selector(labPressed(_:))); place(tgt, x: 320, top: 62, w: 100, h: 30); target = tgt
            let sh = mk("Open Sheet", "btn.sheet", #selector(openSheet)); place(sh, x: 440, top: 62, w: 110, h: 30)
            let pf = NSTextField(string: "abc SELECT xyz"); pf.delegate = self; pf.identifier = NSUserInterfaceItemIdentifier("field.prefilled"); pf.placeholderString = "Prefilled"
            place(pf, x: 30, top: 170, w: 350, h: 30); prefilled = pf
            let sec = NSSecureTextField(string: "s3cr3t-Value-42"); sec.identifier = NSUserInterfaceItemIdentifier("field.secure"); sec.delegate = self
            place(sec, x: 400, top: 170, w: 250, h: 30); secure = sec
            let sf = NSSearchField(frame: .zero); sf.stringValue = "find me"; sf.identifier = NSUserInterfaceItemIdentifier("field.search"); sf.delegate = self
            place(sf, x: 30, top: 220, w: 250, h: 30); search = sf
            if fixtureFlag("--clickview") { let c = ClickView(frame: .zero); place(c, x: 300, top: 220, w: 60, h: 40); clickView = c }
            if fixtureFlag("--spinner") {
                let sp = NSProgressIndicator(frame: .zero); sp.style = .bar; sp.isIndeterminate = true; sp.startAnimation(nil)
                place(sp, x: 30, top: h - 40, w: 250, h: 14)
            }
            if fixtureFlag("--web") {
                let cfg = WKWebViewConfiguration(); cfg.userContentController.add(self, name: "s")
                let web = WKWebView(frame: .zero, configuration: cfg)
                web.loadHTMLString("<html><body style='font:16px sans-serif'><input id=i aria-label='web input' style='width:300px;font-size:16px'><br><br><div id=c contenteditable=true aria-label='web editable' style='border:1px solid #888;width:300px;height:40px;font-size:16px'></div><script>function s(){webkit.messageHandlers.s.postMessage({i:document.getElementById('i').value,c:document.getElementById('c').innerText})};document.getElementById('i').addEventListener('input',s);document.getElementById('c').addEventListener('input',s)</script></body></html>", baseURL: nil)
                place(web, x: 30, top: 290, w: 420, h: 130)
            }
            if fixtureFlag("--many") {
                for i in 0..<128 {
                    let col = i % 8, row = i / 8
                    let tag = String(format: "%03d", i)
                    let v: NSView
                    switch i % 4 {
                    case 0, 3: let b = mk("M\(tag)", "many.\(tag)", #selector(manyPressed(_:))); b.bezelStyle = .rounded; v = b
                    case 1: let b = mk("D\(tag)", "dis.\(tag)", #selector(manyPressed(_:))); b.isEnabled = false; v = b
                    default: v = NSTextField(labelWithString: "T\(tag)")
                    }
                    place(v, x: 560 + CGFloat(col) * 95, top: 20 + CGFloat(row) * 38, w: 90, h: 26)
                }
            }
        } else {
            let large2 = large
            _ = large2
            button.frame = NSRect(x: 30, y: 130, width: 150, height: 40)
            label.frame = NSRect(x: 30, y: 180, width: 200, height: 24)
            cv.addSubview(label); cv.addSubview(button); cv.addSubview(input)
        }
        if fixtureFlag("--clickview") && !lab {
            let c = ClickView(frame: NSRect(x: 340, y: 10, width: 60, height: 40)); cv.addSubview(c); clickView = c
        }
        // --animate: animation far from the click view. --animate-near: animation inside the click view's neighbourhood.
        if fixtureFlag("--animate") { cv.addSubview(AnimView(frame: NSRect(x: 30, y: 10, width: 200, height: 40))) }
        if fixtureFlag("--animate-near") { cv.addSubview(AnimView(frame: NSRect(x: 340, y: 50, width: 60, height: 12))) }
        if fixtureFlag("--scroll") {
            let scroll = NSScrollView(frame: NSRect(x: 200, y: 105, width: 220, height: 70))
            scroll.hasVerticalScroller = true
            let tv = NSTextView(frame: NSRect(x: 0, y: 0, width: 200, height: 70))
            tv.isEditable = false
            tv.string = (1...200).map { "Scroll line \($0)" }.joined(separator: "\n")
            scroll.documentView = tv
            cv.addSubview(scroll)
            // Content offset, readable through accessibility: scrolling toward the end of the text increases it.
            offsetLabel.frame = NSRect(x: 30, y: 100, width: 160, height: 20)
            cv.addSubview(offsetLabel)
            scroll.contentView.postsBoundsChangedNotifications = true
            NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification, object: scroll.contentView, queue: .main) { [weak self, weak scroll] _ in
                self?.offsetLabel.stringValue = "Offset: \(Int(scroll?.contentView.bounds.origin.y ?? 0))"
            }
        }
        if lab, let pf = prefilled, !fixtureFlag("--editing") {
            window.makeFirstResponder(pf)
            pf.currentEditor()?.selectedRange = NSRange(location: 4, length: 6)   // selects "SELECT"
        } else {
            window.makeFirstResponder(fixtureFlag("--editing") ? input : button)
        }
        // --no-activate shows the window behind everything without making it key or activating the app, so the
        // person's current app stays frontmost (used by background tests).
        if fixtureFlag("--no-activate") {
            window.setIsVisible(true); window.orderBack(nil)
        } else {
            window.makeKeyAndOrderFront(nil)
            NSApp.activate(ignoringOtherApps: true)
        }
        for (sig, handler) in [(SIGUSR1, { [weak self] in self?.window.close() }), (SIGUSR2, { [weak self] in
            guard let self else { return }
            var f = self.window.frame; f.origin.x += 60; f.size.width += 40; self.window.setFrame(f, display: true)
        })] as [(Int32, () -> Void)] {
            signal(sig, SIG_IGN)
            let src = DispatchSource.makeSignalSource(signal: sig, queue: .main)
            src.setEventHandler(handler: handler); src.resume()
            sources.append(src)
        }
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in self?.publish() }
        publish()
    }
    var sources: [DispatchSourceSignal] = []
    func fieldValue(_ f: NSTextField?) -> String? { guard let f else { return nil }; return (f.currentEditor()?.string) ?? f.stringValue }
    func publish() {
        var s: [String: Any] = ["pid": ProcessInfo.processInfo.processIdentifier, "count": count, "submits": submits, "submitted_text": submittedText,
                                "input": fieldValue(input) ?? "", "counts": counts, "events": events, "many_last": manyLast, "sheet": sheetState, "web": webState,
                                "window_visible": window?.isVisible ?? false, "label": label.stringValue, "offset": offsetLabel.stringValue]
        if let p = fieldValue(prefilled) { s["prefilled"] = p }
        if let r = prefilled?.currentEditor()?.selectedRange { s["prefilled_sel"] = [r.location, r.length] }
        s["first_responder"] = (window?.firstResponder as? NSText)?.delegate.map { ($0 as? NSView)?.identifier?.rawValue ?? "text" } ?? String(describing: type(of: window?.firstResponder as Any))
        s["window_is_key"] = window?.isKeyWindow ?? false
        if let sec = secure { s["secure_length"] = sec.stringValue.count; s["secure_intact"] = sec.stringValue == "s3cr3t-Value-42" }
        if let q = fieldValue(search) { s["search"] = q }
        if let c = clickView { s["clickview_clicks"] = c.clicks }
        if let f = window?.frame { s["frame"] = [f.minX, f.minY, f.width, f.height] }
        guard let data = try? JSONSerialization.data(withJSONObject: s, options: [.sortedKeys]), data != lastJSON else { return }
        lastJSON = data
        try? FileManager.default.createDirectory(atPath: "/tmp/cu-live", withIntermediateDirectories: true)
        try? data.write(to: URL(fileURLWithPath: "/tmp/cu-live/state-\(ProcessInfo.processInfo.processIdentifier).json"), options: .atomic)
    }
    func controlTextDidChange(_ obj: Notification) { publish() }
    @objc func submitted() { submits += 1; submittedText = input.stringValue; label.stringValue = "Submitted: \(input.stringValue)"; note("submit:\(input.stringValue)"); publish() }
    @objc func increment() { count += 1; label.stringValue = "Count: \(count)"; note("increment"); publish() }
    @objc func labPressed(_ b: NSButton) {
        let id = b.identifier?.rawValue ?? b.title; counts[id, default: 0] += 1; note("press:\(id)"); label.stringValue = "Pressed: \(id)"; publish()
    }
    @objc func mutate() { target?.title = "Target (changed)"; counts["btn.mutate", default: 0] += 1; note("mutate"); publish() }
    @objc func manyPressed(_ b: NSButton) { manyLast = b.title; counts[b.identifier?.rawValue ?? b.title, default: 0] += 1; note("many:\(b.title)"); publish() }
    @objc func openSheet() {
        let sw = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 300, height: 110), styleMask: [.titled], backing: .buffered, defer: false)
        let cancel = NSButton(title: "Cancel", target: self, action: #selector(sheetCancel)); cancel.keyEquivalent = "\u{1b}"; cancel.frame = NSRect(x: 20, y: 20, width: 100, height: 30)
        let ok = NSButton(title: "OK", target: self, action: #selector(sheetOK)); ok.keyEquivalent = "\r"; ok.frame = NSRect(x: 170, y: 20, width: 100, height: 30)
        sw.contentView!.addSubview(cancel); sw.contentView!.addSubview(ok)
        sheet = sw; sheetState = "open"; note("sheet:open")
        window.beginSheet(sw) { _ in }
        publish()
    }
    @objc func sheetCancel() { if let sw = sheet { window.endSheet(sw) }; sheetState = "cancelled"; note("sheet:cancelled"); publish() }
    @objc func sheetOK() { if let sw = sheet { window.endSheet(sw) }; sheetState = "ok"; note("sheet:ok"); publish() }
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        if let d = m.body as? [String: Any] { webState = ["input": d["i"] as? String ?? "", "editable": d["c"] as? String ?? ""]; publish() }
    }
}
let app = NSApplication.shared
let delegate = Fixture()
app.delegate = delegate
// Accessory (no Dock tile) unless --regular is passed. A Dock-visible ("Foreground" type) fixture that dies while the
// agent that launched it is still running leaves a dead "Running in Background" tile in the Dock: loginwindow counts the
// launcher's process tree (same coalition) as the fixture's subordinates and keeps the tile until they all exit.
// An accessory app still has normal windows, can be activated, be frontmost and hold the key window, so tests are unaffected.
app.setActivationPolicy(fixtureFlag("--regular") ? .regular : .accessory)
app.run()
