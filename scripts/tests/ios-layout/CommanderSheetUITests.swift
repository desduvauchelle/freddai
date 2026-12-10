import XCTest

/// Tapping the Master Chief avatar on the Dashboard opens the conversation in the thread sheet; swiping it down returns to the unchanged Dashboard.
/// Screenshots are attached (keepAlways) and also written to $FREDDAI_MC_DIR when the runner can write there.
final class CommanderSheetUITests: XCTestCase {
  private var dir: String { ProcessInfo.processInfo.environment["FREDDAI_MC_DIR"] ?? "/tmp/mc-sheet/\(UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone")" }
  private func shoot(_ name: String) {
    sleep(1)
    let png = XCUIScreen.main.screenshot()
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
  }

  @MainActor
  func testCommanderAvatarOpensSheetAndSwipeDismisses() throws {
    XCUIDevice.shared.orientation = .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.terminate(); app.launch()
    let scroll = app.scrollViews["dashboard-scroll"]
    if !scroll.waitForExistence(timeout: 8) {
      let menu = app.buttons["Threads"]
      if menu.waitForExistence(timeout: 10) { menu.tap() }
      let tile = app.buttons["companion-dashboard"]
      if tile.waitForExistence(timeout: 5) { tile.tap() }
    }
    XCTAssertTrue(scroll.waitForExistence(timeout: 10), "dashboard did not appear")
    let avatar = app.buttons["dashboard-commander-avatar"]
    XCTAssertTrue(avatar.waitForExistence(timeout: 10), "Master Chief avatar missing")
    XCTAssertTrue(avatar.isHittable)
    let window = app.windows.firstMatch.frame
    sleep(2)
    shoot("mc-01-dashboard")

    avatar.tap()
    // Sheet: the dashboard must remain visible/existing underneath and the web content must not fill the screen.
    let composer = app.textViews.firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 10), "composer missing after tapping the avatar")
    sleep(2)
    let web = app.webViews.firstMatch
    XCTAssertTrue(web.exists, "conversation web view missing")
    let topGap = web.frame.minY - window.minY
    print("MCFACT window=\(window) web=\(web.frame) composer=\(composer.frame) topGap=\(topGap) avatarExists=\(avatar.exists)")
    XCTAssertGreaterThanOrEqual(topGap, 16, "conversation fills the full screen (top gap \(topGap)), not a sheet")
    XCTAssertLessThan(web.frame.height, window.height - 16, "conversation is full height, not a sheet")
    // A presented sheet hides the presenting view from accessibility, so "dashboard visible behind" is proven by geometry (gap above the sheet) plus the screenshot.
    shoot("mc-02-sheet")

    composer.tap()
    XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "keyboard did not appear")
    sleep(1)
    let kb = app.keyboards.firstMatch.frame
    print("MCFACT keyboard=\(kb) composer=\(composer.frame)")
    XCTAssertTrue(composer.isHittable, "composer not hittable with keyboard up")
    XCTAssertLessThanOrEqual(composer.frame.maxY, kb.minY + 1, "keyboard covers the composer")
    shoot("mc-03-keyboard")
    if app.keyboards.buttons["Return"].exists || app.keyboards.buttons["return"].exists {
      // leave text untouched; dismiss by dragging the sheet content down slightly is unreliable, so use the swipe below
    }
    // Dismiss keyboard by tapping the conversation area (web view top region).
    web.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.15)).tap()
    if app.keyboards.firstMatch.exists { app.swipeDown(velocity: .slow) }
    sleep(1)

    // Swipe the sheet down from just inside its top edge (grabber / header strip).
    let w = app.windows.firstMatch
    // iPad: the sheet top is only ~32pt below the window top, so start inside the sheet's grabber strip (above that is the iPadOS window-drag region).
    let startY = UIDevice.current.userInterfaceIdiom == .pad ? web.frame.minY + 10 : max(web.frame.minY - 12, window.minY + 4)
    let start = w.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: startY / window.height))
    start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: window.height * 0.7)))
    XCTAssertTrue(web.waitForNonExistence(timeout: 8) || !composer.exists, "conversation still shown after swipe down")
    XCTAssertTrue(scroll.waitForExistence(timeout: 8), "dashboard did not come back")
    XCTAssertTrue(avatar.isHittable, "avatar not hittable after dismiss")
    XCTAssertTrue(app.staticTexts["Dashboard"].exists || app.navigationBars["Dashboard"].exists || app.staticTexts["Master Chief"].exists)
    XCTAssertFalse(composer.exists, "composer still present after dismiss")
    shoot("mc-04-dismissed")
  }
}
