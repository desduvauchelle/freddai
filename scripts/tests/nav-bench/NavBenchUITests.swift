import XCTest

/// Navigation benchmark against the offline fixture companion app. Driven by scripts/tests/nav-bench/run.sh.
/// Writes <dir>/steps.jsonl (one line per step: wall-clock epoch ms of action / ~300 ms shot / content seen) and screenshots.
/// The JS-side timings (nav_timing / fetch_timing) are joined to these steps by run.sh via the app's diag log.
/// Env (TEST_RUNNER_ prefix on xcodebuild): NAVBENCH_DIR (required), NAVBENCH_DUMP=1 prints hierarchy at each shot.
final class NavBenchUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var dir = ""
  private var dump = false
  private var web: XCUIElement { app.webViews.firstMatch }
  private var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }
  override func setUp() { continueAfterFailure = true }

  private func now() -> Int { Int(Date().timeIntervalSince1970 * 1000) }
  private func write(_ obj: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: obj, options: [.sortedKeys]), var line = String(data: data, encoding: .utf8) else { return }
    line += "\n"
    let path = dir + "/steps.jsonl"
    if let h = FileHandle(forWritingAtPath: path) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); h.closeFile() }
    else { try? line.write(toFile: path, atomically: true, encoding: .utf8) }
  }
  private func shot(_ name: String) {
    try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
  }

  /// What the user sees in the conversation area right now: content (transcript text), loading (placeholder text), blank.
  private func threadState() -> String {
    guard web.exists else { return "no-webview" }
    let loading = web.staticTexts.matching(NSPredicate(format: "label BEGINSWITH[c] %@", "Loading")).firstMatch.exists
    let n = web.staticTexts.count
    if n >= 4 && !loading { return "content(\(n) texts)" }
    if loading { return "loading-placeholder(\(n) texts)" }
    return n == 0 ? "blank(0 texts)" : "partial(\(n) texts)"
  }
  private func threadContent() -> Bool { threadState().hasPrefix("content") }

  /// Runs `action`, takes a screenshot ~300 ms later, then polls `ready` and screenshots again.
  @discardableResult
  private func step(_ name: String, timeout: TimeInterval = 30, action: () -> Void, state: () -> String, ready: () -> Bool) -> Bool {
    let t0 = now()
    action()
    let tAct = now()
    let wait = 0.3 - Double(tAct - t0) / 1000
    if wait > 0 { Thread.sleep(forTimeInterval: wait) }
    let tShot = now()
    shot("\(name)-300ms")
    let tShotDone = now()
    let seen = state()
    let tState = now()
    if dump { print("NAVDUMP \(name)\n\(app.debugDescription)") }
    var ok = ready()
    while !ok && Double(now() - t0) / 1000 < timeout { Thread.sleep(forTimeInterval: 0.1); ok = ready() }
    let tReady = now()
    shot("\(name)-content")
    write(["step": name, "t_start": t0, "t_action_done": tAct, "t_shot": tShot, "t_shot_done": tShotDone, "t_state": tState, "state_at_300ms": seen, "t_content_ui": ok ? tReady : NSNull(), "content_reached": ok, "ui_ms_to_content": ok ? tReady - tAct : NSNull(), "action_ms": tAct - t0, "tap_retries": tapRetries])
    tapRetries = 0
    return ok
  }
  /// The app deletes commander-diag.log on every launch, so copy it out before each terminate (and at the end). run.sh passes the container path.
  private func saveDiag(_ tag: String) {
    let data = ProcessInfo.processInfo.environment["NAVBENCH_APP_DATA"] ?? ""
    guard !data.isEmpty else { return }
    let dst = "\(dir)/diag-\(tag).log"
    try? FileManager.default.removeItem(atPath: dst)
    try? FileManager.default.copyItem(atPath: data + "/Library/Caches/commander-diag.log", toPath: dst)
  }
  private func mark(_ name: String) { write(["marker": name, "t": now()]) }

  private func launch(_ name: String) -> Bool {
    saveDiag("pre-\(name)")
    app.terminate()
    return step(name, timeout: 90, action: { app.launch() }, state: { dashboardState() }, ready: { dashboardReady() })
  }
  private func dashboardRows() -> XCUIElementQuery { app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")) }
  private func dashboardReady() -> Bool { app.scrollViews["dashboard-scroll"].exists && dashboardRows().firstMatch.exists }
  private func dashboardState() -> String {
    let scroll = app.scrollViews["dashboard-scroll"].exists
    let rows = dashboardRows().count
    return rows > 0 ? "content(\(rows) thread rows)" : (scroll ? "dashboard-shell-no-rows" : "no-dashboard")
  }
  private func ensureOverview() {
    let control = app.segmentedControls["dashboard-page-control"]
    if control.waitForExistence(timeout: 15) { let o = control.buttons["Overview"]; if !o.isSelected { o.tap() } }
    _ = dashboardRows().firstMatch.waitForExistence(timeout: 30)
  }
  private func rowIdentifier(_ index: Int) -> String? {
    let q = dashboardRows()
    guard q.count > index else { return nil }
    return q.element(boundBy: index).identifier
  }
  private func row(_ id: String) -> XCUIElement { app.buttons[id] }
  private func tapRow(_ id: String) {
    let r = row(id)
    let scroll = app.scrollViews["dashboard-scroll"]
    let win = app.windows.firstMatch.frame
    func onScreen() -> Bool { r.exists && !r.frame.isEmpty && r.frame.minY > 150 && r.frame.maxY < win.height - 60 && r.frame.midX > 0 && r.frame.midX < win.width }
    for _ in 0..<8 where !onScreen() { scroll.swipeUp(velocity: .slow) }
    for _ in 0..<8 where !onScreen() { scroll.swipeDown(velocity: .slow) }
    tapRetries = 0
    for attempt in 0..<3 {
      if attempt > 0 { tapRetries += 1; for _ in 0..<4 where !onScreen() { scroll.swipeUp(velocity: .slow) } }
      if r.exists { r.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.5)).tap() }
      // A tap that did not open a thread (dashboard still settling) is retried; the thread composer proves it opened.
      if app.textViews.firstMatch.waitForExistence(timeout: 1.5) { return }
    }
  }
  private var tapRetries = 0
  private var threadOpen: Bool { app.textViews.firstMatch.exists && web.exists && !app.scrollViews["dashboard-scroll"].isHittable }

  /// Closes the thread sheet back to the dashboard. iPhone: drag the sheet down. iPad: tap the dimmed area beside the form sheet, falling back to expand + close X.
  private func back() {
    let window = app.windows.firstMatch
    if isPad {
      window.coordinate(withNormalizedOffset: CGVector(dx: 0.03, dy: 0.5)).tap()
      if app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 2), !app.textViews.firstMatch.exists { return }
      if app.buttons["thread-expand"].exists { app.buttons["thread-expand"].tap(); sleep(1) }
      if app.buttons["Close conversation"].waitForExistence(timeout: 3) { app.buttons["Close conversation"].tap() }
    } else {
      let point = window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: web.frame.midX - window.frame.minX, dy: web.frame.minY - window.frame.minY + 7))
      point.press(forDuration: 0.1, thenDragTo: point.withOffset(CGVector(dx: 0, dy: window.frame.height * 0.65)))
    }
  }
  private func backAndWait(_ name: String) {
    let t0 = now()
    back()
    let ok = app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10)
    Thread.sleep(forTimeInterval: 0.5)
    write(["marker": "back:\(name)", "t": now(), "t_start": t0, "dashboard_visible": ok])
    shot("\(name)-after-back")
  }

  func testNavigationBenchmark() throws {
    dir = ProcessInfo.processInfo.environment["NAVBENCH_DIR"] ?? ""
    XCTAssertFalse(dir.isEmpty, "NAVBENCH_DIR not set")
    dump = ProcessInfo.processInfo.environment["NAVBENCH_DUMP"] == "1"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try? FileManager.default.removeItem(atPath: dir + "/steps.jsonl")
    XCUIDevice.shared.orientation = .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }

    // S1 cold launch (run.sh reinstalls the app first, so there is no disk cache) and S2 warm relaunch.
    XCTAssertTrue(launch("S1-cold-launch"), "S1: dashboard never showed thread rows")
    sleep(2)
    XCTAssertTrue(launch("S2-warm-relaunch"), "S2: dashboard never showed thread rows")
    ensureOverview()

    // S3 Master Chief tab.
    app.segmentedControls["dashboard-page-control"].buttons["Master Chief"].waitForExistence(timeout: 5)
    step("S3-master-chief", action: { app.segmentedControls["dashboard-page-control"].buttons["Master Chief"].tap() }, state: { threadState() }, ready: { threadContent() })
    ensureOverview(); sleep(1)

    // S4 thread open + back.
    guard let a = rowIdentifier(0), let b = rowIdentifier(1) else { XCTFail("fewer than two dashboard thread rows"); return }
    mark("threads A=\(a) B=\(b)")
    step("S4-open-thread-A", action: { tapRow(a) }, state: { threadState() }, ready: { threadContent() })
    sleep(1); backAndWait("S4-open-thread-A")

    // S5 reopen the same thread 5 times, then alternate A/B 3 times each.
    for i in 1...5 {
      step("S5-reopen-A-\(i)", action: { tapRow(a) }, state: { threadState() }, ready: { threadContent() })
      sleep(1); backAndWait("S5-reopen-A-\(i)")
    }
    for i in 1...3 {
      step("S5-alternate-B-\(i)", action: { tapRow(b) }, state: { threadState() }, ready: { threadContent() })
      sleep(1); backAndWait("S5-alternate-B-\(i)")
      step("S5-alternate-A-\(i)", action: { tapRow(a) }, state: { threadState() }, ready: { threadContent() })
      sleep(1); backAndWait("S5-alternate-A-\(i)")
    }

    // S6 background / foreground with a thread open.
    step("S6-open-before-background", action: { tapRow(a) }, state: { threadState() }, ready: { threadContent() })
    sleep(1)
    mark("S6 home pressed")
    XCUIDevice.shared.press(.home)
    sleep(10)
    mark("S6 activating")
    step("S6-foreground", timeout: 60, action: { app.activate() }, state: { threadState() }, ready: { threadContent() })
    write(["marker": "S6 state right after activate", "state": threadState(), "t": now()])

    // S7 relaunch into the same thread.
    saveDiag("pre-S7")
    app.terminate()
    mark("S7 terminated with thread open")
    step("S7-relaunch", timeout: 90, action: { app.launch() }, state: { dashboardState() + " | thread:" + threadState() }, ready: { dashboardReady() || threadContent() })
    if threadContent() { write(["marker": "S7 app restored the open thread by itself", "t": now()]) } else { ensureOverview() }
    if !threadContent() {
      step("S7-navigate-to-thread-A", action: { tapRow(a) }, state: { threadState() }, ready: { threadContent() })
    }
    sleep(1)
    saveDiag("end")
    mark("done")
  }
}
