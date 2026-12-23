// Native WebKit scroll-repro runner. Single file: swiftc -O -swift-version 5 ScrollRunner.swift -o out/scroll-runner
// Opens a borderless WKWebView window (accessory app, never activated, behind other windows, ignores the mouse), loads the fixture,
// synthesises trackpad scroll-wheel events IN-PROCESS (webView.scrollWheel(with:)), captures the window's composited pixels while it
// scrolls (CGWindowListCreateImage on this window id only), and writes one JSON result.
// Usage: scroll-runner --url URL --out FILE.json --png-dir DIR [--scrollers "sel1,sel2"] [--size 1440x900] [--flicks 5] [--no-capture] [--timeout 120]
import AppKit
import WebKit

// ---------- args ----------
var args = [String: String]()
var flags = Set<String>()
do {
    let a = Array(CommandLine.arguments.dropFirst()); var i = 0
    while i < a.count {
        if a[i].hasPrefix("--") { let k = String(a[i].dropFirst(2)); if i + 1 < a.count, !a[i + 1].hasPrefix("--") { args[k] = a[i + 1]; i += 2 } else { flags.insert(k); i += 1 } } else { i += 1 }
    }
}
if args["url"] == nil || args["out"] == nil || URL(string: args["url"]!) == nil {
    FileHandle.standardError.write("usage: scroll-runner --url URL --out FILE.json --png-dir DIR [--scrollers sel,sel] [--size WxH] [--flicks N] [--no-capture]\n".data(using: .utf8)!); exit(2)
}
let urlString: String = args["url"]!, url: URL = URL(string: args["url"]!)!, outPath: String = args["out"]!
let pngDir = args["png-dir"] ?? "/tmp/scroll-repro-png"
let scrollerSels = (args["scrollers"] ?? ".chat-transcript").components(separatedBy: ",").map { $0.trimmingCharacters(in: .whitespaces) }
let sizeParts = (args["size"] ?? "1440x900").split(separator: "x").compactMap { Double($0) }
let flickCount = Int(args["flicks"] ?? "5") ?? 5
let fracX = Double(args["fx"] ?? "0.5") ?? 0.5, fracY = Double(args["fy"] ?? "0.5") ?? 0.5
let captureIntervalMs = Double(args["capture-interval-ms"] ?? "0") ?? 0
let idleSecs = Double(args["idle"] ?? "0") ?? 0
let doSnap = flags.contains("snap")
let shotDir: String? = args["shots"]
let doCapture = !flags.contains("no-capture")
let overallTimeout = Double(args["timeout"] ?? "150") ?? 150
let probePath = args["probe"] ?? URL(fileURLWithPath: CommandLine.arguments[0]).deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("probe.js").path
try? FileManager.default.createDirectory(atPath: pngDir, withIntermediateDirectories: true)

func log(_ s: String) { FileHandle.standardError.write(("[runner] " + s + "\n").data(using: .utf8)!) }
func fail(_ s: String, code: Int32 = 1) -> Never { log("FATAL: " + s); exit(code) }
func now() -> Double { Double(DispatchTime.now().uptimeNanoseconds) / 1e9 }

// ---------- private WebKit switch: never treat our (covered) window as occluded ----------
func disableOcclusionDetection(_ view: WKWebView) -> String {
    let sel = NSSelectorFromString("_setWindowOcclusionDetectionEnabled:")
    guard view.responds(to: sel), let m = class_getInstanceMethod(type(of: view), sel) else { return "selector-missing" }
    typealias Fn = @convention(c) (AnyObject, Selector, Bool) -> Void
    unsafeBitCast(method_getImplementation(m), to: Fn.self)(view, sel, false)
    return "disabled"
}

// ---------- window capture (this process's window only) ----------
typealias CGWLCreateImage = @convention(c) (CGRect, UInt32, UInt32, UInt32) -> Unmanaged<CGImage>?
let captureFn: CGWLCreateImage? = {
    guard let h = dlopen(nil, RTLD_NOW), let s = dlsym(h, "CGWindowListCreateImage") else { return nil }
    return unsafeBitCast(s, to: CGWLCreateImage.self)
}()

