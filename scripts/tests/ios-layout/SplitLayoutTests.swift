import XCTest
import UIKit
import WebKit

/// Optional two-pane layout on the unfolded display of a folding iPhone: conversation left, workspace pane right (`SplitLayout`, applied by `ShellViewController`).
/// Sizes are the ones the real device reports: cover display 466 x 678 pt with an 84 pt vertical system bar, inner display 669 x 951 pt.
final class SplitLayoutTests: XCTestCase {
  private static let inner = CGSize(width: 669, height: 951), innerLandscape = CGSize(width: 951, height: 669), cover = CGSize(width: 466, height: 678)

  // MARK: Rules

  func testSendingDismissesTheKeyboardOnPhonesOnly() {
    XCTAssertTrue(CompanionLayout.dismissesKeyboardAfterSend(idiom: .phone))
    XCTAssertFalse(CompanionLayout.dismissesKeyboardAfterSend(idiom: .pad))
    XCTAssertFalse(CompanionLayout.dismissesKeyboardAfterSend(idiom: .mac))
  }

  func testOnlyTheUnfoldedPhoneScreenCanSplit() {
    XCTAssertFalse(SplitLayout.available(size: Self.inner, side: 0, idiom: .phone), "held upright the unfolded screen stays one column")
    XCTAssertTrue(SplitLayout.roomy(size: Self.inner, side: 0, idiom: .phone))
    XCTAssertTrue(SplitLayout.available(size: Self.innerLandscape, side: 0, idiom: .phone))
    XCTAssertFalse(SplitLayout.available(size: Self.cover, side: 84, idiom: .phone), "folded: the cover display is too narrow")
    XCTAssertFalse(SplitLayout.available(size: CGSize(width: 440, height: 956), side: 0, idiom: .phone), "iPhone 16 Pro Max portrait")
    XCTAssertFalse(SplitLayout.available(size: CGSize(width: 956, height: 440), side: 124, idiom: .phone), "iPhone 16 Pro Max landscape")
    XCTAssertFalse(SplitLayout.available(size: CGSize(width: 956, height: 440), side: 0, idiom: .phone), "a wide but short screen is not enough")
    XCTAssertFalse(SplitLayout.available(size: CGSize(width: 393, height: 852), side: 0, idiom: .phone))
    XCTAssertFalse(SplitLayout.available(size: CGSize(width: 1133, height: 744), side: 0, idiom: .pad), "iPad keeps its own layout")
    XCTAssertFalse(SplitLayout.available(size: CGSize(width: 660, height: 951), side: 84, idiom: .phone), "a system side bar counts against the width")
  }

  func testPanesNeedTheOptionAConversationAndAWideScreen() {
    let on = SplitLayout.panes(enabled: true, chat: true, size: Self.innerLandscape, side: 0, idiom: .phone, ratio: nil)
    XCTAssertEqual(on, SplitLayout.Panes(chat: 418, pane: 533), "default: 44% conversation, the workspace gets the larger part")
    XCTAssertNil(SplitLayout.panes(enabled: false, chat: true, size: Self.innerLandscape, side: 0, idiom: .phone, ratio: nil), "off by the user's choice")
    XCTAssertNil(SplitLayout.panes(enabled: true, chat: false, size: Self.innerLandscape, side: 0, idiom: .phone, ratio: nil), "Overview / new thread / board keep the full width")
    XCTAssertNil(SplitLayout.panes(enabled: true, chat: true, size: Self.cover, side: 84, idiom: .phone, ratio: nil), "folded")
    XCTAssertNil(SplitLayout.panes(enabled: true, chat: true, size: Self.innerLandscape, side: 0, idiom: .pad, ratio: nil))
  }

