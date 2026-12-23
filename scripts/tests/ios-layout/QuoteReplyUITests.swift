import XCTest

/// Reply quotes in the Master Chief chat (offline fixture build, no Mac, nothing sent): one compact quote line per reply, tapping it expands the
/// original inline (never navigates), no `<voice-call>` markup leaks, and a quote whose source is missing keeps its excerpt with a status note.
/// Evidence PNGs go to $FREDDAI_QUOTE_DIR (default /tmp/quote-replies-verify): sim-iphone-{collapsed,expanded,missing-expanded}.png.
/// Needs the default fixture build (no scenario): Master Chief ends with two replies that quote an earlier user message ("You").
final class QuoteReplyUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var dir: String { ProcessInfo.processInfo.environment["FREDDAI_QUOTE_DIR"] ?? "/tmp/quote-replies-verify" }
  private let showLabel = "Show full message from You"
  private let hideLabel = "Hide full message from You"

  override func setUp() {
    continueAfterFailure = false
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    XCUIDevice.shared.orientation = .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
  }

  private func shoot(_ name: String) {
    sleep(1)
    let png = XCUIScreen.main.screenshot()
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
  }
  private func buttons(_ label: String) -> XCUIElementQuery { app.buttons.matching(NSPredicate(format: "label == %@", label)) }
  private func text(containing s: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", s)).firstMatch
  }
  /// Scrolls the chat until the element is on screen and comfortably clear of the header and composer.
  private func reveal(_ el: XCUIElement, direction: String = "down") {
    for _ in 0..<12 where !(el.exists && el.isHittable && el.frame.minY > 200 && el.frame.maxY < app.windows.firstMatch.frame.height - 330) {
      if direction == "down" { web.swipeDown() } else { web.swipeUp() }
    }
    XCTAssertTrue(el.isHittable, "\(el) not reachable by scrolling")
  }

  func testReplyShowsOneCompactQuoteThatExpandsInlineAndNeverLeaksVoiceCallMarkup() {
    app.terminate()
    app.launch()
    let control = app.pageControl
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 20), "Master Chief composer missing")
    sleep(3)

    // Collapsed: the stacked reply shows ONE quote line (the other quote button belongs to the missing-source reply).
    let first = buttons(showLabel).element(boundBy: 0)
    XCTAssertTrue(first.waitForExistence(timeout: 15), "no quote button in Master Chief")
    XCTAssertEqual(buttons(showLabel).count, 2, "expected one quote line per reply (two replies in the fixture)")
    XCTAssertGreaterThanOrEqual(first.frame.height, 43.5, "quote tap target below 44pt: \(first.frame)")
    XCTAssertFalse(text(containing: "<voice-call").exists, "raw <voice-call> markup visible in the collapsed quote")
    reveal(first)
    shoot("sim-iphone-collapsed")

    // Expanded inline: the original text appears and no markup leaks.
    first.tap()
    XCTAssertTrue(buttons(hideLabel).firstMatch.waitForExistence(timeout: 5), "quote did not expand")
    XCTAssertTrue(text(containing: "instead of inventing a FAQ section").waitForExistence(timeout: 5), "full original text not shown")
    XCTAssertFalse(text(containing: "<voice-call").exists, "raw <voice-call> markup visible after expanding")
    shoot("sim-iphone-expanded")

    // Missing source: the excerpt stays with the status note.
    let missing = buttons(showLabel).firstMatch
    XCTAssertTrue(missing.waitForExistence(timeout: 5), "missing-source quote button not found")
    reveal(missing, direction: "up")
    missing.tap()
    XCTAssertTrue(text(containing: "Only this excerpt is available").waitForExistence(timeout: 5), "missing-source note not shown")
    XCTAssertFalse(text(containing: "<voice-call").exists, "raw <voice-call> markup visible in the missing-source quote")
    shoot("sim-iphone-missing-expanded")
  }
}
