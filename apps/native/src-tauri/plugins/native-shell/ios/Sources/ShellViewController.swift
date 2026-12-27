import UIKit
import WebKit
import os.log

#if DEBUG
/// Debug-only diagnostics: os_log under subsystem com.freddai.companion, categories "js" and "shell".
enum DebugLog {
  static let js = OSLog(subsystem: "com.freddai.companion", category: "js")
  static let shell = OSLog(subsystem: "com.freddai.companion", category: "shell")
  static func shell(_ message: String) { os_log(.error, log: shell, "%{public}@", message) }
}

final class JSLogBridge: NSObject, WKScriptMessageHandler {
  static let shared = JSLogBridge()
  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    os_log(.error, log: DebugLog.js, "%{public}@", "\(message.body)")
  }
  static func install(on webView: WKWebView) {
    let controller = webView.configuration.userContentController
    controller.removeScriptMessageHandler(forName: "freddaiLog")
    controller.add(shared, name: "freddaiLog")
    let source = """
    (function(){var post=function(l,m,s){try{window.webkit.messageHandlers.freddaiLog.postMessage({level:l,message:String(m),stack:s||''})}catch(e){}};
    ['error','warn'].forEach(function(k){var o=console[k];console[k]=function(){post(k,Array.prototype.map.call(arguments,function(a){try{return a&&a.stack?a.stack:(typeof a==='object'?JSON.stringify(a):String(a))}catch(e){return String(a)}}).join(' '));o.apply(console,arguments)}});
    window.addEventListener('error',function(e){post('onerror',e.message+' @'+e.filename+':'+e.lineno+':'+e.colno,e.error&&e.error.stack)});
    window.addEventListener('unhandledrejection',function(e){var r=e.reason;post('unhandledrejection',r&&r.message||r,r&&r.stack)});
    post('info','js bridge installed '+location.href)})();
    """
    controller.addUserScript(WKUserScript(source: source, injectionTime: .atDocumentStart, forMainFrameOnly: false))
    DebugLog.shell("js bridge installed")
  }
}
#endif

/// Hosts the Tauri WKWebView, an optional native navigation bar (via the enclosing
/// UINavigationController) and an optional native composer that tracks the keyboard.
/// Every conversation (`conversation` and `commander`) uses the web layer's translucent floating header under a transparent bar;
/// the native menu and action buttons sit on the same row. The web header shows the avatar + name pill only in the commander chat (Master Chief and project managers);
/// in a regular `conversation` it has no avatar and draws the project name and thread title left-aligned on the bar row, between the menu and action buttons.
/// `board`: a Boards sheet. No native bar at all: the web board header is the one and only title row.
enum ShellMode { case conversation, commander, new, project, dashboard, callReview, board, other }

/// Cold launch with Master Chief as the stored tab: the dashboard must never be seen while the restore is in flight. Pure decision of when the neutral
/// launch cover ends (nil = keep covering); the controller owns the view, the timers and the NavLog lines.
enum LaunchCoverPolicy {
  static let requestTimeout: TimeInterval = 2.5
  static let absoluteTimeout: TimeInterval = 4
  enum Reason: String, Equatable {
    case commanderEntered = "commander-entered"
    case modeLeftHome = "mode-left-home"
    case restoreAbandoned = "restore-abandoned"
    case noCommander = "no-commander-in-dashboard-model"
    case timeout = "timeout"
  }
  struct Inputs {
    var coverActive: Bool
    var restorePending: Bool
    var mode: ShellMode
    var homeCommander: Bool
    var modelReceived: Bool
    var hasCommander: Bool
    var sinceLaunch: TimeInterval
    /// Seconds since the commander was requested; nil while it has not been requested yet.
    var sinceRequest: TimeInterval?
  }
  static func evaluate(_ i: Inputs) -> Reason? {
    guard i.coverActive else { return nil }
    if i.homeCommander { return .commanderEntered }
    if i.mode != .dashboard && i.mode != .other { return .modeLeftHome }
    if !i.restorePending && i.sinceRequest == nil { return .restoreAbandoned }
    if i.mode == .dashboard && i.modelReceived && !i.hasCommander { return .noCommander }
    if i.sinceLaunch >= absoluteTimeout { return .timeout }
    if let r = i.sinceRequest, r >= requestTimeout { return .timeout }
    return nil
  }
}

struct PickerOption: Decodable {
  let id: String
  let label: String
  var detail: String?
  var disabled: Bool?
  var exhausted: Bool?
  var color: String?
  var group: String?
}

/// Per-thread header metadata pushed from JS (`set_thread_meta`).
struct ThreadMeta: Decodable {
  var agent: String?
  /// The thread's connection was removed and no replacement is chosen: the agent pill warns and stays tappable without a model.
  var agentMissing: Bool?
  var model: String?
  var access: String?
  var controlsDisabled: Bool?
  var projectColor: String?
  var attention: String?
  var project: String = ""
  var runState: String = ""   // "running" | "waiting" | "failed" | ""
  var canClearStatus: Bool?
  var canPin: Bool?
  var pinned: Bool?
  var canStop: Bool = false
  var stopping: Bool = false
  var canReview: Bool = false
  var canArchive: Bool = false
  var canDelete: Bool = false
  var canRename: Bool?
  /// Private (incognito) thread: no Pin, Rename or Archive, Delete becomes Discard, and the subtitle says Private. Optional so older payloads still decode.
  var isPrivate: Bool?
}

/// Title view that claims the available bar width so its content can left-align and truncate.
final class NavTitleView: UIView {
  override var intrinsicContentSize: CGSize { CGSize(width: 10_000, height: 40) }
}

/// A discrete, single-finger swipe. Let the content scroll immediately and permanently
/// abandon the gesture on vertical intent, reversal, multi-touch or a long press.
private final class HomeSwipe: UIGestureRecognizer {
  var start: ((UITouch) -> Bool)?
  var finish: (() -> Void)?
  private var origin = CGPoint.zero
  private var began: TimeInterval = 0
  var sign: CGFloat = 1
  var plainRow = false

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    guard numberOfTouches == 1, let touch = touches.first, start?(touch) == true else { state = .failed; return }
    origin = touch.location(in: view)
    began = touch.timestamp
  }

  private func track(_ touch: UITouch, ended: Bool) {
    let point = touch.location(in: view)
    let dx = sign * (point.x - origin.x), dy = abs(point.y - origin.y)
    if dy > max(12, abs(dx) * 0.5) || touch.timestamp - began > 0.9 || (!plainRow && dx < -10) {
      state = .failed
    } else if ended {
      // A drag inside a wide UIButton otherwise fires touchUpInside. Cancel that
      // tap even in the non-navigating direction. WebKit handles its own taps.
      let navigate = dx >= 64 ? finish : nil
      state = plainRow && abs(dx) >= 16 ? .recognized : .failed
      navigate?()
    }
  }
  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) {
    if let touch = touches.first { track(touch, ended: false) }
  }
  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) {
    if let touch = touches.first { track(touch, ended: true) }
  }
  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { state = .failed }
  override func reset() { super.reset(); finish = nil; plainRow = false }
  override func canPrevent(_ other: UIGestureRecognizer) -> Bool { false }
  override func canBePrevented(by other: UIGestureRecognizer) -> Bool { false }
}

final class ShellViewController: UIViewController, UITextViewDelegate, UIPopoverPresentationControllerDelegate {
  let webView: WKWebView
  let composer = ComposerView()
  let callControls = CallControlsView()
  /// The floating layer holding the one persistent call pill: full-size, clear, reserves no layout space and passes touches outside the pill through.
  /// Web content, dashboard, composer and call controls all end at the view's bottom edge whether or not the pill shows.
  let callPillBar = CallPillBar()
  /// Visual-only start / hang-up morph between the start control and the bottom active-call controls (never gates audio or state).
  private let callTransition = CallTransitionAnimator()
  let dashboard = DashboardView()
  private var officeExpanded = false
  private var dashboardVisible: Bool { mode == .dashboard && !officeExpanded }
  private var webHorizontal: [NSLayoutConstraint] = []
  private var workspaceConstraints: [NSLayoutConstraint] = []
  var onDashboardAction: ((DashboardActionPayload) -> Void)?
  private var mode: ShellMode = .other
  private var conversation: Bool { mode == .conversation || mode == .commander }
  /// The web call stage covers the thread: the composer must not sit over its controls.
  private var composerHidden = false
  private var threadMode: Bool { mode == .conversation || mode == .commander || mode == .new }
  /// An active call replaces the composer in place with native call controls on the screen that owns it: its thread (`inline`), or the dashboard
  /// (a dashboard call is not inline). While the card shows, the bottom call pill is hidden (see `callBarWanted`).
  private var callControlsVisible: Bool { call.active && call.inline && threadMode }
  /// Exactly one call UI at a time: the bottom pill shows only for an active call whose in-place card is NOT on screen (Overview, or any other screen).
  private var callBarWanted: Bool { call.active && !callControlsVisible }
  private var composerVisible: Bool { !composerHidden && threadMode && !callControlsVisible }
  private var barVisible: Bool { mode != .other && mode != .board && launchCover == nil }
  var onBack: (() -> Void)?
  private var backItem: UIBarButtonItem?
  /// A thread replaces the native title. Home keeps the selector on its transparent bar.
  private var floatingHeader: Bool { (mode == .conversation || mode == .commander) && !homeCommander }
  /// Home keeps its selector visible over scrolling content. Threads draw their own web header.
  private var transparentBar: Bool { isHome || floatingHeader }

  // MARK: Home tabs (Master Chief | Overview)
  /// The two "home" states share one bar: the full-screen Master Chief conversation (mode .commander, no sheet, no back) and the dashboard.
  /// Segment selection is derived from the mode, never stored.
  private static let homeTabKey = "dashboard.selectedPage"
  private var homeCommander: Bool { mode == .commander && !inThreadSheet && !backFlag }
  private var isHome: Bool { mode == .dashboard || homeCommander }
  let pageControl = UISegmentedControl(items: ["Master Chief", "Overview"])
  /// 24pt circular Freddy avatar for the Master Chief segment; original rendering so the segmented control does not tint it into a silhouette.
  private static func homeAvatarImage() -> UIImage? {
    guard let src = MascotImage.largeImage else { return nil }
    let size = CGSize(width: 24, height: 24)
    let img = UIGraphicsImageRenderer(size: size).image { _ in
      UIBezierPath(ovalIn: CGRect(origin: .zero, size: size)).addClip()
      src.draw(in: CGRect(origin: .zero, size: size))
    }.withRenderingMode(.alwaysOriginal)
    img.accessibilityLabel = "Master Chief"
    return img
  }
  /// 24pt pixel-art "virtual office" for the Overview segment: a 12x12 grid at 2pt per art pixel (palette from packages/app/src/office/sprites.tsx + Office.tsx).
  /// No antialiasing and original rendering, so the segmented control neither blurs nor tints it. VoiceOver still reads "Overview".
  private static func homeOfficeImage() -> UIImage {
    let px: CGFloat = 2
    let size = CGSize(width: 12 * px, height: 12 * px)
    let format = UIGraphicsImageRendererFormat.preferred()
    format.opaque = false
    let img = UIGraphicsImageRenderer(size: size, format: format).image { ctx in
      let c = ctx.cgContext
      c.setShouldAntialias(false)
      c.interpolationQuality = .none
      func rect(_ x: Int, _ y: Int, _ w: Int, _ h: Int, _ rgb: UInt32) {
        c.setFillColor(UIColor(red: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255, blue: CGFloat(rgb & 255) / 255, alpha: 1).cgColor)
        c.fill(CGRect(x: CGFloat(x) * px, y: CGFloat(y) * px, width: CGFloat(w) * px, height: CGFloat(h) * px))
      }
      rect(0, 0, 12, 12, 0x2a2536)                                   // outline
      rect(0, 1, 12, 7, 0xe0d7c6); rect(0, 7, 12, 1, 0xb9ae9a)       // wall + baseboard
      rect(0, 8, 12, 4, 0x6a4a38); rect(0, 8, 12, 1, 0x5a3e2e)       // lobby wood floor
      rect(1, 1, 7, 5, 0x23222d)                                      // monitor bezel
      rect(2, 2, 5, 3, 0x0f1d24)                                      // screen
      rect(2, 2, 3, 1, 0x9fd4ea); rect(2, 3, 4, 1, 0x6f9fb8); rect(2, 4, 2, 1, 0x9fd4ea) // glow
      rect(3, 5, 3, 1, 0x4a4860)                                      // stand
      rect(0, 6, 9, 1, 0xd9a86e); rect(0, 7, 9, 2, 0xb98550); rect(0, 9, 9, 1, 0x8a5f36) // desk
      rect(1, 10, 1, 2, 0x6a4527); rect(7, 10, 1, 2, 0x6a4527)       // desk legs
      rect(10, 3, 1, 1, 0x6bd07a); rect(9, 4, 3, 1, 0x52b862); rect(10, 4, 1, 1, 0x6bd07a)
      rect(9, 5, 3, 1, 0x3f9a4f); rect(10, 6, 1, 2, 0x3f9a4f)         // plant
      rect(9, 8, 3, 1, 0xcf7c52); rect(9, 9, 3, 2, 0xb0603a)         // pot
      c.setBlendMode(.clear)                                          // rounded corners
      for (x, y) in [(0, 0), (11, 0), (0, 11), (11, 11)] { c.fill(CGRect(x: CGFloat(x) * px, y: CGFloat(y) * px, width: px, height: px)) }
    }.withRenderingMode(.alwaysOriginal)
    img.accessibilityLabel = "Overview"
    return img
  }
  private var titleContainer: UIView?
  private var backFlag = false
  private var lastThreadSheetArg = false
  private var backGoesHome = false
  private var dashboardHasCommander = false
  private var dashboardModelReceived = false
  /// Cold launch: the stored tab is Master Chief and the shell has not navigated anywhere else yet.
  private var launchRestorePending = (UserDefaults.standard.object(forKey: ShellViewController.homeTabKey) as? Int) == 0
  private var commanderRequestToken = 0
  /// Opaque cover over the dashboard while a launch restore to Master Chief is pending (see `LaunchCoverPolicy`). nil once removed.
  private var launchCover: UIView?
  private let launchStart = Date()
  private var launchRestoreRequestedAt: Date?
  private var debugSegmentDone = false
  /// Opens the full-screen Master Chief conversation: the existing `selectThread` event with id "commander:open" (reopen the current one, cold launch)
  /// or "commander:new" (`fresh`: the empty new-conversation composer; not used by the tab, which always reopens the existing global conversation).
  var onSelectCommander: ((_ fresh: Bool) -> Void)?
  /// Whether the Master Chief segment was already selected when the current touch began (a re-tap does not fire valueChanged).
  private var chiefSelectedAtTouchDown = false
  /// Back to the Overview (the existing `dashboard` event).
  var onShowDashboard: (() -> Void)?

