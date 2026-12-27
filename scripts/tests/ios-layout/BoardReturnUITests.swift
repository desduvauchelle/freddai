import XCTest

/// Closing a board lands on exactly the page it was opened from: same page, same scroll offset, same sheets, same split view.
/// Needs a fixture build with VITE_COMPANION_FIXTURE_SCENARIO=board-return:
///   VITE_COMPANION_FIXTURE_SCENARIO=board-return FREDDAI_SIM_DEVICE=<udid> XCODEBUILD_EXTRA=-only-testing:CompanionLayoutUITests/BoardReturnUITests bash scripts/test-ios-layout.sh --ui
final class BoardReturnUITests: XCTestCase {
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private var overview: XCUIElement { app.scrollViews["dashboard-scroll"] }
  private var chiefLink: XCUIElement { link("Chief board link") }
  private var threadLink: XCUIElement { link("Thread board link") }
  private func link(_ label: String) -> XCUIElement { web.descendants(matching: .any).matching(NSPredicate(format: "(elementType == %d OR elementType == %d) AND label CONTAINS %@", XCUIElement.ElementType.button.rawValue, XCUIElement.ElementType.link.rawValue, label)).firstMatch }

  override func setUp() {
    continueAfterFailure = false
    XCUIDevice.shared.hinge?.angle = .pi
    if XCUIDevice.shared.hinge == nil { XCUIDevice.shared.orientation = .portrait }
    app.terminate()
    app.launch()
    sleep(3)
  }

