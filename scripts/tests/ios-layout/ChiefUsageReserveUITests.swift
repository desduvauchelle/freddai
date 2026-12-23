import XCTest

/// A message the owner sends to Master Chief while its agent is below a soft usage reserve (iPhone, 2026-12-23 09:04: "Message queue
/// paused", a "Waiting for usage" panel that pushed the queued message out of view above the keyboard).
/// Needs a fixture build with VITE_COMPANION_FIXTURE_STALL=0 VITE_COMPANION_FIXTURE_SCENARIO=chief-usage-reserve.
/// Screenshots: <repo>/output/chief-usage-reserve.
final class ChiefUsageReserveUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/chief-usage-reserve").path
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
  private func anything(_ value: String) -> XCUIElement {
    web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch
  }
  private var composer: XCUIElement { app.textViews.firstMatch }
  private var keyboard: XCUIElement { app.keyboards.firstMatch }
  private func openChief() {
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .dark
    app.terminate(); app.launch()
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(composer.waitForExistence(timeout: 20), "Master Chief composer missing")
    sleep(2)
  }
  private func focusComposer() {
    for _ in 0..<3 { composer.tap(); if keyboard.waitForExistence(timeout: 3) { break } }
    XCTAssertTrue(keyboard.exists, "the software keyboard did not open")
  }
  private func send(_ text: String) {
    composer.typeText(text)
    let button = app.buttons.matching(NSPredicate(format: "label == %@ OR identifier == %@", "Send", "composer-send")).firstMatch
    XCTAssertTrue(button.waitForExistence(timeout: 5), "no send button")
    button.tap()
  }

  func testAMessagePastTheReserveIsSentAndTheNoticeStaysOutOfTheWay() {
    continueAfterFailure = true
    openChief()
    focusComposer()
    shoot("1-notice-keyboard-open")

    // The reported case after the fix: nothing is queued or paused, one line of advice sits between the chat and the composer.
    let notice = anything("Low usage: LC has 24% left")
    XCTAssertTrue(notice.waitForExistence(timeout: 10), "the usage notice is missing")
    XCTAssertFalse(texts("Message queue paused").firstMatch.exists, "the queue must not be paused for a reserve")
    XCTAssertFalse(texts("Waiting for usage").firstMatch.exists, "nothing waits for usage")
    XCTAssertLessThanOrEqual(notice.frame.height, 44, "the notice must stay one compact line: \(notice.frame)")
    XCTAssertLessThanOrEqual(notice.frame.maxY, composer.frame.minY + 1, "the notice must sit above the composer: \(notice.frame) vs \(composer.frame)")
    XCTAssertLessThanOrEqual(composer.frame.maxY, keyboard.frame.minY + 1, "the composer must sit above the keyboard")

    // A new message goes out at once, exactly once, and the notice is still only advice.
    send("Plan my day")
    XCTAssertTrue(texts("Sent on LC.").firstMatch.waitForExistence(timeout: 15), "the message was not sent")
    XCTAssertEqual(texts("Plan my day").count, 1, "the message must appear exactly once")
    XCTAssertFalse(texts("Message queue paused").firstMatch.exists)
    XCTAssertEqual(composer.value as? String ?? "", "", "the composer must be empty after a send")
    if !keyboard.exists { focusComposer() }
    shoot("2-sent-past-reserve")
  }

  func testARealLimitKeepsTheMessageVisibleAboveTheKeyboardAndResumeSendsItOnce() {
    continueAfterFailure = true
    openChief()
    focusComposer()
    send("Everything is used up, plan my day anyway")
    let status = anything("LC is used up until it resets in 3h")
    XCTAssertTrue(status.waitForExistence(timeout: 15), "the real reason must be shown")
    if !keyboard.exists { focusComposer() }
    shoot("3-used-up-keyboard-open")

    let held = anything("Everything is used up, plan my day anyway")
    let resume = app.buttons["Resume"].exists ? app.buttons["Resume"] : web.buttons["Resume"]
    XCTAssertTrue(held.exists, "the unsent message must be kept")
    XCTAssertTrue(resume.exists, "Resume must be offered")
    XCTAssertFalse(anything("Low usage:").exists, "advice and a real wait are never shown together")
    // The panel that clipped on the phone: the reason, the queued message and its actions all stay above the composer and the keyboard.
    for (name, element) in [("reason", status), ("held message", held), ("Resume", resume)] {
      XCTAssertLessThanOrEqual(element.frame.maxY, composer.frame.minY + 1, "\(name) is hidden behind the composer: \(element.frame) vs \(composer.frame)")
      XCTAssertGreaterThan(element.frame.height, 8, "\(name) is clipped away: \(element.frame)")
    }
    XCTAssertLessThanOrEqual(status.frame.height, 48, "the reason must stay two lines at most: \(status.frame)")
    XCTAssertLessThanOrEqual(composer.frame.maxY, keyboard.frame.minY + 1, "the composer must sit above the keyboard")

    resume.tap()
    XCTAssertTrue(texts("Sent after Resume.").firstMatch.waitForExistence(timeout: 15), "Resume did not send the held message")
    XCTAssertEqual(texts("Everything is used up, plan my day anyway").count, 1, "the held message must be sent exactly once")
    XCTAssertFalse(anything("LC is used up until it resets in 3h").exists, "the wait must clear once the message is sent")
    shoot("4-resumed")
  }
}