  private var webTopSafe: NSLayoutConstraint!
  private var webTopEdge: NSLayoutConstraint!
  private var webBottomComposer: NSLayoutConstraint!
  private var webBottomEdge: NSLayoutConstraint!
  private var webBottomCall: NSLayoutConstraint!
  private var dashboardBottomEdge: NSLayoutConstraint!
  /// The Overview spans the view, except beside the icon rail (folding iPhone): there it stays inside the side safe areas, which is where the
  /// system's vertical bar or the rail column sits, so the filter, the assistant picker and the office never run under the rail. The bar is on
  /// the trailing edge upright and on the leading edge when the folded phone is held sideways, so both sides follow the safe area.
  private var dashboardSidesEdge: [NSLayoutConstraint] = []
  private var dashboardSidesRail: [NSLayoutConstraint] = []
  private var dashboardBottomCall: NSLayoutConstraint!

  var onSend: ((String, [AttachedFile], Bool) -> Void)?
  /// Native composer text changes and resigns, for the persistent per-thread drafts.
  var onComposerTextChanged: ((String) -> Void)? { didSet { composer.onTextChanged = onComposerTextChanged } }
  var onComposerResigned: (() -> Void)? { didSet { composer.onComposerResigned = onComposerResigned } }
  var onVoiceRecorded: ((String, Int, String, [AttachedFile], Bool, String) -> Void)?
  var onVoiceError: ((String) -> Void)?
  var onConnectionTap: (() -> Void)?
  /// "Try again" on the dashboard's offline state; the plugin forwards it to the web layer as `connectionRetry`.
  var onConnectionRetry: (() -> Void)?
  var onNewThread: (() -> Void)?
  var onThreadAction: ((String) -> Void)?
  /// Files picked with the call controls' "+" button (already validated), and chip taps ("remove" / "retry" with the file path).
  var onCallFiles: (([AttachedFile]) -> Void)?
  var onCallAttachmentAction: ((String, String) -> Void)?
  /// Fired with the trimmed new title after the native Rename thread alert is confirmed.
  var onThreadRename: ((String) -> Void)?

  private let titleLabel = UILabel()
  private let subtitleLabel = UILabel()
  private let connectionGlyph = UIImageView(image: UIImage(systemName: "desktopcomputer"))
  private let actionsItem = UIBarButtonItem()
  private let newItem = UIBarButtonItem()
  private var meta = ThreadMeta()
  private var pickerCompletion: ((String?) -> Void)?
  private weak var activePicker: UINavigationController?
  /// Top-most presented controller above the app root (set by the plugin). Every native presentation from here goes through it.
  var presenterProvider: (() -> UIViewController?)?
  private func topPresenter() -> UIViewController? { presenterProvider?() ?? TopPresenter.topMost(from: self) }

