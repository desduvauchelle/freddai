import XCTest

final class WidgetTourUITests: XCTestCase {
  let sb = XCUIApplication(bundleIdentifier: "com.apple.springboard")
  let appID = "com.freddai.companion"
  var shots: String { ProcessInfo.processInfo.environment["FREDDAI_SHOTS_DIR"] ?? "/tmp/widget-shots" }

  override func setUp() { continueAfterFailure = false }

  func dump(_ name: String) {
    try? FileManager.default.createDirectory(atPath: shots + "/debug", withIntermediateDirectories: true)
    try? sb.debugDescription.write(toFile: "\(shots)/debug/\(name).txt", atomically: true, encoding: .utf8)
    shot("debug/\(name)")
  }
  func shot(_ name: String) {
    sleep(1)
    let s = XCUIScreen.main.screenshot()
    try? FileManager.default.createDirectory(atPath: (shots + "/" + name as NSString).deletingLastPathComponent, withIntermediateDirectories: true)
    try? s.pngRepresentation.write(to: URL(fileURLWithPath: "\(shots)/\(name).png"))
    let a = XCTAttachment(screenshot: s); a.name = name; a.lifetime = .keepAlways; add(a)
  }

  // MARK: helpers

  func note(_ text: String) {
    let path = shots + "/notes.txt"
    let line = text + "\n"
    if let h = FileHandle(forWritingAtPath: path) { h.seekToEndOfFile(); h.write(line.data(using: .utf8)!); h.closeFile() }
    else { try? line.write(toFile: path, atomically: true, encoding: .utf8) }
  }
  func fail(_ msg: String, dumpName: String) {
    dump("FAIL-" + dumpName); note("FAIL \(dumpName): \(msg)")
    XCTFail(msg)
  }
  func dismissAlert() {
    let alert = sb.alerts.firstMatch
    if alert.waitForExistence(timeout: 2), alert.label.contains("Open in") { alert.buttons["Cancel"].tap(); sleep(1) }
  }
  /// Home Screen in normal (non-edit) mode.
  func goHome() {
    dismissAlert()
    XCUIDevice.shared.press(.home); sleep(2)
    let done = sb.buttons["Done"].firstMatch
    if done.exists && done.isHittable { done.tap(); sleep(2) }
    let close = sb.buttons["Close"].firstMatch
    if close.exists && close.isHittable { close.tap(); sleep(2) }
    XCUIDevice.shared.press(.home); sleep(2)
  }
  var board: [String: Any] {
    guard let p = ProcessInfo.processInfo.environment["FREDDAI_WIDGET_JSON"],
          let d = try? Data(contentsOf: URL(fileURLWithPath: p)),
          let o = try? JSONSerialization.jsonObject(with: d) as? [String: Any] else { return [:] }
    return o
  }
  var boardTitles: [String] { ((board["boards"] as? [[String: Any]]) ?? []).compactMap { $0["title"] as? String } }
  func boardID(forTitle t: String) -> String? {
    ((board["boards"] as? [[String: Any]]) ?? []).first { ($0["title"] as? String) == t }?["id"] as? String
  }
  var stateURL: URL { URL(fileURLWithPath: shots + "/state.json") }
  func loadState() -> [String: String] {
    (try? JSONSerialization.jsonObject(with: Data(contentsOf: stateURL)) as? [String: String]) ?? [:]
  }
  func saveState(_ k: String, _ v: String) {
    var st = loadState(); st[k] = v
    try? JSONSerialization.data(withJSONObject: st).write(to: stateURL)
  }

  enum Fam: String { case small, medium, large }
  struct W { let el: XCUIElement; let fam: Fam; let frame: CGRect }
  /// Freddai widgets on the visible Home Screen page.
  func widgets() -> [W] {
    var out: [W] = []
    var seen = Set<String>()
    let q = sb.otherElements.matching(NSPredicate(format: "label == %@", "Freddai"))
    for i in 0..<q.count {
      let el = q.element(boundBy: i)
      let f = el.frame
      guard f.width > 120, f.height > 120, f.minX >= -1, f.maxX <= 403 else { continue }
      let key = "\(Int(f.minX)),\(Int(f.minY)),\(Int(f.width)),\(Int(f.height))"
      if !seen.insert(key).inserted { continue }
      let fam: Fam = f.width < 220 ? .small : (f.height < 250 ? .medium : .large)
      out.append(W(el: el, fam: fam, frame: f))
    }
    return out.sorted { $0.frame.minY < $1.frame.minY || ($0.frame.minY == $1.frame.minY && $0.frame.minX < $1.frame.minX) }
  }
  func widget(_ fam: Fam) -> W? { widgets().first { $0.fam == fam } }
  func texts(_ w: W) -> [String] {
    let t = w.el.staticTexts
    return (0..<t.count).map { t.element(boundBy: $0).label }
  }
  func title(_ w: W) -> String { texts(w).first ?? "" }

