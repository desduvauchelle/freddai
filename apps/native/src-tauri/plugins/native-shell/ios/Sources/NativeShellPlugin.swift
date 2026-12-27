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
  /// TEMPORARY (navflash investigation): NSLog line prefixed `navflash` with a monotonic ms stamp, also kept in the NavLog ring. Remove with the call sites.
  static func flash(_ message: String) {
    NSLog("navflash t=%.1f %@", ProcessInfo.processInfo.systemUptime * 1000, message)
    note("navflash " + message)
  }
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
      // Rotate instead of deleting: a warm relaunch used to lose the previous session's `mobile.boot` timing events.
      // `appendToFile` already trims each file to the last `ringLimit` lines once it passes ~800 KB, so both stay bounded.
      let previousURL = url.deletingLastPathComponent().appendingPathComponent("commander-diag.previous.log")
      try? FileManager.default.removeItem(at: previousURL)
      do { try FileManager.default.moveItem(at: url, to: previousURL) }
      catch { os_log(.error, log: log, "diag log rotation failed: %{public}@", String(describing: error)); try? FileManager.default.removeItem(at: url) }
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
  var threadSheet: Bool?
  var threadSheetDepth: Int?
  var threadSheetKey: String?
  var back: Bool?
  var call: CallState?
  var composerHidden: Bool?
  /// The draft key (thread id, or "new") the composer text belongs to, and the persisted text the web layer holds for it.
  var draftKey: String?
  var draftText: String?
}

struct SetDashboardArgs: Decodable { let model: DashboardModel }

struct SetThreadMetaArgs: Decodable {
  let meta: ThreadMeta
}

struct ThreadActionPayload: Encodable { let action: String; var thread: String? = nil; var title: String? = nil; var path: String? = nil; var files: [AttachedFile]? = nil }

/// Files picked with the "+" button during a call (same `AttachedFile` shape as `composerSend`).

struct ProjectPayload: Encodable { let project: String }
struct ThreadIdPayload: Encodable { let id: String }
struct DeepLinkPayload: Encodable { let url: String }

struct SetConnectionArgs: Decodable {
  let state: String
  var message: String?
  /// The web banner's reason line (why the Mac is unreachable and what to do); shown on the dashboard's offline state.
  var detail: String?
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

struct HapticArgs: Decodable { var kind: String? }
struct SetVoiceArgs: Decodable {
  let enabled: Bool
  var state: String?
}

struct AppendComposerTextArgs: Decodable {
  let text: String
  var submit: Bool?
}

struct VoiceRecordedPayload: Encodable { let path: String; let durationMs: Int; let text: String; let files: [AttachedFile]; let send: Bool; let id: String }
struct VoiceErrorPayload: Encodable { let message: String }

struct EmptyPayload: Encodable {}
struct DiagBatchPayload: Encodable { let lines: [String] }

struct PresentPreviewArgs: Decodable { let url: String; let title: String }
struct PreviewStatusArgs: Decodable { let message: String; let error: Bool; let onlyIfShowing: String? }
struct PreviewOpenExternalPayload: Encodable { let path: String }
struct ImageViewerAction: Decodable { let id: String; let label: String }
struct PresentImageArgs: Decodable { let src: String; let title: String; var caption: String?; var actions: [ImageViewerAction]? }
struct PresentPdfArgs: Decodable { let name: String; let dataBase64: String }
struct ImageViewerStatusArgs: Decodable { let message: String; let error: Bool }
struct ImageViewerActionPayload: Encodable { let id: String }

struct SetWebOverlayArgs: Decodable { let open: Bool; var sheet: Bool? = nil; var locked: Bool? = nil }
struct WebOverlayClosedPayload: Encodable { let reason: String }

struct CallControlArgs: Decodable { let action: String; var text: String? }

/// The page's side of the split view: `window.webkit.messageHandlers.freddaiSplit.postMessage({action})`. `hide` turns the option off (the pane's own
/// button), `show` turns it on, `sync` asks for the current state again (the page mounted after the last change).
final class FreddaiSplitHandler: NSObject, WKScriptMessageHandler {
  weak var shell: ShellViewController?
  func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
    guard let body = message.body as? [String: Any], let action = body["action"] as? String else { return }
    switch action {
    case "hide": shell?.setSplitEnabled(false)
    case "show": shell?.setSplitEnabled(true)
    case "sync": shell?.resendSplitState()
    // The page's pane is on its home view (the Office) / is showing something the page opened there.
    case "office-on": shell?.setPaneOffice(true)
    case "office-off": shell?.setPaneOffice(false)
    default: NavLog.diag("split.message unknown action=\(action)")
    }
  }
}

class NativeShellPlugin: Plugin, UISheetPresentationControllerDelegate {
  private weak var sheetRoot: UIViewController?
  private var sheetHost: SheetHostViewController?
  // The Tauri web view and native composer stay in one shell. Covered controllers show
  // their last rendered frame until the live shell is returned to them.
  private final class NestedThreadSheet {
    let host: SheetHostViewController
    let presenter: UIViewController
    let cover: UIView?
    var fullPage: UIViewController?
    var fullPageCover: UIView?