  init(webView: WKWebView) {
    self.webView = webView
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    #if DEBUG
    logViewState("viewDidAppear")
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.logViewState("viewDidAppear+2s") }
    #endif
  }
  #if DEBUG
  private func logViewState(_ tag: String) {
    DebugLog.shell("[\(tag)] mode=\(mode) dashboardVisible=\(dashboardVisible) webView frame=\(webView.frame) hidden=\(webView.isHidden) alpha=\(webView.alpha) superview=\(webView.superview != nil) loading=\(webView.isLoading) url=\(webView.url?.absoluteString ?? "nil")")
    for sub in view.subviews.reversed().prefix(8) { DebugLog.shell("[\(tag)] subview \(type(of: sub)) frame=\(sub.frame) alpha=\(sub.alpha) hidden=\(sub.isHidden)") }
  }
  #endif
  #if DEBUG
  /// Simulator fixture only: with FREDDAI_FIXTURE_CALL_LEVELS=1 in the launch environment (simctl SIMCTL_CHILD_ prefix), a fake call shows synthetic mic levels
  /// so the waveform can be screenshotted without a microphone. Compiled out of release builds.
  private var fixtureLevelTimer: Timer?
  private func syncFixtureCallLevels() {
    guard ProcessInfo.processInfo.environment["FREDDAI_FIXTURE_CALL_LEVELS"] == "1", call.active, call.phase == "hearing" || call.phase == "justListening" || call.phase == "listening" else { fixtureLevelTimer?.invalidate(); fixtureLevelTimer = nil; return }
    guard fixtureLevelTimer == nil else { return }
    fixtureLevelTimer = Timer.scheduledTimer(withTimeInterval: 0.04, repeats: true) { [weak self] _ in
      guard let self = self else { return }
      let loud: CGFloat = self.call.phase == "listening" ? 0.02 : 0.55
      self.setCallLevel(loud * CGFloat.random(in: 0.4...1.0))
    }
  }
  #endif
  #if DEBUG
  private var lastLayoutLog = ""
  private func logLayout() {
    let line = "bounds=\(view.bounds) safe=\(view.safeAreaInsets) kbGuide=\(view.keyboardLayoutGuide.layoutFrame) composer=\(composer.frame) web=\(webView.frame) mode=\(mode) inWindow=\(view.window != nil)"
    if line != lastLayoutLog { lastLayoutLog = line; DebugLog.shell("[layout] " + line) }
  }
  #endif
  private var navflashLastWebFrame = CGRect.null // navflash
  override func viewDidLayoutSubviews() {
    HitchProbe.span("shell.didLayout.super") { super.viewDidLayoutSubviews() }
    #if DEBUG
    logLayout()
    #endif
    if webView.frame != navflashLastWebFrame { navflashLastWebFrame = webView.frame; NavLog.flash("shell.web.frame \(webView.frame) hidden=\(webView.isHidden) alpha=\(webView.alpha) superview=\(webView.superview.map { String(describing: type(of: $0)) } ?? "nil") mode=\(mode)") } // navflash
    // The composer's height (text growth, attachments) and the keyboard move its frame; the page needs the covered height after every layout pass.
    updateCallFooterInset()
    layoutSplitChrome()
  }
  /// Tests inject the device idiom (the simulator's own idiom cannot be faked per test); production leaves it nil.
  var idiomOverride: UIUserInterfaceIdiom?
  /// Re-evaluated on every layout pass so rotation and window resizing switch the in-call footer live (idempotent: `setCompact` ignores repeats).
  private func updateCompactCallBar() {
    let size = view.bounds.size
    guard size.width > 0 else { return }
    callControls.setSlim(CompanionLayout.usesSlimCallBar(idiom: idiomOverride ?? traitCollection.userInterfaceIdiom))
    callTransition.cardRadius = callControls.currentCardRadius
    callControls.setCompact(CompanionLayout.usesCompactCallBar(width: size.width, height: size.height, idiom: idiomOverride ?? traitCollection.userInterfaceIdiom))
  }
  override func viewWillLayoutSubviews() {
    HitchProbe.span("shell.willLayout.super") { super.viewWillLayoutSubviews() }
    updateSplit()
    syncVerticalBar()
    syncChromeRail()
    let gutter = CompanionLayout.chatInset(size: view.bounds.size, idiom: idiomOverride ?? traitCollection.userInterfaceIdiom)
    if composer.layoutMargins.left != gutter {
      composer.layoutMargins = UIEdgeInsets(top: 0, left: gutter, bottom: 0, right: gutter)
    }
    sendComposerGutter(gutter)
    composer.dismissesKeyboardAfterSend = CompanionLayout.dismissesKeyboardAfterSend(idiom: idiomOverride ?? traitCollection.userInterfaceIdiom)
    updateCompactCallBar()
    if callControlsVisible { updateCallFooterInset() }
    updateLeftItems(threadSheet: lastThreadSheetArg)
    updateRightItems()
    updateCallFooterInset()
  }
  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = ComposerView.threadBackground

    webView.removeFromSuperview()
    webView.translatesAutoresizingMaskIntoConstraints = false
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    view.addSubview(webView)
    // A (re)loaded page starts without the injected variable: forget the last value so the next update re-applies it.
    loadingObservation = webView.observe(\.isLoading, options: [.new]) { [weak self] _, change in
      guard change.newValue == false else { return }
      DispatchQueue.main.async { self?.lastFooterInset = -1; self?.footerInsetSent = nil; self?.updateCallFooterInset(); self?.resendSplitState() }
    }

    composer.translatesAutoresizingMaskIntoConstraints = false
    composer.isHidden = true
    composer.presenter = self
    composer.presenterProvider = { [weak self] in self?.topPresenter() }
    composer.onSetting = { [weak self] action in self?.onThreadAction?(action) }
    composer.onSend = { [weak self] text, files, steer in self?.onSend?(text, files, steer) }
    composer.onVoiceRecorded = { [weak self] path, ms, text, files, send, id in self?.onVoiceRecorded?(path, ms, text, files, send, id) }
    composer.onVoiceError = { [weak self] message in self?.onVoiceError?(message) }
    view.addSubview(composer)
    callControls.translatesAutoresizingMaskIntoConstraints = false
    callControls.isHidden = true
    callControls.onAction = { [weak self] action in self?.onThreadAction?(action) }
    callControls.presenterProvider = { [weak self] in self?.topPresenter() }
    callControls.onFilesPicked = { [weak self] files in self?.onCallFiles?(files) }
    callControls.onAttachmentAction = { [weak self] action, path in self?.onCallAttachmentAction?(action, path) }
    callControls.onHeightChange = { [weak self] in self?.updateCallFooterInset() }
    view.addSubview(callControls)
    callPillBar.translatesAutoresizingMaskIntoConstraints = false
    callPillBar.pill.onAction = { [weak self] action in self?.onThreadAction?(action) }
    callTransition.sourceFrame = { [weak self] in
      guard let self = self else { return nil }
      self.navigationController?.navigationBar.layoutIfNeeded()
      return CallTransitionAnimator.startControlFrame(in: self.view.window, navigationBar: self.navigationController?.navigationBar, rightItemCount: self.navigationItem.rightBarButtonItems?.count ?? 1, phoneSlotFromLeft: self.callPhoneSlotFromLeft)
    }
    callTransition.destinationView = { [weak self] in self?.callPillBar.pill }
    callTransition.destinationContent = { [weak self] in self?.callPillBar.pill.indicator }
    callTransition.cardHost = { [weak self] in self?.callControls }
    callTransition.cardView = { [weak self] in self?.callControls.cardView }
    callTransition.composerView = { [weak self] in self?.composer }
    callTransition.cardSnapshot = { [weak self] in self?.callControls.snapshotCardWithoutGlass() }
    callTransition.cardRadius = CallControlsView.cardRadius
    callTransition.setSourceHidden = { [weak self] hidden in
      guard let self = self else { return }
      self.callPhoneHiddenForTransition = hidden
      self.syncCallPhoneItem()
    }
    callPillBar.alpha = 0
    callPillBar.isHidden = true
    dashboard.translatesAutoresizingMaskIntoConstraints = false
    dashboard.isHidden = true
    dashboard.onAction = { [weak self] action in self?.onDashboardAction?(action) }
    dashboard.onError = { [weak self] message in self?.onVoiceError?(message) }
    dashboard.onRetry = { [weak self] in self?.onConnectionRetry?() }
    // Split view's right pane: the same Office view, a second instance of the same class (see `layoutPaneOffice`).
    paneDashboard.isHidden = true
    paneDashboard.workspacePassthrough = true
    paneDashboard.accessibilityIdentifier = "pane-dashboard-scroll"
    paneDashboard.onAction = { [weak self] action in self?.onDashboardAction?(action) }
    paneDashboard.onError = { [weak self] message in self?.onVoiceError?(message) }
    paneDashboard.onRetry = { [weak self] in self?.onConnectionRetry?() }
    view.addSubview(paneDashboard)
    paneOfficeObservation = paneDashboard.observe(\.contentOffset) { [weak self] _, _ in self?.sendPaneOfficeRect() }
    view.addSubview(dashboard)
    installHomeSwipe()
    splitDivider.isHidden = true
    splitDivider.onPan = { [weak self] pan in self?.dividerDragged(pan) }
    view.addSubview(splitDivider)
    // Added last so the pill floats over every other layer (updateLayout keeps it frontmost).
    view.addSubview(callPillBar)
    callPillBar.attach(composer: composer)
    NSLayoutConstraint.activate([
      dashboard.topAnchor.constraint(equalTo: view.topAnchor),
    ])
    dashboardSidesEdge = [dashboard.leadingAnchor.constraint(equalTo: view.leadingAnchor), dashboard.trailingAnchor.constraint(equalTo: view.trailingAnchor)]
    dashboardSidesRail = [dashboard.leadingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.leadingAnchor), dashboard.trailingAnchor.constraint(equalTo: view.safeAreaLayoutGuide.trailingAnchor)]
    NSLayoutConstraint.activate(dashboardSidesEdge)
    // The dashboard ends at the view's bottom (the pill floats over it), unless the call controls take the composer's place.
    dashboardBottomEdge = dashboard.bottomAnchor.constraint(equalTo: view.bottomAnchor)
    dashboardBottomCall = dashboard.bottomAnchor.constraint(equalTo: callControls.topAnchor)
    dashboardBottomEdge.isActive = true
    webHorizontal = [webView.leadingAnchor.constraint(equalTo: view.leadingAnchor), webView.trailingAnchor.constraint(equalTo: view.trailingAnchor)]
    workspaceConstraints = [webView.leadingAnchor.constraint(equalTo: dashboard.workspace.leadingAnchor),
      webView.trailingAnchor.constraint(equalTo: dashboard.workspace.trailingAnchor),
      webView.topAnchor.constraint(equalTo: dashboard.workspace.topAnchor),
      webView.bottomAnchor.constraint(equalTo: dashboard.workspace.bottomAnchor)]

    webTopSafe = webView.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor)
    webTopEdge = webView.topAnchor.constraint(equalTo: view.topAnchor)
    webBottomComposer = webView.bottomAnchor.constraint(equalTo: composer.topAnchor)
    webBottomEdge = webView.bottomAnchor.constraint(equalTo: view.bottomAnchor)
    webBottomCall = webView.bottomAnchor.constraint(equalTo: callControls.topAnchor)

    // Horizontally the footer follows the safe area, like the page's own column (`.companion` pads by env(safe-area-inset-left/right)): on a screen with a
    // vertical system bar (iOS 27.1 `verticalBarEdge`, e.g. the cover display of a folding iPhone) the composer, call card and pill stop at the bar's inner
    // edge instead of running underneath it. Portrait iPhones and iPads have no side insets, so nothing moves there.
    let column = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      composer.leadingAnchor.constraint(equalTo: column.leadingAnchor),
      composer.trailingAnchor.constraint(equalTo: column.trailingAnchor),
      composer.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      callControls.leadingAnchor.constraint(equalTo: column.leadingAnchor),
      callControls.trailingAnchor.constraint(equalTo: column.trailingAnchor),
      callControls.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      callPillBar.leadingAnchor.constraint(equalTo: column.leadingAnchor),
      callPillBar.trailingAnchor.constraint(equalTo: column.trailingAnchor),
      callPillBar.topAnchor.constraint(equalTo: view.topAnchor),
      callPillBar.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])
    // The field sits above the keyboard, or at the view's bottom when the keyboard is down or floating.
    composer.bindKeyboard(to: view.keyboardLayoutGuide)
    setCallBarVisible(false, animated: false)
    updateLayout()

    let bar = UINavigationBarAppearance()
    bar.configureWithTransparentBackground()
    navigationItem.standardAppearance = bar
    navigationItem.scrollEdgeAppearance = bar
    navigationItem.largeTitleDisplayMode = .never
    titleContainer = makeTitleView()
    navigationItem.titleView = titleContainer
    pageControl.accessibilityIdentifier = "dashboard-page-control"
    pageControl.setTitleTextAttributes([.font: UIFont.preferredFont(forTextStyle: .subheadline)], for: .normal)
    // Segment 0 is the Freddy avatar (the Commander avatar art from MascotImage), not text. Opens the same global Master Chief chat.
    if let avatar = Self.homeAvatarImage() {
      pageControl.setImage(avatar, forSegmentAt: 0)
    } else {
      NSLog("[dashboard] MascotImage.largeImage failed to decode; Master Chief segment keeps its text title")
    }
    // Segment 1 is the pixel-art office icon (the Overview), not text; same width as the avatar segment.
    pageControl.setImage(Self.homeOfficeImage(), forSegmentAt: 1)
    pageControl.setWidth(64, forSegmentAt: 0)
    pageControl.setWidth(64, forSegmentAt: 1)
    pageControl.selectedSegmentIndex = 1
    pageControl.addAction(UIAction { [weak self] _ in self?.pageTapped() }, for: .valueChanged)
    pageControl.addAction(UIAction { [weak self] _ in
      guard let self = self else { return }
      self.chiefSelectedAtTouchDown = self.pageControl.selectedSegmentIndex == 0 && self.homeCommander
    }, for: .touchDown)
    // Re-tapping the already selected "Master Chief" segment reopens the existing conversation too (valueChanged does not fire for it).
    pageControl.addAction(UIAction { [weak self] _ in
      guard let self = self, self.chiefSelectedAtTouchDown, self.pageControl.selectedSegmentIndex == 0, self.homeCommander else { return }
      self.chiefSelectedAtTouchDown = false
      self.pageTapped(retap: true)
    }, for: .touchUpInside)
    newItem.image = UIImage(systemName: "square.and.pencil")
    newItem.style = .plain
    newItem.target = self
    newItem.action = #selector(newThreadTapped)
    newItem.accessibilityLabel = "New thread"
    actionsItem.image = UIImage(systemName: "ellipsis.circle")
    actionsItem.style = .plain
    actionsItem.accessibilityLabel = "Thread actions"
    rebuildActions()
    navigationItem.rightBarButtonItems = [actionsItem, newItem]
    if #available(iOS 27.1, *) {
      registerForTraitChanges(UITraitCollection.systemTraitsAffectingVerticalBarEdge) { (self: Self, _: UITraitCollection) in self.verticalBarChanged() }
    }
    let back = UIBarButtonItem(image: UIImage(systemName: "chevron.left"), style: .plain, target: self, action: #selector(backTapped))
    back.title = "Back"
    back.accessibilityLabel = "Back"
    backItem = back
    webView.allowsBackForwardNavigationGestures = false
    installLaunchCover()
  }

  private func installLaunchCover() {
    guard launchRestorePending, launchCover == nil else { return }
    let cover = UIView()
    cover.backgroundColor = ComposerView.threadBackground
    cover.accessibilityIdentifier = "launch-cover"
    cover.frame = view.bounds
    cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(cover)
    launchCover = cover
    NavLog.note("homeTab.launchRestore.cover shown")
    DispatchQueue.main.asyncAfter(deadline: .now() + LaunchCoverPolicy.absoluteTimeout) { [weak self] in self?.evaluateLaunchCover() }
  }

  private func evaluateLaunchCover() {
    guard launchCover != nil else { return }
    let reason = LaunchCoverPolicy.evaluate(.init(
      coverActive: true, restorePending: launchRestorePending, mode: mode, homeCommander: homeCommander,
      modelReceived: dashboardModelReceived, hasCommander: dashboardHasCommander,
      sinceLaunch: Date().timeIntervalSince(launchStart),
      sinceRequest: launchRestoreRequestedAt.map { Date().timeIntervalSince($0) }))
    if let reason { endLaunchCover(reason: reason) }
  }

  /// Removes the cover (never just alpha 0) and re-applies the bar/layout the cover was holding back.
  private func endLaunchCover(reason: LaunchCoverPolicy.Reason) {
    guard let cover = launchCover else { return }
    launchCover = nil
    cover.removeFromSuperview()
    if reason == .timeout {
      NavLog.note("homeTab.launchRestore.coverTimeout mode=\(mode) hasCommander=\(dashboardHasCommander) modelReceived=\(dashboardModelReceived)")
    }
    NavLog.note("homeTab.launchRestore.coverEnd reason=\(reason.rawValue) sinceLaunch=\(String(format: "%.2f", Date().timeIntervalSince(launchStart)))s mode=\(mode)")
    applyBarStyle()
    updateLayout()
    updateSplit()
    navigationController?.setNavigationBarHidden(navBarHidden, animated: false)
    view.layoutIfNeeded()
  }

  private lazy var searchItem: UIBarButtonItem = {
    let item = UIBarButtonItem(image: UIImage(systemName: "magnifyingglass"), style: .plain, target: self, action: #selector(searchTapped))
    item.accessibilityLabel = "Global search"
    return item
  }()
  @objc private func searchTapped() { onThreadAction?("search") }
  override var keyCommands: [UIKeyCommand]? {
    [UIKeyCommand(title: "Search threads and projects", action: #selector(searchTapped), input: "k", modifierFlags: .command)]
  }

  // MARK: Split view (conversation | workspace pane)

  /// What the page and the plugin need to know about the two-pane layout. `paneWidth` is 0 while the layout is single pane.
  struct SplitState: Equatable {
    var available = false
    var enabled = false
    var chatWidth: CGFloat = 0
    var paneWidth: CGFloat = 0
    var active: Bool { paneWidth > 0 }
  }
  private(set) var splitState = SplitState()
  /// Where the on/off choice and the divider position are remembered (tests inject their own suite).
  var splitDefaults: UserDefaults = .standard
  var onSplitChanged: ((SplitState) -> Void)?
  /// The pane was showing a native controller (a preview) when the layout went back to single pane; the plugin presents it full screen instead.
  var onPaneEvicted: ((UIViewController) -> Void)?
  private(set) var paneContent: UIViewController?
  private let splitDivider = SplitDividerView()
  /// Split Screen's right pane on a Master Chief conversation: the Office view itself, the very class the full-screen Office uses (`DashboardView`),
  /// only narrower. The one web view is busy showing the chat, so here the view lies over the page and the page draws the office (the same web
  /// office the full view embeds) under the view's `workspace` slot; `sendPaneOfficeRect` tells the page where that slot is as it scrolls.
  let paneDashboard = DashboardView()
  private var paneOfficeObservation: NSKeyValueObservation?
  /// The page says its pane is on its home view (not showing a thread or board it opened there).
  private(set) var paneOfficeWanted = false
  func setPaneOffice(_ wanted: Bool) {
    guard paneOfficeWanted != wanted else { return }
    paneOfficeWanted = wanted
    NavLog.note("split.paneOffice \(wanted)")
    layoutSplitChrome()
  }
  var paneOfficeShowing: Bool { appliedPaneInset > 0 && paneOfficeWanted && paneContent == nil && !officeExpanded && webView.superview === view }
  private func layoutPaneOffice() {
    let show = paneOfficeShowing
    if show {
      let boundary = view.bounds.width - view.safeAreaInsets.right
      let frame = CGRect(x: boundary, y: 0, width: appliedPaneInset, height: view.bounds.height)
      if paneDashboard.frame != frame { paneDashboard.frame = frame }
      if let index = view.subviews.firstIndex(of: webView), view.subviews.firstIndex(of: paneDashboard) != index + 1 { view.insertSubview(paneDashboard, aboveSubview: webView) }
    } else if !paneDashboard.isHidden { paneDashboard.cancelRecording() }
    if paneDashboard.isHidden == show { paneDashboard.isHidden = !show }
    if show { paneDashboard.layoutIfNeeded() }
    sendPaneOfficeRect()
  }
  private var paneOfficeSent: String?
  /// `html[data-split-office]` + `--split-office-y`: where the page draws the office so that it sits exactly in the native view's slot.
  private func sendPaneOfficeRect(force: Bool = false) {
    var value = "off"
    if paneOfficeShowing, paneDashboard.workspace.window != nil {
      let rect = paneDashboard.workspace.convert(paneDashboard.workspace.bounds, to: view)
      value = String(format: "%.1f", rect.minY)
    }
    guard force || paneOfficeSent != value else { return }
    paneOfficeSent = value
    let js = value == "off" ? "document.documentElement.removeAttribute('data-split-office')"
      : "(function(r){r.style.setProperty('--split-office-y','\(value)px');r.setAttribute('data-split-office','1')})(document.documentElement)"
    webView.evaluateJavaScript(js) { _, error in if let error { NSLog("[shell] pane office js failed: \(error)") } }
  }
  /// The pane this shell has added to the navigation controller's trailing safe area (other insets there are not ours).
  private var appliedPaneInset: CGFloat = 0
  private var dragRatio: CGFloat?
  private var dragStartChat: CGFloat = 0
  /// Only a conversation splits: Master Chief or a thread. The Overview, new-thread, board and settings screens keep the full width.
  private var splitChat: Bool { (mode == .conversation || mode == .commander) && !inThreadSheet && lifted == nil && launchCover == nil }
  private var splitRatio: CGFloat? {
    if let dragRatio { return dragRatio }
    let stored = splitDefaults.double(forKey: SplitLayout.ratioKey)
    return stored > 0 ? CGFloat(stored) : nil
  }
  private lazy var splitItem: UIBarButtonItem = {
    let item = UIBarButtonItem(image: UIImage(systemName: "rectangle.split.2x1"), style: .plain, target: self, action: #selector(splitTapped))
    item.accessibilityLabel = "Split view"
    item.accessibilityHint = "Shows the workspace beside the conversation"
    item.accessibilityIdentifier = "split-view-on"
    return item
  }()
  @objc private func splitTapped() { setSplitEnabled(true) }
  /// The menu entry both ellipsis menus share; nil when this screen cannot split (folded, another iPhone, iPad).
  private func splitMenuAction() -> UIAction? {
    guard splitState.available else { return nil }
    let on = splitState.enabled
    return UIAction(title: "Split view", image: UIImage(systemName: "rectangle.split.2x1"), state: on ? .on : .off) { [weak self] _ in self?.setSplitEnabled(!on) }
  }

  /// The user's choice. Remembered across launches; takes effect at once when the screen is wide enough.
  func setSplitEnabled(_ enabled: Bool) {
    splitDefaults.set(enabled, forKey: SplitLayout.enabledKey)
    NavLog.note("split.enabled \(enabled)")
    Haptics.lightImpact()
    Motion.animate { self.updateSplit(); self.navigationController?.view.layoutIfNeeded() }
  }

  /// Re-evaluated on every layout pass (rotation, fold, sheet resize) and on every mode change. Idempotent.
  /// On the unfolded screen the home screens (Master Chief, Overview) use the system's vertical bar on the trailing edge, where it usually sits:
  /// it carries the clock, the status items and the icon rail, and leaves no status bar across the top, so the page runs to the top edge.
  /// The system does not reserve room for that bar there (it floats over the page), so the shell reserves it itself (`appliedBarInset`).
  /// Threads on the unfolded screen keep the standard horizontal bars, as before.
  @available(iOS 27.1, *)
  override var preferredVerticalBarBehavior: UIVerticalBarBehavior { roomyScreen && !homeChrome ? .disabled : .automatic }
  /// A home screen is showing with nothing over it: the screens whose controls live in the icon rail.
  private var homeChrome: Bool { isHome && lifted == nil && !inThreadSheet }
  private var appliedHomeChrome = false
  /// Width the system's vertical bar takes on the trailing edge (measured on the cover display, where the system reports it as safe area).
  static let verticalBarWidth: CGFloat = 84
  private(set) var appliedBarInset: CGFloat = 0

  /// The unfolded folding-iPhone screen in either orientation (split view itself needs landscape).
  private(set) var roomyScreen = false
  private func updateSplit() {
    guard isViewLoaded, let host = navigationController, host.view.bounds.width > 0 else { return }
    let safe = host.view.safeAreaInsets
    let side = max(0, safe.left + safe.right - appliedPaneInset - appliedRailInset - appliedBarInset)
    let size = host.view.bounds.size
    let idiom = idiomOverride ?? traitCollection.userInterfaceIdiom
    let enabled = SplitLayout.enabled(stored: splitDefaults.object(forKey: SplitLayout.enabledKey))
    let panes = SplitLayout.panes(enabled: enabled, chat: splitChat, size: size, side: side + appliedRailInset + appliedBarInset, idiom: idiom, ratio: splitRatio)
    let roomy = SplitLayout.roomy(size: size, side: side, idiom: idiom)
    if roomy != roomyScreen { roomyScreen = roomy; if #available(iOS 27.1, *) { setNeedsUpdateOfVerticalBarConfiguration() } }
    let new = SplitState(available: SplitLayout.available(size: size, side: side, idiom: idiom), enabled: enabled, chatWidth: panes?.chat ?? 0, paneWidth: panes?.pane ?? 0)
    if appliedPaneInset != new.paneWidth {
      var insets = host.additionalSafeAreaInsets
      insets.right += new.paneWidth - appliedPaneInset
      appliedPaneInset = new.paneWidth
      host.additionalSafeAreaInsets = insets
    }
    layoutSplitChrome()
    guard new != splitState else { return }
    let was = splitState
    splitState = new
    NavLog.note("split.state available=\(new.available) enabled=\(new.enabled) chat=\(Int(new.chatWidth)) pane=\(Int(new.paneWidth)) size=\(Int(size.width))x\(Int(size.height)) side=\(Int(side)) mode=\(mode)")
    if was.available != new.available || was.enabled != new.enabled || was.active != new.active {
      updateRightItems()
      rebuildActions()
      rebuildHomeMenu()
    }
    if !new.active, let evicted = removePaneContent() { onPaneEvicted?(evicted) }
    sendSplitState()
    onSplitChanged?(new)
  }

  /// The divider handle and any native pane content follow the boundary between the two panes.
  private func layoutSplitChrome() {
    let active = appliedPaneInset > 0
    splitDivider.isHidden = !active
    layoutPaneOffice()
    guard active else { return }
    let boundary = view.bounds.width - view.safeAreaInsets.right
    splitDivider.frame = CGRect(x: boundary - SplitDividerView.hitWidth / 2, y: 0, width: SplitDividerView.hitWidth, height: view.bounds.height)
    view.bringSubviewToFront(splitDivider)
    if let content = paneContent?.view {
      content.frame = CGRect(x: boundary, y: 0, width: appliedPaneInset, height: view.bounds.height)
      view.bringSubviewToFront(content)
      view.bringSubviewToFront(splitDivider)
    }
  }

  private func dividerDragged(_ pan: UIPanGestureRecognizer) {
    let usable = splitState.chatWidth + splitState.paneWidth
    switch pan.state {
    case .began: dragStartChat = splitState.chatWidth
    case .changed:
      guard usable > 0 else { return }
      dragRatio = SplitLayout.clampedRatio((dragStartChat + pan.translation(in: view).x) / usable, usable: usable)
      updateSplit()
    case .ended, .cancelled, .failed:
      if let ratio = dragRatio { splitDefaults.set(Double(ratio), forKey: SplitLayout.ratioKey) }
      dragRatio = nil
      updateSplit()
    default: break
    }
  }

  /// Shows a native controller (a preview) in the workspace pane instead of over the whole screen. False when the layout is single pane.
  func showInPane(_ controller: UIViewController) -> Bool {
    guard splitState.active else { return false }
    if let old = removePaneContent(), old !== controller { onPaneEvicted?(old) }
    addChild(controller)
    controller.view.translatesAutoresizingMaskIntoConstraints = true
    view.addSubview(controller.view)
    controller.didMove(toParent: self)
    paneContent = controller
    layoutSplitChrome()
    return true
  }

  @discardableResult
  func removePaneContent() -> UIViewController? {
    guard let controller = paneContent else { return nil }
    paneContent = nil
    controller.willMove(toParent: nil)
    controller.view.removeFromSuperview()
    controller.removeFromParent()
    return controller
  }

  private var splitSent: SplitState?
  /// The page lays the pane out itself (`.companion-split-pane`, mobile.css): it gets the width as `--split-pane-width` and the whole state as
  /// `window.__freddaiSplit` plus a `freddai:split` event. Sent again after every page load.
  private func sendSplitState(force: Bool = false) {
    guard force || splitSent != splitState else { return }
    splitSent = splitState
    let s = splitState
    let json = "{available:\(s.available),enabled:\(s.enabled),active:\(s.active),paneWidth:\(Int(s.paneWidth)),chatWidth:\(Int(s.chatWidth))}"
    let js = "(function(){var s=\(json),r=document.documentElement;window.__freddaiSplit=s;"
      + "if(s.active){r.style.setProperty('--split-pane-width',s.paneWidth+'px');r.setAttribute('data-split-pane','1')}"
      + "else{r.style.removeProperty('--split-pane-width');r.removeAttribute('data-split-pane')}"
      + "window.dispatchEvent(new CustomEvent('freddai:split',{detail:s}))})()"
    webView.evaluateJavaScript(js) { _, error in if let error { NSLog("[shell] split state js failed: \(error)") } }
  }
  /// The page asked for the current state (it mounted after the last change).
  func resendSplitState() { sendSplitState(force: true); sendChromeRail(force: true); sendPaneOfficeRect(force: true); if let gutter = gutterSent { sendComposerGutter(gutter, force: true) } }

  private var gutterSent: CGFloat?
  /// The composer's side inset inside the page's column, as `--native-composer-gutter`: the strips the page draws above the native composer
  /// (queued messages, quote chip) use it, so they share the composer's left and right edges (mobile.css).
  private func sendComposerGutter(_ gutter: CGFloat, force: Bool = false) {
    guard force || gutterSent != gutter else { return }
    gutterSent = gutter
    webView.evaluateJavaScript("document.documentElement.style.setProperty('--native-composer-gutter','\(Int(gutter.rounded()))px')") { _, error in if let error { NSLog("[shell] composer gutter js failed: \(error)") } }
  }
  private var railSent: Bool?
  /// Tells the page the icon rail carries the home controls (`html[data-chrome-rail]`): the home Master Chief chat then drops its floating
  /// header and runs to the top edge (split-pane.css), and a second tap on the rail's Master Chief button opens its sections.
  private func sendChromeRail(force: Bool = false) {
    let on = chromeRail != .none
    guard force || railSent != on else { return }
    railSent = on
    let js = "(function(){var r=document.documentElement;" + (on ? "r.setAttribute('data-chrome-rail','1')" : "r.removeAttribute('data-chrome-rail')") + "})()"
    webView.evaluateJavaScript(js) { _, error in if let error { NSLog("[shell] chrome rail js failed: \(error)") } }
  }

  /// True while the web layer has the thread presented as a sheet (conversation or Commander mode).
  private var inThreadSheet = false
  /// iPhone: the thread sheet is at its `.large` (full page) detent. UIKit does not report the initial detent, so this starts false on every presentation.
  private(set) var threadSheetFull = false
  /// The X shows only when the thread is full page: iPhone at the `.large` detent, iPad expanded. A partial sheet is dismissed by dragging down.
  private var showsThreadClose: Bool { inThreadSheet && (UIDevice.current.userInterfaceIdiom == .pad ? threadExpanded : threadSheetFull) }
  func setThreadSheetFull(_ full: Bool) {
    guard threadSheetFull != full else { return }
    threadSheetFull = full
    updateRightItems()
  }
  private lazy var closeThreadItem: UIBarButtonItem = {
    let item = UIBarButtonItem(image: UIImage(systemName: "xmark"), style: .plain, target: self, action: #selector(closeThreadTapped))
    item.accessibilityLabel = "Close conversation"
    return item
  }()
  @objc private func closeThreadTapped() { onThreadAction?("closeSheet") }
  /// iPad only: expands the thread sheet to a full page, and back.
  private var threadExpanded = false
  private lazy var expandThreadItem: UIBarButtonItem = {
    let item = UIBarButtonItem(image: nil, style: .plain, target: self, action: #selector(expandThreadTapped))
    configureExpandItem(item)
    return item
  }()
  private func configureExpandItem(_ item: UIBarButtonItem) {
    item.image = UIImage(systemName: threadExpanded ? "arrow.down.right.and.arrow.up.left" : "arrow.up.left.and.arrow.down.right")
    item.accessibilityLabel = threadExpanded ? "Back to sheet" : "Expand to full page"
    item.accessibilityIdentifier = threadExpanded ? "thread-collapse" : "thread-expand"
  }
  @objc private func expandThreadTapped() { onThreadAction?(threadExpanded ? "collapse" : "expand") }
  func setThreadExpanded(_ expanded: Bool) {
    threadExpanded = expanded
    configureExpandItem(expandThreadItem)
    updateRightItems()
  }
  private var showsThreadExpand: Bool { inThreadSheet && UIDevice.current.userInterfaceIdiom == .pad }
  private var call = CallState.none
  /// Header button that starts a call (idle only). Always enabled and tappable: when calling is unavailable the tap still sends "call" so the web layer
  /// shows its loud "Can't start call: ..." error; the reason is exposed as the accessibility value and the glyph is dimmed.
  /// Green capsule (white phone glyph) in a custom view; see `StartCallButton`. The item keeps the "Start call" label and "call-phone" identifier.
  lazy var callPhoneButton: StartCallButton = {
    let button = StartCallButton(type: .custom)
    button.addTarget(self, action: #selector(callTapped(_:forEvent:)), for: .touchUpInside)
    return button
  }()
  lazy var callPhoneItem: UIBarButtonItem = {
    // UIKit restyles a direct UIButton custom view to a small bar glyph. Keep its own glass and size.
    let slot = UIView(frame: CGRect(x: 0, y: 0, width: 44, height: 44))
    slot.addSubview(callPhoneButton)
    callPhoneButton.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      callPhoneButton.leadingAnchor.constraint(equalTo: slot.leadingAnchor),
      callPhoneButton.trailingAnchor.constraint(equalTo: slot.trailingAnchor),
      callPhoneButton.topAnchor.constraint(equalTo: slot.topAnchor),
      callPhoneButton.bottomAnchor.constraint(equalTo: slot.bottomAnchor),
    ])
    let item = UIBarButtonItem(customView: slot)
    item.accessibilityLabel = "Start call"
    item.accessibilityIdentifier = "call-phone"
    // iOS 26 wraps bar items in a glass capsule that washes out a custom fill; the green control draws its own background.
    if #available(iOS 26.0, *) { item.hidesSharedBackground = true }
    return item
  }()
  /// The call starts first and immediately; then the tapped control's exact window frame is stored as the transition's source (and the hang-up target).
  @objc private func callTapped(_ sender: Any, forEvent event: UIEvent?) {
    onThreadAction?("call")
    let touchView = event?.allTouches?.first?.view
    var frame: CGRect?
    if let v = touchView, let w = v.window { frame = v.convert(v.bounds, to: w) }
    NavLog.note("call.tap touchView=\(touchView.map { String(describing: type(of: $0)) } ?? "nil") frame=\(frame.map { "\($0)" } ?? "nil")")
    callTransition.noteStartTap(frame: frame)
  }
  /// True while the transition overlay stands in for the header phone: its glyph is cleared (the item keeps its slot, so the bar does not reflow).
  private var callPhoneHiddenForTransition = false
  private func syncCallPhoneItem() {
    let reason = call.active ? nil : call.unavailableReason.flatMap { $0.isEmpty ? nil : $0 }
    callPhoneItem.isEnabled = true
    callPhoneItem.accessibilityValue = reason
    callPhoneItem.accessibilityHint = reason == nil ? nil : "Unavailable"
    callPhoneButton.accessibilityValue = reason
    callPhoneButton.accessibilityHint = reason == nil ? nil : "Unavailable"
    callPhoneButton.looksUnavailable = reason != nil
    callPhoneButton.alpha = callPhoneHiddenForTransition ? 0 : 1
    rail.call.accessibilityValue = reason
    rail.call.accessibilityHint = reason == nil ? nil : "Unavailable"
    rail.call.looksUnavailable = reason != nil
    rail.call.alpha = callPhoneHiddenForTransition ? 0 : 1
  }

  /// The ONE place the floating call pill is shown and hidden. It reserves no layout space, so this is only an alpha fade (0.25s, none under Reduce Motion): the web
  /// view, composer, call controls and dashboard always end at the view's bottom edge with their own safe-area handling and never move. Idempotent: the web layer
  /// re-sends the same call state about once a second.
  private(set) var callBarVisible = false
  func setCallBarVisible(_ visible: Bool, animated: Bool) {
    let first = !callBarConfigured
    guard first || visible != callBarVisible else { return }
    callBarConfigured = true
    callBarVisible = visible
    let bar = callPillBar
    if visible { bar.isHidden = false }
    let change = { bar.alpha = visible ? 1 : 0 }
    if animated, view.window != nil, UIView.areAnimationsEnabled, !UIAccessibility.isReduceMotionEnabled {
      UIView.animate(withDuration: 0.25, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction], animations: change) { _ in
        // Rapid start/end: only the latest requested state may hide the bar.
        if !self.callBarVisible { bar.isHidden = true }
      }
    } else {
      change()
      bar.isHidden = !visible
    }
  }
  /// Floats the pill above the composer while the composer is visible (a call that belongs to another thread), else at its resting place near the bottom edge.
  /// Animated (0.25s) when it moves on screen.
  private func updatePillPlacement() {
    guard callPillBar.floatsAboveComposer != composerVisible else { return }
    callPillBar.setFloatsAboveComposer(composerVisible)
    if callBarVisible, view.window != nil, UIView.areAnimationsEnabled, !UIAccessibility.isReduceMotionEnabled {
      UIView.animate(withDuration: 0.25, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) { self.view.layoutIfNeeded() }
    } else { view.setNeedsLayout() }
  }
  private var callBarConfigured = false
  /// Snapshot of `root` with the floating call pill hidden: a frozen backdrop must never carry a live-looking pill or a stale timer.
  func snapshotWithoutCallPill(of root: UIView) -> UIView? {
    callPillBar.pill.setContentSuppressed(true)
    let snapshot = root.snapshotView(afterScreenUpdates: true)
    callPillBar.pill.setContentSuppressed(false)
    return snapshot
  }

  private func rightItems(for mode: ShellMode) -> [UIBarButtonItem] {
    switch mode {
    // Home bar (iPhone and iPad alike): Master Chief and the Overview share ONE ellipsis (`homeMenuItem`: Search, New thread, New private thread, Settings),
    // immediately left of the phone, which is the trailing item (index 0 is the trailing edge). Its Settings entry opens the one web Settings sheet.
    // Calling: the phone button starts a call from the header while idle. During a call it is removed (the bottom call bar takes over) and returns on hang-up.
    case .commander where homeCommander: return homeHeaderItems
    case .conversation, .commander: return [actionsItem] + callHeaderItems
    case .dashboard: return homeHeaderItems
    case .new: return callHeaderItems + [searchItem]
    default: return []
    }
  }
  private var callHeaderItems: [UIBarButtonItem] { call.active ? [] : [callPhoneItem] }
  private var homeHeaderItems: [UIBarButtonItem] {
    switch chromeRail {
    case .system: return [railItem]
    case .leading: return []
    case .none: return callHeaderItems + [homeMenuItem]
    }
  }

  // MARK: Vertical bar (cover display of a folding iPhone, iOS 27.1)

  /// Tests set this; nil follows the system trait.
  var verticalBarOverride: Bool? { didSet { verticalBarChanged() } }
  /// True while the system shows its vertical bar (status items and bar buttons in a rail on the side of a narrow, short screen).
  /// False on every other iPhone, on iPad and on the unfolded screen, where the header is unchanged.
  var hasVerticalBar: Bool {
    if let forced = verticalBarOverride { return forced }
    if #available(iOS 27.1, *) { return traitCollection.verticalBarEdge != .unspecified }
    return false
  }
  private var appliedVerticalBar = false
  /// Called on every layout pass: the bar comes and goes with the fold, which is a size change as much as a trait change.
  private func syncVerticalBar() { if hasVerticalBar != appliedVerticalBar { verticalBarChanged() } }
  // MARK: Compact icon rail (folding iPhone home screens)

  /// Where the home controls live. On the folding iPhone the two home screens (Master Chief, Overview) have no header bar: the page toggle,
  /// the call button and the menu are 30 pt icons in one rail (`ChromeRailView`).
  /// The rail is on the trailing edge, where the system puts navigation on this phone.
  /// - `.system`: the system's vertical bar is showing (cover screen; unfolded screen in landscape). The rail is one bar item that the system
  ///   places in that bar, under the clock.
  /// - `.leading` (historic name: it is a trailing column): unfolded screen without a vertical bar (held upright). The rail is the same pill in
  ///   a 68 pt column on the trailing edge; the navigation bar is hidden.
  /// - `.none`: everything else (other iPhones, iPad, thread sheets, threads): the header as it always was.
  enum ChromeRail { case none, system, leading }
  var chromeRail: ChromeRail {
    guard homeChrome else { return .none }
    if hasVerticalBar { return .system }
    if roomyScreen { return .leading }
    return .none
  }
  private(set) var appliedChrome: ChromeRail = .none
  private var appliedRailInset: CGFloat = 0
  private var navBarHidden: Bool { !barVisible || chromeRail == .leading }
  private var homeTitleView: UIView? { chromeRail == .none ? pageControl : railHomeTitle }
  /// An empty title: a nil title view would make the bar draw the screen's text title, which the home screens never show.
  private let railHomeTitle: UIView = { let v = UIView(); v.accessibilityIdentifier = "home-title-empty"; return v }()
  private(set) lazy var rail: ChromeRailView = {
    let rail = ChromeRailView()
    rail.translatesAutoresizingMaskIntoConstraints = false
    rail.setImages(chief: Self.railImage(pageControl.imageForSegment(at: 0), side: ChromeRailView.icon), office: Self.railImage(pageControl.imageForSegment(at: 1), side: ChromeRailView.icon))
    rail.onPage = { [weak self] segment in self?.pageItemTapped(segment) }
    rail.onSplit = { [weak self] in guard let self = self else { return }; self.setSplitEnabled(!self.splitState.enabled) }
    rail.call.addTarget(self, action: #selector(callTapped(_:forEvent:)), for: .touchUpInside)
    return rail
  }()
  private static func railImage(_ image: UIImage?, side: CGFloat) -> UIImage? {
    guard let image = image else { return nil }
    return UIGraphicsImageRenderer(size: CGSize(width: side, height: side)).image { _ in image.draw(in: CGRect(x: 0, y: 0, width: side, height: side)) }.withRenderingMode(.alwaysOriginal)
  }
  private let railHost = UIView(frame: CGRect(x: 0, y: 0, width: ChromeRailView.capsuleWidth, height: 148))
  private var railHostHeight: NSLayoutConstraint?
  private(set) lazy var railItem: UIBarButtonItem = {
    railHost.translatesAutoresizingMaskIntoConstraints = false
    let height = railHost.heightAnchor.constraint(equalToConstant: 148)
    railHostHeight = height
    NSLayoutConstraint.activate([railHost.widthAnchor.constraint(equalToConstant: ChromeRailView.capsuleWidth), height])
    let item = UIBarButtonItem(customView: railHost)
    item.accessibilityIdentifier = "chrome-rail-item"
    if #available(iOS 26.0, *) { item.hidesSharedBackground = true }
    if #available(iOS 27.1, *) { item.axisBehavior = .verticalPreferred }
    return item
  }()
  private var railConstraints: [NSLayoutConstraint] = []

  /// Same as tapping the segment: selecting the other page switches, tapping the selected Master Chief again reopens its conversation.
  func pageItemTapped(_ segment: Int) {
    let retap = segment == 0 && pageControl.selectedSegmentIndex == 0 && homeCommander
    pageControl.selectedSegmentIndex = segment
    syncPageItems()
    pageTapped(retap: retap)
  }
  private func syncPageItems() {
    guard appliedChrome != .none else { return }
    // The split toggle is offered where the conversation can split: Master Chief on the unfolded screen.
    let splitOn: Bool? = splitState.available && splitChat ? splitState.active : nil
    rail.update(selected: pageControl.selectedSegmentIndex, showsCall: !call.active, splitOn: splitOn, menu: homeMenu())
    if appliedChrome == .system, railHostHeight?.constant != rail.capsuleHeight {
      railHostHeight?.constant = rail.capsuleHeight
      railHost.frame.size.height = rail.capsuleHeight
    }
  }
  /// Called on every layout pass and after every mode change. Idempotent.
  private func syncChromeRail() {
    guard isViewLoaded else { return }
    if homeChrome != appliedHomeChrome {
      appliedHomeChrome = homeChrome
      if #available(iOS 27.1, *) { setNeedsUpdateOfVerticalBarConfiguration() }
    }
    let want = chromeRail
    // Unfolded screen: the system's bar floats over the trailing edge without reporting a safe-area inset, so reserve its width for it.
    if let host = navigationController {
      let systemRight = host.view.safeAreaInsets.right - appliedPaneInset - appliedBarInset
      let bar: CGFloat = want == .system && roomyScreen && systemRight < 1 ? Self.verticalBarWidth : 0
      if bar != appliedBarInset {
        var insets = host.additionalSafeAreaInsets
        insets.right += bar - appliedBarInset
        appliedBarInset = bar
        host.additionalSafeAreaInsets = insets
        updateSplit()
      }
    }
    // The column takes its width from the page as extra trailing safe area, outside the workspace pane.
    let inset: CGFloat = want == .leading ? ChromeRailView.columnWidth : 0
    if inset != appliedRailInset, let host = navigationController {
      var insets = host.additionalSafeAreaInsets
      insets.right += inset - appliedRailInset
      appliedRailInset = inset
      host.additionalSafeAreaInsets = insets
    }
    // Small screen: the bar stays (it carries the rail item) but is empty, so the page gets its height back.
    // Unfolded screen: nothing is left across the top (the clock and status items are in the vertical bar), so the page runs to the top edge.
    let systemTop = view.safeAreaInsets.top - additionalSafeAreaInsets.top
    let top: CGFloat = want != .system ? 0 : roomyScreen ? -systemTop : -(navigationController?.navigationBar.frame.height ?? 0)
    if additionalSafeAreaInsets.top != top { additionalSafeAreaInsets.top = top }
    if want != appliedChrome {
      appliedChrome = want
      rail.removeFromSuperview()
      NSLayoutConstraint.deactivate(railConstraints)
      railConstraints = []
      switch want {
      case .none: break
      case .system:
        rail.style = .capsule
        railHost.addSubview(rail)
        railConstraints = [rail.topAnchor.constraint(equalTo: railHost.topAnchor), rail.bottomAnchor.constraint(equalTo: railHost.bottomAnchor),
                           rail.leadingAnchor.constraint(equalTo: railHost.leadingAnchor), rail.trailingAnchor.constraint(equalTo: railHost.trailingAnchor)]
      case .leading:
        rail.style = .column
        view.addSubview(rail)
        railConstraints = [rail.trailingAnchor.constraint(equalTo: view.trailingAnchor), rail.widthAnchor.constraint(equalToConstant: ChromeRailView.columnWidth),
                           rail.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor),
                           // Above the keyboard too, so the split toggle and the menu at the rail's foot stay reachable while typing.
                           rail.bottomAnchor.constraint(equalTo: view.keyboardLayoutGuide.topAnchor)]
      }
      NSLayoutConstraint.activate(railConstraints)
      composer.compact = want != .none
      let wanted: UIView? = isHome ? homeTitleView : titleContainer
      if navigationItem.titleView !== wanted { navigationItem.titleView = wanted }
      updateRightItems()
      syncCallPhoneItem()
      NavLog.note("chrome.rail \(want) mode=\(mode)")
    }
    if navigationController?.isNavigationBarHidden != navBarHidden { navigationController?.setNavigationBarHidden(navBarHidden, animated: false) }
    let beside = want != .none
    if dashboardSidesRail.first?.isActive != beside {
      NSLayoutConstraint.deactivate(beside ? dashboardSidesEdge : dashboardSidesRail)
      NSLayoutConstraint.activate(beside ? dashboardSidesRail : dashboardSidesEdge)
    }
    sendChromeRail()
    if want == .leading { view.bringSubviewToFront(rail) }
    syncPageItems()
  }
  private func verticalBarChanged() {
    guard isViewLoaded else { return }
    appliedVerticalBar = hasVerticalBar
    // In a thread on the small screen the call button sits in the vertical bar; `.automatic` keeps a custom view in the header.
    if #available(iOS 27.1, *) { callPhoneItem.axisBehavior = appliedVerticalBar ? .verticalPreferred : .automatic }
    syncChromeRail()
    updateRightItems()
  }
  /// The phone's slot among the right items counted from the left (0 = leftmost), for the call transition's fallback frame.
  private var callPhoneSlotFromLeft: Int {
    let items = navigationItem.rightBarButtonItems ?? []
    guard let index = items.firstIndex(where: { $0 === callPhoneItem }) else { return 0 }
    return items.count - 1 - index
  }

  /// Only reassigns when the set of items changes, so repeated set_mode calls leave the bar alone.
  private func updateRightItems() {
    // The split button is the leftmost of the right items, and only while the screen could split but does not (the pane has its own Hide button).
    // With the icon rail the split toggle is one of the rail's buttons.
    let split = splitState.available && !splitState.active && splitChat && chromeRail == .none ? [splitItem] : []
    let items = (showsThreadClose ? [closeThreadItem] : []) + (showsThreadExpand ? [expandThreadItem] : []) + rightItems(for: mode) + split
    let current = navigationItem.rightBarButtonItems ?? []
    if current.count != items.count || !zip(current, items).allSatisfy({ $0 === $1 }) { navigationItem.rightBarButtonItems = items }
  }

  @objc private func backTapped() { if backGoesHome { onShowDashboard?() } else { onBack?() } }
  @objc private func connectionTapped() { onConnectionTap?() }
  @objc private func newThreadTapped() { onNewThread?() }

  // MARK: Home bar

  /// The home ellipsis, shared by Master Chief and the Overview: Search, New thread (a normal thread, not Master Chief), New private thread and Settings.
  /// There is no standalone Settings gear: this menu's Settings entry is the one way into the app's Settings (with Usage) from both home screens.
  private lazy var homeMenuItem: UIBarButtonItem = {
    let item = UIBarButtonItem(image: UIImage(systemName: "ellipsis.circle"), style: .plain, target: nil, action: nil)
    item.accessibilityLabel = "More"
    item.accessibilityHint = "Search, new thread and Settings"
    item.accessibilityIdentifier = "companion-home-menu"
    item.menu = homeMenu()
    return item
  }()
  /// Split view is listed only on a screen that can split, so the menu is unchanged on every other iPhone and on iPad.
  private func homeMenu() -> UIMenu {
    var children: [UIMenuElement] = [
      UIAction(title: "Search", image: UIImage(systemName: "magnifyingglass")) { [weak self] _ in self?.afterMenuDismissed { self?.searchTapped() } },
      UIAction(title: "New thread", image: UIImage(systemName: "square.and.pencil")) { [weak self] _ in self?.afterMenuDismissed { self?.newThreadTapped() } },
      UIAction(title: "New private thread", image: UIImage(systemName: "eye.slash")) { [weak self] _ in self?.afterMenuDismissed { self?.onThreadAction?("newPrivateThread") } },
    ]
    if appliedChrome != .none, mode == .commander {
      // The one-line composer has no room for its pickers; they are here instead.
      children.append(UIAction(title: "Assistant and difficulty", image: UIImage(systemName: "person")) { [weak self] _ in self?.afterMenuDismissed { self?.onThreadAction?("agent") } })
      children.append(UIAction(title: "Permissions", image: UIImage(systemName: "checkmark.shield")) { [weak self] _ in self?.afterMenuDismissed { self?.onThreadAction?("permissions") } })
    }
    // With the rail on Master Chief the split toggle is a rail button, not a menu entry.
    if !(appliedChrome != .none && splitChat), let split = splitMenuAction() { children.append(split) }
    children.append(UIAction(title: "Settings", image: UIImage(systemName: "gearshape")) { [weak self] _ in self?.afterMenuDismissed { self?.settingsTapped() } })
    return UIMenu(children: children)
  }
  private func rebuildHomeMenu() { homeMenuItem.menu = homeMenu() }
  /// A menu action fires while its menu is still fading out. On Master Chief the web view is already on screen, so the web sheet opens at once and the web
  /// overlay's frozen backdrop (a window snapshot) would keep the half-closed menu for as long as the sheet is open. Run the action once the menu is gone:
  /// poll for UIKit's menu container in the window (at most 1 s); if it cannot be seen at all, wait out the fade (0.3 s).
  private func afterMenuDismissed(_ work: @escaping () -> Void) {
    func menuShowing() -> Bool { view.window?.subviews.contains { String(describing: type(of: $0)).contains("ContextMenu") } ?? false }
    guard view.window != nil, menuShowing() else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.3, execute: work); return }
    var tries = 0
    func poll() {
      tries += 1
      if !menuShowing() || tries >= 20 { NavLog.note("homeMenu.action afterDismiss tries=\(tries)"); work(); return }
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.05, execute: poll)
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.05, execute: poll)
  }
  /// Shown in the home bar only while the Mac is disconnected.
  private lazy var disconnectedItem: UIBarButtonItem = {
    let item = UIBarButtonItem(image: UIImage(systemName: "wifi.slash"), style: .plain, target: self, action: #selector(connectionTapped))
    item.tintColor = .systemRed
    item.accessibilityLabel = "Mac disconnected"
    item.accessibilityIdentifier = "companion-connection"
    return item
  }()
  @objc private func settingsTapped() { onThreadAction?("organization") }

  /// Left items: on both home states only the disconnected glyph;
  /// the back chevron elsewhere. Only reassigns when the set of items changes.
  private func updateLeftItems(threadSheet: Bool) {
    var items: [UIBarButtonItem] = []
    backGoesHome = false
    if threadSheet { items = [] }
    else if backFlag { items = backItem.map { [$0] } ?? [] }
    else if isHome {
      // Menus live top right (see rightItems); the left side only carries the disconnected glyph.
      if connectionState == "down" { items.append(disconnectedItem) }
    } else if mode == .conversation || mode == .new {
      // The drawer is gone: a full-screen conversation goes back to the Overview.
      backGoesHome = true
      items = backItem.map { [$0] } ?? []
    }
    let current = navigationItem.leftBarButtonItems ?? []
    if current.count != items.count || !zip(current, items).allSatisfy({ $0 === $1 }) { navigationItem.leftBarButtonItems = items }
  }

  private var canSwipeHome: Bool {
    isHome && barVisible && !officeExpanded && !lastThreadSheetArg && !backFlag &&
      presentedViewController == nil && navigationController?.transitionCoordinator == nil &&
      pageControl.selectedSegmentIndex == (homeCommander ? 0 : 1) &&
      (homeCommander || dashboard.panGestureRecognizer.isEnabled)
  }

  private func installHomeSwipe() {
    let swipe = HomeSwipe(target: nil, action: nil)
    swipe.allowedTouchTypes = [NSNumber(value: UITouch.TouchType.direct.rawValue)]
    swipe.start = { [weak self, weak swipe] touch in
      guard let self, let swipe, self.canSwipeHome, let hit = touch.view else { return false }
      let x = touch.location(in: self.view).x
      // With the workspace pane open the swipe belongs to the conversation column only (a board in the pane scrolls sideways).
      guard x > 32, x < self.view.bounds.width - self.appliedPaneInset - 32 else { return false }
      let fromChief = self.homeCommander
      let web = hit.isDescendant(of: self.webView)
      if !web {
        guard !fromChief, hit.isDescendant(of: self.dashboard) else { return false }
        var ancestor: UIView? = hit
        while let v = ancestor, v !== self.dashboard {
          if v is UITableViewCell || v is UICollectionViewCell { return false }
          if let control = v as? UIControl {
            guard (control is BoardTapButton || control is UIButton),
                  (control as? UIButton)?.menu == nil,
                  control.allControlEvents == .touchUpInside else { return false }
            swipe.plainRow = true
          }
          if let scroll = v as? UIScrollView, scroll.alwaysBounceHorizontal || scroll.contentSize.width > scroll.bounds.width + 1 { return false }
          if v.gestureRecognizers?.contains(where: {
            $0 is UISwipeGestureRecognizer || ($0 is UIPanGestureRecognizer && !(v is UIScrollView)) ||
              (v is UIControl && $0 is UILongPressGestureRecognizer)
          }) == true { return false }
          ancestor = v.superview
        }
      }
      swipe.sign = fromChief ? -1 : 1
      let point = touch.location(in: self.webView)
      swipe.finish = { [weak self] in
        self?.finishHomeSwipe(fromChief: fromChief, webPoint: web ? point : nil)
      }
      return true
    }
    view.addGestureRecognizer(swipe)
  }

  private func finishHomeSwipe(fromChief: Bool, webPoint: CGPoint?) {
    let select = { [weak self] in
      guard let self, self.canSwipeHome, self.homeCommander == fromChief else { return }
      self.pageControl.selectedSegmentIndex = fromChief ? 1 : 0
      self.pageControl.sendActions(for: .valueChanged)
    }
    guard let point = webPoint else { select(); return }
    // WKWebView exposes a single native hit view. Ask the page about the original
    // target only on a completed swipe, leaving WebKit's own gesture handling intact.
    webView.callAsyncJavaScript("""
      const hit = document.elementFromPoint(x, y);
      // The Office preview uses touch-action:none but only the expanded canvas pans.
      if (hit?.matches('.office7-mini .office7-canvas')) return true;
      if (!hit?.closest('main.companion') || !getSelection().isCollapsed ||
          hit.closest('button,a,input,select,textarea,video,audio,pre,table,[contenteditable],[role=slider],[role=tablist],[role=dialog],[role=menu],[data-no-home-swipe]')) return "control";
      for (let el = hit; el; el = el.parentElement) {
        const style = getComputedStyle(el);
        if (style.touchAction === 'none' || style.touchAction.includes('pan-x') ||
            (el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(style.overflowX))) return "nested-" + el.tagName;
      }
      return true;
      """, arguments: ["x": point.x, "y": point.y], in: nil, in: .page) { result in
        switch result {
        case .success(let allowed):
          NavLog.note("homeSwipe.web result=\(allowed) fromChief=\(fromChief)")
          if allowed as? Bool == true { select() }
        case .failure(let error): NSLog("[homeSwipe] web hit test failed: %@", error.localizedDescription)
        }
      }
  }

  // MARK: Dashboard <-> Master Chief crossfade

  private var homeSwitchAnimator: UIViewPropertyAnimator?
  private var homeSwitchCover: UIView?

  /// Ends a running switch at its end state (interruptible: a new switch or a layout change never fights the old cover).
  private func finishHomeSwitch() {
    if let animator = homeSwitchAnimator, animator.state == .active { animator.stopAnimation(false); animator.finishAnimation(at: .end) }
    homeSwitchAnimator = nil
    homeSwitchCover?.removeFromSuperview()
    homeSwitchCover = nil
  }

  /// Snapshot of the outgoing home page, laid over the shell before the layout swaps underneath it. Nil when motion is off (Reduce Motion = instant).
  private func beginHomeSwitchCover() -> UIView? {
    finishHomeSwitch()
    guard view.window != nil, UIView.areAnimationsEnabled, !Motion.reduced,
          let cover = view.snapshotView(afterScreenUpdates: false) else { return nil }
    cover.frame = view.bounds
    cover.isUserInteractionEnabled = false
    cover.accessibilityElementsHidden = true
    view.addSubview(cover)
    homeSwitchCover = cover
    return cover
  }

  private func runHomeSwitchCover(_ cover: UIView, towardChief: Bool) {
    HitchProbe.mark("home.switch", towardChief ? "chief" : "overview")
    // Master Chief is the left page: going to it, the old page leaves to the right; going back, to the left.
    let shift: CGFloat = towardChief ? 14 : -14
    let animator = UIViewPropertyAnimator(duration: 0.25, curve: .easeOut) {
      cover.alpha = 0
      cover.transform = CGAffineTransform(translationX: shift, y: 0)
    }
    animator.addCompletion { [weak self, weak cover] _ in
      cover?.removeFromSuperview()
      if let self, self.homeSwitchCover === cover { self.homeSwitchCover = nil; self.homeSwitchAnimator = nil }
    }
    homeSwitchAnimator = animator
    animator.startAnimation()
  }

  private func syncPageControl() {
    let index = homeCommander ? 0 : 1
    if pageControl.selectedSegmentIndex != index { pageControl.selectedSegmentIndex = index }
    syncPageItems()
  }

  private func pageTapped(retap: Bool = false) {
    let wantChief = pageControl.selectedSegmentIndex == 0
    launchRestorePending = false
    endLaunchCover(reason: .restoreAbandoned)
    if wantChief == homeCommander && !retap { return }
    Haptics.lightImpact()
    if wantChief {
      guard dashboardHasCommander else {
        NavLog.note("homeTab.chief.unavailable reason=no-commander-in-dashboard-model")
        syncPageControl()
        presentCommanderUnavailable()
        return
      }
      NavLog.note("homeTab.chief.open retap=\(retap) fresh=false (existing global conversation)")
      UserDefaults.standard.set(0, forKey: Self.homeTabKey)
      requestCommander(fresh: false)
    } else {
      commanderRequestToken += 1
      UserDefaults.standard.set(1, forKey: Self.homeTabKey)
      onShowDashboard?()
    }
  }

  /// Asks the web layer to open the commander full screen. If the shell is not in the home Master Chief state shortly after, the web could not open
  /// it (no commander project): snap back and say so.
  private func requestCommander(fresh: Bool = false) {
    commanderRequestToken += 1
    let token = commanderRequestToken
    onSelectCommander?(fresh)
    DispatchQueue.main.asyncAfter(deadline: .now() + 8) { [weak self] in
      guard let self = self, token == self.commanderRequestToken, !self.homeCommander else { return }
      // The dashboard model says a commander exists (pageTapped guards on it): a timeout here is a slow or failed load, not "unavailable".
      NavLog.note("homeTab.chief.open.timeout mode=\(self.mode) hasCommander=\(self.dashboardHasCommander) (web did not enter home commander within 8s)")
      self.syncPageControl()
      if self.dashboardHasCommander { self.presentCommanderUnavailable(message: "Couldn't open Master Chief. Check the connection to your Mac.") }
      else { self.presentCommanderUnavailable() }
    }
  }

  private func presentCommanderUnavailable(message: String = "Master Chief is not available on your Mac yet") {
    let alert = UIAlertController(title: "Master Chief", message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "OK", style: .default))
    guard let top = topPresenter() else { NavLog.diag("commanderUnavailableAlert.failed no presenter"); return }
    top.present(alert, animated: true)
  }

  /// Cold launch with Master Chief as the stored tab: opens the commander once, when the dashboard first shows and its model says one exists.
  private func tryLaunchRestore() {
    guard launchRestorePending, mode == .dashboard, dashboardModelReceived, dashboardHasCommander else { return }
    launchRestorePending = false
    NavLog.note("homeTab.launchRestore opening commander")
    if launchCover != nil {
      launchRestoreRequestedAt = Date()
      DispatchQueue.main.asyncAfter(deadline: .now() + LaunchCoverPolicy.requestTimeout) { [weak self] in self?.evaluateLaunchCover() }
    }
    requestCommander()
  }

  /// Native thread title and connection/state/project subtitle (left-aligned, no avatar). Hidden while the web floating header is up (`floatingHeader`); kept for non-floating modes.
  private func makeTitleView() -> UIView {
    let container = NavTitleView()
    titleLabel.font = .preferredFont(forTextStyle: .headline)
    titleLabel.textColor = .label
    titleLabel.lineBreakMode = .byTruncatingTail
    titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    subtitleLabel.font = .preferredFont(forTextStyle: .caption1)
    subtitleLabel.textColor = .secondaryLabel
    subtitleLabel.lineBreakMode = .byTruncatingTail
    subtitleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    connectionGlyph.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 11, weight: .regular)
    connectionGlyph.tintColor = .systemGray
    connectionGlyph.contentMode = .scaleAspectFit
    connectionGlyph.setContentHuggingPriority(.required, for: .horizontal)
    connectionGlyph.setContentCompressionResistancePriority(.required, for: .horizontal)
    let sub = UIStackView(arrangedSubviews: [connectionGlyph, subtitleLabel])
    sub.axis = .horizontal
    sub.alignment = .center
    sub.spacing = 4
    let lines = UIStackView(arrangedSubviews: [titleLabel, sub])
    lines.axis = .vertical
    lines.alignment = .leading
    lines.spacing = 0
    let row = UIStackView(arrangedSubviews: [lines])
    row.axis = .horizontal
    row.alignment = .center
    row.spacing = 8
    row.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(row)
    NSLayoutConstraint.activate([
      row.leadingAnchor.constraint(equalTo: container.leadingAnchor),
      row.trailingAnchor.constraint(lessThanOrEqualTo: container.trailingAnchor),
      row.centerYAnchor.constraint(equalTo: container.centerYAnchor),
    ])
    container.isAccessibilityElement = true
    container.accessibilityTraits = .button
    container.accessibilityHint = "Shows Mac connection details"
    container.addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(connectionTapped)))
    return container
  }

  private var connectionState = "connecting"
  private var connectionMessage: String?

  /// state: "ok" (green), "down" (red), anything else (gray, still connecting).
  func setConnection(state: String, message: String?, detail: String? = nil) {
    connectionState = state
    connectionMessage = message
    dashboard.setConnection(state: state, detail: detail)
    paneDashboard.setConnection(state: state, detail: detail)
    updateLeftItems(threadSheet: lastThreadSheetArg)
    let tint: UIColor = state == "ok" ? .systemGreen : state == "down" ? .systemRed : .systemGray
    if connectionGlyph.tintColor != tint { Motion.crossfade(connectionGlyph) { self.connectionGlyph.tintColor = tint } }
    refreshAccessibility()
  }

  func setThreadMeta(_ new: ThreadMeta) {
    meta = new
    composer.setSettings(agent: new.agent, agentMissing: new.agentMissing ?? false, model: new.model, access: new.access, disabled: new.controlsDisabled ?? false)
    refreshSubtitle()
    rebuildActions()
  }

  private func refreshSubtitle() {
    let text = NSMutableAttributedString()
    if let label = meta.attention, !label.isEmpty {
      let color: UIColor = ["Failed", "Error"].contains(label) ? .systemRed : .systemOrange
      text.append(NSAttributedString(string: label + (meta.project.isEmpty ? "" : " · "), attributes: [.foregroundColor: color]))
    }
    text.append(NSAttributedString(string: meta.project, attributes: [.foregroundColor: color(fromHex: meta.projectColor ?? "") ?? UIColor.secondaryLabel, .font: UIFont.boldSystemFont(ofSize: subtitleLabel.font.pointSize)]))
    if meta.isPrivate == true {
      text.append(NSAttributedString(string: (meta.project.isEmpty && (meta.attention ?? "").isEmpty ? "" : " · ") + "Private", attributes: [.foregroundColor: UIColor.secondaryLabel]))
    }
    if subtitleLabel.attributedText?.string != text.string || subtitleLabel.attributedText != text { Motion.crossfade(subtitleLabel) { self.subtitleLabel.attributedText = text } }
    refreshAccessibility()
  }

  private func refreshAccessibility() {
    guard let container = titleContainer else { return }
    let state = connectionState == "ok" ? "Mac connected" : connectionState == "down" ? (connectionMessage ?? "Mac disconnected") : "Connecting to Mac"
    container.accessibilityLabel = [titleLabel.text, subtitleLabel.attributedText?.string, state].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
  }

  private func rebuildActions() {
    var items: [UIMenuElement] = []
    let send: (String) -> UIActionHandler = { action in { [weak self] _ in self?.onThreadAction?(action) } }
    items.append(UIAction(title: "Search", image: UIImage(systemName: "magnifyingglass"), handler: send("search")))
    items.append(UIAction(title: "New thread", image: UIImage(systemName: "square.and.pencil")) { [weak self] _ in self?.newThreadTapped() })
    items.append(UIAction(title: "New private thread", image: UIImage(systemName: "eye.slash"), handler: send("newPrivateThread")))
    if let split = splitMenuAction() { items.append(split) }
    let isPrivate = meta.isPrivate == true
    if meta.stopping {
      items.append(UIAction(title: "Stopping…", image: UIImage(systemName: "stop.circle"), attributes: [.disabled], handler: { _ in }))
    } else if meta.canStop { items.append(UIAction(title: "Stop", image: UIImage(systemName: "stop.circle"), handler: send("stop"))) }
    if meta.canReview { items.append(UIAction(title: "Review decision…", image: UIImage(systemName: "checkmark.shield"), handler: send("review"))) }
    if meta.canClearStatus == true { items.append(UIAction(title: "Clear status", image: UIImage(systemName: "checkmark"), handler: send("clear_status"))) }
    if meta.canPin == true && !isPrivate {
      items.append(UIAction(title: meta.pinned == true ? "Unpin thread" : "Pin thread", image: meta.pinned == true ? UIImage(systemName: "pin.fill")?.withTintColor(.systemYellow, renderingMode: .alwaysOriginal) : UIImage(systemName: "pin"), handler: send(meta.pinned == true ? "unpin" : "pin")))
    }
    if meta.canRename == true && !isPrivate {
      items.append(UIAction(title: "Rename thread", image: UIImage(systemName: "pencil")) { [weak self] _ in self?.promptRename() })
    }
    if !isPrivate {
      items.append(UIAction(title: "Archive", image: UIImage(systemName: "archivebox"), attributes: meta.canArchive ? [] : [.disabled], handler: send("archive")))
    }
    let delete = UIAction(title: isPrivate ? "Discard…" : "Delete…", image: UIImage(systemName: "trash"), attributes: meta.canDelete ? [.destructive] : [.destructive, .disabled]) { [weak self] _ in self?.confirmDelete() }
    items.append(UIMenu(options: .displayInline, children: [delete]))
    actionsItem.menu = UIMenu(children: items)
  }

  private func promptRename() {
    let current = titleLabel.text ?? ""
    let alert = UIAlertController(title: "Rename thread", message: nil, preferredStyle: .alert)
    alert.addTextField { field in
      field.text = current
      field.placeholder = "Thread name"
      field.clearButtonMode = .whileEditing
      field.autocapitalizationType = .sentences
      field.returnKeyType = .done
      field.accessibilityLabel = "Thread name"
    }
    alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
    let rename = UIAlertAction(title: "Rename", style: .default) { [weak self, weak alert] _ in
      let title = (alert?.textFields?.first?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
      guard !title.isEmpty else { return }
      self?.onThreadRename?(title)
    }
    rename.isEnabled = !current.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    alert.addAction(rename)
    alert.preferredAction = rename
    if let field = alert.textFields?.first {
      NotificationCenter.default.addObserver(forName: UITextField.textDidChangeNotification, object: field, queue: .main) { [weak rename, weak field] _ in
        rename?.isEnabled = !(field?.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
      }
    }
    guard let top = topPresenter() else { NavLog.diag("renameAlert.failed no presenter"); return }
    top.present(alert, animated: true)
  }

  private func confirmDelete() {
    if meta.isPrivate == true {
      let discard = UIAlertController(title: "Discard private thread?", message: "“\(titleLabel.text ?? "this thread")” is deleted for good. It cannot be restored.", preferredStyle: .alert)
      discard.addAction(UIAlertAction(title: "Cancel", style: .cancel))
      discard.addAction(UIAlertAction(title: "Discard", style: .destructive) { [weak self] _ in self?.onThreadAction?("delete") })
      guard let top = topPresenter() else { NavLog.diag("discardAlert.failed no presenter"); return }
      top.present(discard, animated: true)
      return
    }
    let alert = UIAlertController(title: "Delete thread?", message: "Move “\(titleLabel.text ?? "this thread")” to Deleted on your Mac. Deleting an active thread also stops its work. You can restore it from Deleted on your Mac.", preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
    alert.addAction(UIAlertAction(title: "Move to Deleted", style: .destructive) { [weak self] _ in self?.onThreadAction?("delete") })
    guard let top = topPresenter() else { NavLog.diag("deleteAlert.failed no presenter"); return }
    top.present(alert, animated: true)
  }

  private func updateLayout() {
    // 'other' mode: the web UI draws under the status bar and handles env(safe-area-inset-*) itself, as before.
    // 'new', the home Master Chief tab and non-floating modes: the web content starts below the native navigation bar and above the native composer.
    if lifted != nil {
      // The web view is in the full-screen overlay: leave it alone (restoreLiftedWebView re-runs this). Only the native chrome updates.
      dashboard.isHidden = !dashboardVisible
      composer.isHidden = !composerVisible
      callControls.isHidden = !callControlsVisible
      return
    }
    view.bringSubviewToFront(callControls)
    view.bringSubviewToFront(callPillBar)
    updatePillPlacement()
    if callControlsVisible && dashboardVisible { dashboardBottomEdge.isActive = false; dashboardBottomCall.isActive = true }
    else { dashboardBottomCall.isActive = false; dashboardBottomEdge.isActive = true }
    NSLayoutConstraint.deactivate([webTopEdge, webTopSafe, webBottomEdge, webBottomComposer, webBottomCall] + webHorizontal + workspaceConstraints)
    if dashboardVisible {
      if webView.superview !== dashboard.workspace { webView.removeFromSuperview(); dashboard.workspace.addSubview(webView) }
      NSLayoutConstraint.activate(workspaceConstraints)
    } else {
      if webView.superview !== view { webView.removeFromSuperview(); view.insertSubview(webView, at: 0) }
      NSLayoutConstraint.activate(webHorizontal)
      // Conversations: the web header is its own translucent blur, so the page starts at the very top, under the status bar and transparent bar.
      webTopEdge.isActive = !barVisible || transparentBar
      webTopSafe.isActive = barVisible && !transparentBar
      // During a call the web view runs to the view's bottom, behind the translucent call footer; the page keeps its last message clear of the
      // footer through the scroll view's bottom content inset (see `updateCallFooterInset`).
      // The composer floats over the web view too (transparent wrapper, glass card), so the page runs to the bottom edge in every case.
      webBottomEdge.isActive = true
      webBottomComposer.isActive = false
      webBottomCall.isActive = false
    }
    updateCallFooterInset()
    webView.scrollView.isScrollEnabled = !dashboardVisible
    dashboard.isHidden = !dashboardVisible
    composer.isHidden = !composerVisible
    callControls.isHidden = !callControlsVisible
  }

  /// Last footer height reported to the page as `--native-footer-inset` (readable for tests).
  private(set) var lastFooterInset: CGFloat = -1
  private var loadingObservation: NSKeyValueObservation?
  /// During a call the web view runs behind the translucent call footer, so the page needs to know how much of its bottom the footer covers.
  /// There is no native-to-CSS channel for this (the composer simply shrinks the web view), so the height goes to the page as `--native-footer-inset`
  /// on <html> (consumed by `html[data-native-footer] .companion` in mobile.css). 0 / attribute removed when the footer is not covering the page.
  private func updateCallFooterInset() {
    guard lifted == nil, webView.superview === view else { return }
    var h: CGFloat = 0
    if callControlsVisible, view.bounds.width > 0 {
      let fit = callControls.systemLayoutSizeFitting(CGSize(width: CompanionLayout.footerWidth(viewWidth: view.bounds.width, safe: view.safeAreaInsets), height: UIView.layoutFittingCompressedSize.height), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height
      h = ceil(fit)
      // The footer ends at the view's bottom, so the home-indicator inset the fit has not yet seen (the footer's own safe area lags a layout pass) is covered
      // footer too.
      h += ceil(max(0, view.safeAreaInsets.bottom - callControls.safeAreaInsets.bottom))
    } else if composerVisible, !composer.isHidden, view.bounds.width > 0 {
      // The composer floats over the web view: the covered height runs from the top of its visible content (the card, or the chips row inside it, 8pt
      // below the composer's top edge, minus 8pt of breathing room) to the web view's bottom. The keyboard's own height is NOT included (the page viewport already excludes it).
      // The page's own viewport already ends at the keyboard's top (WKWebView shrinks the visual viewport, so `--companion-viewport-height` loses the keyboard
      // height); counting the keyboard again here pushed the whole transcript out of sight (measured: viewport 484pt, inset 430pt). Clip to the keyboard's top.
      let visibleBottom = min(webView.frame.maxY, view.keyboardLayoutGuide.layoutFrame.minY)
      h = max(0, ceil(visibleBottom - composer.frame.minY))
    }
    guard h != lastFooterInset else { return }
    lastFooterInset = h
    // The native composer / call footer animates (UIView spring, ~0.3s) while its frame is already final inside the animation block, so the page would jump
    // to the end padding instantly. `inheritedAnimationDuration` is the duration of the animation block this layout pass runs in (0 outside one): the page
    // gets it as --native-footer-ms and eases its padding / compose-area offset over the same time (rules injected once in `sendFooterInset`).
    let ms = Motion.reduced ? 0 : Int((UIView.inheritedAnimationDuration * 1000).rounded())
    footerSendMs = max(footerSendMs, ms)
    footerSendWork?.cancel()
    // Several layout passes can run inside one animation block (measured keyboard show: 0 -> 102 -> 180 -> 102 in the same millisecond): send once per runloop turn,
    // with the value the turn ends on. Outside an animation (a finger-driven sheet drag re-lays the shell out every frame and the inset flaps, e.g.
    // 102 -> 98 -> 102 -> 0 -> 102 within 40ms, each a JS call and a WebKit relayout mid-drag) wait for the layout to settle, and send nothing if it ends where it started.
    let work = DispatchWorkItem { [weak self] in
      guard let self else { return }
      let animMs = self.footerSendMs
      self.footerSendMs = 0
      self.sendFooterInset(ms: animMs)
    }
    footerSendWork = work
    if ms > 0 { DispatchQueue.main.async(execute: work) }
    else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.06, execute: work) }
  }

  private var footerSendMs = 0
  private var footerSendWork: DispatchWorkItem?
  /// The inset the page currently has (nil = nothing sent since the page loaded).
  private var footerInsetSent: CGFloat?
  private func sendFooterInset(ms: Int) {
    let h = lastFooterInset
    guard footerInsetSent != h else { return }
    footerInsetSent = h
    let value = h > 0
      ? "r.style.setProperty('--native-footer-inset','\(Int(h))px');r.setAttribute('data-native-footer','1')"
      : "r.style.removeProperty('--native-footer-inset');r.removeAttribute('data-native-footer')"
    let css = "html .companion-body [data-slot=\"scroll-area-viewport\"] > div{transition:padding-bottom var(--native-footer-ms,0ms) cubic-bezier(.25,.9,.3,1)}"
      + "html .companion > .companion-compose-area{transition:bottom var(--native-footer-ms,0ms) cubic-bezier(.25,.9,.3,1)}"
    let js = "(function(){var d=document,r=d.documentElement;if(!d.getElementById('freddai-footer-motion')){var s=d.createElement('style');s.id='freddai-footer-motion';s.textContent='\(css.replacingOccurrences(of: "'", with: "\\'"))';d.head.appendChild(s)}"
      + "r.style.setProperty('--native-footer-ms','\(ms)ms');\(value)})()"
    NavLog.note("footerInset send h=\(Int(h)) animMs=\(ms)")
    sendFooterJS(js)
  }

  private var footerJSInFlight = false
  private var footerJSPending: String?
  /// One evaluateJavaScript at a time: while one is in flight only the newest value is kept (an interactive keyboard drag changes the inset every frame).
  private func sendFooterJS(_ js: String) {
    if footerJSInFlight { footerJSPending = js; return }
    footerJSInFlight = true
    webView.evaluateJavaScript(js) { [weak self] _, error in
      if let error { NSLog("[shell] footer inset js failed: \(error)") }
      guard let self else { return }
      self.footerJSInFlight = false
      if let next = self.footerJSPending { self.footerJSPending = nil; self.sendFooterJS(next) }
    }
  }

  /// Conversations use a fully transparent bar (buttons float over the web header's blur) and hide the native title (the web pill shows it).
  private func applyBarStyle() {
    let bar = UINavigationBarAppearance()
    if transparentBar { bar.configureWithTransparentBackground(); bar.shadowColor = .clear } else { bar.configureWithDefaultBackground() }
    navigationItem.standardAppearance = bar
    navigationItem.scrollEdgeAppearance = bar
    navigationItem.compactAppearance = bar
    navigationItem.compactScrollEdgeAppearance = bar
    if #available(iOS 26.0, *) {
      // Scroll-edge material is independent of the navigation bar appearance.
      dashboard.topEdgeEffect.isHidden = true
      webView.scrollView.topEdgeEffect.isHidden = isHome
    }
    let wanted: UIView? = isHome ? homeTitleView : titleContainer
    if navigationItem.titleView !== wanted { navigationItem.titleView = wanted }
    wanted?.isHidden = floatingHeader
    syncPageControl()
  }

  /// Native call meter level for the in-place call controls' waveform.
  func setCallLevel(_ level: CGFloat) { if callControlsVisible { callControls.setLevel(level) }; if callBarVisible { callPillBar.pill.setLevel(level) } }

  func apply(mode newMode: ShellMode, title: String?, placeholder: String?, back: Bool = false, threadSheet: Bool = false, call newCall: CallState = .none, composerHidden newComposerHidden: Bool = false) {
    let hadCallControls = callControlsVisible
    let hadCallActive = call.active
    let hadHomeCommander = homeCommander
    let hadHome = isHome
    var modeChanged = mode != newMode || composerHidden != newComposerHidden
    composerHidden = newComposerHidden
    if newMode != .dashboard { dashboard.cancelRecording() }
    inThreadSheet = threadSheet && (newMode == .conversation || newMode == .commander)
    lastThreadSheetArg = threadSheet
    backFlag = back
    mode = newMode
    call = newCall
    CallLockScreen.shared.sync(call: newCall)
    NavLog.note("shell.callState active=\(newCall.active) inline=\(newCall.inline) phase=\(newCall.phase) mode=\(newMode) threadSheet=\(threadSheet) pillSuppressed=\(callPillBar.pill.contentSuppressed) unavailable=\(newCall.unavailableReason != nil)")
    let callFlipped = hadCallActive != newCall.active
    if callFlipped { callTransition.willChange(toActive: newCall.active) }
    callPillBar.pill.apply(newCall)
    syncCallPhoneItem()
    setCallBarVisible(callBarWanted, animated: true)
    callControls.apply(newCall)
    #if DEBUG
    syncFixtureCallLevels()
    #endif
    if let title = title { if titleLabel.text != title { Motion.crossfade(titleLabel) { self.titleLabel.text = title } }; navigationItem.title = title; refreshAccessibility() }
    // New threads can begin a call before the first spoken message creates the thread.
    updateRightItems()
    updateLeftItems(threadSheet: threadSheet)
    if isHome {
      if homeCommander { commanderRequestToken += 1 }
      if !launchRestorePending { UserDefaults.standard.set(homeCommander ? 0 : 1, forKey: Self.homeTabKey) }
    }
    if newMode == .dashboard { tryLaunchRestore() } else if newMode != .other { launchRestorePending = false }
    evaluateLaunchCover()
    #if DEBUG
    // Simulator automation (no tap tool available): `-dashboard-select-segment N` drives the real segmented control through its valueChanged action once.
    if newMode == .dashboard, !debugSegmentDone, let at = ProcessInfo.processInfo.arguments.firstIndex(of: "-dashboard-select-segment"),
       at + 1 < ProcessInfo.processInfo.arguments.count, let n = Int(ProcessInfo.processInfo.arguments[at + 1]) {
      debugSegmentDone = true
      launchRestorePending = false
      DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in
        guard let self = self else { return }
        NSLog("[dashboard] debug segment select \(n) (was \(self.pageControl.selectedSegmentIndex))")
        self.pageControl.selectedSegmentIndex = n
        self.pageControl.sendActions(for: .valueChanged)
      }
    }
    #endif
    if let placeholder = placeholder { composer.placeholder = placeholder }
    if hadHomeCommander != homeCommander { modeChanged = true }
    if modeChanged || hadCallControls != callControlsVisible || navigationItem.titleView !== (isHome ? homeTitleView : titleContainer) {
      // Dashboard <-> Master Chief: one short native crossfade instead of a hard cut (the web side does not animate this switch).
      let homeCover = hadHome && isHome && lifted == nil && dashboardVisible != !dashboard.isHidden ? beginHomeSwitchCover() : nil
      applyBarStyle()
      updateLayout()
      navigationController?.setNavigationBarHidden(navBarHidden, animated: false)
      if !composerVisible { composer.cancelRecording(); _ = composer.resignFirstResponder() }
      view.layoutIfNeeded()
      if let homeCover { runHomeSwitchCover(homeCover, towardChief: homeCommander) }
    }
    updateSplit()
    if callFlipped { callTransition.didChange() }
  }

  var composerDraft: ComposerView.Draft { composer.draft }
  func restoreComposerDraft(_ draft: ComposerView.Draft?) { composer.restoreDraft(draft) }

  func setComposerText(_ text: String, files: [AttachedFile]?) { composer.setText(text, files: files) }
  func appendComposerText(_ text: String, submit: Bool = false) { composer.appendText(text, submit: submit) }
  func setVoice(enabled: Bool, state: String?) { composer.setVoice(enabled: enabled, state: state); dashboard.setVoice(enabled); paneDashboard.setVoice(enabled) }
  func setDashboard(_ model: DashboardModel) {
    if model.expanded == true { dashboard.cancelRecording(); paneDashboard.cancelRecording() }
    dashboard.apply(model)
    paneDashboard.apply(model)
    DispatchQueue.main.async { [weak self] in self?.layoutSplitChrome() }
    dashboardHasCommander = model.commander != nil
    dashboardModelReceived = true
    tryLaunchRestore()
    evaluateLaunchCover()
    if officeExpanded != (model.expanded ?? false) { officeExpanded = model.expanded ?? false; updateLayout() }
  }

  // MARK: Web overlay (webview lifted above every native presentation)

  /// How the web view was installed, so it can go back exactly as it was.
  private struct LiftedWeb {
    let superview: UIView?
    let index: Int
    let isOpaque: Bool
    let backgroundColor: UIColor?
    let scrollBackground: UIColor?
    let underPageBackground: UIColor?
    let contentInset: UIEdgeInsets
    let indicatorInsets: UIEdgeInsets
    let adjustment: UIScrollView.ContentInsetAdjustmentBehavior
    let scrollEnabled: Bool
  }
  private var lifted: LiftedWeb?
  private var liftConstraints: [NSLayoutConstraint] = []
  var isWebLifted: Bool { lifted != nil }

  /// Native chrome offsets reach the web view only through the Auto Layout constraints in `updateLayout` (nav bar / composer / dashboard
  /// workspace) plus the scroll view's contentInsetAdjustmentBehavior. There are no injected CSS variables for them. While lifted the
  /// constraints are deactivated and the web view is pinned to the overlay edges with zero insets, so it is a plain full-screen view.
  func liftWebView(into host: UIView) -> Bool {
    guard lifted == nil else { return false }
    loadViewIfNeeded()
    let scroll = webView.scrollView
    let sv = webView.superview
    lifted = LiftedWeb(superview: sv, index: sv?.subviews.firstIndex(of: webView) ?? 0, isOpaque: webView.isOpaque, backgroundColor: webView.backgroundColor,
                       scrollBackground: scroll.backgroundColor, underPageBackground: webView.underPageBackgroundColor, contentInset: scroll.contentInset,
                       indicatorInsets: scroll.verticalScrollIndicatorInsets, adjustment: scroll.contentInsetAdjustmentBehavior, scrollEnabled: scroll.isScrollEnabled)
    NSLayoutConstraint.deactivate([webTopEdge, webTopSafe, webBottomEdge, webBottomComposer] + webHorizontal + workspaceConstraints)
    webView.removeFromSuperview()
    webView.isOpaque = false
    webView.backgroundColor = .clear
    scroll.backgroundColor = .clear
    webView.underPageBackgroundColor = .clear
    scroll.contentInsetAdjustmentBehavior = .never
    scroll.contentInset = .zero
    scroll.verticalScrollIndicatorInsets = .zero
    scroll.isScrollEnabled = true
    webView.translatesAutoresizingMaskIntoConstraints = false
    host.addSubview(webView)
    // Pinned to the overlay's edges, not its safe area: the web layer applies env(safe-area-inset-*) itself.
    liftConstraints = [webView.leadingAnchor.constraint(equalTo: host.leadingAnchor), webView.trailingAnchor.constraint(equalTo: host.trailingAnchor),
                       webView.topAnchor.constraint(equalTo: host.topAnchor), webView.bottomAnchor.constraint(equalTo: host.bottomAnchor)]
    NSLayoutConstraint.activate(liftConstraints)
    updateSplit()  // the lifted page is a plain full-screen view: no pane
    return true
  }

  func restoreLiftedWebView() {
    guard let saved = lifted else { return }
    lifted = nil
    NSLayoutConstraint.deactivate(liftConstraints)
    liftConstraints = []
    webView.removeFromSuperview()
    webView.isOpaque = saved.isOpaque
    webView.backgroundColor = saved.backgroundColor
    webView.scrollView.backgroundColor = saved.scrollBackground
    webView.underPageBackgroundColor = saved.underPageBackground
    let scroll = webView.scrollView
    scroll.contentInsetAdjustmentBehavior = saved.adjustment
    scroll.contentInset = saved.contentInset
    scroll.verticalScrollIndicatorInsets = saved.indicatorInsets
    scroll.isScrollEnabled = saved.scrollEnabled
    if let sv = saved.superview { sv.insertSubview(webView, at: min(saved.index, sv.subviews.count)) }
    updateLayout()  // reattaches (if the mode changed meanwhile) and activates the normal constraints
    updateSplit()
    view.layoutIfNeeded()
  }

  /// Native action sheet used by the web pills (project, coding agent, model, effort, permissions).
  /// Presented from the top-most controller so it stacks over the thread sheet or the web overlay. A picker that is already
  /// open is resolved with nil and replaced.
  func presentPicker(title: String, options: [PickerOption], selected: String?, completion: @escaping (String?) -> Void) {
    if let old = activePicker {
      NavLog.note("picker.replace resolving the previous picker with nil")
      activePicker = nil
      finishPicker(nil)
      if old.presentingViewController != nil {
        old.dismiss(animated: false) { [weak self] in self?.presentPicker(title: title, options: options, selected: selected, completion: completion) }
        return
      }
    }
    guard let top = topPresenter() else {
      NavLog.diag("picker.failed reason=no-presenter title=\(title)")
      completion(nil)
      return
    }
    pickerCompletion = completion
    let holder = WeakNavigation()
    let picker = SettingsPickerController(title: title, options: options, selected: selected) { [weak self] id in
      guard let navigation = holder.value else { self?.finishPicker(id); return }
      navigation.dismiss(animated: true) { self?.finishPicker(id) }
    }
    let navigation = UINavigationController(rootViewController: picker)
    holder.value = navigation
    navigation.modalPresentationStyle = .pageSheet
    if let sheet = navigation.sheetPresentationController { sheet.detents = [.medium(), .large()]; sheet.prefersGrabberVisible = true }
    navigation.presentationController?.delegate = self
    activePicker = navigation
    top.present(navigation, animated: true)
  }

  /// Resolves a pending picker request with nil (used when its presentation is torn down programmatically).
  func cancelPickerIfAny() {
    guard pickerCompletion != nil else { return }
    activePicker = nil
    finishPicker(nil)
  }

  private func finishPicker(_ id: String?) {
    let completion = pickerCompletion
    pickerCompletion = nil
    completion?(id)
  }

  // iPad popovers hide the Cancel action and dismiss when tapped outside. Resolve the JS request too.
  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) { finishPicker(nil) }
  func popoverPresentationControllerDidDismissPopover(_ popoverPresentationController: UIPopoverPresentationController) { finishPicker(nil) }
}


