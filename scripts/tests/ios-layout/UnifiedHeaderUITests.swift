import XCTest
import UIKit

/// The unified companion header: Settings gear, "Master Chief | Overview" control, call and search. There is no drawer and no hamburger.
/// Everything here is driven by real taps (never the DEBUG `-dashboard-select-segment` launch argument).
/// The tab is stored in UserDefaults "dashboard.selectedPage" (0 = Master Chief, 1 = Overview); `-dashboard.selectedPage 1` overrides it for one launch.
/// Test g needs a fixture build without a commander: VITE_COMPANION_FIXTURE_SCENARIO=no-commander bash scripts/ios-sim-fixture.sh, then
/// TEST_RUNNER_FREDDAI_NO_COMMANDER_FIXTURE=1 FREDDAI_SKIP_FIXTURE_BUILD=1 bash scripts/test-ios-layout.sh --ui (it is skipped otherwise).
final class UnifiedHeaderUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  override func setUp() { continueAfterFailure = false }

  private func launch(overrideTab: Bool = true) -> XCUIApplication {
    XCUIDevice.shared.orientation = .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate()
    if overrideTab { app.launchArguments += ["-dashboard.selectedPage", "1"] }
    app.launch()
    return app
  }

  private func segment(_ app: XCUIApplication, _ name: String) -> XCUIElement { app.pageControl.buttons[name] }

  private func assertChiefIsFullScreen(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 15), "Master Chief composer did not appear", file: file, line: line)
    XCTAssertTrue(app.pageControl.exists && segment(app, "Master Chief").isSelected, "Master Chief segment is not selected", file: file, line: line)
    XCTAssertFalse(segment(app, "Overview").isSelected, "Overview is still selected", file: file, line: line)
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForNonExistence(timeout: 5), "dashboard is still on screen", file: file, line: line)
    XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", "Open conversation")).firstMatch.exists, "the old intermediate 'Open conversation' page is back", file: file, line: line)
    // Full screen under the navigation bar, not a sheet.
    let web = app.webViews.firstMatch
    XCTAssertTrue(web.exists, file: file, line: line)
    let window = app.windows.firstMatch.frame
    let bar = app.navigationBars.firstMatch.frame
    print("UHFACT window=\(window) bar=\(bar) web=\(web.frame)")
    XCTAssertEqual(web.frame.width, window.width, accuracy: 1, "conversation is not full width (a sheet?)", file: file, line: line)
    XCTAssertEqual(web.frame.minY, bar.maxY, accuracy: 4, "web view does not start right under the navigation bar", file: file, line: line)
  }

  private func assertOverview(_ app: XCUIApplication, file: StaticString = #filePath, line: UInt = #line) {
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 15), "dashboard did not come back", file: file, line: line)
    XCTAssertTrue(segment(app, "Overview").isSelected, "Overview segment is not selected", file: file, line: line)
    XCTAssertFalse(segment(app, "Master Chief").isSelected, file: file, line: line)
  }

  /// a-c: initial state, then switch Master Chief / Overview twice by tapping; the selection never desyncs from what is on screen.
  @MainActor
  func testHeaderStartsOnOverviewAndSegmentsSwitchByTap() throws {
    let app = launch()
    XCTAssertTrue(app.pageControl.waitForExistence(timeout: 20), "dashboard-page-control is missing")
    XCTAssertTrue(segment(app, "Overview").isSelected, "Overview should be selected on launch")
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10))
    XCTAssertTrue(app.buttons["companion-settings"].exists, "Settings gear missing")
    XCTAssertTrue(app.buttons["Global search"].exists, "search button missing")
    XCTAssertFalse(app.buttons["Threads"].exists, "the hamburger is back")
    XCTAssertFalse(app.collectionViews["thread-drawer-list"].exists)
    for round in 1...2 {
      segment(app, "Master Chief").tap()
      assertChiefIsFullScreen(app)
      XCTAssertFalse(app.buttons["Threads"].exists, "round \(round): the hamburger is back on Master Chief")
      XCTAssertTrue(app.buttons["companion-settings"].exists, "round \(round): Settings gear missing on Master Chief")
      segment(app, "Overview").tap()
      assertOverview(app)
    }
  }

  /// d: the gear opens the web Settings sheet.
  @MainActor
  func testSettingsGearOpensSettingsSheet() throws {
    let app = launch()
    let gear = app.buttons["companion-settings"]
    XCTAssertTrue(gear.waitForExistence(timeout: 20))
    gear.tap()
    let title = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Settings")).firstMatch
    XCTAssertTrue(title.waitForExistence(timeout: 15), "web Settings sheet did not appear")
    let close = app.buttons.matching(NSPredicate(format: "label IN %@", ["Close", "Done"])).firstMatch
    if close.waitForExistence(timeout: 3) { close.tap() }
    else {
      let top = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.02))
      top.press(forDuration: 0.1, thenDragTo: top.withOffset(CGVector(dx: 0, dy: app.frame.height * 0.7)))
    }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "Settings did not dismiss back to the dashboard")
    XCTAssertTrue(segment(app, "Overview").isSelected)
  }

  /// e: search opens the global search UI.
  @MainActor
  func testSearchButtonOpensGlobalSearch() throws {
    let app = launch()
    let search = app.buttons["Global search"]
    XCTAssertTrue(search.waitForExistence(timeout: 20))
    search.tap()
    let field = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ OR placeholderValue BEGINSWITH %@", "Search threads and projects", "Search threads")).firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 15), "global search UI did not appear")
    // Dismiss: Escape on a hardware keyboard, otherwise a tap on the dimmed backdrop.
    if app.keyboards.firstMatch.exists { app.typeText(XCUIKeyboardKey.escape.rawValue) }
    if field.exists { app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.97)).tap() }
    XCTAssertTrue(field.waitForNonExistence(timeout: 10), "global search did not dismiss")
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10))
  }

  /// f: leave the app on Master Chief, relaunch without any override: it comes back on the Master Chief conversation.
  @MainActor
  func testRelaunchRestoresMasterChiefTab() throws {
    var app = launch()
    XCTAssertTrue(app.pageControl.waitForExistence(timeout: 20))
    segment(app, "Master Chief").tap()
    assertChiefIsFullScreen(app)
    app = launch(overrideTab: false)
    assertChiefIsFullScreen(app)
    // And the other direction: leave it on Overview, relaunch, it stays on Overview.
    segment(app, "Overview").tap()
    assertOverview(app)
    app = launch(overrideTab: false)
    XCTAssertTrue(app.pageControl.waitForExistence(timeout: 20))
    assertOverview(app)
  }

  /// g: a Mac without Master Chief: tapping the segment snaps back to Overview with an alert.
  @MainActor
  func testMasterChiefTabWithoutACommanderShowsAnAlertAndStaysOnOverview() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["FREDDAI_NO_COMMANDER_FIXTURE"] == "1",
      "needs the no-commander fixture build (VITE_COMPANION_FIXTURE_SCENARIO=no-commander); set TEST_RUNNER_FREDDAI_NO_COMMANDER_FIXTURE=1")
    let app = launch()
    XCTAssertTrue(app.pageControl.waitForExistence(timeout: 20))
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10))
    segment(app, "Master Chief").tap()
    let alert = app.alerts.firstMatch
    XCTAssertTrue(alert.waitForExistence(timeout: 10), "no alert after tapping Master Chief without a commander")
    XCTAssertTrue(alert.staticTexts["Master Chief is not available on your Mac yet"].exists, "alert text: \(alert.debugDescription)")
    alert.buttons["OK"].tap()
    XCTAssertTrue(alert.waitForNonExistence(timeout: 5))
    assertOverview(app)
  }
}

