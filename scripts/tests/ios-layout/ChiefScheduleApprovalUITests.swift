import XCTest

/// Schedule approvals in Master Chief (iPhone, 2026-12-24 07:23: a red "This step is waiting for approval." that never went away, and a
/// proposal that could only fail). Needs a fixture build with VITE_COMPANION_FIXTURE_STALL=0 VITE_COMPANION_FIXTURE_SCENARIO=chief-schedule-approval.
/// Start from a fresh install (`simctl uninstall`): the phone keeps history from an earlier run. The fake Mac keeps its state across relaunches and never touches a real schedule. Screenshots: <repo>/output/chief-schedule-approval.
final class ChiefScheduleApprovalUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var composer: XCUIElement { app.textViews.firstMatch }
  private var yes: XCUIElementQuery { web.buttons.matching(NSPredicate(format: "label == %@", "Yes")) }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/chief-schedule-approval").path
  }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let device = UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone"
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func anything(_ value: String) -> XCUIElement {
    web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch
  }
  private func openChief() {
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .dark
    app.terminate(); app.launch()
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(1)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(composer.waitForExistence(timeout: 20), "Master Chief composer missing")
  }
  private func send(_ text: String, expect reply: String) {
    for _ in 0..<3 { composer.tap(); if app.keyboards.firstMatch.waitForExistence(timeout: 3) { break } }
    composer.typeText(text)
    let button = app.buttons.matching(NSPredicate(format: "label == %@ OR identifier == %@", "Send", "composer-send")).firstMatch
    XCTAssertTrue(button.waitForExistence(timeout: 5), "no send button")
    button.tap()
    XCTAssertTrue(anything(reply).waitForExistence(timeout: 20), "no answer containing \"\(reply)\"")
  }
  private func noCard(_ why: String, within seconds: TimeInterval = 10) {
    let deadline = Date().addingTimeInterval(seconds)
    while yes.count > 0 && Date() < deadline { usleep(300_000) }
    XCTAssertEqual(yes.count, 0, why)
  }
  private func oneCard(_ why: String) {
    XCTAssertTrue(yes.firstMatch.waitForExistence(timeout: 15), "no approval card: \(why)")
    XCTAssertEqual(yes.count, 1, "exactly one actionable approval: \(why)")
    XCTAssertFalse(anything("waiting for approval").exists, "a pending approval must not read as an error: \(why)")
  }

  func testOnePendingQuestionThenApprovedAcrossRelaunches() {
    continueAfterFailure = true
    openChief()
    send("reset", expect: "18 check-ins (1)")
    // The first call had both limits and was refused before anyone was asked; only the corrected one is a question.
    oneCard("after the corrected call")
    XCTAssertFalse(anything("couldn\u{2019}t complete").exists, "a corrected argument mistake is not an error in the chat")
    shoot("1-pending")
    openChief()
    oneCard("after a relaunch")
    yes.firstMatch.tap()
    noCard("an answered card goes away")
    XCTAssertTrue(anything("Approved:").waitForExistence(timeout: 10))
    shoot("2-approved")
    openChief()
    XCTAssertTrue(anything("Approved:").waitForExistence(timeout: 15), "the answer survives a relaunch")
    noCard("an approved question is not asked again")
    XCTAssertFalse(anything("waiting for approval").exists)
    shoot("3-approved-after-relaunch")
  }

  func testTrueFailuresStayVisible() {
    continueAfterFailure = true
    openChief()
    send("reset", expect: "18 check-ins (1)")
    send("this one will fail", expect: "18 check-ins (2)")
    XCTAssertTrue(yes.element(boundBy: 1).waitForExistence(timeout: 15), "two different schedules are two questions")
    yes.element(boundBy: 1).tap()
    XCTAssertTrue(anything("LC is disabled").waitForExistence(timeout: 10), "the real reason must be shown")
    shoot("4-failed")
    openChief()
    XCTAssertTrue(anything("LC is disabled").waitForExistence(timeout: 15), "a true failure survives a relaunch")
    send("never fixed", expect: "was not saved (3)")
    XCTAssertTrue(anything("couldn\u{2019}t complete").waitForExistence(timeout: 10), "a refusal that was never corrected stays visible")
    shoot("5-never-corrected")
  }

  func testStaleQuestionsClearWhenAnsweredElsewhere() {
    continueAfterFailure = true
    openChief()
    send("reset", expect: "18 check-ins (1)")
    yes.firstMatch.tap()
    noCard("the first question is answered")
    send("answer this on the mac", expect: "18 check-ins (2)")
    oneCard("before the Mac answers")
    noCard("answered on the Mac: the card must go", within: 20)
    XCTAssertTrue(anything("Declined:").waitForExistence(timeout: 5))
    send("answered while away", expect: "18 check-ins (3)")
    oneCard("before the phone closes")
    sleep(6) // let the phone store its copy, which still says pending
    openChief()
    // The Mac needs 5 s to answer. The stored copy says pending: it must not be offered as a live question.
    for _ in 0..<12 { XCTAssertEqual(yes.count, 0, "a stale card was offered after the relaunch"); usleep(400_000) }
    XCTAssertGreaterThanOrEqual(web.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Declined:")).count, 1)
    noCard("declined while away")
    shoot("6-answered-while-away")
  }
}