private final class WeakNavigation { weak var value: UINavigationController? }

/// Transparent navigation bar that only captures touches on its buttons, so the web header (its avatar in the commander chat overlaps the bar row) stays tappable.
final class PassthroughNavigationBar: UINavigationBar {
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard let hit = super.hitTest(point, with: event) else { return nil }
    var view: UIView? = hit
    while let current = view, current !== self {
      // The (hidden) title control spans the bar centre and would swallow taps meant for the web header (the commander avatar).
      if String(describing: type(of: current)).contains("Title") { return nil }
      if current is UIControl || current.interactions.contains(where: { $0 is UIContextMenuInteraction }) { return hit }
      view = current.superview
    }
    return nil
  }
}

/// Grouped, scrollable list for project, workspace and permission choices. Agents and models are chosen in the web layer's `ComposerAgentPicker`.
private final class SettingsPickerController: UITableViewController {
  private let options: [PickerOption]
  private let selected: String?
  private let completion: (String?) -> Void
  private var groups: [String] { var result: [String] = []; for option in options { let group = option.group ?? ""; if !result.contains(group) { result.append(group) } }; return result }
  init(title: String, options: [PickerOption], selected: String?, completion: @escaping (String?) -> Void) {
    self.options = options; self.selected = selected; self.completion = completion
    super.init(style: .insetGrouped); self.title = title
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
  override func viewDidLoad() {
    super.viewDidLoad()
    navigationItem.rightBarButtonItem = UIBarButtonItem(barButtonSystemItem: .cancel, target: self, action: #selector(cancel))
    tableView.rowHeight = UITableView.automaticDimension; tableView.estimatedRowHeight = 60
  }
  @objc private func cancel() { completion(nil) }
  private func rows(_ section: Int) -> [PickerOption] { options.filter { ($0.group ?? "") == groups[section] } }
  override func numberOfSections(in tableView: UITableView) -> Int { groups.count }
  override func tableView(_ tableView: UITableView, numberOfRowsInSection section: Int) -> Int { rows(section).count }
  override func tableView(_ tableView: UITableView, titleForHeaderInSection section: Int) -> String? { groups[section].isEmpty ? nil : groups[section] }
  override func tableView(_ tableView: UITableView, cellForRowAt indexPath: IndexPath) -> UITableViewCell {
    let option = rows(indexPath.section)[indexPath.row]
    let cell = UITableViewCell(style: .subtitle, reuseIdentifier: nil)
    cell.textLabel?.text = option.label; cell.textLabel?.numberOfLines = 0
    cell.textLabel?.font = .preferredFont(forTextStyle: .body); cell.textLabel?.adjustsFontForContentSizeCategory = true
    cell.detailTextLabel?.text = option.detail; cell.detailTextLabel?.numberOfLines = 0
    cell.accessoryType = option.id == selected ? .checkmark : .none
    if option.id == selected { cell.accessibilityTraits.insert(.selected) }
    cell.isUserInteractionEnabled = !(option.disabled ?? false); cell.contentView.alpha = option.disabled == true ? 0.4 : (option.exhausted == true ? 0.45 : 1)
    cell.accessibilityLabel = option.exhausted == true ? [option.label, option.detail, "usage limit reached"].compactMap { $0 }.joined(separator: ", ") : nil
    if let hex = option.color, let value = UInt32(hex.replacingOccurrences(of: "#", with: ""), radix: 16) {
      cell.imageView?.image = UIImage(systemName: "circle.fill")
      cell.imageView?.tintColor = UIColor(red: CGFloat((value >> 16) & 255) / 255, green: CGFloat((value >> 8) & 255) / 255, blue: CGFloat(value & 255) / 255, alpha: 1)
    }
    return cell
  }
  override func tableView(_ tableView: UITableView, didSelectRowAt indexPath: IndexPath) {
    completion(rows(indexPath.section)[indexPath.row].id)
  }
}


extension UIColor {
  /// Start-call green, shared with desktop/web (#15803d base, #14532d pressed, #166534 pointer hover). White on base is 5.0:1; same in light and dark.
  static let callStartBase = UIColor(red: 0x15 / 255.0, green: 0x80 / 255.0, blue: 0x3d / 255.0, alpha: 1)
  static let callStartPressed = UIColor(red: 0x14 / 255.0, green: 0x53 / 255.0, blue: 0x2d / 255.0, alpha: 1)
  static let callStartHover = UIColor(red: 0x16 / 255.0, green: 0x65 / 255.0, blue: 0x34 / 255.0, alpha: 1)
}

/// The header "Start call" control: a green filled capsule with a white phone glyph. When calling is unavailable it looks disabled (grey fill) but stays
/// tappable so the web layer can show its loud error. Hit target is at least 44x44.
final class StartCallButton: UIButton {
  var looksUnavailable = false { didSet { if oldValue != looksUnavailable { setNeedsUpdateConfiguration() } } }
  private var pointerHovering = false { didSet { if oldValue != pointerHovering { setNeedsUpdateConfiguration() } } }

  override init(frame: CGRect) {
    super.init(frame: frame)
    accessibilityLabel = "Start call"
    accessibilityIdentifier = "call-phone"
    accessibilityTraits = .button
    if #available(iOS 26.0, *) { configuration = .prominentGlass() } else { configuration = .filled() }
    configurationUpdateHandler = { [weak self] button in
      guard let self = self else { return }
      var config = button.configuration ?? .filled()
      config.cornerStyle = .capsule
      config.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: self.side < 40 ? 12 : 15, weight: .semibold)
      config.contentInsets = .zero
      if self.looksUnavailable {
        config.baseBackgroundColor = .tertiarySystemFill
        config.baseForegroundColor = .tertiaryLabel
      } else {
        config.baseBackgroundColor = button.isHighlighted ? .callStartPressed : (self.pointerHovering ? .callStartHover : .callStartBase)
        config.baseForegroundColor = .white
      }
      // The nav bar re-tints template glyphs (it rendered black), so the glyph is pre-coloured and never re-tinted.
      config.image = UIImage(systemName: "phone.fill")?.withTintColor(config.baseForegroundColor ?? .white, renderingMode: .alwaysOriginal)
      button.configuration = config
    }
    addInteraction(UIPointerInteraction(delegate: self))
    translatesAutoresizingMaskIntoConstraints = false
    sideConstraints = [widthAnchor.constraint(equalToConstant: side), heightAnchor.constraint(equalToConstant: side)]
    NSLayoutConstraint.activate(sideConstraints)
  }
  /// 44 pt by default (header and icon rail); a smaller side keeps a 44 pt touch area (`point(inside:)`).
  var side: CGFloat = 44 { didSet { sideConstraints.forEach { $0.constant = side }; setNeedsUpdateConfiguration() } }
  private var sideConstraints: [NSLayoutConstraint] = []
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    bounds.insetBy(dx: min(0, (bounds.width - 44) / 2), dy: min(0, (bounds.height - 44) / 2)).contains(point)
  }
}

