import XCTest
import UIKit

/// Renders the in-thread call controls the way ShellViewController hosts them (full-width, pinned to the view bottom, content behind it)
/// inside the real host app window, measures the frames and writes screenshots to $FREDDAI_CALL_CONTROLS_DIR (default /tmp).
final class CallControlsRenderTests: XCTestCase {
  private let longError = "Call replies: live updates unavailable (thread_reply: the Mac's background host is too old for live call replies. Reopen Freddai on your Mac to update it.); replies may arrive up to 2 s late."

  private func window() throws -> UIWindow {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    return try XCTUnwrap(scene.windows.first)
  }

  private func state(_ build: (inout CallState) -> Void) -> CallState {
    var s = CallState(active: true, startedAt: Date().timeIntervalSince1970 * 1000 - 134_000, muted: false, phase: "listening")
    s.inline = true; s.modelLabel = "GPT-6.2-Astra · Smart"; s.speakable = true; s.speak = true
    build(&s)
    return s
  }

  @MainActor
  private func render(_ name: String, style: UIUserInterfaceStyle, _ call: CallState) throws {
    let win = try window()
    let host = UIViewController()
    host.overrideUserInterfaceStyle = style
    let previous = win.rootViewController
    win.rootViewController = host
    win.overrideUserInterfaceStyle = style
    host.view.backgroundColor = ComposerView.threadBackground
    // Fake thread content running behind the footer, like the web view does.
    let scroll = UIScrollView(); scroll.translatesAutoresizingMaskIntoConstraints = false
    let text = UILabel(); text.numberOfLines = 0; text.translatesAutoresizingMaskIntoConstraints = false
    text.text = (1...40).map { "Message line \($0): the quick brown fox jumps over the lazy dog and keeps going." }.joined(separator: "\n\n")
    text.font = .systemFont(ofSize: 16); text.textColor = .label
    scroll.addSubview(text)
    host.view.addSubview(scroll)
    let controls = CallControlsView()
    controls.translatesAutoresizingMaskIntoConstraints = false
    controls.apply(call)
    let fitW = host.view.bounds.width > 0 ? host.view.bounds.width : 402
    let detachedFit = controls.systemLayoutSizeFitting(CGSize(width: fitW, height: UIView.layoutFittingCompressedSize.height), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height
    controls.isHidden = true
    host.view.addSubview(controls)
    let hiddenFitBeforeLayout = controls.systemLayoutSizeFitting(CGSize(width: fitW, height: UIView.layoutFittingCompressedSize.height), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height
    controls.isHidden = false
    NSLayoutConstraint.activate([
      scroll.leadingAnchor.constraint(equalTo: host.view.leadingAnchor), scroll.trailingAnchor.constraint(equalTo: host.view.trailingAnchor),
      scroll.topAnchor.constraint(equalTo: host.view.topAnchor), scroll.bottomAnchor.constraint(equalTo: host.view.bottomAnchor),
      text.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 20), text.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -20),
      text.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 120), text.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
      text.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -40),
      controls.leadingAnchor.constraint(equalTo: host.view.leadingAnchor), controls.trailingAnchor.constraint(equalTo: host.view.trailingAnchor),
      controls.bottomAnchor.constraint(equalTo: host.view.bottomAnchor),
    ])
    controls.apply(call)
    host.view.layoutIfNeeded()
    let fit = controls.systemLayoutSizeFitting(CGSize(width: host.view.bounds.width, height: UIView.layoutFittingCompressedSize.height), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height
    print("CCFACT \(name) detachedFit=\(detachedFit) hiddenFitBeforeLayout=\(hiddenFitBeforeLayout) screen=\(host.view.bounds.size) safeBottom=\(host.view.safeAreaInsets.bottom) controlsFrame=\(controls.frame) fitHeight=\(fit) controlsSafeBottom=\(controls.safeAreaInsets.bottom)")
    for id in ["call-mute", "call-speak", "call-listen", "call-end", "call-model", "call-phase", "call-listen-preview"] {
      if let v = Self.find(controls, id) { print("CCFACT \(name) \(id) frame=\(v.convert(v.bounds, to: host.view)) alpha=\(v.alpha)") }
    }
    RunLoop.main.run(until: Date().addingTimeInterval(0.6))
    let dir = ProcessInfo.processInfo.environment["FREDDAI_CALL_CONTROLS_DIR"] ?? "/tmp"
    let png = UIGraphicsImageRenderer(bounds: win.bounds).image { _ in win.drawHierarchy(in: win.bounds, afterScreenUpdates: true) }
    try? png.pngData()?.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
    let a = XCTAttachment(image: png); a.name = name; a.lifetime = .keepAlways; add(a)
    // Everything inside the controls stays inside the screen and above the physical bottom edge.
    for id in ["call-mute", "call-end", "call-model"] {
      if let v = Self.find(controls, id) {
        let f = v.convert(v.bounds, to: host.view)
        XCTAssertLessThanOrEqual(f.maxY, host.view.bounds.height - host.view.safeAreaInsets.bottom + 0.5, "\(name): \(id) overlaps the home-indicator area")
        XCTAssertGreaterThanOrEqual(f.minX, 0); XCTAssertLessThanOrEqual(f.maxX, host.view.bounds.width)
      }
    }
    controls.removeFromSuperview()
    win.rootViewController = previous
  }

  private static func find(_ v: UIView, _ id: String) -> UIView? {
    if v.accessibilityIdentifier == id { return v }
    for s in v.subviews { if let f = find(s, id) { return f } }
    return nil
  }

  @MainActor func testRenderCallControlsStates() throws {
    var err = state { $0.phase = "error"; $0.label = "Error"; $0.error = self.longError; $0.canRetry = true }
    err.listenWords = 0
    try render("dark-error", style: .dark, err)
    try render("dark-listening", style: .dark, state { $0.label = "Listening" })
    try render("light-listening", style: .light, state { $0.label = "Listening" })
    try render("dark-muted", style: .dark, state { $0.muted = true; $0.phase = "paused"; $0.label = "Muted" })
    try render("dark-justlisten", style: .dark, state { $0.listenOnly = true; $0.phase = "justListening"; $0.listenWords = 12; $0.listenPreview = "and then remind me to call the plumber" })
  }
}
