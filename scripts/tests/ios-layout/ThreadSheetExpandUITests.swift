import XCTest

/// iPad only: the thread sheet is tall, expands to a full page (button or upward swipe on the top strip), collapses back, and closes.
/// Screenshots: $FREDDAI_SHEET_DIR (default <repo>/output/screenshots/ipad-sheet-after); landscape files are rotated upright (Upright.png).
final class ThreadSheetExpandUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  private var suffix = "landscape"
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return ProcessInfo.processInfo.environment["FREDDAI_SHEET_DIR"] ?? root.appendingPathComponent("output/screenshots/ipad-sheet-after").path
  }
  override func setUp() { continueAfterFailure = true }

  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? Upright.png(png, landscape: suffix == "landscape").write(to: URL(fileURLWithPath: "\(dir)/\(name)-\(suffix).png"))
    let a = XCTAttachment(screenshot: png); a.name = "\(name)-\(suffix)"; a.lifetime = .keepAlways; add(a)
  }
  private func fact(_ s: String) { print("SHEETFACT[\(suffix)] \(s)") }

  private func launch(_ landscape: Bool) -> XCUIApplication {
    suffix = landscape ? "landscape" : "portrait"
    XCUIDevice.shared.orientation = landscape ? .landscapeLeft : .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch()
    sleep(3)
    let tile = app.buttons["companion-dashboard"]
    if !tile.waitForExistence(timeout: 6) {
      let menu = app.buttons["Threads"]
      if menu.waitForExistence(timeout: 10) { menu.tap() }
      _ = tile.waitForExistence(timeout: 5)
    }
    if tile.exists { tile.tap() }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "dashboard did not appear")
    return app
  }
  private func threadRows(_ app: XCUIApplication) -> XCUIElementQuery { app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")) }
  private func openThread(_ app: XCUIApplication, index: Int = 0) {
    let row = threadRows(app).element(boundBy: index)
    XCTAssertTrue(row.waitForExistence(timeout: 8), "no dashboard thread row \(index)")
    for _ in 0..<6 where !row.isHittable { app.scrollViews["dashboard-scroll"].swipeUp(velocity: .slow) }
    row.tap()
    XCTAssertTrue(app.buttons["Close conversation"].waitForExistence(timeout: 10), "thread did not open (no close button)")
    sleep(2)
  }
  private func window(_ app: XCUIApplication) -> CGRect { app.windows.firstMatch.frame }
  private func contentFrame(_ app: XCUIApplication) -> CGRect { app.webViews.firstMatch.frame }

  private func assertSheet(_ app: XCUIApplication, _ label: String) {
    let w = window(app), c = contentFrame(app)
    fact("\(label) window=\(w) web=\(c) topGap=\(c.minY)")
    XCTAssertLessThanOrEqual(c.minY - w.minY, 48, "\(label): sheet top gap \(c.minY) > 48")
    XCTAssertGreaterThanOrEqual(c.minY - w.minY, 16, "\(label): sheet touches the status bar (\(c.minY))")
    let want = suffix == "landscape" ? min(w.width - 80, 1100) : w.width - 16
    XCTAssertEqual(c.width, want, accuracy: 24, "\(label): sheet width \(c.width) vs \(want)")
    XCTAssertTrue(app.buttons["thread-expand"].exists, "\(label): expand button missing")
    XCTAssertFalse(app.buttons["thread-collapse"].exists)
    XCTAssertTrue(app.buttons["Close conversation"].exists)
  }
  private func assertExpanded(_ app: XCUIApplication, _ label: String) {
    let w = window(app), c = contentFrame(app)
    fact("\(label) window=\(w) web=\(c)")
    // The web view ends above the native composer, so "full page" = full width, flush to the top, and nearly the full height.
    XCTAssertEqual(c.maxX, w.maxX, accuracy: 2, "\(label): content does not reach right edge")
    XCTAssertLessThanOrEqual(c.minY - w.minY, 2, "\(label): content not at the top")
    XCTAssertGreaterThan(c.height, w.height - 200, "\(label): content not full height")
    XCTAssertGreaterThan(c.width, w.width * 0.6, "\(label): content narrower than expected")
    let composer = app.textViews.firstMatch
    if composer.exists { XCTAssertGreaterThan(composer.frame.maxY, w.maxY - 100, "\(label): composer not at the screen bottom") }
    XCTAssertTrue(app.buttons["Close conversation"].exists, "\(label): close button missing")
    XCTAssertTrue(app.buttons["thread-collapse"].exists, "\(label): collapse button missing")
    XCTAssertFalse(app.buttons["thread-expand"].exists)
  }
  private func swipeUpOnStrip(_ app: XCUIApplication) {
    let c = contentFrame(app)
    let w = window(app)
    let x = (c.midX - w.minX) / w.width
    let start = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: x, dy: (c.minY + 10) / w.height))
    start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -300)))
  }
  private func closeToDashboard(_ app: XCUIApplication, _ label: String) {
    app.buttons["Close conversation"].tap()
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 8), "\(label): dashboard did not come back")
    XCTAssertFalse(app.buttons["Close conversation"].waitForExistence(timeout: 2), "\(label): close button still present")
    sleep(1)
    let row = threadRows(app).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    for _ in 0..<6 where !row.isHittable { app.scrollViews["dashboard-scroll"].swipeUp(velocity: .slow) }  // proves the dashboard scrolls, i.e. no overlay swallows touches
    XCTAssertTrue(row.isHittable, "\(label): dashboard row not hittable (touch-swallowing leftover?)")
  }

  func testLandscape() throws { try run(landscape: true) }
  func testPortrait() throws { try run(landscape: false) }

  private func run(landscape: Bool) throws {
    try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPad only")
    let app = launch(landscape)
    shoot("00-dashboard")
    // sheet
    openThread(app)
    shoot("01-sheet")
    assertSheet(app, "sheet")
    // expand via button
    app.buttons["thread-expand"].tap(); sleep(2)
    assertExpanded(app, "expanded(button)")
    shoot("02-expanded-button")
    // collapse
    app.buttons["thread-collapse"].tap(); sleep(2)
    assertSheet(app, "collapsed")
    shoot("03-collapsed")
    // expand via swipe on the drag strip
    swipeUpOnStrip(app); sleep(2)
    assertExpanded(app, "expanded(swipe)")
    shoot("04-expanded-swipe")
    // close while expanded
    closeToDashboard(app, "close-while-expanded")
    shoot("05-dashboard-after-close")
    // another thread opens as a sheet again
    openThread(app, index: threadRows(app).count > 1 ? 1 : 0)
    assertSheet(app, "next-thread")
    shoot("06-next-thread-sheet")
    // swipe-down dismissal still works
    let top = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: contentFrame(app).minY / window(app).height + 0.02))
    top.press(forDuration: 0.1, thenDragTo: top.withOffset(CGVector(dx: 0, dy: window(app).height * 0.6)))
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 8), "swipe-down dismissal failed")
    XCTAssertFalse(app.buttons["Close conversation"].waitForExistence(timeout: 2))
    shoot("07-dashboard-after-swipe-dismiss")
  }

  // MARK: hardening

  private var dashboardScroll: XCUIElement { XCUIApplication(bundleIdentifier: appID).scrollViews["dashboard-scroll"] }
  private func rotate(_ app: XCUIApplication, landscape: Bool) {
    suffix = landscape ? "landscape" : "portrait"
    XCUIDevice.shared.orientation = landscape ? .landscapeLeft : .portrait
    sleep(3)
  }

  /// (a) Rotating with the sheet open keeps it 16-48pt below the top, on the width rule, closable.
  func testRotateWhileSheetOpen() throws {
    try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPad only")
    let app = launch(true)
    openThread(app)
    assertSheet(app, "landscape-open")
    rotate(app, landscape: false)
    shoot("10-rotate-sheet-portrait")
    assertSheet(app, "rotated-to-portrait")
    rotate(app, landscape: true)
    shoot("11-rotate-sheet-landscape")
    assertSheet(app, "rotated-back-to-landscape")
    rotate(app, landscape: false)
    assertSheet(app, "rotated-to-portrait-again")
    closeToDashboard(app, "close-after-rotation")
    rotate(app, landscape: true)
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].exists)
  }

  /// (b) Rotating while expanded stays full page; X still closes.
  func testRotateWhileExpanded() throws {
    try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPad only")
    let app = launch(true)
    openThread(app)
    app.buttons["thread-expand"].tap(); sleep(2)
    assertExpanded(app, "expanded-landscape")
    rotate(app, landscape: false)
    shoot("12-rotate-expanded-portrait")
    assertExpanded(app, "expanded-rotated-portrait")
    rotate(app, landscape: true)
    shoot("13-rotate-expanded-landscape")
    assertExpanded(app, "expanded-rotated-landscape")
    closeToDashboard(app, "close-expanded-after-rotation")
  }

  /// (c) Keyboard up, then expand and collapse: no stuck keyboard or overlay; dashboard interactive after close.
  func testKeyboardExpandCollapse() throws {
    try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPad only")
    let app = launch(true)
    openThread(app)
    let composer = app.textViews.firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    composer.tap()
    let kbUp = app.keyboards.firstMatch.waitForExistence(timeout: 5)
    fact("keyboard shown after composer tap: \(kbUp)")
    shoot("14-keyboard-up")
    app.buttons["thread-expand"].tap(); sleep(2)
    assertExpanded(app, "expanded-with-keyboard")
    shoot("15-expanded-after-keyboard")
    XCTAssertFalse(app.keyboards.firstMatch.waitForExistence(timeout: 1), "keyboard stuck after expand")
    app.buttons["thread-collapse"].tap(); sleep(2)
    assertSheet(app, "collapsed-after-keyboard")
    XCTAssertFalse(app.keyboards.firstMatch.exists, "keyboard stuck after collapse")
    composer.tap(); _ = app.keyboards.firstMatch.waitForExistence(timeout: 3)
    closeToDashboard(app, "close-with-keyboard")
    XCTAssertFalse(app.keyboards.firstMatch.waitForExistence(timeout: 1), "keyboard stuck after close")
    shoot("16-dashboard-after-keyboard-close")
  }

  /// (d) Open, expand, close with X, then a project sheet and Commander open normally.
  func testReopenProjectAndCommanderAfterExpandedClose() throws {
    try XCTSkipUnless(UIDevice.current.userInterfaceIdiom == .pad, "iPad only")
    let app = launch(true)
    openThread(app)
    app.buttons["thread-expand"].tap(); sleep(2)
    assertExpanded(app, "expanded")
    closeToDashboard(app, "close-expanded")
    let scroll = app.scrollViews["dashboard-scroll"]
    for _ in 0..<6 where !app.buttons["dashboard-commander-avatar"].isHittable { scroll.swipeDown(velocity: .slow) }
    let card = app.buttons["dashboard-project-freddai"]
    XCTAssertTrue(card.waitForExistence(timeout: 8))
    for _ in 0..<8 where !card.isHittable { scroll.swipeUp(velocity: .slow) }
    card.tap()
    // The project sheet is web-rendered (no native close/expand buttons): it is open when its Manager tab shows.
    let managerTab = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND NOT (identifier BEGINSWITH %@)", "Manager", "dashboard-manager-")).firstMatch
    XCTAssertTrue(managerTab.waitForExistence(timeout: 8), "project sheet did not open")
    sleep(2); shoot("17-project-sheet-after-expanded-close")
    let w = window(app)
    fact("project-sheet window=\(w) web=\(contentFrame(app))")
    let strip = app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 50 / w.height))
    strip.press(forDuration: 0.1, thenDragTo: strip.withOffset(CGVector(dx: 0, dy: w.height * 0.6)))
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 8), "project sheet did not dismiss by swipe")
    XCTAssertFalse(managerTab.waitForExistence(timeout: 2), "project sheet still present")
    for _ in 0..<8 where !app.buttons["dashboard-commander-avatar"].isHittable { scroll.swipeDown(velocity: .slow) }
    let avatar = app.buttons["dashboard-commander-avatar"]
    XCTAssertTrue(avatar.waitForExistence(timeout: 8))
    avatar.tap()
    XCTAssertTrue(app.buttons["Close conversation"].waitForExistence(timeout: 8), "Commander did not open")
    sleep(2); shoot("18-commander-after-expanded-close")
    assertSheet(app, "commander-sheet")
    app.buttons["Close conversation"].tap()
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 8))
  }
}
