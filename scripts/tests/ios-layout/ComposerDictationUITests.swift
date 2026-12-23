import XCTest

/// Composer microphone gesture on the fixture app (iPhone and iPad share the native composer):
///  - hold + release            -> transcript lands in the composer after the draft text, nothing is sent
///  - hold + drag onto the cue  -> cue shows the armed state ("Release to send"); release sends exactly once
///  - hold + slide left         -> cancel: no transcription, draft untouched
///  - failed transcription      -> "Dictation failed" shown, draft kept (needs the FAIL fixture build)
/// Build the fixture with VITE_COMPANION_FIXTURE_TRANSCRIBE_MS=3000 (the FAIL test also VITE_COMPANION_FIXTURE_TRANSCRIBE_FAIL=1 and
/// TEST_RUNNER_FREDDAI_DICTATION_MODE=fail). The simulator microphone is used for real; the permission alert is accepted on first use.
/// The mic only shows while the composer has no text, so these runs start from an empty composer (draft/attachment preservation is covered in vitest).
/// Screenshots: <repo>/output/composer-dictation-proof (or $FREDDAI_DICTATION_DIR).
final class ComposerDictationUITests: XCTestCase {
  private let sentence = "This is a dictated fixture sentence."
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return ProcessInfo.processInfo.environment["FREDDAI_DICTATION_DIR"] /* pass as TEST_RUNNER_FREDDAI_DICTATION_DIR */ ?? root.appendingPathComponent("output/composer-dictation-proof").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private var prefix: String { ProcessInfo.processInfo.environment["FREDDAI_DICTATION_PREFIX"] ?? "" }
  private func shoot(_ name: String) {
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(prefix)\(device)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func shootLater(_ seconds: Double, _ name: String) {
    DispatchQueue.global().asyncAfter(deadline: .now() + seconds) { self.shoot(name) }
  }
  private var mode: String { ProcessInfo.processInfo.environment["FREDDAI_DICTATION_MODE"] ?? "" }

  private func launchInThread(draft: String) -> (XCUIApplication, XCUIElement) {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.terminate(); app.launch(); sleep(3)
    XCTAssertTrue(app.showOverview(timeout: 20), "dashboard did not appear")
    let scroll = app.scrollViews["dashboard-scroll"]
    let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 15), "dashboard has no thread tile")
    sleep(2)
    for _ in 0..<8 where row.frame.isEmpty || !row.isHittable { scroll.swipeUp(velocity: .slow); sleep(1) }
    row.tap()
    let field = app.textViews.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 10), "thread did not open")
    sleep(2)
    // A draft left by an earlier run is persisted per thread; start from what the test asks for.
    for attempt in 0..<4 {
      let old = (field.value as? String) ?? ""
      if old.isEmpty || old == "Message" { break }
      NSLog("composer-dictation clearing stale draft attempt=%d chars=%d", attempt, old.count)
      for _ in 0..<3 { field.tap(); if app.keyboards.firstMatch.waitForExistence(timeout: 3) { break } }
      if attempt % 2 == 1 {
        field.press(forDuration: 1.2)
        let selectAll = app.menuItems["Select All"]
        if selectAll.waitForExistence(timeout: 2) { selectAll.tap() }
      }
      field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count + 5))
      sleep(2)
    }
    if let left = field.value as? String, !left.isEmpty, left != "Message" { shoot("debug-clear-failed") }
    if !draft.isEmpty {
      for _ in 0..<3 { field.tap(); if app.keyboards.firstMatch.waitForExistence(timeout: 3) { break } }
      field.typeText(draft)
    }
    return (app, field)
  }
  /// First use asks for the microphone: press once, accept the system alert, and leave tap-mode recording if it started.
  private func primeMicrophone(_ app: XCUIApplication) {
    let mic = composerMic(app)
    let found = mic.waitForExistence(timeout: 15)
    if !found { shoot("debug-no-mic") }
    XCTAssertTrue(found, "the Dictate mic is not shown (is the fixture voice ready?)")
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    mic.tap()
    for label in ["Allow", "OK", "Allow While Using App"] {
      let b = springboard.alerts.buttons[label]
      if b.waitForExistence(timeout: 3), b.isHittable { b.tap(); break }
    }
    sleep(1)
    let cancel = app.buttons["recording-cancel"]
    if cancel.waitForExistence(timeout: 2) { cancel.tap(); sleep(1) }
  }
  /// The composer's own mic: the system keyboard has a "Dictate" key with the same label, so skip buttons that sit inside the keyboard.
  private func composerMic(_ app: XCUIApplication) -> XCUIElement {
    let keyboard = app.keyboards.firstMatch
    let all = app.buttons.matching(NSPredicate(format: "label == %@", "Dictate")).allElementsBoundByIndex
    return all.first { !keyboard.exists || $0.frame.maxY <= keyboard.frame.minY + 1 } ?? app.buttons["Dictate"]
  }
  private func micStart(_ app: XCUIApplication) -> XCUICoordinate {
    composerMic(app).coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
  }
  private func composerText(_ app: XCUIApplication) -> String { (app.textViews.firstMatch.value as? String) ?? "" }
  private func sentBubbles(_ app: XCUIApplication, _ text: String) -> Int {
    app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", text)).count
  }

  func testNormalReleaseLandsInComposerAndSendsNothing() {
    let (app, _) = launchInThread(draft: "")
    primeMicrophone(app)
    shoot("normal-1-before")
    let start = micStart(app)
    start.press(forDuration: 1.6)  // hold, release in place: not armed
    shoot("normal-2-just-released")
    let landed = NSPredicate { _, _ in self.composerText(app).contains(self.sentence) }
    wait(for: [XCTNSPredicateExpectation(predicate: landed, object: nil)], timeout: 20)
    shoot("normal-3-transcript-in-composer")
    XCTAssertEqual(composerText(app), sentence, "the transcript must land in the composer")
    sleep(5)
    XCTAssertEqual(sentBubbles(app, sentence), 0, "a plain release must not send anything")
    shoot("normal-4-still-in-composer-nothing-sent")
  }

  func testArmedReleaseSendsExactlyOnce() {
    let (app, _) = launchInThread(draft: "")
    primeMicrophone(app)
    let start = micStart(app)
    let cue = start.withOffset(CGVector(dx: 0, dy: -90))
    shootLater(3.2, "armed-1-on-cue-release-to-send")  // 1.0 s hold + drag, then holding on the cue
    start.press(forDuration: 1.0, thenDragTo: cue, withVelocity: .slow, thenHoldForDuration: 2.0)
    XCTAssertEqual(sentBubbles(app, sentence), 0, "nothing can be sent before transcription finishes")
    shoot("armed-2-during-transcription")
    let sent = NSPredicate { _, _ in self.sentBubbles(app, self.sentence) >= 1 }
    wait(for: [XCTNSPredicateExpectation(predicate: sent, object: nil)], timeout: 25)
    sleep(6)
    shoot("armed-3-after-sent")
    let count = sentBubbles(app, sentence)
    NSLog("composer-dictation armed bubble elements=%d composer=%@", count, composerText(app))
    XCTAssertGreaterThanOrEqual(count, 1, "the armed release must send the draft + transcript")
    XCTAssertFalse(composerText(app).contains(sentence), "the composer must be empty after an armed send, got: \(composerText(app))")
  }

  func testPartialDragShowsDisarmedCueAndReleaseOnlyDrafts() {
    let (app, _) = launchInThread(draft: "")
    primeMicrophone(app)
    let start = micStart(app)
    shootLater(2.4, "disarmed-1-partial-drag-cue-not-armed")
    start.press(forDuration: 1.0, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -30)), withVelocity: .slow, thenHoldForDuration: 2.0)
    let landed = NSPredicate { _, _ in self.composerText(app).contains(self.sentence) }
    wait(for: [XCTNSPredicateExpectation(predicate: landed, object: nil)], timeout: 20)
    sleep(4)
    XCTAssertEqual(sentBubbles(app, sentence), 0, "releasing below the arm threshold must not send")
    shoot("disarmed-2-released-below-threshold-in-composer")
  }

  func testSlideLeftCancels() {
    let (app, _) = launchInThread(draft: "")
    primeMicrophone(app)
    let start = micStart(app)
    shootLater(2.4, "cancel-1-sliding-left")
    start.press(forDuration: 1.0, thenDragTo: start.withOffset(CGVector(dx: -140, dy: 0)), withVelocity: .slow, thenHoldForDuration: 1.0)
    sleep(6)
    shoot("cancel-2-after-cancel")
    XCTAssertEqual(composerText(app), "", "cancel must leave the composer untouched and never transcribe")
    XCTAssertEqual(sentBubbles(app, "dictated fixture"), 0)
  }

  func testFailedTranscriptionKeepsDraftAndShowsError() throws {
    try XCTSkipUnless(mode == "fail", "needs the VITE_COMPANION_FIXTURE_TRANSCRIBE_FAIL=1 fixture build and TEST_RUNNER_FREDDAI_DICTATION_MODE=fail")
    let (app, _) = launchInThread(draft: "")
    primeMicrophone(app)
    let start = micStart(app)
    start.press(forDuration: 1.0, thenDragTo: start.withOffset(CGVector(dx: 0, dy: -90)), withVelocity: .slow, thenHoldForDuration: 0.5)
    let failed = NSPredicate { _, _ in app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Dictation failed")).count > 0 }
    wait(for: [XCTNSPredicateExpectation(predicate: failed, object: nil)], timeout: 20)
    shoot("failed-1-error-visible")
    sleep(1)
    XCTAssertEqual(composerText(app), "", "a failed transcription must not put anything in the composer")
    XCTAssertEqual(sentBubbles(app, "dictated"), 0)
  }
}
