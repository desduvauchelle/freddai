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

struct PickerOption: Decodable {
  let id: String
  let label: String
  var detail: String?
  var disabled: Bool?
  var exhausted: Bool?
  var color: String?
  var group: String?
  var children: [PickerOption]?
}

/// Per-thread header metadata pushed from JS (`set_thread_meta`).
struct ThreadMeta: Decodable {
  var agent: String?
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
}

/// Title view that claims the available bar width so its content can left-align and truncate.
final class NavTitleView: UIView {
  override var intrinsicContentSize: CGSize { CGSize(width: 10_000, height: 40) }
}

final class ShellViewController: UIViewController, UITextViewDelegate, UIPopoverPresentationControllerDelegate {
  private let webView: WKWebView
  private let composer = ComposerView()
  private let callControls = CallControlsView()
  private let dashboard = DashboardView()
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
  /// (a dashboard call is not inline). On any other screen the header indicator shows instead, so the user can get back to the call.
  private var callControlsVisible: Bool { call.active && (call.inline ? threadMode : dashboardVisible) }
  private var composerVisible: Bool { !composerHidden && threadMode && !callControlsVisible }
  private var barVisible: Bool { mode != .other && mode != .board }
  var onBack: (() -> Void)?
  private var menuItem: UIBarButtonItem?
  private var backItem: UIBarButtonItem?
  private var floatingHeader: Bool { mode == .conversation || mode == .commander }

  private var webTopSafe: NSLayoutConstraint!
  private var webTopEdge: NSLayoutConstraint!
  private var webBottomComposer: NSLayoutConstraint!
  private var webBottomEdge: NSLayoutConstraint!
  private var webBottomCall: NSLayoutConstraint!
  private var dashboardBottomEdge: NSLayoutConstraint!
  private var dashboardBottomCall: NSLayoutConstraint!

