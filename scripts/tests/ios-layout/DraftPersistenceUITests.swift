import XCTest

/// A draft typed in the native composer survives the app being terminated: type in a thread, kill the app, relaunch, open the same thread.
/// Needs the fixture app installed. Screenshots: $FREDDAI_DRAFT_DIR (default <repo>/output/screenshots/draft-persistence).
final class DraftPersistenceUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  private let draft = "Remember to ask about the rollout plan"
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return ProcessInfo.processInfo.environment["FREDDAI_DRAFT_DIR"] ?? root.appendingPathComponent("output/screenshots/draft-persistence").path
  }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func openFirstThread(_ app: XCUIApplication) {
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 15), "dashboard did not appear")
    let scroll = app.scrollViews["dashboard-scroll"]
    let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 15), "dashboard has no thread tile")
    sleep(2)
    for _ in 0..<8 where row.frame.isEmpty || !row.isHittable { scroll.swipeUp(velocity: .slow); sleep(1) }
    row.tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 10), "thread did not open")
    sleep(2)
  }

  func testDraftSurvivesTerminateAndRelaunch() throws {
    XCUIDevice.shared.orientation = .portrait
    let name = UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone"
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch(); sleep(3)
    app.showOverview(timeout: 15)
    openFirstThread(app)
    let field = app.textViews.firstMatch
    field.tap(); field.typeText(draft)
    XCTAssertEqual(field.value as? String, draft)
    shoot("\(name)-draft-1-typed")
    sleep(10) // past the 400 ms debounce and WebKit's lazy localStorage flush
    app.terminate()
    app.launch(); sleep(3)
    app.showOverview(timeout: 15)
    openFirstThread(app)
    let restored = app.textViews.firstMatch
    shoot("\(name)-draft-2-after-relaunch")
    XCTAssertEqual(restored.value as? String, draft, "the draft typed before the app was terminated must be back in the same thread")
  }
}
