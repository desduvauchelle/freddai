import UIKit
import WebKit

/// Native -> web liveness check. Every 2s (while the app is active) it evaluates a trivial script in the WKWebView and waits for the reply.
/// No reply within 3s logs `web.unresponsive Ns` once per episode; the next reply logs `web.recovered`. A ping that fails (for example the
/// web content process was terminated) logs `web.ping.failed` with the WebKit error, once per episode. These lines go to NavLog's persisted
/// diag file, so a hung web layer (which cannot forward anything itself) is still reported to the Mac on the next launch.
final class WebHeartbeat {
  static let shared = WebHeartbeat()
  private weak var webView: WKWebView?
  private var started = false
  private var seq = 0
  /// The ping in flight: its id and when it was sent. At most one at a time, so a hung page never piles up scripts.
  private var outstanding: (id: Int, sent: Date)?
  private var unresponsiveSince: Date?
  private var failing = false
  private var answeredCount = 0
  private var lastSummary = "none"
  private var paused = false
  private var goneLogged = false
  private static let pingScript = "(function(){try{return (window.__freddaiDiag&&window.__freddaiDiag.summary)?String(window.__freddaiDiag.summary()):'nodiag'}catch(e){return 'diagerr '+e}})()"

  /// Main queue only.
  func start(_ webView: WKWebView) {
    self.webView = webView
    guard !started else { return }
    started = true
    NavLog.diag("web.heartbeat started interval=2s")
    schedule()
  }

  private func schedule() {
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { [weak self] in self?.tick() }
  }

  private func tick() {
    guard webView != nil else {
      if !goneLogged { goneLogged = true; NavLog.diag("web.heartbeat stopped reason=webview_gone") }
      return  // no reschedule: the web view is gone
    }
    defer { schedule() }
    guard let webView else { return }
    let appState = UIApplication.shared.applicationState
    if appState != .active {
      if !paused { paused = true; NavLog.diag("web.heartbeat paused state=\(appState == .background ? "background" : "inactive")") }
      return
    }
    if paused { paused = false; NavLog.diag("web.heartbeat resumed") }
    guard outstanding == nil else { return }
    seq += 1
    let id = seq, sent = Date()
    outstanding = (id, sent)
    webView.evaluateJavaScript(Self.pingScript) { [weak self] result, error in self?.answered(id, sent: sent, result: result, error: error) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 3) { [weak self] in
      guard let self, self.outstanding?.id == id, self.unresponsiveSince == nil else { return }
      // Backgrounded while waiting: WebKit may suspend the page, which is not a hang.
      guard UIApplication.shared.applicationState == .active else { self.outstanding = nil; return }
      self.unresponsiveSince = sent
      NavLog.diag("web.unresponsive \(Int(Date().timeIntervalSince(sent).rounded()))s ping=\(id) summary=\(self.lastSummary) lastNote=\(NavLog.lastNote)")
    }
  }

  private func answered(_ id: Int, sent: Date, result: Any?, error: Error?) {
    guard outstanding?.id == id else { return }
    outstanding = nil
    if error == nil {
      if let text = result as? String { lastSummary = String(text.replacingOccurrences(of: "\n", with: " ").prefix(300)) }
      answeredCount += 1
      if answeredCount % 5 == 0 { NavLog.diag("web.heartbeat alive n=\(answeredCount) summary=\(lastSummary)") }
    }
    if let since = unresponsiveSince {
      unresponsiveSince = nil
      NavLog.diag("web.recovered after \(Int(Date().timeIntervalSince(since).rounded()))s ping=\(id)")
    }
    if let error = error as NSError? {
      if !failing { failing = true; NavLog.diag("web.ping.failed domain=\(error.domain) code=\(error.code) \(error.localizedDescription)") }
    } else if failing {
      failing = false
      NavLog.diag("web.ping.ok again")
    }
  }
}
