import XCTest

/// Master Chief's context is managed quietly: a long conversation never shows routine compaction, a message goes out at once (also on the
/// turn that starts a fresh provider session), recent messages and open to-dos carry over, and a relaunch changes none of it. A compaction
/// that really failed is still shown.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_STALL=0 VITE_COMPANION_FIXTURE_SCENARIO=chief-context.
/// Screenshots: <repo>/output/chief-context.
final class ChiefContextUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/chief-context").path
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
    web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS[c] %@", value)).firstMatch
  }
  private var composer: XCUIElement { app.textViews.firstMatch }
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
  /// Sends and measures how long the owner waits until the message is in the chat and the composer is free again.
  private func send(_ text: String, expect reply: String) {
    for _ in 0..<3 { composer.tap(); if app.keyboards.firstMatch.waitForExistence(timeout: 3) { break } }
    composer.typeText(text)
    let button = app.buttons.matching(NSPredicate(format: "label == %@ OR identifier == %@", "Send", "composer-send")).firstMatch
    XCTAssertTrue(button.waitForExistence(timeout: 5), "no send button")
    let started = Date()
    button.tap()
    XCTAssertTrue(texts(text).firstMatch.waitForExistence(timeout: 5), "\"\(text)\" did not appear in the chat")
    let waited = Date().timeIntervalSince(started)
    XCTAssertLessThan(waited, 5, "\"\(text)\" was held for \(waited)s")
    XCTAssertEqual(composer.value as? String ?? "", "", "the composer must be free again right after a send")
    XCTAssertTrue(anything(reply).waitForExistence(timeout: 20), "no answer containing \"\(reply)\" to \"\(text)\"")
    XCTAssertEqual(texts(text).count, 1, "\"\(text)\" must appear exactly once")
    assertQuiet("after \"\(text)\"")
  }
  /// The element is painted inside the window, not merely present in the page.
  private func assertOnScreen(_ value: String, _ step: String) {
    let element = anything(value)
    XCTAssertTrue(element.waitForExistence(timeout: 10), "\(step): \"\(value)\" is missing")
    guard element.exists else { return }
    let window = app.windows.firstMatch.frame
    XCTAssertTrue(element.frame.height > 8 && element.frame.minY >= window.minY && element.frame.maxY <= composer.frame.minY + 1, "\(step): \"\(value)\" is not visible above the composer: \(element.frame), composer \(composer.frame)")
  }
  /// Nothing about context housekeeping is on screen, and nothing waits because of it.
  private func assertQuiet(_ step: String) {
    for banned in ["compacted automatically", "Conversation compacted", "being compacted", "Compact context", "Context note from Freddai", "fresh provider session", "Message queue paused", "Up next"] {
      XCTAssertFalse(anything(banned).exists, "\(step): \"\(banned)\" is shown")
    }
  }

  func testLongConversationStaysQuietAcrossRolloverAndRelaunch() {
    continueAfterFailure = true
    openChief()
    send("reset context fixture", expect: "Context fixture reset.")

    // 160 lines of history with six stored compaction notices: the conversation opens on its latest lines and shows none of them.
    openChief()
    XCTAssertTrue(anything("Context fixture reset.").waitForExistence(timeout: 20), "the conversation did not open on its latest message")
    assertQuiet("cold open")
    // A compaction that did not finish is a real failure and stays visible.
    sleep(3)
    assertOnScreen("Codex did not confirm automatic context compaction.", "cold open: the failed compaction must still be shown")
    shoot("1-long-conversation-no-compaction-ui")

    // Two ordinary turns, then the turn that starts a fresh session: each goes out at once and nothing marks the rollover.
    send("Book the dentist for Tuesday", expect: "Turn 1 answered at once.")
    send("Also remind me about the walrus invoice", expect: "Before this you said \"Book the dentist for Tuesday\".")
    send("What did I just ask about?", expect: "Turn 3 answered at once on a fresh session.")
    // The fresh session still has the recent message and the open to-do.
    XCTAssertTrue(anything("Before this you said \"Also remind me about the walrus invoice\".").exists, "the recent reference was lost in the rollover")
    XCTAssertTrue(anything("Still open: Plan the 2.4 release notes.").exists, "the open to-do was lost in the rollover")
    assertOnScreen("Turn 3 answered at once on a fresh session.", "after the rollover")
    shoot("2-after-rollover")

    // Relaunch: same conversation, still quiet, and the next message goes out at once with the pre-relaunch message as its reference.
    openChief()
    XCTAssertTrue(anything("Turn 3 answered at once on a fresh session.").waitForExistence(timeout: 20), "the conversation did not survive the relaunch")
    assertQuiet("after relaunch")
    send("And after the relaunch?", expect: "Turn 4 answered at once.")
    XCTAssertTrue(anything("Before this you said \"What did I just ask about?\".").exists, "the reference from before the relaunch was lost")
    shoot("3-after-relaunch")

    // Older history is still there: scrolling up reaches the first line, with no compaction rows on the way.
    let first = anything("Context history line 1, asked by the owner.")
    for _ in 0..<80 where !first.exists { web.swipeDown(velocity: .fast); XCTAssertFalse(anything("compacted automatically").exists, "a stored compaction notice is shown in older history") }
    XCTAssertTrue(first.waitForExistence(timeout: 5), "the first message of the conversation was never reached by scrolling up")
    shoot("4-oldest-history")
  }
}
