import XCTest

/// One project launch that Master Chief had to try three times (iPhone, 2026-12-24 08:57: two "Task did not start" cards above the
/// started one). The tries that a later start made good show no card; a different task that never started keeps its card and reason.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_STALL=0 VITE_COMPANION_FIXTURE_SCENARIO=chief-launch-retry.
/// Screenshots: <repo>/output/chief-launch-retry.
final class ChiefLaunchRetryUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/chief-launch-retry").path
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

  func testARetriedLaunchShowsOneOutcomeAndARealFailureKeepsItsCard() {
    continueAfterFailure = true
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .dark
    app.terminate(); app.launch()
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(texts("History scrolling is started").firstMatch.waitForExistence(timeout: 20), "the Master Chief transcript is missing")
    sleep(2)
    shoot("1-one-card-per-launch")

    // The two tries that the third call made good: no card, no red line, one quiet diagnostic.
    XCTAssertEqual(texts("Task did not start").count, 1, "only the task that never started keeps a card")
    XCTAssertEqual(texts("Not started: no allowed agent has a recent usage reading above its reserve").count, 1, "one reason, for the task that never started")
    XCTAssertFalse(texts("already used with different arguments").firstMatch.exists, "the request-id conflict of a recovered launch is not shown in the chat")
    let recovered = web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Started after 2 attempts that did not start")).firstMatch
    XCTAssertTrue(recovered.exists, "the recovered tries are missing from the diagnostics")

    // The diagnostic opens to the reasons, in order.
    recovered.tap()
    XCTAssertTrue(texts("mistaken for an earlier one").firstMatch.waitForExistence(timeout: 5), "the diagnostic did not open")
    shoot("2-recovered-attempts-open")
  }
}
