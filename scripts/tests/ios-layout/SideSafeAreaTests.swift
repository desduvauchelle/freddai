import XCTest
import UIKit
import WebKit

/// A screen with a vertical system bar (iOS 27.1, the cover display of a folding iPhone) reports it as a side safe-area inset. The page's column already ends
/// there (`.companion` pads by env(safe-area-inset-right)); the native composer, call card and call pill must end at the same edge instead of running under the bar.
final class SideSafeAreaTests: XCTestCase {
  private struct Host {
    let window: UIWindow
    let nav: UINavigationController
    let shell: ShellViewController
    func frame(_ v: UIView) -> CGRect { v.convert(v.bounds, to: nav.view) }
    func layout() { window.layoutIfNeeded(); nav.view.layoutIfNeeded(); shell.view.layoutIfNeeded(); window.layoutIfNeeded() }
  }

  @MainActor
  private func makeHost(_ size: CGSize, side: UIEdgeInsets) -> Host {
    let shell = ShellViewController(webView: WKWebView(frame: .zero))
    shell.idiomOverride = .phone
    let nav = UINavigationController(rootViewController: shell)
    nav.additionalSafeAreaInsets = UIEdgeInsets(top: 0, left: side.left, bottom: 20, right: side.right)
    let container = UIViewController()
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 2000, height: 2000))
    window.rootViewController = container
    window.isHidden = false
    container.addChild(nav)
    nav.view.frame = CGRect(origin: .zero, size: size)
    container.view.addSubview(nav.view)
    nav.didMove(toParent: container)
    let host = Host(window: window, nav: nav, shell: shell)
    host.layout()
    return host
  }

  private func find(_ id: String, in v: UIView) -> UIView? {
    if v.accessibilityIdentifier == id { return v }
    for s in v.subviews { if let f = find(id, in: s) { return f } }
    return nil
  }

  func testFooterWidthRule() {
    XCTAssertEqual(CompanionLayout.footerWidth(viewWidth: 466, safe: UIEdgeInsets(top: 0, left: 0, bottom: 20, right: 84)), 382)
    XCTAssertEqual(CompanionLayout.footerWidth(viewWidth: 393, safe: UIEdgeInsets(top: 59, left: 0, bottom: 34, right: 0)), 393)
    XCTAssertEqual(CompanionLayout.footerWidth(viewWidth: 50, safe: UIEdgeInsets(top: 0, left: 40, bottom: 0, right: 40)), 0)
  }

  /// Cover display of the folding iPhone: 466 x 678 pt with the system's vertical bar on the trailing edge (about 84 pt).
  @MainActor
  func testComposerStopsAtTheVerticalBar() {
    for mode in [ShellMode.commander, .conversation] {
      let host = makeHost(CGSize(width: 466, height: 678), side: UIEdgeInsets(top: 0, left: 0, bottom: 0, right: 84))
      host.shell.apply(mode: mode, title: "T", placeholder: "Message")
      host.layout()
      let composer = host.frame(host.shell.composer)
      XCTAssertEqual(composer.minX, 0, accuracy: 0.5, "\(mode)")
      XCTAssertEqual(composer.maxX, 382, accuracy: 0.5, "\(mode): the composer ends where the page column ends")
      // The glass card keeps the phone's 12 pt gutter inside that column.
      let send = host.shell.composer.subviews.flatMap { [$0] + $0.subviews }.map { host.frame($0) }.map(\.maxX).max() ?? 0
      XCTAssertLessThanOrEqual(send, 382 - 12 + 0.5, "\(mode): no part of the composer is under the bar")
    }
  }

  @MainActor
  func testCallCardAndPillStopAtTheVerticalBar() throws {
    let host = makeHost(CGSize(width: 466, height: 678), side: UIEdgeInsets(top: 0, left: 0, bottom: 0, right: 84))
    var call = CallState(active: true, startedAt: 1_800_000_000_000, muted: false, phase: "listening")
    call.inline = true; call.label = "Listening"
    host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: call)
    host.layout()
    XCTAssertLessThanOrEqual(host.frame(host.shell.callControls.cardView).maxX, 382 + 0.5)
    XCTAssertEqual(host.frame(host.shell.callControls.cardView).midX, 191, accuracy: 1, "the card is centred in the column, not in the screen")
    call.inline = false
    host.shell.apply(mode: .dashboard, title: "Dashboard", placeholder: nil, call: call)
    host.layout()
    XCTAssertEqual(host.frame(host.shell.callPillBar.pill).midX, 191, accuracy: 1, "the pill is centred in the column")
  }

  /// Ordinary iPhones (no side insets) and the leading-edge variant.
  @MainActor
  func testNoSideInsetIsUnchangedAndLeadingBarIsMirrored() {
    let plain = makeHost(CGSize(width: 393, height: 852), side: .zero)
    plain.shell.apply(mode: .conversation, title: "T", placeholder: "Message")
    plain.layout()
    XCTAssertEqual(plain.frame(plain.shell.composer).minX, 0, accuracy: 0.5)
    XCTAssertEqual(plain.frame(plain.shell.composer).maxX, 393, accuracy: 0.5)
    let leading = makeHost(CGSize(width: 466, height: 678), side: UIEdgeInsets(top: 0, left: 84, bottom: 0, right: 0))
    leading.shell.apply(mode: .conversation, title: "T", placeholder: "Message")
    leading.layout()
    XCTAssertEqual(leading.frame(leading.shell.composer).minX, 84, accuracy: 0.5)
    XCTAssertEqual(leading.frame(leading.shell.composer).maxX, 466, accuracy: 0.5)
  }

  /// Cover display: the home toggle and the call button move from the header into the system's vertical bar (bar items that prefer the vertical axis).
  @MainActor
  func testHomeToggleAndCallMoveToTheVerticalBar() {
    let host = makeHost(CGSize(width: 466, height: 678), side: UIEdgeInsets(top: 0, left: 0, bottom: 0, right: 84))
    let shell = host.shell
    shell.apply(mode: .dashboard, title: "", placeholder: "Message")
    host.layout()
    func ids() -> [String] { (shell.navigationItem.rightBarButtonItems ?? []).compactMap(\.accessibilityIdentifier) }
    // Without the bar (every other iPhone, iPad, the unfolded screen): the segmented toggle is the title, no rail buttons.
    XCTAssertFalse(shell.hasVerticalBar)
    XCTAssertEqual(shell.navigationItem.titleView?.accessibilityIdentifier, "dashboard-page-control")
    XCTAssertFalse(ids().contains("home-page-chief"))
    XCTAssertTrue(ids().contains("call-phone"))

    shell.verticalBarOverride = true
    host.layout()
    // Compact icon rail: the header is empty and one bar item carries the rail (toggle, call, menu) for the system's vertical bar.
    XCTAssertEqual(shell.chromeRail, .system)
    XCTAssertEqual(shell.navigationItem.titleView?.accessibilityIdentifier, "home-title-empty", "the toggle left the header")
    XCTAssertEqual(ids(), ["chrome-rail-item"])
    if #available(iOS 27.1, *) { XCTAssertEqual(shell.railItem.axisBehavior, .verticalPreferred) }
    let rail = shell.rail
    XCTAssertTrue(rail.isDescendant(of: shell.railItem.customView!))
    XCTAssertTrue(rail.office.ringed, "Overview is the selected page")
    XCTAssertFalse(rail.chief.ringed)
    XCTAssertFalse(rail.call.isHidden)
    XCTAssertTrue(rail.split.isHidden, "no split toggle on the small screen")
    XCTAssertNotNil(rail.more.menu)
    for button in [rail.chief, rail.office, rail.call, rail.more] as [UIView] {
      XCTAssertTrue(button.point(inside: CGPoint(x: button.bounds.minX - 6, y: button.bounds.midY), with: nil), "the touch area spans the rail's width")
    }
    XCTAssertTrue(shell.composer.compact, "one-line composer with the rail")
    // One tap drives the same page control as the header toggle (the switch itself is the shell's existing page logic; with no Master Chief
    // in this bare shell it falls back to the Overview, which the UI test covers end to end).
    XCTAssertNotNil(rail.onPage)
    // A thread keeps its title in the header and the two-row composer; only the call button is a rail candidate there.
    shell.apply(mode: .conversation, title: "T", placeholder: "Message")
    host.layout()
    XCTAssertEqual(shell.chromeRail, .none)
    XCTAssertNotNil(shell.navigationItem.titleView)
    XCTAssertFalse(ids().contains("chrome-rail-item"))
    XCTAssertTrue(ids().contains("call-phone"))
    XCTAssertFalse(shell.composer.compact)
    // The composer still ends at the bar.
    XCTAssertEqual(host.frame(shell.composer).maxX, 382, accuracy: 0.5)

    // Unfolding (the bar goes away) on a screen that cannot split restores the header toggle.
    shell.apply(mode: .dashboard, title: "", placeholder: "Message")
    shell.verticalBarOverride = false
    host.layout()
    XCTAssertEqual(shell.chromeRail, .none)
    XCTAssertEqual(shell.navigationItem.titleView?.accessibilityIdentifier, "dashboard-page-control")
    XCTAssertTrue(ids().contains("call-phone"))
    XCTAssertFalse(shell.composer.compact)
  }

  /// Unfolded folding iPhone without a vertical bar: the rail is a 68 pt column on the trailing edge and the header bar is gone.
  @MainActor
  func testRailColumnOnTheUnfoldedScreen() {
    let host = makeHost(CGSize(width: 951, height: 669), side: .zero)
    let shell = host.shell
    shell.apply(mode: .dashboard, title: "", placeholder: "Message")
    host.layout()
    XCTAssertEqual(shell.chromeRail, .leading)
    XCTAssertEqual(shell.navigationController?.isNavigationBarHidden, true)
    XCTAssertEqual(shell.navigationController?.additionalSafeAreaInsets.right, ChromeRailView.columnWidth)
    let frame = host.frame(shell.rail)
    XCTAssertEqual(frame.maxX, 951, accuracy: 0.5, "the rail is on the trailing edge")
    XCTAssertEqual(host.frame(shell.composer).maxX, 951 - ChromeRailView.columnWidth, accuracy: 0.5, "the page ends at the rail")
    XCTAssertEqual(frame.width, ChromeRailView.columnWidth, accuracy: 0.5)
    XCTAssertTrue(shell.rail.split.isHidden, "the Overview does not split")
    // Every control is a 44 pt target with a clear gap to the next, inside the pill.
    shell.rail.layoutIfNeeded()
    let shown = [shell.rail.chief, shell.rail.office, shell.rail.call, shell.rail.more] as [UIView]
    for (a, b) in zip(shown, shown.dropFirst()) {
      XCTAssertGreaterThanOrEqual(min(a.bounds.width, a.bounds.height), 44)
      XCTAssertGreaterThanOrEqual(host.frame(b).minY - host.frame(a).maxY, 12 - 0.5, "clear gap between rail controls")
    }
    // A thread gets its header back and the rail's column is returned to the page.
    shell.apply(mode: .conversation, title: "T", placeholder: "Message")
    host.layout()
    XCTAssertEqual(shell.chromeRail, .none)
    XCTAssertEqual(shell.navigationController?.isNavigationBarHidden, false)
    XCTAssertEqual(shell.navigationController?.additionalSafeAreaInsets.right, 0)
    XCTAssertNil(shell.rail.superview)
  }
}
