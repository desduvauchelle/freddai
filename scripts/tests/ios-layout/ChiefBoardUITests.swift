import XCTest

/// The Master Chief sheet's Board tab on the phone (owner's screenshot, 2026-12-23): a to-do's whole prompt was squeezed into a column beside the
/// project and time, and the rows under it sat behind the composer. Rows are now the chat's shared thread card: a full-width title, then status,
/// project and time, the description only behind "Details"; the list scrolls clear of the composer.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_SCENARIO=chief-board (long prompts, long and unbreakable titles, every state).
/// Screenshots: <repo>/output/chief-board/sim-<device>-<appearance>-<name>.png.
final class ChiefBoardUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var composer: XCUIElement { app.textViews.firstMatch }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/chief-board").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private func shoot(_ name: String, _ appearance: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/sim-\(device)-\(appearance)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = "\(appearance)-\(name)"; a.lifetime = .keepAlways; add(a)
  }
  private func button(_ label: String) -> XCUIElement { web.buttons.matching(NSPredicate(format: "label == %@", label)).firstMatch }
  private func buttons(_ label: String) -> XCUIElementQuery { web.buttons.matching(NSPredicate(format: "label == %@", label)) }
  private func text(containing value: String) -> XCUIElement { web.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch }
  /// Drags the list up inside the sheet (above the composer), like a thumb would.
  private func scrollList(up: Bool = true) {
    let window = app.windows.firstMatch
    let from = window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: up ? 0.62 : 0.35)), to = window.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: up ? 0.28 : 0.68))
    from.press(forDuration: 0.05, thenDragTo: to)
  }

  private func openBoardTab(firstCard: String) {
    let tab = web.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Board")).firstMatch
    XCTAssertTrue(tab.waitForExistence(timeout: 10), "the sheet's Board tab is missing"); tab.tap()
    XCTAssertTrue(web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", firstCard)).firstMatch.waitForExistence(timeout: 15), "the Board did not load the chief-board fixture (build with VITE_COMPANION_FIXTURE_SCENARIO=chief-board)")
    sleep(1)
  }

  private func openChiefBoard(dark: Bool) {
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = dark ? .dark : .light
    app.terminate(); app.launch()
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(composer.waitForExistence(timeout: 20), "Master Chief composer missing")
    let avatar = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Master Chief: open Board")).firstMatch
    XCTAssertTrue(avatar.waitForExistence(timeout: 15), "the Master Chief avatar (opens the Board) is missing")
    avatar.tap()
    openBoardTab(firstCard: "Keep the selected permission mode across sessions")
  }

  /// Scrolls the list to its end; returns how many drags moved it.
  private func scrollToEnd(watching last: XCUIElement) -> Int {
    var previous = last.frame, moved = 0
    for _ in 0..<16 { scrollList(); usleep(500_000); let now = last.frame; if now == previous { break }; previous = now; moved += 1 }
    return moved
  }

  private func checkBoard(dark: Bool) {
    continueAfterFailure = true
    let look = dark ? "dark" : "light"
    openChiefBoard(dark: dark)
    let screen = app.windows.firstMatch.frame
    shoot("0-sheet-medium", look)
    // Large detent, as in the owner's screenshot: tap the grabber just above the tabs.
    let tab = web.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Board")).firstMatch
    app.windows.firstMatch.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: screen.midX, dy: tab.frame.minY - 22)).tap()
    sleep(1)
    shoot("1-top", look)

    // The long item: its title uses the card's full width, and the prompt is not on screen.
    let title = button("Open thread: Keep the selected permission mode across sessions")
    var down = 0
    while title.frame.maxY + 70 > composer.frame.minY && down < 6 { scrollList(); down += 1; usleep(400_000) }
    XCTAssertGreaterThanOrEqual(title.frame.width, screen.width - 40, "the title must run the full width of the sheet: \(title.frame) in \(screen)")
    XCTAssertGreaterThanOrEqual(title.frame.minX, 0); XCTAssertLessThanOrEqual(title.frame.maxX, screen.maxX + 0.5)
    XCTAssertLessThanOrEqual(title.frame.height, 110, "title, status, project and time only: \(title.frame)")
    XCTAssertFalse(text(containing: "Investigate and fix the selected permission mode").exists, "the prompt must stay hidden until Details is pressed")
    XCTAssertTrue(text(containing: "m ago").exists, "the time is missing")
    XCTAssertTrue(text(containing: "Checking result").exists, "the checking state is missing")
    // "Running" on a card that opens a thread is that button's description (aria-describedby), which XCUITest does not expose; the component test covers it.

    // Details on demand: the toggle right under that title, never one hidden behind the composer.
    sleep(1)
    let details = buttons("Details")
    var toggle: XCUIElement?
    for i in 0..<details.count {
      let candidate = details.element(boundBy: i), f = candidate.frame
      if f.minY >= title.frame.maxY - 14 && f.minY <= title.frame.maxY + 44 && f.maxY < composer.frame.minY { toggle = candidate; break }
    }
    XCTAssertNotNil(toggle, "no Details toggle under the long item")
    if let toggle {
      toggle.tap()
      let prompt = text(containing: "Investigate and fix the selected permission mode")
      XCTAssertTrue(prompt.waitForExistence(timeout: 3), "Details did not show the prompt")
      XCTAssertGreaterThanOrEqual(prompt.frame.minX, 0); XCTAssertLessThanOrEqual(prompt.frame.maxX, screen.maxX + 0.5)
      XCTAssertGreaterThanOrEqual(prompt.frame.width, screen.width - 80, "the details must use the card's width, not a squeezed column: \(prompt.frame)")
      shoot("2-details", look)
      button("Hide details").tap()
      XCTAssertTrue(prompt.waitForNonExistence(timeout: 3), "the details did not close")
    }

    // Actions are still on the cards.
    XCTAssertGreaterThan(buttons("Mark done").count, 0, "Mark done is missing")
    XCTAssertGreaterThan(buttons("Close").count, 0, "Close is missing")

    // Scrolling clears the composer: the last card's Close ends above it.
    let dismiss = buttons("Close")
    let last = dismiss.element(boundBy: dismiss.count - 1)
    XCTAssertGreaterThan(scrollToEnd(watching: last), 0, "the list did not scroll at all")
    XCTAssertTrue(composer.exists, "the composer is gone")
    XCTAssertLessThanOrEqual(last.frame.maxY, composer.frame.minY, "the last card's actions must end above the composer: \(last.frame) vs \(composer.frame)")
    XCTAssertTrue(text(containing: "Not reviewed").exists, "the review rows are missing at the end")
    shoot("3-end", look)

    // Navigation: a card still opens its thread.
    var back = 0
    while (title.frame.minY < tab.frame.maxY + 8 || title.frame.maxY > composer.frame.minY) && back < 16 { scrollList(up: title.frame.maxY > composer.frame.minY); back += 1; usleep(400_000) }
    title.tap()
    XCTAssertTrue(title.waitForNonExistence(timeout: 10), "tapping the card did not open its thread")
    shoot("4-thread-opened", look)
  }

  func testBoardCardsDark() { checkBoard(dark: true) }
  func testBoardCardsLight() { checkBoard(dark: false) }

  /// A manager's Board opens inside the native thread sheet (the nested panel): it must scroll, and end above the composer.
  func testNestedManagerBoardScrollsClearOfTheComposer() {
    continueAfterFailure = true
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .dark
    app.terminate(); app.launch()
    XCTAssertTrue(app.showOverview(), "Overview did not appear")
    let manager = app.buttons["dashboard-manager-freddai"]
    XCTAssertTrue(manager.waitForExistence(timeout: 15))
    var swipes = 0
    while !manager.isHittable && swipes < 8 { app.swipeUp(velocity: .slow); swipes += 1 }
    manager.tap()
    let avatar = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH %@", "Freddai manager: open Board")).firstMatch
    XCTAssertTrue(avatar.waitForExistence(timeout: 15), "manager chat did not open"); sleep(1)
    avatar.tap()
    openBoardTab(firstCard: "Keep the selected permission mode across sessions")
    XCTAssertTrue(composer.waitForExistence(timeout: 10), "the composer is missing under the nested panel")
    shoot("5-nested-top", "dark")
    let dismiss = buttons("Close")
    XCTAssertGreaterThan(dismiss.count, 3, "expected the fixture's to-dos")
    let last = dismiss.element(boundBy: dismiss.count - 1)
    XCTAssertGreaterThan(last.frame.maxY, composer.frame.minY, "the fixture must be long enough to run under the composer before scrolling")
    XCTAssertGreaterThan(scrollToEnd(watching: last), 0, "the nested Board did not scroll")
    XCTAssertLessThanOrEqual(last.frame.maxY, composer.frame.minY, "the last card's actions must end above the composer: \(last.frame) vs \(composer.frame)")
    shoot("6-nested-end", "dark")
  }
}
