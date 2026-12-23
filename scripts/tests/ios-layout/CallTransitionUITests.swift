import XCTest

/// Call start / hang-up morph (fixture scenario just-listen-call): the idle header phone becomes the bottom call bar and back.
/// Asserts the end states are consistent and that no transition overlay (id call-transition-overlay) is left behind, also after rapid cycles.
final class CallTransitionUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  override func setUp() {
    continueAfterFailure = true
    addUIInterruptionMonitor(withDescription: "mic") { alert in
      for label in ["Allow", "OK", "Allow While Using App"] where alert.buttons[label].firstMatch.exists { alert.buttons[label].firstMatch.tap(); return true }
      return false
    }
  }

  private func phone(_ app: XCUIApplication) -> XCUIElement {
    app.buttons.matching(identifier: "call-phone").allElementsBoundByIndex.first { $0.isHittable } ?? app.buttons["call-phone"].firstMatch
  }

  /// Opens a regular fixture chat thread from Overview and waits for it to load; the header phone there starts the call for that thread.
  /// (If the app restores a thread sheet on launch, that sheet's phone is used.)
  private func launch() -> XCUIApplication {
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate()
    app.launch()
    sleep(5)
    let rows = app.buttons.matching(NSPredicate(format: "identifier MATCHES %@", "dashboard-(recent|pinned)-.+"))
    if let row = rows.allElementsBoundByIndex.first(where: { $0.isHittable && $0.frame.midY < app.windows.firstMatch.frame.height * 0.9 }) {
      print("TRANSITIONFACT opening \(row.identifier)")
      row.tap()
    } else {
      print("TRANSITIONFACT no hittable dashboard row (sheet restored or covered); using the visible phone")
    }
    XCTAssertTrue(phone(app).waitForExistence(timeout: 15), "header phone missing")
    XCTAssertTrue(app.staticTexts["Loading conversation…"].waitForNonExistence(timeout: 30), "thread never finished loading")
    sleep(2)
    return app
  }

  private func assertIdle(_ app: XCUIApplication, _ note: String) {
    XCTAssertTrue(phone(app).waitForExistence(timeout: 8), "\(note): header start control missing")
    XCTAssertTrue(app.buttons["call-pill-hangup"].waitForNonExistence(timeout: 8), "\(note): bottom hang-up still present")
    XCTAssertTrue(app.otherElements["call-transition-overlay"].waitForNonExistence(timeout: 3), "\(note): transition overlay leaked")
  }

  /// Exactly one call UI at a time: in a thread only the in-place card's hang-up (`call-end`) is on screen and the bottom pill bar is not.
  private func assertOnlyCard(_ app: XCUIApplication, _ note: String) {
    XCTAssertTrue(app.buttons["call-end"].waitForExistence(timeout: 10), "\(note): card hang-up missing")
    let hangups = app.buttons.matching(NSPredicate(format: "identifier IN %@", ["call-end", "call-pill-hangup"])).allElementsBoundByIndex.filter { $0.isHittable }
    XCTAssertEqual(hangups.count, 1, "\(note): expected exactly one hittable hang-up control, got \(hangups.map { $0.identifier })")
    XCTAssertFalse(app.buttons["call-pill-hangup"].exists, "\(note): bottom pill hang-up present next to the card")
    let bar = app.otherElements["call-pill-bar"]
    XCTAssertFalse(bar.exists && bar.frame.height > 0 && bar.isHittable, "\(note): call-pill-bar visible next to the card")
  }

  private func assertActive(_ app: XCUIApplication, _ note: String) {
    let ok = app.buttons["call-pill-hangup"].waitForExistence(timeout: 15) || app.buttons["call-end"].waitForExistence(timeout: 5)
    if !ok { print("TRANSITIONFACT tree after \(note):\n\(app.debugDescription)") }
    XCTAssertTrue(ok, "\(note): no active call controls")
    XCTAssertTrue(app.otherElements["call-transition-overlay"].waitForNonExistence(timeout: 3), "\(note): transition overlay leaked")
  }

  /// Taps the header phone; the first tap can race the web layer settling after launch, so retry once (and let the mic prompt monitor answer).
  private func startCall(_ app: XCUIApplication) {
    for attempt in 1...2 {
      phone(app).tap()
      app.tap()
      if app.buttons["call-end"].waitForExistence(timeout: 12) || app.buttons["call-pill-hangup"].exists { return }
      print("TRANSITIONFACT call did not start after tap attempt \(attempt)")
    }
  }

  private func hangUp(_ app: XCUIApplication) {
    let bar = app.buttons["call-pill-hangup"]
    if bar.exists { bar.tap() } else if app.buttons["call-end"].exists { app.buttons["call-end"].tap() }
  }

  func testStartThenHangUpLeavesConsistentState() {
    let app = launch()
    assertIdle(app, "initial")
    startCall(app)
    sleep(1)
    assertActive(app, "after start")
    assertOnlyCard(app, "in-thread call")
    sleep(1)
    hangUp(app)
    sleep(1)
    assertIdle(app, "after hang-up")
  }

  func testRapidCyclesLeaveConsistentState() {
    let app = launch()
    for i in 1...3 {
      phone(app).tap()
      usleep(150_000)
      hangUp(app)
      usleep(300_000)
      print("TRANSITIONFACT rapid cycle \(i) done overlay=\(app.otherElements["call-transition-overlay"].exists)")
    }
    sleep(2)
    // The state after rapid taps is whatever the last tap produced; it must be one of the two clean states with no overlay.
    XCTAssertTrue(app.otherElements["call-transition-overlay"].waitForNonExistence(timeout: 5), "overlay leaked after rapid cycles")
    if app.buttons["call-pill-hangup"].exists || app.buttons["call-end"].exists {
      hangUp(app)
      sleep(1)
    }
    assertIdle(app, "after rapid cycles")
  }

  /// One real tap-driven cycle with ~2 s in the call, for screen recording (the TRANSITIONFACT marks give wall-clock times to trim the video).
  func testCycleForRecording() {
    let app = launch()
    assertIdle(app, "initial")
    sleep(1)
    print("TRANSITIONFACT mark tap-start \(Date().timeIntervalSince1970)")
    startCall(app)
    print("TRANSITIONFACT mark call-active \(Date().timeIntervalSince1970)")
    assertOnlyCard(app, "in-thread call")
    sleep(2)
    print("TRANSITIONFACT mark tap-hangup \(Date().timeIntervalSince1970)")
    hangUp(app)
    sleep(2)
    print("TRANSITIONFACT mark done \(Date().timeIntervalSince1970)")
    assertIdle(app, "after hang-up")
  }

  /// Same cycle started from Overview (dashboard), no thread opened: the destination there is the small bottom pill (no inline card).
  func testOverviewCycleForRecording() {
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate()
    app.launch()
    sleep(5)
    // Dismiss a restored thread sheet, if any, so the dashboard is what the call starts from.
    for _ in 0..<2 where app.buttons["Close conversation"].firstMatch.exists { app.buttons["Close conversation"].firstMatch.tap(); sleep(1) }
    XCTAssertTrue(app.showOverview(), "dashboard did not appear")
    sleep(3)
    XCTAssertTrue(phone(app).waitForExistence(timeout: 10), "header phone missing on Overview")
    print("TRANSITIONFACT mark tap-start \(Date().timeIntervalSince1970)")
    startCall(app)
    print("TRANSITIONFACT mark call-active \(Date().timeIntervalSince1970) controls=\(app.otherElements["call-controls"].exists)")
    sleep(1)
    // From Overview the phone opens Master Chief and the call starts there (card). Back on Overview only the small pill shows: hang up from it (pill destination).
    let close = app.buttons["Close conversation"].firstMatch
    if close.exists { close.tap() } else { app.otherElements["call-controls"].swipeDown(velocity: .fast) }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "did not return to Overview during the call")
    XCTAssertTrue(app.buttons["call-pill-hangup"].waitForExistence(timeout: 10), "pill missing on Overview during the call")
    XCTAssertTrue(app.otherElements["call-pill-bar"].exists, "call-pill-bar missing on Overview during the call")
    XCTAssertFalse(app.otherElements["call-controls"].isHittable, "in-place card visible on Overview")
    XCTAssertFalse(app.buttons["call-end"].exists && app.buttons["call-end"].isHittable, "card hang-up visible on Overview next to the pill")
    sleep(1)
    print("TRANSITIONFACT mark tap-hangup \(Date().timeIntervalSince1970) card=\(app.otherElements["call-controls"].isHittable)")
    app.buttons["call-pill-hangup"].tap()
    sleep(2)
    print("TRANSITIONFACT mark done \(Date().timeIntervalSince1970)")
    assertIdle(app, "after hang-up")
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].exists, "dashboard missing after hang-up")
  }

  /// Floating pill proof: a call started on Overview, the list scrolled so content sits behind the pill; then the same call over another thread (composer visible).
  /// Saves pill-float-<tag>.png into $TEST_RUNNER_FREDDAI_PILLFLOAT_DIR (or a temporary call-transition folder) and prints PILLFLOATFACT lines.
  func testPillFloatShots() {
    let dir = ProcessInfo.processInfo.environment["FREDDAI_PILLFLOAT_DIR"] ?? FileManager.default.temporaryDirectory.appendingPathComponent("call-transition").path
    let tag = ProcessInfo.processInfo.environment["FREDDAI_PILLFLOAT_TAG"] ?? "overview"
    func shot(_ name: String) {
      let png = XCUIScreen.main.screenshot().pngRepresentation
      try? png.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
    }
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch(); sleep(5)
    for _ in 0..<2 where app.buttons["Close conversation"].firstMatch.exists { app.buttons["Close conversation"].firstMatch.tap(); sleep(1) }
    XCTAssertTrue(app.showOverview(), "dashboard did not appear")
    sleep(3)
    startCall(app)
    sleep(1)
    let close = app.buttons["Close conversation"].firstMatch
    if close.exists { close.tap() } else { app.otherElements["call-controls"].swipeDown(velocity: .fast) }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["call-pill-hangup"].waitForExistence(timeout: 10), "pill missing")
    app.scrollViews["dashboard-scroll"].swipeUp(velocity: .slow)
    sleep(2)
    let bar = app.otherElements["call-pill-bar"]
    print("PILLFLOATFACT overview bar=\(bar.frame) hangup=\(app.buttons["call-pill-hangup"].frame) window=\(app.windows.firstMatch.frame)")
    shot("pill-float-\(tag)")
    // Over a thread (composer visible): open a recent thread row while the call continues.
    let rows = app.buttons.matching(NSPredicate(format: "identifier MATCHES %@", "dashboard-(recent|pinned)-.+"))
    if let row = rows.allElementsBoundByIndex.first(where: { $0.isHittable && $0.frame.midY < app.windows.firstMatch.frame.height * 0.8 }) {
      row.tap(); sleep(4)
      print("PILLFLOATFACT thread hangup=\(app.buttons["call-pill-hangup"].frame) composer=\(app.textViews.firstMatch.frame)")
      shot("pill-float-with-composer-\(tag)")
    } else { print("PILLFLOATFACT no hittable thread row for the composer shot") }
    if app.buttons["call-pill-hangup"].exists { app.buttons["call-pill-hangup"].tap() }
  }
}
