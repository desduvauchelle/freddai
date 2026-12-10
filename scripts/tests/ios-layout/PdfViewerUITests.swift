import XCTest

/// Fixture-only: opens the "PDF viewer samples" thread, taps a PDF link and screenshots what appears.
/// Env: FREDDAI_PDF_PHASE=before|after (file prefix), FREDDAI_PDF_DIR (default <repo>/output/verification/pdf-viewer), FREDDAI_PDF_DEVICE=iphone|ipad (file suffix).
/// Needs the fixture build (scripts/ios-sim-fixture.sh), which serves the PDFs from packages/app/src/mobile/fixture-pdfs.
final class PdfViewerUITests: XCTestCase {
  private let appID = "com.freddai.companion"
  private var env: [String: String] { ProcessInfo.processInfo.environment }
  private var phase: String { env["FREDDAI_PDF_PHASE"] ?? "after" }
  private var device: String { env["FREDDAI_PDF_DEVICE"] ?? "iphone" }
  private var dir: String {
    let root = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent()
    return env["FREDDAI_PDF_DIR"] ?? root.appendingPathComponent("output/verification/pdf-viewer").path
  }
  override func setUp() { continueAfterFailure = true }

  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = XCUIScreen.main.screenshot()
    try? png.pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(phase)-\(device)-\(name).png"))
    let a = XCTAttachment(screenshot: png); a.name = "\(phase)-\(device)-\(name)"; a.lifetime = .keepAlways; add(a)
  }

  /// Launches the fixture app, opens the PDF thread and returns the app (the thread's web content is showing).
  private func openPdfThread() -> XCUIApplication {
    XCUIDevice.shared.orientation = .portrait
    if #available(iOS 17.0, *) { XCUIDevice.shared.appearance = .light }
    let app = XCUIApplication(bundleIdentifier: appID)
    app.terminate(); app.launch()
    sleep(3)
    let tile = app.buttons["companion-dashboard"]
    if !tile.waitForExistence(timeout: 6) {
      let menu = app.buttons["Threads"]
      if menu.waitForExistence(timeout: 10) { menu.tap() }
      _ = tile.waitForExistence(timeout: 5)
    }
    if tile.exists { tile.tap() }
    XCTAssertTrue(app.scrollViews["dashboard-scroll"].waitForExistence(timeout: 10), "dashboard did not appear")
    let row = app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@ OR identifier CONTAINS %@", "PDF viewer samples", "PDF viewer samples")).firstMatch
    XCTAssertTrue(row.waitForExistence(timeout: 8), "no PDF viewer samples row")
    for _ in 0..<6 where !row.isHittable { app.scrollViews["dashboard-scroll"].swipeUp(velocity: .slow) }
    row.tap()
    XCTAssertTrue(app.buttons["Close conversation"].waitForExistence(timeout: 10), "thread did not open")
    sleep(2)
    return app
  }
  private func link(_ app: XCUIApplication, _ text: String) -> XCUIElement {
    app.descendants(matching: .any).matching(NSPredicate(format: "label CONTAINS %@", text)).firstMatch
  }
  private func openLink(_ app: XCUIApplication, _ text: String) {
    let l = link(app, text)
    XCTAssertTrue(l.waitForExistence(timeout: 8), "link \(text) not found")
    l.tap()
  }

  private func openViewer(_ text: String) -> XCUIApplication {
    let app = openPdfThread(); openLink(app, text)
    XCTAssertTrue(app.buttons["pdf-close"].waitForExistence(timeout: 15), "native PDF viewer did not open for \(text)")
    sleep(2)
    return app
  }
  private func scrollTo(_ app: XCUIApplication, page: Int) {
    let w = app.windows.firstMatch
    let from = w.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.7)), to = w.coordinate(withNormalizedOffset: CGVector(dx: 0.5, dy: 0.2))
    let pill = app.descendants(matching: .any).matching(NSPredicate(format: "label == %@", "Page \(page) of 12")).firstMatch
    for _ in 0..<30 where !pill.exists { from.press(forDuration: 0.05, thenDragTo: to, withVelocity: .slow, thenHoldForDuration: 0.1) }
  }
  func testAfterLetterFit() { _ = openViewer("Quarterly report"); shoot("fit") }
  func testAfterLetterPage7() { let app = openViewer("Quarterly report"); scrollTo(app, page: 7); shoot("page7") }
  func testAfterLetterZoom() {
    let app = openViewer("Quarterly report")
    app.windows.firstMatch.coordinate(withNormalizedOffset: CGVector(dx: 0.3, dy: 0.45)).doubleTap(); sleep(2); shoot("zoom")
  }
  func testAfterSlides() { _ = openViewer("Slide deck"); shoot("slides") }
  func testAfterCorrupt() { _ = openViewer("Broken file"); shoot("corrupt") }
  func testBeforeLetter() { let app = openPdfThread(); openLink(app, "Quarterly report"); sleep(4); shoot("letter") }
  func testBeforeSlides() { let app = openPdfThread(); openLink(app, "Slide deck"); sleep(4); shoot("slides") }
}
