import XCTest

/// Drives the project manager flow in the offline fixture app and saves screenshots. Never use this against a paired device.
/// Dashboard -> project -> Manager tab (entry card) -> Open chat -> avatar sheet (Needs you, Board, Activity), then a project without a manager (first run).
/// Output directory comes from FREDDAI_MANAGER_SHOTS (default /tmp/freddai-chief); file prefix from FREDDAI_MANAGER_PREFIX (default sim).
/// Files: <prefix>-entry, -chat, -needs, -board, -activity, -firstrun (.png).
final class ManagerSheetUITests: XCTestCase {
  private func save(_ name: String) {
    let dir = ProcessInfo.processInfo.environment["FREDDAI_MANAGER_SHOTS"] ?? "/tmp/freddai-chief"
    let prefix = ProcessInfo.processInfo.environment["FREDDAI_MANAGER_PREFIX"] ?? "sim"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let shot = XCUIScreen.main.screenshot()
    try? shot.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(prefix)-\(name).png"))
    let attachment = XCTAttachment(screenshot: shot); attachment.lifetime = .keepAlways; attachment.name = name; add(attachment)
  }

  private func element(_ app: XCUIApplication, label: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch
  }

  private func element(_ app: XCUIApplication, labelPrefix: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", labelPrefix)).firstMatch
  }

  private func element(_ app: XCUIApplication, labelContains text: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
  }

  /// Launches the app and opens a project's sheet from the native dashboard, then switches to its Manager tab.
  private func openManagerTab(_ app: XCUIApplication, project: String) {
    app.launch()
    let dashboard = app.buttons["companion-dashboard"]
    if !dashboard.waitForExistence(timeout: 8) {
      let menu = app.buttons["Threads"]
      XCTAssertTrue(menu.waitForExistence(timeout: 15)); menu.tap()
      XCTAssertTrue(dashboard.waitForExistence(timeout: 5)); dashboard.tap()
    } else { dashboard.tap() }
    let card = app.buttons["dashboard-project-\(project)"]
    XCTAssertTrue(card.waitForExistence(timeout: 15))
    card.tap()
    // The dashboard cards also carry a "Manager" button (identifier dashboard-manager-<id>); the sheet tab is the other one.
    let manager = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND NOT (identifier BEGINSWITH %@)", "Manager", "dashboard-manager-")).firstMatch
    XCTAssertTrue(manager.waitForExistence(timeout: 15)); manager.tap()
  }

  /// Launches the app on the native dashboard (offline fixture).
  private func openDashboard(_ app: XCUIApplication) {
    app.launch()
    let dashboard = app.buttons["companion-dashboard"]
    if !dashboard.waitForExistence(timeout: 8) {
      let menu = app.buttons["Threads"]
      XCTAssertTrue(menu.waitForExistence(timeout: 15)); menu.tap()
      XCTAssertTrue(dashboard.waitForExistence(timeout: 5)); dashboard.tap()
    } else { dashboard.tap() }
    XCTAssertTrue(app.buttons["dashboard-project-freddai"].waitForExistence(timeout: 15))
  }

  /// The card's own Manager button opens the manager chat in one tap; Back returns to the dashboard; a project without a manager opens the first-run state.
  /// Files: <prefix>-dash-cards, -dash-manager, -dash-firstrun.
  @MainActor
  func testDashboardManagerButton() throws {
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.terminate()
    openDashboard(app)
    let freddai = app.buttons["dashboard-manager-freddai"], lucy = app.buttons["dashboard-manager-lucy-web"]
    XCTAssertTrue(freddai.waitForExistence(timeout: 10)); XCTAssertTrue(lucy.waitForExistence(timeout: 10))
    XCTAssertEqual(freddai.label, "Manager")
    // The attention dot is decorative; the button's value carries the same information.
    XCTAssertTrue(((freddai.value as? String) ?? "").contains("need"), "expected attention value; got \(String(describing: freddai.value))")
    XCTAssertTrue((lucy.value as? String ?? "").isEmpty, "Lucy Web has no manager: no attention value")
    // The project cards sit below the office and Master Chief: scroll until the Manager buttons are on screen, then shoot.
    var swipes = 0
    while !(freddai.isHittable && lucy.isHittable) && swipes < 8 { app.swipeUp(velocity: .slow); swipes += 1 }
    sleep(1); save("dash-cards")

    freddai.tap()
    XCTAssertTrue(element(app, labelPrefix: "Freddai manager: open Needs you").waitForExistence(timeout: 15), "manager chat did not open")
    sleep(2); save("dash-manager")
    // Back returns to the dashboard, not the project list.
    let back = app.buttons["Back"].exists ? app.buttons["Back"] : app.navigationBars.buttons.firstMatch
    XCTAssertTrue(back.waitForExistence(timeout: 5)); back.tap()
    XCTAssertTrue(app.buttons["dashboard-manager-lucy-web"].waitForExistence(timeout: 10), "Back did not return to the dashboard")

    app.buttons["dashboard-manager-lucy-web"].tap()
    XCTAssertTrue(element(app, labelContains: "This is Lucy Web").waitForExistence(timeout: 15), "first-run state did not open")
    sleep(2); save("dash-firstrun")
  }

