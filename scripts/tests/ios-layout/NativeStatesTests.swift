import XCTest
import UIKit

/// Dashboard state selection (loading / offline / empty / content) and composer draft attribution.
final class NativeStatesTests: XCTestCase {
  private func model(_ json: String) throws -> DashboardModel {
    try JSONDecoder().decode(DashboardModel.self, from: Data(json.utf8))
  }
  private let withProject = #"{"connected":true,"busy":false,"agent":"Claude","projects":[{"id":"p1","name":"One","color":"red","assistant":"claude","activity":"","model":"","canStart":true}]}"#
  private let nothing = #"{"connected":true,"busy":false,"agent":"Claude","projects":[]}"#

  // MARK: Dashboard state selection

  func testNoModelIsLoadingWhileConnectingOrOk() {
    XCTAssertEqual(DashboardStateSelector.select(model: nil, connection: .connecting), .loading)
    XCTAssertEqual(DashboardStateSelector.select(model: nil, connection: .ok), .loading)
  }
  func testNoModelIsOfflineWhenDown() {
    XCTAssertEqual(DashboardStateSelector.select(model: nil, connection: .down), .offline)
  }
  func testModelWithContentKeepsContentAndShowsBannerOnlyWhenDown() throws {
    let m = try model(withProject)
    XCTAssertEqual(DashboardStateSelector.select(model: m, connection: .ok), .content(offlineBanner: false))
    XCTAssertEqual(DashboardStateSelector.select(model: m, connection: .connecting), .content(offlineBanner: false))
    XCTAssertEqual(DashboardStateSelector.select(model: m, connection: .down), .content(offlineBanner: true))
  }
  func testGenuinelyEmptyModelIsEmptyOnlyOverAWorkingLink() throws {
    let m = try model(nothing)
    XCTAssertEqual(DashboardStateSelector.select(model: m, connection: .ok), .empty)
    XCTAssertEqual(DashboardStateSelector.select(model: m, connection: .connecting), .empty)
    // An empty model with the Mac unreachable could be a stale snapshot: never claim "nothing here".
    XCTAssertEqual(DashboardStateSelector.select(model: m, connection: .down), .offline)
  }
  func testBoardsOrWaitingThreadsAloneAreNotEmpty() throws {
    let boards = try model(#"{"connected":true,"busy":false,"agent":"Claude","projects":[],"globalBoards":[{"id":"b","title":"Board"}]}"#)
    XCTAssertFalse(boards.hasNothingToShow)
    let waiting = try model(#"{"connected":true,"busy":false,"agent":"Claude","projects":[],"needsYou":[{"id":"t","title":"T","project":"p"}]}"#)
    XCTAssertFalse(waiting.hasNothingToShow)
  }
  func testConnectionParsing() {
    XCTAssertEqual(DashboardConnection(raw: "ok"), .ok)
    XCTAssertEqual(DashboardConnection(raw: "down"), .down)
    XCTAssertEqual(DashboardConnection(raw: "connecting"), .connecting)
    XCTAssertEqual(DashboardConnection(raw: "anything"), .connecting)
  }
  func testModelEqualityLetsTheViewSkipIdenticalRenders() throws {
    XCTAssertEqual(try model(withProject), try model(withProject))
    XCTAssertNotEqual(try model(withProject), try model(nothing))
  }

  // MARK: Rendered states

  private func find(_ id: String, in view: UIView) -> UIView? {
    if view.accessibilityIdentifier == id { return view }
    for sub in view.subviews { if let hit = find(id, in: sub) { return hit } }
    return nil
  }
  private func host(_ dashboard: DashboardView) -> UIWindow {
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 844))
    window.rootViewController = UIViewController()
    dashboard.frame = window.bounds
    window.rootViewController?.view.addSubview(dashboard)
    window.makeKeyAndVisible()
    dashboard.layoutIfNeeded()
    return window
  }
  func testDashboardDrawsLoadingThenOfflineWithRetryThenContentWithBanner() throws {
    let dashboard = DashboardView(frame: .zero)
    var retries = 0
    dashboard.onRetry = { retries += 1 }
    dashboard.setConnection(state: "connecting")
    let window = host(dashboard)
    dashboard.setConnection(state: "connecting")
    dashboard.layoutIfNeeded()
    XCTAssertNotNil(find("dashboard-loading", in: dashboard), "no model + connecting must show the loading placeholder")
    dashboard.setConnection(state: "down", detail: "Make sure Freddai is open on your Mac and both devices are online.")
    dashboard.layoutIfNeeded()
    XCTAssertNil(find("dashboard-loading", in: dashboard))
    XCTAssertNotNil(find("dashboard-offline", in: dashboard), "no model + down must show the offline state")
    (find("dashboard-offline-retry", in: dashboard) as? UIButton)?.sendActions(for: .touchUpInside)
    XCTAssertEqual(retries, 1)
    dashboard.apply(try model(withProject))
    dashboard.layoutIfNeeded()
    XCTAssertNil(find("dashboard-offline", in: dashboard))
    XCTAssertNotNil(find("dashboard-offline-banner", in: dashboard), "model + down keeps content and adds the banner")
    dashboard.setConnection(state: "ok")
    dashboard.layoutIfNeeded()
    XCTAssertNil(find("dashboard-offline-banner", in: dashboard), "the banner goes away when the link returns")
    dashboard.apply(try model(nothing))
    dashboard.layoutIfNeeded()
    XCTAssertNotNil(find("dashboard-empty", in: dashboard), "an empty model over a working link shows the explicit empty state")
    _ = window
  }

