import XCTest

/// Capture-only screenshot tour for iPad (works on iPhone too). Runs against the offline fixture app.
/// Output: $FREDDAI_TOUR_DIR (default <repo>/output/screenshots/ipad-tour-before). Each step is best-effort: a screen that
/// cannot be reached records an issue in NOTES.txt and the tour carries on. Re-run only the tour:
/// FREDDAI_SKIP_FIXTURE_BUILD=1 FREDDAI_SIM_DEVICE=<udid> XCODEBUILD_EXTRA="-only-testing:CompanionLayoutUITests/IPadScreenTourUITests" bash scripts/test-ios-layout.sh --ui
final class IPadScreenTourUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return ProcessInfo.processInfo.environment["FREDDAI_TOUR_DIR"] ?? root.appendingPathComponent("output/screenshots/ipad-tour-before").path
  }
  private var suffix = "landscape"

  override func setUp() { continueAfterFailure = true }

  private func note(_ text: String) {
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let path = dir + "/NOTES.txt"
    let line = "[\(suffix)] \(text)\n"
    if let h = FileHandle(forWritingAtPath: path) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); h.closeFile() }
    else { try? line.write(toFile: path, atomically: true, encoding: .utf8) }
  }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? Upright.png(png, landscape: suffix == "landscape").write(to: URL(fileURLWithPath: "\(dir)/\(name)-\(suffix).png"))
    let a = XCTAttachment(screenshot: png); a.name = "\(name)-\(suffix)"; a.lifetime = .keepAlways; add(a)
  }
  private func any(_ app: XCUIApplication, label: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", label)).firstMatch }
  private func anyContains(_ app: XCUIApplication, _ text: String) -> XCUIElement { app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch }

  private func fresh(_ landscape: Bool) -> XCUIApplication {
    suffix = landscape ? "landscape" : "portrait"
    XCUIDevice.shared.orientation = landscape ? .landscapeLeft : .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch()
    sleep(3)
    return app
  }
  private func dashboard(_ app: XCUIApplication) {
    let tile = app.buttons["companion-dashboard"]
    if !tile.waitForExistence(timeout: 6) {
      let menu = app.buttons["Threads"]
      if menu.waitForExistence(timeout: 10) { menu.tap() }
      _ = tile.waitForExistence(timeout: 5)
    }
    if tile.exists { tile.tap() } else { note("dashboard tile not found") }
    _ = app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10)
  }
  private func scrollTo(_ el: XCUIElement, _ app: XCUIApplication) {
    for _ in 0..<8 where !(el.exists && el.isHittable) { app.scrollViews["dashboard-scroll"].swipeUp(velocity: .slow) }
  }
  private func dashButton(_ app: XCUIApplication, _ label: String) -> Bool {
    let b = app.buttons[label].firstMatch
    guard b.waitForExistence(timeout: 8) else { note("no dashboard button \(label)"); return false }
    scrollTo(b, app)
    if !b.isHittable { note("dashboard button \(label) not hittable"); return false }
    b.tap(); return true
  }
  private func back(_ app: XCUIApplication) {
    for l in ["Back", "Back to scheduled tasks", "Back to boards"] where app.buttons[l].exists { app.buttons[l].firstMatch.tap(); return }
    if app.navigationBars.buttons.firstMatch.exists { app.navigationBars.buttons.firstMatch.tap() }
  }

  /// Schedules: list, one card expanded with run history, New form (top + scrolled), Edit form. Needs the dashboard on screen.
  private func schedules(_ app: XCUIApplication) {
    if dashButton(app, "Schedules") {
      sleep(2); shoot("03-schedules-list")
      let hist = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "Run history")).firstMatch
      if hist.waitForExistence(timeout: 5) { if !hist.isHittable { app.swipeUp() }; hist.tap(); sleep(1); shoot("03b-schedules-card-expanded") } else { note("no run history chevron") }
      let new = app.buttons.matching(NSPredicate(format: "label BEGINSWITH %@", "New")).firstMatch
      if new.waitForExistence(timeout: 3) {
        if !new.isHittable { app.swipeDown(); app.swipeDown() }
        new.tap(); sleep(2); shoot("03c-schedules-new-form-top")
        app.swipeUp(velocity: .slow); sleep(1); shoot("03c2-schedules-new-form-scrolled")
        app.swipeUp(velocity: .slow); sleep(1); shoot("03c3-schedules-new-form-bottom")
        back(app); sleep(1)
      } else { note("no New button; buttons: \(app.buttons.allElementsBoundByIndex.prefix(40).map { $0.label })") }
      for _ in 0..<4 where !app.buttons["Edit"].firstMatch.isHittable { app.swipeDown() }
      let edit = app.buttons["Edit"].firstMatch
      if edit.waitForExistence(timeout: 3) { edit.tap(); sleep(2); shoot("03d-schedules-edit-form"); app.swipeUp(velocity: .slow); sleep(1); shoot("03d2-schedules-edit-form-scrolled") } else { note("no Edit button") }
    }
  }
  func testSchedulesOnlyPortrait() { let app = fresh(false); dashboard(app); schedules(app) }
  func testSchedulesOnlyLandscape() { let app = fresh(true); dashboard(app); schedules(app) }

  func testTourLandscape() { tour(landscape: true) }
  func testTourPortrait() { tour(landscape: false) }

  private func tour(landscape: Bool) {
    let n = landscape ? "L" : "P"
    // 1 dashboard + 8 drawer
    var app = fresh(landscape)
    shoot("00-launch")
    dashboard(app)
    shoot("01-dashboard")
    let sw = app.scrollViews["dashboard-scroll"]
    if sw.exists { sw.swipeUp(velocity: .slow); shoot("01b-dashboard-scrolled"); sw.swipeUp(velocity: .slow); shoot("01c-dashboard-scrolled2") }
    do { // drawer
      app = fresh(landscape)
      let menu = app.buttons["Threads"]
      if menu.waitForExistence(timeout: 10) && !app.collectionViews["thread-drawer-list"].exists { menu.tap() }
      if app.collectionViews["thread-drawer-list"].waitForExistence(timeout: 5) { shoot("08-drawer") } else { note("drawer list not found"); shoot("08-drawer-notfound") }
    }
    // 2 thread sheet
    do {
      app = fresh(landscape); dashboard(app)
      let thread = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")).firstMatch
      if thread.waitForExistence(timeout: 8) {
        scrollTo(thread, app); thread.tap()
        let nav = app.navigationBars.firstMatch
        if nav.waitForExistence(timeout: 8) {
          sleep(1); shoot("02-thread-sheet")
          var facts = "app.frame=\(app.frame) nav.frame=\(nav.frame)"
          for w in app.windows.allElementsBoundByIndex { facts += " window=\(w.frame)" }
          let web = app.webViews.firstMatch; if web.exists { facts += " webview=\(web.frame)" }
          let tf = app.textViews.firstMatch; if tf.exists { facts += " composerText=\(tf.frame)" }
          let ex = any(app, label: "Expand sheet"); if ex.exists { facts += " expandSheet=\(ex.frame)" }
          note("THREAD SHEET FACTS \(n): \(facts)")
          note("nav.debug: \(nav.debugDescription.prefix(600))")
          if app.buttons["thread-expand"].exists { app.buttons["thread-expand"].tap(); sleep(2); shoot("02c-thread-expanded-full-page"); if app.buttons["thread-collapse"].exists { app.buttons["thread-collapse"].tap(); sleep(2) } } else { note("no thread-expand button") }
          let top = nav.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0))
          top.press(forDuration: 0.1, thenDragTo: top.withOffset(CGVector(dx: 0, dy: -app.frame.height * 0.5)))
          sleep(1); shoot("02b-thread-sheet-after-drag-up")
          let nav2 = app.navigationBars.firstMatch
          note("after drag-up nav.frame=\(nav2.frame) (before \(nav.frame))")
        } else { note("thread sheet did not appear"); shoot("02-thread-notfound") }
      } else { note("no dashboard thread row") }
    }
    do {
      app = fresh(landscape); dashboard(app); schedules(app)
    }
    // 4 boards
    do {
      app = fresh(landscape); dashboard(app)
      if dashButton(app, "All boards") {
        sleep(2); shoot("04-boards-hub")
        let row = app.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Weekly overview")).firstMatch
        if row.waitForExistence(timeout: 5) { row.tap(); sleep(3); shoot("04b-board-open") } else { note("no board row") }
      }
    }
    // 5 scout
    do {
      app = fresh(landscape); dashboard(app)
      if dashButton(app, "Scout") {
        sleep(2)
        for (i, t) in ["Inflow", "Feed", "Overview", "Buckets", "Sources"].enumerated() {
          let tab = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND (elementType == %d OR elementType == %d)", t, XCUIElement.ElementType.button.rawValue, XCUIElement.ElementType.tab.rawValue)).firstMatch
          if tab.waitForExistence(timeout: 8) { tab.tap(); sleep(1); shoot("05\(["a","b","c","d","e"][i])-scout-\(t.lowercased())") } else { note("scout tab \(t) missing") }
        }
      }
    }
    // 6 settings, add project, connected accounts
    do {
      app = fresh(landscape)
      let menu = app.buttons["Threads"]
      if !app.buttons["companion-settings"].waitForExistence(timeout: 4) && menu.waitForExistence(timeout: 8) { menu.tap() }
      if app.buttons["companion-settings"].waitForExistence(timeout: 5) {
        app.buttons["companion-settings"].tap(); sleep(2); shoot("06-settings-sheet")
        let section = app.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH[c] %@", "Connected accounts")).firstMatch
        let acc = app.buttons["Manage connected accounts"].firstMatch
        for _ in 0..<12 where !(section.exists && section.isHittable) { app.swipeUp(velocity: .slow) }
        if section.exists { section.tap(); sleep(1); for _ in 0..<4 where !(acc.exists && acc.isHittable) { app.swipeUp(velocity: .slow) } } else { note("no Connected accounts section in settings") }
        if acc.exists && acc.isHittable { shoot("06a-settings-sheet-scrolled"); acc.tap(); sleep(2); shoot("06c-connected-accounts") } else { note("no 'Manage connected accounts' button reachable in settings"); shoot("06c-settings-scrolled") }
      } else { note("no companion-settings button") }
      app = fresh(landscape)
      if !app.buttons["companion-add-project"].waitForExistence(timeout: 4) && menu.waitForExistence(timeout: 8) { menu.tap() }
      if app.buttons["companion-add-project"].waitForExistence(timeout: 5) { app.buttons["companion-add-project"].tap(); sleep(2); shoot("06b-add-project-sheet") } else { note("no companion-add-project button") }
    }
    // 7 project sheet, commander, manager, show and tell
    do {
      app = fresh(landscape); dashboard(app)
      let card = app.buttons["dashboard-project-freddai"]
      if card.waitForExistence(timeout: 10) { scrollTo(card, app); card.tap(); sleep(2); shoot("07-project-sheet")
        let m = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@ AND NOT (identifier BEGINSWITH %@)", "Manager", "dashboard-manager-")).firstMatch
        if m.waitForExistence(timeout: 5) { m.tap(); sleep(2); shoot("07b-project-manager-tab") } else { note("no Manager tab in project sheet") }
      } else { note("no dashboard-project-freddai") }
      app = fresh(landscape); dashboard(app)
      let mgr = app.buttons["dashboard-manager-freddai"]
      if mgr.waitForExistence(timeout: 10) { scrollTo(mgr, app); mgr.tap(); sleep(3); shoot("07c-manager-chat") } else { note("no dashboard-manager-freddai") }
      app = fresh(landscape); dashboard(app)
      let av = app.buttons["dashboard-commander-avatar"]
      if av.waitForExistence(timeout: 10) { scrollTo(av, app); av.tap(); sleep(3); shoot("07d-commander-chat") } else { note("no commander avatar") }
      app = fresh(landscape); dashboard(app)
      if dashButton(app, "Show and tell") { sleep(2); shoot("07e-show-and-tell") }
    }
  }
}
