import XCTest
import UIKit

/// Walks the states of the header call button and the in-call bottom bar and saves a screenshot of each to docs/verification/call-pill-2026-12-15/<device>-<state>.png
/// (override with TEST_RUNNER_FREDDAI_PILL_DIR). Every shot also prints a `PILLFACT` line with the pill / bar / hang-up frames in points, so the
/// pill's position can be compared across states without trusting the eye.
/// Fixture builds: default tests need VITE_COMPANION_FIXTURE_SCENARIO=just-listen-call; `testUnavailable` needs `no-commander`
/// (TEST_RUNNER_FREDDAI_NO_COMMANDER_FIXTURE=1); `testNestedSheets` needs `thread-sheet-stack` (TEST_RUNNER_FREDDAI_SHEET_STACK_FIXTURE=1).
final class CallPillTourUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  private var app: XCUIApplication!
  private var pad: Bool { UIDevice.current.userInterfaceIdiom == .pad }
  private var device: String { pad ? "ipad" : "iphone" }
  private var landscape = false

  override func setUp() {
    continueAfterFailure = true
    addUIInterruptionMonitor(withDescription: "mic") { alert in
      for label in ["Allow", "OK", "Allow While Using App"] where alert.buttons[label].firstMatch.exists { alert.buttons[label].firstMatch.tap(); return true }
      return false
    }
    XCUIDevice.shared.orientation = .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    landscape = false
    app = XCUIApplication(bundleIdentifier: appID)
    app.terminate()
    app.launch()
  }

  private var outDir: URL {
    if let dir = ProcessInfo.processInfo.environment["FREDDAI_PILL_DIR"] { return URL(fileURLWithPath: dir) }
    return URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("docs/verification/call-pill-2026-12-15")
  }

  private func frameText(_ e: XCUIElement) -> String { e.exists ? "\(e.frame)" : "absent" }

  private func shoot(_ state: String) {
    sleep(2)
    try? FileManager.default.createDirectory(at: outDir, withIntermediateDirectories: true)
    let name = "\(device)\(landscape ? "-landscape" : "")-\(state)"
    let data = Upright.png(XCUIScreen.main.screenshot(), landscape: landscape)
    try? data.write(to: outDir.appendingPathComponent("\(name).png"))
    let nav = app.navigationBars.firstMatch
    let navButtons = nav.exists ? nav.buttons.allElementsBoundByIndex.map { "\($0.label)#\($0.identifier)" } : []
    print("PILLFACT \(name) window=\(app.windows.firstMatch.frame) bar=\(frameText(app.otherElements["call-pill-bar"])) start=\(frameText(app.navigationBars.firstMatch.buttons["Start call"])) startValue=\(app.navigationBars.firstMatch.buttons["Start call"].exists ? String(describing: app.navigationBars.firstMatch.buttons["Start call"].value) : "-") timer=\(frameText(app.staticTexts["active-call-return"])) hangup=\(frameText(app.buttons["call-pill-hangup"])) keyboard=\(app.keyboards.firstMatch.exists ? "\(app.keyboards.firstMatch.frame)" : "none") navButtons=\(navButtons)")
    let attachment = XCTAttachment(data: data, uniformTypeIdentifier: "public.png")
    attachment.name = name
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  /// Taps the header phone button; if the call controls do not appear (the web layer was still settling after launch) logs it and taps once more.
  private func startCallFromHeader() {
    for attempt in 1...2 {
      app.navigationBars.firstMatch.buttons["Start call"].firstMatch.tap()
      app.tap()  // lets the interruption monitor answer a mic prompt
      if app.otherElements["call-controls"].waitForExistence(timeout: 12) { return }
      print("PILLFACT call did not start after header tap attempt \(attempt)")
    }
  }

  private func dashboardThreadRows() -> XCUIElementQuery {
    app.buttons.matching(NSPredicate(format: "identifier MATCHES %@", "dashboard-(recent|pinned)-.+"))
  }

  private func openThreadSheetFromOverview(only id: String? = nil) -> Bool {
    let dashboard = app.scrollViews["dashboard-scroll"]
    let bottom = dashboard.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.7))
    let top = dashboard.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.3))
    for _ in 0..<8 {
      let row = dashboardThreadRows().allElementsBoundByIndex.first { (id == nil || $0.identifier.hasSuffix("-\(id!)")) && $0.isHittable && $0.frame.midY < app.windows.firstMatch.frame.height * 0.7 }
      if let row {
        print("PILLFACT opening thread row \(row.identifier)")
        row.tap()
        return app.webViews.firstMatch.waitForExistence(timeout: 120) && !app.scrollViews["dashboard-scroll"].isHittable
      }
      bottom.press(forDuration: 0.05, thenDragTo: top)
    }
    return false
  }

  /// Shots 1-3 (+ the iPad orientations): Overview, a chat with the composer at the bottom, the same chat with the software keyboard up.
  func testOverviewChatAndKeyboard() throws {
    XCTAssertTrue(app.showOverview(timeout: 30), "dashboard did not appear")
    XCTAssertTrue(app.navigationBars.firstMatch.buttons["Start call"].waitForExistence(timeout: 10), "phone control missing from the header")
    XCTAssertFalse(app.otherElements["call-pill-bar"].exists && app.otherElements["call-pill-bar"].frame.height > 0, "idle bottom bar is present")
    shoot("1-overview-idle")
    if pad {
      XCUIDevice.shared.orientation = .landscapeLeft; landscape = true
      shoot("1-overview-idle")
      XCUIDevice.shared.orientation = .portrait; landscape = false
      sleep(2)
    }
    app.pageControl.buttons["Master Chief"].tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 15), "Master Chief composer missing")
    shoot("2-chat-idle")
    if pad {
      XCUIDevice.shared.orientation = .landscapeLeft; landscape = true
      shoot("2-chat-idle")
      XCUIDevice.shared.orientation = .portrait; landscape = false
      sleep(2)
    }
    app.textViews.firstMatch.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 8), "software keyboard did not appear (hardware keyboard connected to the simulator?)")
    shoot("3-chat-keyboard")
    if pad {
      XCUIDevice.shared.orientation = .landscapeLeft; landscape = true
      shoot("3-chat-keyboard")
    }
  }

  /// Seconds on the in-bar call timer ("Active call, Just listening, 1:05" -> 65); nil when the bar timer is absent.
  private func timerSeconds() -> Int? {
    let t = app.staticTexts["active-call-return"].firstMatch
    guard t.exists, let m = t.label.range(of: #"(\d+):(\d\d)$"#, options: .regularExpression) else { return nil }
    let parts = t.label[m].split(separator: ":").compactMap { Int($0) }
    return parts.count == 2 ? parts[0] * 60 + parts[1] : nil
  }
  private func pause(_ s: Double = 1.5) { usleep(UInt32(s * 1_000_000)) }
  private func assertNoStartCall(_ note: String) {
    XCTAssertFalse(app.buttons["Start call"].exists, "\(note): header 'Start call' exists while the call is active")
    XCTAssertTrue(app.buttons["call-pill-hangup"].exists, "\(note): bottom bar hang-up missing")
  }

  /// The recorded cycle (docs/verification/call-pill-2026-12-15/<device>-call-cycle.mp4): Overview idle -> header phone -> call starts, bottom bar appears ->
  /// back to Overview (bar, same timer) -> another chat thread (bar) -> nested sheet if the fixture offers one -> hang up from the bar -> bar gone, phone back.
  func testCallCycleHeaderToBarAndBack() throws {
    XCTAssertTrue(app.showOverview(timeout: 30), "dashboard did not appear")
    sleep(6)
    let start = app.navigationBars.firstMatch.buttons["Start call"]
    XCTAssertTrue(start.waitForExistence(timeout: 10), "idle: header phone button missing")
    XCTAssertFalse(app.buttons["call-pill-hangup"].exists, "idle: bottom bar hang-up present")
    let idleBar = app.otherElements["call-pill-bar"]
    XCTAssertFalse(idleBar.exists && idleBar.frame.height > 0 && idleBar.isHittable, "idle: bottom bar present")
    print("PILLFACT cycle 1 overview idle")
    pause(2)

    start.tap()
    app.tap()  // lets the interruption monitor answer a mic prompt
    XCTAssertTrue(app.otherElements["call-controls"].waitForExistence(timeout: 20), "call controls did not appear")
    // Exactly one call UI: in the thread only the in-place card shows; the bottom bar stays hidden.
    XCTAssertTrue(app.buttons["call-end"].waitForExistence(timeout: 10), "card hang-up missing when the call started")
    XCTAssertFalse(app.buttons["call-pill-hangup"].exists, "bottom bar hang-up present next to the in-thread card")
    XCTAssertFalse(app.staticTexts["active-call-return"].exists, "bottom bar timer present next to the in-thread card")
    XCTAssertFalse(app.buttons["Start call"].exists, "call just started: header 'Start call' exists while the call is active")
    pause()
    print("PILLFACT cycle 2 call started (card only)")
    pause()

    let controls = app.otherElements["call-controls"]
    let close = app.buttons["Close conversation"].firstMatch
    if close.exists { close.tap() } else { controls.swipeDown(velocity: .fast) }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "did not return to Overview")
    pause()
    assertNoStartCall("back on Overview")
    let t1 = timerSeconds()
    XCTAssertNotNil(t1)
    print("PILLFACT cycle 3 overview in call timer=\(t1 ?? -1)")
    pause()

    // iPad: opening a thread sheet stalls the simulator app's main thread for 30-60 s (reproduced with no call active too, see report), so the
    // second screen there is the Master Chief home tab, a different chat shown full screen under the same bar. iPhone opens another thread's sheet.
    let otherScreen: Bool
    if pad {
      app.pageControl.buttons["Master Chief"].tap()
      let deadline = Date().addingTimeInterval(20)
      while !app.pageControl.buttons["Master Chief"].isSelected && Date() < deadline { usleep(250_000) }
      otherScreen = app.pageControl.buttons["Master Chief"].isSelected && !app.scrollViews["dashboard-scroll"].isHittable
    } else {
      otherScreen = openThreadSheetFromOverview()
    }
    XCTAssertTrue(otherScreen, "another chat could not be opened from Overview")
    pause()
    assertNoStartCall("in another chat thread")
    let t2 = timerSeconds()
    XCTAssertNotNil(t2)
    if let t1, let t2 { XCTAssertGreaterThan(t2, t1, "call timer restarted or froze in the other thread (\(t1) -> \(t2))") }
    print("PILLFACT cycle 4 other thread in call timer=\(t2 ?? -1)")
    pause()

    // Nested sheet: only when the fixture's thread links to another conversation (the thread-sheet-stack scenario).
    let link = app.webViews.firstMatch.buttons["Open linked conversation"]
    if link.waitForExistence(timeout: 2) {
      link.tap()
      pause(2)
      assertNoStartCall("nested sheet")
      print("PILLFACT cycle 5 nested sheet in call")
    } else {
      print("PILLFACT cycle 5 nested sheet NOT available in this fixture scenario")
    }

    let hangup = app.buttons["call-pill-hangup"]
    XCTAssertTrue(hangup.waitForExistence(timeout: 5))
    hangup.tap()
    XCTAssertTrue(hangup.waitForNonExistence(timeout: 10), "bottom bar still present after hang-up")
    pause(2)
    XCTAssertFalse(app.buttons["call-pill-hangup"].exists)
    XCTAssertTrue(app.staticTexts["active-call-return"].waitForNonExistence(timeout: 10))
    print("PILLFACT cycle 6 hung up")
    // Leave the other screen and confirm the header phone is back on Overview.
    if pad {
      app.pageControl.buttons["Overview"].tap()
    } else {
      let sheetClose = app.buttons["Close conversation"].firstMatch
      if sheetClose.exists { sheetClose.tap() } else { app.webViews.firstMatch.swipeDown(velocity: .fast) }
    }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.navigationBars.firstMatch.buttons["Start call"].waitForExistence(timeout: 10), "header phone button did not return after hang-up")
    pause(2)
  }

  /// Shots 4, 5 and 9: a call started from the Overview header (it opens Master Chief), the same call after going back to Overview, then ended from the bar.
  func testCallStatesAndHangupFromBar() throws {
    XCTAssertTrue(app.showOverview(timeout: 30))
    sleep(6)
    startCallFromHeader()
    let controls = app.otherElements["call-controls"]
    XCTAssertTrue(controls.waitForExistence(timeout: 20), "call controls did not appear")
    XCTAssertTrue(app.buttons["call-end"].waitForExistence(timeout: 10), "card hang-up missing")
    XCTAssertFalse(app.staticTexts["active-call-return"].exists, "bottom bar present next to the in-thread card")
    shoot("4-call-active-on-thread")
    if pad {
      XCUIDevice.shared.orientation = .landscapeLeft; landscape = true
      shoot("4-call-active-on-thread")
      XCUIDevice.shared.orientation = .portrait; landscape = false
      sleep(2)
    }
    let close = app.buttons["Close conversation"].firstMatch
    if close.exists { close.tap() } else { controls.swipeDown(velocity: .fast) }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "did not return to Overview")
    XCTAssertTrue(app.staticTexts["active-call-return"].waitForExistence(timeout: 10), "bar lost the call on Overview")
    XCTAssertFalse(app.buttons["Start call"].exists, "header phone still present during the call")
    shoot("5-call-active-on-overview")
    let hangup = app.buttons["call-pill-hangup"]
    XCTAssertTrue(hangup.waitForExistence(timeout: 5))
    hangup.tap()
    XCTAssertTrue(app.buttons["Start call"].waitForExistence(timeout: 10), "header phone did not return after hang-up")
    XCTAssertTrue(app.staticTexts["active-call-return"].waitForNonExistence(timeout: 10))
    XCTAssertTrue(hangup.waitForNonExistence(timeout: 5), "bar still present after hang-up")
    shoot("9-after-hangup-idle")
  }

  /// Shot 6 (+ a call inside that thread): a thread sheet opened from Overview; the call bar appears at the bottom of the sheet during a call.
  func testThreadSheetFromOverview() throws {
    XCTAssertTrue(app.showOverview(timeout: 30))
    sleep(6)
    XCTAssertTrue(openThreadSheetFromOverview(), "fixture thread t1 could not be opened from Overview")
    shoot("6-thread-sheet-idle")
    startCallFromHeader()
    if app.otherElements["call-controls"].waitForExistence(timeout: 20) {
      shoot("6b-thread-sheet-call-active")
    } else {
      XCTFail("call controls did not appear inside the thread sheet")
      shoot("6b-thread-sheet-call-start-failed")
    }
  }

  /// Shot 7: Overview with no Master Chief (build: no-commander): the header phone is dimmed, and tapping it shows the web layer's red reason line.
  func testUnavailable() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["FREDDAI_NO_COMMANDER_FIXTURE"] == "1", "needs the no-commander fixture build")
    XCTAssertTrue(app.showOverview(timeout: 30))
    let phone = app.navigationBars.firstMatch.buttons["Start call"]
    XCTAssertTrue(phone.waitForExistence(timeout: 10))
    sleep(2)
    XCTAssertFalse(((phone.value as? String) ?? "").isEmpty, "unavailable reason not exposed as the accessibility value")
    shoot("7a-unavailable-dimmed")
    phone.tap()
    let error = app.staticTexts.matching(NSPredicate(format: "label CONTAINS[c] %@", "Can't start call")).firstMatch
    XCTAssertTrue(error.waitForExistence(timeout: 8), "no 'Can't start call' line after tapping the unavailable header phone")
    print("PILLFACT error-text=\(error.exists ? error.label : "absent") frame=\(frameText(error))")
    shoot("7b-unavailable-tapped")
    // The reason line lives in the dashboard's scroll content: on a phone it starts just below the fold, so scroll it fully into view for a clear shot.
    if !error.isHittable || error.frame.maxY > (app.otherElements["call-pill-bar"].exists ? app.otherElements["call-pill-bar"].frame.minY : 10_000) {
      app.scrollViews["dashboard-scroll"].swipeUp(velocity: .slow)
      sleep(1)
      shoot("7c-unavailable-error-scrolled-into-view")
    }
  }

  /// Shot 6, nested (build: thread-sheet-stack): a thread sheet and a second sheet opened from inside it.
  func testNestedSheets() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["FREDDAI_SHEET_STACK_FIXTURE"] == "1", "needs the thread-sheet-stack fixture build")
    XCTAssertTrue(app.showOverview(timeout: 30))
    XCTAssertTrue(openThreadSheetFromOverview(only: "t1"))
    let link = app.webViews.firstMatch.buttons["Open linked conversation"]
    XCTAssertTrue(link.waitForExistence(timeout: 8))
    for _ in 0..<6 where !link.isHittable { app.webViews.firstMatch.swipeDown(velocity: .slow) }
    link.tap()
    XCTAssertTrue(app.webViews.firstMatch.buttons["Open third conversation"].waitForExistence(timeout: 8))
    shoot("6c-nested-sheet-idle")
  }
}
