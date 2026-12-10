import SwiftRs
import Tauri
import UIKit
import WebKit
import os.log

/// Navigation diagnostics in every build (release included): sheet presentation/dismissal, modes received from the web layer,
/// dashboard taps. Ids and mode names only. Read with
/// `log stream --level default --predicate 'subsystem == "com.freddai.companion" AND category == "nav"'` (simulator: `xcrun simctl spawn <udid> log stream ...`),
/// or from a device: `sudo log collect --device-udid <udid> --last 10m --output /tmp/phone.logarchive` then `log show /tmp/phone.logarchive --predicate ...`.
/// Receives `window.webkit.messageHandlers.freddaiDiag.postMessage(line)` from the web layer. Independent of the ipc:// channel, so it
/// still works when Tauri IPC is stalled. Lines land in NavLog (persisted file + forwarded batches). Capped at 40 lines/second.
final class FreddaiDiagHandler: NSObject, WKScriptMessageHandler {
  private var windowStart = Date()
  private var count = 0
  private var dropped = 0
  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let body = message.body as? String else { return }
    let now = Date()
    if now.timeIntervalSince(windowStart) >= 1 {
      if dropped > 0 { NavLog.diag("js.dropped n=\(dropped)") }
      windowStart = now; count = 0; dropped = 0
    }
    count += 1
    if count > 40 { dropped += 1; return }
    let line = String(body.replacingOccurrences(of: "\r", with: " ").replacingOccurrences(of: "\n", with: " ").prefix(500))
    NavLog.diag("js " + line)
  }
}

enum NavLog {
  static let log = OSLog(subsystem: "com.freddai.companion", category: "nav")
  private static var seq = 0
  private static let lock = NSLock()
  /// Ring buffer of the last ~500 lines (also appended to `Caches/commander-diag.log`, which survives a kill) and the lines not yet forwarded to the Mac.
  private static var ring: [String] = []
  private static var pending: [String] = []
  private static let ringLimit = 2000
  private static let ioQueue = DispatchQueue(label: "com.freddai.commander-diag.io", qos: .utility)
  private static let forwardQueue = DispatchQueue(label: "com.freddai.commander-diag.forward", qos: .utility)
  private static var fileURL: URL? { FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first?.appendingPathComponent("commander-diag.log") }
  /// Set by the plugin: hands a batch to the web layer, which relays it to the Mac's native.log (`client_log` event `diag`).
  static var forward: (([String]) -> Void)?
  static func note(_ message: String) {
    lock.lock()
    seq += 1
    lastNote = message
    let line = "nav#\(seq) t=\(Int(Date().timeIntervalSince1970 * 1000)) \(message)"
    ring.append(line); if ring.count > ringLimit { ring.removeFirst(ring.count - ringLimit) }
    pending.append(line); if pending.count > ringLimit { pending.removeFirst(pending.count - ringLimit) }
    lock.unlock()
    os_log(.default, log: log, "%{public}@", line)
    ioQueue.async { appendToFile(line) }
    if message.contains("main.BLOCKED") || message.contains("main.recovered") { flush() }
  }
  private static func appendToFile(_ line: String) {
    guard let url = fileURL, let data = (line + "\n").data(using: .utf8) else { return }
    if let handle = try? FileHandle(forWritingTo: url) {
      defer { try? handle.close() }
      _ = try? handle.seekToEnd()
      try? handle.write(contentsOf: data)
      if let size = try? handle.offset(), size > 800_000, let text = try? String(contentsOf: url, encoding: .utf8) {
        let tail = text.split(separator: "\n", omittingEmptySubsequences: true).suffix(ringLimit).joined(separator: "\n") + "\n"
        try? tail.write(to: url, atomically: true, encoding: .utf8)
      }
    } else { try? data.write(to: url) }
  }
  /// Sends the unsent lines (<= 200 per batch) to the web layer on a queue of its own, so a blocked main thread never stalls the caller.
  static func flush() {
    lock.lock()
    guard let forward, !pending.isEmpty else { lock.unlock(); return }
    var batches: [[String]] = []
    while !pending.isEmpty {
      let batch = Array(pending.prefix(200)); pending.removeFirst(batch.count)
      batches.append(batch)
    }
    lock.unlock()
    for batch in batches { forwardQueue.async { forward(batch) } }
  }
  private static var forwardingStarted = false
  /// Every 3s (when non-empty) and on app background; also queues the previous session's file so a freeze that ended in a kill is still reported.
  static func startForwarding() {
    lock.lock(); if forwardingStarted { lock.unlock(); return }; forwardingStarted = true; lock.unlock()
    if let url = fileURL, let text = try? String(contentsOf: url, encoding: .utf8), !text.isEmpty {
      let previous = text.split(separator: "\n").suffix(ringLimit).map { "prevSession " + $0 }
      lock.lock(); pending.insert(contentsOf: previous, at: 0); lock.unlock()
      try? FileManager.default.removeItem(at: url)
    }
    NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: nil) { _ in note("app.background"); flush() }
    func tick() { forwardQueue.asyncAfter(deadline: .now() + 3) { flush(); tick() } }
    tick()
  }
  static var lastNote = ""
  /// Commander freeze investigation: same stream as `note`, greppable prefix.
  static func diag(_ message: String) { note("[commander-diag] " + message) }

  private static var watchdogStarted = false
  /// Pings the main queue once a second from a background queue; logs when main does not answer within 1.5s (main-thread freeze) and when it recovers.
  static func startMainThreadWatchdog() {
    startForwarding()
    guard !watchdogStarted else { return }
    watchdogStarted = true
    let q = DispatchQueue(label: "com.freddai.commander-diag.watchdog", qos: .utility)
    var blockedSince: Date?
    func ping() {
      let sent = Date()
      var answered = false
      DispatchQueue.main.async { answered = true; if let since = blockedSince { diag("main.recovered blockedFor=\(Int(Date().timeIntervalSince(since) * 1000))ms"); blockedSince = nil } }
      q.asyncAfter(deadline: .now() + 1.5) {
        if !answered && blockedSince == nil { blockedSince = sent; diag("main.BLOCKED >1.5s lastNote=\(lastNote)") }
        q.asyncAfter(deadline: .now() + 0.5) { ping() }
      }
    }
    q.async { ping() }
  }
}

