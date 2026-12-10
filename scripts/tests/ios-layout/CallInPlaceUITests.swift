import XCTest

/// Voice calls on iPhone and iPad: the phone button on Home opens Master Chief and starts the call there; the call controls
/// replace that thread's composer in place. Screenshots: $FREDDAI_CALL_DIR (default /tmp), named ios-call-<device>-<step>.png.
final class CallInPlaceUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  override func setUp() { continueAfterFailure = true }

  private func shoot(_ name: String) {
    sleep(2)
    let dir = ProcessInfo.processInfo.environment["FREDDAI_CALL_DIR"] ?? "/tmp"
    let idiom = UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone"
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/ios-call-\(idiom)-\(name).png"))
  }

  func testCallControlsReplaceComposer() {
    addUIInterruptionMonitor(withDescription: "mic") { alert in
      for label in ["Allow", "OK", "Allow While Using App"] where alert.buttons[label].firstMatch.exists { alert.buttons[label].firstMatch.tap(); return true }
      return false
    }
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch()
    sleep(4)
    let tile = app.buttons["companion-dashboard"]
    if tile.waitForExistence(timeout: 4) { tile.tap() }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "dashboard did not appear")
    shoot("1-home")
    app.buttons["Start call"].firstMatch.tap()
    app.tap()  // lets the interruption monitor answer a mic prompt
    sleep(4)
    shoot("2-after-home-phone")
    let controls = app.otherElements["call-controls"]
    print("CALLFACT home-phone call-controls exists=\(controls.waitForExistence(timeout: 8)) end=\(app.buttons["call-end"].exists) mute=\(app.buttons["call-mute"].exists) error=\(app.staticTexts["call-error"].exists)")
    shoot("3-call-controls")
    // Icon-only buttons: reachable by accessibility id and label, Just listen toggles on (ear filled, status "Just listening") and back off.
    let listen = app.buttons["call-listen"]
    print("CALLFACT icon-only listen=\(listen.exists) label=\(listen.label) speak=\(app.buttons["call-speak"].label) mute=\(app.buttons["call-mute"].label) end=\(app.buttons["call-end"].label)")
    XCTAssertEqual(listen.label, "Just listen")
    XCTAssertEqual(app.buttons["call-mute"].label, "Pause listening")
    XCTAssertEqual(app.buttons["call-end"].label, "End call")
    if listen.exists {
      listen.tap(); sleep(2)
      print("CALLFACT just-listen on value=\(listen.value as? String ?? "nil") preview=\(app.staticTexts["call-listen-preview"].exists)")
      XCTAssertEqual(listen.value as? String, "On")
      XCTAssertTrue(app.staticTexts["call-listen-preview"].exists, "word-count preview missing while Just listen is on")
      shoot("3-listen-on")
      do { let png = XCUIScreen.main.screenshot().pngRepresentation; let dir = ProcessInfo.processInfo.environment["FREDDAI_CALL_DIR"] ?? "/tmp"; try? png.write(to: URL(fileURLWithPath: "\(dir)/ios-call3-\(UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone").png")) }
      listen.tap(); sleep(2)
      XCTAssertEqual(listen.value as? String, "Off")
    }
    if app.buttons["call-end"].exists { app.buttons["call-end"].tap(); sleep(2); shoot("4-after-end") }
  }
}
