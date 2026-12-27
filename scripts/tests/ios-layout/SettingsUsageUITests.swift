import XCTest

/// The shared home ellipsis (left of the phone on Master Chief and on the Overview) and Settings > Usage behind it.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_SCENARIO=settings-usage (eight placeholder accounts: current, last known, signed out,
/// unavailable, not read yet, turned off with a missing percentage, unlimited, pay per use).
/// Screenshots: <repo>/output/settings-usage.
final class SettingsUsageUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/settings-usage").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func text(_ value: String) -> XCUIElement {
    web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch
  }
  private var phone: XCUIElement { app.buttons["call-phone"].firstMatch }
  private var menu: XCUIElement { app.buttons["companion-home-menu"].firstMatch }
  private var composer: XCUIElement { app.textViews.firstMatch }
  private var segments: XCUIElement { app.segmentedControls["dashboard-page-control"] }

  /// The ellipsis sits immediately left of the phone, which stays the trailing control; both are there and tappable.
  private func assertHeader(_ screen: String) {
    XCTAssertTrue(menu.waitForExistence(timeout: 15), "\(screen): the ellipsis is missing")
    XCTAssertTrue(phone.waitForExistence(timeout: 5), "\(screen): the phone button is missing")
    XCTAssertEqual(menu.label, "More", screen)
    XCTAssertEqual(phone.label, "Start call", screen)
    XCTAssertTrue(menu.isHittable && phone.isHittable, "\(screen): header controls are not tappable")
    let bar = app.navigationBars.firstMatch.frame
    print("SUFACT \(device) \(screen) menu=\(menu.frame) phone=\(phone.frame) bar=\(bar)")
    XCTAssertLessThanOrEqual(menu.frame.maxX, phone.frame.minX + 1, "\(screen): the ellipsis must be left of the phone")
    XCTAssertLessThanOrEqual(phone.frame.minX - menu.frame.maxX, 24, "\(screen): the ellipsis must be right next to the phone")
    XCTAssertEqual(menu.frame.midY, phone.frame.midY, accuracy: 2, "\(screen): not on one line")
    XCTAssertGreaterThanOrEqual(phone.frame.maxX, bar.maxX - 44, "\(screen): the phone must stay the trailing control")
    XCTAssertEqual(phone.frame.size, CGSize(width: 44, height: 44), "\(screen): the phone button changed size")
    XCTAssertEqual(app.buttons.matching(identifier: "companion-home-menu").count, 1, "\(screen): more than one ellipsis")
  }

  private func openSettings(_ screen: String) {
    menu.tap()
    let settings = app.buttons["Settings"].firstMatch
    XCTAssertTrue(settings.waitForExistence(timeout: 5), "\(screen): the menu has no Settings entry")
    for existing in ["Search", "New thread", "New private thread"] { XCTAssertTrue(app.buttons[existing].exists, "\(screen): the menu lost \(existing)") }
    settings.tap()
    XCTAssertTrue(text("Organize your projects and customize Freddai.").waitForExistence(timeout: 10), "\(screen): the Settings sheet did not open")
    XCTAssertTrue(text("8 assistant accounts on your Mac").waitForExistence(timeout: 10), "\(screen): Settings has no Usage section")
  }

  private func assertUsage(_ screen: String) {
    for expected in [
      "Personal", "Claude Code", "61% left", "All models · weekly", "88% left", "Fable only · weekly", "Updated ",
      "Work", "Last known", "23% left", "Last known reading · checked 3h ago", "The latest check did not get through.",
      "Team", "Signed out. Sign in to this account again on your Mac",
      "Side projects", "Copilot CLI", "Usage unavailable. The usage check failed.",
      "Lab", "No reading yet. Waiting for your Mac to check this account.",
      "Old plan", "Turned off", "0% left", "Not reported", "No reset time reported",
      "Local", "Unlimited. Runs on your Mac", "Router", "Pay per use. Billed by OpenRouter",
    ] { XCTAssertTrue(text(expected).exists, "\(screen): Usage does not show \"\(expected)\"") }
    for forbidden in ["sk-fixture", "Bearer", "HTTP 500"] { XCTAssertFalse(text(forbidden).exists, "\(screen): a raw provider error is on screen (\(forbidden))") }
    // Nothing runs wider than the sheet.
    let window = app.windows.firstMatch.frame
    for label in ["Signed out. Sign in to this account again on your Mac", "Last known reading · checked 3h ago"] {
      let element = text(label)
      // The list re-renders when a new reading lands, so wait rather than read a frame mid-update.
      guard element.waitForExistence(timeout: 5) else { XCTFail("\(screen): \"\(label)\" went missing"); continue }
      let f = element.frame
      XCTAssertTrue(f.minX >= window.minX && f.maxX <= window.maxX, "\(screen): \"\(label)\" runs off screen: \(f)")
    }
  }

  private func closeSettings(_ screen: String) {
    // A real iOS sheet: no X, the heading drags it away.
    let sheet = app.otherElements["web-sheet"].firstMatch
    XCTAssertTrue(sheet.exists, "\(screen): Settings is not in an iOS sheet")
    sheet.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.05)).press(forDuration: 0.05, thenDragTo: sheet.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.9)), withVelocity: .fast, thenHoldForDuration: 0)
    XCTAssertTrue(text("8 assistant accounts on your Mac").waitForNonExistence(timeout: 8), "\(screen): Settings did not close")
  }

  private func tour(_ screen: String, theme: String) {
    assertHeader(screen)
    shoot("\(screen)-header-\(theme)")
    openSettings(screen)
    assertUsage(screen)
    shoot("\(screen)-usage-1-\(theme)")
    web.swipeUp(velocity: .slow)
    shoot("\(screen)-usage-2-\(theme)")
    web.swipeUp(velocity: .slow)
    shoot("\(screen)-usage-3-\(theme)")
    closeSettings(screen)
    assertHeader(screen)
  }

  func testBothHomeScreensOpenTheSameSettingsWithUsage() {
    continueAfterFailure = true
    XCUIDevice.shared.orientation = .portrait
    // Light by default. For dark, the caller switches the simulator itself (`xcrun simctl ui <sim> appearance dark`) and passes
    // TEST_RUNNER_SU_THEME=dark: setting the appearance from inside the test did not take on these simulators.
    let theme = ProcessInfo.processInfo.environment["SU_THEME"] ?? "light"
    if theme == "light" { XCUIDevice.shared.appearance = .light }
    app.terminate()
    app.launchArguments += ["-dashboard.selectedPage", "1"]
    app.launch()
    XCTAssertTrue(segments.waitForExistence(timeout: 30), "page control missing")
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 15), "the Overview did not appear")
    sleep(2)
    tour("overview", theme: theme)

    segments.buttons["Master Chief"].tap()
    XCTAssertTrue(composer.waitForExistence(timeout: 20), "Master Chief composer missing")
    sleep(2)
    tour("chief", theme: theme)
    // Chat is untouched by Settings: the composer is still there and takes text.
    XCTAssertTrue(composer.isHittable, "the Master Chief composer is not usable after closing Settings")

  }

  /// Landscape keeps the same order (the widest and the shortest bar).
  func testHeaderOrderHoldsInLandscape() {
    XCUIDevice.shared.orientation = .portrait
    app.terminate()
    app.launchArguments += ["-dashboard.selectedPage", "1"]
    app.launch()
    XCTAssertTrue(segments.waitForExistence(timeout: 30), "page control missing")
    XCUIDevice.shared.orientation = .landscapeLeft
    sleep(2)
    assertHeader("overview-landscape")
    shoot("overview-landscape-header")
    segments.buttons["Master Chief"].tap()
    XCTAssertTrue(composer.waitForExistence(timeout: 20), "Master Chief composer missing")
    assertHeader("chief-landscape")
    shoot("chief-landscape-header")
    XCUIDevice.shared.orientation = .portrait
  }
}
