import XCTest

/// Master Chief (the full-screen tab, not a sheet) -> tap a thread card -> swipe the thread sheet down, three times, with the chat scrolled up into history.
/// The same Master Chief chat must stay visible: same scroll offset, draft kept, messages present on the first frame after the dismissal (no blank, no "Loading conversation…").
/// Needs a fixture build with VITE_COMPANION_FIXTURE_SCENARIO=thread-sheet-stack (Master Chief has an "Open Chief task" card and a long history).
/// Worst case: also build with VITE_COMPANION_FIXTURE_LATENCY=600-1400 (the snapshot after the dismissal is then slow, which used to leave the chat blank for ~1.2 s).
final class RootThreadSheetDismissUITests: XCTestCase {
  override func setUp() { continueAfterFailure = true }
  private let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
  private var web: XCUIElement { app.webViews.firstMatch }
  private func mark(_ s: String) { print("RTSMARK t=\(Int(Date().timeIntervalSince1970 * 1000)) \(s)") }

  private func swipeSheetDown() {
    let window = app.windows.firstMatch
    let point = window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: web.frame.midX - window.frame.minX, dy: web.frame.minY - window.frame.minY + 7))
    point.press(forDuration: 0.1, thenDragTo: point.withOffset(CGVector(dx: 0, dy: window.frame.height * 0.65)))
  }

  /// Scrolls the chat up into history until the card sits well clear of the header and above the keyboard (offset 200...450).
  private func positionCard(_ card: XCUIElement) {
    for _ in 0..<60 {
      let offset = card.exists ? card.frame.minY : -1
      if card.isHittable && offset >= 200 && offset <= 450 { return }
      if card.exists && offset > 450 {
        let from = web.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.5))
        from.press(forDuration: 0.05, thenDragTo: from.withOffset(CGVector(dx: 0, dy: -(offset - 320))))
      } else { web.swipeDown(velocity: .fast) }
    }
  }

  func testSwipeDownKeepsMasterChiefChatThreeTimes() {
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .light
    app.terminate()
    app.launch()
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    let composer = app.textViews.firstMatch
    XCTAssertTrue(composer.waitForExistence(timeout: 20), "Master Chief composer missing")
    sleep(3)
    composer.tap()
    composer.typeText("Chief draft stays")
    // A previous run's draft is restored at launch (web drafts persist in the app data), so the draft is whatever the composer holds now; it must survive every dismissal unchanged.
    let expectedDraft = composer.value as? String ?? ""
    XCTAssertTrue(expectedDraft.hasSuffix("Chief draft stays"), "typed draft missing: \(expectedDraft)")
    let card = web.buttons["Open Chief task"]
    XCTAssertTrue(card.waitForExistence(timeout: 10), "thread card missing")
    positionCard(card)
    XCTAssertTrue(card.isHittable, "card not reachable by scrolling up into history")
    let before = card.frame.minY
    mark("ready cardOffset=\(before)")
    for cycle in 1...3 {
      sleep(1)
      var opened = false
      for _ in 0..<3 where !opened {  // a tap that only dismisses the keyboard is retried
        if card.isHittable { card.tap() }
        opened = web.staticTexts["Check the pricing page copy"].waitForExistence(timeout: 5) || app.staticTexts["Check the pricing page copy"].waitForExistence(timeout: 1)
      }
      XCTAssertTrue(opened, "cycle \(cycle): thread sheet did not open")
      sleep(2)
      swipeSheetDown()
      mark("cycle \(cycle) swipe finished")
      // First frames after the dismissal: the Master Chief transcript is on screen at once, never blank or loading.
      XCTAssertTrue(card.waitForExistence(timeout: 0.6), "cycle \(cycle): Master Chief chat missing right after the dismissal")
      XCTAssertFalse(web.staticTexts["Loading conversation…"].exists, "cycle \(cycle): loading placeholder shown")
      XCTAssertEqual(card.frame.minY, before, accuracy: 5, "cycle \(cycle): scroll offset changed")
      XCTAssertEqual(composer.value as? String, expectedDraft, "cycle \(cycle): draft lost")
      sleep(2)
      XCTAssertEqual(card.frame.minY, before, accuracy: 5, "cycle \(cycle): scroll offset changed after the refetch")
      XCTAssertTrue(card.isHittable, "cycle \(cycle): card not hittable after dismissal")
    }
  }

  /// Same, but the sheet is closed with the X of the full-page thread (iPad: expand first; iPhone: drag the sheet to full height) instead of a swipe.
  func testCloseXKeepsMasterChiefChat() {
    XCUIDevice.shared.orientation = .portrait
    XCUIDevice.shared.appearance = .light
    app.terminate()
    app.launch()
    let control = app.segmentedControls["dashboard-page-control"]
    XCTAssertTrue(control.waitForExistence(timeout: 30), "page control missing")
    sleep(2)
    control.buttons["Master Chief"].tap()
    XCTAssertTrue(app.textViews.firstMatch.waitForExistence(timeout: 20), "Master Chief composer missing")
    sleep(3)
    let card = web.buttons["Open Chief task"]
    XCTAssertTrue(card.waitForExistence(timeout: 10), "thread card missing")
    positionCard(card)
    XCTAssertTrue(card.isHittable)
    let before = card.frame.minY
    mark("closeX ready cardMinY=\(before)")
    card.tap()
    XCTAssertTrue(web.staticTexts["Check the pricing page copy"].waitForExistence(timeout: 10) || app.staticTexts["Check the pricing page copy"].waitForExistence(timeout: 3))
    sleep(2)
    if UIDevice.current.userInterfaceIdiom == .pad { app.buttons["thread-expand"].tap() } else {
      let window = app.windows.firstMatch
      let point = window.coordinate(withNormalizedOffset: .zero).withOffset(CGVector(dx: web.frame.midX - window.frame.minX, dy: web.frame.minY - window.frame.minY + 7))
      point.press(forDuration: 0.1, thenDragTo: point.withOffset(CGVector(dx: 0, dy: -400)))
    }
    let close = app.buttons["Close conversation"]
    XCTAssertTrue(close.waitForExistence(timeout: 8), "close X missing")
    close.tap()
    mark("closeX tapped")
    XCTAssertTrue(card.waitForExistence(timeout: 0.6), "Master Chief chat missing right after the X")
    mark("closeX after cardMinY=\(card.frame.minY)")
    XCTAssertFalse(web.staticTexts["Loading conversation…"].exists)
    XCTAssertEqual(card.frame.minY, before, accuracy: 5, "scroll offset changed after the X")
    sleep(2)
    XCTAssertEqual(card.frame.minY, before, accuracy: 5, "scroll offset changed after the refetch")
  }
}
