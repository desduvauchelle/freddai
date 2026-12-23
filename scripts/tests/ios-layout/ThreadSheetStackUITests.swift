import XCTest

final class ThreadSheetStackUITests: XCTestCase {
  override func setUp() { continueAfterFailure = false }

  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  // The fixture pins t1, so the dashboard lists it under Pinned (older layouts listed it under Recent).
  private var dashboardRow: XCUIElement { app.buttons.matching(NSPredicate(format: "identifier IN %@", ["dashboard-recent-t1", "dashboard-pinned-t1"])).firstMatch }
  private var pad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

  private func launch() {
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .light
    app.launch()
    XCTAssertTrue(app.showOverview(timeout: 30))
  }

  @discardableResult private func openParent() -> CGFloat {
    let dashboard = app.scrollViews["dashboard-scroll"]
    let bottom = dashboard.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.88))
    let top = dashboard.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.34))
    for _ in 0..<8 where !dashboardRow.isHittable { bottom.press(forDuration: 0.05, thenDragTo: top) }
    XCTAssertTrue(dashboardRow.isHittable, "Fixture conversation is missing from Recent")
    let rowPosition = dashboardRow.frame.minY
    dashboardRow.tap()
    XCTAssertTrue(web.waitForExistence(timeout: 10))
    return rowPosition
  }

  private func dragGrabber(_ distance: CGFloat) {
    let window = app.windows.firstMatch
    let point = window.coordinate(withNormalizedOffset: .zero).withOffset(
      CGVector(dx: web.frame.midX - window.frame.minX, dy: web.frame.minY - window.frame.minY + 7))
    point.press(forDuration: 0.1, thenDragTo: point.withOffset(CGVector(dx: 0, dy: distance)))
  }

  private func tapLink(_ label: String) {
    let link = web.buttons[label]
    XCTAssertTrue(link.waitForExistence(timeout: 8), "Missing \(label)")
    XCTAssertTrue(link.isHittable, "\(label) outside the viewport")
    link.tap()
  }

  private func screenshot(_ name: String) {
    let shot = XCUIScreen.main.screenshot()
    let attachment = XCTAttachment(screenshot: shot)
    attachment.name = "\(pad ? "ipad" : "iphone")-\(name)"
    attachment.lifetime = .keepAlways
    add(attachment)
  }

  func testSwipeRestoresParentScrollAndDraft() {
    launch()
    let dashboardPosition = openParent()
    let composer = app.textViews.firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 8))
    composer.tap()
    composer.typeText("Parent draft stays here")
    // A previous run's draft is restored at launch (web drafts persist in the app data): the draft is whatever the composer holds now.
    let expectedDraft = composer.value as? String ?? ""
    XCTAssertTrue(expectedDraft.hasSuffix("Parent draft stays here"), "typed draft missing: \(expectedDraft)")
    let link = web.buttons["Open linked conversation"]
    XCTAssertTrue(link.waitForExistence(timeout: 8))
    for _ in 0..<6 where !link.isHittable { web.swipeDown(velocity: .slow) }
    XCTAssertTrue(link.isHittable)
    // iPhone temporarily lifts the entire sheet while the keyboard is up.
    let parentPosition = link.frame.minY - web.frame.minY
    screenshot("01-parent")
    link.tap()
    // With the keyboard up (the draft was just typed) the first tap can be spent dismissing it: tap again once if the child never opened.
    if !web.buttons["Open third conversation"].waitForExistence(timeout: 4), link.isHittable { link.tap() }
    XCTAssertTrue(web.buttons["Open third conversation"].waitForExistence(timeout: 8))
    XCTAssertNotEqual(composer.value as? String, expectedDraft)
    screenshot("02-child")
    dragGrabber(app.windows.firstMatch.frame.height * 0.65)
    XCTAssertTrue(link.waitForExistence(timeout: 8))
    XCTAssertTrue(link.isHittable)
    XCTAssertEqual(composer.value as? String, expectedDraft)
    XCTAssertEqual(link.frame.minY - web.frame.minY, parentPosition, accuracy: 5)
    screenshot("03-restored-parent")
    dragGrabber(app.windows.firstMatch.frame.height * 0.65)
    XCTAssertTrue(dashboardRow.waitForExistence(timeout: 8))
    XCTAssertTrue(dashboardRow.isHittable)
    XCTAssertEqual(dashboardRow.frame.minY, dashboardPosition, accuracy: 5)
  }

  func testDepthLimitAndFullPageCloseRevealParent() {
    launch()
    openParent()
    let link = web.buttons["Open linked conversation"]
    XCTAssertTrue(link.waitForExistence(timeout: 8))
    for _ in 0..<6 where !link.isHittable { web.swipeDown(velocity: .slow) }
    tapLink("Open linked conversation")
    tapLink("Open third conversation")
    tapLink("Open fourth conversation")
    XCTAssertTrue(web.staticTexts["Draft release notes for 2.4"].waitForExistence(timeout: 8))
    if pad { app.buttons["thread-expand"].tap() } else { dragGrabber(-400) }
    let close = app.buttons["Close conversation"]
    XCTAssertTrue(close.waitForExistence(timeout: 8))
    close.tap()
    XCTAssertTrue(web.buttons["Open third conversation"].waitForExistence(timeout: 8))
    dragGrabber(app.windows.firstMatch.frame.height * 0.65)
    XCTAssertTrue(link.waitForExistence(timeout: 8))
  }
}