  func testQueuedWordingOnlyAppearsOnceTheLinkIsActuallyDown() throws {
    let notConnected = #"{"connected":false,"busy":false,"agent":"Claude","projects":[{"id":"p1","name":"One","color":"red","assistant":"claude","activity":"","model":"","canStart":true}]}"#
    let dashboard = DashboardView(frame: .zero)
    dashboard.setConnection(state: "connecting")
    let window = host(dashboard)
    dashboard.apply(try model(notConnected))
    dashboard.layoutIfNeeded()
    XCTAssertFalse(allLabels(in: dashboard).contains { $0.contains("Queued messages") }, "the initial connect of a healthy launch must not talk about reconnecting")
    dashboard.setConnection(state: "down")
    dashboard.layoutIfNeeded()
    XCTAssertTrue(allLabels(in: dashboard).contains { $0.contains("Queued messages will send when your Mac reconnects") })
    _ = window
  }
  private func allLabels(in view: UIView) -> [String] {
    var out: [String] = []
    if let label = view as? UILabel, let text = label.text { out.append(text) }
    for sub in view.subviews { out += allLabels(in: sub) }
    return out
  }

  // MARK: Draft attribution

  func testDraftIsFiledUnderTheThreadItWasTypedIn() {
    let tracker = ComposerDraftTracker(activeKey: "A")
    tracker.record(text: "hel")
    tracker.record(text: "hello")
    // The user switches to B inside the debounce window.
    let flushed = tracker.switchKey("B")
    XCTAssertEqual(flushed, [ComposerDraftUpdate(thread: "A", text: "hello")])
    tracker.record(text: "other")
    XCTAssertEqual(tracker.drain(), [ComposerDraftUpdate(thread: "B", text: "other")])
  }
  func testNothingIsRecordedWithoutAThread() {
    let tracker = ComposerDraftTracker()
    XCTAssertFalse(tracker.record(text: "dashboard text"))
    XCTAssertFalse(tracker.hasPending)
    XCTAssertEqual(tracker.drain(), [])
  }
  func testOnlyTheLatestTextPerThreadIsKept() {
    let tracker = ComposerDraftTracker(activeKey: "A")
    tracker.record(text: "one"); tracker.record(text: "two")
    XCTAssertEqual(tracker.drain(), [ComposerDraftUpdate(thread: "A", text: "two")])
    // Switching away and back inside one window: each switch hands over what belonged to the thread being left.
    tracker.record(text: "a1")
    XCTAssertEqual(tracker.switchKey("B"), [ComposerDraftUpdate(thread: "A", text: "a1")])
    tracker.record(text: "b1")
    XCTAssertEqual(tracker.switchKey("A"), [ComposerDraftUpdate(thread: "B", text: "b1")])
  }
  func testSwitchingToTheSameThreadFlushesNothing() {
    let tracker = ComposerDraftTracker(activeKey: "A")
    tracker.record(text: "x")
    XCTAssertEqual(tracker.switchKey("A"), [])
    XCTAssertTrue(tracker.hasPending)
  }
  func testSendDiscardsTheDraftThatWasWaiting() {
    let tracker = ComposerDraftTracker(activeKey: "A")
    tracker.record(text: "to be sent")
    tracker.discardPending(for: "A")
    XCTAssertFalse(tracker.hasPending)
  }
  func testForwarderFlushesImmediatelyOnSwitchAndAfterTheDebounce() {
    let forwarder = ComposerDraftForwarder()
    var received: [[ComposerDraftUpdate]] = []
    forwarder.emit = { received.append($0) }
    forwarder.switchKey("A")
    forwarder.textChanged("draft in A")
    XCTAssertTrue(received.isEmpty, "typing alone waits for the debounce")
    forwarder.switchKey("B")
    XCTAssertEqual(received, [[ComposerDraftUpdate(thread: "A", text: "draft in A")]])
    forwarder.textChanged("draft in B")
    let done = expectation(description: "debounce")
    DispatchQueue.main.asyncAfter(deadline: .now() + ComposerDraftForwarder.debounce + 0.3) { done.fulfill() }
    wait(for: [done], timeout: 3)
    XCTAssertEqual(received.last, [ComposerDraftUpdate(thread: "B", text: "draft in B")])
    forwarder.sent()
    XCTAssertEqual(received.last, [ComposerDraftUpdate(thread: "B", text: "")])
  }

