import XCTest

/// Voice calls on iPhone and iPad: the phone button on Home opens Master Chief and starts the call there; the call controls
/// replace that thread's composer in place. Screenshots: $FREDDAI_CALL_DIR (default /tmp), named ios-call-<device>-<step>.png.
final class CallInPlaceUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  override func setUp() { continueAfterFailure = true }

  private func shoot(_ name: String) {
    sleep(2)
    let dir = ProcessInfo.processInfo.environment["FREDDAI_CALL_DIR"] ?? "/tmp"
    let idiom = UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone"
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/ios-call-\(idiom)-\(name).png"))
  }

  /// Uses the just-listen-call fixture so navigation and OS backgrounding need no live agent or microphone.
  func testActiveCallFollowsOverviewAndAppSwitch() throws {
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate()
    app.launch()
    XCTAssertTrue(app.showOverview())
    app.buttons["Start call"].firstMatch.tap()
    let controls = app.otherElements["call-controls"]
    XCTAssertTrue(controls.waitForExistence(timeout: 20))
    let listen = app.buttons["call-listen"]
    XCTAssertTrue(listen.exists)
    listen.tap()
    XCTAssertEqual(listen.value as? String, "On")

    let close = app.buttons["Close conversation"].firstMatch
    if close.exists { close.tap() }
    // The slim bar is too close to the screen's edge to swipe on: pull the sheet down by its top instead.
    else if UIDevice.current.userInterfaceIdiom == .phone { app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.2)).press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.95))) }
    else { controls.swipeDown(velocity: .fast) }
    let returnToCall = app.staticTexts["active-call-return"].firstMatch
    XCTAssertTrue(returnToCall.waitForExistence(timeout: 15), "The Overview header lost the active call.")
    // The header indicator learns the phase from the web layer a moment after the tap; wait for it instead of reading a snapshot.
    let phaseDeadline = Date().addingTimeInterval(6)
    while !returnToCall.label.contains("Just listening") && Date() < phaseDeadline { usleep(250_000) }
    XCTAssertTrue(returnToCall.label.contains("Just listening"), "active-call-return label was: \(returnToCall.label)")
    let attachment = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    attachment.name = "Overview active call"
    attachment.lifetime = .keepAlways
    add(attachment)

    XCUIDevice.shared.press(.home)
    let settings = XCUIApplication(bundleIdentifier: "com.apple.Preferences")
    settings.activate()
    XCTAssertTrue(settings.wait(for: .runningForeground, timeout: 10))
    XCTAssertTrue(app.wait(for: .runningBackground, timeout: 5) || app.state == .runningBackgroundSuspended)
    app.activate()
    XCTAssertTrue(returnToCall.waitForExistence(timeout: 10))
    returnToCall.tap()
    XCTAssertTrue(controls.waitForExistence(timeout: 15))
    XCTAssertEqual(listen.value as? String, "On", "Returning restarted the call or dropped Just listen.")
    app.buttons["call-end"].tap()
    XCTAssertTrue(controls.waitForNonExistence(timeout: 8))
  }

  func testCallControlsReplaceComposer() {
    addUIInterruptionMonitor(withDescription: "mic") { alert in
      for label in ["Allow", "OK", "Allow While Using App"] where alert.buttons[label].firstMatch.exists { alert.buttons[label].firstMatch.tap(); return true }
      return false
    }
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch()
    sleep(4)
    XCTAssertTrue(app.showOverview(), "dashboard did not appear")
    shoot("1-home")
    app.buttons["Start call"].firstMatch.tap()
    app.tap()  // lets the interruption monitor answer a mic prompt
    sleep(4)
    shoot("2-after-home-phone")
    let controls = app.otherElements["call-controls"]
    print("CALLFACT home-phone call-controls exists=\(controls.waitForExistence(timeout: 8)) end=\(app.buttons["call-end"].exists) mute=\(app.buttons["call-mute"].exists) error=\(app.staticTexts["call-error"].exists)")
    shoot("3-call-controls")
    // Icon-only buttons: reachable by accessibility id and label, Just listen toggles on (ear filled, status "Just listening") and back off.
    let listen = app.buttons["call-listen"]
    print("CALLFACT icon-only listen=\(listen.exists) label=\(listen.label) speak=\(app.buttons["call-speak"].label) mute=\(app.buttons["call-mute"].label) end=\(app.buttons["call-end"].label)")
    XCTAssertEqual(listen.label, "Just listen")
    XCTAssertEqual(app.buttons["call-mute"].label, "Mute")
    XCTAssertEqual(app.buttons["call-end"].label, "End call")
    if listen.exists {
      listen.tap(); sleep(2)
      print("CALLFACT just-listen on value=\(listen.value as? String ?? "nil") preview=\(app.staticTexts["call-listen-preview"].exists)")
      XCTAssertEqual(listen.value as? String, "On")
      // The iPhone bar has no text; the word count is on the iPad card only.
      if UIDevice.current.userInterfaceIdiom == .pad { XCTAssertTrue(app.staticTexts["call-listen-preview"].exists, "word-count preview missing while Just listen is on") }
      shoot("3-listen-on")
      do { let png = XCUIScreen.main.screenshot().pngRepresentation; let dir = ProcessInfo.processInfo.environment["FREDDAI_CALL_DIR"] ?? "/tmp"; try? png.write(to: URL(fileURLWithPath: "\(dir)/ios-call3-\(UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone").png")) }
      listen.tap()
      let offDeadline = Date().addingTimeInterval(8)
      while (listen.value as? String) != "Off" && Date() < offDeadline { usleep(250_000) }
      XCTAssertEqual(listen.value as? String, "Off")
    }
    if app.buttons["call-end"].exists { app.buttons["call-end"].tap(); sleep(2); shoot("4-after-end") }
  }
  /// The iPhone's slim bar through real taps (just-listen-call fixture): one 44 pt line, the chevron's options, mute, ear and hang up.
  func testSlimBarControlsOnPhone() throws {
    try XCTSkipIf(UIDevice.current.userInterfaceIdiom == .pad, "the slim bar is iPhone only")
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch(); sleep(4)
    XCTAssertTrue(app.showOverview())
    app.buttons["Start call"].firstMatch.tap()
    XCTAssertTrue(app.otherElements["call-controls"].waitForExistence(timeout: 20))
    let ids = ["call-mute", "call-listen", "call-attach", "call-options", "call-end"]
    for id in ids { XCTAssertTrue(app.buttons[id].waitForExistence(timeout: 8) && app.buttons[id].isHittable, id) }
    let mids = ids.map { app.buttons[$0].frame.midY }
    XCTAssertLessThanOrEqual(mids.max()! - mids.min()!, 1, "one line: \(mids)")
    XCTAssertFalse(app.buttons["call-speak"].exists && app.buttons["call-speak"].isHittable, "options start closed")
    shoot("slim-1-bar")
    app.buttons["call-options"].tap()
    XCTAssertTrue(app.buttons["call-speak"].waitForExistence(timeout: 4)); XCTAssertTrue(app.buttons["call-speak"].isHittable)
    XCTAssertLessThan(app.buttons["call-speak"].frame.maxY, app.buttons["call-mute"].frame.minY)
    shoot("slim-2-options")
    app.buttons["call-options"].tap(); sleep(1)
    XCTAssertFalse(app.buttons["call-speak"].exists && app.buttons["call-speak"].isHittable, "chevron closes the options")
    let mute = app.buttons["call-mute"], before = mute.label
    mute.tap(); sleep(1); XCTAssertNotEqual(mute.label, before, "mute did not toggle"); shoot("slim-3-muted")
    mute.tap(); sleep(1); XCTAssertEqual(mute.label, before)
    app.buttons["call-attach"].tap(); sleep(1); shoot("slim-4-plus")
    app.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.2)).tap(); sleep(1)
    app.buttons["call-end"].tap()
    XCTAssertTrue(app.otherElements["call-controls"].waitForNonExistence(timeout: 8))
  }

  /// The end of the chat scrolls clear of the slim bar (any scripted call fixture; Master Chief's last item is a card with buttons).
  func testChatEndClearsTheSlimBar() throws {
    try XCTSkipIf(UIDevice.current.userInterfaceIdiom == .pad, "the slim bar is iPhone only")
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch(); sleep(4)
    XCTAssertTrue(app.showOverview())
    app.buttons["Start call"].firstMatch.tap()
    let bar = app.buttons["call-mute"]
    XCTAssertTrue(bar.waitForExistence(timeout: 20)); sleep(3)
    func lowest() -> CGFloat { app.webViews.buttons.allElementsBoundByIndex.filter { $0.frame.height > 20 && !$0.label.hasPrefix("FX") }.map(\.frame.maxY).max() ?? -1 }
    print("CALLFACT chat end on open: lowest=\(lowest()) barTop=\(bar.frame.minY)")
    shoot("slim-5-open")
    let from = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.75)), to = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.4))
    for _ in 0..<4 { from.press(forDuration: 0.05, thenDragTo: to) }
    sleep(1)
    print("CALLFACT chat end scrolled: lowest=\(lowest()) barTop=\(bar.frame.minY)")
    shoot("slim-6-end")
    XCTAssertGreaterThan(lowest(), 0); XCTAssertLessThanOrEqual(lowest(), bar.frame.minY, "the last buttons stay under the bar")
    app.buttons["call-end"].tap()
  }

  /// "Just listen" through the real native ear button, offline: needs the fixture built with VITE_COMPANION_FIXTURE_SCENARIO=just-listen-call
  /// (a scripted call engine: no microphone, no Mac, no audio). Reads the fixture's `FXSTATE` / `FXSENT` lines from the page.
  func testJustListenSendsOneMessageWhenSettled() {
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch()
    sleep(4)
    XCTAssertTrue(app.showOverview(), "dashboard did not appear")
    app.buttons["Start call"].firstMatch.tap()
    XCTAssertTrue(app.otherElements["call-controls"].waitForExistence(timeout: 20), "call controls did not appear")
    func fx(_ prefix: String) -> String {
      let q = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch
      return q.exists ? q.label : ""
    }
    func field(_ name: String) -> Int {
      let state = fx("FXSTATE"); guard let r = state.range(of: "\(name)=") else { return -1 }
      return Int(state[r.upperBound...].prefix { $0.isNumber }) ?? -1
    }
    func waitUntil(_ seconds: TimeInterval, _ cond: () -> Bool) -> Bool {
      let end = Date().addingTimeInterval(seconds)
      while Date() < end { if cond() { return true }; usleep(200_000) }
      return cond()
    }
    if fx("FXSTATE").isEmpty { sleep(5) }
    if fx("FXSTATE").isEmpty { print("CALLFACT tree \(app.debugDescription)") }
    XCTAssertTrue(waitUntil(15) { !fx("FXSTATE").isEmpty }, "fixture call script is not running (build with VITE_COMPANION_FIXTURE_SCENARIO=just-listen-call)")
    let listen = app.buttons["call-listen"]
    XCTAssertTrue(listen.waitForExistence(timeout: 10))
    XCTAssertEqual(listen.label, "Just listen")
    listen.tap()                       // the real control: turns Just listen on and starts the scripted speech
    XCTAssertTrue(waitUntil(5) { listen.label == "Send" }, "ear button did not become Send")
    XCTAssertEqual(listen.value as? String, "On")
    // Three whole phrases, with pauses between them: nothing may be sent, no reply may start.
    XCTAssertTrue(waitUntil(40) { field("heard") >= 3 }, "scripted phrases did not arrive: \(fx("FXSTATE"))")
    XCTAssertEqual(field("sends"), 0, "something was sent while Just listen was on: \(fx("FXSTATE"))")
    XCTAssertEqual(field("replies"), 0)
    XCTAssertTrue(fx("FXSENT").isEmpty)
    // Send while the next phrase is still being spoken.
    XCTAssertTrue(waitUntil(20) { fx("FXSTATE").contains("engine=speech") }, "no phrase in flight: \(fx("FXSTATE"))")
    let heardAtSend = field("heard")
    listen.tap()
    print("CALLFACT send tapped at heard=\(heardAtSend) state=\(fx("FXSTATE"))")
    XCTAssertTrue(waitUntil(20) { field("sends") >= 1 }, "nothing was sent after Send: \(fx("FXSTATE"))")
    sleep(8)                           // a second message or a late reply would show up here
    let state = fx("FXSTATE"), sent = fx("FXSENT")
    print("CALLFACT final \(state) \(sent)")
    XCTAssertEqual(field("sends"), 1, "expected exactly one message: \(state)")
    XCTAssertLessThanOrEqual(field("replies"), 1)
    XCTAssertGreaterThan(field("heard"), heardAtSend, "the phrase in flight when Send was tapped is missing from the count")
    let order = ["alpha", "bravo", "charlie", "delta"].compactMap { sent.range(of: $0)?.lowerBound }
    XCTAssertEqual(order.count, 4, "all phrases (including the one in flight) must be in the one message: \(sent)")
    XCTAssertEqual(order, order.sorted(), "phrases out of order: \(sent)")
    XCTAssertEqual(listen.label, "Just listen", "mode should be off after the single send")
    do { let png = XCUIScreen.main.screenshot().pngRepresentation; try? png.write(to: URL(fileURLWithPath: "\(ProcessInfo.processInfo.environment["FREDDAI_CALL_DIR"] ?? "/tmp")/just-listen-send.png")) }
    if app.buttons["call-end"].exists { app.buttons["call-end"].tap() }
  }

  // MARK: Just listen acceptance (scenario just-listen-pause)

  /// Reads the fixture's `FXSTATE` line. Needs the fixture built with VITE_COMPANION_FIXTURE_SCENARIO=just-listen-pause (scripted engine: no microphone, no Mac, no audio).
  private struct Fixture {
    let app: XCUIApplication
    func fx(_ prefix: String) -> String {
      let q = app.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", prefix)).firstMatch
      return q.exists ? q.label : ""
    }
    func field(_ name: String) -> Int {
      let state = fx("FXSTATE"); guard let r = state.range(of: " \(name)=") else { return -1 }
      return Int(state[r.upperBound...].prefix { $0.isNumber }) ?? -1
    }
    func phase() -> String {
      let state = fx("FXSTATE"); guard let r = state.range(of: " phase=") else { return "" }
      return String(state[r.upperBound...].prefix { !$0.isWhitespace })
    }
    func waitUntil(_ seconds: TimeInterval, _ cond: () -> Bool) -> Bool {
      let end = Date().addingTimeInterval(seconds)
      while Date() < end { if cond() { return true }; usleep(200_000) }
      return cond()
    }
  }

  private func startFixtureCall(_ app: XCUIApplication) -> Fixture {
    app.terminate(); app.launch()
    sleep(4)
    XCTAssertTrue(app.showOverview(), "dashboard did not appear")
    app.buttons["Start call"].firstMatch.tap()
    XCTAssertTrue(app.otherElements["call-controls"].waitForExistence(timeout: 20), "call controls did not appear")
    let f = Fixture(app: app)
    if f.fx("FXSTATE").isEmpty { sleep(5) }
    XCTAssertTrue(f.waitUntil(15) { !f.fx("FXSTATE").isEmpty }, "fixture call script is not running (build with VITE_COMPANION_FIXTURE_SCENARIO=just-listen-pause)")
    return f
  }

  /// Asks the host (a watcher script) for a `simctl io screenshot` at this moment; also keeps an in-test screenshot as a fallback.
  private func hostShot(_ name: String) {
    let dir = ProcessInfo.processInfo.environment["FREDDAI_CALL_DIR"] ?? "/tmp"
    try? Data().write(to: URL(fileURLWithPath: "\(dir)/shot-request-\(name)"))
    sleep(3)
    try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name)-intest.png"))
  }

  /// The user's acceptance test: tap Just listen, dictate, pause 12 s (with idle recording rolls), dictate again. Nothing is submitted, no reply, no speech, no task, and the button
  /// still says Send at every point; on Send both parts go out once, in order.
  func testJustListenPauseHoldsEverythingUntilSend() {
    let app = XCUIApplication(bundleIdentifier: appID)
    let f = startFixtureCall(app)
    let listen = app.buttons["call-listen"]
    XCTAssertTrue(listen.waitForExistence(timeout: 10))
    XCTAssertEqual(listen.label, "Just listen")
    func assertQuiet(_ when: String) {
      let state = f.fx("FXSTATE")
      print("CALLFACT quiet-check [\(when)] \(state) button=\(listen.label)")
      XCTAssertEqual(f.field("submitted"), 0, "submitted at \(when): \(state)")
      XCTAssertEqual(f.field("replyStarts"), 0, "replyStarts at \(when): \(state)")
      XCTAssertEqual(f.field("tts"), 0, "tts at \(when): \(state)")
      XCTAssertEqual(f.field("delegated"), 0, "delegated at \(when): \(state)")
      XCTAssertEqual(listen.label, "Send", "button at \(when)")
    }
    listen.tap()                        // the real control
    XCTAssertTrue(f.waitUntil(5) { listen.label == "Send" }, "ear button did not become Send")
    XCTAssertEqual(listen.value as? String, "On")
    assertQuiet("after tap")
    XCTAssertTrue(f.waitUntil(30) { f.field("heard") >= 2 }, "part one did not arrive: \(f.fx("FXSTATE"))")
    assertQuiet("after part one (2 finalized segments)")
    XCTAssertTrue(f.waitUntil(10) { f.phase() == "pause" }, "script did not enter the pause: \(f.fx("FXSTATE"))")
    XCTAssertTrue(f.waitUntil(15) { f.field("rolls") >= 1 }, "no idle recording roll in the pause: \(f.fx("FXSTATE"))")
    assertQuiet("middle of the pause (after an idle roll)")
    hostShot("just-listen-pause-before-send")
    assertQuiet("middle of the pause, after the screenshot")
    XCTAssertTrue(f.waitUntil(20) { f.phase() == "part2" }, "pause did not end: \(f.fx("FXSTATE"))")
    assertQuiet("end of the pause")
    XCTAssertGreaterThanOrEqual(f.field("rolls"), 2)
    XCTAssertTrue(f.waitUntil(30) { f.phase() == "done" }, "part two did not finish: \(f.fx("FXSTATE"))")
    XCTAssertEqual(f.field("heard"), 4)
    assertQuiet("after part two (4 finalized segments)")
    sleep(3)
    assertQuiet("3 s after part two")

    listen.tap()                        // Send
    XCTAssertTrue(f.waitUntil(20) { f.field("submitted") >= 1 }, "nothing was submitted after Send: \(f.fx("FXSTATE"))")
    hostShot("just-listen-pause-after-send")
    sleep(10)                           // a second message, a late reply or a task would show up here
    let state = f.fx("FXSTATE"), sent = f.fx("FXSENT")
    print("CALLFACT final \(state) \(sent)")
    XCTAssertEqual(f.field("submitted"), 1, "expected exactly one submission: \(state)")
    let order = ["pause test alpha", "pause test bravo", "pause test charlie", "pause test delta"].compactMap { sent.range(of: $0)?.lowerBound }
    XCTAssertEqual(order.count, 4, "all four segments must be in the one message: \(sent)")
    XCTAssertEqual(order, order.sorted(), "segments out of order: \(sent)")
    XCTAssertEqual(listen.label, "Just listen", "mode should be off after the single send")
    if app.buttons["call-end"].exists { app.buttons["call-end"].tap() }
  }

  /// One native tap delivered twice 50 ms apart (the fixture's FXDUP button dispatches the same two window events MobileApp does for the ear button, twice; XCUITest cannot tap that fast):
  /// the mode stays on, nothing is submitted, and hanging up with notes still submits nothing.
  func testDuplicatedToggleLeavesJustListenOn() {
    let app = XCUIApplication(bundleIdentifier: appID)
    let f = startFixtureCall(app)
    let listen = app.buttons["call-listen"]
    XCTAssertTrue(listen.waitForExistence(timeout: 10))
    let dup = app.buttons["FXDUP"]
    XCTAssertTrue(dup.waitForExistence(timeout: 10), "FXDUP fixture button missing")
    dup.tap()
    XCTAssertTrue(f.waitUntil(5) { f.field("toggles") >= 2 }, "both deliveries must reach the app: \(f.fx("FXSTATE"))")
    XCTAssertTrue(f.waitUntil(5) { listen.label == "Send" }, "mode must be ON after a duplicated delivery: \(f.fx("FXSTATE")) button=\(listen.label)")
    sleep(3)
    XCTAssertEqual(listen.label, "Send")
    XCTAssertTrue(f.waitUntil(30) { f.field("heard") >= 1 }, "script did not run: \(f.fx("FXSTATE"))")
    sleep(3)
    print("CALLFACT dup \(f.fx("FXSTATE")) button=\(listen.label)")
    XCTAssertEqual(listen.label, "Send")
    XCTAssertEqual(f.field("submitted"), 0)
    XCTAssertEqual(f.field("replyStarts"), 0)
    if app.buttons["call-end"].exists { app.buttons["call-end"].tap() }   // hangup with notes: nothing is submitted
    sleep(6)
    print("CALLFACT dup-after-hangup \(f.fx("FXSTATE"))")
    XCTAssertEqual(f.field("submitted"), 0, "hanging up must not submit the notes: \(f.fx("FXSTATE"))")
  }

  // MARK: Natural pause acceptance (scenario natural-pause)

  /// Normal mode (Just listen OFF), scripted engine, no microphone/Mac/audio. Clause one ends "because", 2.5 s of silence, clause two ends with a period (transcription ~900 ms each).
  /// The call must hold everything until 3 s after the END OF SPEECH of clause two (fixture `sendDelayMs`), then submit exactly ONE message with both clauses in order, and nothing else afterwards.
  /// Needs the fixture built with VITE_COMPANION_FIXTURE_SCENARIO=natural-pause.
  func testExplicitCallModelReachesSubmission() throws {
    let app = XCUIApplication(bundleIdentifier: appID)
    let f = startFixtureCall(app)
    let button = app.buttons["call-model"]
    pickCallModel(app, "Haiku", effort: "High")
    XCTAssertEqual(button.value as? String, "Haiku · High")
    let proof = XCTAttachment(screenshot: XCUIScreen.main.screenshot())
    proof.name = "Selected call model"
    proof.lifetime = .keepAlways
    add(proof)
    app.buttons["FXNATURAL"].tap()
    let deadline = Date().addingTimeInterval(40)
    while Date() < deadline && f.field("submitted") < 1 { usleep(100_000) }
    XCTAssertTrue(f.fx("FXSTATE").contains("model=haiku"))
    XCTAssertTrue(app.buttons["call-end"].exists)
  }

  // MARK: Long model name, debug button and status caption (fixture built with VITE_COMPANION_FIXTURE_LONG_MODEL=1 and scenario natural-pause)

  private func shotAs(_ name: String) {
    sleep(1)
    let dir = ProcessInfo.processInfo.environment["FREDDAI_MODEL_SHOT_DIR"] ?? ProcessInfo.processInfo.environment["FREDDAI_CALL_DIR"] ?? "/tmp"
    try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
  }
  private var shotPrefix: String { ProcessInfo.processInfo.environment["FREDDAI_SHOT_PREFIX"] ?? "after" }
  private let longOpus = "Claude Opus 5.5 (extended thinking, 1M context)"
  private let longHaiku = "Claude Haiku 4.5 (extended thinking, fast)"

  /// On iPhone the model, speak, standby and record buttons sit behind the bar's chevron.
  private func showCallOptions(_ app: XCUIApplication) {
    let options = app.buttons["call-options"]
    if UIDevice.current.userInterfaceIdiom == .phone, options.waitForExistence(timeout: 10), options.label == "More options" { options.tap(); sleep(1) }
  }

  /// A choice in the agent picker. It carries a pressed state, which iOS exposes as a toggle instead of a button.
  private func pickerChoice(_ app: XCUIApplication, _ start: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "(elementType == %d OR elementType == %d OR elementType == %d) AND label BEGINSWITH %@", XCUIElement.ElementType.button.rawValue, XCUIElement.ElementType.toggle.rawValue, XCUIElement.ElementType.switch.rawValue, start)).firstMatch
  }
  /// Opens the shared agent picker from the call and shows its models (a hand-picked model opens on them already).
  private func openCallModels(_ app: XCUIApplication) {
    showCallOptions(app)
    let model = app.buttons["call-model"]
    XCTAssertTrue(model.waitForExistence(timeout: 10))
    model.tap()
    XCTAssertTrue(app.buttons["Done"].firstMatch.waitForExistence(timeout: 8), "the agent picker did not open")
    let custom = pickerChoice(app, "Custom")
    if custom.exists { custom.tap() }
  }
  /// Picks a model (and thinking level) in the call the way the owner does.
  private func pickCallModel(_ app: XCUIApplication, _ name: String, effort: String? = nil) {
    openCallModels(app)
    let row = pickerChoice(app, name)
    if !row.waitForExistence(timeout: 8) { shotAs("menu-missing-\(name.prefix(12))") }
    XCTAssertTrue(row.exists, "model menu does not list \(name)")
    row.tap()
    if let effort {
      let level = pickerChoice(app, effort)
      XCTAssertTrue(level.waitForExistence(timeout: 8), "thinking menu does not list \(effort)")
      level.tap()
    }
    app.buttons["Done"].firstMatch.tap()
    XCTAssertTrue(app.buttons["FXNATURAL"].waitForExistence(timeout: 8), "the picker did not close")
  }

  /// The selected label during an active call, and the open model menu, with a long model name on a narrow phone.
  func testLongModelNameSelectedLabelAndMenuDuringCall() throws {
    try XCTSkipIf(UIDevice.current.userInterfaceIdiom == .phone, "the iPhone bar shows the model as an icon, not its name")
    let app = XCUIApplication(bundleIdentifier: appID)
    _ = startFixtureCall(app)
    pickCallModel(app, longOpus, effort: "High")
    let model = app.buttons["call-model"]
    let screen = app.windows.firstMatch.frame
    print("CALLFACT screen=\(screen) model.frame=\(model.frame) value=\(model.value as? String ?? "nil") label=\(model.label)")
    XCTAssertTrue((model.value as? String ?? "").contains("extended thinking"), "the long model name is not selected: \(model.value as? String ?? "nil")")
    // The thread sheet is drawn at ~0.957 scale on screen, so a 30 pt control measures ~28.7 here and a 44 pt one ~42.1; the unit tests pin the exact point sizes.
    XCTAssertEqual(model.frame.height, 28.7, accuracy: 1.5, "the dropdown must be one line, not a wrapped two-line pill")
    XCTAssertGreaterThanOrEqual(model.frame.minX, 0); XCTAssertLessThanOrEqual(model.frame.maxX, screen.width)
    for id in ["call-mute", "call-listen", "call-end"] {
      let b = app.buttons[id]
      XCTAssertGreaterThanOrEqual(b.frame.minY, model.frame.maxY - 0.5, "\(id) overlaps the model row")
      XCTAssertTrue(screen.contains(b.frame), "\(id) is off screen: \(b.frame)")
    }
    if app.buttons["call-debug"].exists {
      let debug = app.buttons["call-debug"]
      XCTAssertFalse(debug.frame.intersects(model.frame), "debug button overlaps the dropdown")
      XCTAssertGreaterThanOrEqual(debug.frame.width, 42); XCTAssertGreaterThanOrEqual(debug.frame.height, 42)
      XCTAssertLessThanOrEqual(debug.frame.maxX, screen.width)
    }
    shotAs("\(shotPrefix)-selected")
    openCallModels(app)
    let first = pickerChoice(app, longOpus)
    XCTAssertTrue(first.waitForExistence(timeout: 8), "the menu does not show the full model name")
    XCTAssertGreaterThanOrEqual(first.frame.minX, 0); XCTAssertLessThanOrEqual(first.frame.maxX, screen.width, "menu text runs off screen: \(first.frame)")
    XCTAssertGreaterThan(first.frame.height, 0)
    shotAs("\(shotPrefix)-menu")
    app.buttons["Done"].firstMatch.tap()
    XCTAssertTrue(app.buttons["call-end"].waitForExistence(timeout: 5), "the call must still be active after dismissing the menu")
    app.buttons["call-end"].tap()
  }

  /// Switching the model during the call: the label updates, the choice reaches the submission (call model override), the call and Just listen stay on.
  func testSwitchingModelDuringCallStillWorks() throws {
    let app = XCUIApplication(bundleIdentifier: appID)
    let f = startFixtureCall(app)
    let model = app.buttons["call-model"]
    pickCallModel(app, longOpus, effort: "High")
    XCTAssertTrue((model.value as? String ?? "").hasPrefix(longOpus), "first pick did not apply: \(model.value as? String ?? "nil")")
    pickCallModel(app, longHaiku, effort: "Low")
    XCTAssertTrue((model.value as? String ?? "").hasPrefix(longHaiku), "label did not update: \(model.value as? String ?? "nil")")
    XCTAssertTrue(app.otherElements["call-controls"].exists, "call ended while switching models")
    XCTAssertEqual(app.buttons["call-listen"].label, "Just listen")
    shotAs("after-switched")
    app.buttons["FXNATURAL"].tap()
    let deadline = Date().addingTimeInterval(40)
    while Date() < deadline && f.field("submitted") < 1 { usleep(100_000) }
    XCTAssertTrue(f.fx("FXSTATE").contains("model=gpt-5.5-mini"), "the switched model was not applied: \(f.fx("FXSTATE"))")
    XCTAssertTrue(app.buttons["call-end"].exists)
    app.buttons["call-end"].tap()
  }

  /// The compact Debug recording button next to the long dropdown: off, tap -> recording, tap -> off (fixture client stands in for the Mac).
  func testDebugButtonTogglesRecordingBesideTheModel() throws {
    let app = XCUIApplication(bundleIdentifier: appID)
    _ = startFixtureCall(app)
    pickCallModel(app, longOpus, effort: "High")
    let model = app.buttons["call-model"], debug = app.buttons["call-debug"]
    XCTAssertTrue(debug.waitForExistence(timeout: 10), "debug button missing")
    XCTAssertEqual(debug.label, "Debug recording, off")
    XCTAssertFalse(debug.isSelected)
    XCTAssertFalse(app.staticTexts["call-phase"].label.localizedCaseInsensitiveContains("debug"), "no debug text in the status line")
    XCTAssertEqual(model.frame.midY, debug.frame.midY, accuracy: 2, "dropdown and button must share a row")
    XCTAssertFalse(model.frame.intersects(debug.frame))
    shotAs("after-both-controls-off")
    debug.tap()
    let on = NSPredicate(format: "label == %@", "Debug recording, on")
    expectation(for: on, evaluatedWith: debug); waitForExpectations(timeout: 8)
    XCTAssertTrue(debug.isSelected, "recording state must carry the selected trait")
    XCTAssertTrue(app.buttons["call-end"].exists)
    shotAs("after-both-controls-recording")
    debug.tap()
    expectation(for: NSPredicate(format: "label == %@", "Debug recording, off"), evaluatedWith: debug); waitForExpectations(timeout: 8)
    XCTAssertFalse(debug.isSelected)
    XCTAssertTrue(app.otherElements["call-controls"].exists)
    app.buttons["call-end"].tap()
  }

  /// "Thinking…" after a spoken message is submitted: the caption sits beneath the animation (never over it) and the call UI keeps its layout.
  func testStatusCaptionSitsBeneathTheAnimationWhileThinking() throws {
    try XCTSkipIf(UIDevice.current.userInterfaceIdiom == .phone, "the iPhone bar has no caption")
    let app = XCUIApplication(bundleIdentifier: appID)
    let f = startFixtureCall(app)
    let caption = app.staticTexts["call-phase"]
    XCTAssertTrue(caption.waitForExistence(timeout: 10))
    let controls = app.otherElements["call-controls"]
    let before = caption.frame
    XCTAssertGreaterThan(caption.frame.minY, controls.frame.minY + 14 + 40 - 1, "caption must start below the 40 pt animation row")
    app.buttons["FXNATURAL"].tap()
    XCTAssertTrue(f.waitUntil(50) { caption.label == "Thinking…" }, "never reached Thinking…: \(caption.label) \(f.fx("FXSTATE"))")
    XCTAssertEqual(caption.frame.height, before.height, accuracy: 0.5, "caption height changed between phases")
    XCTAssertEqual(caption.frame.minY, before.minY, accuracy: 0.5, "caption moved between phases")
    XCTAssertGreaterThan(caption.frame.minY, controls.frame.minY + 14 + 40 - 1)
    shotAs("after-status-thinking")
    // The fixture streams assistant text after a delay (built with VITE_COMPANION_FIXTURE_RESPOND_AFTER_MS): the same caption row now says Responding….
    XCTAssertTrue(f.waitUntil(40) { caption.label == "Responding…" }, "never reached Responding…: \(caption.label) \(f.fx("FXSTATE"))")
    XCTAssertEqual(caption.frame.height, before.height, accuracy: 0.5, "caption height changed between phases")
    XCTAssertEqual(caption.frame.minY, before.minY, accuracy: 0.5, "caption moved between phases")
    shotAs("after-status-responding")
    if app.buttons["call-end"].exists { app.buttons["call-end"].tap() }
  }

  // MARK: Attach a file during the call ("+" beside the model dropdown)

  /// Fixture build: VITE_COMPANION_FIXTURE_SCENARIO=natural-pause (scripted engine, no microphone, no audio). The app is launched with `-FreddaiFixtureAttach`,
  /// which adds a "Fixture image" item to the same picker menu the composer uses (the system photo library / camera / Files UIs are out of process).
  /// Screenshots go to $FREDDAI_MODEL_SHOT_DIR (plus-button.png, attachment-pending.png, after-send.png).
  func testPlusAttachesAFileThatGoesWithTheNextSpokenTurn() throws {
    let app = XCUIApplication(bundleIdentifier: appID)
    app.launchArguments = ["-FreddaiFixtureAttach"]
    let f = startFixtureCall(app)
    let plus = app.buttons["call-attach"], model = app.buttons["call-model"], debug = app.buttons["call-debug"]
    XCTAssertTrue(plus.waitForExistence(timeout: 10), "the + button is missing from the call controls")
    showCallOptions(app)
    XCTAssertTrue(model.exists && debug.exists)
    XCTAssertEqual(plus.label, "Add attachment")
    if UIDevice.current.userInterfaceIdiom == .pad {   // on iPhone + is in the bar and the other two are in the options row
    // Laid out at 44 x 44 pt (the layout unit tests pin that); the thread sheet is shown slightly scaled on a 375 pt phone, so compare with the debug button, which has the same size.
    XCTAssertEqual(plus.frame.width, debug.frame.width, accuracy: 0.5); XCTAssertEqual(plus.frame.height, debug.frame.height, accuracy: 0.5)
    XCTAssertGreaterThanOrEqual(plus.frame.width, 41.5); XCTAssertGreaterThanOrEqual(plus.frame.height, 41.5)
    print("CALLFACT plus frame=\(plus.frame) debug=\(debug.frame) model=\(model.frame)")
    XCTAssertEqual(model.frame.midY, plus.frame.midY, accuracy: 2, "dropdown and + must share a row")
    XCTAssertEqual(plus.frame.midY, debug.frame.midY, accuracy: 2, "+ and debug must share a row")
    XCTAssertFalse(model.frame.intersects(plus.frame)); XCTAssertFalse(plus.frame.intersects(debug.frame)); XCTAssertFalse(model.frame.intersects(debug.frame))
    XCTAssertLessThan(model.frame.maxX, plus.frame.minX + 0.5, "order must be dropdown, +, debug")
    XCTAssertLessThan(plus.frame.maxX, debug.frame.minX + 0.5, "order must be dropdown, +, debug")
    XCTAssertGreaterThan(model.frame.width, 80, "the model name must stay readable: \(model.frame)")
    }
    XCTAssertTrue(app.buttons["call-end"].isHittable)
    shotAs("plus-button")

    plus.tap()
    let fixtureItem = app.buttons["Fixture image"]
    XCTAssertTrue(fixtureItem.waitForExistence(timeout: 8), "the picker menu has no Fixture image item: \(app.debugDescription)")
    XCTAssertTrue(app.buttons["Photo Library"].exists && app.buttons["Files"].exists, "the call's menu must offer the composer's choices")
    fixtureItem.tap()

    let remove = app.buttons["Remove fixture-image.png"]
    XCTAssertTrue(remove.waitForExistence(timeout: 10), "no chip for the picked file")
    XCTAssertTrue(app.descendants(matching: .any)["call-attachments"].exists)
    XCTAssertTrue(f.waitUntil(10) { plus.label == "Add attachment, 1 attached" }, "label: \(plus.label)")
    // The call stays connected and listening while the picker was open and after it closed.
    XCTAssertTrue(app.otherElements["call-controls"].exists)
    XCTAssertTrue(app.buttons["call-end"].exists)
    XCTAssertTrue(f.waitUntil(10) { app.staticTexts["call-phase"].label == "Listening" }, "call is not listening: \(app.staticTexts["call-phase"].label) \(f.fx("FXSTATE"))")
    XCTAssertTrue(f.fx("FXSENT").isEmpty, "an attachment alone must not send anything: \(f.fx("FXSENT"))")
    XCTAssertEqual(f.field("submitted"), 0)
    sleep(6)  // long enough for any (wrong) auto-send
    XCTAssertEqual(f.field("submitted"), 0, "the attachment alone triggered a send: \(f.fx("FXSTATE"))")
    XCTAssertTrue(remove.exists, "the chip disappeared without a send")
    shotAs("attachment-pending")

    app.buttons["FXNATURAL"].tap()
    let deadline = Date().addingTimeInterval(45)
    while Date() < deadline && f.field("submitted") < 1 { usleep(100_000) }
    XCTAssertEqual(f.field("submitted"), 1, "no turn was submitted: \(f.fx("FXSTATE"))")
    let sent = f.fx("FXSENT")
    print("CALLFACT attach-send \(f.fx("FXSTATE")) \(sent)")
    XCTAssertTrue(sent.contains("[files: fixture-image.png]"), "the submitted turn did not carry the attachment: \(sent)")
    XCTAssertTrue(remove.waitForNonExistence(timeout: 10), "the chip did not clear after the send")
    XCTAssertTrue(f.waitUntil(10) { plus.label == "Add attachment" }, "label: \(plus.label)")
    XCTAssertTrue(app.buttons["call-end"].exists)
    sleep(2)
    shotAs("after-send")
    app.buttons["call-end"].tap()
  }

  func testNaturalPauseSendsOneMessageAfterTheWait() {
    let app = XCUIApplication(bundleIdentifier: appID)
    let f = startFixtureCall(app)
    let listen = app.buttons["call-listen"]
    XCTAssertTrue(listen.waitForExistence(timeout: 10))
    XCTAssertEqual(listen.label, "Just listen", "Just listen must be OFF for this scenario")
    let natural = app.buttons["FXNATURAL"]
    XCTAssertTrue(natural.waitForExistence(timeout: 10), "FXNATURAL fixture button missing (build with VITE_COMPANION_FIXTURE_SCENARIO=natural-pause)")
    natural.tap()
    var sawPause = false, sawSecond = false, early = ""
    let deadline = Date().addingTimeInterval(40)
    while Date() < deadline && f.field("submitted") < 1 {
      let phase = f.phase()
      if phase == "natural-pause" { sawPause = true }
      if f.field("natural") >= 2 { sawSecond = true }
      usleep(100_000)
    }
    XCTAssertTrue(sawPause, "script never reached the pause")
    XCTAssertTrue(sawSecond, "second clause never landed before the submission: \(f.fx("FXSTATE"))")
    // Submitted only after both clauses had landed, and not before the wait elapsed (checked through sendDelayMs below).
    let state = f.fx("FXSTATE")
    print("CALLFACT natural-first-submission \(state)")
    XCTAssertEqual(f.field("submitted"), 1, "expected exactly one submission: \(state)")
    let delay = f.field("sendDelayMs")
    XCTAssertGreaterThanOrEqual(delay, 2800, "sent too early: sendDelayMs=\(delay)")
    XCTAssertLessThanOrEqual(delay, 3400, "sent too late: sendDelayMs=\(delay)")
    let sent = f.fx("FXSENT")
    early = sent
    let one = sent.range(of: "planning meeting to Thursday because")?.lowerBound
    let two = sent.range(of: "Sam is out of the office on Wednesday.")?.lowerBound
    XCTAssertNotNil(one, "clause one missing from the message: \(sent)")
    XCTAssertNotNil(two, "clause two missing from the message: \(sent)")
    if let one, let two { XCTAssertTrue(one < two, "clauses out of order: \(sent)") }
    XCTAssertEqual(sent.components(separatedBy: "FXSENT ").count - 1, 1, "exactly one FXSENT line: \(sent)")
    hostShot("natural-pause-one-message")
    sleep(6)                            // a second (split) submission would show up here
    let final = f.fx("FXSTATE")
    print("CALLFACT natural-final sendDelayMs=\(delay) \(final) sent=\(early)")
    XCTAssertEqual(f.field("submitted"), 1, "a second submission appeared: \(final)")
    if app.buttons["call-end"].exists { app.buttons["call-end"].tap() }
  }

  // MARK: Sent chime (fixture IO records the native chime request; no audio)

  /// Fixture build: VITE_COMPANION_FIXTURE_SCENARIO=natural-pause VITE_COMPANION_FIXTURE_RESPOND_AFTER_MS=12000 VITE_COMPANION_FIXTURE_SPEAK=1 (the chime is skipped as muted when the call does not speak; chimeSkip= in FXSTATE says why). The Mac acknowledges the turn right away, the fake agent answers 12 s later:
  /// exactly one chime request, strictly before the reply starts, and none when the reply arrives.
  func testConfirmedTurnChimesOnceBeforeDelayedReply() throws {
    let app = XCUIApplication(bundleIdentifier: appID)
    let f = startFixtureCall(app)
    XCTAssertTrue(f.fx("FXSTATE").contains(" chimes="), "fixture lacks the chime probe (rebuild the fixture): \(f.fx("FXSTATE"))")
    let natural = app.buttons["FXNATURAL"]
    XCTAssertTrue(natural.waitForExistence(timeout: 10), "FXNATURAL missing (build with VITE_COMPANION_FIXTURE_SCENARIO=natural-pause)")
    natural.tap()
    XCTAssertTrue(f.waitUntil(50) { f.field("submitted") >= 1 }, "turn never submitted: \(f.fx("FXSTATE"))")
    XCTAssertTrue(f.waitUntil(8) { f.field("chimes") >= 1 }, "no chime after the Mac acknowledged the turn: \(f.fx("FXSTATE"))")
    let atChime = f.fx("FXSTATE")
    print("CALLFACT chime-first \(atChime)")
    XCTAssertEqual(f.field("chimes"), 1, "expected exactly one chime: \(atChime)")
    XCTAssertEqual(f.field("replyStarts"), 0, "chime must come strictly before the reply (RESPOND_AFTER_MS=12000 build?): \(atChime)")
    XCTAssertTrue(f.waitUntil(30) { f.field("replyStarts") >= 1 }, "reply never started: \(f.fx("FXSTATE"))")
    sleep(3)
    let final = f.fx("FXSTATE")
    print("CALLFACT chime-final \(final)")
    XCTAssertEqual(f.field("chimes"), 1, "chime count changed after the reply: \(final)")
    XCTAssertEqual(f.field("chimeBeforeReply"), 1, "first chime was not before the first reply: \(final)")
    if app.buttons["call-end"].exists { app.buttons["call-end"].tap() }
  }

  /// Fixture build: VITE_COMPANION_FIXTURE_SCENARIO=natural-pause VITE_COMPANION_FIXTURE_FAIL_SEND=1 VITE_COMPANION_FIXTURE_SPEAK=1. The submission is rejected with a non-retryable error: no chime, and the call shows its delivery issue.
  func testFailedSendPlaysNoChime() throws {
    let app = XCUIApplication(bundleIdentifier: appID)
    let f = startFixtureCall(app)
    XCTAssertTrue(f.fx("FXSTATE").contains(" submitFailed="), "fixture lacks the submitFailed probe (rebuild the fixture): \(f.fx("FXSTATE"))")
    let natural = app.buttons["FXNATURAL"]
    XCTAssertTrue(natural.waitForExistence(timeout: 10), "FXNATURAL missing (build with VITE_COMPANION_FIXTURE_SCENARIO=natural-pause VITE_COMPANION_FIXTURE_FAIL_SEND=1)")
    natural.tap()
    XCTAssertTrue(f.waitUntil(50) { f.field("submitFailed") >= 1 }, "the send never failed (built without VITE_COMPANION_FIXTURE_FAIL_SEND=1?): \(f.fx("FXSTATE"))")
    sleep(5)
    let state = f.fx("FXSTATE")
    print("CALLFACT failed-send \(state)")
    XCTAssertEqual(f.field("chimes"), 0, "a failed send must not chime: \(state)")
    XCTAssertEqual(f.field("submitted"), 0, "nothing should count as submitted: \(state)")
    let caption = app.staticTexts["call-phase"]
    XCTAssertTrue(caption.waitForExistence(timeout: 5), "call-phase caption missing")
    XCTAssertEqual(caption.label, "Delivery issue", "call does not show its delivery issue: \(caption.label) \(state)")
    shotAs("failed-send-delivery-issue")
    if app.buttons["call-end"].exists { app.buttons["call-end"].tap() }
  }
}
