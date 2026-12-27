import XCTest

/// The one agent picker, opened by the composer and by the voice call: agents with usage and reset on the left, Smart / Normal / Fast / Custom on the right,
/// Custom swapping the right side for the models. Needs a fixture build with VITE_COMPANION_FIXTURE_SCENARIO=agent-picker (seven placeholder accounts and a
/// scripted call); VITE_COMPANION_FIXTURE_HIDE_STATUS=1 keeps the script's readout out of the screenshots.
/// On the folding iPhone it runs on the cover and on the open display. Screenshots: <repo>/output/agent-picker.
final class AgentPickerUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/agent-picker").path
  }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private var pill: XCUIElement { app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Assistant and difficulty:")).firstMatch }
  /// Choices carry a pressed state, which iOS exposes as a toggle instead of a button.
  private var controls: XCUIElementQuery { app.descendants(matching: .any).matching(NSPredicate(format: "elementType == %d OR elementType == %d OR elementType == %d", XCUIElement.ElementType.button.rawValue, XCUIElement.ElementType.toggle.rawValue, XCUIElement.ElementType.switch.rawValue)) }
  private func button(_ start: String) -> XCUIElement { controls.matching(NSPredicate(format: "label BEGINSWITH %@", start)).firstMatch }
  private var levelsTitle: XCUIElement { app.staticTexts["Choose assistant and level"].firstMatch }
  private var modelsTitle: XCUIElement { app.staticTexts["Choose assistant, model and thinking"].firstMatch }
  private func done(_ screen: String) {
    let done = app.buttons["Done"].firstMatch
    XCTAssertTrue(done.waitForExistence(timeout: 5) && done.isHittable, "\(screen): Done cannot be tapped"); done.tap()
    XCTAssertTrue(done.waitForNonExistence(timeout: 5), "\(screen): the picker did not close")
  }

  /// The one-line composer of the folding iPhone has no agent button; there the More menu opens the same picker.
  private func openPicker(_ screen: String) {
    if pill.waitForExistence(timeout: 5) { pill.tap() } else {
      let more = app.buttons.matching(NSPredicate(format: "identifier == %@ OR label == %@", "companion-home-menu", "More")).firstMatch
      XCTAssertTrue(more.waitForExistence(timeout: 10), "\(screen): no agent button and no More menu")
      more.tap()
      let entry = app.buttons["Assistant and difficulty"].firstMatch
      XCTAssertTrue(entry.waitForExistence(timeout: 5), "\(screen): the More menu has no Assistant and difficulty")
      entry.tap()
    }
    XCTAssertTrue(levelsTitle.waitForExistence(timeout: 10), "\(screen): the picker did not open on the levels")
  }

  /// What the open picker offers, in reading order: the composer and the call must give the same list.
  private func offered() -> [String] { 
    // Only the dialog's own buttons: the native controls behind it differ between a composer and a call.
    let done = app.buttons["Done"].firstMatch.frame, title = (levelsTitle.exists ? levelsTitle : modelsTitle).frame
    let area = CGRect(x: 0, y: title.minY - 8, width: app.frame.width, height: done.maxY - title.minY + 16)
    guard let tree = try? app.snapshot() else { return [] }
    let kinds: [XCUIElement.ElementType] = [.button, .toggle, .switch]
    func walk(_ node: XCUIElementSnapshot) -> [String] {
      (kinds.contains(node.elementType) && node.identifier.isEmpty && !node.label.isEmpty && area.contains(CGPoint(x: node.frame.midX, y: node.frame.midY)) ? [node.label] : []) + node.children.flatMap(walk)
    }
    return walk(tree)
  }

  /// Agents left, levels right, Custom and back. Leaves the picker open on the levels.
  private func walk(_ screen: String) -> [[String]] {
    shoot("\(screen)-1-levels")
    let agent = button("Claude · Personal"), smart = button("Smart")
    XCTAssertTrue(agent.exists && smart.exists, "\(screen): agents or levels are missing")
    XCTAssertGreaterThanOrEqual(smart.frame.minX, agent.frame.maxX - 1, "\(screen): the levels are not right of the agents")
    let levels = offered()
    XCTAssertTrue(levels.contains { $0.hasPrefix("Fast") }, "\(screen): the levels were not read: \(levels)")
    button("Custom").tap()
    XCTAssertTrue(modelsTitle.waitForExistence(timeout: 5), "\(screen): Custom did not open the models")
    let opus = button("Opus")
    XCTAssertTrue(opus.exists && opus.isHittable, "\(screen): the models cannot be tapped")
    XCTAssertGreaterThanOrEqual(opus.frame.minX, agent.frame.maxX - 1, "\(screen): the models are not right of the agents")
    XCTAssertFalse(smart.exists, "\(screen): the levels are still shown beside the models")
    let models = offered()
    shoot("\(screen)-2-custom")
    button("← Levels").tap()
    XCTAssertTrue(smart.waitForExistence(timeout: 5), "\(screen): the back button did not return to the levels")
    return [levels, models]
  }

  private func check(_ screen: String) {
    app.terminate(); app.launch()
    let rail = app.buttons["home-page-chief"].firstMatch
    if rail.waitForExistence(timeout: 10) { rail.tap() } else {
      XCTAssertTrue(app.pageControl.waitForExistence(timeout: 20), "\(screen): no page control")
      app.pageControl.buttons["Master Chief"].tap()
    }
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 20), "\(screen): no composer")
    sleep(2)
    openPicker(screen)
    let composer = walk("\(screen)-composer")
    done(screen)

    let start = app.buttons["Start call"].firstMatch
    XCTAssertTrue(start.waitForExistence(timeout: 10), "\(screen): no Start call"); start.tap()
    // On iPhone the model button is behind the call bar's chevron.
    let options = app.buttons["call-options"].firstMatch
    if UIDevice.current.userInterfaceIdiom == .phone, options.waitForExistence(timeout: 20) { sleep(1); options.tap() }
    let model = app.buttons["call-model"].firstMatch
    XCTAssertTrue(model.waitForExistence(timeout: 20), "\(screen): the call has no model button")
    sleep(2); model.tap()
    XCTAssertTrue(levelsTitle.waitForExistence(timeout: 10), "\(screen): the call did not open the picker on the levels")
    let call = walk("\(screen)-call")
    XCTAssertEqual(call, composer, "\(screen): the call offers something else than the composer")
    // A pick in the call is the call's model at once.
    button("Custom").tap(); button("Opus").tap(); done(screen)
    XCTAssertTrue((model.value as? String ?? "").hasPrefix("Opus"), "\(screen): the call button says \(model.value as? String ?? "nil")")
    shoot("\(screen)-call-3-picked")
    app.buttons["call-end"].firstMatch.tap()
  }

  func testAgentColumns() {
    continueAfterFailure = true
    XCUIDevice.shared.orientation = .portrait
    let look = XCUIDevice.shared.appearance
    defer { XCUIDevice.shared.appearance = look }
    guard let hinge = XCUIDevice.shared.hinge else {
      XCUIDevice.shared.appearance = .dark; check("iphone-dark")
      XCUIDevice.shared.appearance = .light; check("iphone-light")
      return
    }
    let was = hinge.angle
    defer { hinge.angle = was }
    XCUIDevice.shared.appearance = .dark
    hinge.angle = 0; sleep(2); check("duo-cover")
    hinge.angle = .pi; sleep(2); check("duo-open")
  }
}
