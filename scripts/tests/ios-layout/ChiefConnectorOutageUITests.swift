import XCTest

/// Master Chief during a connected-services outage (iPhone, 2026-12-21 21:36: the provider answered HTTP 500 while a turn was launched).
/// Needs a fixture build with VITE_COMPANION_FIXTURE_SCENARIO=chief-connector-outage (after the fix: the turn ran, one plain notice) or
/// chief-connector-outage=raw (the old host: failed turn carrying the provider's raw JSON). Screenshots: <repo>/output/chief-connector-outage.
final class ChiefConnectorOutageUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/chief-connector-outage").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private var tag: String { ProcessInfo.processInfo.environment["OUTAGE_SHOT_TAG"] ?? "run" }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(tag)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func texts(_ value: String) -> XCUIElementQuery {
    web.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", value))
  }
  private func openChief() {
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .dark
    app.terminate(); app.launch()
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 20), "Master Chief composer missing")
    sleep(2)
  }
  private func toLatest() {
    let jump = app.buttons["Jump to latest message"]
    if jump.waitForExistence(timeout: 2), jump.isHittable { jump.tap(); sleep(1) }
  }
  private func retryCount() -> Int { app.buttons.matching(NSPredicate(format: "label == %@", "Retry in this thread")).count }

  /// The old host's failed turn, exactly as on the phone: recorded for the before/after comparison and held to the display rules.
  func testRawProviderErrorIsShownPlainlyOnce() {
    continueAfterFailure = true
    openChief()
    shoot("raw-1-open")
    toLatest()
    shoot("raw-2-latest")
    XCTAssertEqual(retryCount(), 1, "exactly one retry control")
    XCTAssertFalse(texts("\"suggested_fix\"").firstMatch.exists, "raw provider JSON is shown")
    XCTAssertFalse(texts("{\"error\"").firstMatch.exists, "raw provider JSON is shown")
    XCTAssertTrue(texts("Connected services were unavailable").firstMatch.exists, "the failure must say in plain words what was unavailable")
    XCTAssertTrue(texts("93480f4d").firstMatch.exists, "the provider request id must stay available for support")
    XCTAssertFalse(texts("Pick a connection and model").firstMatch.exists, "a services outage is not a model problem: do not suggest another model")
    XCTAssertFalse(texts("Delegated notice").firstMatch.exists, "internal notice shown")

    // Retry while the provider is still down (the 21:36 tap): the turn fails again. Still one card, one error, no extra message.
    let retry = app.buttons["Retry in this thread"]
    XCTAssertTrue(retry.isHittable, "Retry in this thread is not tappable")
    retry.tap()
    XCTAssertTrue(texts("7a747672").firstMatch.waitForExistence(timeout: 15), "the second failure must replace the first")
    toLatest()
    shoot("raw-3-retry-failed-again")
    XCTAssertEqual(retryCount(), 1, "a repeated failure must not stack a second retry card")
    XCTAssertEqual(texts("Connected services were unavailable").count, 1, "one error line")
    XCTAssertFalse(texts("93480f4d").firstMatch.exists, "the first failure's error must be gone")
    XCTAssertFalse(texts("Delegated notice").firstMatch.exists, "the retried internal input must stay hidden")

    // The provider is back: the same retry now completes, once, in the same chat.
    app.buttons["Retry in this thread"].tap()
    XCTAssertTrue(texts("Retried in place.").firstMatch.waitForExistence(timeout: 20), "recovery: the retry did not produce a reply")
    toLatest()
    shoot("raw-4-recovered")
    XCTAssertEqual(texts("Retried in place.").count, 1, "exactly one reply")
    XCTAssertEqual(retryCount(), 0, "the recovery card must be gone")
    XCTAssertFalse(texts("Connected services were unavailable").firstMatch.exists, "the error must be cleared")
    XCTAssertEqual(texts("Freddai is showing me a blank screen").count, 1, "the owner's earlier message must not be sent again")
    XCTAssertTrue(texts("Outage history line 14").firstMatch.exists, "history must be preserved")
    for _ in 0..<2 { web.swipeDown(velocity: .slow) }
    shoot("raw-5-scrolled-under-header")
  }

  /// The fixed host: the turn ran, the chat answered, and one notice says services were unavailable.
  func testOutageLeavesChatUsableWithOneNotice() {
    continueAfterFailure = true
    openChief()
    shoot("ok-1-open")
    toLatest()
    shoot("ok-2-latest")
    XCTAssertTrue(texts("Three of four builds have succeeded").firstMatch.waitForExistence(timeout: 10), "the chat must answer during the outage")
    XCTAssertEqual(texts("Connected services are temporarily unavailable").count, 1, "one outage notice")
    XCTAssertFalse(app.buttons["Retry in this thread"].exists, "no retry card: nothing failed")
    XCTAssertFalse(app.buttons["Resend in new thread"].exists)
    XCTAssertFalse(texts("suggested_fix").firstMatch.exists, "raw provider JSON is shown")
    XCTAssertFalse(texts("Delegated notice").firstMatch.exists, "internal notice shown")
    XCTAssertTrue(texts("Outage history line 14").firstMatch.exists, "history must be preserved")
    for _ in 0..<2 { web.swipeDown(velocity: .slow) }
    shoot("ok-3-scrolled-under-header")
  }
}
