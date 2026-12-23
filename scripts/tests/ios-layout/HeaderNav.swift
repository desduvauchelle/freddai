import XCTest

/// Navigation helpers for the unified companion header (settings gear, "Master Chief | Overview" control, call and search).
/// The drawer and its "Threads" button are gone; every test reaches the dashboard through the Overview segment.
extension XCUIApplication {
  var pageControl: XCUIElement { segmentedControls["dashboard-page-control"] }

  /// Selects the Overview segment (the app restores the last tab on launch, so it may start on Master Chief) and waits for the dashboard.
  @discardableResult
  func showOverview(timeout: TimeInterval = 20) -> Bool {
    let control = pageControl
    if control.waitForExistence(timeout: timeout) {
      let overview = control.buttons["Overview"]
      if !overview.isSelected { overview.tap() }
    }
    return scrollViews["dashboard-scroll"].waitForExistence(timeout: 10)
  }
}
