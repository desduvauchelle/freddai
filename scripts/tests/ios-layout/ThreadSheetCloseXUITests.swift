import XCTest

/// The thread's close X ("Close conversation") shows only when the thread is full page.
/// iPhone: hidden at the 90% sheet detent, shown at `.large`, drag-down dismisses the partial sheet.
/// iPad: hidden in the form sheet, shown once expanded to full page.
/// Screenshots: $FREDDAI_SHEET_CLOSE_DIR (default <repo>/output/screenshots/sheet-close-x).
final class ThreadSheetCloseXUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return ProcessInfo.processInfo.environment["FREDDAI_SHEET_CLOSE_DIR"] ?? root.appendingPathComponent("output/screenshots/sheet-close-x").path
  }
  override func setUp() { continueAfterFailure = true }

  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }

  private func launch() -> XCUIApplication {
    XCUIDevice.shared.orientation = .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch()
    sleep(3)
    app.showOverview(timeout: 10)
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "dashboard did not appear")
    return app
  }

  /// Opens the first thread tile on the Overview as a sheet (Master Chief is a full-screen tab now, not a sheet).
  /// The composer's text view proves the thread opened (the X is hidden in a partial sheet).
  private func openThread(_ app: XCUIApplication) {
    app.showOverview(timeout: 10)
    let scroll = app.scrollViews["dashboard-scroll"]
    let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 10), "dashboard has no thread tile")
    sleep(2)  // the Dashboard is still settling (backdrop reveal) right after a sheet closes
    for _ in 0..<8 where row.frame.isEmpty || !row.isHittable { scroll.swipeUp(velocity: .slow); sleep(1) }
    row.tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 10), "thread did not open")
    sleep(2)
  }

  private var closeX: String { "Close conversation" }

  func testPhoneCloseXOnlyAtFullPage() throws {
    try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .phone, "iPhone only")
    let app = launch()
    let w = app.windows.firstMatch.frame
    openThread(app)
    // Partial (90%) sheet: no X.
    XCTAssertFalse(app.buttons[closeX].exists, "close X must be hidden in the partial sheet")
    shoot("iphone-partial")
    // Drag the sheet's top strip up to the large detent.
    let strip = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.192))
    strip.press(forDuration: 0.1, thenDragTo: strip.withOffset(CGVector(dx: 0, dy: -400)))
    XCTAssertTrue(app.buttons[closeX].waitForExistence(timeout: 5), "close X must show at the full-page detent")
    shoot("iphone-full")
    // X closes the sheet and returns to the Dashboard.
    app.buttons[closeX].tap()
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 8), "dashboard did not come back after X")
    XCTAssertFalse(app.buttons[closeX].waitForExistence(timeout: 2), "X still present after close")
    // Reopen: back at the partial detent (X hidden), swipe down dismisses.
    openThread(app)
    XCTAssertFalse(app.buttons[closeX].exists, "close X must be hidden again after reopening")
    let grab = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.192))
    grab.press(forDuration: 0.1, thenDragTo: grab.withOffset(CGVector(dx: 0, dy: w.height * 0.6)))
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 8), "swipe-down dismissal failed")
    XCTAssertFalse(app.textViews.firstMatch.waitForExistence(timeout: 2) && app.buttons[closeX].exists)
    // And the dashboard is interactive again: the sheet reopens.
    openThread(app)
    XCTAssertFalse(app.buttons[closeX].exists)
  }

  func testPadCloseXOnlyWhenExpanded() throws {
    try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPad only")
    let app = launch()
    openThread(app)
    XCTAssertTrue(app.buttons["thread-expand"].waitForExistence(timeout: 5))
    XCTAssertFalse(app.buttons[closeX].exists, "close X must be hidden in the form sheet")
    shoot("ipad-sheet")
    app.buttons["thread-expand"].tap(); sleep(2)
    XCTAssertTrue(app.buttons["thread-collapse"].waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons[closeX].exists, "close X must show when expanded to full page")
    shoot("ipad-expanded")
    app.buttons[closeX].tap()
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 8), "dashboard did not come back after X")
    XCTAssertFalse(app.buttons[closeX].waitForExistence(timeout: 2))
  }
}