  func testPaneWidthsStayUsableAtEveryDividerPosition() {
    for size in [Self.innerLandscape] {
      for ratio: CGFloat? in [nil, 0, 0.1, 0.3, 0.44, 0.5, 0.7, 0.95, 1, 5, -2] {
        let panes = try! XCTUnwrap(SplitLayout.panes(enabled: true, chat: true, size: size, side: 0, idiom: .phone, ratio: ratio))
        XCTAssertEqual(panes.chat + panes.pane, size.width, "\(size) \(String(describing: ratio))")
        XCTAssertGreaterThanOrEqual(panes.chat, SplitLayout.minChat, "\(size) \(String(describing: ratio))")
        XCTAssertGreaterThanOrEqual(panes.pane, SplitLayout.minPane, "\(size) \(String(describing: ratio))")
      }
    }
    // Held upright the unfolded screen stays one column.
    XCTAssertNil(SplitLayout.panes(enabled: true, chat: true, size: Self.inner, side: 0, idiom: .phone, ratio: nil))
    XCTAssertEqual(SplitLayout.clampedRatio(0.6, usable: 951), 0.6)
    XCTAssertEqual(SplitLayout.clampedRatio(nil, usable: 0), SplitLayout.defaultRatio)
  }

  // MARK: Shell

  private final class Host {
    let window: UIWindow
    let container: UIViewController
    let nav: UINavigationController
    let shell: ShellViewController
    let defaults: UserDefaults
    private var systemRight: CGFloat = 0
    init(window: UIWindow, container: UIViewController, nav: UINavigationController, shell: ShellViewController, defaults: UserDefaults) {
      self.window = window; self.container = container; self.nav = nav; self.shell = shell; self.defaults = defaults
    }
    func frame(_ v: UIView) -> CGRect { v.convert(v.bounds, to: nav.view) }
    func layout() { for _ in 0..<3 { window.layoutIfNeeded(); nav.view.setNeedsLayout(); nav.view.layoutIfNeeded(); shell.view.setNeedsLayout(); shell.view.layoutIfNeeded() } }
    /// `systemRight` stands in for the system's vertical bar: a side inset the shell did not add itself (it sits on the same controller as the pane's).
    func resize(_ size: CGSize, systemRight newSystem: CGFloat = 0) {
      nav.additionalSafeAreaInsets.right += newSystem - systemRight
      systemRight = newSystem
      nav.view.frame = CGRect(origin: .zero, size: size)
      layout()
    }
    /// The trailing inset the shell added for the pane.
    /// The pane's share of the trailing safe area (without the system's inset and the icon rail's column).
    var paneInset: CGFloat { nav.additionalSafeAreaInsets.right - systemRight - (shell.chromeRail == .leading ? ChromeRailView.columnWidth : 0) }
    var rightIds: [String] { (shell.navigationItem.rightBarButtonItems ?? []).compactMap(\.accessibilityIdentifier) }
    var homeMenuTitles: [String] {
      let item = shell.navigationItem.rightBarButtonItems?.first { $0.accessibilityIdentifier == "companion-home-menu" }
      return item?.menu?.children.map(\.title) ?? []
    }
  }