struct Band { var start: Int; var len: Int }
struct FrameStat { var over: Bool; var t: Double; var scroller: Int; var blank: Double; var longest: Int; var bands: Int; var captureMs: Double }

final class Capturer {
    let windowID: CGWindowID
    var running = false
    var rect = CGRect.zero          // scroller rect in window points (top-left origin)
    var scrollerIndex = 0
    var frames = [FrameStat]()
    var worst = [(blank: Double, image: CGImage, t: Double, scroller: Int, rect: CGRect)]()
    var baseline = [Int: FrameStat]()
    let lock = NSLock()
    var failures = 0
    var whiteouts = 0
    var whiteTimes = [Double]()
    var firstError: String?
    init(_ id: CGWindowID) { windowID = id }

    func grab() -> CGImage? {
        guard let fn = captureFn else { return nil }
        // optionIncludingWindow (1<<3) | boundsIgnoreFraming (1<<0) | nominalResolution (1<<4)
        return fn(CGRect.null, 1 << 3, windowID, (1 << 0) | (1 << 4))?.takeRetainedValue()
    }

    /// Rows of the scroller rect that are one flat colour, grouped into runs of >= minRun points.
    func analyse(_ img: CGImage, rect r: CGRect) -> (Double, Int, Int) {
        let w = img.width, h = img.height
        guard let data = img.dataProvider?.data, let base = CFDataGetBytePtr(data) else { return (0, 0, 0) }
        let bpr = img.bytesPerRow, bpp = img.bitsPerPixel / 8
        let scaleX = Double(w) / Double(max(1, windowW)), scaleY = Double(h) / Double(max(1, windowH))
        let x0 = max(0, Int(r.minX * scaleX)), x1 = min(w, Int(r.maxX * scaleX))
        let y0 = max(0, Int(r.minY * scaleY)), y1 = min(h, Int(r.maxY * scaleY))
        if x1 - x0 < 8 || y1 - y0 < 8 { return (0, 0, 0) }
        var runs = [Int](), cur = 0
        let step = max(1, (x1 - x0) / 120)
        for y in y0..<y1 {
            let row = base + y * bpr
            let first = row + x0 * bpp
            let (b0, g0, r0) = (Int(first[0]), Int(first[1]), Int(first[2]))
            var uniform = true
            var x = x0
            while x < x1 { let p = row + x * bpp; if abs(Int(p[0]) - b0) > 3 || abs(Int(p[1]) - g0) > 3 || abs(Int(p[2]) - r0) > 3 { uniform = false; break }; x += step }
            if uniform { cur += 1 } else { if cur > 0 { runs.append(cur); cur = 0 } }
        }
        if cur > 0 { runs.append(cur) }
        let minRun = Int(100 * scaleY)
        let big = runs.filter { $0 >= minRun }
        return (Double(big.reduce(0, +)) / Double(y1 - y0), (big.max() ?? 0), big.count)
    }
    var windowW = 1, windowH = 1
    var latest = [String: (Double, Double)]()   // selector -> (scrollTop, max) from the page, per rAF
    var currentSel = ""
    /// True while the scroller is in elastic overscroll (scrollTop < 0 or > max): the bounce legitimately shows background, it is not a paint gap.
    func isOver() -> Bool { lock.lock(); defer { lock.unlock() }; guard let l = latest[currentSel] else { return false }; return l.0 < -1 || l.0 > l.1 + 1 }