  /// Owner's report (iPhone, relay): the briefcase showed the project's thread list first, then the first run whose pills vanished,
  /// and swiping the sheet down left a frozen dashboard. Build the fixture with VITE_COMPANION_FIXTURE_LATENCY=300-1500 to get relay timing.
  /// Files: <prefix>-swipe-open (first frame after the tap), -swipe-firstrun (after 6 s), -swipe-dashboard (after the swipe), -swipe-again.
  @MainActor
  func testDashboardManagerSwipeDown() throws {
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.terminate()
    openDashboard(app)
    let lucy = app.buttons["dashboard-manager-lucy-web"]
    XCTAssertTrue(lucy.waitForExistence(timeout: 10))
    var swipes = 0
    while !lucy.isHittable && swipes < 8 { app.swipeUp(velocity: .slow); swipes += 1 }
    lucy.tap()
    // No thread-list flash: the project sheet's "Threads | Manager" switch must never show on the way to the manager.
    let tabs = element(app, label: "Project sections"), firstRun = element(app, labelContains: "This is Lucy Web")
    var sawThreadList = false, shot = false
    let deadline = Date().addingTimeInterval(4)
    while Date() < deadline && !firstRun.exists {
      if tabs.exists { sawThreadList = true; if !shot { save("swipe-open"); shot = true } }
      usleep(100_000)
    }
    XCTAssertFalse(sawThreadList, "the project's thread list flashed before the manager opened")
    XCTAssertTrue(firstRun.waitForExistence(timeout: 10), "first-run state did not open")
    // The starter pills stay while the user reads (6 s covers a full commander + summaries poll cycle).
    let pill = element(app, label: "Give me a status of this project")
    for _ in 0..<6 { XCTAssertTrue(pill.exists, "the starter pills disappeared without a send"); sleep(1) }
    save("swipe-firstrun")
    // Swipe the sheet down by its grabber area, like the owner.
    let window = app.windows.firstMatch
    window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.14)).press(forDuration: 0.05, thenDragTo: window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.98)))
    XCTAssertTrue(firstRun.waitForNonExistence(timeout: 5), "the sheet did not close")
    sleep(2); save("swipe-dashboard")
    // The dashboard must respond: the same Manager button opens the first run again.
    XCTAssertTrue(lucy.waitForExistence(timeout: 5))
    swipes = 0
    while !lucy.isHittable && swipes < 8 { app.swipeUp(velocity: .slow); swipes += 1 }
    lucy.tap()
    XCTAssertTrue(firstRun.waitForExistence(timeout: 10), "dashboard did not respond after the swipe-down")
    sleep(1); save("swipe-again")
  }

  @MainActor
  func testManagerChatFlow() throws {
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.terminate()
    openManagerTab(app, project: "freddai")
    XCTAssertTrue(element(app, label: "Open chat").waitForExistence(timeout: 10))
    XCTAssertTrue(element(app, labelContains: "2 need you").waitForExistence(timeout: 10))
    sleep(1); save("entry")

    element(app, label: "Open chat").tap()
    let avatar = element(app, labelPrefix: "Freddai manager: open Needs you")
    XCTAssertTrue(avatar.waitForExistence(timeout: 15))
    sleep(2); save("chat")

    avatar.tap()
    let needsTab = element(app, labelPrefix: "Needs you")
    XCTAssertTrue(needsTab.waitForExistence(timeout: 10))
    sleep(2); save("needs")

    let board = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Board")).firstMatch
    XCTAssertTrue(board.waitForExistence(timeout: 5)); board.tap()
    sleep(2); save("board")

    let activity = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Activity")).firstMatch
    XCTAssertTrue(activity.waitForExistence(timeout: 5)); activity.tap()
    sleep(2); save("activity")
  }

  @MainActor
  func testFirstRunWithoutManager() throws {
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.terminate()
    openManagerTab(app, project: "lucy-web")
    XCTAssertTrue(element(app, labelContains: "Not started yet").waitForExistence(timeout: 10))
    element(app, label: "Open chat").tap()
    XCTAssertTrue(element(app, labelContains: "This is Lucy Web").waitForExistence(timeout: 15))
    sleep(2); save("firstrun")
  }
}
