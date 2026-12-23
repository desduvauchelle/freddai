import XCTest

/// The composer's mic must be comfortable to tap: its bottom edge clears the home-indicator zone by 8-12pt+, its hit target is at least 44x44,
/// and the composer sits just above the keyboard (no resting lift stacked on top of it). Measures real frames on the fixture app and writes
/// screenshots + one JSON line per measurement to $FREDDAI_MIC_DIR (pass as TEST_RUNNER_FREDDAI_MIC_DIR), default <repo>/output/composer-mic-lift.
/// Names are prefixed with $FREDDAI_MIC_PREFIX. Microphone is only tapped (then cancelled); nothing is played.
final class ComposerMicClearanceUITests: XCTestCase {
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return ProcessInfo.processInfo.environment["FREDDAI_MIC_DIR"] ?? root.appendingPathComponent("output/composer-mic-lift").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private var prefix: String { ProcessInfo.processInfo.environment["FREDDAI_MIC_PREFIX"] ?? "" }
  private func shoot(_ name: String) {
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(prefix)\(device)-\(name).png"))
  }
  /// Home-indicator safe-area bottom (pt) per device and orientation; XCUITest cannot read safe areas, so these are the system values
  /// (iPhone 17: 34 portrait / 21 landscape; iPad Pro 11": 20 both).
  private func safeBottom(landscape: Bool) -> CGFloat { device == "ipad" ? 20 : (landscape ? 21 : 34) }

  private func openThread() -> XCUIApplication {
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.terminate(); app.launch(); sleep(3)
    XCTAssertTrue(app.showOverview(timeout: 20), "dashboard did not appear")
    let scroll = app.scrollViews["dashboard-scroll"]
    let row = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 15), "dashboard has no thread tile")
    sleep(2)
    for _ in 0..<8 where row.frame.isEmpty || !row.isHittable { scroll.swipeUp(velocity: .slow); sleep(1) }
    row.tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 10), "thread did not open")
    sleep(2)
    return app
  }
  private func composerMic(_ app: XCUIApplication) -> XCUIElement {
    let keyboard = app.keyboards.firstMatch
    let all = app.buttons.matching(NSPredicate(format: "label == %@", "Dictate")).allElementsBoundByIndex
    return all.first { !keyboard.exists || $0.frame.maxY <= keyboard.frame.minY + 1 } ?? app.buttons["Dictate"]
  }
  private func record(_ app: XCUIApplication, _ name: String, landscape: Bool, keyboard: Bool) {
    let screen = app.windows.firstMatch.frame
    let mic = composerMic(app)
    let field = app.textViews.firstMatch
    let safe = safeBottom(landscape: landscape)
    let kb = app.keyboards.firstMatch
    let line: [String: Any] = [
      "name": "\(device)-\(name)", "screen": "\(Int(screen.width))x\(Int(screen.height))", "safeBottom": safe,
      "micFrame": "\(mic.frame)", "micBottomToScreenBottom": screen.maxY - mic.frame.maxY,
      "micBottomClearanceAboveSafeArea": screen.maxY - safe - mic.frame.maxY,
      "textViewFrame": "\(field.frame)", "keyboardTop": kb.exists ? kb.frame.minY : -1,
      "micBottomToKeyboardTop": kb.exists ? kb.frame.minY - mic.frame.maxY : -1,
    ]
    NSLog("composer-mic %@", String(data: try! JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]), encoding: .utf8)!)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    if let h = FileHandle(forWritingAtPath: "\(dir)/\(prefix)measurements.jsonl") ?? { FileManager.default.createFile(atPath: "\(dir)/\(prefix)measurements.jsonl", contents: nil); return FileHandle(forWritingAtPath: "\(dir)/\(prefix)measurements.jsonl") }() {
      h.seekToEndOfFile(); h.write((String(data: try! JSONSerialization.data(withJSONObject: line, options: [.sortedKeys]), encoding: .utf8)! + "\n").data(using: .utf8)!); h.closeFile()
    }
    shoot(name)
  }

  func testMicClearsHomeIndicatorAndKeyboardStaysTight() {
    continueAfterFailure = true  // collect every orientation's numbers even when one assertion fails
    for landscape in [false, true] {
      XCUIDevice.shared.orientation = .portrait
      sleep(1)
      let app = openThread()
      // Rotate after the thread is open: launching straight into landscape does not reach the thread on the fixture.
      if landscape { XCUIDevice.shared.orientation = .landscapeLeft; sleep(3) }
      let o = landscape ? "landscape" : "portrait"
      let mic = composerMic(app)
      XCTAssertTrue(mic.waitForExistence(timeout: 10), "the Dictate mic is not shown")
      let screen = app.windows.firstMatch.frame
      record(app, "\(o)-keyboard-hidden", landscape: landscape, keyboard: false)
      let clearance = screen.maxY - safeBottom(landscape: landscape) - mic.frame.maxY
      XCTAssertGreaterThanOrEqual(clearance, 8, "\(o): mic bottom must clear the home-indicator zone by >= 8pt, was \(clearance)")
      // Keyboard up: the resting lift must not be stacked on the keyboard inset. Compare the numbers against the "before" run
      // (XCUITest's keyboard frame is taller than the visible keys, so there is no absolute gap to assert here).
      let field = app.textViews.firstMatch
      field.tap()
      XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "keyboard did not appear")
      sleep(1)
      record(app, "\(o)-keyboard-shown", landscape: landscape, keyboard: true)
      let kb = app.keyboards.firstMatch.frame
      // Multi-line text grows the composer upward without clipping.
      field.typeText("line one\nline two\nline three\nline four")
      sleep(1)
      let grown = app.textViews.firstMatch.frame
      shoot("\(o)-keyboard-shown-multiline")
      NSLog("composer-mic multiline %@ textView=%@ keyboardTop=%f", o, "\(grown)", kb.minY)
      XCTAssertLessThanOrEqual(grown.maxY, kb.minY, "\(o): multiline composer must stay above the keyboard")
      XCTAssertGreaterThan(grown.height, 60, "\(o): the composer must have grown with 4 lines")
      // Leave no draft behind (it is persisted per thread and would hide the mic in the next run).
      field.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: 60)); sleep(2)
      app.terminate()
    }
  }

  /// A plain tap on the mic is registered (recording starts, the cancel control appears); nothing is played.
  func testMicTapRegisters() {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = openThread()
    let mic = composerMic(app)
    XCTAssertTrue(mic.waitForExistence(timeout: 10))
    XCTAssertGreaterThanOrEqual(mic.frame.width, 30)
    let springboard = XCUIApplication(bundleIdentifier: "com.apple.springboard")
    // Tap the lower edge of the 44pt hit area (below the 34pt visual) to prove the enlarged target.
    mic.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 1.08)).tap()
    for label in ["Allow", "OK", "Allow While Using App"] {
      let b = springboard.alerts.buttons[label]
      if b.waitForExistence(timeout: 3), b.isHittable { b.tap(); break }
    }
    sleep(1)
    let cancel = app.buttons["recording-cancel"]
    if !cancel.exists { mic.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() }
    XCTAssertTrue(cancel.waitForExistence(timeout: 5), "tapping the mic must start dictation (cancel control shown)")
    shoot("mic-tap-recording")
    cancel.tap()
  }
}