struct SetModeArgs: Decodable {
  var forceLight: Bool?
  let mode: String
  var title: String?
  var placeholder: String?
  var openDrawer: Bool?
  var threadSheet: Bool?
  var back: Bool?
  var call: CallState?
  var composerHidden: Bool?
}

struct SetDashboardArgs: Decodable { let model: DashboardModel }

struct SetThreadsArgs: Decodable {
  let model: ThreadsModel
}

struct SetThreadMetaArgs: Decodable {
  let meta: ThreadMeta
}

struct ThreadActionPayload: Encodable { let action: String; var thread: String? = nil }

struct SearchPayload: Encodable { let query: String }
struct SetFilterPayload: Encodable { let project: String; let status: String; let workspace: String? }
struct ViewPayload: Encodable { let view: String }
struct RecentPagePayload: Encodable { let action: String; var section: String? }
struct MoveProjectPayload: Encodable { let project: String; let target: String; let after: Bool }
struct ProjectPayload: Encodable { let project: String }
struct ThreadIdPayload: Encodable { let id: String }
struct DeepLinkPayload: Encodable { let url: String }

struct SetConnectionArgs: Decodable {
  let state: String
  var message: String?
}

struct SetComposerTextArgs: Decodable {
  let text: String
  var files: [AttachedFile]?
}

struct DiscardFilesArgs: Decodable {
  let paths: [String]
}

struct PickOptionArgs: Decodable {
  let title: String
  let options: [PickerOption]
  var selected: String?
}

struct ComposerSendPayload: Encodable {
  let steer: Bool
  let text: String
  let files: [AttachedFile]
}

struct SetVoiceArgs: Decodable {
  let enabled: Bool
  var state: String?
}

struct AppendComposerTextArgs: Decodable {
  let text: String
  var submit: Bool?
}

struct VoiceRecordedPayload: Encodable { let path: String; let durationMs: Int; let text: String; let files: [AttachedFile] }
struct VoiceErrorPayload: Encodable { let message: String }

struct EmptyPayload: Encodable {}
struct DiagBatchPayload: Encodable { let lines: [String] }

struct PresentPreviewArgs: Decodable { let url: String; let title: String }
struct PreviewStatusArgs: Decodable { let message: String; let error: Bool }
struct ImageViewerAction: Decodable { let id: String; let label: String }
struct PresentImageArgs: Decodable { let src: String; let title: String; var caption: String?; var actions: [ImageViewerAction]? }
struct PresentPdfArgs: Decodable { let name: String; let dataBase64: String }
struct ImageViewerStatusArgs: Decodable { let message: String; let error: Bool }
struct ImageViewerActionPayload: Encodable { let id: String }

struct SetWebOverlayArgs: Decodable { let open: Bool }
struct WebOverlayClosedPayload: Encodable { let reason: String }

struct CallControlArgs: Decodable { let action: String; var text: String? }

class NativeShellPlugin: Plugin, UISheetPresentationControllerDelegate {
  private weak var sheetRoot: UIViewController?
  private var sheetHost: SheetHostViewController?
  private var dashboardBackdrop: UIView?
  private var threadSheetOpen = false
  /// iPad only: the thread is shown full page (container attached to the root, no sheet). The web layer still believes `threadSheet` is true.
  private var threadExpanded = false
  /// The dashboard snapshot taken when the sheet first opened; kept while expanded so collapsing puts the sheet back over the dashboard.
  private var expandedBackdrop: UIView?
  private var sheetDestinationReady = false
  private weak var shellWebView: WKWebView?

  private func attachShell(_ container: UIViewController, to root: UIViewController) {
    root.addChild(container)
    container.view.translatesAutoresizingMaskIntoConstraints = true
    container.view.frame = root.view.bounds
    container.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    root.view.addSubview(container.view)
    container.didMove(toParent: root)
  }

  private var isPad: Bool { UIDevice.current.userInterfaceIdiom == .pad }