  private func shot(_ name: String) {
    let a = XCTAttachment(screenshot: XCUIScreen.main.screenshot()); a.name = name; a.lifetime = .keepAlways; add(a)
  }
  private func page(_ rail: String, _ segment: String) {
    let button = app.buttons[rail].firstMatch
    if button.waitForExistence(timeout: 8) { button.tap() } else { XCTAssertTrue(app.pageControl.waitForExistence(timeout: 20)); app.pageControl.buttons[segment].tap() }
    sleep(2)
  }
  private func showChief() { page("home-page-chief", "Master Chief"); XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 15), "Master Chief composer missing") }
  private func showOverviewPage() { page("home-page-overview", "Overview"); XCTAssertTrue(overview.waitForExistence(timeout: 10)) }
  private func splitOff() { let off = app.buttons["split-view-off"]; if off.waitForExistence(timeout: 2) { off.tap(); sleep(1) } }

  /// Scrolls the conversation up into its history until the link is clear of the header and composer.
  private func reach(_ link: XCUIElement) {
    let height = app.windows.firstMatch.frame.height
    for _ in 0..<40 {
      if link.exists, link.isHittable, link.frame.minY > height * 0.25, link.frame.maxY < height * 0.65 { sleep(1); return }
      let from = web.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.45))
      let past = link.exists && link.frame.minY > height * 0.6
      from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: past ? -height * 0.15 : height * 0.22)), withVelocity: .default, thenHoldForDuration: 0.1)
    }
    XCTFail("link never reached: exists=\(link.exists) frame=\(link.exists ? link.frame : .zero)")
  }
  private var boardOpen: XCUIElement { web.buttons["Close"].firstMatch }
  private func openBoard(_ link: XCUIElement) { link.tap(); XCTAssertTrue(boardOpen.waitForExistence(timeout: 10), "board did not open"); sleep(2) }
  private func close() { boardOpen.tap(); sleep(3) }
  private func swipeDown() {
    let o = app.windows.firstMatch.coordinate(withNormalizedOffset: .zero), w = app.windows.firstMatch.frame
    let p = o.withOffset(CGVector(dx: web.frame.midX - w.minX, dy: web.frame.minY - w.minY + 7))
    p.press(forDuration: 0.1, thenDragTo: p.withOffset(CGVector(dx: 0, dy: w.height * 0.65)))
    sleep(3)
  }
  private func assertBack(_ link: XCUIElement, at y: CGFloat, _ what: String) {
    shot(what)
    XCTAssertFalse(boardOpen.exists && boardOpen.isHittable && !link.exists, "\(what): still on the board")
    XCTAssertTrue(link.waitForExistence(timeout: 5), "\(what): not back on the conversation")
    XCTAssertTrue(link.isHittable, "\(what): the conversation is covered")
    XCTAssertEqual(link.frame.minY, y, accuracy: 3, "\(what): scroll position moved")
  }

  func testChatLinkReturnsToMasterChief() {
    showChief(); splitOff()
    reach(chiefLink)
    let y = chiefLink.frame.minY
    shot("chief-before")
    openBoard(chiefLink); shot("chief-board"); close()
    assertBack(chiefLink, at: y, "chief-after-close")
    openBoard(chiefLink); swipeDown()
    assertBack(chiefLink, at: y, "chief-after-swipe")
    XCTAssertTrue(app.textViews.firstMatch.isHittable, "the composer is back")
  }

  func testThreadLinkReturnsToTheThreadSheet() {
    showOverviewPage()
    let row = app.buttons.matching(NSPredicate(format: "identifier IN %@", ["dashboard-recent-t1", "dashboard-pinned-t1"])).firstMatch
    for _ in 0..<10 where !row.isHittable { overview.swipeUp(velocity: .slow) }
    let rowY = row.frame.minY
    row.tap(); sleep(3)
    reach(threadLink)
    let y = threadLink.frame.minY
    openBoard(threadLink); shot("thread-board"); close()
    assertBack(threadLink, at: y, "thread-after-close")
    openBoard(threadLink); swipeDown()
    assertBack(threadLink, at: y, "thread-after-swipe")
    swipeDown()
    XCTAssertTrue(row.waitForExistence(timeout: 5) && row.isHittable, "the Overview is under the thread")
    XCTAssertEqual(row.frame.minY, rowY, accuracy: 3)
  }

  func testOverviewBoardRowAndAllBoards() {
    showOverviewPage()
    let row = app.buttons["dashboard-board-fx-board-global"].firstMatch, all = app.buttons["dashboard-boards-all"].firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 8))
    for _ in 0..<10 where !(row.isHittable && all.isHittable) { overview.swipeUp(velocity: .slow) }
    sleep(1)
    let y = row.frame.minY
    row.tap(); XCTAssertTrue(boardOpen.waitForExistence(timeout: 10)); sleep(2); close()
    XCTAssertTrue(row.waitForExistence(timeout: 5) && row.isHittable, "back on the Overview")
    XCTAssertEqual(row.frame.minY, y, accuracy: 3, "Overview scroll moved")
    row.tap(); XCTAssertTrue(boardOpen.waitForExistence(timeout: 10)); sleep(2); swipeDown()
    XCTAssertTrue(row.waitForExistence(timeout: 5) && row.isHittable, "back on the Overview after a swipe")
    XCTAssertEqual(row.frame.minY, y, accuracy: 3)
    all.tap()
    let entry = web.buttons.matching(NSPredicate(format: "label CONTAINS 'Weekly overview'")).firstMatch
    XCTAssertTrue(entry.waitForExistence(timeout: 10), "All boards list missing"); sleep(1); shot("all-boards")
    entry.tap()
    let toList = web.buttons["Back to boards"].firstMatch
    XCTAssertTrue(toList.waitForExistence(timeout: 10)); sleep(1); toList.tap()
    let back = web.buttons["Back"].firstMatch
    XCTAssertTrue(back.waitForExistence(timeout: 10)); sleep(1); back.tap(); sleep(3)
    shot("all-boards-after")
    XCTAssertTrue(row.waitForExistence(timeout: 5) && row.isHittable, "All boards returns to the Overview")
    XCTAssertEqual(row.frame.minY, y, accuracy: 3)
  }

  /// The Home Screen widget opens `freddai://board/<id>`.
  func testWidgetLinkOverAConversation() throws {
    guard #available(iOS 16.4, *) else { throw XCTSkip("opening a link needs iOS 16.4") }
    showChief(); splitOff()
    reach(chiefLink)
    let y = chiefLink.frame.minY
    app.open(URL(string: "freddai://board/fx-board-global")!)
    XCTAssertTrue(boardOpen.waitForExistence(timeout: 15), "widget link did not open the board"); sleep(2)
    close()
    assertBack(chiefLink, at: y, "widget-after-close")
  }

  /// Folding iPhone, unfolded: the board opens in the pane; closing it leaves chat and split as they were.
  func testSplitScreen() throws {
    showChief()
    let on = app.buttons["split-view-on"], off = app.buttons["split-view-off"]
    if !off.waitForExistence(timeout: 2) {
      guard on.waitForExistence(timeout: 3) else { throw XCTSkip("this screen cannot split") }
      on.tap(); sleep(2)
    }
    reach(chiefLink)
    let y = chiefLink.frame.minY
    chiefLink.tap()
    let closePane = app.buttons["Close pane"]
    XCTAssertTrue(closePane.waitForExistence(timeout: 8), "the board opens in the pane"); sleep(2); shot("split-board")
    closePane.tap(); sleep(2)
    assertBack(chiefLink, at: y, "split-after")
    XCTAssertTrue(off.exists, "split view is still on")
    XCTAssertTrue(app.scrollViews["pane-dashboard-scroll"].exists, "the pane shows the Office again")
    let row = app.scrollViews["pane-dashboard-scroll"].buttons["dashboard-board-fx-board-global"].firstMatch
    if row.exists {
      for _ in 0..<8 where !row.isHittable { app.scrollViews["pane-dashboard-scroll"].swipeUp(velocity: .slow) }
      row.tap()
      XCTAssertTrue(closePane.waitForExistence(timeout: 8), "a board from the Office pane opens in the pane"); sleep(1)
      closePane.tap(); sleep(2)
      assertBack(chiefLink, at: y, "split-office-after")
    }
    off.tap()
  }
}
