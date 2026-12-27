import XCTest

/// A thread whose connection was removed from the Mac still offers the agent picker: the composer pill reads
/// "Choose connection", picking one makes the thread repliable, and the reply goes through.
/// Needs the fixture app built with VITE_COMPANION_FIXTURE_SCENARIO=missing-agent VITE_COMPANION_FIXTURE_STALL=0
/// (the scenario opens the fixture thread "gone1"). Screenshots: <repo>/output/missing-agent.
final class MissingAgentUITests: XCTestCase {
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/missing-agent").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func text(_ app: XCUIApplication, containing value: String) -> XCUIElement {
    app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch
  }

  func testChoosingAConnectionMakesTheThreadRepliable() {
    continueAfterFailure = false
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.terminate(); app.launch()

    // The removed connection: the pill is present (it used to be hidden) and says what to do.
    let missing = app.buttons["Connection removed. Choose a connection to continue."]
    XCTAssertTrue(missing.waitForExistence(timeout: 40), "the agent pill is missing for a thread whose connection was removed")
    XCTAssertTrue(missing.isHittable && missing.isEnabled, "the pill must be tappable")
    XCTAssertTrue(text(app, containing: "Connection removed. Choose a connection below").waitForExistence(timeout: 10), "no recoverable-state notice")
    XCTAssertFalse(text(app, containing: "cannot take replies").exists, "the dead-end line must not show while a connection can be chosen")
    shoot("1-missing")

    missing.tap()
    let option = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ AND (elementType == %d OR elementType == %d OR elementType == %d)", "Personal", XCUIElement.ElementType.cell.rawValue, XCUIElement.ElementType.button.rawValue, XCUIElement.ElementType.staticText.rawValue)).firstMatch
    XCTAssertTrue(option.waitForExistence(timeout: 10), "the picker did not list the available connections")
    shoot("2-picker")
    option.tap()
    let done = app.buttons["Done"].firstMatch
    XCTAssertTrue(done.waitForExistence(timeout: 5)); done.tap()

    // Chosen: the normal pill is back with the agent and its level, and the notice is gone.
    let chosen = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@ AND label CONTAINS %@", "Assistant and difficulty:", "Personal")).firstMatch
    XCTAssertTrue(chosen.waitForExistence(timeout: 10), "the pill does not show the chosen connection")
    XCTAssertFalse(missing.exists)
    XCTAssertFalse(text(app, containing: "Connection removed").waitForExistence(timeout: 2), "the notice stayed after choosing a connection")
    shoot("3-chosen")

    // The reply goes through on the chosen connection.
    let field = app.textViews.firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 5)); field.tap(); field.typeText("Carry on with this one")
    let send = app.buttons["Send"]
    XCTAssertTrue(send.waitForExistence(timeout: 5) && send.isEnabled, "send is not available after choosing a connection")
    send.tap()
    XCTAssertTrue(text(app, containing: "Got it. (Fixture mode").waitForExistence(timeout: 15), "the reply was not accepted")
    XCTAssertTrue(chosen.waitForExistence(timeout: 5), "the thread did not stay on the chosen connection after the reply")
    shoot("4-replied")
  }
}
