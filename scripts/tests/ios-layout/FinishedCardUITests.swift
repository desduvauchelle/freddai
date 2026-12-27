import XCTest

/// A finished thread's status card opens with the request it answers, also when the agent left that line out (restored 2026-12-26).
/// Needs a fixture build with VITE_COMPANION_FIXTURE_SCENARIO=finished-card. Screenshot: <repo>/output/finished-card.
final class FinishedCardUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private func texts(_ value: String) -> XCUIElementQuery {
    app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", value))
  }

  func testAFinishedThreadCardShowsTheRequestAboveTheStatus() throws {
    continueAfterFailure = false
    app.terminate(); app.launch()
    XCTAssertTrue(web.waitForExistence(timeout: 30))
    // The Duo opens on Master Chief; the thread list is the Overview page.
    let overview = app.buttons["Overview"].firstMatch
    if overview.waitForExistence(timeout: 10) { overview.tap() }
    let row = texts("Native drawer for thread list").firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 20), "the finished thread is not on the home screen")
    for _ in 0..<6 where !row.isHittable { web.swipeUp() }
    row.tap()
    let request = texts("REQUEST:").firstMatch, status = texts("STATUS: DONE").firstMatch
    XCTAssertTrue(status.waitForExistence(timeout: 15), "the status card is missing")
    sleep(2)
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = root.appendingPathComponent("output/finished-card")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    try app.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("card.png"))
    XCTAssertTrue(request.exists, "the card does not show the request")
    XCTAssertLessThan(request.frame.minY, status.frame.minY, "the request is above the status")
  }
}