  @MainActor
  private func makeHost(_ size: CGSize, idiom: UIUserInterfaceIdiom = .phone, enabled: Bool?) -> Host {
    let suite = "split-tests-\(UUID().uuidString)"
    let defaults = UserDefaults(suiteName: suite)!
    addTeardownBlock { defaults.removePersistentDomain(forName: suite) }
    if let enabled { defaults.set(enabled, forKey: SplitLayout.enabledKey) }
    let shell = ShellViewController(webView: WKWebView(frame: .zero))
    shell.idiomOverride = idiom
    shell.splitDefaults = defaults
    let nav = UINavigationController(rootViewController: shell)
    let container = UIViewController()
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 2000, height: 2000))
    window.rootViewController = container
    window.isHidden = false
    container.addChild(nav)
    nav.view.frame = CGRect(origin: .zero, size: size)
    container.view.addSubview(nav.view)
    nav.didMove(toParent: container)
    let host = Host(window: window, container: container, nav: nav, shell: shell, defaults: defaults)
    host.layout()
    return host
  }

  func testSplitIsOnUntilTheUserTurnsItOff() {
    XCTAssertTrue(SplitLayout.enabled(stored: nil), "never chosen: on")
    XCTAssertTrue(SplitLayout.enabled(stored: true))
    XCTAssertFalse(SplitLayout.enabled(stored: false), "an explicit off is kept")
  }

  @MainActor
  func testOnIsTheDefaultOnTheUnfoldedScreen() {
    let host = makeHost(Self.innerLandscape, enabled: nil)
    host.shell.apply(mode: .commander, title: "Master Chief", placeholder: "Message")
    host.layout()
    XCTAssertTrue(host.shell.splitState.available)
    XCTAssertTrue(host.shell.splitState.active, "split view is on without the user choosing it")
    XCTAssertGreaterThan(host.paneInset, 0)
  }

  @MainActor
  func testOffLeavesTheSinglePaneLayoutAlone() {
    let host = makeHost(Self.innerLandscape, enabled: false)
    host.shell.apply(mode: .commander, title: "Master Chief", placeholder: "Message")
    host.layout()
    XCTAssertFalse(host.shell.splitState.active)
    XCTAssertTrue(host.shell.splitState.available)
    XCTAssertEqual(host.paneInset, 0)
    XCTAssertEqual(host.frame(host.shell.composer).maxX, 951 - ChromeRailView.columnWidth, accuracy: 0.5, "single pane, ending at the rail on the trailing edge")
    // Master Chief is a home screen: its controls are in the leading icon rail, the split toggle at its foot.
    XCTAssertEqual(host.shell.chromeRail, .leading)
    XCTAssertFalse(host.shell.rail.split.isHidden, "the toggle is offered on the wide screen")
    XCTAssertEqual(host.shell.rail.split.accessibilityIdentifier, "split-view-on")
    XCTAssertEqual(host.frame(host.shell.composer).minX, 0, accuracy: 0.5, "the chat starts at the leading edge; the rail is on the trailing edge")
  }

  @MainActor
  func testOnPutsTheConversationLeftAndReservesThePane() {
    let host = makeHost(Self.innerLandscape, enabled: true)
    for mode in [ShellMode.commander, .conversation] {
      host.shell.apply(mode: mode, title: "T", placeholder: "Message")
      host.layout()
      // Master Chief has the 68 pt icon rail on its trailing edge; the two panes share what is left (883 pt). A thread has no rail.
      let rail: CGFloat = mode == .commander ? 68 : 0
      let chat: CGFloat = mode == .commander ? 389 : 418
      XCTAssertEqual(host.shell.splitState, ShellViewController.SplitState(available: true, enabled: true, chatWidth: chat, paneWidth: 951 - rail - chat), "\(mode)")
      XCTAssertEqual(host.paneInset, 951 - rail - chat, "\(mode): the pane is trailing safe area, so the page column and the bar end at the divider")
      let composer = host.frame(host.shell.composer)
      XCTAssertEqual(composer.minX, 0, accuracy: 0.5)
      XCTAssertEqual(composer.maxX, chat, accuracy: 0.5, "\(mode): the composer stays in the conversation column")
      XCTAssertFalse(host.rightIds.contains("split-view-on"), "\(mode)")
      if mode == .commander { XCTAssertEqual(host.shell.rail.split.accessibilityIdentifier, "split-view-off", "the rail's button turns it off") }
    }
    // Screens that are not a conversation keep the full width, and the option stays on for the next conversation.
    for mode in [ShellMode.dashboard, .new, .board, .project] {
      host.shell.apply(mode: mode, title: "T", placeholder: nil)
      host.layout()
      XCTAssertFalse(host.shell.splitState.active, "\(mode)")
      XCTAssertEqual(host.paneInset, 0, "\(mode)")
    }
    host.shell.apply(mode: .commander, title: "T", placeholder: "Message")
    host.layout()
    XCTAssertTrue(host.shell.splitState.active)
  }

  @MainActor
  func testFoldingFallsBackToSinglePaneAndUnfoldingRestoresTheSplitWithTheDraft() {
    let host = makeHost(Self.innerLandscape, enabled: true)
    host.shell.apply(mode: .conversation, title: "T", placeholder: "Message")
    host.shell.setComposerText("half-written reply", files: nil)
    host.layout()
    XCTAssertTrue(host.shell.splitState.active)
    host.resize(Self.cover, systemRight: 84)
    XCTAssertFalse(host.shell.splitState.active, "folded")
    XCTAssertFalse(host.shell.splitState.available)
    XCTAssertEqual(host.paneInset, 0)
    XCTAssertEqual(host.frame(host.shell.composer).maxX, 382, accuracy: 0.5, "the cover display's composer stops at the system bar")
    XCTAssertFalse(host.rightIds.contains("split-view-on"), "no toggle on the narrow screen")
    XCTAssertEqual(host.shell.composerDraft.text, "half-written reply")
    host.resize(Self.inner)
    XCTAssertEqual(host.shell.splitState.paneWidth, 0, "unfolded, portrait: one column")
    XCTAssertEqual(host.paneInset, 0)
    host.resize(Self.innerLandscape)
    XCTAssertEqual(host.shell.splitState.paneWidth, 533, "rotated")
    XCTAssertEqual(host.shell.composerDraft.text, "half-written reply", "the draft survives fold, unfold and rotation")
  }

  @MainActor
  func testTogglingIsRememberedAndRestoresTheOldLayout() {
    let host = makeHost(Self.innerLandscape, enabled: false)
    host.shell.apply(mode: .commander, title: "T", placeholder: "Message")
    host.layout()
    var states: [ShellViewController.SplitState] = []
    host.shell.onSplitChanged = { states.append($0) }
    host.shell.setSplitEnabled(true)
    host.layout()
    XCTAssertTrue(host.defaults.bool(forKey: SplitLayout.enabledKey))
    XCTAssertEqual(states.last?.paneWidth, 494)
    XCTAssertEqual(host.frame(host.shell.composer).maxX, 389, accuracy: 0.5)
    host.shell.setSplitEnabled(false)
    host.layout()
    XCTAssertFalse(host.defaults.bool(forKey: SplitLayout.enabledKey))
    XCTAssertEqual(states.last?.active, false)
    XCTAssertEqual(host.paneInset, 0)
    XCTAssertEqual(host.frame(host.shell.composer).maxX, 951 - 68, accuracy: 0.5, "off: single pane, ending at the rail")
    XCTAssertEqual(host.shell.rail.split.accessibilityIdentifier, "split-view-on")
  }

  @MainActor
  func testOtherDevicesNeverSeeTheOption() {
    for (size, idiom): (CGSize, UIUserInterfaceIdiom) in [(CGSize(width: 393, height: 852), .phone), (CGSize(width: 440, height: 956), .phone), (CGSize(width: 956, height: 440), .phone), (CGSize(width: 1133, height: 744), .pad), (CGSize(width: 744, height: 1133), .pad)] {
      // Even with the option stored on (the same account restored on another device), nothing changes.
      let host = makeHost(size, idiom: idiom, enabled: true)
      host.shell.apply(mode: .commander, title: "T", placeholder: "Message")
      host.layout()
      XCTAssertFalse(host.shell.splitState.available, "\(size) \(idiom.rawValue)")
      XCTAssertFalse(host.shell.splitState.active, "\(size) \(idiom.rawValue)")
      XCTAssertEqual(host.paneInset, 0)
      XCTAssertFalse(host.rightIds.contains("split-view-on"), "\(size) \(idiom.rawValue)")
      XCTAssertFalse(host.homeMenuTitles.contains("Split view"), "\(size) \(idiom.rawValue)")
      XCTAssertEqual(host.frame(host.shell.composer).maxX, size.width, accuracy: 0.5, "\(size) \(idiom.rawValue)")
    }
  }

  @MainActor
  func testANativePreviewSitsInThePaneAndIsHandedBackWhenThePhoneFolds() {
    let host = makeHost(Self.innerLandscape, enabled: true)
    host.shell.apply(mode: .conversation, title: "T", placeholder: "Message")
    host.layout()
    let preview = UIViewController()
    XCTAssertTrue(host.shell.showInPane(preview))
    host.layout()
    XCTAssertEqual(host.frame(preview.view), CGRect(x: 418, y: 0, width: 533, height: 669))
    var evicted: UIViewController?
    host.shell.onPaneEvicted = { evicted = $0 }
    host.resize(Self.cover, systemRight: 84)
    XCTAssertTrue(evicted === preview, "single pane again: the plugin presents it full screen")
    XCTAssertNil(preview.parent)
    XCTAssertNil(host.shell.paneContent)
    let single = makeHost(Self.cover, enabled: true)
    single.shell.apply(mode: .conversation, title: "T", placeholder: "Message")
    single.layout()
    XCTAssertFalse(single.shell.showInPane(UIViewController()), "no pane to show it in")
  }
}
