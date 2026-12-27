import XCTest

/// The web layer's bottom sheets (Settings, Add project) are real iOS sheets: no X, a swipe down closes them from every tab when the
/// content is at its top, and scrolling the content does not. Runs on iPhone, the folding iPhone (split off and on) and iPad.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_STALL=0 (VITE_COMPANION_FIXTURE_SCENARIO=settings-usage fills Usage).
/// Screenshots: <repo>/output/sheet-swipe.
final class SheetSwipeUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var device = "iphone"
  private var sheet: XCUIElement { app.otherElements["web-sheet"].firstMatch }
  private var subtitle: XCUIElement { text("Organize your projects and customize Freddai.") }

  override func setUp() {
    continueAfterFailure = false
    XCUIDevice.shared.hinge?.angle = .pi
    XCUIDevice.shared.orientation = .portrait
    app.terminate(); app.launch()
    device = UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : app.descendants(matching: .any)["home-menu"].firstMatch.waitForExistence(timeout: 8) ? "duo" : "iphone"
  }

  private func shoot(_ name: String) {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = root.appendingPathComponent("output/sheet-swipe").path
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(name).png"))
  }
  private func text(_ value: String) -> XCUIElement { web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch }
  private func labelled(_ value: String) -> XCUIElement { web.descendants(matching: .any).matching(NSPredicate(format: "label == %@", value)).firstMatch }

  private func showOverview() {
    let rail = app.descendants(matching: .any)["home-page-overview"].firstMatch
    if rail.exists { rail.tap() } else { app.showOverview() }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "the Overview did not appear")
    sleep(1)
  }
  private func openSettings() {
    let rail = app.descendants(matching: .any)["home-menu"].firstMatch
    (rail.exists ? rail : app.buttons["companion-home-menu"].firstMatch).tap()
    let settings = app.buttons["Settings"].firstMatch
    XCTAssertTrue(settings.waitForExistence(timeout: 5)); settings.tap()
    XCTAssertTrue(sheet.waitForExistence(timeout: 8), "Settings is not in an iOS sheet")
    XCTAssertTrue(labelled("Agents and models").waitForExistence(timeout: 8), "Settings is empty")
    sleep(1)
    XCTAssertFalse(web.buttons["Close"].exists, "Settings still has an X")
  }
  private func pick(_ name: String) {
    let tab = labelled(name), y = labelled("Agents and models").frame.midY, s = sheet.frame
    let at = { (x: CGFloat) in self.app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: s.minX + s.width * x, dy: y)) }
    for _ in 0..<6 where tab.frame.maxX > s.maxX || tab.frame.minX < s.minX {
      let right = tab.frame.maxX > s.maxX
      at(right ? 0.8 : 0.2).press(forDuration: 0.05, thenDragTo: at(right ? 0.35 : 0.65)); sleep(1)
    }
    tab.tap(); sleep(1)
  }
  /// A drag inside the sheet, from/to as fractions of its height.
  private func drag(_ from: CGFloat, _ to: CGFloat, fast: Bool = true) {
    let s = sheet.frame
    let at = { (y: CGFloat) in self.app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: s.midX, dy: s.minY + s.height * y)) }
    at(from).press(forDuration: 0.05, thenDragTo: at(to), withVelocity: fast ? .fast : .default, thenHoldForDuration: fast ? 0 : 0.2)
  }
  private func assertClosed(_ what: String) {
    XCTAssertTrue(sheet.waitForNonExistence(timeout: 5), "\(what): the swipe did not close the sheet")
    sleep(1)
    XCTAssertFalse(subtitle.exists && subtitle.isHittable, "\(what): the page still shows Settings")
  }

  func testSwipeDownClosesFromEveryTab() {
    showOverview()
    shoot("0-before")
    for name in ["Agents and models", "General", "Voice", "Connections", "Appearance"] {
      openSettings()
      pick(name)
      shoot("tab-" + name.lowercased().replacingOccurrences(of: " ", with: "-"))
      drag(0.45, 0.95)  // starts on the content, which is at its top
      assertClosed(name)
    }
    shoot("9-after")
    // The page behind works again.
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].isHittable, "the Overview is not usable after closing")
  }

  func testScrollingTheContentDoesNotClose() {
    showOverview(); openSettings()
    let marker = labelled("Usage").exists ? labelled("Usage") : text("Usage")
    XCTAssertTrue(marker.waitForExistence(timeout: 5))
    let top = marker.frame.minY
    drag(0.8, 0.3, fast: false); sleep(1)
    XCTAssertLessThan(marker.frame.minY, top - 60, "the content did not scroll")
    shoot("scrolled")
    drag(0.4, 0.55, fast: false); sleep(1)
    XCTAssertTrue(sheet.exists && subtitle.exists, "scrolling back up closed Settings")
    for _ in 0..<4 where marker.frame.minY < top - 2 { drag(0.4, 0.6, fast: false); sleep(1) }
    XCTAssertTrue(sheet.exists, "Settings closed before the content was back at its top")
    XCTAssertEqual(marker.frame.minY, top, accuracy: 3, "the content is not back at its top")
    drag(0.45, 0.95)
    assertClosed("after scrolling back to the top")
  }

  func testHeaderDragAndNestedSheet() {
    showOverview(); openSettings()
    pick("General")
    let projects = text("Add folders, edit names and colors, change order")
    XCTAssertTrue(projects.waitForExistence(timeout: 5))
    for _ in 0..<5 where !projects.isHittable || projects.frame.maxY > sheet.frame.maxY - 60 { drag(0.7, 0.45, fast: false); sleep(1) }
    projects.tap(); sleep(1)
    let add = web.buttons["Add project folder"].firstMatch
    XCTAssertTrue(add.waitForExistence(timeout: 5))
    for _ in 0..<5 where !add.isHittable || add.frame.maxY > sheet.frame.maxY - 40 { drag(0.7, 0.45, fast: false); sleep(1) }
    add.tap()
    XCTAssertTrue(text("Folders on your Mac").waitForExistence(timeout: 5), "Add project did not open")
    sleep(1)
    XCTAssertFalse(web.buttons["Close"].exists, "Add project still has an X")
    shoot("add-project")
    drag(0.1, 0.8)
    XCTAssertTrue(text("Folders on your Mac").waitForNonExistence(timeout: 5), "the swipe did not close Add project")
    XCTAssertTrue(sheet.exists && subtitle.exists, "the swipe on Add project closed Settings too")
    sleep(1)
    drag(0.05, 0.8)
    assertClosed("dragging the heading")
  }

  func testZZProbe() {
    showOverview(); openSettings()
    let s = sheet.frame
    let at = { (y: CGFloat) in self.app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: s.midX, dy: s.minY + s.height * y)) }
    for (from, v, hold) in [(0.02, XCUIGestureVelocity.default, 0.0), (0.07, .default, 0), (0.45, .default, 0), (0.45, .slow, 0), (0.45, .fast, 0), (0.45, .default, 1.0)] as [(CGFloat, XCUIGestureVelocity, Double)] {
      if !sheet.exists { openSettings() }
      at(from).press(forDuration: 0.05, thenDragTo: at(0.95), withVelocity: v, thenHoldForDuration: hold)
      sleep(2)
      print("PROBE from=\(from) v=\(v.rawValue) hold=\(hold) closed=\(!sheet.exists) frame=\(sheet.exists ? sheet.frame : .zero) was=\(s)")
    }
  }

  /// The folding iPhone with the split on: the sheet covers both panes and the split is back afterwards.
  func testSplitOn() throws {
    let on = app.buttons["split-view-on"], off = app.buttons["split-view-off"]
    guard device == "duo" else { throw XCTSkip("this screen cannot split") }
    app.descendants(matching: .any)["home-page-chief"].firstMatch.tap(); sleep(1)
    if !off.exists { XCTAssertTrue(on.waitForExistence(timeout: 5)); on.tap() }
    XCTAssertTrue(off.waitForExistence(timeout: 8)); sleep(1)
    shoot("split-0-before")
    openSettings()
    shoot("split-1-settings")
    drag(0.45, 0.95)
    assertClosed("split on")
    XCTAssertTrue(off.waitForExistence(timeout: 5), "the split did not come back")
    shoot("split-2-after")
    off.tap()
  }
}
