import XCTest

/// Drives the dashboard "View options > Columns" menu with real taps and screenshots each step.
/// Output: $FREDDAI_COLUMNS_DIR (default /tmp/dashboard-columns). Run on the iPhone or iPad simulator:
/// FREDDAI_SKIP_FIXTURE_BUILD=1 FREDDAI_SIM_DEVICE=<udid> XCODEBUILD_EXTRA="-only-testing:CompanionLayoutUITests/DashboardColumnsUITests" bash scripts/test-ios-layout.sh --ui
final class DashboardColumnsUITests: XCTestCase {
  private var dir: String { ProcessInfo.processInfo.environment["FREDDAI_COLUMNS_DIR"] ?? "/tmp/dashboard-columns" }
  private var idiom: String { UIDevice.current.userInterfaceIdiom == .pad ? "ipad" : "iphone" }
  private func shoot(_ name: String) {
    sleep(1)
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    try? XCUIScreen.main.screenshot().pngRepresentation.write(to: URL(fileURLWithPath: "\(dir)/\(idiom)-tap-\(name).png"))
  }
  func testColumnsMenu() {
    let app = XCUIApplication(bundleIdentifier: "com.freddai.companion")
    app.terminate(); app.launch(); sleep(3)
    XCTAssertTrue(app.showOverview(timeout: 15))
    let scroll = app.scrollViews["dashboard-scroll"]
    let options = app.buttons["View options"]
    for _ in 0..<8 where !(options.exists && options.isHittable) { scroll.swipeUp(velocity: .slow) }
    XCTAssertTrue(options.isHittable, "View options button not reachable")
    shoot("0-before")
    options.tap()
    shoot("1-menu-open")
    let columns = app.buttons["Columns"]
    XCTAssertTrue(columns.waitForExistence(timeout: 3), "Columns submenu missing")
    columns.tap()
    shoot("2-columns-submenu")
    let pick = app.buttons[idiom == "ipad" ? "5" : "1"]
    XCTAssertTrue(pick.waitForExistence(timeout: 3), "choice missing")
    pick.tap()
    shoot("3-after-pick")
    options.tap(); app.buttons["Columns"].tap()
    let other = app.buttons[idiom == "ipad" ? "2" : "2"]
    XCTAssertTrue(other.waitForExistence(timeout: 3)); other.tap()
    shoot("4-after-second-pick")
    scroll.swipeUp(velocity: .slow); scroll.swipeUp(velocity: .slow); shoot("4b-grid-after-second-pick")
  }
}
