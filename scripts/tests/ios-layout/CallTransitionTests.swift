import XCTest
import UIKit
import WebKit

/// Start / hang-up morph on the real ShellViewController (hosted in a window, animations ON): the overlay appears on each active flip, travels between the
/// header phone and the bottom call bar, and every exit path (landing, rapid flips, cancel) leaves no overlay and the real views at their final alpha.
/// Frames are written to $FREDDAI_TRANSITION_DIR (default /tmp/call-transition) when set.
final class CallTransitionTests: XCTestCase {
  private let size = CGSize(width: 393, height: 852)

  private struct Host { let window: UIWindow; let shell: ShellViewController }

  @MainActor private func makeHost() -> Host {
    // A stored Master Chief tab (written by other tests) would start the shell behind the launch cover.
    UserDefaults.standard.removeObject(forKey: "dashboard.selectedPage")
    let web = WKWebView(frame: .zero)
    let shell = ShellViewController(webView: web)
    let nav = UINavigationController(rootViewController: shell)
    nav.additionalSafeAreaInsets = UIEdgeInsets(top: 0, left: 0, bottom: 34, right: 0)
    let window: UIWindow
    if let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first { window = UIWindow(windowScene: scene); window.frame = CGRect(origin: .zero, size: size) }
    else { window = UIWindow(frame: CGRect(origin: .zero, size: size)) }
    window.rootViewController = nav
    window.makeKeyAndVisible()
    nav.view.frame = window.bounds
    nav.view.layoutIfNeeded()
    shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: .none)
    spin(0.3)
    return Host(window: window, shell: shell)
  }

  private var active: CallState { CallState(active: true, startedAt: Date().timeIntervalSince1970 * 1000 - 5_000, muted: false, phase: "listening") }

  private func spin(_ seconds: TimeInterval) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }
  private func overlays(_ window: UIWindow) -> [UIView] { window.subviews.filter { $0.accessibilityIdentifier == CallTransitionAnimator.overlayID } }

  private func snap(_ host: Host, _ name: String) {
    guard let dir = ProcessInfo.processInfo.environment["FREDDAI_TRANSITION_DIR"] else { return }
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let img = UIGraphicsImageRenderer(bounds: host.window.bounds).image { ctx in (host.window.layer.presentation() ?? host.window.layer).render(in: ctx.cgContext) }
    try? img.pngData()?.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
  }

  @MainActor func testStartAndHangUpOverlayTravelsAndCleansUp() throws {
    try XCTSkipIf(Motion.reduced, "Reduce Motion is on: the transition is an in-place crossfade with no travelling overlay")
    let host = makeHost()
    let w = host.window, shell = host.shell
    let phone = try XCTUnwrap(CallTransitionAnimator.startControlFrame(in: w, navigationBar: (w.rootViewController as? UINavigationController)?.navigationBar, rightItemCount: shell.navigationItem.rightBarButtonItems?.count ?? 1), "header phone (call-phone) not found in the window tree")
    snap(host, "0-idle")
    shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: active)
    // Start: overlay exists and begins at the phone's frame.
    var seen: [CGRect] = []
    for (i, t) in [0.02, 0.1, 0.1, 0.1, 0.15].enumerated() {
      spin(t)
      if let o = overlays(w).first { seen.append(o.layer.presentation()?.frame ?? o.frame); snap(host, "start-\(i + 1)") }
    }
    XCTAssertFalse(seen.isEmpty, "no overlay during start")
    let pill = shell.callPillBar.pill
    let pillFrame = pill.convert(pill.bounds, to: w)
    XCTAssertLessThan(abs((seen.first?.midY ?? 0) - phone.midY), 120, "overlay did not start near the header phone: \(seen.first ?? .zero) vs \(phone)")
    spin(0.6)
    XCTAssertTrue(overlays(w).isEmpty, "overlay leaked after start")
    XCTAssertEqual(pill.alpha, 1, accuracy: 0.001, "pill not revealed after landing")
    XCTAssertGreaterThan(pillFrame.midY, w.bounds.height * 0.8)
    snap(host, "start-done")
    print("TRANSITIONFACT start phone=\(phone) overlayFrames=\(seen) pill=\(pillFrame)")

    // Hang up.
    shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: .none)
    var seenEnd: [CGRect] = []
    for (i, t) in [0.02, 0.08, 0.08, 0.08, 0.1].enumerated() {
      spin(t)
      if let o = overlays(w).first { seenEnd.append(o.layer.presentation()?.frame ?? o.frame); snap(host, "end-\(i + 1)") }
    }
    XCTAssertFalse(seenEnd.isEmpty, "no overlay during end")
    spin(0.6)
    XCTAssertTrue(overlays(w).isEmpty, "overlay leaked after end")
    XCTAssertEqual(pill.alpha, 1, accuracy: 0.001)
    snap(host, "end-done")
    print("TRANSITIONFACT end overlayFrames=\(seenEnd)")
  }

  @MainActor func testRapidFlipsLeaveNoOverlayAndRealViewsVisible() throws {
    try XCTSkipIf(Motion.reduced, "Reduce Motion is on: no overlay is created, so there is nothing to interrupt")
    let host = makeHost()
    let w = host.window, shell = host.shell
    for _ in 0..<5 {
      shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: active)
      spin(0.08)
      shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: .none)
      spin(0.08)
    }
    XCTAssertLessThanOrEqual(overlays(w).count, 1, "more than one overlay in flight")
    spin(0.8)
    XCTAssertTrue(overlays(w).isEmpty, "overlay leaked after rapid flips")
    XCTAssertEqual(shell.callPillBar.pill.alpha, 1, accuracy: 0.001, "pill stuck transparent")
    // End on active, interrupt with cancel: still clean.
    shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: active)
    spin(0.1)
    XCTAssertEqual(overlays(w).count, 1)
    NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
    spin(0.05)
    XCTAssertTrue(overlays(w).isEmpty, "overlay survived backgrounding")
    XCTAssertEqual(shell.callPillBar.pill.alpha, 1, accuracy: 0.001)
  }

  @MainActor func testRepeatedStateWithoutFlipStartsNoTransition() throws {
    let host = makeHost()
    host.shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: active)
    spin(0.8)
    host.shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: active)
    spin(0.05)
    XCTAssertTrue(overlays(host.window).isEmpty, "re-sent state must not animate")
  }

  /// Slow, visible start -> hold -> hang-up -> hold cycle on the simulator display (the window is attached to the real scene) so it can be screen-recorded.
  @MainActor func testVisibleCycleForRecording() throws {
    let host = makeHost()
    spin(1.0)
    for _ in 0..<2 {
      host.shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: active)
      spin(1.5)
      host.shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: .none)
      spin(1.5)
    }
    XCTAssertTrue(overlays(host.window).isEmpty)
  }

  private var inlineActive: CallState { var c = active; c.inline = true; return c }

  /// Thread mode: the big inline call card is the destination, and the composer / card / pill alphas are always back at 1.
  @MainActor func testThreadCardIsTheDestinationAndAlphasAlwaysRestore() throws {
    try XCTSkipIf(Motion.reduced, "Reduce Motion is on: crossfade in place, no overlay")
    let host = makeHost()
    let w = host.window, shell = host.shell
    shell.apply(mode: .conversation, title: "T", placeholder: "P", call: .none)
    spin(0.4)
    XCTAssertEqual(shell.composer.alpha, 1, accuracy: 0.001)
    shell.apply(mode: .conversation, title: "T", placeholder: "P", call: inlineActive)
    spin(0.1)
    XCTAssertEqual(overlays(w).count, 1, "no overlay on start in a thread")
    XCTAssertEqual(shell.callControls.alpha, 0, accuracy: 0.001, "card must stay invisible during flight")
    XCTAssertGreaterThan(shell.callPillBar.pill.alpha, -0.001)
    spin(0.8)
    XCTAssertTrue(overlays(w).isEmpty, "overlay leaked after start")
    XCTAssertEqual(shell.callControls.alpha, 1, accuracy: 0.001, "card not revealed after landing")
    XCTAssertEqual(shell.callPillBar.pill.alpha, 1, accuracy: 0.001, "pill not revealed after landing")
    // Hang up: the composer layout reveals fades in; never left below 1.
    shell.apply(mode: .conversation, title: "T", placeholder: "P", call: .none)
    spin(0.05)
    XCTAssertEqual(overlays(w).count, 1, "no overlay on hang-up in a thread")
    XCTAssertLessThan(shell.composer.layer.presentation()?.opacity ?? 1, 0.5, "composer must start hidden during the flight (presentation value; the delayed fade-in already holds the final model alpha)")
    spin(0.8)
    XCTAssertTrue(overlays(w).isEmpty, "overlay leaked after end")
    XCTAssertEqual(shell.composer.alpha, 1, accuracy: 0.001, "composer left below alpha 1 after hang-up")
    // Interrupt a hang-up with the app going to the background: composer must be restored immediately.
    shell.apply(mode: .conversation, title: "T", placeholder: "P", call: inlineActive)
    spin(0.6)
    shell.apply(mode: .conversation, title: "T", placeholder: "P", call: .none)
    spin(0.05)
    NotificationCenter.default.post(name: UIApplication.didEnterBackgroundNotification, object: nil)
    spin(0.05)
    XCTAssertTrue(overlays(w).isEmpty)
    XCTAssertEqual(shell.composer.alpha, 1, accuracy: 0.001, "composer not restored after backgrounding mid-flight")
    XCTAssertEqual(shell.callControls.alpha, 1, accuracy: 0.001)
    // Rapid flips in a thread.
    for _ in 0..<4 {
      shell.apply(mode: .conversation, title: "T", placeholder: "P", call: inlineActive)
      spin(0.07)
      shell.apply(mode: .conversation, title: "T", placeholder: "P", call: .none)
      spin(0.07)
    }
    spin(1.0)
    XCTAssertTrue(overlays(w).isEmpty, "overlay leaked after rapid thread flips")
    XCTAssertEqual(shell.composer.alpha, 1, accuracy: 0.001)
    XCTAssertEqual(shell.callControls.alpha, 1, accuracy: 0.001)
    XCTAssertEqual(shell.callPillBar.pill.alpha, 1, accuracy: 0.001)
  }

  /// Prints the thread-start overlay's presentation frame over time (diagnostics for the card flight).
  @MainActor func testThreadStartFrameProgress() throws {
    try XCTSkipIf(Motion.reduced, "Reduce Motion is on")
    let host = makeHost()
    host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: .none)
    spin(0.4)
    host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: inlineActive)
    var lines: [String] = []
    for i in 0..<14 {
      if let o = overlays(host.window).first, let p = o.layer.presentation() { lines.append("t=\(i * 40)ms frame=\(p.frame) r=\(p.cornerRadius) bg=\(String(describing: o.backgroundColor?.cgColor.alpha))") } else { lines.append("t=\(i * 40)ms no overlay") }
      spin(0.04)
    }
    print("TRANSITIONFACT progress\n" + lines.joined(separator: "\n"))
  }
}
