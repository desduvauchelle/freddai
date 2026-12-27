import XCTest

/// The recorded end-to-end run of scripts/tests/chief-start: a start without a project lands in Freddai on the first call, a reused
/// request id is retried once by the host, and a start on a removed agent fails twice and keeps one card with a plain reason.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_STALL=0 VITE_COMPANION_FIXTURE_SCENARIO=chief-start.
/// Screenshots: <repo>/output/chief-start.
final class ChiefStartUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/chief-start").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func texts(_ value: String) -> XCUIElementQuery {
    web.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", value))
  }

  func testStartsAndTheFailedStartInTheMasterChiefChat() {
    continueAfterFailure = true
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .dark
    app.terminate(); app.launch()
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(texts("Rebuild the docs site did not start").firstMatch.waitForExistence(timeout: 20), "the Master Chief transcript is missing")
    sleep(2)
    shoot("1-failed-start")
    XCTAssertEqual(texts("Task did not start").count, 1, "only the start that failed has a card")
    XCTAssertTrue(texts("Freddai tried twice").firstMatch.exists, "the card does not say that the start was retried")

    let retry = web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Started after 1 attempt that did not start")).firstMatch
    XCTAssertTrue(retry.exists, "the host's own retry is missing")
    retry.tap()
    XCTAssertTrue(texts("mistaken for an earlier one").firstMatch.waitForExistence(timeout: 5), "the retry reason did not open")
    shoot("2-retry-open")
    web.swipeDown()
    shoot("3-first-call-start")
  }
}
