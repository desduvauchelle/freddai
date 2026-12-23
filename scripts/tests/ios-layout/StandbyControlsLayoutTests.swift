import XCTest
import UIKit

/// Standby Mode in the call controls: the five-control row must fit narrow phones (320 pt = iPhone SE with Display Zoom, 375 pt), also at large Dynamic Type,
/// and the Standby status text / Live Activity phase mapping must follow the web layer's `standby` fields.
/// Screenshots go to $FREDDAI_STANDBY_SHOTS_DIR (default /tmp/standby-shots).
final class StandbyControlsLayoutTests: XCTestCase {
  private func window() throws -> UIWindow {
    let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.first)
    return try XCTUnwrap(scene.windows.first)
  }

  private func call(_ build: (inout CallState) -> Void) -> CallState {
    var s = CallState(active: true, startedAt: Date().timeIntervalSince1970 * 1000 - 134_000, muted: false, phase: "listening")
    s.inline = true; s.modelLabel = "GPT-6.2-Astra · Smart"; s.speakable = true; s.speak = true; s.standby = true
    build(&s)
    return s
  }

  // MARK: status text and Live Activity phase

  func testStatusTextAndLockScreenPhase() {
    let waiting = call { $0.phase = "standby"; $0.label = "Standby"; $0.standbyState = "waiting" }
    XCTAssertEqual(waiting.statusText, "Standby · say “Hey Freddy”")
    XCTAssertEqual(waiting.ribbonStyle, .standby)
    XCTAssertEqual(CallLockScreen.phase(for: waiting), "standby")
    let awake = call { $0.phase = "listening"; $0.label = "Listening"; $0.standbyState = "awake" }
    XCTAssertEqual(awake.statusText, "Listening…")
    XCTAssertEqual(CallLockScreen.phase(for: awake), "listening")
    let repeatCall = call { $0.phase = "listening"; $0.label = "Listening"; $0.standbyState = "awake"; $0.standbyRepeat = true }
    XCTAssertEqual(repeatCall.statusText, "Say that again")
    XCTAssertEqual(CallLockScreen.phase(for: repeatCall), "standby_repeat")
    let muted = call { $0.phase = "paused"; $0.muted = true; $0.standbyState = "suspended" }
    XCTAssertEqual(muted.statusText, "Muted")
    XCTAssertEqual(CallLockScreen.phase(for: muted), "muted")
    let working = call { $0.phase = "working"; $0.label = "Thinking…"; $0.standbyState = "waiting" }
    XCTAssertEqual(CallLockScreen.phase(for: working), "thinking")
    // Standby off or an older payload: nothing changes.
    let off = call { $0.standby = false; $0.phase = "listening"; $0.label = "Listening" }
    XCTAssertEqual(off.statusText, "Listening"); XCTAssertEqual(CallLockScreen.phase(for: off), "listening")
    let old = call { $0.standby = nil; $0.phase = "listening"; $0.label = "Listening" }
    XCTAssertEqual(CallLockScreen.phase(for: old), "listening")
  }

  func testOldPayloadDecodesWithoutStandby() throws {
    let old = try JSONDecoder().decode(CallState.self, from: Data(#"{"active":true,"muted":false,"phase":"listening"}"#.utf8))
    XCTAssertNil(old.standby); XCTAssertFalse(old.standbyRepeat)
    let new = try JSONDecoder().decode(CallState.self, from: Data(#"{"active":true,"muted":false,"phase":"standby","standby":true,"standbyState":"awake","standbyRepeat":true}"#.utf8))
    XCTAssertEqual(new.standby, true); XCTAssertEqual(new.standbyState, "awake"); XCTAssertTrue(new.standbyRepeat)
  }

  // MARK: layout at narrow widths

  private let ids = ["call-mute", "call-speak", "call-listen", "call-standby", "call-end"]

  @MainActor
  private func check(width: CGFloat, name: String, category: UIContentSizeCategory, _ state: CallState) throws {
    let win = try window()
    let parent = UIViewController()
    let previous = win.rootViewController
    win.rootViewController = parent
    parent.view.backgroundColor = .black
    let child = UIViewController()
    let container = child.view!
    container.backgroundColor = ComposerView.threadBackground
    container.translatesAutoresizingMaskIntoConstraints = false
    parent.addChild(child); parent.view.addSubview(container); child.didMove(toParent: parent)
    parent.setOverrideTraitCollection(UITraitCollection(preferredContentSizeCategory: category), forChild: child)
    let controls = CallControlsView()
    controls.translatesAutoresizingMaskIntoConstraints = false
    container.addSubview(controls)
    NSLayoutConstraint.activate([
      container.leadingAnchor.constraint(equalTo: parent.view.leadingAnchor), container.widthAnchor.constraint(equalToConstant: width),
      container.topAnchor.constraint(equalTo: parent.view.topAnchor, constant: 60), container.heightAnchor.constraint(equalToConstant: 420),
      controls.leadingAnchor.constraint(equalTo: container.leadingAnchor), controls.trailingAnchor.constraint(equalTo: container.trailingAnchor),
      controls.bottomAnchor.constraint(equalTo: container.bottomAnchor),
    ])
    controls.apply(state)
    parent.view.layoutIfNeeded(); container.layoutIfNeeded()
    controls.setNeedsLayout(); container.layoutIfNeeded()
    RunLoop.main.run(until: Date().addingTimeInterval(0.4))
    parent.view.layoutIfNeeded()

    var frames: [(String, CGRect)] = []
    for id in ids {
      let v = try XCTUnwrap(Self.find(controls, id), "\(name): \(id) missing")
      XCTAssertFalse(v.isHidden, "\(name): \(id) hidden")
      let f = v.convert(v.bounds, to: container)
      frames.append((id, f))
      XCTAssertGreaterThanOrEqual(f.minX, 0, "\(name): \(id) off the left edge \(f)")
      XCTAssertLessThanOrEqual(f.maxX, width, "\(name): \(id) off the right edge \(f)")
      XCTAssertGreaterThanOrEqual(f.height, 44 - 0.5, "\(name): \(id) tap target under 44 pt \(f)")
      XCTAssertGreaterThanOrEqual(f.width, 44 - 0.5, "\(name): \(id) tap target under 44 pt \(f)")
    }
    for i in 0..<frames.count { for j in (i + 1)..<frames.count {
      XCTAssertFalse(frames[i].1.intersects(frames[j].1), "\(name): \(frames[i].0) overlaps \(frames[j].0): \(frames[i].1) \(frames[j].1)")
    } }
    // Status line is inside the card and not clipped to nothing.
    if let status = Self.find(controls, "call-phase") { let f = status.convert(status.bounds, to: container); XCTAssertGreaterThanOrEqual(f.minX, 0, name); XCTAssertLessThanOrEqual(f.maxX, width, name) }
    // The status text is shown in full: it needs no more lines than the label allows and is not shrunk below ~0.75 (never truncated with "…").
    if let status = Self.find(controls, "call-phase") as? UILabel, let text = status.text {
      let width = status.bounds.width
      let needed = (text as NSString).boundingRect(with: CGSize(width: width, height: .greatestFiniteMagnitude), options: .usesLineFragmentOrigin, attributes: [.font: status.font as Any], context: nil).height
      let lineHeight = status.font.lineHeight
      let lines = Int((needed / lineHeight).rounded(.up))
      let scale = status.minimumScaleFactor
      let fits = lines <= status.numberOfLines || (lines <= status.numberOfLines + 1 && scale <= 0.8)
      XCTAssertTrue(status.numberOfLines >= 2 && fits && status.bounds.height >= lineHeight * CGFloat(min(lines, status.numberOfLines)) - 1, "\(name): status \"\(text)\" truncated (lines needed \(lines), allowed \(status.numberOfLines), label \(status.bounds))")
      print("STANDBYFACT \(name) status lines=\(lines)/\(status.numberOfLines) label=\(status.bounds.integral)")
    }
    print("STANDBYFACT \(name) width=\(width) " + frames.map { "\($0.0)=\($0.1.integral)" }.joined(separator: " "))

    let dir = ProcessInfo.processInfo.environment["FREDDAI_STANDBY_SHOTS_DIR"] ?? "/tmp/standby-shots"
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    let png = UIGraphicsImageRenderer(bounds: container.bounds).image { _ in container.drawHierarchy(in: container.bounds, afterScreenUpdates: true) }
    try? png.pngData()?.write(to: URL(fileURLWithPath: "\(dir)/\(name).png"))
    let a = XCTAttachment(image: png); a.name = name; a.lifetime = .keepAlways; add(a)

    child.willMove(toParent: nil); container.removeFromSuperview(); child.removeFromParent()
    win.rootViewController = previous
  }

  @MainActor
  func testFiveControlRowFitsNarrowPhones() throws {
    for width in [320.0, 375.0, 402.0] {
      let w = Int(width)
      try check(width: width, name: "standby-\(w)-waiting", category: .large, call { $0.phase = "standby"; $0.label = "Standby"; $0.standbyState = "waiting" })
      try check(width: width, name: "standby-\(w)-awake", category: .large, call { $0.phase = "listening"; $0.label = "Listening"; $0.standbyState = "awake" })
      try check(width: width, name: "standby-\(w)-repeat", category: .large, call { $0.phase = "listening"; $0.label = "Listening"; $0.standbyState = "awake"; $0.standbyRepeat = true })
      try check(width: width, name: "standby-\(w)-waiting-xxxl", category: .accessibilityExtraLarge, call { $0.phase = "standby"; $0.label = "Standby"; $0.standbyState = "waiting" })
    }
  }

  private static func find(_ v: UIView, _ id: String) -> UIView? {
    if v.accessibilityIdentifier == id { return v }
    for s in v.subviews { if let f = find(s, id) { return f } }
    return nil
  }
}