extension UnifiedHeaderUITests {
  func testFloatingHomeHeader() throws {
    let app = launch()
    XCTAssertTrue(app.showOverview())
    func capture(_ state: String) {
      Thread.sleep(forTimeInterval: 0.8)
      let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
      shot.name = state
      shot.lifetime = .keepAlways
      add(shot)
    }
    func bothThemes(_ state: String) {
      if ProcessInfo.processInfo.environment["HEADER_LIGHT_ONLY"] == "1" {
        capture(state + "-light")
      } else if #available(iOS 17.0, *) {
        XCUIDevice.shared.appearance = .light
        capture(state + "-light")
        XCUIDevice.shared.appearance = .dark
        capture(state + "-dark")
      }
    }
    bothThemes("Boards-rest")
    let phone = app.buttons["call-phone"].firstMatch
    let menu = app.buttons["companion-home-menu"].firstMatch
    XCTAssertEqual(phone.frame.size, CGSize(width: 44, height: 44))
    XCTAssertEqual(phone.frame.midY, menu.frame.midY, accuracy: 1)
    XCTAssertEqual(phone.frame.midY, app.pageControl.frame.midY, accuracy: 1)
    print("HEADER phone=\(phone.frame) menu=\(menu.frame) selector=\(app.pageControl.frame)")
    let boards = app.scrollViews["dashboard-scroll"]
    let start = boards.coordinate(withNormalizedOffset: CGVector(dx: 0.18, dy: 0.75))
    start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -310)), withVelocity: .slow, thenHoldForDuration: 0.3)
    bothThemes("Overview-scrolled")
    let allBoards = app.buttons["dashboard-boards-all"].firstMatch
    XCTAssertTrue(allBoards.exists)
    let distance = allBoards.frame.midY - app.pageControl.frame.midY - 62
    if distance > 15 {
      start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -distance)), withVelocity: .slow, thenHoldForDuration: 0.3)
    }
    bothThemes("Boards-scrolled")
    app.pageControl.buttons.element(boundBy: 0).tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 15))
    bothThemes("Freddy-rest")
    app.webViews.firstMatch.swipeDown()
    bothThemes("Freddy-scrolled")
    XCTAssertTrue(phone.isHittable)
  }
}