    init(host: SheetHostViewController, presenter: UIViewController, cover: UIView?) {
      self.host = host
      self.presenter = presenter
      self.cover = cover
    }
  }
  private var nestedThreadSheets: [NestedThreadSheet] = []
  private var nestedSheetTransitioning = false
  private var pendingThreadMode: Invoke?
  private var pendingNestedReveal: UIView?
  private var threadSheetKey: String?
  private var threadSheetDepth = 1
  private var threadDrafts: [String: ComposerView.Draft] = [:]
  /// The draft key the composer currently belongs to (nil = not tied to a thread, e.g. the dashboard).
  private var composerKey: String?
  private static let unattributedDraftKey = "\u{0}unattributed"
  /// Forwards typed text to the web layer's persistent per-thread drafts (`composerDraft`).
  private let draftForwarder = ComposerDraftForwarder()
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
      dashboardBackdrop = HitchProbe.span("present.snapshot") { shell?.snapshotWithoutCallPill(of: root.view) ?? root.view.snapshotView(afterScreenUpdates: false) }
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
    let host = makeThreadSheet(content: container, screen: root.view.bounds.size)
    threadSheetOpen = true
    sheetHost = host
    shell?.setThreadExpanded(false)
    shell?.setThreadSheetFull(false)  // UIKit does not report the initial detent
    HitchProbe.shared.start("threadSheet")
    Haptics.lightImpact()
    HitchProbe.mark("sheet.present")
    NavLog.note("sheet.present pad=\(isPad)")
    NavLog.flash("sheet.present root webFrame=\(String(describing: shellWebView?.frame)) backdrop=\(dashboardBackdrop != nil)") // navflash
    HitchProbe.span("present.call") { root.present(host, animated: true) }
  }

  private func makeThreadSheet(content: UIViewController, screen: CGSize) -> SheetHostViewController {
    let host = SheetHostViewController(content: content)
    host.modalPresentationStyle = .pageSheet
    if isPad {
      // iPad regular width: detents are ignored and a pageSheet is a fixed-size card, so use a formSheet whose size we set
      // (about 32pt below the status bar, min(screen - 80, 1100) wide) and keep it fitted to the screen on rotation.
      host.modalPresentationStyle = .formSheet
      host.fitsPresentingScreen = true
      host.drawsOwnGrabber = true
      host.fitToPresentingScreen(screen)
    }
    if let sheet = host.sheetPresentationController {
      if #available(iOS 16.0, *) {
        // iPad: the card reaches (almost) to the status bar; iPhone keeps the 90% detent.
        let fraction: CGFloat = isPad ? 1.0 : 0.9
        let thread = UISheetPresentationController.Detent.custom(identifier: .init("thread")) { $0.maximumDetentValue * fraction }
        // iPhone: 90% first, drag up to full page (where the close X appears). iPad's form sheet keeps its single near-full detent.
        sheet.detents = isPad ? [thread] : [thread, .large()]
        if !isPad { sheet.selectedDetentIdentifier = thread.identifier }
      } else {
        sheet.detents = [.large()]
      }
      sheet.prefersEdgeAttachedInCompactHeight = true
      sheet.prefersGrabberVisible = !isPad
      sheet.prefersScrollingExpandsWhenScrolledToEdge = false  // only dragging the grabber/top strip changes the detent
      sheet.preferredCornerRadius = 24
      sheet.delegate = self
    }
    if isPad { host.onExpandSwipe = { [weak self] in self?.expandThread(reason: "swipe") } }
    return host
  }

  private func detachThreadContent(_ content: UIViewController) {
    if let host = content.parent as? SheetHostViewController {
      host.detachContent()
    } else {
      content.willMove(toParent: nil)
      content.view.removeFromSuperview()
      content.removeFromParent()
    }
  }

  private func coverThread(in presenter: UIViewController) -> UIView? {
    presenter.view.endEditing(true)
    guard let cover = presenter.view.snapshotView(afterScreenUpdates: false) else { return nil }
    cover.frame = presenter.view.bounds
    cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    cover.isUserInteractionEnabled = false
    cover.accessibilityElementsHidden = true
    presenter.view.addSubview(cover)
    return cover
  }

  private func pushNestedThread() -> Bool {
    guard let content = container,
          let presenter = nestedThreadSheets.last?.fullPage ?? nestedThreadSheets.last?.host ?? sheetHost ?? sheetRoot,
          presenter.presentedViewController == nil, presenter.view.window != nil else { return false }
    let cover = coverThread(in: presenter)
    detachThreadContent(content)
    let host = makeThreadSheet(content: content, screen: presenter.view.window?.bounds.size ?? presenter.view.bounds.size)
    nestedThreadSheets.append(NestedThreadSheet(host: host, presenter: presenter, cover: cover))
    shell?.setThreadExpanded(false)
    shell?.setThreadSheetFull(false)
    NavLog.note("sheet.stack.push depth=\(nestedThreadSheets.count + 1)")
    NavLog.flash("sheet.stack.push depth=\(nestedThreadSheets.count + 1) coverTaken=\(cover != nil)") // navflash
    presenter.present(host, animated: true)
    return true
  }

  private func finishNestedPop(_ entry: NestedThreadSheet, reveal: Bool) {
    guard let content = container else { return }
    detachThreadContent(content)
    nestedThreadSheets.removeLast()
    if let parent = entry.presenter as? SheetHostViewController {
      parent.attachContent()
      shell?.setThreadExpanded(false)
      shell?.setThreadSheetFull(parent.sheetPresentationController?.selectedDetentIdentifier == .large)
    } else {
      attachShell(content, to: entry.presenter)
      shell?.setThreadExpanded(true)
    }
    entry.presenter.view.layoutIfNeeded()
    pendingNestedReveal?.removeFromSuperview()
    pendingNestedReveal = entry.cover
    if let cover = entry.cover { entry.presenter.view.bringSubviewToFront(cover) }
    NavLog.note("sheet.stack.pop depth=\(nestedThreadSheets.count + 1)")
    NavLog.flash("sheet.stack.pop depth=\(nestedThreadSheets.count + 1) reveal=\(reveal) webFrame=\(String(describing: shellWebView?.frame)) cover=\(entry.cover != nil)") // navflash
    if reveal { revealNestedThread() }
  }

  private func revealNestedThread() {
    guard let cover = pendingNestedReveal else { return }
    NavLog.flash("sheet.stack.reveal.start (cover removed after takeSnapshot or 0.8s)") // navflash
    pendingNestedReveal = nil
    // WebKit needs a frame to draw the restored transcript before we uncover it.
    shellWebView?.takeSnapshot(with: nil) { _, error in
      if let error { NavLog.diag("sheet.stack.reveal snapshot error=\(error)") }
      NavLog.flash("sheet.stack.reveal.snapshotDone -> cover removed") // navflash
      cover.removeFromSuperview()
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { cover.removeFromSuperview() }
  }

  private func popNestedThreads(to count: Int, completion: @escaping () -> Void) {
    guard nestedThreadSheets.count > count, let entry = nestedThreadSheets.last else { completion(); return }
    let pop = { [weak self] in
      guard let self else { return }
      entry.host.dismiss(animated: true) { [weak self] in
        guard let self else { return }
        self.finishNestedPop(entry, reveal: true)
        self.popNestedThreads(to: count, completion: completion)
      }
    }
    if entry.fullPage != nil { collapseNestedThread(completion: pop) } else { pop() }
  }

  private func expandNestedThread() {
    guard !nestedSheetTransitioning, let entry = nestedThreadSheets.last, entry.fullPage == nil,
          let content = container, entry.host.presentedViewController == nil else { return }
    let host = entry.host
    entry.fullPageCover = coverThread(in: host)
    host.detachContent()
    let page = UIViewController()
    page.view.backgroundColor = ComposerView.threadBackground
    page.modalPresentationStyle = .overFullScreen
    entry.fullPage = page
    attachShell(content, to: page)
    shell?.setThreadExpanded(true)
    host.present(page, animated: false)
  }

  private func collapseNestedThread(completion: (() -> Void)? = nil) {
    guard let entry = nestedThreadSheets.last, let page = entry.fullPage, let content = container else { completion?(); return }
    page.view.endEditing(true)
    page.dismiss(animated: false) { [weak self] in
      guard let self else { return }
      self.detachThreadContent(content)
      entry.host.attachContent()
      entry.fullPage = nil
      entry.fullPageCover?.removeFromSuperview()
      entry.fullPageCover = nil
      self.shell?.setThreadExpanded(false)
      completion?()
    }
  }

  /// One native composer serves every thread, so its content is saved under the thread it was typed in and swapped on every switch
  /// (top level and nested; before this only nested sheets did, so text typed in one top-level thread showed up in the next).
  /// A thread with no in-memory draft starts from `draftText`, the web layer's persisted draft for it (survives relaunch).
  private func selectThreadDraft(key: String?, depth: Int, draftKey: String?, draftText: String?) {
    defer { threadSheetKey = key; threadSheetDepth = depth }
    let newKey = draftKey ?? key
    guard composerKey != newKey else { return }
    let oldSlot = composerKey ?? Self.unattributedDraftKey, newSlot = newKey ?? Self.unattributedDraftKey
    if let draft = shell?.composerDraft, !draft.text.isEmpty || !draft.files.isEmpty { threadDrafts[oldSlot] = draft } else { threadDrafts.removeValue(forKey: oldSlot) }
    draftForwarder.switchKey(newKey)
    NavLog.diag("composer.draft.switch from=\(composerKey ?? "-") to=\(newKey ?? "-") memory=\(threadDrafts[newSlot] != nil) persistedChars=\(draftText?.count ?? 0)")
    composerKey = newKey
    if let saved = threadDrafts.removeValue(forKey: newSlot) {
      shell?.restoreComposerDraft(saved)
    } else {
      shell?.restoreComposerDraft(nil)
      if newKey != nil, let text = draftText, !text.isEmpty { shell?.setComposerText(text, files: nil) }
    }
  }

  /// iPad: turn the thread sheet into a full-page thread without telling the web layer.
  private func expandThread(reason: String) {
    if isPad, !nestedThreadSheets.isEmpty { expandNestedThread(); return }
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
    if nestedThreadSheets.last?.fullPage != nil { collapseNestedThread(); return }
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
    NavLog.diag("probe[\(reason)] hit=\(chain.joined(separator: " < ")) rootSubviews=\(rootSubs) backdrop=\(dashboardBackdrop != nil) sheetOpen=\(threadSheetOpen) presented=\(String(describing: (sheetRoot ?? container?.parent)?.presentedViewController.map { String(describing: type(of: $0)) })) container={\(container?.diagState ?? "-")}")
  }

  private func restoreShell() {
    guard threadSheetOpen, let container = container, let root = sheetRoot else { return }
    closeWebOverlay(reason: "restoreShell")
    threadSheetOpen = false
    draftForwarder.flush()  // sheet dismissed: whatever was typed goes to the web layer now, not after the debounce
    HitchProbe.mark("sheet.restore")
    HitchProbe.shared.stop(after: 1.5)
    NavLog.note("sheet.restore destinationReady=\(sheetDestinationReady) backdrop=\(dashboardBackdrop != nil)")
    NavLog.flash("sheet.restore destinationReady=\(sheetDestinationReady) backdrop=\(dashboardBackdrop != nil)") // navflash
    #if DEBUG
    DebugLog.shell("[sheet] restore")
    #endif
    HitchProbe.span("restore.detach") { sheetHost?.view.endEditing(true); sheetHost?.detachContent() }
    sheetHost = nil
    HitchProbe.span("restore.attach") { attachShell(container, to: root) }
    HitchProbe.span("restore.layout") { root.view.layoutIfNeeded() }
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
    let snapStart = CACurrentMediaTime()
    shellWebView?.takeSnapshot(with: nil) { [weak self, weak backdrop] _, snapError in
      snapshotFired = true
      NavLog.note("span name=reveal.takeSnapshot.latency ms=\(Int((CACurrentMediaTime() - snapStart) * 1000))")
      if let snapError { NavLog.diag("backdrop.takeSnapshot error=\(snapError)") }
      guard let self, let backdrop, !self.threadSheetOpen, self.dashboardBackdrop === backdrop else { NavLog.note("backdrop.keep sheetOpen=\(self?.threadSheetOpen ?? false)"); return }
      NavLog.note("backdrop.remove")
      NavLog.flash("backdrop.remove (snapshot of web view done; native snapshot cover goes away NOW) webFrame=\(String(describing: self.shellWebView?.frame))") // navflash
      backdrop.removeFromSuperview()
      self.dashboardBackdrop = nil
    }
  }

  func sheetPresentationControllerDidChangeSelectedDetentIdentifier(_ sheetPresentationController: UISheetPresentationController) {
    let activeHost = nestedThreadSheets.last?.host ?? sheetHost
    guard sheetPresentationController.presentedViewController === activeHost else { return }
    let id = sheetPresentationController.selectedDetentIdentifier
    let full = id == .large
    NavLog.note("sheet.detent id=\(id?.rawValue ?? "nil") full=\(full)")
    shell?.setThreadSheetFull(full)
  }

  /// Interactive dismissal committed (finger released past the threshold): tick once as the sheet starts to go.
  func presentationControllerWillDismiss(_ presentationController: UIPresentationController) {
    HitchProbe.mark("sheet.dismiss.commit")
    Haptics.lightImpact()
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    NavLog.note("sheet.swipeDismissed")
    NavLog.flash("sheet.swipeDismissed") // navflash
    NavLog.diag("sheet.swipeDismissed; will trigger navBack")
    if let entry = nestedThreadSheets.last, presentationController.presentedViewController === entry.host {
      finishNestedPop(entry, reveal: false)
    } else {
      restoreShell()
    }
    try? trigger("navBack", data: ProjectPayload(project: ""))
  }

  private struct ControlEvent: Encodable {
    let type = "control"
    let control: String
    let tap: Int
    let target: Bool
    let startedAt: Double
  }

  private var tapSerial = 0
  private var muteTap: CallTap?
  private var listenTap: CallTap?
  private var controllerState = CallState.none

  /// Same path for the live activity and the in-app card. Never predict that
  /// Just Listen has started or submitted text. Only the controller knows that.
  private func handleControl(_ action: String) -> Bool {
    guard action == "mute" || action == "listenOnly", controllerState.active,
          let startedAt = controllerState.startedAt else { return false }
    #if targetEnvironment(simulator)
    // Scripted fixture calls use the web-only CallIo and have no callEvent listener.
    if voiceCall.emit == nil && !ControlProbe.enabled { return false }
    #endif
    let mic = action == "mute"
    if mic && controllerState.micRetry && !voiceCall.inputBlocked { return false }
    if !mic && (controllerState.listenSending || listenTap?.pending == true) { return true }
    tapSerial += 1
    let target: Bool
    if mic {
      if let pending = muteTap, pending.pending { target = !pending.target }
      else { target = !(voiceCall.inputBlocked || (controllerState.muted && muteTap == nil)) }
      muteTap = CallTap(id: tapSerial, target: target)
      if target { voiceCall.blockInput() }
    } else {
      target = !controllerState.listenOnly
      listenTap = CallTap(id: tapSerial, target: target)
    }
    let event = ControlEvent(control: action, tap: tapSerial, target: target, startedAt: startedAt)
    defer { refreshControls() }
    do { try trigger("callEvent", data: event) }
    catch { controlFailed(event, reason: String(describing: error)); return true }
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
      self?.controlFailed(event, reason: "ack_timeout")
    }
    return true
  }

  private func controlFailed(_ event: ControlEvent, reason: String) {
    let mic = event.control == "mute"
    guard let tap = mic ? muteTap : listenTap, tap.id == event.tap, tap.pending else { return }
    if mic { muteTap?.failed = true } else { listenTap?.failed = true }
    CompanionVoiceCall.callLog.error("call_control_failed action=\(event.control, privacy: .public) tap=\(event.tap) reason=\(reason, privacy: .public)")
    refreshControls()
  }

  private func refreshControls() {
    let state = displayedCall()
    CallLockScreen.shared.sync(call: state)
    shell?.callControls.apply(state, localControl: true)
  }

  private func displayedCall() -> CallState {
    var state = controllerState
    guard state.active else { return state }
    if voiceCall.inputBlocked { state.muted = true }
    if let tap = muteTap {
      state.unmuting = tap.pending && !tap.target
      state.muted = voiceCall.inputBlocked && !state.unmuting
      if !state.showsResponseStatus && state.phase != "error" {
        if state.unmuting { state.phase = "starting"; state.label = "Unmuting…" }
        else if state.muted { state.phase = "paused"; state.label = "Muted" }
        else if state.phase == "paused" { state.phase = state.listenOnly ? "justListening" : "listening"; state.label = nil }
      }
      if tap.failed { state.error = "Microphone control failed. Tap the mic to retry." }
    }
    state.listenPending = listenTap?.pending == true
    if listenTap?.failed == true { state.error = "Just Listen did not confirm the change. Check the mode before retrying." }
    return state
  }

  private func receiveCall(_ state: CallState) -> CallState {
    // A nested sheet can finish applying an older set_mode after a newer one.
    if let incoming = state.sequence, let current = controllerState.sequence, incoming <= current {
      return displayedCall()
    }
    if state.startedAt != controllerState.startedAt || !state.active {
      muteTap = nil
      listenTap = nil
    }
    var next = state
    if let tap = listenTap {
      if state.listenTap == tap.id {
        listenTap?.confirmed = true
        listenTap?.failed = false
      } else {
        next.listenOnly = controllerState.listenOnly
        next.listenSending = controllerState.listenSending
        next.listenPreview = controllerState.listenPreview
        next.listenWords = controllerState.listenWords
      }
    }
    controllerState = next
    return displayedCall()
  }

  private let voiceCall = CompanionVoiceCall()
  @objc func callControl(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(CallControlArgs.self)
    CompanionVoiceCall.callLog.info("callControl received action=\(args.action, privacy: .public)")
    DispatchQueue.main.async { [weak self] in
      guard let self = self else { invoke.reject("Companion unavailable"); return }
      self.voiceCall.emit = { [weak self] event in
        if event.type == "state" && event.state == "error" { CallLockScreen.shared.nativeCallEnded(reason: "interrupt") }
        if event.type == "interruption" && event.state == "mic_lost" { CallLockScreen.shared.setMicLost(true) }
        if event.type == "interruption" && event.state == "recovered" { CallLockScreen.shared.setMicLost(false) }
        try? self?.trigger("callEvent", data: event)
      }
      self.voiceCall.onLevel = { [weak self] level in self?.shell?.setCallLevel(level) }
      if args.action == "start" { CallLockScreen.shared.nativeStartRequested() }
      let micCommand = ["pause", "resume", "releaseMute"].contains(args.action)
      let tap = micCommand ? args.text.flatMap { Int($0) } : nil
      if let tap {
        guard self.muteTap?.accepts(tap, target: args.action == "pause") == true else {
          invoke.reject("Superseded microphone control"); return
        }
        self.muteTap?.confirmed = true
        if args.action == "pause" && !self.voiceCall.inputBlocked { self.voiceCall.blockInput() }
        if args.action != "pause" { self.voiceCall.releaseInput() }
        if args.action == "releaseMute" { self.refreshControls(); invoke.resolve(); return }
      }
      self.voiceCall.control(args.action, text: args.text) { error in
        if tap != nil {
          if error != nil { self.voiceCall.blockInput(); self.muteTap?.failed = true }
          self.refreshControls()
        }
        if args.action == "stop" || (args.action == "start" && error != nil) { CallLockScreen.shared.nativeCallEnded(reason: args.action == "stop" ? "native_stop" : "start_failed") }
        if let error = error { invoke.reject(error) } else { invoke.resolve() }
      }
    }
  }

  private var shell: ShellViewController?
  private var container: ShellContainerViewController?
  private var attempts = 0
  private var preview: PreviewViewController?
  private var imageViewer: ImageViewerViewController?
  private var pdfViewer: PdfViewerViewController?

  @objc public override func load(webview: WKWebView) {
    NavLog.forward = { [weak self] lines in try? self?.trigger("diagBatch", data: DiagBatchPayload(lines: lines)) }
    wireCallLockScreen()
    DispatchQueue.main.async { [weak self] in self?.install(webview) }
  }

  /// Lock screen / Dynamic Island call buttons take EXACTLY the in-app native button path (`shell.onThreadAction`), so the JS controller ends the call
  /// with reason `user`. Safety net: if the call is still showing 2 s after a hang-up was forwarded (JS unresponsive), force the native stop.
  private func wireCallLockScreen() {
    let lock = CallLockScreen.shared
    lock.onHangUp = { [weak self] in
      guard let self else { return }
      self.shell?.onThreadAction?("hangup")
      DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
        guard let self, lock.isShowing else { return }
        let line = "lockscreen hangup forced_native_stop"
        CompanionVoiceCall.callLog.error("\(line, privacy: .public)")
        CallDiagnosticsFile.append(line)
        self.voiceCall.control("stop", text: nil) { _ in }
        lock.callEnded(reason: "forced_native_stop")
      }
    }
    lock.onToggleMute = { [weak self] in self?.shell?.onThreadAction?("mute") }
    lock.endStaleActivities()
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
    let splitHandler = FreddaiSplitHandler()
    splitHandler.shell = shell
    diagController.removeScriptMessageHandler(forName: "freddaiSplit")
    diagController.add(splitHandler, name: "freddaiSplit")
    // The phone folded (or split view was turned off) while a preview was in the pane: carry on full screen, the tunnel stays up.
    shell.onPaneEvicted = { [weak self] controller in
      guard let self, let preview = controller as? PreviewViewController, self.preview === preview else { return }
      preview.embedded = false
      preview.onCloseEmbedded = nil
      guard let top = TopPresenter.topMost(from: self.manager.viewController) else { preview.dismissSilently(); self.preview = nil; try? self.trigger("previewDismissed", data: [String: String]()); return }
      top.present(preview, animated: false)
    }
    shell.onDashboardAction = { [weak self] action in
      NavLog.note("dashboardAction action=\(action.action) project=\(action.project)")
      try? self?.trigger("dashboardAction", data: action)
    }
    draftForwarder.emit = { [weak self] updates in
      for update in updates {
        do { try self?.trigger("composerDraft", data: update); NavLog.diag("composer.draft.emit thread=\(update.thread) chars=\(update.text.count)") }
        catch { NavLog.diag("composer.draft.emit FAILED thread=\(update.thread) error=\(error)") }
      }
    }
    shell.onComposerTextChanged = { [weak self] text in self?.draftForwarder.textChanged(text) }
    shell.onComposerResigned = { [weak self] in self?.draftForwarder.flush() }
    shell.onSend = { [weak self] text, files, steer in
      self?.draftForwarder.sent()
      NavLog.diag("composerSend start chars=\(text.count) files=\(files.count) steer=\(steer)")
      do { try self?.trigger("composerSend", data: ComposerSendPayload(steer: steer, text: text, files: files)) }
      catch { NavLog.diag("composerSend trigger FAILED error=\(error)") }
    }
    shell.onCallFiles = { [weak self] files in
      NavLog.diag("callAttach files=\(files.count)")
      do { try self?.trigger("threadAction", data: ThreadActionPayload(action: "callAttach", files: files)) }
      catch { NavLog.diag("callAttach trigger FAILED error=\(error)") }
    }
    shell.onCallAttachmentAction = { [weak self] action, path in
      let name = action == "retry" ? "callAttachRetry" : "callAttachRemove"
      do { try self?.trigger("threadAction", data: ThreadActionPayload(action: name, path: path)) }
      catch { CompanionVoiceCall.callLog.error("threadAction trigger failed action=\(name, privacy: .public): \(String(describing: error), privacy: .public)") }
    }
    shell.onVoiceRecorded = { [weak self] path, durationMs, text, files, send, id in
      try? self?.trigger("voiceRecorded", data: VoiceRecordedPayload(path: path, durationMs: durationMs, text: text, files: files, send: send, id: id))
    }
    shell.onVoiceError = { [weak self] message in
      try? self?.trigger("voiceError", data: VoiceErrorPayload(message: message))
    }
    shell.onConnectionTap = { [weak self] in
      try? self?.trigger("connectionTap", data: EmptyPayload())
    }
    shell.onConnectionRetry = { [weak self] in
      NavLog.diag("dashboard.offline.retry tapped")
      try? self?.trigger("connectionRetry", data: EmptyPayload())
    }
    shell.onThreadAction = { [weak self] action in
      if self?.handleControl(action) == true { return }
      if action == "expand" { self?.expandThread(reason: "button"); return }
      if action == "collapse" { self?.collapseThread(reason: "button"); return }
      if action == "call" { CompanionVoiceCall.callLog.info("native call button tapped; emitting threadAction") }
      do { try self?.trigger("threadAction", data: ThreadActionPayload(action: action)) }
      catch { CompanionVoiceCall.callLog.error("threadAction trigger failed action=\(action, privacy: .public): \(String(describing: error), privacy: .public)") }
    }
    shell.onThreadRename = { [weak self] title in
      NavLog.note("threadRename chars=\(title.count)")
      do { try self?.trigger("threadAction", data: ThreadActionPayload(action: "rename", title: title)) }
      catch { CompanionVoiceCall.callLog.error("threadRename trigger failed: \(String(describing: error), privacy: .public)") }
    }
    shell.onNewThread = { [weak self] in
      NavLog.diag("shell.newThread tapped")
      try? self?.trigger("newThread", data: ProjectPayload(project: ""))
    }
    let nav = UINavigationController(navigationBarClass: PassthroughNavigationBar.self, toolbarClass: nil)
    nav.setViewControllers([shell], animated: false)
    nav.setNavigationBarHidden(true, animated: false)

    let container = ShellContainerViewController(content: nav)
    shell.onBack = { [weak self] in try? self?.trigger("navBack", data: ProjectPayload(project: "")) }
    shell.onSelectCommander = { [weak self] fresh in
      NavLog.note("homeTab.select commander fresh=\(fresh)")
      try? self?.trigger("selectThread", data: ThreadIdPayload(id: fresh ? "commander:new" : "commander:open"))
    }
    shell.onShowDashboard = { [weak self] in
      NavLog.note("homeTab.select dashboard")
      try? self?.trigger("dashboard", data: ProjectPayload(project: ""))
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
    self.container = container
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
      guard let self else { invoke.reject("Native shell unavailable"); return }
      self.container?.view.window?.overrideUserInterfaceStyle = args.forceLight == true ? .light : .unspecified
      let mode: ShellMode = args.mode == "conversation" ? .conversation : args.mode == "commander" ? .commander : args.mode == "new" ? .new : args.mode == "project" ? .project : args.mode == "dashboard" ? .dashboard : args.mode == "callReview" ? .callReview : args.mode == "board" ? .board : .other
      NavLog.startMainThreadWatchdog()
      ResourceLog.start()
      #if targetEnvironment(simulator)
      if ControlProbe.enabled && (mode == .conversation || mode == .commander) && !ControlProbe.started {
        ControlProbe.started = true
        DispatchQueue.main.asyncAfter(deadline: .now()+2) { self.shell?.onThreadAction?("call") }
      }
      #endif
      if let call = args.call { ResourceLog.callActive = call.active }
      NavLog.flash("mode.received mode=\(args.mode) threadSheet=\(args.threadSheet ?? false) depth=\(args.threadSheetDepth ?? 0) sheetOpen=\(self.threadSheetOpen) nested=\(self.nestedThreadSheets.count)") // navflash
      NavLog.note("mode.received mode=\(args.mode) threadSheet=\(args.threadSheet ?? false) back=\(args.back ?? false) sheetOpen=\(self.threadSheetOpen) presented=\(self.container?.parent?.presentedViewController != nil)")
      let wantsSheet = args.threadSheet == true && (mode == .conversation || mode == .commander || mode == .new || mode == .project || mode == .callReview || mode == .board)
      let depth = wantsSheet ? min(3, max(1, args.threadSheetDepth ?? 1)) : 0
      let applyMode = {
        self.selectThreadDraft(key: args.threadSheetKey, depth: depth, draftKey: args.draftKey, draftText: args.draftText)
        HitchProbe.span("setMode.apply mode=\(args.mode)") { self.shell?.apply(mode: mode, title: mode == .callReview ? "Review command" : args.title, placeholder: args.placeholder, back: args.back ?? false, threadSheet: wantsSheet, call: self.receiveCall(args.call ?? .none), composerHidden: args.composerHidden ?? false) }
        if !wantsSheet {
          self.sheetDestinationReady = true
          self.revealSheetDestination()
        }
        self.revealNestedThread()
        invoke.resolve()
      }
      let updateRoot = {
        if wantsSheet {
          self.openThreadSheet()
        } else {
          self.resetExpanded("setMode threadSheet=false mode=\(args.mode)")
          if self.threadSheetOpen, let host = self.sheetHost {
            self.closeWebOverlay(reason: "setMode dismisses thread sheet")
            host.dismiss(animated: true) { [weak self] in self?.restoreShell() }
          }
        }
        applyMode()
      }
      let nestedCount = max(0, depth - 1)
      if nestedSheetTransitioning {
        // Use the newest mode after the UIKit dismissal completes.
        pendingThreadMode?.resolve()
        pendingThreadMode = invoke
        return
      }
      if nestedCount < nestedThreadSheets.count {
        nestedSheetTransitioning = true
        closeWebOverlay(reason: "popNestedThread")
        popNestedThreads(to: nestedCount) {
          self.nestedSheetTransitioning = false
          if nestedCount == 0 { updateRoot() } else { applyMode() }
          let pending = self.pendingThreadMode
          self.pendingThreadMode = nil
          if let pending { try? self.setMode(pending) }
        }
      } else if nestedCount > nestedThreadSheets.count {
        closeWebOverlay(reason: "pushNestedThread")
        if pushNestedThread() { applyMode() }
        else { invoke.reject("Could not present the linked thread sheet") }
      } else if nestedCount == 0 {
        updateRoot()
      } else {
        applyMode()
      }
      NavLog.diag("setMode resolved mode=\(args.mode)")
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in self?.probeTouchBlockers("1s after mode=\(args.mode) threadSheet=\(args.threadSheet ?? false)") }
    }
  }

  @objc func setConnection(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetConnectionArgs.self)
    DispatchQueue.main.async { [weak self] in
      self?.shell?.setConnection(state: args.state, message: args.message, detail: args.detail)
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
      self?.draftForwarder.textChanged(args.text)
      invoke.resolve()
    }
  }

  /// Web-requested haptic tick (`kind`: selection | light | success | warning | error). Fire-and-forget: resolves immediately.
  @objc func haptic(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(HapticArgs.self)
    DispatchQueue.main.async { Haptics.play(args.kind) }
    invoke.resolve()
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
      if let preview = self.preview, preview.presentingViewController != nil || preview.embedded {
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
      preview.onOpenExternal = { [weak self] path in
        try? self?.trigger("previewOpenExternal", data: PreviewOpenExternalPayload(path: path))
      }
      preview.onDeepLink = { [weak self] url in
        try? self?.trigger("deepLink", data: DeepLinkPayload(url: url.absoluteString))
      }
      self.preview = preview
      // Split view: the preview opens in the workspace pane, beside the conversation that shared it.
      if let shell = self.shell, shell.splitState.active {
        preview.embedded = true
        preview.onCloseEmbedded = { [weak shell, weak preview] in if let preview, shell?.paneContent === preview { shell?.removePaneContent() } }
        if shell.showInPane(preview) { invoke.resolve(); return }
        preview.embedded = false
        preview.onCloseEmbedded = nil
      }
      top.present(preview, animated: true) { invoke.resolve() }
    }
  }

  @objc func previewStatus(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(PreviewStatusArgs.self)
    DispatchQueue.main.async { [weak self] in
      if let expected = args.onlyIfShowing { self?.preview?.clearStatus(ifShowing: expected) }
      else { self?.preview?.setStatus(message: args.message, error: args.error) }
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
  /// The web layer's own bottom sheets, hosted in a real iOS sheet (WebSheetViewController.swift).
  private var webSheet: WebSheetHost?

  private func openWebSheet(locked: Bool) -> String? {
    guard webOverlay == nil else { return "overlay-open" }
    guard let shell, let root = manager.viewController else { return "shell-not-ready" }
    let host = webSheet ?? WebSheetHost(shell: shell) { [weak self] reason in
      try? self?.trigger("webOverlayClosed", data: WebOverlayClosedPayload(reason: reason))
    }
    webSheet = host
    return host.open(from: root, locked: locked)
  }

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
    guard let overlay = webOverlay else {
      guard webSheet?.abandon() == true else { return false }
      NavLog.diag("webSheet.closedByNative reason=\(reason)")
      try? trigger("webOverlayClosed", data: WebOverlayClosedPayload(reason: reason))
      return true
    }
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
      if args.open, args.sheet == true {
        if let reason = self.openWebSheet(locked: args.locked ?? false) {
          NavLog.diag("webSheet.failed reason=\(reason)")
          invoke.reject("Couldn't open the sheet: \(reason)")
        } else {
          invoke.resolve(EmptyPayload())
        }
      } else if args.open {
        self.openWebOverlay { error in
          if let error { invoke.reject(error) } else { invoke.resolve(EmptyPayload()) }
        }
      } else if self.webOverlay == nil, let sheet = self.webSheet {
        sheet.close { invoke.resolve(EmptyPayload()) }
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

  /// Resolves `{state, detail?, subscribed?, created?, deleted?}` (see CloudPush.swift). Never touches CloudKit unless the
  /// build is entitled for the container (`cloudKitNotEnabled` otherwise).
  @objc func reconcileCloudPush(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(ReconcileCloudPushArgs.self)
    Task { invoke.resolve(await CloudPush.reconcile(pairs: args.pairs)) }
  }

  /// Resolves `{thread}` (or `{thread: null}`) and clears it.
  @objc func consumePendingNotification(_ invoke: Invoke) {
    DispatchQueue.main.async { invoke.resolve(PendingNotificationPayload(thread: PushNotifications.shared.consumePending())) }
  }

  // MARK: Show and tell (screen recording / Photos video)

  private lazy var showAndTell: ShowAndTellRecorder = {
    let recorder = ShowAndTellRecorder()
    recorder.emit = { [weak self] payload in
      do { try self?.trigger("show-and-tell-recording-state", data: payload) }
      catch { NSLog("showandtell.state_failed %@", error.localizedDescription) }
    }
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
    struct Options: Decodable { let preview: String? }
    let options = try invoke.parseArgs(Options.self)
    DispatchQueue.main.async { [weak self] in
      guard let self else { invoke.reject("The native shell is not ready."); return }
      if let path = options.preview {
        do { try self.showAndTell.preview(path); invoke.resolve() }
        catch { invoke.reject(error.localizedDescription) }
        return
      }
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

  @objc func setWidgetBoards(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetWidgetBoardsArgs.self)
    do { invoke.resolve(WidgetBoardsResult(changed: try WidgetBoardsStore.write(json: args.json))) }
    catch { invoke.reject("Widget boards snapshot failed: \(error.localizedDescription)") }
  }

  @objc func setCallPresence(_ invoke: Invoke) throws {
    let args = try invoke.parseArgs(SetCallPresenceArgs.self)
    let thread = args.threadId.flatMap { $0.isEmpty ? nil : $0 }
    PushNotifications.inCallThread = thread
    NSLog("[push] call_presence.native_set thread=%@", thread ?? "nil")
    invoke.resolve()
  }

  @objc func clearWidgetBoards(_ invoke: Invoke) throws {
    do { try WidgetBoardsStore.clear(); invoke.resolve(WidgetBoardsResult(changed: true)) }
    catch { invoke.reject("Widget boards clear failed: \(error.localizedDescription)") }
  }
}

struct SetWidgetBoardsArgs: Decodable { let json: String }
struct SetCallPresenceArgs: Decodable { let threadId: String? }
struct WidgetBoardsResult: Encodable { let changed: Bool }

@_cdecl("init_plugin_native_shell")
func initPlugin() -> Plugin {
  let plugin = NativeShellPlugin()
  plugin.wirePushNotifications()
  return plugin
}
