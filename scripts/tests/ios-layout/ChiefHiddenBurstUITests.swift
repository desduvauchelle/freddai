import XCTest

/// Master Chief must never open blank (iPhone, 2026-12-21 21:23: avatar, "Load older messages", nothing else). Its newest stored messages can all be rows
/// the chat hides (silent wake turns: a host notice, a hundred tool rows, an empty reply), while the Mac sends only the newest 40. The chat pages back by
/// itself until the latest visible messages are on screen; older history still loads by scrolling up.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_SCENARIO=chief-hidden-burst (120 conversation lines, then three silent wake turns; the fake Mac windows
/// and pages like the real one). Screenshots: <repo>/output/chief-hidden-burst.
final class ChiefHiddenBurstUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/chief-hidden-burst").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private func shoot(_ name: String) {
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func line(_ n: Int) -> XCUIElement {
    // Odd lines read "line N, asked…", even ones "line N. The answer…": the separator keeps "line 1" from matching "line 100".
    web.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "Burst history line \(n)\(n % 2 == 1 ? "," : ".")")).firstMatch
  }
  /// The latest visible message is the last conversation line; it must be on screen (not only in the page) without any tap.
  private func assertLatestOnScreen(_ step: String) {
    let latest = line(120)
    let shown = latest.waitForExistence(timeout: 20)
    shoot(step)
    XCTAssertTrue(shown, "\(step): the latest visible message never appeared (blank Master Chief)")
    guard shown else { return }
    let window = app.windows.firstMatch.frame
    XCTAssertTrue(latest.frame.minY > window.minY && latest.frame.maxY < window.maxY, "\(step): the latest visible message is not on screen: \(latest.frame) in \(window)")
    XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "No messages yet.")).firstMatch.exists, "\(step): empty-thread text over a thread with history")
  }
  private func openChief() {
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 20), "Master Chief composer missing")
  }

  func testMasterChiefShowsLatestVisibleMessagesAndPagesOlder() {
    continueAfterFailure = true
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .dark

    // Cold open.
    app.terminate(); app.launch()
    openChief()
    assertLatestOnScreen("1-cold-open")
    // Internal wake input never shows, before or after paging.
    XCTAssertFalse(web.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Delegated notice")).firstMatch.exists, "internal notice shown")

    // Reopen from Overview: the chat is still there.
    let control = app.segmentedControls["dashboard-page-control"]
    control.buttons["Overview"].tap()
    sleep(2)
    control.buttons["Master Chief"].tap()
    assertLatestOnScreen("2-reopen")

    // Relaunch: the device cache now holds the transcript; it must open on the conversation again.
    app.terminate(); app.launch()
    openChief()
    assertLatestOnScreen("3-relaunch")

    // Older history pages in by scrolling up, down to the very first message.
    let first = line(1)
    for _ in 0..<60 where !first.exists { web.swipeDown(velocity: .fast) }
    shoot("4-oldest")
    XCTAssertTrue(first.waitForExistence(timeout: 5), "the first message of the conversation was never reached by scrolling up")
    XCTAssertFalse(web.buttons["Load older messages"].exists, "history is exhausted but the load button is still there")
  }
}
