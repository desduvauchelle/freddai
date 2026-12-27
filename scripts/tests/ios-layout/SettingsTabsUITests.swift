import XCTest

/// Settings as tabs on the companion: every tab opens its sections, a change survives switching tabs, and the row scrolls sideways.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_STALL=0 (VITE_COMPANION_FIXTURE_SCENARIO=settings-usage fills Usage).
/// Screenshots: <repo>/output/settings-tabs.
final class SettingsTabsUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private func shoot(_ name: String) {
    sleep(1)
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = root.appendingPathComponent("output/settings-tabs").path
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(name).png"))
  }
  private func labelled(_ value: String) -> XCUIElement { web.descendants(matching: .any).matching(NSPredicate(format: "label == %@", value)).firstMatch }
  private func text(_ value: String) -> XCUIElement { web.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", value)).firstMatch }
  private func openSettings() {
    XCTAssertTrue(app.showOverview(), "the Overview did not appear")
    sleep(2)
    app.buttons["companion-home-menu"].firstMatch.tap()
    let settings = app.buttons["Settings"].firstMatch
    XCTAssertTrue(settings.waitForExistence(timeout: 5)); settings.tap()
    XCTAssertTrue(labelled("Agents and models").waitForExistence(timeout: 10), "no Settings tabs")
  }
  private var rowY: CGFloat = 0
  /// Taps a tab, dragging the row sideways first when the tab is off screen.
  private func pick(_ name: String) {
    let tab = labelled(name), width = app.windows.firstMatch.frame.width
    let row = { (x: CGFloat) in self.app.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: x, dy: self.rowY)) }
    for _ in 0..<6 {
      let f = tab.frame
      if f.minX >= 0 && f.maxX <= width { break }
      let left = f.maxX > width
      row(left ? width * 0.8 : width * 0.2).press(forDuration: 0.05, thenDragTo: row(left ? width * 0.35 : width * 0.65))
      sleep(1)
    }
    tab.tap(); sleep(1)
    XCTAssertTrue(tab.frame.minX >= 0 && tab.frame.maxX <= width, "\(name): the picked tab is not fully on screen \(tab.frame)")
    XCTAssertGreaterThanOrEqual(tab.frame.height, 44, "\(name): tap target")
    XCTAssertEqual(tab.frame.midY, rowY, accuracy: 2, "\(name): the tab row moved")
  }

  func testEveryTabOpensAndChangesSurvive() {
    continueAfterFailure = true
    XCUIDevice.shared.orientation = .portrait
    app.terminate(); app.launch()
    openSettings()
    rowY = labelled("Agents and models").frame.midY
    let tabs: [(String, [String])] = [
      ("Agents and models", ["Usage", "Models", "Skills", "Scout"]), ("General", ["Workspaces", "Projects"]), ("Voice", ["Voice"]),
      ("Connections", ["Connected accounts", "MCP connections"]), ("Appearance", ["Theme and message color", "Your message bubble"]),
    ]
    for (name, sections) in tabs {
      pick(name)
      for section in sections { XCTAssertTrue(text(section).waitForExistence(timeout: 5), "\(name) lost \(section)") }
      shoot("tab-" + name.lowercased().replacingOccurrences(of: " ", with: "-"))
    }
    // A color picked under Appearance is still there after a visit to another tab, and after a relaunch.
    let choose = web.buttons["Choose message bubble color"].firstMatch
    XCTAssertTrue(choose.waitForExistence(timeout: 5)); choose.tap()
    let swatch = labelled("Message bubble color: #8b5cf6")
    XCTAssertTrue(swatch.waitForExistence(timeout: 5))
    for _ in 0..<4 where !swatch.isHittable { web.swipeUp(velocity: .slow) }
    swatch.tap(); sleep(1)
    XCTAssertTrue(web.buttons["Reset to default"].waitForExistence(timeout: 5), "the color did not change")
    pick("General")
    XCTAssertFalse(web.buttons["Reset to default"].exists, "another tab shows Appearance")
    pick("Appearance")
    XCTAssertTrue(web.buttons["Reset to default"].exists, "the color was lost when switching tabs")
    shoot("appearance-changed")
    app.terminate(); app.launch()
    openSettings()
    pick("Appearance")
    XCTAssertTrue(web.buttons["Reset to default"].waitForExistence(timeout: 5), "the color was lost after a relaunch")
    web.buttons["Reset to default"].tap()
  }
}