    func loop() {
        DispatchQueue.global(qos: .userInitiated).async {
            while self.running {
                let t0 = now()
                guard let img = self.grab() else {
                    self.lock.lock(); self.failures += 1; self.lock.unlock()
                    if self.failures > 50 { self.firstError = "CGWindowListCreateImage returned nil 50 times"; return }
                    usleep(20000); continue
                }
                let (blank, longest, bands) = self.analyse(img, rect: self.rect)
                if blank > 0.9 {
                    // Whole-window flat colour = the window surface itself was not composited (harness artefact, not a tile gap): count, do not score.
                    let (wb, _, _) = self.analyse(img, rect: CGRect(x: 0, y: 0, width: self.windowW, height: self.windowH))
                    if wb > 0.9 { self.lock.lock(); self.whiteouts += 1; self.whiteTimes.append(t0); self.lock.unlock(); continue }
                }
                let dt = (now() - t0) * 1000
                let st = FrameStat(over: self.isOver(), t: t0, scroller: self.scrollerIndex, blank: blank, longest: longest, bands: bands, captureMs: dt)
                self.lock.lock()
                self.frames.append(st)
                if self.baseline[st.scroller] == nil { self.baseline[st.scroller] = st }
                if !st.over { self.worst.append((blank, img, t0, st.scroller, self.rect)) }
                else { self.worst.append((0, img, t0, st.scroller, self.rect)) }
                self.worst.sort { $0.blank > $1.blank }
                if self.worst.count > 5 { self.worst.removeLast(self.worst.count - 5) }
                self.lock.unlock()
                if captureIntervalMs > 0 { usleep(UInt32(captureIntervalMs * 1000)) }
            }
        }
    }
}

// ---------- scroll script (deterministic) ----------
struct WheelStep { var at: Double; var delta: Double; var phase: Int; var momentum: Int }  // phase: 1 began 2 changed 4 ended; momentum: 1 begin 2 continue 3 end
let tickHz = 120.0, tick = 1.0 / tickHz
/// One fast trackpad flick: 14 finger events ramping 12..116 px, then exponential momentum (0.955/tick) until < 1.5 px.
func flick(startAt: Double, direction: Double) -> ([WheelStep], Double) {
    var steps = [WheelStep](), t = startAt
    var last = 0.0
    for i in 0..<14 { last = 12 + Double(i) * 8; steps.append(WheelStep(at: t, delta: last * direction, phase: i == 0 ? 1 : 2, momentum: 0)); t += tick }
    steps.append(WheelStep(at: t, delta: 0, phase: 4, momentum: 0)); t += tick
    var v = last * 0.9, first = true
    while v >= 1.5 { steps.append(WheelStep(at: t, delta: v * direction, phase: 0, momentum: first ? 1 : 2)); first = false; v *= 0.955; t += tick }
    steps.append(WheelStep(at: t, delta: 0, phase: 0, momentum: 3)); t += tick
    return (steps, t)
}
func makeScript(startAtBottom: Bool) -> ([WheelStep], Double) {
    // +1 = wheel delta positive = content moves down = scrollTop decreases ("up", towards older).
    let dirs: [Double] = startAtBottom ? (Array(repeating: 1.0, count: flickCount) + Array(repeating: -1.0, count: flickCount)) : (Array(repeating: -1.0, count: flickCount) + Array(repeating: 1.0, count: flickCount))
    var all = [WheelStep](), t = 0.0
    for d in dirs { let (s, end) = flick(startAt: t, direction: d); all += s; t = end + 0.12 }
    return (all, t)
}