  // MARK: Launch cover (cold launch restoring Master Chief)

  private func cover(_ edit: (inout LaunchCoverPolicy.Inputs) -> Void = { _ in }) -> LaunchCoverPolicy.Reason? {
    var i = LaunchCoverPolicy.Inputs(coverActive: true, restorePending: true, mode: .other, homeCommander: false,
      modelReceived: false, hasCommander: false, sinceLaunch: 0.3, sinceRequest: nil)
    edit(&i)
    return LaunchCoverPolicy.evaluate(i)
  }
  func testLaunchCoverKeepsCoveringBeforeModeAndWhileDashboardRestoreIsInFlight() {
    XCTAssertNil(cover())
    XCTAssertNil(cover { $0.mode = .dashboard })
    XCTAssertNil(cover { $0.mode = .dashboard; $0.modelReceived = true; $0.hasCommander = true })
    XCTAssertNil(cover { $0.mode = .dashboard; $0.modelReceived = true; $0.hasCommander = true; $0.restorePending = false; $0.sinceRequest = 0.8 })
  }
  func testLaunchCoverEndsWhenCommanderHomeIsEntered() {
    XCTAssertEqual(cover { $0.mode = .commander; $0.homeCommander = true; $0.restorePending = false; $0.sinceRequest = 0.3 }, .commanderEntered)
  }
  func testLaunchCoverEndsWhenRestoreIsAbandoned() {
    XCTAssertEqual(cover { $0.mode = .dashboard; $0.restorePending = false }, .restoreAbandoned)
    XCTAssertEqual(cover { $0.mode = .dashboard; $0.modelReceived = true; $0.hasCommander = false }, .noCommander)
  }
  func testLaunchCoverEndsWhenAThreadOrOtherNonDashboardModeOpens() {
    for m in [ShellMode.conversation, .project, .new, .callReview, .board] {
      XCTAssertEqual(cover { $0.mode = m }, .modeLeftHome, "\(m)")
    }
    // A commander that is not the home tab (thread sheet / back) is a thread opening, not the restore.
    XCTAssertEqual(cover { $0.mode = .commander; $0.homeCommander = false }, .modeLeftHome)
  }
  func testLaunchCoverTimesOutWhenWebNeverEntersCommander() {
    XCTAssertNil(cover { $0.mode = .dashboard; $0.modelReceived = true; $0.hasCommander = true; $0.restorePending = false; $0.sinceRequest = 2.4; $0.sinceLaunch = 3 })
    XCTAssertEqual(cover { $0.mode = .dashboard; $0.modelReceived = true; $0.hasCommander = true; $0.restorePending = false; $0.sinceRequest = 2.5; $0.sinceLaunch = 3 }, .timeout)
  }
  func testLaunchCoverHasAnAbsoluteCapEvenIfTheDashboardModelNeverArrives() {
    XCTAssertNil(cover { $0.sinceLaunch = 3.9 })
    XCTAssertEqual(cover { $0.sinceLaunch = 4 }, .timeout)
    XCTAssertEqual(cover { $0.mode = .dashboard; $0.sinceLaunch = 4.5 }, .timeout)
  }
  func testLaunchCoverNeverActsWhenInactive() {
    XCTAssertNil(cover { $0.coverActive = false; $0.homeCommander = true; $0.sinceLaunch = 99 })
  }
}