extension StartCallButton: UIPointerInteractionDelegate {
  func pointerInteraction(_ interaction: UIPointerInteraction, styleFor region: UIPointerRegion) -> UIPointerStyle? {
    pointerHovering = true
    return UIPointerStyle(effect: .lift(UITargetedPreview(view: self)))
  }
  func pointerInteraction(_ interaction: UIPointerInteraction, willExit region: UIPointerRegion, animator: UIPointerInteractionAnimating) {
    pointerHovering = false
  }
}


/// The handle on the boundary between the conversation and the workspace pane. Only its 24 pt strip takes touches; dragging it resizes the panes.
final class SplitDividerView: UIView {
  static let hitWidth: CGFloat = 24
  var onPan: ((UIPanGestureRecognizer) -> Void)?
  private let grabber = UIView()

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    accessibilityIdentifier = "split-divider"
    isAccessibilityElement = true
    accessibilityLabel = "Split view divider"
    accessibilityHint = "Drag to resize the conversation and the workspace"
    accessibilityTraits = .adjustable
    grabber.backgroundColor = UIColor.label.withAlphaComponent(0.28)
    grabber.layer.cornerRadius = 2.5
    grabber.isUserInteractionEnabled = false
    addSubview(grabber)
    addGestureRecognizer(UIPanGestureRecognizer(target: self, action: #selector(panned(_:))))
    if #available(iOS 13.4, *) { addInteraction(UIPointerInteraction(delegate: nil)) }
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func layoutSubviews() {
    super.layoutSubviews()
    grabber.frame = CGRect(x: bounds.midX - 2.5, y: bounds.midY - 22, width: 5, height: 44)
  }
  @objc private func panned(_ pan: UIPanGestureRecognizer) {
    Motion.animate { self.grabber.backgroundColor = UIColor.label.withAlphaComponent(pan.state == .began || pan.state == .changed ? 0.6 : 0.28) }
    onPan?(pan)
  }
}