  private func openThreadSheet(isRetry: Bool = false) {
    if threadExpanded { NavLog.note("sheet.present.skipped expanded=true (thread is full page)"); return }
    guard !threadSheetOpen, let container = container, let root = container.parent else {
      if !threadSheetOpen { NavLog.note("sheet.present.skipped attached=\(container?.parent != nil)") }
      return
    }
    // The web overlay sits above the (soon to be replaced) sheet and holds the web view: put it back first.
    closeWebOverlay(reason: "openThreadSheet")
    if let blocker = root.presentedViewController {
      // Anything presented here is a transient presentation of ours (picker, alert, preview, viewer) or one that is dismissing.
      let name = String(describing: type(of: blocker))
      if blocker is WebOverlayViewController {
        // A leftover overlay (state says closed, UIKit still shows it): force it away, then present.
        NavLog.diag("sheet.present.orphanOverlay dismissing leftover WebOverlayViewController retry=\(isRetry)")
        shell?.restoreLiftedWebView()
        blocker.dismiss(animated: false) { [weak self] in if !isRetry { self?.openThreadSheet(isRetry: true) } }
        return
      }
      NavLog.note("sheet.present.skipped blocker=\(name) dismissing=\(blocker.isBeingDismissed) retry=\(isRetry)")
      if isRetry {
        NavLog.diag("sheet.present.failed blocker=\(name) still presented after retry; the thread sheet did not open")
      } else {
        let retry: () -> Void = { [weak self] in self?.openThreadSheet(isRetry: true) }
        if blocker.isBeingDismissed, let coordinator = blocker.transitionCoordinator { coordinator.animate(alongsideTransition: nil) { _ in retry() } }
        else { DispatchQueue.main.asyncAfter(deadline: .now() + 0.4, execute: retry) }
      }
      return
    }
    sheetDestinationReady = false
    sheetRoot = root
    if let stale = dashboardBackdrop {
      NavLog.diag("sheet.present removing stale backdrop before taking a new snapshot")
      stale.removeFromSuperview()
      dashboardBackdrop = nil
    }
    if let saved = expandedBackdrop {
      // Collapsing from full page: the root shows the thread, so reuse the dashboard snapshot from the original presentation.
      expandedBackdrop = nil
      dashboardBackdrop = saved
    } else {
      dashboardBackdrop = root.view.snapshotView(afterScreenUpdates: false)
    }
    dashboardBackdrop?.frame = root.view.bounds
    dashboardBackdrop?.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    if let backdrop = dashboardBackdrop { root.view.addSubview(backdrop) }
    #if DEBUG
    DebugLog.shell("[sheet] open containerInWindow=\(container.view.window != nil)")
    #endif
    // Dismiss any keyboard while the views are still in the window so its hide notification is not missed.
    root.view.endEditing(true)
    container.willMove(toParent: nil)
    container.view.removeFromSuperview()
    container.removeFromParent()
    let host = SheetHostViewController(content: container)
    host.modalPresentationStyle = .pageSheet
    if isPad {
      // iPad regular width: detents are ignored and a pageSheet is a fixed-size card, so use a formSheet whose size we set
      // (about 32pt below the status bar, min(screen - 80, 1100) wide) and keep it fitted to the screen on rotation.
      host.modalPresentationStyle = .formSheet
      host.fitsPresentingScreen = true
      host.drawsOwnGrabber = true
      host.fitToPresentingScreen(root.view.bounds.size)
    }
    if let sheet = host.sheetPresentationController {
      if #available(iOS 16.0, *) {
        // iPad: the card reaches (almost) to the status bar; iPhone keeps the 90% detent.
        let fraction: CGFloat = isPad ? 1.0 : 0.9
        sheet.detents = [.custom(identifier: .init("thread")) { $0.maximumDetentValue * fraction }]
      } else {
        sheet.detents = [.large()]
      }
      sheet.prefersEdgeAttachedInCompactHeight = true
      sheet.prefersGrabberVisible = !isPad
      sheet.preferredCornerRadius = 24
      sheet.delegate = self
    }
    if isPad { host.onExpandSwipe = { [weak self] in self?.expandThread(reason: "swipe") } }
    threadSheetOpen = true
    sheetHost = host
    shell?.setThreadExpanded(false)
    NavLog.note("sheet.present pad=\(isPad)")
    root.present(host, animated: true)
  }

  /// iPad: turn the thread sheet into a full-page thread without telling the web layer.
  private func expandThread(reason: String) {
    guard isPad else { NavLog.note("sheet.expand.skipped reason=\(reason) why=not-ipad"); return }
    guard threadSheetOpen, !threadExpanded, let container = container, let root = sheetRoot, let host = sheetHost else {
      NavLog.note("sheet.expand.skipped reason=\(reason) sheetOpen=\(threadSheetOpen) expanded=\(threadExpanded) container=\(self.container != nil) root=\(sheetRoot != nil) host=\(sheetHost != nil)")
      return
    }
    NavLog.note("sheet.expand reason=\(reason)")
    closeWebOverlay(reason: "expandThread")
    threadSheetOpen = false
    threadExpanded = true
    host.view.endEditing(true)
    sheetHost = nil
    // Keep the dashboard snapshot for collapse, but take it off the root so it cannot swallow touches.
    if let backdrop = dashboardBackdrop { backdrop.removeFromSuperview(); expandedBackdrop = backdrop; dashboardBackdrop = nil }
    host.dismiss(animated: false) { [weak self] in
      host.detachContent()
      guard let self else { return }
      self.attachShell(container, to: root)
      root.view.layoutIfNeeded()
      self.shell?.setThreadExpanded(true)
      NavLog.note("sheet.expand.done attached=\(container.parent === root) backdrop=\(self.dashboardBackdrop != nil)")
    }
  }

  /// iPad: return from the full-page thread to the sheet presentation.
  private func collapseThread(reason: String) {
    guard threadExpanded, !threadSheetOpen else {
      NavLog.note("sheet.collapse.skipped reason=\(reason) expanded=\(threadExpanded) sheetOpen=\(threadSheetOpen)")
      return
    }
    NavLog.note("sheet.collapse reason=\(reason)")
    closeWebOverlay(reason: "collapseThread")
    container?.view.endEditing(true)
    threadExpanded = false
    openThreadSheet()
    if !threadSheetOpen {
      NavLog.note("sheet.collapse.failed openThreadSheet did not present; staying full page")
      threadExpanded = true
      shell?.setThreadExpanded(true)
    }
  }

  /// Leaves the expanded state because the thread closed (or the web asked for a non-sheet mode).
  private func resetExpanded(_ why: String) {
    guard threadExpanded else { return }
    NavLog.note("sheet.expand.reset why=\(why)")
    threadExpanded = false
    expandedBackdrop?.removeFromSuperview()
    expandedBackdrop = nil
    shell?.setThreadExpanded(false)
  }

  /// Logs what would receive a touch at screen center and the state of every possible touch interceptor.
  private func probeTouchBlockers(_ reason: String) {
    guard let window = container?.view.window ?? sheetRoot?.view.window ?? shellWebView?.window else { NavLog.diag("probe[\(reason)] no window"); return }
    let point = CGPoint(x: window.bounds.midX, y: window.bounds.midY)
    var chain: [String] = []
    var v: UIView? = window.hitTest(point, with: nil)
    while let view = v, chain.count < 8 { chain.append("\(type(of: view))\(view.accessibilityIdentifier.map { "#\($0)" } ?? "")"); v = view.superview }
    let rootSubs = (sheetRoot ?? container?.parent)?.view.subviews.map { "\(type(of: $0))(a=\(String(format: "%.2f", $0.alpha)),ui=\($0.isUserInteractionEnabled),h=\($0.isHidden))" } ?? []
    NavLog.diag("probe[\(reason)] hit=\(chain.joined(separator: " < ")) rootSubviews=\(rootSubs) backdrop=\(dashboardBackdrop != nil) sheetOpen=\(threadSheetOpen) presented=\(String(describing: (sheetRoot ?? container?.parent)?.presentedViewController.map { String(describing: type(of: $0)) })) drawer={\(container?.diagState ?? "-")}")
  }

  private func restoreShell() {
    guard threadSheetOpen, let container = container, let root = sheetRoot else { return }
    closeWebOverlay(reason: "restoreShell")
    threadSheetOpen = false
    NavLog.note("sheet.restore destinationReady=\(sheetDestinationReady) backdrop=\(dashboardBackdrop != nil)")
    #if DEBUG
    DebugLog.shell("[sheet] restore")
    #endif
    sheetHost?.view.endEditing(true)
    sheetHost?.detachContent()
    sheetHost = nil
    attachShell(container, to: root)
    root.view.layoutIfNeeded()
    if let backdrop = dashboardBackdrop { root.view.bringSubviewToFront(backdrop) }
    revealSheetDestination()
    // Safety net: the snapshot backdrop swallows every touch, so it must never outlive a lost navBack answer.
    if let pending = dashboardBackdrop {
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self, weak pending] in
        guard let self, let pending, self.dashboardBackdrop === pending, !self.threadSheetOpen else { return }
        NavLog.diag("backdrop.forceRemoved after restore timeout — web layer never confirmed navBack")
        pending.removeFromSuperview()
        self.dashboardBackdrop = nil
      }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in self?.probeTouchBlockers("1s after sheet.restore") }
  }

  private func revealSheetDestination() {
    guard !threadSheetOpen, sheetDestinationReady, let backdrop = dashboardBackdrop else { NavLog.diag("backdrop.reveal waiting threadSheetOpen=\(threadSheetOpen) destinationReady=\(sheetDestinationReady) backdrop=\(dashboardBackdrop != nil)"); return }
    var snapshotFired = false
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { if !snapshotFired { NavLog.diag("backdrop.takeSnapshot callback NOT fired after 2s (backdrop overlay stuck over the app)") } }
    // Wait for WebKit's restored dashboard frame before uncovering the native shell.
    shellWebView?.takeSnapshot(with: nil) { [weak self, weak backdrop] _, snapError in
      snapshotFired = true
      if let snapError { NavLog.diag("backdrop.takeSnapshot error=\(snapError)") }
      guard let self, let backdrop, !self.threadSheetOpen, self.dashboardBackdrop === backdrop else { NavLog.note("backdrop.keep sheetOpen=\(self?.threadSheetOpen ?? false)"); return }
      NavLog.note("backdrop.remove")
      backdrop.removeFromSuperview()
      self.dashboardBackdrop = nil
    }
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    NavLog.note("sheet.swipeDismissed")
    NavLog.diag("sheet.swipeDismissed; will trigger navBack")
    restoreShell()
    try? trigger("navBack", data: ProjectPayload(project: ""))
  }

  private let voiceCall = CompanionVoiceCall()
  @objc func callControl(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(CallControlArgs.self)
    CompanionVoiceCall.callLog.info("callControl received action=\(args.action, privacy: .public)")
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { invoke.reject("Companion unavailable"); return }
      self.voiceCall.emit = { [weak self] event in try? self?.trigger("callEvent", data: event) }
      self.voiceCall.onLevel = { [weak self] level in self?.shell?.setCallLevel(level) }
      self.voiceCall.control(args.action, text: args.text) { error in
        if let error = error { invoke.reject(error) } else { invoke.resolve() }
      }
    }
  }

  private var shell: ShellViewController?
  private var container: DrawerContainerViewController?
  private var drawer: ThreadDrawerViewController?
  private var attempts = 0
  private var preview: PreviewViewController?
  private var imageViewer: ImageViewerViewController?
  private var pdfViewer: PdfViewerViewController?

  @objc public override func load(webview: WKWebView) {
    NavLog.forward = { [weak self] lines in try? self?.trigger("diagBatch", data: DiagBatchPayload(lines: lines)) }
    DispatchQueue.main.async { [weak self] in self?.install(webview) }
  }

  /// Runs on the main queue. Retries briefly in case tao has not attached the root view controller yet.
  private func install(_ webview: WKWebView) {
    guard shell == nil else { return }
    guard let root = manager.viewController, root.isViewLoaded else {
      attempts += 1
      if attempts < 50 {
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.1) { [weak self] in self?.install(webview) }
      }
      return
    }
    shellWebView = webview
    WebHeartbeat.shared.start(webview)
    let diagController = webview.configuration.userContentController
    diagController.removeScriptMessageHandler(forName: "freddaiDiag")
    diagController.add(FreddaiDiagHandler(), name: "freddaiDiag")
    #if DEBUG
    JSLogBridge.install(on: webview)
    #endif
    WebViewKeyboardFocus.allowProgrammaticFocus(on: webview)
    let shell = ShellViewController(webView: webview)
    shell.presenterProvider = { [weak self] in TopPresenter.topMost(from: self?.manager.viewController) }
    shell.onDashboardAction = { [weak self] action in
      NavLog.note("dashboardAction action=\(action.action) project=\(action.project)")
      try? self?.trigger("dashboardAction", data: action)
    }
    shell.onSend = { [weak self] text, files, steer in
      NavLog.diag("composerSend start chars=\(text.count) files=\(files.count) steer=\(steer)")
      do { try self?.trigger("composerSend", data: ComposerSendPayload(steer: steer, text: text, files: files)) }
      catch { NavLog.diag("composerSend trigger FAILED error=\(error)") }
    }
    shell.onVoiceRecorded = { [weak self] path, durationMs, text, files in
      try? self?.trigger("voiceRecorded", data: VoiceRecordedPayload(path: path, durationMs: durationMs, text: text, files: files))
    }
    shell.onVoiceError = { [weak self] message in
      try? self?.trigger("voiceError", data: VoiceErrorPayload(message: message))
    }
    shell.onConnectionTap = { [weak self] in
      try? self?.trigger("connectionTap", data: EmptyPayload())
    }
    shell.onThreadAction = { [weak self] action in
      if action == "expand" { self?.expandThread(reason: "button"); return }
      if action == "collapse" { self?.collapseThread(reason: "button"); return }
      if action == "call" { CompanionVoiceCall.callLog.info("native call button tapped; emitting threadAction") }
      do { try self?.trigger("threadAction", data: ThreadActionPayload(action: action)) }
      catch { CompanionVoiceCall.callLog.error("threadAction trigger failed action=\(action, privacy: .public): \(String(describing: error), privacy: .public)") }
    }
    shell.onNewThread = { [weak self] in
      NavLog.diag("shell.newThread tapped")
      try? self?.trigger("newThread", data: ProjectPayload(project: ""))
      self?.drawer?.dismissKeyboard()
      self?.container?.dismissAfterSelection()
    }
    let nav = UINavigationController(navigationBarClass: PassthroughNavigationBar.self, toolbarClass: nil)
    nav.setViewControllers([shell], animated: false)
    nav.setNavigationBarHidden(true, animated: false)

    let drawer = ThreadDrawerViewController()
    drawer.presenterProvider = { [weak self] in TopPresenter.topMost(from: self?.manager.viewController) }
    let container = DrawerContainerViewController(content: nav, drawer: drawer)
    shell.onBack = { [weak self] in try? self?.trigger("navBack", data: ProjectPayload(project: "")) }
    shell.onMenu = { [weak container, weak drawer] in
      drawer?.refreshTimes()
      container?.toggleThreadList()
    }
    container.onOpenChange = { [weak drawer] open in if !open { drawer?.dismissKeyboard() } }
    container.onPresentationChange = { [weak shell, weak webview] sidebar, open in
      shell?.setThreadListPresentation(sidebar: sidebar, open: open)
      // The landscape sidebar reduces the webview width and can invert its CSS orientation.
      webview?.evaluateJavaScript("document.documentElement.dataset.companionSidebar = '\(sidebar)'", completionHandler: nil)
    }
    // Selecting, creating or paging only needs JS to change state; the drawer closes itself where appropriate.
    drawer.onDashboard = { [weak self, weak container, weak drawer] in
      drawer?.dismissKeyboard()
      try? self?.trigger("dashboard", data: ProjectPayload(project: ""))
      container?.setOpen(false, animated: true)
    }
    drawer.onSettings = { [weak self, weak container, weak drawer] in
      drawer?.dismissKeyboard()
      container?.setOpen(false, animated: true)
      try? self?.trigger("threadAction", data: ThreadActionPayload(action: "organization"))
    }
    drawer.onPinThread = { [weak self] id, pinned in
      try? self?.trigger("threadAction", data: ThreadActionPayload(action: pinned ? "pin" : "unpin", thread: id))
    }
    drawer.onSelectThread = { [weak self, weak container, weak drawer] id in
      drawer?.dismissKeyboard()
      // Global search opens a web input; make the webview first responder so its keyboard can attach.
      if id == "search:open" { self?.shellWebView?.becomeFirstResponder() }
      NavLog.diag("drawer.selectThread id=\(id)")
      try? self?.trigger("selectThread", data: ThreadIdPayload(id: id))
      container?.dismissAfterSelection()
    }
    drawer.onNewThread = { [weak self, weak container, weak drawer] project in
      drawer?.dismissKeyboard()
      try? self?.trigger("newThread", data: ProjectPayload(project: project))
      container?.dismissAfterSelection()
    }
    drawer.onMoveProject = { [weak self] project, target, after in
      try? self?.trigger("moveProject", data: MoveProjectPayload(project: project, target: target, after: after))
    }
    drawer.onShowOlder = { [weak self] project in
      try? self?.trigger("showOlder", data: ProjectPayload(project: project))
    }
    drawer.onShowLess = { [weak self] project in
      try? self?.trigger("showLess", data: ProjectPayload(project: project))
    }
    drawer.onSetView = { [weak self] view in
      try? self?.trigger("setView", data: ViewPayload(view: view))
    }
    drawer.onRecentPage = { [weak self] action, bottom in
      try? self?.trigger("recentPage", data: RecentPagePayload(action: action, section: bottom ? "bottom" : nil))
    }
    drawer.onSearch = { [weak self] query in
      try? self?.trigger("search", data: SearchPayload(query: query))
    }
    drawer.onSetFilter = { [weak self, weak container] project, status, workspace in
      if workspace == "__manage_workspaces" { container?.dismissAfterSelection() }
      try? self?.trigger("setFilter", data: SetFilterPayload(project: project, status: status, workspace: workspace))
    }

    root.addChild(container)
    container.view.translatesAutoresizingMaskIntoConstraints = false
    root.view.addSubview(container.view)
    NSLayoutConstraint.activate([
      container.view.leadingAnchor.constraint(equalTo: root.view.leadingAnchor),
      container.view.trailingAnchor.constraint(equalTo: root.view.trailingAnchor),
      container.view.topAnchor.constraint(equalTo: root.view.topAnchor),
      container.view.bottomAnchor.constraint(equalTo: root.view.bottomAnchor),
    ])
    container.didMove(toParent: root)
    // The web view must not start scrolling before the drawer's left-edge gesture has had a chance to claim the touch.
    webview.scrollView.panGestureRecognizer.require(toFail: container.edgePanRecognizer)
    self.container = container
    self.drawer = drawer
    self.shell = shell
  }

  @objc func ping(_ invoke: Invoke) {
    DispatchQueue.main.async { [weak self] in
      invoke.resolve(["installed": self?.shell != nil, "nativeDashboardContent": true, "nativeVoiceCall": true, "newThreadSheet": true, "projectSheet": true, "push": true, "imageViewer": true, "platform": "ios"])
    }
  }

  @objc func setMode(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetModeArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.container?.view.window?.overrideUserInterfaceStyle = args.forceLight == true ? .light : .unspecified
      let mode: ShellMode = args.mode == "conversation" ? .conversation : args.mode == "commander" ? .commander : args.mode == "new" ? .new : args.mode == "project" ? .project : args.mode == "dashboard" ? .dashboard : args.mode == "callReview" ? .callReview : args.mode == "board" ? .board : .other
      NavLog.startMainThreadWatchdog()
      NavLog.note("mode.received mode=\(args.mode) threadSheet=\(args.threadSheet ?? false) back=\(args.back ?? false) sheetOpen=\(self?.threadSheetOpen ?? false) presented=\(self?.container?.parent?.presentedViewController != nil)")
      if args.threadSheet != true { self?.resetExpanded("setMode threadSheet=false mode=\(args.mode)") }
      if args.threadSheet == true && (mode == .conversation || mode == .commander || mode == .new || mode == .project || mode == .callReview || mode == .board) { self?.openThreadSheet() }  // already open: openThreadSheet no-ops, so apply() below updates the sheet in place
      else if self?.threadSheetOpen == true, let host = self?.sheetHost {
        self?.closeWebOverlay(reason: "setMode dismisses thread sheet")
        host.dismiss(animated: true) { [weak self] in self?.restoreShell() }
      }
      self?.shell?.apply(mode: mode, title: mode == .callReview ? "Review command" : args.title, placeholder: args.placeholder, back: args.back ?? false, threadSheet: args.threadSheet ?? false, call: args.call ?? .none, composerHidden: args.composerHidden ?? false)
      if args.threadSheet != true {
        self?.sheetDestinationReady = true
        self?.revealSheetDestination()
      }
      self?.container?.drawerEnabled = args.threadSheet != true && mode != .other && mode != .project && mode != .callReview && mode != .board && args.back != true
      if mode != .other, args.openDrawer == true {
        self?.drawer?.refreshTimes()
        self?.container?.setOpen(true, animated: true)
      }
      invoke.resolve()
      NavLog.diag("setMode resolved mode=\(args.mode) drawerEnabled=\(self?.container?.drawerEnabled ?? false)")
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in self?.probeTouchBlockers("1s after mode=\(args.mode) threadSheet=\(args.threadSheet ?? false)") }
    }
  }

  @objc func setConnection(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetConnectionArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.shell?.setConnection(state: args.state, message: args.message)
      self?.drawer?.setConnection(state: args.state, message: args.message)
      invoke.resolve()
    }
  }

  @objc func setThreads(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetThreadsArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.drawer?.apply(args.model)
      invoke.resolve()
    }
  }

  @objc func setDashboard(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetDashboardArgs.self)
    DispatchQueue.main.async { [weak self] in self?.shell?.setDashboard(args.model); invoke.resolve() }
  }

  @objc func setThreadMeta(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetThreadMetaArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.shell?.setThreadMeta(args.meta)
      invoke.resolve()
    }
  }

  @objc func setComposerText(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetComposerTextArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.shell?.setComposerText(args.text, files: args.files)
      invoke.resolve()
    }
  }

  @objc func setVoice(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetVoiceArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.shell?.setVoice(enabled: args.enabled, state: args.state)
      invoke.resolve()
    }
  }

  @objc func appendComposerText(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(AppendComposerTextArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.shell?.appendComposerText(args.text, submit: args.submit ?? false)
      invoke.resolve()
    }
  }

  @objc func discardFiles(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(DiscardFilesArgs.self)
    DispatchQueue.global(qos: .utility).async {
      AttachmentStore.discard(args.paths)
      invoke.resolve()
    }
  }

  /// Resolves `{picked, id}` after the user chooses (or dismisses) the action sheet.
  @objc func presentPreview(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PresentPreviewArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self else { invoke.reject("The native shell is not ready."); return }
      guard let url = URL(string: args.url), let host = url.host?.lowercased(), url.scheme?.lowercased() == "http", host == "127.0.0.1" || host == "localhost" else {
        invoke.reject("Preview URL must be http on 127.0.0.1: \(args.url)")
        return
      }
      if let preview = self.preview, preview.presentingViewController != nil {
        preview.update(url: url, title: args.title)
        invoke.resolve()
        return
      }
      guard let top = TopPresenter.topMost(from: self.manager.viewController) else { invoke.reject("The native shell is not ready."); return }
      let preview = PreviewViewController(url: url, title: args.title)
      preview.onDismissed = { [weak self, weak preview] in
        if self?.preview === preview { self?.preview = nil }
        try? self?.trigger("previewDismissed", data: [String: String]())
      }
      preview.onDeepLink = { [weak self] url in
        try? self?.trigger("deepLink", data: DeepLinkPayload(url: url.absoluteString))
      }
      self.preview = preview
      top.present(preview, animated: true) { invoke.resolve() }
    }
  }

  @objc func previewStatus(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PreviewStatusArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.preview?.setStatus(message: args.message, error: args.error)
      invoke.resolve()
    }
  }

  /// Full-screen native image viewer above the whole app. Resolves `{}` only when the viewer is dismissed.
  @objc func presentImage(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PresentImageArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self else { invoke.reject("The native shell is not ready."); return }
      if let open = self.imageViewer, open.presentingViewController != nil {
        invoke.reject("An image viewer is already open.")
        return
      }
      guard let top = TopPresenter.topMost(from: self.manager.viewController) else { invoke.reject("The native shell is not ready."); return }
      let viewer = ImageViewerViewController(src: args.src, title: args.title, caption: args.caption ?? "", actions: args.actions ?? [])
      viewer.onAction = { [weak self] id in try? self?.trigger("imageViewerAction", data: ImageViewerActionPayload(id: id)) }
      viewer.onDismissed = { [weak self, weak viewer] in
        if self?.imageViewer === viewer { self?.imageViewer = nil }
        invoke.resolve()
      }
      self.imageViewer = viewer
      top.present(viewer, animated: true)
    }
  }

  /// Full-screen native PDF viewer (PDFKit) above the whole app. Resolves `{}` only when the viewer is dismissed.
  @objc func presentPdf(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PresentPdfArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self else { invoke.reject("The native shell is not ready."); return }
      if let open = self.pdfViewer, open.presentingViewController != nil {
        invoke.reject("A PDF viewer is already open.")
        return
      }
      guard let top = TopPresenter.topMost(from: self.manager.viewController) else { invoke.reject("The native shell is not ready."); return }
      let viewer = PdfViewerViewController(name: args.name, dataBase64: args.dataBase64)
      viewer.onDismissed = { [weak self, weak viewer] in
        if self?.pdfViewer === viewer { self?.pdfViewer = nil }
        invoke.resolve()
      }
      self.pdfViewer = viewer
      top.present(viewer, animated: true)
    }
  }

  @objc func imageViewerStatus(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ImageViewerStatusArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.imageViewer?.setStatus(message: args.message, error: args.error)
      invoke.resolve()
    }
  }

  // MARK: Web overlay

  private var webOverlay: WebOverlayViewController?
  private var webOverlayReady = false
  private var webOverlayWaiters: [(String?) -> Void] = []

  /// Lifts the web view above everything native so web sheets/dialogs cover the whole screen. Calls `done(nil)` once presented and laid out.
  private func openWebOverlay(_ done: @escaping (String?) -> Void) {
    if webOverlay != nil {
      if webOverlayReady { done(nil) } else { webOverlayWaiters.append(done) }
      return
    }
    func fail(_ reason: String) { NavLog.diag("webOverlay.failed reason=\(reason)"); done("Couldn't open the web overlay: \(reason)") }
    guard let shell = shell, let root = manager.viewController, let window = container?.view.window ?? root.view.window else { fail("shell-not-ready"); return }
    guard !shell.isWebLifted else { fail("webview-already-lifted"); return }
    guard let top = TopPresenter.topMost(from: root) else { fail("no-presenter"); return }
    guard let snapshot = window.snapshotView(afterScreenUpdates: false) else { fail("snapshot-unavailable"); return }
    let overlay = WebOverlayViewController(snapshot: snapshot)
    overlay.loadViewIfNeeded()
    guard shell.liftWebView(into: overlay.view) else { fail("lift-refused"); return }
    overlay.onDismissedExternally = { [weak self, weak overlay] in
      guard let self, let overlay, self.webOverlay === overlay else { return }
      NavLog.diag("webOverlay.failed reason=dismissed-externally")
      self.closeWebOverlay(reason: "dismissed-externally")
    }
    webOverlay = overlay
    webOverlayReady = false
    NavLog.note("webOverlay.open top=\(type(of: top)) sheetOpen=\(threadSheetOpen) expanded=\(threadExpanded)")
    top.present(overlay, animated: false) { [weak self, weak overlay] in
      guard let self else { return }
      guard let overlay, self.webOverlay === overlay else {
        // Closed while presenting: UIKit ignores a dismiss during an in-flight present, so dismiss now that it has finished.
        if let overlay, overlay.presentingViewController != nil {
          NavLog.note("webOverlay.close.deferred dismissing after present completed")
          overlay.dismiss(animated: false)
        }
        self.shell?.restoreLiftedWebView()
        done("Couldn't open the web overlay: closed-while-opening")
        return
      }
      overlay.view.layoutIfNeeded()
      self.webOverlayReady = true
      done(nil)
      let waiters = self.webOverlayWaiters
      self.webOverlayWaiters = []
      for waiter in waiters { waiter(nil) }
    }
    // present() normally completes within a frame; if it never does, put the web view back instead of leaving the app blank.
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self, weak overlay] in
      guard let self, let overlay, self.webOverlay === overlay, !self.webOverlayReady else { return }
      NavLog.diag("webOverlay.failed reason=present-timeout")
      let waiters = self.webOverlayWaiters
      self.webOverlayWaiters = []
      self.closeWebOverlay(reason: "present-timeout")
      done("Couldn't open the web overlay: present-timeout")
      for waiter in waiters { waiter("Couldn't open the web overlay: present-timeout") }
    }
  }

  /// Dismisses the overlay (no animation) and puts the web view back where the shell had it. No-op when not open.
  @discardableResult
  private func closeWebOverlay(reason: String) -> Bool {
    guard let overlay = webOverlay else { return false }
    webOverlay = nil
    webOverlayReady = false
    NavLog.note("webOverlay.close reason=\(reason)")
    // Native presentations stacked on the overlay go with it; resolve their pending JS requests.
    shell?.cancelPickerIfAny()
    shell?.restoreLiftedWebView()
    if overlay.presentingViewController != nil {
      overlay.dismiss(animated: false)
      if overlay.presentingViewController != nil { NavLog.note("webOverlay.close.pending dismiss ignored (present in flight); will dismiss in present completion") }
    }
    if reason != "web" {
      // Native closed it on its own: tell the web so it un-hides the page instead of staying blank.
      NavLog.diag("webOverlay.closedByNative reason=\(reason)")
      try? trigger("webOverlayClosed", data: WebOverlayClosedPayload(reason: reason))
    }
    return true
  }

  @objc func setWebOverlay(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetWebOverlayArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self else { invoke.reject("The native shell is not ready."); return }
      if args.open {
        self.openWebOverlay { error in
          if let error { invoke.reject(error) } else { invoke.resolve(EmptyPayload()) }
        }
      } else {
        self.closeWebOverlay(reason: "web")
        invoke.resolve(EmptyPayload())
      }
    }
  }

  @objc func pickOption(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PickOptionArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let shell = self?.shell else { invoke.reject("The native shell is not ready."); return }
      shell.presentPicker(title: args.title, options: args.options, selected: args.selected) { id in
        invoke.resolve(["picked": id != nil, "id": id ?? ""])
      }
    }
  }

  // MARK: Push notifications (docs/companion-push.md)

  /// Called once from `initPlugin`, i.e. during app setup, so a notification tap that launched the app is not missed.
  func wirePushNotifications() {
    let push = PushNotifications.shared
    push.onToken = { [weak self] payload in try? self?.trigger("pushToken", data: payload) }
    push.onTokenError = { [weak self] message in try? self?.trigger("pushTokenError", data: PushTokenErrorPayload(message: message)) }
    push.onOpenThread = { [weak self] id in try? self?.trigger("selectThread", data: ThreadIdPayload(id: id)) }
    push.installCenterDelegate()
  }

  /// Resolves `{granted}`; the token arrives later as the `pushToken` (or `pushTokenError`) event.
  @objc func registerForPush(_ invoke: Invoke) {
    PushNotifications.shared.register { result in
      switch result {
      case .success(let granted): invoke.resolve(PushRegistrationResult(granted: granted))
      case .failure(let error): invoke.reject("Couldn't register for notifications: \(error.localizedDescription)")
      }
    }
  }

  /// Resolves `{thread}` (or `{thread: null}`) and clears it.
  @objc func consumePendingNotification(_ invoke: Invoke) {
    DispatchQueue.main.async { invoke.resolve(PendingNotificationPayload(thread: PushNotifications.shared.consumePending())) }
  }

  // MARK: Show and tell (screen recording / Photos video)

  private lazy var showAndTell: ShowAndTellRecorder = {
    let recorder = ShowAndTellRecorder()
    recorder.emit = { [weak self] payload in try? self?.trigger("show-and-tell-recording-state", data: payload) }
    recorder.presenter = { [weak self] in self?.manager.viewController }
    return recorder
  }()

  @objc func showAndTellRecordingAvailable(_ invoke: Invoke) throws {
    DispatchQueue.main.async { invoke.resolve(ShowAndTellAvailability(available: ShowAndTellRecorder.available)) }
  }

  @objc func startShowAndTellRecording(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(StartShowAndTellArgs.self)
    DispatchQueue.main.async { [weak self] in
      guard let self else { invoke.reject("The native shell is not ready."); return }
      self.showAndTell.start(microphone: args.microphone ?? false) { error in
        if let error { invoke.reject(error.message) } else { invoke.resolve() }
      }
    }
  }

  @objc func stopShowAndTellRecording(_ invoke: Invoke) throws {
    DispatchQueue.main.async { [weak self] in
      guard let self else { invoke.reject("The native shell is not ready."); return }
      self.showAndTell.stop { result in
        switch result {
        case .success(let video): invoke.resolve(video)
        case .failure(let error): invoke.reject(error.message)
        }
      }
    }
  }

  @objc func cancelShowAndTellRecording(_ invoke: Invoke) throws {
    DispatchQueue.main.async { [weak self] in
      guard let self else { invoke.resolve(); return }
      self.showAndTell.cancel { invoke.resolve() }
    }
  }

  @objc func pickShowAndTellVideo(_ invoke: Invoke) throws {
    DispatchQueue.main.async { [weak self] in
      guard let self else { invoke.reject("The native shell is not ready."); return }
      self.showAndTell.pick { result in
        switch result {
        case .success(let video): invoke.resolve(ShowAndTellPickResult(picked: video != nil, video: video))
        case .failure(let error): invoke.reject(error.message)
        }
      }
    }
  }
}

@_cdecl("init_plugin_native_shell")
func initPlugin() -> Plugin {
  let plugin = NativeShellPlugin()
  plugin.wirePushNotifications()
  return plugin
}
