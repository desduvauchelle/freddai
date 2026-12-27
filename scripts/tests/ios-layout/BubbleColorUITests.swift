import XCTest

/// Settings > Appearance > message bubble color, the text thread it applies to, and the spoken part of a call reply in its own bubble.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_STALL=0 VITE_COMPANION_FIXTURE_SCENARIO=natural-pause VITE_COMPANION_FIXTURE_SPEAK=1 VITE_COMPANION_FIXTURE_HIDE_STATUS=1.
/// Screenshots: <repo>/output/bubble-color.
final class BubbleColorUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private func shoot(_ name: String) {
    sleep(1)
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = root.appendingPathComponent("output/bubble-color").path
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/ios-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func drag(_ from: CGFloat, _ to: CGFloat) {
    let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: from))
    start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.55, dy: to)), withVelocity: .slow, thenHoldForDuration: 0.2)
    sleep(1)
  }
  private func text(_ value: String) -> XCUIElement {
    web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch
  }
  /// The folding iPhone has an icon rail instead of the header's page control.
  private func launchOverview() {
    XCUIDevice.shared.orientation = .portrait
    app.terminate(); app.launch()
    let rail = app.descendants(matching: .any)["home-page-overview"].firstMatch
    if rail.waitForExistence(timeout: 12) { rail.tap() } else { app.showOverview() }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "dashboard did not appear")
  }
  private func openThread(_ shot: String) {
    let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 10), "no thread tile")
    for _ in 0..<8 where row.frame.isEmpty || !row.isHittable { app.scrollViews["dashboard-scroll"].swipeUp(velocity: .slow); sleep(1) }
    row.tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 10), "thread did not open")
    shoot(shot)
  }

  func testColorAppliesAtOnce() {
    launchOverview()
    let railMenu = app.descendants(matching: .any)["home-menu"].firstMatch
    (railMenu.exists ? railMenu : app.buttons["companion-home-menu"].firstMatch).tap()
    let settings = app.buttons["Settings"].firstMatch
    XCTAssertTrue(settings.waitForExistence(timeout: 5)); settings.tap()
    let tab = web.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Appearance")).firstMatch
    XCTAssertTrue(tab.waitForExistence(timeout: 10), "no Appearance tab")
    for _ in 0..<4 where !tab.isHittable || tab.frame.maxX > app.frame.width { web.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "General")).firstMatch.swipeLeft(velocity: .slow) }
    tab.tap()
    let choose = web.buttons["Choose message bubble color"].firstMatch
    XCTAssertTrue(choose.waitForExistence(timeout: 5), "no bubble color control")
    for _ in 0..<5 where !choose.isHittable { web.swipeUp(velocity: .slow) }
    shoot("1-settings-before")
    choose.tap()
    let swatch = web.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Message bubble color: #8b5cf6")).firstMatch
    XCTAssertTrue(swatch.waitForExistence(timeout: 5), "no swatch")
    for _ in 0..<5 where !swatch.isHittable { web.swipeUp(velocity: .slow) }
    shoot("2-settings-palette")
    swatch.tap()
    // The palette closes after a pick, so the list moves up; bring the preview back.
    sleep(1)
    for _ in 0..<8 where !choose.isHittable || choose.frame.minY < app.frame.height * 0.35 { drag(0.5, 0.65) }
    XCTAssertTrue(choose.isHittable, "the color control is off screen")
    shoot("3-settings-after")
    // Outside the sheet: on the folding iPhone the status area covers the sheet's X.
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.45, dy: 0.05)).tap()
    XCTAssertTrue(text("Organize your projects and customize Freddai.").waitForNonExistence(timeout: 8), "Settings did not close")
    sleep(1)
    openThread("4-text-thread")
  }

  func testCallReplyShowsTheSpokenPartInABubble() {
    launchOverview()
    app.buttons["Start call"].firstMatch.tap()
    XCTAssertTrue(app.otherElements["call-controls"].waitForExistence(timeout: 20), "call controls did not appear")
    let natural = app.buttons["FXNATURAL"]
    XCTAssertTrue(natural.waitForExistence(timeout: 15), "fixture script missing")
    natural.tap()
    XCTAssertTrue(text("The meeting is moved to Thursday.").waitForExistence(timeout: 50), "no spoken reply")
    XCTAssertFalse(text("spoken>").exists, "raw tag on screen")
    let lines = web.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "The meeting is moved to Thursday."))
    XCTAssertEqual(lines.count, 1, "the spoken line is on screen more than once")
    // A waiting approval card can push the reply under the header; scroll until it is really on screen.
    let reply = text("The meeting is moved to Thursday.")
    for _ in 0..<6 where reply.frame.minY < app.frame.height * 0.33 { drag(0.4, 0.52) }
    XCTAssertGreaterThan(reply.frame.minY, app.frame.height * 0.3, "the spoken reply is not on screen: \(reply.frame)")
    XCTAssertLessThan(reply.frame.maxY, app.otherElements["call-controls"].frame.minY, "the spoken reply is behind the call controls")
    shoot("5-voice-call")
    app.buttons["call-end"].tap()
  }
}