// ---------- app ----------
final class Runner: NSObject, WKNavigationDelegate, WKScriptMessageHandler {
    func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
        if let a = m.body as? [Any], a.count == 3, let sel = a[0] as? String, let v = (a[1] as? NSNumber)?.doubleValue, let mx = (a[2] as? NSNumber)?.doubleValue { cap?.lock.lock(); cap?.latest[sel] = (v, mx); cap?.lock.unlock() }
    }
    let app = NSApplication.shared
    var window: NSWindow!
    var web: WKWebView!
    var cap: Capturer!
    var result = [String: Any]()
    var occlusionNote = ""
    var eventDiag = [String]()
    var scrollerResults = [[String: Any]]()
    var startedAt = now()

    func js(_ body: String, _ done: @escaping (Any?) -> Void) {
        web.callAsyncJavaScript(body, arguments: [:], in: nil, in: .page) { r in
            switch r { case .success(let v): done(v); case .failure(let e): log("JS error: \(e)"); done(nil) }
        }
    }

    func start() {
        app.setActivationPolicy(.accessory)
        let w = sizeParts.count == 2 ? sizeParts[0] : 1440, h = sizeParts.count == 2 ? sizeParts[1] : 900
        // No display (lid closed / display asleep): WebKit's WebContent process cannot run, so fail loudly instead of crashing.
        guard let mainScreen = NSScreen.main ?? NSScreen.screens.first else { fail("no display attached (lid closed or display asleep): the WKWebView harness needs a screen; JS-side attribution cannot run either", code: 3) }
        let screenFrame = mainScreen.frame
        let fw = min(w, screenFrame.width), fh = min(h, screenFrame.height)
        let cfg = WKWebViewConfiguration()
        cfg.userContentController.add(self, name: "st")
        if let probe = try? String(contentsOfFile: probePath, encoding: .utf8) {
            cfg.userContentController.addUserScript(WKUserScript(source: probe, injectionTime: .atDocumentStart, forMainFrameOnly: true))
        } else { fail("cannot read probe.js at \(probePath)") }
        web = WKWebView(frame: NSRect(x: 0, y: 0, width: fw, height: fh), configuration: cfg)
        web.navigationDelegate = self
        occlusionNote = disableOcclusionDetection(web)
        window = NSWindow(contentRect: NSRect(x: screenFrame.minX, y: screenFrame.minY, width: fw, height: fh), styleMask: [.borderless], backing: .buffered, defer: false)
        window.contentView = web
        window.isReleasedWhenClosed = false
        window.hidesOnDeactivate = false
        window.ignoresMouseEvents = true                 // never intercepts the user's pointer
        window.level = NSWindow.Level(rawValue: Int(CGWindowLevelForKey(.desktopWindow)) + 1)   // behind every normal window
        window.collectionBehavior = [.stationary, .ignoresCycle, .transient, .canJoinAllSpaces]
        window.backgroundColor = .white
        window.orderBack(nil)                            // on screen, never key, never activated
        cap = Capturer(CGWindowID(window.windowNumber))
        cap.windowW = Int(fw); cap.windowH = Int(fh)
        log("window \(window.windowNumber) \(Int(fw))x\(Int(fh)) at \(window.frame.origin) level \(window.level.rawValue) occlusion=\(occlusionNote) capture=\(doCapture ? (captureFn == nil ? "UNAVAILABLE" : "CGWindowListCreateImage") : "off")")
        web.load(URLRequest(url: url))
        Timer.scheduledTimer(withTimeInterval: 0.5, repeats: true) { [self] t in
            if now() - startedAt > overallTimeout { t.invalidate(); finish(error: "overall timeout \(overallTimeout)s in stage \(stage)") }
        }
        waitReady()
    }
    var stage = "loading"
    func webView(_ webView: WKWebView, didFail navigation: WKNavigation!, withError error: Error) { finish(error: "navigation failed: \(error)") }
    func webView(_ webView: WKWebView, didFailProvisionalNavigation navigation: WKNavigation!, withError error: Error) { finish(error: "provisional navigation failed: \(error)") }
    func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { finish(error: "WebContent process terminated (crash or jetsam)") }

    func waitReady() {
        stage = "waiting for fixture"
        js("return String(window.__fixtureReady)") { [self] v in
            let s = (v as? String) ?? "nil"
            if s == "true" { throttleThenScroll() }
            else if s == "failed" { js("return JSON.stringify({fx: window.__fixture, errors: window.__probe && window.__probe.errors})") { r in self.finish(error: "fixture failed: \(r ?? "?")") } }
            else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { self.waitReady() } }
        }
    }

    /// --shots DIR: settled CG captures (top, then every scroller programmatically moved to its middle) and exit. No wheel events, no measurement.
    func doShots() {
        stage = "shots"
        let tag = args["tag"] ?? "shot"
        func shot(_ name: String, _ done: @escaping () -> Void) {
            DispatchQueue.main.asyncAfter(deadline: .now() + 1.4) {
                DispatchQueue.global().async {
                    if let img = self.cap.grab() {
                        try? FileManager.default.createDirectory(atPath: shotDir!, withIntermediateDirectories: true)
                        let path = "\(shotDir!)/\(tag)-\(name).png"
                        if let d = NSBitmapImageRep(cgImage: img).representation(using: .png, properties: [:]) { try? d.write(to: URL(fileURLWithPath: path)); log("shot \(path)") }
                    } else { log("shot \(name): capture failed") }
                    DispatchQueue.main.async { done() }
                }
            }
        }
        func mids(_ i: Int) {
            if i >= scrollerSels.count { return finish(error: nil) }
            js("var e = document.querySelector(\(jsonString(scrollerSels[i]))); return window.__probe.setScrollTop(\(jsonString(scrollerSels[i])), Math.max(0, (e.scrollHeight - e.clientHeight) / 2))") { _ in shot("mid-scroller\(i)") { mids(i + 1) } }
        }
        shot("top") { mids(0) }
    }

    func throttleThenScroll() {
        if shotDir != nil { return doShots() }
        stage = "throttle check"
        js("return JSON.stringify(await window.__probe.throttleCheck(2000))") { [self] v in
            if let s = v as? String, let d = try? JSONSerialization.jsonObject(with: Data(s.utf8)) { result["throttleCheck"] = d }
            result["occlusionDetection"] = occlusionNote
            result["windowOcclusionVisible"] = window.occlusionState.contains(.visible)
            runScrollers(0)
        }
    }

    var measuring = false
    var hb = [(t: Double, lat: Double, vis: Bool, occl: Bool, active: Bool)]()
    var snaps = [(t: Double, flat: Bool, err: Bool)]()
    func startHeartbeat() {
        Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [self] tm in
            if finished { tm.invalidate(); return }
            let t0 = now()
            web.evaluateJavaScript("1") { [self] _, e in
                hb.append((t: t0, lat: e == nil ? (now() - t0) * 1000 : -1, vis: window.isVisible, occl: window.occlusionState.contains(.visible), active: NSApp.isActive))
            }
        }
        if doSnap { Timer.scheduledTimer(withTimeInterval: 0.4, repeats: true) { [self] tm in
            if finished { tm.invalidate(); return }
            let t0 = now()
            web.takeSnapshot(with: nil) { [self] img, e in
                guard let img = img, let tiff = img.tiffRepresentation, let rep = NSBitmapImageRep(data: tiff), let cg = rep.cgImage else { snaps.append((t: t0, flat: false, err: true)); return }
                let c = Capturer(0); c.windowW = cg.width; c.windowH = cg.height
                let (b, _, _) = c.analyse(cg, rect: CGRect(x: 0, y: 0, width: cg.width, height: cg.height))
                snaps.append((t: t0, flat: b > 0.9, err: false))
            }
        } }
    }
    var clockOffset = 0.0   // runnerNow - pageNow (seconds)
    var samples = [Int: [[Double]]]()
    var settled = [[String: Any]]()
    func runScrollers(_ idx: Int) {
        if idx == 0 {
            startHeartbeat()
            stage = "start probe"
            js("window.__probe.startMutations(); \(scrollerSels.map { "window.__probe.trackScroller(\(jsonString($0)));" }.joined()) window.__probe.start(); return true") { [self] _ in
                measuring = true
                let r0 = now()
                js("return window.__probe.now()") { v in if let pn = v as? Double { self.clockOffset = (r0 + now()) / 2 - pn / 1000 } }
                if doCapture { cap.running = true; cap.loop() }
                if idleSecs > 0 { stage = "idle"; DispatchQueue.main.asyncAfter(deadline: .now() + idleSecs) { self.stopAndCollect() } } else { runScroller(0) }
            }
        }
    }
    func jsonString(_ s: String) -> String { String(data: try! JSONSerialization.data(withJSONObject: s, options: .fragmentsAllowed), encoding: .utf8)! }

    func runScroller(_ idx: Int) {
        if idx >= scrollerSels.count { return stopAndCollect() }
        stage = "scroller \(idx)"
        let sel = scrollerSels[idx]
        js("return JSON.stringify(window.__probe.rect(\(jsonString(sel))))") { [self] v in
            guard let s = v as? String, let r = try? JSONSerialization.jsonObject(with: Data(s.utf8)) as? [String: Double] else { return finish(error: "scroller not found: \(sel)") }
            let rect = CGRect(x: r["x"]!, y: r["y"]!, width: r["w"]!, height: r["h"]!)
            let atBottom = r["scrollTop"]! + r["clientHeight"]! >= r["scrollHeight"]! - 4
            cap.lock.lock(); cap.rect = rect; cap.scrollerIndex = idx; cap.currentSel = sel; cap.lock.unlock()
            let px = rect.minX + rect.width * fracX, py = rect.minY + rect.height * fracY
            js("return JSON.stringify(window.__probe.hit(\(jsonString(sel)), \(px), \(py)))") { h in if let h = h as? String { log("hit-test at scroller centre: \(h)"); self.eventDiag.append("hit \(sel): \(h)") } }
            let (script, total) = makeScript(startAtBottom: atBottom)
            log("scroller \(sel) rect=\(rect) scrollTop=\(r["scrollTop"]!) scrollHeight=\(r["scrollHeight"]!) atBottom=\(atBottom) events=\(script.count) planned=\(String(format: "%.1f", total))s")
            let centre = NSPoint(x: px, y: web.isFlipped ? py : web.bounds.height - py)   // view coords; WKWebView is flipped (top-left origin)
            var next = 0
            let t0 = now()
            let timer = DispatchSource.makeTimerSource(queue: .main)
            timer.schedule(deadline: .now(), repeating: tick / 2, leeway: .microseconds(200))
            timer.setEventHandler { [self] in
                let el = now() - t0
                while next < script.count && script[next].at <= el { deliver(script[next], at: centre); next += 1 }
                if next >= script.count && el > total + 0.3 {
                    timer.cancel()
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.6) { self.runScroller(idx + 1) }   // settle: late tile paints are captured too
                }
            }
            timer.resume()
        }
    }

    var delivered = 0
    func deliver(_ s: WheelStep, at p: NSPoint) {
        let winPoint = web.convert(p, to: nil)                       // window coords, bottom-left
        let screenPt = window.convertPoint(toScreen: winPoint)       // global, bottom-left
        let primaryH = NSScreen.screens.first?.frame.height ?? 900
        guard let cg = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 1, wheel1: Int32(s.delta.rounded()), wheel2: 0, wheel3: 0) else { return }
        cg.location = CGPoint(x: screenPt.x, y: primaryH - screenPt.y)
        cg.setIntegerValueField(.scrollWheelEventIsContinuous, value: 1)
        cg.setIntegerValueField(.scrollWheelEventScrollPhase, value: Int64(s.phase))
        cg.setIntegerValueField(.scrollWheelEventMomentumPhase, value: Int64(s.momentum))
        cg.setDoubleValueField(.scrollWheelEventPointDeltaAxis1, value: s.delta)
        cg.setDoubleValueField(.scrollWheelEventFixedPtDeltaAxis1, value: s.delta)
        cg.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(window.windowNumber))
        cg.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(window.windowNumber))
        guard let ev = NSEvent(cgEvent: cg) else { return }
        if delivered < 2 { eventDiag.append("ev window#\(ev.windowNumber) (ours \(window.windowNumber)) loc=\(ev.locationInWindow) wantedInWindow=\(winPoint) precise=\(ev.hasPreciseScrollingDeltas) dy=\(ev.scrollingDeltaY) phase=\(ev.phase.rawValue) mom=\(ev.momentumPhase.rawValue)"); log(eventDiag.last!) }
        delivered += 1
        web.scrollWheel(with: ev)
    }

    func stopAndCollect() {
        stage = "collect"
        cap.running = false
        usleep(100_000)
        js("return JSON.stringify(window.__probe.stop())") { [self] v in
            guard let s = v as? String, let probe0 = try? JSONSerialization.jsonObject(with: Data(s.utf8)) else { return finish(error: "probe.stop returned nothing") }
            var probe = probe0 as! [String: Any]
            if var sc = probe["scrollers"] as? [String: Any] {
                for (i, sel) in scrollerSels.enumerated() { if var e = sc[sel] as? [String: Any] { samples[i] = e["samples"] as? [[Double]] ?? []; e.removeValue(forKey: "samples"); sc[sel] = e } }
                probe["scrollers"] = sc
            }
            result["probe"] = probe
            js("return JSON.stringify({errors: window.__probe.errors, warnings: window.__probe.warnings, unmockedIpc: window.__probe.unmockedIpc, fixture: window.__fixture, visibility: document.visibilityState, hasFocus: document.hasFocus(), dpr: window.devicePixelRatio, viewport: [innerWidth, innerHeight]})") { r in
                if let s = r as? String, let d = try? JSONSerialization.jsonObject(with: Data(s.utf8)) { self.result["page"] = d }
                self.verifyWorst(0)
            }
        }
    }

    /// A blank band only counts as "blank then pop" if the same scroll position, once settled, is NOT blank. Re-scrolls programmatically to the scrollTop
    /// the page reported nearest each worst frame, waits for paint, captures again and compares.
    func verifyWorst(_ n: Int) {
        stage = "verify worst frames"
        cap.lock.lock(); let worst = cap.worst; cap.lock.unlock()
        if !doCapture || n >= worst.count || worst[n].blank < 0.05 { return finish(error: nil) }
        let w = worst[n]
        let tPage = w.t - clockOffset
        let sm = samples[w.scroller] ?? []
        guard let nearest = sm.min(by: { abs($0[0] / 1000 - tPage) < abs($1[0] / 1000 - tPage) }) else { return verifyWorst(n + 1) }
        let sel = scrollerSels[w.scroller]
        js("return window.__probe.setScrollTop(\(jsonString(sel)), \(nearest[1]))") { [self] _ in
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.9) {
                self.cap.windowW = self.cap.windowW
                DispatchQueue.global().async {
                    var best = 1.0, longest = 0
                    for _ in 0..<3 { if let img = self.cap.grab() { let (b, l, _) = self.cap.analyse(img, rect: w.rect); best = min(best, b); longest = max(longest, l) }; usleep(60000) }
                    DispatchQueue.main.async {
                        self.settled.append(["worstRank": n + 1, "scroller": sel, "scrollTopNearest": nearest[1], "frameBlank": w.blank, "settledBlankAtSameScrollTop": best, "settledLongestBandPts": longest,
                                             "classification": (w.blank - best > 0.10) ? "TRANSIENT blank (blank then settles)" : "persistent whitespace (not a paint gap)"])
                        self.verifyWorst(n + 1)
                    }
                }
            }
        }
    }

    func capturedSummary() -> [String: Any] {
        cap.lock.lock(); defer { cap.lock.unlock() }
        let fr = cap.frames
        var perScroller = [[String: Any]]()
        for i in 0..<scrollerSels.count {
            let allF = fr.filter { $0.scroller == i }
            let overF = allF.filter { $0.over }, f = allF.filter { !$0.over }
            let blanks = f.map { $0.blank }
            let base = cap.baseline[i]?.blank ?? 0
            perScroller.append([
                "selector": scrollerSels[i], "frames": f.count, "overscrollFramesExcluded": overF.count, "maxBlankDuringOverscroll(legit bounce)": overF.map { $0.blank }.max() ?? 0, "baselineBlank": base,
                "maxBlank": blanks.max() ?? 0, "framesBlankOver10pct": blanks.filter { $0 > 0.10 }.count, "framesBlankOver25pct": blanks.filter { $0 > 0.25 }.count,
                "maxLongestBandPts": f.map { $0.longest }.max() ?? 0,
                "framesExceedingBaselineBy10pct": blanks.filter { $0 > base + 0.10 }.count,
                "maxBlankMinusBaseline": (blanks.max() ?? 0) - base,
            ])
        }
        let ms = fr.map { $0.captureMs }.sorted()
        var pngs = [[String: Any]]()
        for (n, w) in cap.worst.enumerated() {
            let path = "\(pngDir)/\(args["tag"] ?? "run")-worst\(n + 1)-s\(w.scroller)-\(Int(w.blank * 100))pct.png"
            let rep = NSBitmapImageRep(cgImage: w.image)
            if let d = rep.representation(using: .png, properties: [:]) { try? d.write(to: URL(fileURLWithPath: path)); pngs.append(["path": path, "blank": w.blank, "scroller": w.scroller]) }
        }
        return ["method": captureFn == nil ? "none" : "CGWindowListCreateImage (this window id only, composited by WindowServer, nominal resolution)",
                "totalFrames": fr.count, "wholeWindowWhiteoutsExcluded": cap.whiteouts, "captureIntervalMs": captureIntervalMs, "captureFailures": cap.failures, "captureError": cap.firstError as Any,
                "captureMsP50": ms.isEmpty ? 0 : ms[ms.count / 2], "captureMsMax": ms.last ?? 0,
                "capturedFps": fr.count > 1 ? Double(fr.count) / (fr.last!.t - fr.first!.t) : 0,
                "perScroller": perScroller, "worstFramePngs": pngs,
                "series": fr.map { [($0.t - (fr.first?.t ?? 0)) , $0.blank, Double($0.scroller)] }.enumerated().filter { $0.offset % 2 == 0 }.map { $0.element }]
    }

    func pct(_ a: [Double], _ p: Double) -> Double { let s = a.sorted(); return s.isEmpty ? 0 : s[min(s.count - 1, Int(p * Double(s.count)))] }
    func responsiveness() -> [String: Any] {
        let lat = hb.filter { $0.lat >= 0 }.map { $0.lat }
        return ["pings": hb.count, "failedPings": hb.filter { $0.lat < 0 }.count, "roundTripMsP50": pct(lat, 0.5), "p95": pct(lat, 0.95), "max": lat.max() ?? 0, "over250ms": lat.filter { $0 > 250 }.count,
                "windowNotVisiblePings": hb.filter { !$0.vis }.count, "windowOccludedPings": hb.filter { !$0.occl }.count, "appActivePings": hb.filter { $0.active }.count]
    }
    func whiteoutReport() -> [String: Any] {
        cap.lock.lock(); let wt = cap.whiteTimes; cap.lock.unlock()
        var gaps = [[Double]]()
        if let pr = result["probe"] as? [String: Any], let r2 = pr["round2"] as? [String: Any], let g = r2["longGapsAbs"] as? [[Double]] { gaps = g.map { [$0[0] / 1000 + clockOffset, $0[1] / 1000 + clockOffset] } }
        func near(_ t: Double, _ w: Double) -> Bool { gaps.contains { t >= $0[0] - w && t <= $0[1] + w } }
        var runs = 0, last = -9.0
        for t in wt { if t - last > 0.3 { runs += 1 }; last = t }
        let nearGap = wt.filter { near($0, 0.15) }.count
        let nearStall = wt.filter { t in hb.contains { $0.lat > 250 && abs($0.t - t) < 0.3 } }.count
        let hidden = wt.filter { t in hb.contains { (!$0.vis || !$0.occl) && abs($0.t - t) < 0.3 } }.count
        // baseline: share of captured-frame times that are within 150 ms of a long gap
        cap.lock.lock(); let fr = cap.frames; cap.lock.unlock()
        let base = fr.isEmpty ? 0 : Double(fr.filter { near($0.t, 0.15) }.count) / Double(fr.count)
        return ["frames": wt.count, "episodes": runs, "framesNearLongRafGap(<=150ms)": nearGap, "framesNearHeartbeatOver250ms": nearStall, "framesWhileWindowNotVisibleOrOccluded": hidden,
                "baselineShareOfAllFramesNearLongGap": base, "longRafGapsInRun": gaps.count, "firstAtSec": wt.first.map { $0 - (cap.frames.first?.t ?? $0) } as Any]
    }
    var finished = false
    func finish(error: String?) {
        if finished { return }; finished = true
        if let e = error { result["runnerError"] = e; log("ERROR: \(e)") }
        result["capture"] = doCapture ? capturedSummary() : ["method": "off (--no-capture)"]
        result["worstFrameVerification"] = settled
        result["responsiveness"] = responsiveness()
        result["whiteouts"] = whiteoutReport()
        result["snapshotSpotChecks"] = ["count": snaps.count, "flat": snaps.filter { $0.flat }.count, "errors": snaps.filter { $0.err }.count]
        result["eventDiagnostics"] = eventDiag
        result["eventsDelivered"] = delivered
        result["config"] = ["url": urlString, "scrollers": scrollerSels, "flicks": flickCount, "size": sizeParts, "tickHz": tickHz, "capture": doCapture]
        if let d = try? JSONSerialization.data(withJSONObject: result, options: [.prettyPrinted, .sortedKeys]) { try? d.write(to: URL(fileURLWithPath: outPath)) }
        log("wrote \(outPath)")
        exit(error == nil ? 0 : 1)
    }
}

let runner = Runner()
DispatchQueue.main.async { runner.start() }
NSApplication.shared.run()