extension UnifiedHeaderUITests {
  /// Use the just-listen-call simulator fixture for the call portion. Never place a live call.
  func testHomeSwipes() throws {
    let app = launch()
    XCTAssertTrue(app.showOverview())
    let dashboard = app.scrollViews["dashboard-scroll"]
    let chief = app.pageControl.buttons.element(boundBy: 0)
    let overview = app.pageControl.buttons.element(boundBy: 1)
    let field = app.textViews.firstMatch
    func drag(_ x: CGFloat, _ y: CGFloat, _ dx: CGFloat, _ dy: CGFloat = 0) {
      let start = app.coordinate(withNormalizedOffset: CGVector(dx: x, dy: y))
      let end = start.withOffset(CGVector(dx: dx * app.frame.width, dy: dy * app.frame.height))
      start.press(forDuration: 0.06, thenDragTo: end, withVelocity: 900, thenHoldForDuration: 0.08)
      usleep(500_000)
    }
    func snapshot(_ name: String) {
      let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
      shot.name = name
      shot.lifetime = .keepAlways
      add(shot)
    }
    func checkChief() {
      XCTAssertTrue(field.waitForExistence(timeout: 5))
      XCTAssertTrue(chief.isSelected)
    }
    func checkOverview() {
      XCTAssertTrue(dashboard.waitForExistence(timeout: 5))
      XCTAssertTrue(overview.isSelected)
    }
    sleep(1)
    snapshot("Overview")
    drag(0.22, 0.38, 0.54)
    checkChief()
    snapshot("Chief")
    field.swipeLeft()
    checkChief()
    drag(0.98, 0.42, -0.5)
    checkChief()
    drag(0.7, 0.4, -0.06)
    checkChief()
    drag(0.78, 0.4, -0.54)
    checkOverview()
    snapshot("Return")
    drag(0.02, 0.4, 0.52)
    checkOverview()
    drag(0.68, 0.4, -0.44)
    checkOverview()
    let row = app.buttons["dashboard-boards-all"]
    let originalY = row.frame.midY
    drag(0.4, 0.54, 0.06, -0.27)
    checkOverview()
    XCTAssertLessThan(row.frame.midY, originalY - 60)
    let savedY = row.frame.midY
    snapshot("Scrolled")
    chief.tap()
    checkChief()
    drag(0.5, 0.35, 0.02, 0.32)
    checkChief()
    snapshot("Reading")
    field.tap()
    field.typeText("Swipe draft")
    sleep(1)
    let draft = field.value as? String
    XCTAssertTrue(draft?.contains("Swipe draft") == true)
    snapshot("Draft")
    drag(0.8, 0.27, -0.55)
    checkOverview()
    XCTAssertEqual(row.frame.midY, savedY, accuracy: 3)
    chief.tap()
    checkChief()
    sleep(1)
    XCTAssertEqual(field.value as? String, draft)
    snapshot("Restored")
    overview.tap()
    checkOverview()
    guard ProcessInfo.processInfo.environment["SWIPE_FAKE_CALL"] == "1" else { return }
    chief.tap()
    checkChief()
    app.buttons["call-phone"].firstMatch.tap()
    let end = app.buttons["call-end"]
    XCTAssertTrue(end.waitForExistence(timeout: 12))
    snapshot("Call")
    drag(0.76, 0.34, -0.52)
    checkOverview()
    XCTAssertTrue(app.buttons["call-pill-hangup"].waitForExistence(timeout: 5))
    snapshot("Pill")
    drag(0.22, 0.16, 0.55)
    XCTAssertTrue(end.waitForExistence(timeout: 5))
    XCTAssertTrue(chief.isSelected)
    snapshot("CallReturn")
    end.tap()
    checkChief()
    overview.tap()
    checkOverview()
    // A plain tap row must not open Boards when dragged horizontally.
    let left = row.coordinate(withNormalizedOffset: CGVector(dx: 0.18, dy: 0.5))
    let right = row.coordinate(withNormalizedOffset: CGVector(dx: 0.8, dy: 0.5))
    right.press(forDuration: 0.05, thenDragTo: left, withVelocity: 1200, thenHoldForDuration: 0.04)
    checkOverview()
    left.press(forDuration: 0.05, thenDragTo: right, withVelocity: 1200, thenHoldForDuration: 0.04)
    checkChief()
    overview.tap()
    checkOverview()
    row.tap()
    XCTAssertTrue(dashboard.waitForNonExistence(timeout: 5))
  }
}
