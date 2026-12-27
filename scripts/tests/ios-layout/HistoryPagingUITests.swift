import XCTest

/// "Load older messages" must run once per deliberate scroll, not once per scroll event (iPhone, 2026-12-24: it repeated about 50 times).
/// Needs a fixture build with VITE_COMPANION_FIXTURE_SCENARIO=long-history, which prints "history requests=N overlap=M scrolls=K bottom=PX" on screen.
/// Every measurement is appended to <repo>/output/history-paging/<device>.log, so the same test gives the before and after counts.
final class HistoryPagingUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private struct Count { var requests = 0, overlap = 0, scrolls = 0, bottom = 0 }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return root.appendingPathComponent("output/history-paging").path
  }
  private var device: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private func log(_ line: String) {
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let path = "\(dir)/\(device).log", text = line + "\n"
    if let handle = FileHandle(forWritingAtPath: path) { handle.seekToEndOfFile(); handle.write(text.data(using: .utf8)!); handle.closeFile() }
    else { try? text.write(toFile: path, atomically: true, encoding: .utf8) }
    print("HISTORY-PAGING \(line)")
  }
  private func shoot(_ name: String) {
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(device)-\(name).png"))
  }
  private func count() -> Count {
    let el = web.staticTexts.matching(NSPredicate(format: "label BEGINSWITH %@", "history requests=")).firstMatch
    XCTAssertTrue(el.waitForExistence(timeout: 10), "no request counter: is this a long-history fixture build?")
    let n = el.label.components(separatedBy: CharacterSet.decimalDigits.inverted).compactMap(Int.init)
    return n.count >= 3 ? Count(requests: n[0], overlap: n[1], scrolls: n[2], bottom: n.count > 3 ? n[3] : 0) : Count()
  }
  private func swipeOnce() { web.swipeDown(velocity: .fast) }
  /// Swipes until the first page request of this approach has been sent, then lets everything settle.
  private func reachTop(settle: UInt32) -> (before: Count, after: Count) {
    var before = count()
    for _ in 0..<40 {
      before = count(); swipeOnce()
      if count().requests > before.requests { break }
    }
    sleep(settle)
    return (before, count())
  }
  private func measure(_ name: String, settle: UInt32, gestures: Int) -> [Int] {
    var deltas: [Int] = []
    for i in 1...gestures {
      let (before, after) = reachTop(settle: settle)
      let delta = after.requests - before.requests
      deltas.append(delta)
      log("\(name) gesture \(i): requests +\(delta) (total \(after.requests)), max in flight \(after.overlap), scroll events +\(after.scrolls - before.scrolls)")
      sleep(2)
      let idle = count().requests - after.requests
      XCTAssertEqual(idle, 0, "\(name): pages kept loading with no finger on the screen")
    }
    shoot(name)
    return deltas
  }
  private func openChief() {
    XCUIDevice.shared.orientation = .portrait
    app.terminate(); app.launch()
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 20), "Master Chief composer missing")
    sleep(3)
  }
  private func openThread() {
    XCUIDevice.shared.orientation = .portrait
    app.terminate(); app.launch()
    XCTAssertTrue(app.showOverview(timeout: 30))
    let row = app.buttons.matching(NSPredicate(format: "identifier IN %@", ["dashboard-recent-t1", "dashboard-pinned-t1"])).firstMatch
    let dashboard = app.scrollViews["dashboard-scroll"]
    let bottom = dashboard.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.88)), top = dashboard.coordinate(withNormalizedOffset: CGVector(dx: 0.9, dy: 0.34))
    for _ in 0..<8 where !row.isHittable { bottom.press(forDuration: 0.05, thenDragTo: top) }
    row.tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 20), "thread composer missing")
    sleep(3)
  }

  /// Fast page answers (250 ms), a third of the pages with little or nothing to draw.
  func testMasterChiefLoadsOnePageOfConversationPerGesture() {
    continueAfterFailure = true
    openChief()
    let deltas = measure("chief", settle: 3, gestures: 6)
    XCTAssertTrue(deltas.allSatisfy { $0 >= 1 }, "a deliberate scroll to the top must still load older messages: \(deltas)")
    XCTAssertTrue(deltas.allSatisfy { $0 <= 5 }, "one gesture may load at most 5 pages, and only while they draw nothing: \(deltas)")
    XCTAssertLessThanOrEqual(count().overlap, 1, "requests overlapped")
  }
  /// Slow page answers (2.5 s), every page full of visible lines: one request per gesture. More swipes while one is loading join it.
  func testProjectThreadLoadsOnePagePerGestureOnASlowRelay() {
    continueAfterFailure = true
    openThread()
    XCTAssertEqual(measure("thread", settle: 4, gestures: 3), [1, 1, 1])
    // The page lands above a reader who has stopped: the distance to the end of the conversation stays the same.
    let start = reachTopWithoutSettling()
    var resting = count()
    for _ in 0..<8 { usleep(150_000); let now = count(); if now.bottom == resting.bottom { break }; resting = now }
    sleep(4)
    let landed = count()
    log("thread position across a page: \(resting.bottom) px from the end before, \(landed.bottom) px after (requests +\(landed.requests - start.requests))")
    XCTAssertLessThanOrEqual(abs(landed.bottom - resting.bottom), 60, "the reader was moved by the page that landed")
    let before = reachTopWithoutSettling()
    for _ in 0..<4 { swipeOnce() }
    sleep(5)
    let after = count()
    log("thread 5 swipes during one slow request: requests +\(after.requests - before.requests), max in flight \(after.overlap)")
    XCTAssertLessThanOrEqual(after.requests - before.requests, 2)
    XCTAssertLessThanOrEqual(after.overlap, 1, "requests overlapped")
  }
  private func reachTopWithoutSettling() -> Count {
    var before = count()
    for _ in 0..<40 { before = count(); swipeOnce(); if count().requests > before.requests { break } }
    return before
  }
}
