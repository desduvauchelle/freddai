import XCTest
import UIKit

/// Runs against the separately installed offline fixture app. Never use this against a paired device.
final class CompanionLayoutUITests: XCTestCase {
  @MainActor
  func testThreadSheetDismissesToDashboard() throws {
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.launch()
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15)); menu.tap()
    let dashboard = app.buttons["companion-dashboard"]
    XCTAssertTrue(dashboard.waitForExistence(timeout: 5)); dashboard.tap()
    let scroll = app.scrollViews["dashboard-scroll"]
    XCTAssertTrue(scroll.waitForExistence(timeout: 5))
    let thread = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")).firstMatch
    XCTAssertTrue(thread.waitForExistence(timeout: 5))
    if !thread.isHittable { scroll.swipeUp() }
    for _ in 0..<2 {
      thread.tap()
      let navigation = app.navigationBars.firstMatch
      XCTAssertTrue(navigation.waitForExistence(timeout: 5))
      XCTAssertFalse(app.buttons["Close thread"].exists)
      XCTAssertFalse(app.buttons["Close thread and return to dashboard"].exists)
      let top = navigation.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0))
      top.press(forDuration: 0.1, thenDragTo: top.withOffset(CGVector(dx: 0, dy: app.frame.height * 0.7)))
      XCTAssertTrue(scroll.waitForExistence(timeout: 5))
      XCTAssertTrue(thread.waitForExistence(timeout: 5))
    }
  }

  @MainActor
  private func selectThreadView(_ title: String, app: XCUIApplication) {
    app.buttons["Filter threads"].tap()
    let choice = app.buttons[title]
    XCTAssertTrue(choice.waitForExistence(timeout: 3))
    choice.tap()
  }

  /// Active filters show as chips under the search row; tapping a chip clears only that filter.
  @MainActor
  func testDrawerFilterChipsAppearAndClearIndividually() throws {
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    XCUIDevice.shared.orientation = .portrait
    app.launch()
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15))
    let list = app.collectionViews["thread-drawer-list"]
    if !list.waitForExistence(timeout: 2) { menu.tap() }
    XCTAssertTrue(list.waitForExistence(timeout: 5))
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    let projectChip = app.buttons["drawer-filter-chip-project"], statusChip = app.buttons["drawer-filter-chip-status"]
    XCTAssertFalse(projectChip.exists || statusChip.exists)
    func pick(_ title: String) {
      app.buttons["Filter threads"].tap()
      let choice = app.buttons[title].firstMatch
      XCTAssertTrue(choice.waitForExistence(timeout: 3), "Filter menu has no \(title)")
      choice.tap()
    }
    pick("Freddai")
    pick("Done")
    XCTAssertTrue(projectChip.waitForExistence(timeout: 5))
    XCTAssertTrue(statusChip.waitForExistence(timeout: 5))
    XCTAssertGreaterThanOrEqual(projectChip.frame.height, 32)
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = ProcessInfo.processInfo.environment["FREDDAI_SCREENSHOT_DIR"] ?? root.appendingPathComponent("output/screenshots").path
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let shot = XCUIScreen.main.screenshot()
    let attachment = XCTAttachment(screenshot: shot)
    attachment.name = "drawer-filter-chips-light"; attachment.lifetime = .keepAlways; add(attachment)
    try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir + "/drawer-filter-chips-light.png"))
    projectChip.tap()
    XCTAssertTrue(NSPredicate(format: "exists == false").evaluate(with: projectChip) || projectChip.waitForNonExistence(timeout: 5))
    XCTAssertTrue(statusChip.exists)
    statusChip.tap()
    XCTAssertTrue(statusChip.waitForNonExistence(timeout: 5))
  }

  @MainActor
  func testDashboardUsesNativeCardsAndProjectAgentSelection() throws {
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    XCUIDevice.shared.orientation = .portrait
    app.launch()
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15))
    menu.tap()
    let dashboard = app.buttons["companion-dashboard"]
    XCTAssertTrue(dashboard.waitForExistence(timeout: 5)); dashboard.tap()
    let expand = app.buttons["Expand office"]
    XCTAssertTrue(expand.waitForExistence(timeout: 5)); expand.tap()
    let close = app.buttons["Close office"]
    XCTAssertTrue(close.waitForExistence(timeout: 5)); close.tap()
    let agent = app.buttons["dashboard-agent"]
    XCTAssertTrue(agent.waitForExistence(timeout: 5))
    let scroll = app.scrollViews["dashboard-scroll"]
    XCTAssertTrue(scroll.exists)
    XCTAssertTrue(app.staticTexts["Daily summaries"].exists)
    XCTAssertTrue(app.staticTexts["dashboard-summary-body"].exists)
    if !agent.isHittable { scroll.swipeUp() }
    XCTAssertTrue(agent.isHittable)
    let create = app.buttons["dashboard-new-freddai"]
    XCTAssertTrue(create.exists)
    if !create.isHittable { scroll.swipeUp() }
    XCTAssertLessThanOrEqual(create.frame.width, 48)
    let microphone = app.buttons["dashboard-mic-freddai"]
    XCTAssertEqual(create.frame.midY, microphone.frame.midY, accuracy: 2)
    XCTAssertGreaterThan(microphone.frame.minX, create.frame.minX)
    if UIDevice.current.userInterfaceIdiom == .pad {
      let second = app.buttons["dashboard-new-lucy-web"]
      XCTAssertTrue(second.exists)
      XCTAssertGreaterThan(second.frame.minX, create.frame.minX)
      XCTAssertEqual(second.frame.minY, create.frame.minY, accuracy: 5)
    }
    // A native accessibility identifier proves these are UIKit controls, not the web fallback.
    XCTAssertTrue(app.buttons["dashboard-mic-freddai"].exists)
    if UIDevice.current.userInterfaceIdiom != .pad {
      let beforeScroll = agent.frame.minY
      scroll.swipeUp()
      XCTAssertLessThan(agent.frame.minY, beforeScroll)
      scroll.swipeDown()
    }
    if !agent.isHittable { scroll.swipeUp() }
    agent.tap()
    let codex = app.buttons["Codex · Work"]
    XCTAssertTrue(codex.waitForExistence(timeout: 5)); codex.tap()
    XCTAssertTrue(agent.waitForExistence(timeout: 5))
    let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    shot.name = "Native dashboard cards"; shot.lifetime = .keepAlways; add(shot)
    create.tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 5))
    XCTAssertTrue(app.buttons["Coding agent: Codex · Work"].waitForExistence(timeout: 5))
  }

  /// Scout: reachable from the native dashboard, five tabs, tab content, Approve, and back. Screenshots go to
  /// FREDDAI_SCOUT_SHOT_DIR (default /tmp/scout-shots). Run alone on any simulator:
  /// FREDDAI_SKIP_FIXTURE_BUILD=1 XCODEBUILD_EXTRA="-only-testing:CompanionLayoutUITests/CompanionLayoutUITests/testScoutReachableFromDashboardWithFiveTabs" bash scripts/test-ios-layout.sh --ui
  @MainActor
  func testScoutReachableFromDashboardWithFiveTabs() throws {
    XCUIDevice.shared.orientation = .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.launch()
    let dir = ProcessInfo.processInfo.environment["FREDDAI_SCOUT_SHOT_DIR"] ?? "/tmp/scout-shots"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    func shoot(_ name: String) {
      let png = XCUIScreen.main.screenshot()
      let shot = XCTAttachment(screenshot: png); shot.name = name; shot.lifetime = .keepAlways; add(shot)
      try? png.pngRepresentation.write(to: URL(fileURLWithPath: dir + "/" + name + ".png"))
    }
    func contains(_ text: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch }
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 20)); menu.tap()
    let dashboardTile = app.buttons["companion-dashboard"]
    XCTAssertTrue(dashboardTile.waitForExistence(timeout: 5)); dashboardTile.tap()
    let scroll = app.scrollViews["dashboard-scroll"]
    XCTAssertTrue(scroll.waitForExistence(timeout: 10))
    shoot("sim-01-dashboard")
    let scout = app.buttons["Scout"]
    XCTAssertTrue(scout.waitForExistence(timeout: 10), "Dashboard has no Scout button")
    for _ in 0..<6 where !scout.isHittable { scroll.swipeUp() }
    XCTAssertTrue(scout.isHittable, "Scout button is not hittable")
    shoot("sim-02-dashboard-scout-button")
    scout.tap()

    let tabNames = ["Inflow", "Feed", "Overview", "Buckets", "Sources"]
    let inflowTab = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND (elementType == %d OR elementType == %d)", "Inflow", XCUIElement.ElementType.button.rawValue, XCUIElement.ElementType.tab.rawValue)).firstMatch
    XCTAssertTrue(inflowTab.waitForExistence(timeout: 15), "Scout screen did not appear")
    func tab(_ name: String) -> XCUIElement {
      app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND (elementType == %d OR elementType == %d)", name, XCUIElement.ElementType.button.rawValue, XCUIElement.ElementType.tab.rawValue)).firstMatch
    }
    for name in tabNames {
      let t = tab(name)
      XCTAssertTrue(t.exists, "Tab \(name) missing")
      XCTAssertGreaterThanOrEqual(t.frame.minX, 0, "Tab \(name) clipped on the left")
      XCTAssertLessThanOrEqual(t.frame.maxX, app.frame.width, "Tab \(name) clipped on the right")
      XCTAssertGreaterThan(t.frame.minY, 40, "Tab \(name) sits under the status bar")
    }
    let approve = app.buttons.matching(NSPredicate(format: "label == %@", "Approve"))
    XCTAssertTrue(app.buttons["Check mail"].waitForExistence(timeout: 10), "Inflow has no Check mail")
    XCTAssertTrue(approve.firstMatch.waitForExistence(timeout: 10), "Inflow has no Approve button")
    shoot("sim-03-inflow")

    tab("Feed").tap()
    let feedEntry = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Open email from")).firstMatch
    XCTAssertTrue(feedEntry.waitForExistence(timeout: 10), "Feed has no entries")
    shoot("sim-04-feed")

    tab("Overview").tap()
    // Workspace headings are <h2> (a heading-trait static text); the "Focus" lane is an <h3> under it.
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", "Focus")).firstMatch.waitForExistence(timeout: 10), "Overview shows no workspace lanes")
    let heading = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH[c] %@", "Work")).firstMatch
    XCTAssertTrue(heading.exists, "Overview shows no workspace heading")
    shoot("sim-05-overview")

    tab("Buckets").tap()
    XCTAssertTrue(app.buttons["New bucket"].waitForExistence(timeout: 10), "Buckets has no New bucket")
    shoot("sim-06-buckets")

    tab("Sources").tap()
    XCTAssertTrue(contains("Add a mail account in Freddai on your Mac").waitForExistence(timeout: 10), "Sources has no Mac-only note")
    shoot("sim-07-sources")

    tab("Inflow").tap()
    XCTAssertTrue(approve.firstMatch.waitForExistence(timeout: 10))
    let before = approve.count
    approve.firstMatch.tap()
    let deadline = Date().addingTimeInterval(10)
    while approve.count >= before && Date() < deadline { usleep(250_000) }
    XCTAssertEqual(approve.count, before - 1, "Approving one proposal must remove exactly one Approve button")
    shoot("sim-08-inflow-after-approve")

    // A proposal that sends mail: "Review & send" opens the sheet with the outgoing message, then "Approve & send".
    let review = app.buttons["Review & send"].firstMatch
    XCTAssertTrue(review.waitForExistence(timeout: 10), "A send proposal must offer Review & send, not a one-tap approve")
    for _ in 0..<6 where !review.isHittable { app.swipeUp() }
    XCTAssertTrue(review.isHittable, "Review & send is not hittable")
    review.tap()
    XCTAssertTrue(contains("dana@northfield.example").waitForExistence(timeout: 10), "The review sheet does not show the recipient")
    XCTAssertTrue(contains("Re: Demo agenda for Thursday?").exists, "The review sheet does not show the subject")
    let approveSend = app.buttons["Approve & send"].firstMatch
    XCTAssertTrue(approveSend.waitForExistence(timeout: 5), "The review sheet has no Approve & send button")
    for _ in 0..<4 where !approveSend.isHittable { app.swipeUp() }
    XCTAssertTrue(approveSend.isHittable, "Approve & send is not hittable (hidden under the bottom edge?)")
    XCTAssertLessThanOrEqual(approveSend.frame.maxY, app.frame.height - 20, "Approve & send sits under the bottom safe area")
    shoot("sim-09-send-review")
    // Close the sheet without sending: the simulator proof must not depend on the fixture state after this point.
    let close = app.buttons["Close"].firstMatch
    if close.exists { close.tap() } else { app.swipeDown() }

    let back = app.buttons["Back"]
    XCTAssertTrue(back.waitForExistence(timeout: 5)); back.tap()
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "Dashboard did not return after Back")
    XCTAssertTrue(app.buttons["Scout"].waitForExistence(timeout: 5))
  }

  /// Master Chief: first in the drawer with the mascot, opens its screen (translucent header, tabs, approval above the composer).
  /// Saves light and dark screenshots to output/screenshots/ at the repo root.
  @MainActor
  func testCommanderOpensFromDrawerAndDashboard() throws {
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    XCUIDevice.shared.orientation = .portrait
    app.launch()
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15))
    let isPad = UIDevice.current.userInterfaceIdiom == .pad
    let list = app.collectionViews["thread-drawer-list"]
    if !list.waitForExistence(timeout: 2) { menu.tap() }
    XCTAssertTrue(list.waitForExistence(timeout: 5))
    let toggle = app.buttons["Filter threads"]
    XCTAssertTrue(toggle.waitForExistence(timeout: 5))
    selectThreadView("Projects", app: app)
    // Commander is a tile in the header's navigation row, beside Dashboard, and no longer a list group.
    let header = app.buttons["drawer-commander"]
    XCTAssertTrue(header.waitForExistence(timeout: 5))
    let dashboardTile = app.buttons["companion-dashboard"]
    XCTAssertTrue(dashboardTile.exists)
    XCTAssertEqual(header.frame.midY, dashboardTile.frame.midY, accuracy: 2)
    XCTAssertLessThan(dashboardTile.frame.maxX, header.frame.minX + 1)
    XCTAssertFalse(list.cells["project-header-commander"].exists)
    XCTAssertTrue(app.buttons["companion-add-project"].exists && app.buttons["companion-settings"].exists)
    XCTAssertFalse(app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "drawer-filter-chip-")).firstMatch.exists)
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = ProcessInfo.processInfo.environment["FREDDAI_SCREENSHOT_DIR"] ?? root.appendingPathComponent("output/screenshots").path
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    func shoot(_ name: String) {
      let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
      shot.name = name; shot.lifetime = .keepAlways; add(shot)
      try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir + "/" + name + ".png"))
    }
    for dark in [false, true] {
      if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = dark ? .dark : .light }
      let mode = dark ? "dark" : "light"
      shoot("commander-drawer-\(mode)")
      // Selecting it opens the Commander screen instead of collapsing the group.
      header.tap()
      // Compact floating header: avatar on the same row as the native menu button, no tab bar and no pinned approval card.
      let avatar = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "open To-dos, Notes")).firstMatch
      XCTAssertTrue(avatar.waitForExistence(timeout: 10), "Commander avatar did not appear")
      XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Master Chief")).firstMatch.exists)
      XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@ AND elementType == %d", "Waiting", XCUIElement.ElementType.tab.rawValue)).firstMatch.exists, "Tab bar must be gone")
      XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Start a task in Lucy Web")).firstMatch.exists, "Approval card must not be pinned above the composer")
      if !isPad {
        // Avatar centred on the menu row (not stacked below it); the header takes at most ~15% of the screen.
        XCTAssertLessThan(abs(avatar.frame.midY - menu.frame.midY), 20, "Avatar must sit on the same row as the hamburger")
        XCTAssertLessThan(avatar.frame.maxY, app.frame.height * 0.15, "Header avatar must stay within the top 15% of the screen")
      }
      shoot("commander-chat-\(mode)")
      if !isPad {
        // Keyboard open: the avatar must stay on the hamburger's row (it is anchored to the top edge, not to the resized layout).
        let before = (avatar.frame.midY, menu.frame.midY)
        app.textViews.firstMatch.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "Software keyboard must be visible (disable Connect Hardware Keyboard)")
        sleep(1)
        print("FRAMES commander closed avatarMidY=\(before.0) menuMidY=\(before.1) open avatarMidY=\(avatar.frame.midY) menuMidY=\(menu.frame.midY)")
        XCTAssertLessThan(abs(avatar.frame.midY - menu.frame.midY), 12, "Avatar must stay on the hamburger row with the keyboard open")
        XCTAssertLessThan(abs(avatar.frame.midY - before.0), 4, "Avatar must not move when the keyboard opens")
        shoot("commander-keyboard-\(mode)")
        app.typeText("\n")
        if app.keyboards.count > 0 { app.swipeDown() }
      }
      avatar.tap()
      sleep(1)
      XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Expand sheet")).firstMatch.waitForExistence(timeout: 5), "Commander sheet did not open")
      XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Start a task in Lucy Web")).firstMatch.waitForExistence(timeout: 5), "Pending approval belongs in the Waiting tab of the sheet")
      shoot("commander-sheet-\(mode)")
      app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Expand sheet")).firstMatch.tap()
      sleep(1)
      shoot("commander-sheet-large-\(mode)")
      let todos = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@ AND (elementType == %d OR elementType == %d)", "To-dos", XCUIElement.ElementType.button.rawValue, XCUIElement.ElementType.tab.rawValue)).firstMatch
      if todos.exists { todos.tap(); XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "Review the dark mode pricing page")).firstMatch.waitForExistence(timeout: 5)) }
      shoot("commander-sheet-todos-\(mode)")
      // Tapping the dimmed chat above the sheet closes it.
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2)).tap()
      sleep(1)
      XCTAssertFalse(app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Expand sheet")).firstMatch.exists, "Sheet should close from the backdrop")
      // Back to the drawer for the next appearance (a sidebar on wide layouts, an overlay otherwise).
      if !(list.exists && list.isHittable) { menu.tap() }
      XCTAssertTrue(list.waitForExistence(timeout: 5))
    }
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
  }

  /// Regular threads share the translucent floating header: avatar + title pill on the menu row, transcript scrolling behind it.
  @MainActor
  func testRegularThreadUsesFloatingHeader() throws {
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    XCUIDevice.shared.orientation = .portrait
    app.launch()
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15))
    let list = app.collectionViews["thread-drawer-list"]
    if !list.waitForExistence(timeout: 2) { menu.tap() }
    XCTAssertTrue(list.waitForExistence(timeout: 5))
    let toggle = app.buttons["Filter threads"]
    XCTAssertTrue(toggle.waitForExistence(timeout: 5))
    selectThreadView("Recent", app: app)
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = ProcessInfo.processInfo.environment["FREDDAI_SCREENSHOT_DIR"] ?? root.appendingPathComponent("output/screenshots").path
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    func shoot(_ name: String) {
      let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
      shot.name = name; shot.lifetime = .keepAlways; add(shot)
      try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir + "/" + name + ".png"))
    }
    // Pick the first Recent row that is not Commander's.
    var opened = false
    for index in 0..<4 where !opened {
      let row = list.cells.element(boundBy: index)
      guard row.waitForExistence(timeout: 3), !row.label.contains("Commander") else { continue }
      row.tap(); opened = true
    }
    XCTAssertTrue(opened)
    let header = app.descendants(matching: .any).matching(NSPredicate(format: "label ENDSWITH %@", " header")).firstMatch
    XCTAssertTrue(header.waitForExistence(timeout: 10), "Regular thread must show the floating header")
    let isPad = UIDevice.current.userInterfaceIdiom == .pad
    let before = header.frame
    if !isPad { XCTAssertLessThan(header.frame.maxY, app.frame.height * 0.18, "Header must stay within the top 18% of the screen") }
    for dark in [false, true] {
      if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = dark ? .dark : .light }
      let mode = dark ? "dark" : "light"
      sleep(1)
      shoot("thread-header-\(mode)")
      if !isPad && !dark {
        // Queue a follow-up (replies are stalled in the fixture) so the queued-message strip shows, then open the SOFTWARE keyboard.
        let field = app.textViews.firstMatch
        field.tap()
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "Software keyboard must be visible (disable Connect Hardware Keyboard)")
        field.typeText("Queued follow-up while the keyboard is open")
        app.buttons["Send"].tap()
        XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "queued on this device")).firstMatch.waitForExistence(timeout: 10), "Queued-message strip must be shown")
        if !app.keyboards.firstMatch.exists { field.tap() }
        XCTAssertTrue(app.keyboards.firstMatch.waitForExistence(timeout: 5), "Software keyboard must be visible")
        sleep(1)
        let strip = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "queued on this device")).firstMatch
        print("FRAMES thread keyboard=\(app.keyboards.firstMatch.frame) header closed=\(before) open=\(header.frame) menuMidY=\(menu.frame.midY) strip=\(strip.frame)")
        XCTAssertEqual(header.frame.minY, before.minY, accuracy: 1, "Header must not move when the keyboard opens")
        XCTAssertEqual(header.frame.height, before.height, accuracy: 1)
        XCTAssertLessThan(abs(header.frame.midY - before.midY), 4)
        XCTAssertGreaterThanOrEqual(strip.frame.minY, header.frame.maxY - 1, "Queued strip must start below the header")
        shoot("thread-header-keyboard-\(mode)")
        if app.keyboards.count > 0 { app.swipeDown() }
      }
      // Scroll the transcript up a little so earlier text sits behind the blurred header.
      app.webViews.firstMatch.swipeDown(velocity: .slow)
      sleep(1)
      shoot("thread-header-scrolled-\(mode)")
      app.webViews.firstMatch.swipeUp(velocity: .fast)
    }
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
  }

  @MainActor
  func testCommanderClusterOnNativeDashboard() throws {
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    XCUIDevice.shared.orientation = .portrait
    app.launch()
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15))
    menu.tap()
    let dashboard = app.buttons["companion-dashboard"]
    XCTAssertTrue(dashboard.waitForExistence(timeout: 5)); dashboard.tap()
    let avatar = app.buttons["dashboard-commander-avatar"]
    XCTAssertTrue(avatar.waitForExistence(timeout: 10))
    let mic = app.buttons["dashboard-commander-mic"], plus = app.buttons["dashboard-commander-plus"]
    XCTAssertTrue(mic.exists && plus.exists)
    // Mic overlaps the avatar's bottom-left, plus its bottom-right; both are at least 44pt.
    XCTAssertLessThan(mic.frame.midX, avatar.frame.midX)
    XCTAssertGreaterThan(plus.frame.midX, avatar.frame.midX)
    XCTAssertGreaterThanOrEqual(mic.frame.width, 44); XCTAssertGreaterThanOrEqual(plus.frame.height, 44)
    XCTAssertGreaterThan(mic.frame.midY, avatar.frame.midY)
    XCTAssertLessThan(mic.frame.minY, avatar.frame.maxY)
    XCTAssertTrue(app.buttons["dashboard-commander-pill"].exists)
    avatar.tap()
    // The Commander chat opens with its floating header; the sheet (not a tab bar) holds To-dos, Notes and Waiting.
    XCTAssertTrue(app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", "open To-dos, Notes")).firstMatch.waitForExistence(timeout: 10))
  }

  @MainActor
  func testProjectDragReordersEntireGroups() throws {
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    XCUIDevice.shared.orientation = .portrait
    app.launch()
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15))
    let list = app.collectionViews["thread-drawer-list"]
    if !list.waitForExistence(timeout: 2) { menu.tap() }
    XCTAssertTrue(list.waitForExistence(timeout: 5))
    let toggle = app.buttons["Filter threads"]
    if !toggle.waitForExistence(timeout: 2) { menu.tap() }
    XCTAssertTrue(toggle.waitForExistence(timeout: 5))
    selectThreadView("Projects", app: app)
    let first = list.cells["project-header-freddai"]
    let second = list.cells["project-header-lucy-web"]
    XCTAssertTrue(first.waitForExistence(timeout: 5))
    // Collapse the first group so both targets are visible on a phone.
    first.tap()
    XCTAssertTrue(second.waitForExistence(timeout: 5))
    let start = second.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.5))
    let end = first.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.2))
    start.press(forDuration: 0.8, thenDragTo: end)
    let reordered = NSPredicate { _, _ in second.frame.minY < first.frame.minY }
    expectation(for: reordered, evaluatedWith: nil)
    waitForExpectations(timeout: 5)
    // A model refresh must retain both the saved order and each group's content.
    sleep(3)
    XCTAssertLessThan(second.frame.minY, first.frame.minY)
    XCTAssertTrue(list.cells["project-header-freddai"].exists)
  }

  @MainActor
  func testDrawerProjectsRecentToggle() throws {
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    XCUIDevice.shared.orientation = .portrait
    app.launch()
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15))
    let isPad = UIDevice.current.userInterfaceIdiom == .pad
    // The persistent sidebar is landscape-only (CompanionLayout.showsSidebar); portrait iPad uses the overlay drawer too.
    menu.tap()
    let list = app.collectionViews["thread-drawer-list"]
    XCTAssertTrue(list.waitForExistence(timeout: 5))
    let toggle = app.buttons["Filter threads"]
    XCTAssertTrue(toggle.waitForExistence(timeout: 5))
    // The choice persists across launches (JS-owned preference), so start from a known mode.
    selectThreadView("Projects", app: app)
    XCTAssertTrue((toggle.value as? String)?.hasPrefix("Projects") == true)
    func shoot(_ name: String) {
      let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
      shot.name = name
      shot.lifetime = .keepAlways
      add(shot)
      if let dir = ProcessInfo.processInfo.environment["FREDDAI_SCREENSHOT_DIR"] ?? Optional("/tmp/freddai-drawer") {
        try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
        try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: dir + "/" + name + ".png"))
      }
    }
    let sectionTitle = list.staticTexts["Recent"]
    func scrollTo(_ element: XCUIElement) {
      var tries = 0
      while !(element.exists && element.isHittable) && tries < 12 { list.swipeUp(); tries += 1 }
    }
    for dark in [false, true] {
      if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = dark ? .dark : .light }
      let mode = dark ? "dark" : "light"
      selectThreadView("Projects", app: app)
      XCTAssertTrue((toggle.value as? String)?.hasPrefix("Projects") == true)
      shoot("drawer-projects-\(mode)")
      // Always-visible Recent section at the bottom of the Projects view: 5 rows, +10, then Show less.
      scrollTo(sectionTitle)
      XCTAssertTrue(sectionTitle.exists)
      let sectionMore = list.cells["Show more"]
      scrollTo(sectionMore)
      XCTAssertTrue(sectionMore.exists)
      list.swipeUp()
      shoot("drawer-projects-bottom-recent-section-\(mode)")
      sectionMore.tap()
      scrollTo(list.cells["Show less"])
      XCTAssertTrue(list.cells["Show less"].exists)
      shoot("drawer-projects-bottom-recent-section-expanded-\(mode)")
      list.cells["Show less"].tap()
      XCTAssertTrue(list.cells["Show more"].waitForExistence(timeout: 3))
      // Recent view: 25 rows, Show more, Show less.
      selectThreadView("Recent", app: app)
      XCTAssertTrue((toggle.value as? String)?.hasPrefix("Recent") == true)
      XCTAssertFalse(list.staticTexts["Recent"].exists)
      shoot("drawer-recent-\(mode)")
      list.swipeUp()
      shoot("drawer-recent-scrolled-\(mode)")
      let more = list.cells["Show more"]
      scrollTo(more)
      if more.exists { more.tap(); shoot("drawer-recent-more-\(mode)"); let less = list.cells["Show less"]; scrollTo(less); XCTAssertTrue(less.waitForExistence(timeout: 3)); less.tap(); XCTAssertTrue(list.cells["Show more"].waitForExistence(timeout: 3)) }
    }
    // Opening a Recent row opens the thread like the project view does.
    selectThreadView("Recent", app: app)
    let first = list.cells.element(boundBy: 0)
    XCTAssertTrue(first.waitForExistence(timeout: 3))
    first.tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 5))
    // Leave the persisted view on Projects so other tests start from the default.
    menu.tap()
    XCTAssertTrue(toggle.waitForExistence(timeout: 5))
    selectThreadView("Projects", app: app)
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
  }

  @MainActor
  func testSharedCompanionAcrossRotationAndSidebarSelection() throws {
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    XCUIDevice.shared.orientation = .landscapeLeft
    app.launch()
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15))
    let list = app.collectionViews["thread-drawer-list"]
    let isPad = UIDevice.current.userInterfaceIdiom == .pad
    if !isPad { menu.tap() }
    XCTAssertTrue(list.waitForExistence(timeout: 5))
    let row = list.cells.matching(NSPredicate(format: "label BEGINSWITH %@", "Native drawer for thread list")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 5))
    row.tap()
    let composer = app.textViews.firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    if isPad {
      XCTAssertTrue(list.isHittable)
      XCTAssertLessThanOrEqual(list.frame.maxX, composer.frame.minX)
      let shot = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
      shot.name = "iPad landscape shared companion"
      shot.lifetime = .keepAlways
      add(shot)
    } else {
      XCTAssertFalse(list.exists && list.isHittable)
    }
    composer.tap()
    composer.typeText("Draft survives rotation")
    XCUIDevice.shared.orientation = .portrait
    XCTAssertTrue(composer.waitForExistence(timeout: 5))
    XCTAssertEqual(composer.value as? String, "Draft survives rotation")
    XCTAssertFalse(list.exists && list.isHittable)
    let portrait = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    portrait.name = isPad ? "iPad portrait shared composer" : "iPhone shared composer"
    portrait.lifetime = .keepAlways
    add(portrait)
    XCUIDevice.shared.orientation = .landscapeLeft
    if isPad {
      XCTAssertTrue(list.waitForExistence(timeout: 5))
      XCTAssertTrue(list.isHittable)
      XCTAssertEqual(composer.value as? String, "Draft survives rotation")
      menu.tap()
      XCTAssertFalse(list.exists && list.isHittable)
      menu.tap()
      XCTAssertTrue(list.isHittable)
      // Exercise the shared native picker popover on iPad; dismiss without making changes.
      app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Model:")).firstMatch.tap()
      XCTAssertTrue(app.buttons["Agent default"].waitForExistence(timeout: 5))
      let picker = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
      picker.name = "iPad native model popover"
      picker.lifetime = .keepAlways
      add(picker)
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.15)).tap()
      XCTAssertFalse(app.buttons["Agent default"].exists)
      app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Model:")).firstMatch.tap()
      XCTAssertTrue(app.buttons["Agent default"].waitForExistence(timeout: 5))
      app.buttons["Agent default"].tap()
      // The shared model flow follows selection with the effort picker.
      XCTAssertTrue(app.buttons["Agent default"].waitForExistence(timeout: 5))
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.95, dy: 0.15)).tap()
      XCTAssertFalse(app.buttons["Agent default"].exists)
      XCTAssertEqual(composer.value as? String, "Draft survives rotation")
      XCTAssertTrue(list.isHittable)
    }
  }

  /// Boards: dashboard button -> hub -> ok board (sandboxed freddai-board frame) -> failed board -> thread link opens the conversation.
  @MainActor
  func testBoardsHubBoardAndThreadLink() throws {
    XCUIDevice.shared.orientation = .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.launch()
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = ProcessInfo.processInfo.environment["FREDDAI_BOARDS_SCREENSHOT_DIR"] ?? root.appendingPathComponent("output/pages-verification/ios-sim").path
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    func shoot(_ name: String) {
      let shot = XCUIScreen.main.screenshot()
      let attachment = XCTAttachment(screenshot: shot)
      attachment.name = name; attachment.lifetime = .keepAlways; add(attachment)
      try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir + "/" + name + ".png"))
    }
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15)); menu.tap()
    let dashboard = app.buttons["companion-dashboard"]
    XCTAssertTrue(dashboard.waitForExistence(timeout: 5)); dashboard.tap()
    // Boards live in the dashboard by scope (no standalone Boards button): global chip under the office, the workspace's board under its heading, the project's boards in its card footer.
    func chip(_ id: String) -> XCUIElement { app.buttons["dashboard-board-" + id] }
    let globalChip = chip("fx-board-global")
    XCTAssertTrue(globalChip.waitForExistence(timeout: 15), "Dashboard has no global board chip")
    XCTAssertFalse(app.buttons["Boards"].exists, "The standalone Boards button is still on the dashboard")
    XCTAssertTrue(globalChip.label.contains("Weekly overview"), "Global chip label: \(globalChip.label)")
    let workspaceChip = chip("fx-board-workspace")
    XCTAssertTrue(workspaceChip.waitForExistence(timeout: 5), "Dashboard has no workspace board chip")
    XCTAssertTrue(workspaceChip.label.contains("Work pipeline") && workspaceChip.label.contains("Refresh failed"), "Workspace chip label: \(workspaceChip.label)")
    let projectChip = chip("fx-board-project")
    XCTAssertTrue(projectChip.waitForExistence(timeout: 5), "Dashboard has no project board link in the project card")
    XCTAssertTrue(projectChip.label.contains("Freddai status"), "Project link label: \(projectChip.label)")
    let allBoards = app.buttons["dashboard-boards-all"]
    XCTAssertTrue(allBoards.waitForExistence(timeout: 5), "Dashboard has no All boards entry")
    XCTAssertGreaterThanOrEqual(globalChip.frame.height, 44, "Global chip is below the 44pt tap target")
    // Order on screen: global chip above the workspace chip above that workspace's project footer link.
    XCTAssertLessThan(globalChip.frame.minY, workspaceChip.frame.minY, "Global chip is not above the workspace board")
    XCTAssertLessThan(workspaceChip.frame.minY, projectChip.frame.minY, "Workspace board is not above its project cards")
    // 01: the TOP of the boards area, so the global strip between the office and the project list is on screen (scroll just enough to bring it up).
    for _ in 0..<6 where !globalChip.isHittable { app.swipeDown() }
    // Measured drags instead of flicks, so the strip lands just under the header rather than flying past.
    for _ in 0..<6 where globalChip.frame.minY > 260 {
      let dy = min(globalChip.frame.minY - 200, 420) / app.frame.height
      app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.8 - dy)))
    }
    XCTAssertTrue(globalChip.isHittable, "Global chip is not on screen for the picture")
    shoot("01-dashboard-boards")
    // 01b: a project card with its board links in the footer.
    for _ in 0..<8 where !projectChip.isHittable { app.swipeUp(velocity: .slow) }
    XCTAssertTrue(projectChip.isHittable, "Project board link is not on screen for the picture")
    shoot("01b-dashboard-project-card-footer")
    for _ in 0..<12 where !globalChip.isHittable { app.swipeDown() }

    // Everything below runs in ONE launch: no relaunch between board opens (the sheet crash this once worked around is fixed and covered by testOpeningABoardEightTimesInOneLaunch).
    func closeBoard() {
      let close = app.buttons["Close"]
      XCTAssertTrue(close.waitForExistence(timeout: 5), "Board sheet has no Close button")
      close.tap()
      XCTAssertTrue(globalChip.waitForExistence(timeout: 10), "Closing the board did not return to the dashboard")
    }
    func openChip(_ element: XCUIElement) {
      for _ in 0..<8 where !element.isHittable { app.swipeUp() }
      for _ in 0..<12 where !element.isHittable { app.swipeDown() }
      XCTAssertTrue(element.isHittable, "Board chip \(element.identifier) is not reachable")
      element.tap()
    }
    func webText(_ text: String) -> XCUIElement {
      app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", text)).firstMatch
    }

    // b. OK board, opened from the project card footer: the text exists only inside the sandboxed freddai-board frame.
    openChip(projectChip)
    XCTAssertTrue(webText("Threads running.").waitForExistence(timeout: 20), "The freddai-board frame did not render its HTML")
    XCTAssertTrue(app.staticTexts["Freddai status"].exists, "Header does not show the board title")
    XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ENDSWITH %@", "ago")).firstMatch.exists, "Header shows no age (e.g. 20m ago)")
    XCTAssertFalse(app.staticTexts["Out of date"].exists)
    // No horizontal scrolling: the board content fits the phone width.
    let web = app.webViews.firstMatch
    XCTAssertTrue(web.exists)
    // The board opens as a sheet inset from the screen edges: the web view stays inside the screen.
    XCTAssertGreaterThanOrEqual(web.frame.minX, -1)
    XCTAssertLessThanOrEqual(web.frame.maxX, app.frame.width + 1)
    shoot("02-board-ok")
    closeBoard()

    // c. Failed board, opened from its workspace heading: banner above the content, stale wording.
    openChip(workspaceChip)
    XCTAssertTrue(webText("Deals in flight.").waitForExistence(timeout: 20), "Failed board still shows its last content")
    let banner = app.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", "Refresh failed") ).matching(NSPredicate(format: "label CONTAINS %@", "The agent could not reach the CRM")).firstMatch
    XCTAssertTrue(banner.waitForExistence(timeout: 5), "No failure banner")
    XCTAssertTrue(banner.label.contains("The agent could not reach the CRM"), "Banner has no reason: \(banner.label)")
    // The sheet's banner states the age of the shown content ("Showing content from ...") instead of the full-screen "Out of date" label.
    XCTAssertTrue(banner.label.contains("Showing content from"), "No stale wording in the banner: \(banner.label)")
    XCTAssertLessThan(banner.frame.maxY, webText("Deals in flight.").frame.minY, "Banner is not above the content")
    shoot("03-board-failed")
    closeBoard()

    // d. The global chip opens its board too; a freddai://thread link inside a board opens that conversation.
    openChip(globalChip)
    XCTAssertTrue(webText("Open tasks across everything.").waitForExistence(timeout: 20), "The global board did not render")
    let link = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Open the fixture thread")).firstMatch
    XCTAssertTrue(link.waitForExistence(timeout: 20), "Board has no thread link")
    link.tap()
    XCTAssertTrue(app.staticTexts["Fix flaky unread badge test"].waitForExistence(timeout: 10), "Thread link did not open the fixture thread")
    XCTAssertFalse(webText("Open tasks across everything.").exists, "Still on the board after tapping the thread link")
    shoot("04-thread-opened")
    // Swipe the thread sheet away to land back on the dashboard (no relaunch).
    let navigation = app.navigationBars.firstMatch
    XCTAssertTrue(navigation.waitForExistence(timeout: 5), "Thread sheet has no navigation bar to drag")
    let top = navigation.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0))
    top.press(forDuration: 0.1, thenDragTo: top.withOffset(CGVector(dx: 0, dy: app.frame.height * 0.7)))
    XCTAssertTrue(globalChip.waitForExistence(timeout: 10), "Dashboard did not come back after the thread sheet")

    // e. All boards opens the hub with every group and board.
    for _ in 0..<6 where !allBoards.isHittable { app.swipeDown() }
    XCTAssertTrue(allBoards.waitForExistence(timeout: 10), "Dashboard did not come back after the thread")
    allBoards.tap()
    for heading in ["Global", "Work", "Freddai"] {
      XCTAssertTrue(app.staticTexts.matching(NSPredicate(format: "label ==[c] %@", heading)).firstMatch.waitForExistence(timeout: 10), "Hub has no group heading \(heading)")
    }
    for title in ["Weekly overview", "Work pipeline", "Freddai status"] {
      XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@", title)).firstMatch.waitForExistence(timeout: 5), "Hub has no board \(title)")
    }
    XCTAssertTrue(app.buttons.matching(NSPredicate(format: "label CONTAINS %@ AND label CONTAINS %@", "Work pipeline", "Refresh failed")).firstMatch.exists, "Failed board row shows no failure mark")
    shoot("05-hub")
  }

  /// Live-device tour of Pages against the REAL installed app and the user's real data (no fixtures, no relaunch with launch arguments).
  /// Skipped unless FREDDAI_LIVE_DEVICE=1. Run on a physical iPhone only.
  @MainActor
  func testLiveDevicePagesTour() throws {
    try XCTSkipUnless(ProcessInfo.processInfo.environment["FREDDAI_LIVE_DEVICE"] == "1" || FileManager.default.fileExists(atPath: "/tmp/freddai-live-device"), "Set FREDDAI_LIVE_DEVICE=1 (or touch /tmp/freddai-live-device) to run against a real device")
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.activate()   // never launch(): that would pass arguments / restart; the app keeps its real pairing and data
    let dir = "/Users/denisduvauchelle/Documents/code/freddai/output/pages-verification/iphone-device"
    let host = ProcessInfo.processInfo.environment["FREDDAI_LIVE_DEVICE_OUT"]
    var saved: [String: Data] = [:]
    func shoot(_ name: String) {
      let shot = XCUIScreen.main.screenshot()
      let attachment = XCTAttachment(screenshot: shot)
      attachment.name = name; attachment.lifetime = .keepAlways; add(attachment)
      saved[name] = shot.pngRepresentation
      // The runner is sandboxed on a device: the PNG write below usually fails there; the attachments are exported from the xcresult instead.
      try? FileManager.default.createDirectory(atPath: host ?? dir, withIntermediateDirectories: true)
      try? shot.pngRepresentation.write(to: URL(fileURLWithPath: (host ?? dir) + "/" + name + ".png"))
    }
    func dump(_ name: String) {
      let a = XCTAttachment(string: app.debugDescription); a.name = name; a.lifetime = .keepAlways; add(a)
    }
    XCTAssertTrue(app.wait(for: .runningForeground, timeout: 20), "Freddai is not in the foreground")
    // Reach the dashboard (the real app may already be on it).
    let anyPage = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-page-")).firstMatch
    if !anyPage.waitForExistence(timeout: 6) {
      let menu = app.buttons["Threads"]
      if menu.waitForExistence(timeout: 10) { menu.tap() }
      let dashboard = app.buttons["companion-dashboard"]
      if dashboard.waitForExistence(timeout: 5) { dashboard.tap() }
    }
    let snapshot = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Snapshot")).firstMatch
    if !snapshot.waitForExistence(timeout: 20) { dump("dashboard-no-snapshot"); XCTFail("Dashboard has no Snapshot page row") ; return }
    XCTAssertFalse(app.buttons["Pages"].exists, "The old standalone Pages button is still on the dashboard")
    for _ in 0..<8 where !snapshot.isHittable { app.swipeUp() }
    for _ in 0..<12 where !snapshot.isHittable { app.swipeDown() }
    XCTAssertTrue(snapshot.isHittable, "Snapshot row is not reachable")
    shoot("01-dashboard-pages")

    func closePage() {
      let close = app.buttons["Close"]
      if !close.waitForExistence(timeout: 5) { dump("no-close-button"); XCTFail("Page sheet has no Close button"); return }
      close.tap()
      XCTAssertTrue(snapshot.waitForExistence(timeout: 10), "Closing the page did not return to the dashboard")
    }
    func firstLink(_ scheme: String) -> XCUIElement? {
      let web = app.webViews.firstMatch
      let preds = NSPredicate(format: "elementType == %d", XCUIElement.ElementType.link.rawValue)
      let links = web.descendants(matching: .link)
      _ = preds
      guard links.firstMatch.waitForExistence(timeout: 25) else { return nil }
      for _ in 0..<12 {
        for i in 0..<min(links.count, 40) {
          let l = links.element(boundBy: i)
          if l.isHittable { return l }
        }
        web.swipeUp()
      }
      return nil
    }

    // 2. Snapshot opens as a sheet.
    snapshot.tap()
    XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 25), "Snapshot web view did not appear")
    sleep(3)
    shoot("02-snapshot-sheet")
    dump("snapshot-sheet-tree")
    XCTAssertTrue(app.buttons["Close"].exists, "Sheet header has no Close button")

    // 3. A thread link inside the page opens that conversation.
    if let link = firstLink("freddai://thread") {
      let label = link.label
      let a = XCTAttachment(string: "tapped link label: \(label)"); a.name = "tapped-thread-link"; a.lifetime = .keepAlways; add(a)
      link.tap()
      sleep(4)
      shoot("03-thread-opened")
      dump("thread-opened-tree")
      let navigation = app.navigationBars.firstMatch
      if navigation.waitForExistence(timeout: 5) {
        let top = navigation.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0))
        top.press(forDuration: 0.1, thenDragTo: top.withOffset(CGVector(dx: 0, dy: app.frame.height * 0.7)))
      }
      if !snapshot.waitForExistence(timeout: 6) && app.buttons["Close"].exists { closePage() }   // thread closed but the page is still up
      else if app.webViews.firstMatch.exists { closePage() }
      XCTAssertTrue(snapshot.waitForExistence(timeout: 10), "Dashboard did not come back")
      shoot("04-back-on-dashboard")
    } else { dump("no-thread-link"); XCTFail("Snapshot page has no tappable link"); closePage() }

    // 4. The Mockup page and its page link (only if that page exists in the real data).
    let mockup = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Mockup")).firstMatch
    if !mockup.waitForExistence(timeout: 5) {
      let a = XCTAttachment(string: "No page named Mockup on the dashboard; step 4 not performed"); a.name = "step4-skipped"; a.lifetime = .keepAlways; add(a)
      XCTFail("No \"Mockup: Dashboard directions\" page exists on this phone's dashboard (step 4 not verifiable)")
      return
    }
    for _ in 0..<8 where !mockup.isHittable { app.swipeUp() }
    for _ in 0..<12 where !mockup.isHittable { app.swipeDown() }
    mockup.tap()
    XCTAssertTrue(app.webViews.firstMatch.waitForExistence(timeout: 25))
    sleep(3)
    shoot("05-mockup-page")
    if let link = firstLink("freddai://page") {
      link.tap(); sleep(4)
      shoot("06-page-link-opened")
    } else { dump("no-page-link"); XCTFail("Mockup page has no tappable link") }
    _ = saved
  }

  /// Regression: presenting a Board sheet over the dashboard used to crash on the 3rd to 6th open of one launch (UIKit NSRangeException
  /// "index 4 beyond bounds [0 .. 3]" in layout margins, because the hidden dashboard scroll view was laid out inside the presentation).
  @MainActor
  func testOpeningABoardEightTimesInOneLaunch() throws {
    XCUIDevice.shared.orientation = .portrait
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.launch()
    let menu = app.buttons["Threads"]
    XCTAssertTrue(menu.waitForExistence(timeout: 15)); menu.tap()
    let dashboard = app.buttons["companion-dashboard"]
    XCTAssertTrue(dashboard.waitForExistence(timeout: 5)); dashboard.tap()
    let chips = ["fx-board-global", "fx-board-workspace", "fx-board-project"].map { app.buttons["dashboard-board-" + $0] }
    XCTAssertTrue(chips[0].waitForExistence(timeout: 15), "Dashboard has no board chips")
    for i in 1...12 {
      let target = chips[i % 3]
      for _ in 0..<8 where !target.isHittable { app.swipeUp() }
      for _ in 0..<12 where !target.isHittable { app.swipeDown() }
      XCTAssertTrue(target.isHittable, "open #\(i): \(target.identifier) unreachable")
      target.tap()
      let close = app.buttons["Close"]
      XCTAssertTrue(close.waitForExistence(timeout: 10), "open #\(i): board sheet has no Close (app state \(app.state.rawValue); 1 = not running, i.e. crashed)")
      close.tap()
      XCTAssertTrue(chips[0].waitForExistence(timeout: 10), "close #\(i): dashboard did not return (app state \(app.state.rawValue))")
    }
    XCTAssertEqual(app.state, .runningForeground, "App is no longer running after 12 board opens")
  }

  @MainActor
  private func saveScreenshot(_ name: String) {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = ProcessInfo.processInfo.environment["FREDDAI_SCREENSHOT_DIR"] ?? root.appendingPathComponent("output/screenshots").path
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let shot = XCUIScreen.main.screenshot()
    let attachment = XCTAttachment(screenshot: shot)
    attachment.name = name; attachment.lifetime = .keepAlways; add(attachment)
    try? shot.pngRepresentation.write(to: URL(fileURLWithPath: dir + "/" + name + ".png"))
  }
}
