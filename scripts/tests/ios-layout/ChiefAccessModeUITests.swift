import XCTest

/// Full access the owner picks for Master Chief stays picked (iPhone, 2026-12-23: it kept going back to "Ask for approval").
/// The fake Mac (fixture scenario chief-access-mode) answers like the fixed host: a pick is stored at once, every message moves
/// Master Chief to the other agent as usage routing does, Full access is held while the agent is Codex and returns on Claude.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_STALL=0 VITE_COMPANION_FIXTURE_SCENARIO=chief-access-mode.
/// Screenshots: <repo>/output/chief-access-mode.
final class ChiefAccessModeUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/chief-access-mode").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func anything(_ value: String) -> XCUIElement {
    web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch
  }
  private var composer: XCUIElement { app.textViews.firstMatch }
  private var access: XCUIElement { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Permissions:")).firstMatch }
  /// A relaunch of the phone app: everything it kept in memory is gone, only what the Mac stored remains.
  private func relaunchAndOpenChief() {
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .dark
    app.terminate(); app.launch()
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(composer.waitForExistence(timeout: 20), "Master Chief composer missing")
    XCTAssertTrue(access.waitForExistence(timeout: 20), "the access control is missing on Master Chief")
    sleep(2)
  }
  private func send(_ text: String, expect reply: String) {
    for _ in 0..<3 { composer.tap(); if app.keyboards.firstMatch.waitForExistence(timeout: 3) { break } }
    composer.typeText(text)
    let button = app.buttons.matching(NSPredicate(format: "label == %@ OR identifier == %@", "Send", "composer-send")).firstMatch
    XCTAssertTrue(button.waitForExistence(timeout: 5), "no send button")
    button.tap()
    XCTAssertTrue(anything(reply).waitForExistence(timeout: 20), "no answer containing \"\(reply)\" to \"\(text)\"")
  }
  private func pick(_ option: String) {
    access.tap()
    let choice = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", option)).firstMatch
    let cell = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", option)).firstMatch
    if choice.waitForExistence(timeout: 5) { choice.tap() } else if cell.waitForExistence(timeout: 3) { cell.tap() } else { shoot("picker-missing-\(option)"); XCTFail("no \"\(option)\" in the access picker") }
    sleep(1)
  }
  private func expectAccess(_ label: String, _ why: String) {
    let wanted = "Permissions: \(label)"
    let deadline = Date().addingTimeInterval(15)
    while access.label != wanted && Date() < deadline { usleep(300_000) }
    XCTAssertEqual(access.label, wanted, why)
  }

  func testFullAccessSurvivesRelaunchesAndAgentSwitchesAndAskStaysAskToo() {
    continueAfterFailure = true
    relaunchAndOpenChief()
    send("reset access fixture", expect: "Access fixture reset")
    expectAccess("Ask for approval", "the fixture starts on Ask")

    // The owner picks Full access while nothing is running: it is stored on the Mac, not only on this phone.
    pick("Full access")
    expectAccess("Full access", "the pick shows at once")
    shoot("1-picked-full-access")
    relaunchAndOpenChief()
    expectAccess("Full access", "REVERT: the pick was lost by relaunching the app")
    shoot("2-after-relaunch")

    // Usage routing moves Master Chief to Codex, where a chief only asks: the choice is on hold, not gone, and the reply did not echo a mode.
    send("one", expect: "Answered on Codex asking for approval, full access on hold. The reply carried no access mode.")
    expectAccess("Full access (on hold)", "the choice must still read as Full access while the agent cannot give it")
    let held = access.screenshot().pngRepresentation
    shoot("3-on-codex-on-hold")
    relaunchAndOpenChief()
    expectAccess("Full access (on hold)", "REVERT: the held choice was lost by relaunching the app")

    // Back on Claude: Full access again, without the owner doing anything.
    send("two", expect: "Answered on Claude with full access. The reply carried no access mode.")
    expectAccess("Full access", "REVERT: back on Claude the thread must be on Full access again")
    shoot("4-back-on-claude-full-access")
    send("three", expect: "Answered on Codex asking for approval, full access on hold.")
    send("four", expect: "Answered on Claude with full access.")
    expectAccess("Full access", "the choice survives every further switch")

    // The other direction: Ask chosen by the owner is kept just the same, also when picked while Full access is on hold.
    send("five", expect: "Answered on Codex asking for approval, full access on hold.")
    pick("Ask for approval")
    expectAccess("Ask for approval", "an explicit Ask ends the held Full access")
    sleep(1)
    XCTAssertNotEqual(access.screenshot().pngRepresentation, held, "on hold must not look like Ask: the control is an icon only")
    send("six", expect: "Answered on Claude asking for approval. The reply carried no access mode.")
    expectAccess("Ask for approval", "Ask must not turn into Full access on Claude")
    relaunchAndOpenChief()
    expectAccess("Ask for approval", "Ask survives a relaunch")
    send("seven", expect: "Answered on Codex asking for approval. The reply carried no access mode.")
    expectAccess("Ask for approval", "Ask survives an agent switch")
    shoot("5-ask-kept")
  }
}