  func pageInfo() -> (cur: Int, total: Int)? {
    let v = (sb.pageIndicators.firstMatch.value as? String) ?? ""
    let n = v.split(separator: " ").compactMap { Int($0) }
    return n.count == 2 ? (n[0], n[1]) : nil
  }
  func goToPage(_ n: Int) {
    for _ in 0..<10 {
      guard let p = pageInfo() else { return }
      if p.cur == n { return }
      if p.cur < n { sb.swipeLeft() } else { sb.swipeRight() }
      sleep(1)
    }
  }
  /// First Home Screen page: small+medium go here, large on page 2.
  func goToWorkPage() { goToPage(1) }

  /// Long-press a dock icon and choose "Edit Home Screen" (never long-press blank space: it can land on an icon's Remove App menu).
  @discardableResult
  func enterEditMode() -> Bool {
    let edit = sb.buttons["Edit"].firstMatch
    if edit.exists && edit.isHittable { return true }
    for _ in 0..<3 {
      sb.icons["Safari"].firstMatch.press(forDuration: 1.5)
      let item = sb.buttons["Edit Home Screen"].firstMatch
      if item.waitForExistence(timeout: 6) { item.tap(); if edit.waitForExistence(timeout: 6) { return true } }
      dismissAlert()
    }
    fail("could not enter Home Screen edit mode", dumpName: "edit-mode")
    return false
  }
  func leaveEditMode() {
    let done = sb.buttons["Done"].firstMatch
    if done.exists && done.isHittable { done.tap(); sleep(2) }
  }
  func openGallery(search: Bool = true) -> Bool {
    guard enterEditMode() else { return false }
    sb.buttons["Edit"].firstMatch.tap(); sleep(2)
    let add = sb.buttons["Add Widget"].firstMatch
    guard add.waitForExistence(timeout: 10) else { fail("no Add Widget in Edit menu", dumpName: "gallery-menu"); return false }
    add.tap()
    let sf = sb.searchFields.firstMatch
    guard sf.waitForExistence(timeout: 20) else { fail("no gallery search field", dumpName: "gallery-search"); return false }
    sf.tap(); sf.typeText("Freddai"); sleep(2)
    let cell = sb.cells["Freddai"].firstMatch
    guard cell.waitForExistence(timeout: 15) else { fail("Freddai not in gallery results", dumpName: "gallery-results"); return false }
    if search { shot("10b-gallery-search") }
    cell.tap(); sleep(3)
    return true
  }
  /// Adds the widget in the given family (0 small, 1 medium, 2 large) to the current page.
  func addWidget(index: Int) -> Bool {
    guard openGallery(search: false) else { return false }
    for _ in 0..<index { sb.swipeLeft(); sleep(1) }
    if index == 0 { shot("10-gallery") }
    let add = sb.buttons.matching(NSPredicate(format: "label CONTAINS %@", "Add Widget")).firstMatch
    guard add.waitForExistence(timeout: 10) else { fail("no Add Widget button", dumpName: "gallery-detail"); return false }
    add.tap(); sleep(3)
    leaveEditMode()
    return true
  }
  func removeAllWidgets() {
    goHome()
    guard let total = pageInfo()?.total else { return }
    for page in 1...total {
      goToPage(page)
      var guardN = 0
      while let w = widgets().first, guardN < 6 {
        guardN += 1
        w.el.press(forDuration: 1.5); sleep(2)
        let rm = sb.buttons["Remove Widget"].firstMatch
        guard rm.waitForExistence(timeout: 8) else { fail("no Remove Widget in context menu", dumpName: "remove-menu"); return }
        rm.tap()
        let confirm = sb.alerts.buttons["Remove"].firstMatch
        if confirm.waitForExistence(timeout: 8) { confirm.tap() } else { dump("remove-confirm-missing") }
        sleep(2)
        leaveEditMode()
      }
    }
  }

