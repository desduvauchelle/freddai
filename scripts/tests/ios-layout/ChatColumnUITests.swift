import XCTest
import UIKit

/// Run with the offline fixture. The iPad composer tracks the accessible assistant article,
/// while iPhone keeps its existing inset. Capture each state for pixel-level review.
final class ChatColumnUITests: XCTestCase {
  func testChatColumn() throws {
    continueAfterFailure = false
    let device = XCUIDevice.shared
    defer { device.orientation = .portrait }
    device.orientation = .landscapeLeft
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.launch()
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    let dir = root.appendingPathComponent("output/chat-column")
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    func capture(_ name: String, landscape: Bool = true) throws {
      sleep(2)
      let shot = XCUIScreen.main.screenshot()
      try Upright.png(shot, landscape: landscape).write(to: dir.appendingPathComponent(name + ".png"))
      let panel = app.webViews.firstMatch.frame
      let composer = app.textViews.firstMatch.frame
      if UIDevice.current.userInterfaceIdiom == .pad {
        let message = app.otherElements["Assistant message, article"].firstMatch.frame
        XCTAssertEqual(composer.minX, message.minX, accuracy: 1, name)
        XCTAssertEqual(composer.maxX, message.maxX, accuracy: 1, name)
      } else {
        XCTAssertEqual(composer.minX - panel.minX, 12, accuracy: 1, name)
        XCTAssertEqual(panel.maxX - composer.maxX, 12, accuracy: 1, name)
      }
      try app.debugDescription.write(to: dir.appendingPathComponent(name + ".txt"), atomically: true, encoding: .utf8)
    }
    func check(_ name: String) throws {
      // Start the long fixture at the same place even when a previous run restored its scroll position.
      if name == "chief", UIDevice.current.userInterfaceIdiom == .pad {
        let article = app.otherElements["Assistant message, article"].firstMatch
        for _ in 0..<4 where article.frame.minY < 0 {
          app.webViews.firstMatch.swipeDown()
        }
      }
      try capture(name)
      let field = app.textViews.firstMatch
      XCTAssertTrue(field.waitForExistence(timeout: 5))
      let start = app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.60))
      start.press(forDuration: 0.05, thenDragTo: app.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.25)))
      try capture(name + "-scroll")
      if name == "chief", UIDevice.current.userInterfaceIdiom == .pad {
        let article = app.otherElements["Assistant message, article"].firstMatch
        let position = article.frame.minY
        XCTAssertLessThan(position, 0)
        device.orientation = .portrait
        try capture("chief-reading", landscape: false)
        device.orientation = .landscapeLeft
        try capture("chief-reading-return")
        XCTAssertEqual(article.frame.minY, position, accuracy: 2)
      }
      field.tap()
      try capture(name + "-keyboard")
      device.orientation = .portrait
      try capture(name + "-portrait", landscape: false)
      device.orientation = .landscapeLeft
      try capture(name + "-return")
    }
    func dismissSheet() {
      if app.buttons["thread-collapse"].exists { app.buttons["thread-collapse"].tap() }
      let handle = app.otherElements["sheet-drag-handle"]
      if handle.exists {
        let start = handle.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.3))
        start.press(forDuration: 0.1, thenDragTo: start.withOffset(CGVector(dx: 0, dy: 580)))
        sleep(1)
      }
    }
    sleep(3)
    dismissSheet()
    XCTAssertTrue(app.showOverview())
    let thread = app.buttons.matching(NSPredicate(format: "identifier BEGINSWITH %@", "dashboard-thread-")).firstMatch
    XCTAssertTrue(thread.waitForExistence(timeout: 8))
    for _ in 0..<6 where !thread.isHittable { app.scrollViews["dashboard-scroll"].swipeUp(velocity: .slow) }
    thread.tap()
    sleep(2)
    try capture("sheet")
    if app.buttons["thread-expand"].exists { app.buttons["thread-expand"].tap() }
    try check("thread")
    app.terminate()
    app.launch()
    sleep(3)
    dismissSheet()
    XCTAssertTrue(app.pageControl.waitForExistence(timeout: 15))
    app.pageControl.buttons["Master Chief"].tap()
    sleep(2)
    if app.buttons["thread-expand"].exists {
      try capture("chief-sheet")
      app.buttons["thread-expand"].tap()
    }
    try check("chief")
  }
}
