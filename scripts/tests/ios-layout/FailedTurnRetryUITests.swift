import XCTest

/// A failed turn is recovered in the same conversation: pick a connection / model, "Retry in this thread", and the
/// thread answers once, keeps its history and the typed draft, and no new thread opens.
/// Needs the fixture app built with VITE_COMPANION_FIXTURE_STALL=0 and VITE_COMPANION_FIXTURE_SCENARIO set to
/// `failed-first-turn` (testFailedFirstTurn) or `failed-with-history` (testFailedWithHistory).
/// Screenshots: <repo>/output/failed-turn-retry.
final class FailedTurnRetryUITests: XCTestCase {
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/failed-turn-retry").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func texts(_ app: XCUIApplication, _ value: String) -> XCUIElementQuery {
    app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", value))
  }
  /// Web controls inside dialogs are not always exposed as plain buttons: match any element by its exact label.
  private func any(_ app: XCUIApplication, _ label: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
  }
  private func launch() -> XCUIApplication {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.terminate(); app.launch()
    return app
  }
  /// Types a draft into the native composer and leaves it unsent.
  private func typeDraft(_ app: XCUIApplication, _ draft: String) {
    let field = app.textViews.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 10))
    sleep(1)  // a picker dialog may still be closing
    for _ in 0..<3 { field.tap(); if app.keyboards.firstMatch.waitForExistence(timeout: 3) { break } }
    field.typeText(draft)
  }
  private func retry(_ app: XCUIApplication) {
    let retry = app.buttons["Retry in this thread"]
    for _ in 0..<4 where !retry.isHittable { app.swipeUp(velocity: .slow); sleep(1) }
    XCTAssertTrue(retry.isHittable && retry.isEnabled, "Retry in this thread is not tappable")
    retry.tap()
  }

  func testFailedFirstTurn() {
    let app = launch()
    XCTAssertTrue(app.buttons["Retry in this thread"].waitForExistence(timeout: 40), "a failed first turn must offer Retry in this thread")
    XCTAssertTrue(texts(app, "Failed on Codex · Work").firstMatch.waitForExistence(timeout: 5), "the card must say which connection the turn failed on")
    XCTAssertTrue(texts(app, "available: gpt-6-luna").firstMatch.exists, "the error must name the models the account does have")
    shoot("first-1-failed")

    // Choose another connection and level in the recovery picker.
    let picker = any(app, "Assistant and difficulty")
    XCTAssertTrue(picker.waitForExistence(timeout: 5), "the recovery card has no connection picker")
    picker.tap()
    let personal = any(app, "Claude · Personal")
    XCTAssertTrue(personal.waitForExistence(timeout: 5), "the picker did not list Claude · Personal")
    personal.tap()
    shoot("first-2-picker")
    let smart = any(app, "Smart")
    XCTAssertTrue(smart.waitForExistence(timeout: 5)); smart.tap()
    let done = app.buttons["Done"]
    if done.waitForExistence(timeout: 2) { done.tap() }

    typeDraft(app, "my unsent draft")
    shoot("first-3-chosen-with-draft")
    retry(app)

    XCTAssertTrue(texts(app, "Retried in place.").firstMatch.waitForExistence(timeout: 20), "the retry did not produce a reply in this thread")
    XCTAssertEqual(texts(app, "Retried in place.").count, 1, "exactly one reply")
    XCTAssertEqual(texts(app, "Deep research: identify likely buyers").count, 1, "the failed message must appear exactly once")
    XCTAssertFalse(app.buttons["Resend in new thread"].exists, "the recovery card must be gone after a successful retry")
    XCTAssertFalse(texts(app, "No available model in family").firstMatch.exists, "the error must be cleared")
    XCTAssertTrue(texts(app, "Deep research: failed first turn").firstMatch.exists, "still in the same thread")
    XCTAssertEqual(app.textViews.firstMatch.value as? String, "my unsent draft", "the typed draft must survive the retry")
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND label CONTAINS %@", "Assistant and difficulty:", "Personal")).firstMatch.waitForExistence(timeout: 5), "the composer must show the connection the retry used")
    shoot("first-4-retried")
  }

  func testFailedWithHistory() {
    let app = launch()
    XCTAssertTrue(app.buttons["Retry in this thread"].waitForExistence(timeout: 40), "a failed follow-up must offer Retry in this thread")
    XCTAssertTrue(texts(app, "First answer").firstMatch.exists, "earlier history must be visible")
    typeDraft(app, "my unsent draft")
    shoot("history-1-failed")
    retry(app)
    XCTAssertTrue(texts(app, "Retried in place.").firstMatch.waitForExistence(timeout: 20), "the retry did not produce a reply in this thread")
    XCTAssertEqual(texts(app, "Retried in place.").count, 1, "exactly one reply")
    XCTAssertTrue(texts(app, "First question").firstMatch.exists && texts(app, "First answer").firstMatch.exists, "history must be preserved")
    XCTAssertEqual(texts(app, "Second question").count, 1, "the failed message must appear exactly once")
    XCTAssertFalse(app.buttons["Resend in new thread"].exists)
    XCTAssertTrue(texts(app, "Follow-up that failed").firstMatch.exists, "still in the same thread")
    XCTAssertEqual(app.textViews.firstMatch.value as? String, "my unsent draft", "the typed draft must survive the retry")
    shoot("history-2-retried")
  }
}