  // MARK: tour

  func test01_removeExistingThenGallery() {
    try? FileManager.default.removeItem(atPath: shots + "/notes.txt")
    try? FileManager.default.removeItem(at: stateURL)
    removeAllWidgets()
    goHome(); goToWorkPage()
    XCTAssertTrue(openGallery(), "gallery")
    leaveEditMode(); goHome()
  }

  func test02_addSmallMediumLarge() {
    goHome(); goToWorkPage()
    XCTAssertTrue(addWidget(index: 0)); XCTAssertTrue(addWidget(index: 1))
    shot("11-home-small-medium")
    let first = pageInfo()?.cur ?? 0
    // Large does not fit beside small+medium: put it on the next page.
    goToPage(first + 1)
    XCTAssertTrue(addWidget(index: 2))
    shot("12-home-large")
    dump("after-add")
  }

  /// Opens a widget's "Edit Widget" panel (waits for the intent UI to load).
  func openConfig(_ fam: Fam) -> Bool {
    guard let w = widget(fam) else { fail("no \(fam) widget on this page", dumpName: "no-\(fam)"); return false }
    w.el.press(forDuration: 1.5)
    let edit = sb.buttons["Edit Widget"].firstMatch
    guard edit.waitForExistence(timeout: 10) else { fail("no Edit Widget menu item", dumpName: "edit-widget-menu-\(fam)"); return false }
    edit.tap()
    guard sb.switches["Hide details"].firstMatch.waitForExistence(timeout: 40) else { fail("config panel did not load", dumpName: "config-\(fam)"); return false }
    return true
  }
  func closeConfig() {
    sb.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.06)).tap(); sleep(3)
  }
  var boardRowButton: XCUIElement { sb.cells.containing(.staticText, identifier: "Board").buttons.firstMatch }
  func choose(board t: String, shotPicker: String? = nil) -> Bool {
    let btn = boardRowButton
    guard btn.waitForExistence(timeout: 10) else { fail("no Board row", dumpName: "board-row"); return false }
    btn.tap()
    let cell = sb.cells.containing(.staticText, identifier: t).firstMatch
    guard cell.waitForExistence(timeout: 20) else { fail("board \(t) not in picker", dumpName: "picker"); return false }
    if let n = shotPicker { shot(n) }
    cell.tap(); sleep(3)
    return true
  }
  /// Waits for a widget of that family to show the given board title.
  func waitTitle(_ fam: Fam, _ t: String, timeout: TimeInterval = 40) -> Bool {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
      if let w = widget(fam), title(w) == t { return true }
      sleep(2)
    }
    return false
  }
  func configure(_ fam: Fam, board t: String, shotPicker: String? = nil) -> Bool {
    guard openConfig(fam), choose(board: t, shotPicker: shotPicker) else { return false }
    closeConfig()
    if !waitTitle(fam, t) { fail("\(fam) widget did not switch to \(t); shows \(widget(fam).map(title) ?? "none")", dumpName: "switch-\(fam)"); return false }
    markSeen(fam, t); saveState(fam.rawValue + "Title", t); saveState(fam.rawValue + "ID", boardID(forTitle: t) ?? "?")
    note("\(fam) widget -> \(t) (\(boardID(forTitle: t) ?? "?"))")
    return true
  }

  func test03_boardSwitching() {
    let t = boardTitles
    XCTAssertGreaterThanOrEqual(t.count, 5, "need >=5 boards in widget-boards.json")
    goHome(); goToPage(1)
    XCTAssertTrue(configure(.small, board: t[1], shotPicker: "13-picker"))
    XCTAssertTrue(configure(.medium, board: t[2]))
    shot("14-home-three-boards-a")
    goToPage(2)
    XCTAssertTrue(configure(.large, board: t[3]))
    shot("15-home-three-boards-b")
    goToPage(1)
    XCTAssertTrue(configure(.medium, board: t[4]))
    shot("16-switched")
  }

  /// The switch element spans the whole row; tap its right end where the thumb is.
  func toggleHideDetails() {
    sb.switches["Hide details"].firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.93, dy: 0.5)).tap(); sleep(1)
  }

  func test04_hideDetails() {
    goHome(); goToPage(1)
    guard openConfig(.small) else { return }
    toggleHideDetails()
    dump("hide-toggled-config")
    closeConfig()
    let hideEnd = Date().addingTimeInterval(45)
    while Date() < hideEnd, !(widget(.small).map { texts($0).contains("Details hidden") } ?? false) { sleep(3) }
    if !(widget(.small).map { texts($0).contains("Details hidden") } ?? false) { fail("small widget does not show Details hidden", dumpName: "hide-details") }
    shot("17-hide-details")
    guard openConfig(.small) else { return }
    toggleHideDetails()
    closeConfig(); sleep(5)
    XCTAssertFalse(widget(.small).map { texts($0).contains("Details hidden") } ?? true, "Hide details should be off again")
  }

  // MARK: deep links

  /// Taps a widget and returns what the app shows. Records widget board vs opened board.
  func tapWidgetAndInspect(_ fam: Fam, page: Int, shotName: String, cold: Bool) {
    let app = XCUIApplication(bundleIdentifier: appID)
    goHome(); goToPage(page)
    guard let w = widget(fam) else { fail("no \(fam) widget", dumpName: "dl-no-widget"); return }
    let shown = title(w)
    let id = loadState()[fam.rawValue + "ID"] ?? "?"
    w.el.tap()
    let alert = sb.alerts.firstMatch
    if alert.waitForExistence(timeout: 4), alert.label.contains("Open in") { note("note: system confirm alert appeared"); alert.buttons["Open"].tap() }
    let up = app.wait(for: .runningForeground, timeout: 60)
    // The app needs time to load the dashboard and open the board. A dashboard "board" Button with the same title
    // (the boards list) is NOT evidence: require a non-button element on screen (the opened board's region/title).
    let deadline = Date().addingTimeInterval(90)
    var found = false
    while Date() < deadline {
      let deny = sb.alerts.buttons["Don\u{2019}t Allow"].firstMatch
      if deny.exists { note("note: notification permission alert appeared (declined)"); deny.tap(); sleep(1) }
      let q = app.descendants(matching: .any).matching(NSPredicate(format: "(label == %@ OR label == %@) AND elementType != %d", shown, shown + ", region", XCUIElement.ElementType.button.rawValue))
      for i in 0..<min(q.count, 20) {
        let f = q.element(boundBy: i).frame
        if f.height > 0, f.minY >= 0, f.maxY <= 874, f.minX >= -1, f.maxX <= 403 { found = true; break }
      }
      if found { break }
      sleep(2)
    }
    sleep(2)
    shot(shotName)
    try? app.debugDescription.write(toFile: "\(shots)/debug/\(shotName)-app.txt", atomically: true, encoding: .utf8)
    note("DEEPLINK \(cold ? "cold" : "warm"): widget=\(fam) board='\(shown)' id=\(id) app-foreground=\(up) board-title-found-in-app=\(found)")
    XCTAssertTrue(up, "app did not come to foreground")
    XCTAssertTrue(found, "board '\(shown)' not visible in app after tap")
  }

  func test05_deepLinkWarm() {
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch(); sleep(8)
    tapWidgetAndInspect(.medium, page: 1, shotName: "18-deeplink-warm", cold: false)
  }

  func test06_deepLinkCold() {
    let app = XCUIApplication(bundleIdentifier: appID)
    goHome(); app.terminate(); sleep(2)
    tapWidgetAndInspect(.large, page: 2, shotName: "19-deeplink-cold", cold: true)
  }

  // MARK: stale / expired / unavailable (simulated by editing the shared file while the app is not running)

  var jsonPath: String { ProcessInfo.processInfo.environment["FREDDAI_WIDGET_JSON"] ?? "" }
  var backupPath: String { shots + "/boards.backup.json" }
  func backupJSON() {
    if !FileManager.default.fileExists(atPath: backupPath) { try? FileManager.default.copyItem(atPath: jsonPath, toPath: backupPath) }
  }
  func mutateJSON(_ f: (inout [String: Any]) -> Void) {
    backupJSON()
    guard var o = try? JSONSerialization.jsonObject(with: Data(contentsOf: URL(fileURLWithPath: jsonPath))) as? [String: Any] else { XCTFail("cannot read widget json"); return }
    f(&o)
    try? JSONSerialization.data(withJSONObject: o).write(to: URL(fileURLWithPath: jsonPath), options: .atomic)
  }
  func nowMs() -> Double { Date().timeIntervalSince1970 * 1000 }
  func syncedAtMs() -> Double { (board["syncedAt"] as? Double) ?? 0 }
  /// Forces a fresh timeline read. chronod re-serves a cached timeline for a (widget, configuration) pair it has already
  /// loaded in the last 2 hours, so an unchanged-config toggle does NOT re-read the file. Choosing a board this widget has
  /// not shown before is a new configuration and is always a fresh read.
  func seen(_ fam: Fam) -> [String] { (loadState()[fam.rawValue + "Seen"] ?? "").components(separatedBy: "|").filter { !$0.isEmpty } }
  func markSeen(_ fam: Fam, _ t: String) { saveState(fam.rawValue + "Seen", (seen(fam) + [t]).joined(separator: "|")) }
  /// A board title this widget has never shown (so choosing it is a never-seen configuration).
  func unseenBoard(_ fam: Fam) -> String { boardTitles.first { !seen(fam).contains($0) } ?? boardTitles.last ?? "" }
  func reload(_ fam: Fam) -> Bool {
    let t = unseenBoard(fam)
    guard openConfig(fam), choose(board: t) else { return false }
    closeConfig(); sleep(5)
    markSeen(fam, t)
    saveState(fam.rawValue + "Title", t); saveState(fam.rawValue + "ID", boardID(forTitle: t) ?? "?")
    return true
  }
  func waitText(_ fam: Fam, _ pred: (String) -> Bool, timeout: TimeInterval = 40) -> Bool {
    let end = Date().addingTimeInterval(timeout)
    while Date() < end {
      if let w = widget(fam), texts(w).contains(where: pred) { return true }
      sleep(3)
    }
    return false
  }
  func stopApp() { XCUIApplication(bundleIdentifier: appID).terminate(); sleep(2) }

  func test07a_staleOffline() {
    stopApp(); goHome(); goToPage(1)
    mutateJSON { $0["syncedAt"] = nowMs() - 45 * 60 * 1000 }
    note("SIMULATED: syncedAt backdated 45 min on real board data")
    XCTAssertTrue(reload(.small)); XCTAssertTrue(reload(.medium))
    XCTAssertTrue(waitText(.small) { $0.hasPrefix("Synced") }, "small should show the Synced line")
    XCTAssertTrue(waitText(.medium) { $0.contains("Synced") }, "medium should show the Synced line")
    shot("20-offline-stale")
  }

  func test07b_expired() {
    goHome(); goToPage(1)
    mutateJSON { $0["syncedAt"] = nowMs() - 8 * 24 * 3600 * 1000 }
    note("SIMULATED: syncedAt backdated 8 days on real board data")
    XCTAssertTrue(reload(.small)); XCTAssertTrue(reload(.medium))
    XCTAssertTrue(waitText(.small) { $0.contains("Open Freddai to refresh") }, "small should show expired message")
    shot("21-expired")
  }

  func test08_resyncRefreshesWidgets() {
    let app = XCUIApplication(bundleIdentifier: appID)
    let before = syncedAtMs()
    app.terminate(); app.launch()
    let t0 = Date()
    var after = before
    while Date().timeIntervalSince(t0) < 90, after <= before { sleep(3); after = syncedAtMs() }
    note("RESYNC: syncedAt before=\(Int(before)) after=\(Int(after)) (now=\(Int(nowMs()))), file rewritten after \(Int(Date().timeIntervalSince(t0)))s")
    XCTAssertGreaterThan(after, before, "app did not rewrite widget-boards.json within 90s")
    sleep(5)
    goHome(); goToPage(1)
    let fresh = waitText(.small, { $0.contains("Open Freddai to refresh") == false && widget(.small) != nil && !$0.hasPrefix("Offline") }, timeout: 60)
    let stillExpired = widget(.small).map { texts($0).contains("Open Freddai to refresh") } ?? false
    note("RESYNC widget small shows: \(widget(.small).map { texts($0).joined(separator: " | ") } ?? "none")")
    shot("22-resynced")
    if stillExpired || !fresh { fail("widgets still stale/expired 60s after the app rewrote the file (file syncedAt=\(Int(after)))", dumpName: "resync-stale") }
  }

  func test09a_unavailableBoard() {
    goHome(); goToPage(1)
    // Needs a board this widget has not shown yet, then remove it from the file and force a fresh read (new configuration).
    XCTAssertTrue(reload(.small))
    let t = loadState()["smallTitle"] ?? ""
    let id = boardID(forTitle: t) ?? ""
    stopApp()
    mutateJSON { o in o["boards"] = ((o["boards"] as? [[String: Any]]) ?? []).filter { ($0["id"] as? String) != id } }
    note("SIMULATED: removed board \(id) ('\(t)') from json")
    func hasBoard() -> Bool { ((board["boards"] as? [[String: Any]]) ?? []).contains { ($0["id"] as? String) == id } }
    note("09a: app state after stop=\(XCUIApplication(bundleIdentifier: appID).state.rawValue) (1=notRunning); board in file after edit=\(hasBoard())")
    guard openConfig(.small) else { return }
    toggleHideDetails(); closeConfig()
    let shown = waitText(.small) { $0.contains("no longer available") }
    note("09a: board in file after toggle=\(hasBoard()); small texts=\(widget(.small).map { texts($0).joined(separator: " | ") } ?? "none")")
    shot("23-unavailable")
    if !shown { fail("small should show no longer available", dumpName: "unavailable") }
  }

  func test09b_recovered() {
    let app = XCUIApplication(bundleIdentifier: appID)
    let before = syncedAtMs()
    app.terminate(); app.launch()
    let t0 = Date(); var after = before
    while Date().timeIntervalSince(t0) < 90, after <= before { sleep(3); after = syncedAtMs() }
    sleep(5); goHome(); goToPage(1)
    let want = loadState()["smallTitle"] ?? ""
    let ok = waitTitleSmall(want, timeout: 60)
    note("RECOVER: file rewritten=\(after > before); small widget title now '\(widget(.small).map(title) ?? "none")' expected '\(want)'")
    shot("24-recovered")
    // Turn Hide details back off (it was switched on to force the reload in test09a).
    if openConfig(.small) { toggleHideDetails(); closeConfig() }
    if !ok { fail("small widget did not recover to \(want) within 60s of the app rewriting the file", dumpName: "recover") }
    try? FileManager.default.removeItem(atPath: backupPath)
  }
  func waitTitleSmall(_ t: String, timeout: TimeInterval) -> Bool { waitTitle(.small, t, timeout: timeout) }

  func test10_darkMode() {
    goHome()
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .dark }
    sleep(3)
    goToPage(1); shot("25-dark-a")
    goToPage(2); shot("26-dark-b")
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    sleep(2); goToPage(1)
  }

  // MARK: final verification additions
  func test90_tapOpenAlert() {
    let alert = sb.alerts.firstMatch
    if alert.waitForExistence(timeout: 5), alert.label.contains("Open in") { alert.buttons["Open"].tap(); note("tapped Open on system alert") }
    else { note("no Open alert present") }
    sleep(10); shot("00-after-open-alert")
  }
  func test91_coldMedium() {
    let app = XCUIApplication(bundleIdentifier: appID)
    goHome(); app.terminate(); sleep(2)
    tapWidgetAndInspect(.medium, page: 1, shotName: "19-deeplink-cold-a", cold: true)
  }
  func test92_coldLarge() {
    let app = XCUIApplication(bundleIdentifier: appID)
    goHome(); app.terminate(); sleep(2)
    tapWidgetAndInspect(.large, page: 2, shotName: "19-deeplink-cold-b", cold: true)
  }
  func test93_homeShots() {
    goHome(); goToPage(1); shot("11-home-small-medium")
    goToPage(2); shot("12-home-large")
    note("home texts p2: " + (widget(.large).map { texts($0).joined(separator: " | ") } ?? "none"))
    goToPage(1)
    note("home texts p1 small: " + (widget(.small).map { texts($0).joined(separator: " | ") } ?? "none"))
    note("home texts p1 medium: " + (widget(.medium).map { texts($0).joined(separator: " | ") } ?? "none"))
  }
}
