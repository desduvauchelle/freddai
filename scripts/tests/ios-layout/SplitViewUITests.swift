import XCTest
import UIKit

/// Run with the offline fixture on a simulator whose screen can split (the unfolded folding iPhone):
///   FREDDAI_SIM_DEVICE=<udid> XCODEBUILD_EXTRA=-only-testing:CompanionLayoutUITests/SplitViewUITests bash scripts/test-ios-layout.sh --ui
/// Walks the option end to end: off by default (single pane) → on (chat left, workspace right) → a thread opened beside the chat →
/// typing with the keyboard up → off again (single pane, same composer frame as before). Screenshots land in output/split-view.
/// On a screen that cannot split it only checks that the option is not offered.
final class SplitViewUITests: XCTestCase {
  func testSplitViewToggle() throws {
    continueAfterFailure = true
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    // A folding iPhone simulator may be closed (cover display); open it. Other devices have no hinge.
    let hinge = XCUIDevice.shared.hinge
    let hingeWas = hinge?.angle
    hinge?.angle = .pi
    defer { if let hingeWas { hinge?.angle = hingeWas } }
    app.launch()
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = root.appendingPathComponent("output/split-view")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    var log = ""
    func capture(_ name: String) throws {
      sleep(2)
      try XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent(name + ".png"))
      try app.debugDescription.write(to: dir.appendingPathComponent(name + ".txt"), atomically: true, encoding: .utf8)
      let line = "\(name): window=\(app.windows.firstMatch.frame) web=\(app.webViews.firstMatch.frame) composer=\(app.textViews.firstMatch.exists ? app.textViews.firstMatch.frame : .zero)\n"
      log += line
      try log.write(to: dir.appendingPathComponent("frames.log"), atomically: true, encoding: .utf8)
    }
    sleep(3)
    if app.buttons["thread-collapse"].exists { app.buttons["thread-collapse"].tap() }
    // Master Chief is the full-screen conversation (threads opened from the Overview are sheets, which never split).
    // On the folding iPhone the page toggle is in the icon rail; elsewhere it is the header's segmented control.
    let railChief = app.buttons["home-page-chief"].firstMatch
    if railChief.waitForExistence(timeout: 15) { railChief.tap() } else { app.pageControl.buttons["Master Chief"].tap() }
    sleep(2)
    let window = app.windows.firstMatch.frame
    let composer = app.textViews.firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 8))
    let toggle = app.buttons["split-view-on"]
    let hide = app.buttons["split-view-off"]
    let origin = app.coordinate(withNormalizedOffset: .zero)
    // A tap on the transcript's margin puts the keyboard away.
    func dismissKeyboard() {
      for _ in 0..<2 where app.keyboards.firstMatch.exists {
        let limit = composer.frame
        let text = app.webViews.staticTexts.allElementsBoundByIndex.first { $0.frame.minY > 90 && $0.frame.maxY < limit.minY - 12 && $0.frame.maxX <= limit.maxX + 12 && $0.frame.width > 40 }
        if let text { text.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5)).tap() } else { origin.withOffset(CGVector(dx: limit.midX, dy: 120)).tap() }
        sleep(1)
      }
    }
    // Drafts survive relaunches; clear what an earlier run left so the screenshots show the empty composer.
    for _ in 0..<3 {
      guard let old = composer.value as? String, !old.isEmpty, old != (composer.placeholderValue ?? "Message") else { break }
      composer.coordinate(withNormalizedOffset: CGVector(dx: 0.7, dy: 0.85)).tap()
      composer.typeText(String(repeating: XCUIKeyboardKey.delete.rawValue, count: old.count))
    }
    dismissKeyboard()
    // The option is remembered across launches; start from "off" whatever an earlier run left.
    if hide.waitForExistence(timeout: 3) { hide.tap(); sleep(1) }
    // Master Chief → Overview on the wide screen: the filter, the assistant picker and the office all end left of the rail.
    let railOverview = app.buttons["home-page-overview"].firstMatch
    if railOverview.exists {
      try capture("0a-chief")
      railOverview.tap()
      try capture("0b-overview")
      let railX = railOverview.frame.minX
      for id in ["dashboard-scope", "dashboard-workspace", "dashboard-scroll"] {
        let element = app.descendants(matching: .any)[id].firstMatch
        if element.exists { XCTAssertLessThanOrEqual(element.frame.maxX, railX + 1, "\(id) ends left of the rail"); log += "overview \(id)=\(element.frame) railX=\(railX)\n" }
      }
      railChief.tap()
      sleep(2)
    }
    try capture("1-off")
    let offFrame = composer.frame
    guard window.width >= 600, window.height >= 480, window.width > window.height else {
      XCTAssertFalse(toggle.exists, "split view must not be offered on a \(window.size) screen")
      return
    }
    XCTAssertTrue(toggle.waitForExistence(timeout: 5), "the split view button is in the rail on the wide screen")
    XCTAssertGreaterThan(toggle.frame.minX, window.maxX - 84, "the rail is in the system's bar on the trailing edge")
    XCTAssertLessThan(offFrame.minX, 30, "the chat starts at the leading edge")
    XCTAssertLessThanOrEqual(offFrame.maxX, toggle.frame.minX, "the chat ends left of the rail")
    // Rail targets: at least 44 pt each, with a clear gap between neighbours.
    let railButtons = ["home-page-chief", "home-page-overview", "call-phone", "split-view-on", "home-menu"].map { app.descendants(matching: .any)[$0].firstMatch }.filter(\.exists)
    XCTAssertEqual(railButtons.count, 5, "chief, overview, call, split and menu are all in the rail")
    for (a, b) in zip(railButtons, railButtons.dropFirst()) {
      XCTAssertGreaterThanOrEqual(min(a.frame.width, a.frame.height), 43.9, "\(a.identifier): \(a.frame)")
      XCTAssertGreaterThanOrEqual(b.frame.minY - a.frame.maxY, 8, "gap between \(a.identifier) and \(b.identifier)")
    }
    log += "rail: " + railButtons.map { "\($0.identifier)=\($0.frame)" }.joined(separator: " ") + "\n"

    toggle.tap()
    XCTAssertTrue(hide.waitForExistence(timeout: 8), "the rail's split button now turns it off")
    sleep(1)
    try capture("2-on")
    let divider = app.otherElements["split-divider"]
    let onFrame = composer.frame
    XCTAssertLessThan(onFrame.maxX, window.midX + 60, "the chat is the narrower left pane")
    XCTAssertEqual(onFrame.minX, offFrame.minX, accuracy: 1)
    if divider.exists { log += "divider=\(divider.frame)\n" }
    let close = app.buttons["Close pane"]
    XCTAssertFalse(close.exists, "the pane's home view has no header")
    // The chat runs to the very top edge: no avatar header, and its first visible line starts at the top of the screen.
    let chatTop = app.webViews.staticTexts.allElementsBoundByIndex.filter { $0.frame.maxX <= onFrame.maxX + 20 && $0.frame.height > 8 && $0.frame.maxY > 0 }.map(\.frame.minY).min() ?? 999
    XCTAssertLessThan(chatTop, 40, "the chat's first visible line is at the top edge")
    log += "chat top=\(chatTop)\n"

    // The right pane is the Office view itself: the same native view the full-screen Office uses, only narrower. No switcher of its own.
    let paneRight = app.buttons["home-menu"].firstMatch.exists ? window.maxX - 84 : window.maxX
    let paneView = app.scrollViews["pane-dashboard-scroll"]
    XCTAssertTrue(paneView.waitForExistence(timeout: 8), "the native Office view is in the pane")
    XCTAssertEqual(paneView.frame.minX, onFrame.maxX, accuracy: 14, "it starts at the pane's left edge: \(paneView.frame)")
    XCTAssertEqual(paneView.frame.maxX, paneRight, accuracy: 2, "it ends at the rail: \(paneView.frame)")
    XCTAssertFalse(app.scrollViews["dashboard-scroll"].exists, "the full-screen instance is not on screen at the same time")
    for gone in ["Board", "Activity", "Notes", "Threads", "More views"] {
      XCTAssertTrue(app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label == %@", gone)).allElementsBoundByIndex.filter { $0.frame.minX > onFrame.maxX && $0.isHittable }.isEmpty, "the pane has no \(gone) control")
    }
    let scope = paneView.descendants(matching: .any)["dashboard-scope"].firstMatch
    XCTAssertTrue(scope.exists, "the Office view's own project filter is in the pane")
    func officeFrame() -> CGRect? { app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label BEGINSWITH 'Office'")).allElementsBoundByIndex.map(\.frame).filter { $0.minX > onFrame.maxX - 2 && $0.height > 80 }.max { $0.height < $1.height } }
    let slot = paneView.descendants(matching: .any)["dashboard-workspace"].firstMatch
    sleep(1)
    let office = officeFrame()
    XCTAssertNotNil(office, "the office is drawn in the pane")
    log += "pane view=\(paneView.frame) scope=\(scope.frame) slot=\(slot.exists ? slot.frame : .zero) office=\(office ?? .zero)\n"
    if let office, slot.exists {
      XCTAssertEqual(office.minY, slot.frame.minY, accuracy: 3, "the office sits in the view's slot")
      XCTAssertEqual(office.height, slot.frame.height, accuracy: 4, "the office fills the slot")
      XCTAssertEqual(office.width, slot.frame.width, accuracy: 3)
      XCTAssertGreaterThanOrEqual(office.minY, scope.frame.maxY - 1, "the filter and the office do not overlap")
    }
    try capture("pane-office-page")
    // The project picker: All projects, Workspaces, then the projects under one heading per workspace.
    scope.tap()
    sleep(1)
    try capture("pane-scope-menu")
    let all = app.buttons["All projects"].firstMatch
    if all.exists { all.tap() } else { origin.withOffset(CGVector(dx: 60, dy: 200)).tap() }
    sleep(1)
    // The view scrolls inside the pane and the office follows its slot; the chat does not move.
    let x = (onFrame.maxX + paneRight) / 2
    origin.withOffset(CGVector(dx: x, dy: window.height - 30)).press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: x, dy: window.height - 230)), withVelocity: .slow, thenHoldForDuration: 0.3)
    sleep(2)
    XCTAssertEqual(composer.frame.maxX, onFrame.maxX, accuracy: 1, "the chat did not move")
    if let before = office, let after = officeFrame(), slot.exists {
      XCTAssertLessThan(after.minY, before.minY - 60, "the Office view scrolled: \(before.minY) -> \(after.minY)")
      XCTAssertEqual(after.minY, slot.frame.minY, accuracy: 3, "the office followed its slot while scrolling")
      log += "after scroll: slot=\(slot.frame) office=\(after)\n"
    }
    try capture("pane-office-page-scrolled")
    origin.withOffset(CGVector(dx: x, dy: window.height - 300)).press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: x, dy: window.height - 30)), withVelocity: .fast, thenHoldForDuration: 0.3)
    sleep(2)

    // A thread link in the chat opens in the pane, not over the chat (fixture scenario thread-sheet-stack puts one in Master Chief's chat).
    let linkQuery = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS 'Open Chief task'"))
    // The link is the chat's last message; scroll the chat (left pane only) until it is on screen above the composer.
    func visibleLink() -> XCUIElement? { linkQuery.allElementsBoundByIndex.first { $0.frame.maxX <= onFrame.maxX + 20 && $0.frame.maxY < composer.frame.minY - 8 && $0.frame.minY > 60 } }
    dismissKeyboard()
    for round in 0..<16 where visibleLink() == nil && linkQuery.count > 0 {
      // Swipe on a message that is on screen in the chat (left pane), towards the link: it may be above or below what is showing.
      let limit = composer.frame
      let onScreen = app.webViews.staticTexts.allElementsBoundByIndex.first { $0.frame.minY > 110 && $0.frame.maxY < limit.minY - 30 && $0.frame.maxX <= limit.maxX + 12 && $0.frame.width > 40 }
      let above = linkQuery.firstMatch.frame.minY < 60
      log += "scroll \(round): link=\(linkQuery.firstMatch.frame) on=\(onScreen?.frame ?? .zero)\n"
      if let onScreen { if above { onScreen.swipeDown(velocity: .fast) } else { onScreen.swipeUp(velocity: .fast) } }
      else if above { origin.withOffset(CGVector(dx: limit.midX, dy: 140)).press(forDuration: 0.1, thenDragTo: origin.withOffset(CGVector(dx: limit.midX, dy: limit.minY - 40)), withVelocity: .fast, thenHoldForDuration: 0.1) }
      else { origin.withOffset(CGVector(dx: limit.midX, dy: limit.minY - 40)).press(forDuration: 0.1, thenDragTo: origin.withOffset(CGVector(dx: limit.midX, dy: 140)), withVelocity: .fast, thenHoldForDuration: 0.1) }
      sleep(1)
    }
    let link = visibleLink()
    if let link {
      link.tap()
      XCTAssertTrue(close.waitForExistence(timeout: 8), "the linked thread opened in the pane")
      XCTAssertGreaterThan(close.frame.minX, onFrame.maxX, "the close control is in the right pane")
      XCTAssertEqual(composer.frame.maxX, onFrame.maxX, accuracy: 1, "the chat did not move")
      try capture("3-link-in-pane")
      close.tap()
      sleep(1)
      XCTAssertFalse(close.exists, "close returned the pane to its home view")
      try capture("4-closed")
    } else {
      log += "no thread link in the chat (run with VITE_COMPANION_FIXTURE_SCENARIO=thread-sheet-stack)\n"
    }

    // A thread tapped in the pane's list opens in the pane too.
    dismissKeyboard()
    let row = app.webViews.buttons.matching(NSPredicate(format: "label CONTAINS 'Native drawer' OR label CONTAINS 'pricing page copy'")).allElementsBoundByIndex.first { $0.frame.minX > onFrame.maxX && $0.isHittable }
    if let row {
      log += "tapping pane row '\(row.label)'\n"
      row.tap()
      XCTAssertTrue(close.waitForExistence(timeout: 8), "the thread opened in the pane")
      XCTAssertEqual(composer.frame.maxX, onFrame.maxX, accuracy: 1, "the chat did not move")
      try capture("5-thread-in-pane")
      // The thread in the pane has its own composer; typing there works with the keyboard up.
      let paneField = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "elementType == %d OR elementType == %d", XCUIElement.ElementType.textView.rawValue, XCUIElement.ElementType.textField.rawValue)).allElementsBoundByIndex.first { $0.frame.minX > onFrame.maxX && $0.isHittable }
      if let paneField {
        paneField.tap()
        sleep(1)
        if !app.keyboards.firstMatch.exists { paneField.tap(); sleep(1) }
        paneField.typeText("Typed in the right pane")
        try capture("6-pane-keyboard")
        let keyboard = app.keyboards.firstMatch
        if keyboard.exists { XCTAssertLessThanOrEqual(paneField.frame.maxY, keyboard.frame.minY + 1, "the pane's composer is above the keyboard") }
        dismissKeyboard()
        log += "pane composer value=\(String(describing: paneField.value)) frame=\(paneField.frame)\n"
      } else {
        log += "no composer found in the pane thread\n"
      }
    } else {
      log += "no web thread row in the pane (its home is the native Office view; threads open from it as they do in the full view)\n"
    }

    // Typing in the chat with the keyboard up: the composer stays in its pane and above the keyboard.
    composer.tap()
    composer.typeText("Draft kept across fold")
    // Drafts survive relaunches, so an earlier run's text may precede what was just typed.
    let draft = composer.value as? String
    XCTAssertTrue(draft?.hasSuffix("Draft kept across fold") == true)
    try capture("7-chat-keyboard")
    let keyboard = app.keyboards.firstMatch
    if keyboard.exists {
      XCTAssertLessThanOrEqual(composer.frame.maxY, keyboard.frame.minY + 1, "the composer is not covered by the keyboard")
    } else {
      log += "no software keyboard shown (hardware keyboard connected in the simulator)\n"
    }
    XCTAssertEqual(composer.frame.maxX, onFrame.maxX, accuracy: 1)

    // Fold (cover display, single pane) and unfold: the draft survives and the split comes back.
    if let hinge {
      hinge.angle = 0
      try capture("8a-folded")
      XCTAssertFalse(hide.exists, "folded: single pane")
      XCTAssertEqual(composer.value as? String, draft)
      XCTAssertLessThan(composer.frame.maxX, app.windows.firstMatch.frame.maxX - 60, "folded: the composer ends at the vertical bar")
      hinge.angle = .pi
      XCTAssertTrue(hide.waitForExistence(timeout: 8), "unfolded: the split is back")
      try capture("8b-unfolded")
      XCTAssertEqual(composer.value as? String, draft)
    }
    // Held upright the unfolded screen is one column; turning back restores the split and the draft.
    XCUIDevice.shared.orientation = .landscapeLeft
    try capture("9-rotated")
    log += "rotated: window=\(app.windows.firstMatch.frame) split-off.exists=\(hide.exists) close.exists=\(close.exists)\n"
    XCTAssertEqual(composer.value as? String, draft)
    XCUIDevice.shared.orientation = .portrait
    sleep(2)

    // Off: the single-pane layout again.
    XCTAssertTrue(hide.waitForExistence(timeout: 5))
    hide.tap()
    XCTAssertTrue(toggle.waitForExistence(timeout: 8), "split is off again")
    try capture("10-off-again")
    XCTAssertEqual(composer.frame.minX, offFrame.minX, accuracy: 1)
    XCTAssertEqual(composer.frame.maxX, offFrame.maxX, accuracy: 1)
    XCTAssertEqual(composer.value as? String, draft)

    // Remembered across launches.
    toggle.tap()
    XCTAssertTrue(hide.waitForExistence(timeout: 8))
    app.terminate()
    app.launch()
    sleep(4)
    try capture("11-relaunch")
    log += "after relaunch: hide.exists=\(hide.exists) toggle.exists=\(toggle.exists)\n"
    try log.write(to: dir.appendingPathComponent("frames.log"), atomically: true, encoding: .utf8)
  }

  /// Cover display (folded): the home toggle and the call button are in the system's vertical bar, not the header; nothing overlaps the composer.
  /// Skipped on devices without a hinge. Screenshots land in output/cover-display.
  func testCoverDisplayHeaderInVerticalBar() throws {
    continueAfterFailure = true
    guard let hinge = XCUIDevice.shared.hinge else { throw XCTSkip("no hinge on this device") }
    let hingeWas = hinge.angle
    hinge.angle = 0
    defer { hinge.angle = hingeWas }
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.launch()
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = root.appendingPathComponent("output/cover-display")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    var log = ""
    func capture(_ name: String) throws {
      sleep(2)
      try XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent(name + ".png"))
      try app.debugDescription.write(to: dir.appendingPathComponent(name + ".txt"), atomically: true, encoding: .utf8)
      log += "\(name): window=\(app.windows.firstMatch.frame) composer=\(app.textViews.firstMatch.exists ? app.textViews.firstMatch.frame : .zero) chief=\(app.buttons["home-page-chief"].firstMatch.exists ? app.buttons["home-page-chief"].firstMatch.frame : .zero) overview=\(app.buttons["home-page-overview"].firstMatch.exists ? app.buttons["home-page-overview"].firstMatch.frame : .zero) call=\(app.descendants(matching: .any)["call-phone"].firstMatch.exists ? app.descendants(matching: .any)["call-phone"].firstMatch.frame : .zero)\n"
      try log.write(to: dir.appendingPathComponent("frames.log"), atomically: true, encoding: .utf8)
    }
    sleep(4)
    if app.buttons["thread-collapse"].exists { app.buttons["thread-collapse"].tap() }
    let window = app.windows.firstMatch.frame
    try capture("1-home")
    let chief = app.buttons["home-page-chief"].firstMatch
    let overview = app.buttons["home-page-overview"].firstMatch
    XCTAssertTrue(chief.waitForExistence(timeout: 8), "the Master Chief button exists")
    XCTAssertTrue(overview.exists, "the Overview button exists")
    XCTAssertFalse(app.segmentedControls["dashboard-page-control"].exists, "the header toggle is gone on the cover display")
    overview.tap()
    try capture("2-overview")
    // Nothing of the Overview runs under the rail: the filter, the assistant picker and the office end where the system's bar starts.
    for id in ["dashboard-scope", "dashboard-workspace", "dashboard-scroll"] {
      let element = app.descendants(matching: .any)[id].firstMatch
      if element.exists { XCTAssertLessThanOrEqual(element.frame.maxX, overview.frame.minX + 1, "\(id) ends left of the rail"); log += "overview \(id)=\(element.frame) railX=\(overview.frame.minX)\n" }
    }
    chief.tap()
    let composer = app.textViews.firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 10), "Master Chief opened from the rail button")
    try capture("3-chief")
    // The chat starts at the very top edge: no avatar band above the messages.
    let chatTop = app.webViews.staticTexts.allElementsBoundByIndex.filter { $0.frame.height > 8 && $0.frame.maxY > 0 && $0.frame.maxY < composer.frame.minY }.map(\.frame.minY).min() ?? 999
    XCTAssertLessThan(chatTop, 40, "the chat's first visible line is at the top edge")
    log += "cover chat top=\(chatTop)\n"
    // With no avatar, a second tap on the rail's Master Chief button opens its sections; another closes them.
    chief.tap()
    let boardTab = app.webViews.buttons["Board"].firstMatch
    XCTAssertTrue(boardTab.waitForExistence(timeout: 6), "a second tap on Master Chief opens its sections")
    try capture("3b-chief-sections")
    chief.tap()
    sleep(1)
    XCTAssertFalse(boardTab.isHittable, "a third tap closes them")
    let call = app.descendants(matching: .any)["call-phone"].firstMatch
    for (name, element) in [("chief", chief), ("overview", overview), ("call", call)] where element.exists {
      let f = element.frame
      XCTAssertGreaterThanOrEqual(f.minX, composer.frame.maxX, "\(name) is in the vertical bar, right of the chat column: \(f)")
      XCTAssertLessThanOrEqual(f.maxX, window.maxX + 0.5, "\(name) is on screen")
      XCTAssertFalse(f.intersects(composer.frame), "\(name) does not overlap the composer")
      XCTAssertGreaterThanOrEqual(min(f.width, f.height), 43.9, "\(name) is a 44 pt rail target: \(f)")
    }
    XCTAssertTrue(call.exists, "the call button exists")
    composer.tap()
    try capture("4-chief-keyboard")
    overview.tap()
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "Overview opened from the rail button")
    // Prefer the fixture thread that has queued messages: its queue bar must share the composer's edges, clear of the rail.
    let queued = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@ AND label CONTAINS %@", "dashboard-thread-", "Queue follow-ups")).firstMatch
    let thread = queued.waitForExistence(timeout: 8) ? queued : app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")).firstMatch
    if thread.waitForExistence(timeout: 8) {
      for _ in 0..<8 where !thread.isHittable { app.scrollViews["dashboard-scroll"].swipeUp(velocity: .slow) }
      let threadLabel = thread.label
      thread.tap()
      try capture("5-thread")
      let field = app.textViews.firstMatch
      let items = app.webViews.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS 'Also update the spec' OR label CONTAINS 'queued' OR label CONTAINS 'Queued'")).allElementsBoundByIndex.filter { $0.frame.width > 0 }
      log += "queue thread=\(threadLabel) field=\(field.exists ? field.frame : .zero) queue=\(items.map { "\($0.elementType.rawValue):\($0.frame)" })\n"
      for item in items { XCTAssertLessThanOrEqual(item.frame.maxX, window.maxX - 84 + 1, "the queue bar ends left of the rail: \(item.frame)") }
      try log.write(to: dir.appendingPathComponent("frames.log"), atomically: true, encoding: .utf8)
    }
  }

  /// Any device: the Master Chief → Overview (Virtual Office) switch, as screenshots in output/home-switch. On a device with the icon rail the
  /// switch is the rail's buttons; elsewhere it is the header's page control, and the Overview keeps its full width.
  func testHomeSwitchScreenshots() throws {
    continueAfterFailure = true
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.launch()
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = root.appendingPathComponent("output/home-switch")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    sleep(4)
    if app.buttons["thread-collapse"].exists { app.buttons["thread-collapse"].tap() }
    let window = app.windows.firstMatch.frame
    let tag = "\(Int(window.width))x\(Int(window.height))"
    var log = ""
    func capture(_ name: String) throws {
      sleep(2)
      try XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("\(tag)-\(name).png"))
      try app.debugDescription.write(to: dir.appendingPathComponent("\(tag)-\(name).txt"), atomically: true, encoding: .utf8)
    }
    let railChief = app.buttons["home-page-chief"].firstMatch, railOverview = app.buttons["home-page-overview"].firstMatch
    let rail = railChief.waitForExistence(timeout: 8)
    if rail { railChief.tap() } else { app.pageControl.buttons["Master Chief"].tap() }
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 10), "Master Chief is showing")
    try capture("1-chief")
    // Sending puts the keyboard away on a phone: the message is readable above the composer straight after.
    let field = app.textViews.firstMatch
    field.tap()
    if app.keyboards.firstMatch.waitForExistence(timeout: 5) {
      let sent = "Keyboard goes away \(Int(Date().timeIntervalSince1970) % 10000)"
      field.typeText(sent)
      try capture("1b-typing")
      let send = app.buttons.matching(NSPredicate(format: "label == %@ OR identifier == %@", "Send", "composer-send")).firstMatch
      XCTAssertTrue(send.waitForExistence(timeout: 5), "the send button exists")
      send.tap()
      sleep(2)
      let phone = UIDevice.current.userInterfaceIdiom == .phone
      if phone { XCTAssertFalse(app.keyboards.firstMatch.exists, "the keyboard is hidden after send") }
      let message = app.webViews.staticTexts.matching(NSPredicate(format: "label CONTAINS %@", sent)).firstMatch
      XCTAssertTrue(message.waitForExistence(timeout: 8), "the sent message is in the chat")
      XCTAssertLessThanOrEqual(message.frame.maxY, field.frame.minY + 1, "the sent message is visible above the composer")
      try capture("1c-after-send")
      log += "\(tag) after send: keyboard=\(app.keyboards.firstMatch.exists) message=\(message.frame) field=\(field.frame)\n"
    } else { XCTFail("the software keyboard did not open") }
    if rail { railOverview.tap() } else { app.pageControl.buttons["Overview"].tap() }
    try capture("2-overview")
    let scroll = app.descendants(matching: .any)["dashboard-scroll"].firstMatch, scope = app.descendants(matching: .any)["dashboard-scope"].firstMatch, office = app.descendants(matching: .any)["dashboard-workspace"].firstMatch
    XCTAssertTrue(scroll.waitForExistence(timeout: 8), "the Overview is showing")
    log += "\(tag) rail=\(rail) scroll=\(scroll.frame) scope=\(scope.exists ? scope.frame : .zero) office=\(office.exists ? office.frame : .zero) railOverview=\(rail ? railOverview.frame : .zero)\n"
    if rail {
      XCTAssertLessThanOrEqual(scroll.frame.maxX, railOverview.frame.minX + 1, "the Overview ends left of the rail")
      if scope.exists { XCTAssertFalse(scope.frame.intersects(railOverview.frame), "the filter is clear of the rail's office button") }
    } else {
      XCTAssertEqual(scroll.frame.width, window.width, accuracy: 1, "without the rail the Overview keeps the full width")
    }
    try log.write(to: dir.appendingPathComponent("\(tag)-frames.log"), atomically: true, encoding: .utf8)
  }

  /// Every screen state of the device, as screenshots in output/orientation-tour: folded and unfolded (folding iPhone), upright and landscape.
  /// In each it walks Master Chief → Overview → a thread → back, and checks that nothing of the page or the composer runs under the icon rail.
  func testOrientationTour() throws {
    continueAfterFailure = true
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    let hinge = XCUIDevice.shared.hinge
    let hingeWas = hinge?.angle
    defer { if let hingeWas { hinge?.angle = hingeWas }; XCUIDevice.shared.orientation = .portrait }
    app.launch()
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = root.appendingPathComponent("output/orientation-tour")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    sleep(4)
    var log = ""
    let folds: [(CGFloat?, String)] = hinge == nil ? [(nil, "")] : [(0, "folded-"), (.pi, "unfolded-")]
    for (angle, foldName) in folds {
      if let angle { hinge?.angle = angle; sleep(3) }
      for (orientation, turn) in [(UIDeviceOrientation.portrait, "upright"), (.landscapeLeft, "landscape")] {
        XCUIDevice.shared.orientation = orientation
        sleep(3)
        // A thread is a sheet on every device: swipe it down from its top row.
        func closeSheet() {
          let frame = app.windows.firstMatch.frame, origin = app.coordinate(withNormalizedOffset: .zero)
          let grabber = app.buttons["SheetGrabber"].firstMatch, call = app.buttons["call-phone"].firstMatch
          let y = grabber.exists ? grabber.frame.midY : call.exists ? call.frame.midY : frame.minY + 80
          // Drag from inside the sheet (it is a centred card on wide screens), just beside the grabber.
          let x = grabber.exists ? grabber.frame.minX - 30 : frame.midX * 0.6
          origin.withOffset(CGVector(dx: x, dy: y)).press(forDuration: 0.05, thenDragTo: origin.withOffset(CGVector(dx: x, dy: frame.maxY - 6)), withVelocity: .fast, thenHoldForDuration: 0)
          sleep(2)
        }
        if app.buttons["SheetGrabber"].firstMatch.exists { closeSheet() }
        let window = app.windows.firstMatch.frame
        let tag = "\(foldName)\(turn)-\(Int(window.width))x\(Int(window.height))"
        func capture(_ name: String) throws {
          sleep(2)
          try XCUIScreen.main.screenshot().pngRepresentation.write(to: dir.appendingPathComponent("\(tag)-\(name).png"))
          try app.debugDescription.write(to: dir.appendingPathComponent("\(tag)-\(name).txt"), atomically: true, encoding: .utf8)
        }
        let railChief = app.buttons["home-page-chief"].firstMatch, railOverview = app.buttons["home-page-overview"].firstMatch
        let rail = railChief.waitForExistence(timeout: 4)
        let control = app.pageControl
        guard rail || control.waitForExistence(timeout: 4) else { log += "\(tag): no home switch found\n"; try capture("0-unknown"); continue }
        if rail { railChief.tap() } else { control.buttons["Master Chief"].tap() }
        let field = app.textViews.firstMatch
        XCTAssertTrue(field.waitForExistence(timeout: 10), "\(tag): Master Chief is showing")
        try capture("1-chief")
        // The rail is on the trailing edge, or on the leading edge when the folded phone is held sideways; either way nothing runs under it.
        func clear(_ frame: CGRect, _ what: String) {
          let r = railChief.frame
          XCTAssertTrue(frame.maxX <= r.minX + 1 || frame.minX >= r.maxX - 1, "\(tag): \(what) \(frame) is clear of the rail \(r)")
        }
        if rail, field.exists { clear(field.frame, "the composer") }
        if rail { railOverview.tap() } else { control.buttons["Overview"].tap() }
        let scroll = app.descendants(matching: .any)["dashboard-scroll"].firstMatch
        XCTAssertTrue(scroll.waitForExistence(timeout: 8), "\(tag): the Overview is showing")
        // Start each state from the top of the Overview, where the filter and the office are.
        for _ in 0..<4 { let top = app.descendants(matching: .any)["dashboard-scope"].firstMatch; if !top.exists || top.frame.minY > 0 { break }; app.scrollViews["dashboard-scroll"].swipeDown(velocity: .fast) }
        try capture("2-overview")
        let scope = app.descendants(matching: .any)["dashboard-scope"].firstMatch
        if rail {
          clear(scroll.frame, "the Overview")
          if scope.exists { XCTAssertFalse(scope.frame.intersects(railOverview.frame), "\(tag): the filter is clear of the rail") }
        }
        log += "\(tag): rail=\(rail) railChief=\(rail ? railChief.frame : .zero) field=\(field.exists ? field.frame : .zero) scroll=\(scroll.frame) scope=\(scope.exists ? scope.frame : .zero)\n"
        let thread = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")).firstMatch
        if thread.waitForExistence(timeout: 5) {
          // The Overview keeps its scroll position across rotations; bring the row on screen from either side.
          func onScreen() -> Bool { let f = thread.frame; return f.minY > 60 && f.maxY < window.maxY - 60 }
          for _ in 0..<6 where !onScreen() { if thread.frame.minY <= 60 { app.scrollViews["dashboard-scroll"].swipeDown(velocity: .slow) } else { app.scrollViews["dashboard-scroll"].swipeUp(velocity: .slow) } }
          if onScreen() {
            thread.tap()
            try capture("3-thread")
            closeSheet()
            XCTAssertTrue(thread.waitForExistence(timeout: 5) && thread.isHittable, "\(tag): swiping the thread down returns to the Overview")
          }
        }
        try log.write(to: dir.appendingPathComponent("frames-\(Int(window.width))x\(Int(window.height)).log"), atomically: true, encoding: .utf8)
      }
      XCUIDevice.shared.orientation = .portrait
      sleep(2)
    }
  }
}
