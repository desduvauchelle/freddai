import XCTest

/// Phone "show and tell" in the offline fixture build (no real Mac, nothing uploads). Evidence goes to $FREDDAI_SHOWANDTELL_DIR (default /tmp/showandtell-verify).
/// A/B: testRecordWithTapsThenSend (real in-app ReplayKit recording, tap dots, send step, delivered UI).
/// C: testOfflineWalkQueuesAndSendsLater needs the app built with VITE_COMPANION_FIXTURE_SCENARIO=showandtell-offline; it reads the app's data
/// container path from $FREDDAI_SHOWANDTELL_DIR/container.txt to list Application Support/freddai-showandtell at each phase.
final class ShowAndTellUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  private var dir: String { ProcessInfo.processInfo.environment["FREDDAI_SHOWANDTELL_DIR"] ?? "/tmp/showandtell-verify" }
  private var app: XCUIApplication!

  override func setUp() {
    continueAfterFailure = false
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    XCUIDevice.shared.orientation = .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
  }

  private func shoot(_ name: String) {
    sleep(1)
    let png = XCUIScreen.main.screenshot()
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
    #if targetEnvironment(simulator)
    let kind = UIDevice.current.userInterfaceIdiom == .pad ? "pad" : "phone"
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(kind)-\(name).png"))
    #endif
  }
  private func log(_ s: String) { print("SHOWANDTELLFACT \(s)") }

  /// Anything in the app (native or web) whose label matches.
  private func el(_ label: String, contains: Bool = false) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: contains ? "label CONTAINS %@" : "label == %@", label)).firstMatch
  }
  private func webButton(_ label: String) -> XCUIElement {
    app.buttons.matching(NSPredicate(format: "label == %@", label)).firstMatch
  }

  /// The Show and tell body scrolls inside the full-height screen; scroll the control into view before tapping.
  private func tapWeb(_ button: XCUIElement) {
    XCTAssertTrue(button.waitForExistence(timeout: 10), "\(button) missing")
    let w = app.windows.firstMatch
    for _ in 0..<5 where !button.isHittable {
      w.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.60)).press(forDuration: 0.05, thenDragTo: w.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.30)))
    }
    log("tapWeb \(button.label) frame=\(button.frame) web=\(app.webViews.firstMatch.frame) window=\(app.windows.firstMatch.frame)")
    XCTAssertTrue(button.isHittable, "\(button.label) not hittable, frame \(button.frame)")
    button.tap()
  }

  /// Regression guard: the screen must start right under the status bar and use the full height (a leftover empty sibling once pushed it down and clipped it to half).
  private func assertHeaderUnderStatusBar() {
    let win = app.windows.firstMatch.frame
    let header = app.staticTexts.matching(NSPredicate(format: "label == %@", "Show and tell")).firstMatch
    XCTAssertTrue(header.waitForExistence(timeout: 5), "no Show and tell header")
    log("header frame=\(header.frame) window=\(win)")
    XCTAssertLessThan(header.frame.minY - win.minY, 120, "Show and tell header is \(header.frame.minY) pt from the top (blank band above it)")
  }

  private func launch(terminate: Bool = true) {
    app = XCUIApplication(bundleIdentifier: appID)
    if terminate { app.terminate() }
    app.launch()
    if webButton("Show and tell").waitForExistence(timeout: 5) { return }
    app.showOverview(timeout: 20)
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 15), "dashboard did not appear")
  }

  private func openShowAndTell() {
    let entry = webButton("Show and tell")
    if entry.exists && entry.isHittable {
      entry.tap()
      XCTAssertTrue(el("Show and tell").waitForExistence(timeout: 10))
      return
    }
    let scroll = app.scrollViews["dashboard-scroll"]
    let button = app.buttons["Show and tell"]
    XCTAssertTrue(button.waitForExistence(timeout: 10), "dashboard has no Show and tell button")
    for _ in 0..<8 where !button.isHittable { scroll.swipeUp() }
    XCTAssertTrue(button.isHittable, "Show and tell button not hittable")
    button.tap()
    XCTAssertTrue(el("Show and tell").waitForExistence(timeout: 10))
  }

  /// The ReplayKit consent (and microphone) alerts belong to SpringBoard / the system, not to the app.
  private func acceptSystemAlerts(timeout: TimeInterval) -> Bool {
    let sb = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    let deadline = Date().addingTimeInterval(timeout)
    var accepted = false
    while Date() < deadline {
      for host in [sb, app!] {
        let alert = host.alerts.firstMatch
        if alert.exists {
          let labels = alert.buttons.allElementsBoundByIndex.map { $0.label }
          log("system alert '\(alert.label)' buttons=\(labels)")
          let pick = ["Record Screen & Microphone", "Record Screen", "Start Recording", "Allow", "OK"].compactMap { name in alert.buttons.matching(NSPredicate(format: "label == %@", name)).firstMatch }.first { $0.exists }
          if let pick { log("tapping '\(pick.label)'"); pick.tap(); accepted = true; sleep(1) }
          else { log("no known button in alert; tapping first"); alert.buttons.firstMatch.tap(); accepted = true }
        }
      }
      if el("Stop recording").exists { return true }
      usleep(300_000)
    }
    return accepted
  }

  private func startRecording() {
    let record = webButton("Record Freddai")
    XCTAssertTrue(record.waitForExistence(timeout: 10), "no 'Record Freddai' button (recording unavailable?)  \(app.debugDescription.prefix(600))")
    record.tap()
    _ = acceptSystemAlerts(timeout: 25)
    let stop = webButton("Stop recording")
    if !stop.waitForExistence(timeout: 15) {
      shoot("a-recording-failed")
      let err = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@ OR label CONTAINS[c] %@", "recording", "available")).allElementsBoundByIndex.map { $0.label }
      XCTFail("recording did not start. Visible: \(err)")
    }
  }

  private func tapRecordedApp() {
    // Distinct points on harmless areas (header area and the empty lower half), a slow drag, spread over ~7 s.
    let w = app.windows.firstMatch
    func at(_ x: Double, _ y: Double) -> XCUICoordinate { w.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)) }
    let t0 = Date()
    func stamp(_ what: String) { log(String(format: "TAP t=%.2f %@", Date().timeIntervalSince(t0), what)) }
    sleep(1)
    stamp("tap A (0.25,0.80)"); at(0.25, 0.80).tap(); sleep(1)
    stamp("tap B (0.75,0.70)"); at(0.75, 0.70).tap(); sleep(1)
    stamp("tap C (0.50,0.88)"); at(0.50, 0.88).tap(); sleep(1)
    stamp("drag D (0.20,0.85)->(0.80,0.60), slow"); at(0.20, 0.85).press(forDuration: 0.3, thenDragTo: at(0.80, 0.60)); sleep(1)
    stamp("tap E (0.85,0.92)"); at(0.85, 0.92).tap(); sleep(2)
    stamp("end")
  }

  /// Needs a video in the simulator's Photos: xcrun simctl addmedia <udid> <file.mp4>.
  private func pickFromPhotos() {
    let choose = webButton("Choose a screen recording")
    XCTAssertTrue(choose.waitForExistence(timeout: 10), "no Choose a screen recording button")
    choose.tap()
    let cell = app.images.matching(NSPredicate(format: "label CONTAINS[c] %@", "video")).firstMatch
    let any = app.scrollViews.images.firstMatch
    if !cell.waitForExistence(timeout: 75) { XCTAssertTrue(any.waitForExistence(timeout: 15), "Photos did not load any videos") }
    log("picker: videoCell=\(cell.exists) anyImage=\(any.exists)")
    shoot("a-photos-picker")
    (cell.exists ? cell : any).tap()
    let add = app.buttons["Add"]
    if add.waitForExistence(timeout: 3) { add.tap() }
  }

  private func recordWalkToSendStep(taps: Bool) {
    openShowAndTell()
    assertHeaderUnderStatusBar()
    let hint = el("start a screen recording from iOS Control Center", contains: true)
    XCTAssertTrue(hint.waitForExistence(timeout: 5), "hint text missing")
    log("hint frame=\(hint.frame)")
    XCTAssertLessThanOrEqual(hint.frame.maxY, app.windows.firstMatch.frame.maxY, "hint is cut off")
    shoot("fixed-record")
    startRecording()
    shoot("a-recording")
    if taps { tapRecordedApp() } else { sleep(3) }
    let stop = webButton("Stop recording")
    XCTAssertTrue(stop.waitForExistence(timeout: 5) && stop.isHittable, "Stop recording is not reachable")
    stop.tap()
    let send = webButton("Send to Mac")
    let unreadable = el("That video couldn't be read")
    let deadline = Date().addingTimeInterval(60)
    while Date() < deadline && !send.exists && !unreadable.exists { usleep(500_000) }
    if unreadable.exists && !send.exists {
      // The iOS Simulator's ReplayKit reports success but writes no file (see [showandtell-export] in the log), so a recorded walk cannot reach the send step here.
      // Continue with a video chosen from Photos (simctl addmedia) so the rest of the flow is still exercised. REPLAYKIT_VIDEO=missing marks this in the output.
      log("REPLAYKIT_VIDEO=missing (stop returned \"That video couldn't be read\"); falling back to the Photos picker")
      shoot("a-stop-unreadable")
      pickFromPhotos()
    } else { log("REPLAYKIT_VIDEO=present") }
    XCTAssertTrue(send.waitForExistence(timeout: 60), "never reached the send step after stopping. Visible: \(app.staticTexts.allElementsBoundByIndex.map { $0.label })")
    XCTAssertTrue(el("Project").waitForExistence(timeout: 5), "send step shows no project picker")
  }

  func testFloatingStopAndPreview() {
    launch()
    openShowAndTell()
    startRecording()
    webButton("Back").tap()
    let stop = app.buttons["Stop Show and tell"].firstMatch
    XCTAssertTrue(stop.waitForExistence(timeout: 5))
    shoot("floating-stop")
    stop.tap()
    let preview = webButton("Preview recording")
    let failed = el("That video couldn't be read")
    if !preview.waitForExistence(timeout: 6) && failed.exists { pickFromPhotos() }
    XCTAssertTrue(preview.waitForExistence(timeout: 30))
    tapWeb(preview)
    sleep(1)
    shoot("preview-player")
    XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] 'Pause' OR label CONTAINS[c] 'Play' OR label CONTAINS[c] 'Close'")).firstMatch.exists)
  }

  // MARK: A + B

  func testRecordWithTapsThenSend() throws {
    launch()
    recordWalkToSendStep(taps: true)
    XCTAssertTrue(webButton("Preview recording").exists)
    XCTAssertTrue(webButton("Discard recording").exists)
    shoot("a-send-step")
    log("send step reached")
    let sendBtn = webButton("Send to Mac")
    let win = app.windows.firstMatch.frame
    log("send button frame=\(sendBtn.frame) window=\(win)")
    XCTAssertTrue(sendBtn.frame.minY >= win.minY && sendBtn.frame.maxY <= win.maxY, "Send to Mac is not fully inside the screen: \(sendBtn.frame) vs \(win)")
    assertHeaderUnderStatusBar()
    shoot("fixed-send-step")
    tapWeb(sendBtn)
    let done = webButton("Open thread")
    XCTAssertTrue(done.waitForExistence(timeout: 30), "delivered/progress UI never reached the done state. Visible: \(app.staticTexts.allElementsBoundByIndex.map { $0.label })")
    shoot("b-delivered")
    XCTAssertTrue(el("Sending").exists)
  }

  // MARK: C

  private let queuedText = "Your Mac can't be reached. This recording is saved and will send automatically when it's back."
  private func walkFiles(_ phase: String) {
    guard let container = try? String(contentsOfFile: "\(dir)/container.txt", encoding: .utf8).trimmingCharacters(in: .whitespacesAndNewlines), !container.isEmpty else { log("LISTING \(phase): no container.txt"); return }
    let path = "\(container)/Library/Application Support/freddai-showandtell"
    let files = (try? FileManager.default.contentsOfDirectory(atPath: path)) ?? []
    let sizes = files.map { f -> String in let n = (try? FileManager.default.attributesOfItem(atPath: "\(path)/\(f)")[.size] as? Int) ?? -1; return "\(f)(\(n))" }
    log("LISTING \(phase): \(sizes)")
    try? "\(phase): \(sizes)\n".appendLine(to: "\(dir)/c-listings.txt")
  }

  func testOfflineWalkQueuesAndSendsLater() throws {
    try? FileManager.default.removeItem(atPath: "\(dir)/c-listings.txt")
    launch()
    walkFiles("before")
    recordWalkToSendStep(taps: false)
    walkFiles("at-send-step")
    tapWeb(webButton("Send to Mac"))
    XCTAssertTrue(el(queuedText).waitForExistence(timeout: 20), "no queued message. Visible: \(app.staticTexts.allElementsBoundByIndex.map { $0.label })")
    XCTAssertTrue(webButton("Try now").exists, "no Try now button")
    XCTAssertTrue(webButton("Discard").exists, "no Discard button")
    shoot("c-queued")
    walkFiles("pending-after-queued")

    // Back to the dashboard: does the entry show a waiting indicator?
    let back = webButton("Back")
    XCTAssertTrue(back.exists); back.tap()
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10))
    sleep(1)
    let waiting = el("waiting", contains: true)
    log("dashboard waiting indicator exists=\(waiting.exists) label='\(waiting.exists ? waiting.label : "")' nativeShowAndTellButton=\(app.buttons["Show and tell"].exists)")
    shoot("c-dashboard-waiting")

    // Kill and relaunch; the pending walk must survive.
    app.terminate()
    walkFiles("pending-after-terminate")
    launch(terminate: false)
    openShowAndTell()
    let stillQueued = el(queuedText).waitForExistence(timeout: 10)
    let sending = el("Uploading", contains: true).exists
    log("after relaunch queued=\(stillQueued) uploading=\(sending)")
    shoot("c-after-relaunch")
    XCTAssertTrue(stillQueued || sending, "pending recording was lost on relaunch. Visible: \(app.staticTexts.allElementsBoundByIndex.map { $0.label })")
    walkFiles("pending-after-relaunch")

    // The scenario's Mac comes back 25 s after the first send; the automatic retry (backoff 30 s) delivers it.
    let done = webButton("Open thread")
    XCTAssertTrue(done.waitForExistence(timeout: 120), "automatic retry never delivered. Visible: \(app.staticTexts.allElementsBoundByIndex.map { $0.label })")
    shoot("c-delivered")
    sleep(2)
    walkFiles("after-delivery")
  }

  // MARK: Real device (SHOWANDTELL_DEVICE=1, passed as TEST_RUNNER_SHOWANDTELL_DEVICE=1). Drives the already-installed, paired companion app; never reinstalls it.

  private func requireDevice() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["SHOWANDTELL_DEVICE"] == "1", "device-only test (set TEST_RUNNER_SHOWANDTELL_DEVICE=1)")
  }
  private func mark(_ s: String) { print("SHOWANDTELL_MARK \(s)") }

  /// Record on the real phone: ~`seconds` of slow presses over the empty lower area, then stop and wait for the send step.
  private func deviceRecordToSendStep(seconds: Int, presses: Bool) {
    app = XCUIApplication(bundleIdentifier: appID)
    app.activate()   // no terminate/reinstall: keep the pairing and whatever state the app is in
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 30), "companion app did not come to the foreground")
    app.showOverview(timeout: 20)
    if app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 15) { openShowAndTell() }
    else if webButton("Show and tell").waitForExistence(timeout: 5) { webButton("Show and tell").tap() }
    XCTAssertTrue(el("Show and tell").waitForExistence(timeout: 10), "Show and tell screen not open")
    shoot("device-1-showandtell-screen")
    let record = webButton("Record Freddai")
    XCTAssertTrue(record.waitForExistence(timeout: 10), "no 'Record Freddai' button")
    record.tap()
    _ = acceptSystemAlerts(timeout: 30)
    let stop = webButton("Stop recording")
    XCTAssertTrue(stop.waitForExistence(timeout: 20), "recording did not start. Visible: \(app.staticTexts.allElementsBoundByIndex.map { $0.label })")
    mark("recording_started")
    shoot("device-2-recording")
    let w = app.windows.firstMatch
    func at(_ x: Double, _ y: Double) -> XCUICoordinate { w.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y)) }
    let t0 = Date()
    func waitUntil(_ t: Double) { let d = t - Date().timeIntervalSince(t0); if d > 0 { usleep(UInt32(d * 1_000_000)) } }
    if presses {
      waitUntil(3);  mark("press1 (0.25,0.60)"); at(0.25, 0.60).press(forDuration: 2.0)
      waitUntil(12); mark("press2 (0.75,0.70)"); at(0.75, 0.70).press(forDuration: 2.0)
      waitUntil(21); mark("press3 (0.50,0.85)"); at(0.50, 0.85).press(forDuration: 2.0)
      waitUntil(28); mark("drag (0.20,0.80)->(0.80,0.65)"); at(0.20, 0.80).press(forDuration: 0.5, thenDragTo: at(0.80, 0.65), withVelocity: .slow, thenHoldForDuration: 0.5)
    }
    waitUntil(Double(seconds))
    mark("tapping_stop")
    XCTAssertTrue(stop.exists && stop.isHittable, "Stop recording not reachable")
    stop.tap()
    let send = webButton("Send to Mac")
    let unreadable = el("That video couldn't be read")
    let deadline = Date().addingTimeInterval(90)
    while Date() < deadline && !send.exists && !unreadable.exists { usleep(500_000) }
    if unreadable.exists { shoot("device-unreadable"); XCTFail("stop returned \"That video couldn't be read\"") }
    XCTAssertTrue(send.exists, "never reached the send step. Visible: \(app.staticTexts.allElementsBoundByIndex.map { $0.label })")
    let info = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", " · ")).firstMatch
    log("send step info line: '\(info.exists ? info.label : "<none>")'")
    mark("send_step info='\(info.exists ? info.label : "")'")
    XCTAssertTrue(info.exists, "no duration/size line on the send step")
    shoot("device-3-send-step")
  }

  private func devicePickFreddaiAskOneThread() {
    let sel = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Project")).allElementsBoundByIndex
    log("project controls: \(sel.map { "\($0.elementType.rawValue):\($0.value ?? "")" })")
    var chosen = "<default>"
    if let picker = sel.first(where: { $0.elementType != .staticText }) ?? sel.first {
      log("project current value: \(String(describing: picker.value))")
      if "\(picker.value ?? "")".contains("Freddai") { chosen = "Freddai (already selected)" }
      else {
        picker.tap(); sleep(1)
        let wheel = app.pickerWheels.firstMatch
        if wheel.exists { wheel.adjust(toPickerWheelValue: "Freddai"); if app.toolbars.buttons["Done"].exists { app.toolbars.buttons["Done"].tap() }; chosen = "Freddai (wheel)" }
        else {
          let opt = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Freddai")).firstMatch
          if opt.waitForExistence(timeout: 3) { opt.tap(); chosen = "Freddai (menu)" }
          else { log("no 'Freddai' option found; visible: \(app.buttons.allElementsBoundByIndex.map { $0.label })"); app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.05)).tap() }
        }
      }
    }
    mark("project_selected \(chosen)")
    webButton("Ask").tap()
    webButton("One thread").tap()
    shoot("device-4-send-options")
  }

  func testDeviceRealWalk() throws {
    try requireDevice()
    deviceRecordToSendStep(seconds: 36, presses: true)
    devicePickFreddaiAskOneThread()
    tapWeb(webButton("Send to Mac"))
    mark("send_tapped")
    var seen = Set<String>()
    let done = webButton("Open thread")
    let deadline = Date().addingTimeInterval(8 * 60)
    var failed: String?
    while Date() < deadline && !done.exists {
      for t in app.staticTexts.allElementsBoundByIndex.map({ $0.label }) where !t.isEmpty && !seen.contains(t) {
        let low = t.lowercased()
        if low.contains("upload") || low.contains("mac") || low.contains("transcrib") || low.contains("analy") || low.contains("frame") || low.contains("fail") || low.contains("thread") || low.contains("check") || low.contains("sending") || low.contains("extract") || low.contains("start") {
          seen.insert(t); mark("status '\(t)'")
        }
      }
      if let bad = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Failed")).allElementsBoundByIndex.first, bad.exists { failed = bad.label; break }
      sleep(2)
    }
    if let failed { shoot("device-error"); mark("error_state '\(failed)'"); XCTFail("recording failed: \(failed)") }
    shoot("device-5-final")
    XCTAssertTrue(done.exists, "no Open thread within 8 minutes. Visible: \(app.staticTexts.allElementsBoundByIndex.map { $0.label })")
    mark("final_state open_thread_visible")
  }
}

private extension String {
  func appendLine(to path: String) throws {
    if let h = FileHandle(forWritingAtPath: path) { h.seekToEndOfFile(); h.write(Data(self.utf8)); try h.close() }
    else { try write(toFile: path, atomically: true, encoding: .utf8) }
  }
}