  var onSend: ((String, [AttachedFile], Bool) -> Void)?
  var onVoiceRecorded: ((String, Int, String, [AttachedFile]) -> Void)?
  var onVoiceError: ((String) -> Void)?
  var onMenu: (() -> Void)?
  var onConnectionTap: (() -> Void)?
  var onNewThread: (() -> Void)?
  var onThreadAction: ((String) -> Void)?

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
  private var lastLayoutLog = ""
  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    let line = "bounds=\(view.bounds) safe=\(view.safeAreaInsets) kbGuide=\(view.keyboardLayoutGuide.layoutFrame) composer=\(composer.frame) web=\(webView.frame) mode=\(mode) inWindow=\(view.window != nil)"
    if line != lastLayoutLog { lastLayoutLog = line; DebugLog.shell("[layout] " + line) }
  }
  #endif
  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = ComposerView.threadBackground

    webView.removeFromSuperview()
    webView.translatesAutoresizingMaskIntoConstraints = false
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    view.addSubview(webView)

    composer.translatesAutoresizingMaskIntoConstraints = false
    composer.isHidden = true
    composer.presenter = self
    composer.presenterProvider = { [weak self] in self?.topPresenter() }
    composer.onSetting = { [weak self] action in self?.onThreadAction?(action) }
    composer.onSend = { [weak self] text, files, steer in self?.onSend?(text, files, steer) }
    composer.onVoiceRecorded = { [weak self] path, ms, text, files in self?.onVoiceRecorded?(path, ms, text, files) }
    composer.onVoiceError = { [weak self] message in self?.onVoiceError?(message) }
    view.addSubview(composer)
    callControls.translatesAutoresizingMaskIntoConstraints = false
    callControls.isHidden = true
    callControls.onAction = { [weak self] action in self?.onThreadAction?(action) }
    view.addSubview(callControls)
    dashboard.translatesAutoresizingMaskIntoConstraints = false
    dashboard.isHidden = true
    dashboard.onAction = { [weak self] action in self?.onDashboardAction?(action) }
    dashboard.onError = { [weak self] message in self?.onVoiceError?(message) }
    view.addSubview(dashboard)
    NSLayoutConstraint.activate([
      dashboard.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      dashboard.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      dashboard.topAnchor.constraint(equalTo: view.topAnchor),
    ])
    // Extend under the home indicator (the scroll view insets its content by the bottom safe area), unless the call controls take the composer's place.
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

    NSLayoutConstraint.activate([
      composer.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      composer.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      composer.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      callControls.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      callControls.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      callControls.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ])
    // The field sits above the keyboard (or the home indicator when it is hidden);
    // the thread background extends to the screen edge behind them.
    composer.bindKeyboard(to: view.keyboardLayoutGuide)
    updateLayout()

    let bar = UINavigationBarAppearance()
    bar.configureWithDefaultBackground()
    navigationItem.standardAppearance = bar
    navigationItem.scrollEdgeAppearance = bar
    navigationItem.largeTitleDisplayMode = .never
    navigationItem.titleView = makeTitleView()
    newItem.image = UIImage(systemName: "square.and.pencil")
    newItem.style = .plain
    newItem.target = self
    newItem.action = #selector(newThreadTapped)
    newItem.accessibilityLabel = "New thread"
    actionsItem.image = UIImage(systemName: "ellipsis.circle")
    actionsItem.style = .plain
    actionsItem.accessibilityLabel = "Thread actions"
    rebuildActions()
    navigationItem.rightBarButtonItems = [actionsItem, callPhoneItem, newItem]
    let menu = UIBarButtonItem(image: UIImage(systemName: "line.3.horizontal"), style: .plain, target: self, action: #selector(menuTapped))
    menu.accessibilityLabel = "Threads"
    menu.accessibilityHint = "Opens the thread list"
    menuItem = menu
    let back = UIBarButtonItem(image: UIImage(systemName: "chevron.left"), style: .plain, target: self, action: #selector(backTapped))
    back.title = "Back"
    back.accessibilityLabel = "Back"
    backItem = back
    navigationItem.leftBarButtonItem = menu
    webView.allowsBackForwardNavigationGestures = false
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

  private lazy var callPhoneItem: UIBarButtonItem = {
    let item = UIBarButtonItem(image: UIImage(systemName: "phone"), style: .plain, target: self, action: #selector(callTapped))
    item.accessibilityLabel = "Start call"
    return item
  }()
  private lazy var callIndicator: CallIndicatorView = {
    let v = CallIndicatorView()
    v.onMute = { [weak self] in self?.onThreadAction?("mute") }
    v.onHangup = { [weak self] in self?.onThreadAction?("hangup") }
    return v
  }()
  private lazy var callGroupItem = UIBarButtonItem(customView: callIndicator)
  private var showsThreadClose = false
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
  }
  private var showsThreadExpand: Bool { showsThreadClose && UIDevice.current.userInterfaceIdiom == .pad }
  private var call = CallState.none
  /// Phone button when idle; compact indicator group while a call is active.
  private var callItem: UIBarButtonItem {
    // The header indicator shows only while the call's controls are on another screen; otherwise the phone stays but cannot start a second call.
    callPhoneItem.isEnabled = !call.active
    return call.active && !callControlsVisible ? callGroupItem : callPhoneItem
  }

  private func rightItems(for mode: ShellMode) -> [UIBarButtonItem] {
    switch mode {
    case .conversation, .commander: return [actionsItem, callItem]
    case .new, .dashboard: return [callItem, searchItem]
    default: return []
    }
  }

  /// Only reassigns when the set of items changes, so repeated set_mode calls leave the bar alone.
  private func updateRightItems() {
    callIndicator.compact = conversation && view.bounds.width < 430
    let items = (showsThreadClose ? [closeThreadItem] : []) + (showsThreadExpand ? [expandThreadItem] : []) + rightItems(for: mode)
    let current = navigationItem.rightBarButtonItems ?? []
    if current.count != items.count || !zip(current, items).allSatisfy({ $0 === $1 }) { navigationItem.rightBarButtonItems = items }
  }
  @objc private func callTapped() { onThreadAction?("call") }

  @objc private func menuTapped() { onMenu?() }
  @objc private func backTapped() { onBack?() }
  @objc private func connectionTapped() { onConnectionTap?() }
  @objc private func newThreadTapped() { onNewThread?() }

  func setThreadListPresentation(sidebar: Bool, open: Bool) {
    menuItem?.image = UIImage(systemName: sidebar ? "sidebar.left" : "line.3.horizontal")
    menuItem?.accessibilityHint = open ? "Hides the thread list" : "Opens the thread list"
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
  func setConnection(state: String, message: String?) {
    connectionState = state
    connectionMessage = message
    let tint: UIColor = state == "ok" ? .systemGreen : state == "down" ? .systemRed : .systemGray
    if connectionGlyph.tintColor != tint { Motion.crossfade(connectionGlyph) { self.connectionGlyph.tintColor = tint } }
    refreshAccessibility()
  }

  func setThreadMeta(_ new: ThreadMeta) {
    meta = new
    composer.setSettings(agent: new.agent, model: new.model, access: new.access, disabled: new.controlsDisabled ?? false)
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
    if subtitleLabel.attributedText?.string != text.string || subtitleLabel.attributedText != text { Motion.crossfade(subtitleLabel) { self.subtitleLabel.attributedText = text } }
    refreshAccessibility()
  }

  private func refreshAccessibility() {
    guard let container = navigationItem.titleView else { return }
    let state = connectionState == "ok" ? "Mac connected" : connectionState == "down" ? (connectionMessage ?? "Mac disconnected") : "Connecting to Mac"
    container.accessibilityLabel = [titleLabel.text, subtitleLabel.attributedText?.string, state].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
  }

  private func rebuildActions() {
    var items: [UIMenuElement] = []
    let send: (String) -> UIActionHandler = { action in { [weak self] _ in self?.onThreadAction?(action) } }
    items.append(UIAction(title: "Search", image: UIImage(systemName: "magnifyingglass"), handler: send("search")))
    items.append(UIAction(title: "New thread", image: UIImage(systemName: "square.and.pencil")) { [weak self] _ in self?.newThreadTapped() })
    if meta.stopping {
      items.append(UIAction(title: "Stopping…", image: UIImage(systemName: "stop.circle"), attributes: [.disabled], handler: { _ in }))
    } else if meta.canStop { items.append(UIAction(title: "Stop", image: UIImage(systemName: "stop.circle"), handler: send("stop"))) }
    if meta.canReview { items.append(UIAction(title: "Review decision…", image: UIImage(systemName: "checkmark.shield"), handler: send("review"))) }
    if meta.canClearStatus == true { items.append(UIAction(title: "Clear status", image: UIImage(systemName: "checkmark"), handler: send("clear_status"))) }
    if meta.canPin == true {
      items.append(UIAction(title: meta.pinned == true ? "Unpin thread" : "Pin thread", image: meta.pinned == true ? UIImage(systemName: "pin.fill")?.withTintColor(.systemYellow, renderingMode: .alwaysOriginal) : UIImage(systemName: "pin"), handler: send(meta.pinned == true ? "unpin" : "pin")))
    }
    items.append(UIAction(title: "Archive", image: UIImage(systemName: "archivebox"), attributes: meta.canArchive ? [] : [.disabled], handler: send("archive")))
    let delete = UIAction(title: "Delete…", image: UIImage(systemName: "trash"), attributes: meta.canDelete ? [.destructive] : [.destructive, .disabled]) { [weak self] _ in self?.confirmDelete() }
    items.append(UIMenu(options: .displayInline, children: [delete]))
    actionsItem.menu = UIMenu(children: items)
  }

  private func confirmDelete() {
    let alert = UIAlertController(title: "Delete thread?", message: "Move “\(titleLabel.text ?? "this thread")” to Deleted on your Mac. Deleting an active thread also stops its work. You can restore it from Deleted on your Mac.", preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "Cancel", style: .cancel))
    alert.addAction(UIAlertAction(title: "Move to Deleted", style: .destructive) { [weak self] _ in self?.onThreadAction?("delete") })
    guard let top = topPresenter() else { NavLog.diag("deleteAlert.failed no presenter"); return }
    top.present(alert, animated: true)
  }

  private func updateLayout() {
    // 'other' mode: the web UI draws under the status bar and handles env(safe-area-inset-*) itself, as before.
    // 'conversation' and 'new': the web content starts below the native navigation bar and above the native composer.
    if lifted != nil {
      // The web view is in the full-screen overlay: leave it alone (restoreLiftedWebView re-runs this). Only the native chrome updates.
      dashboard.isHidden = !dashboardVisible
      composer.isHidden = !composerVisible
      callControls.isHidden = !callControlsVisible
      return
    }
    view.bringSubviewToFront(callControls)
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
      webTopEdge.isActive = !barVisible || floatingHeader
      webTopSafe.isActive = barVisible && !floatingHeader
      webBottomEdge.isActive = !composerVisible && !callControlsVisible
      webBottomComposer.isActive = composerVisible
      webBottomCall.isActive = callControlsVisible
    }
    webView.scrollView.isScrollEnabled = !dashboardVisible
    dashboard.isHidden = !dashboardVisible
    composer.isHidden = !composerVisible
    callControls.isHidden = !callControlsVisible
  }

  /// Conversations use a fully transparent bar (buttons float over the web header's blur) and hide the native title (the web pill shows it).
  private func applyBarStyle() {
    let bar = UINavigationBarAppearance()
    if floatingHeader { bar.configureWithTransparentBackground() } else { bar.configureWithDefaultBackground() }
    navigationItem.standardAppearance = bar
    navigationItem.scrollEdgeAppearance = bar
    navigationItem.titleView?.isHidden = floatingHeader
  }

  /// Native call meter level for the in-place call controls' waveform.
  func setCallLevel(_ level: CGFloat) { if callControlsVisible { callControls.setLevel(level) } else if call.active { callIndicator.setLevel(level) } }

  func apply(mode newMode: ShellMode, title: String?, placeholder: String?, back: Bool = false, threadSheet: Bool = false, call newCall: CallState = .none, composerHidden newComposerHidden: Bool = false) {
    let hadCallControls = callControlsVisible
    let modeChanged = mode != newMode || composerHidden != newComposerHidden
    composerHidden = newComposerHidden
    if newMode != .dashboard { dashboard.cancelRecording() }
    showsThreadClose = threadSheet && (newMode == .conversation || newMode == .commander)
    mode = newMode
    call = newCall
    callIndicator.apply(newCall)
    callControls.apply(newCall)
    if let title = title { if titleLabel.text != title { Motion.crossfade(titleLabel) { self.titleLabel.text = title } }; navigationItem.title = title; refreshAccessibility() }
    // New threads can begin a call before the first spoken message creates the thread.
    updateRightItems()
    let left: UIBarButtonItem? = threadSheet ? nil : back ? backItem : (newMode == .project || newMode == .callReview ? nil : menuItem)
    if navigationItem.leftBarButtonItem !== left { navigationItem.leftBarButtonItem = left }
    if let placeholder = placeholder { composer.placeholder = placeholder }
    if modeChanged || hadCallControls != callControlsVisible {
      applyBarStyle()
      updateLayout()
      navigationController?.setNavigationBarHidden(!barVisible, animated: false)
      if !composerVisible { composer.cancelRecording(); _ = composer.resignFirstResponder() }
      view.layoutIfNeeded()
    }
  }

  func setComposerText(_ text: String, files: [AttachedFile]?) { composer.setText(text, files: files) }
  func appendComposerText(_ text: String, submit: Bool = false) { composer.appendText(text, submit: submit) }
  func setVoice(enabled: Bool, state: String?) { composer.setVoice(enabled: enabled, state: state); dashboard.setVoice(enabled) }
  func setDashboard(_ model: DashboardModel) {
    if model.expanded == true { dashboard.cancelRecording() }
    dashboard.apply(model)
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

/// Grouped, scrollable settings with a second page in the same sheet on every iPhone/iPad.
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
    cell.accessoryType = option.children == nil ? (option.id == selected ? .checkmark : .none) : .disclosureIndicator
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
    let option = rows(indexPath.section)[indexPath.row]
    if let children = option.children {
      let next = SettingsPickerController(title: "Choose difficulty", options: children, selected: nil, completion: completion)
      next.navigationItem.prompt = option.label
      navigationController?.pushViewController(next, animated: true)
    } else { completion(option.id) }
  }
}
