import XCTest
import UIKit
import WebKit

/// iPad landscape: the in-call footer collapses to one compact row (CompanionLayout.usesCompactCallBar); portrait, Split View sizes and iPhone keep the tall card.
/// Real ShellViewController in a navigation controller; the device idiom is injected (`idiomOverride`) so iPhone and iPad rules are both asserted on any simulator.
final class CompactCallBarTests: XCTestCase {
  private static let ids = ["call-mute", "call-speak", "call-listen", "call-end", "call-model", "call-attach", "call-debug"]

  func testGateRule() {
    let gate = CompanionLayout.usesCompactCallBar
    XCTAssertFalse(gate(393, 852, .phone))
    XCTAssertFalse(gate(1078, 692, .phone), "iPhone is never compact, whatever the size")
    XCTAssertTrue(gate(1078, 692, .pad))
    XCTAssertFalse(gate(756, 1158, .pad), "portrait")
    XCTAssertFalse(gate(700, 692, .pad), "Split View width")
    XCTAssertTrue(gate(900, 600, .pad), "exactly 900 wide")
    XCTAssertFalse(gate(899, 600, .pad))
    XCTAssertFalse(gate(900, 900, .pad), "square is not landscape")
  }

  /// The shell sits in a navigation controller whose view has the requested size inside a larger window, so the size is exact whatever the simulator's orientation.
  private struct Host {
    let window: UIWindow
    let nav: UINavigationController
    let shell: ShellViewController
    var size: CGSize { nav.view.bounds.size }
    var cc: CallControlsView { shell.callControls }
    func frame(_ v: UIView) -> CGRect { v.convert(v.bounds, to: window) }
    func layout() { window.layoutIfNeeded(); nav.view.layoutIfNeeded(); shell.view.layoutIfNeeded(); window.layoutIfNeeded() }
    func resize(_ size: CGSize) { nav.view.frame = CGRect(origin: .zero, size: size); layout(); layout() }
  }

  @MainActor
  private func makeHost(_ size: CGSize, idiom: UIUserInterfaceIdiom, inset: CGFloat = 20) -> Host {
    let shell = ShellViewController(webView: WKWebView(frame: .zero))
    shell.idiomOverride = idiom
    let nav = UINavigationController(rootViewController: shell)
    nav.additionalSafeAreaInsets = UIEdgeInsets(top: 0, left: 0, bottom: inset, right: 0)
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

  private func state(_ build: (inout CallState) -> Void = { _ in }) -> CallState {
    var s = CallState(active: true, startedAt: 1_800_000_000_000, muted: false, phase: "listening")
    s.inline = true; s.modelLabel = "GPT-6.2-Astra · Smart"; s.speakable = true; s.speak = true; s.attachAvailable = true; s.debugAvailable = true; s.label = "Listening"
    build(&s)
    return s
  }

  private func find(_ id: String, in v: UIView) -> UIView? {
    if v.accessibilityIdentifier == id { return v }
    for s in v.subviews { if let f = find(id, in: s) { return f } }
    return nil
  }

  private func effectiveAlpha(_ v: UIView) -> CGFloat { var a: CGFloat = 1; var c: UIView? = v; while let x = c { a *= x.isHidden ? 0 : x.alpha; c = x.superview }; return a }

  @MainActor
  private func enter(_ host: Host, _ call: CallState) {
    host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: call)
    host.layout()
  }

  @MainActor
  private func assertCompactRow(_ host: Host, _ ctx: String, ids: [String] = CompactCallBarTests.ids) {
    let card = host.frame(host.cc.cardView)
    var frames: [(String, CGRect)] = []
    for id in ids {
      guard let v = find(id, in: host.cc), !v.isHidden, effectiveAlpha(v) > 0.01 else { continue }
      let f = host.frame(v)
      let hit = id == "call-model" ? f.insetBy(dx: -8, dy: -7) : f
      XCTAssertGreaterThanOrEqual(hit.width, 43.5, "\(ctx) \(id) hit width \(hit)")
      XCTAssertGreaterThanOrEqual(hit.height, 43.5, "\(ctx) \(id) hit height \(hit)")
      XCTAssertTrue(card.insetBy(dx: -0.5, dy: -0.5).contains(f), "\(ctx) \(id) \(f) clipped outside card \(card)")
      let center = host.cc.convert(CGPoint(x: v.bounds.midX, y: v.bounds.midY), from: v)
      let hitView = host.cc.hitTest(center, with: nil)
      XCTAssertTrue(hitView === v || (hitView?.isDescendant(of: v) ?? false), "\(ctx) \(id) centre is not tappable (got \(String(describing: hitView)))")
      frames.append((id, f))
    }
    for i in 0..<frames.count { for j in (i + 1)..<frames.count {
      let x = frames[i].1.intersection(frames[j].1)
      XCTAssertTrue(x.isNull || x.width < 0.5 || x.height < 0.5, "\(ctx) \(frames[i].0) overlaps \(frames[j].0): \(frames[i].1) \(frames[j].1)")
    } }
    let row = frames.map(\.1)
    if let minY = row.map(\.minY).min(), let maxY = row.map(\.maxY).max() { XCTAssertLessThanOrEqual(maxY - minY, 44.5, "\(ctx) controls are one row") }
  }

  @MainActor
  func testIPadLandscapeIsOneCompactRowAndTallCardElsewhere() throws {
    UIView.setAnimationsEnabled(false); defer { UIView.setAnimationsEnabled(true) }
    // iPad landscape sheet.
    let wide = makeHost(CGSize(width: 1078, height: 692), idiom: .pad, inset: 0)   // a form sheet does not reach the home indicator
    enter(wide, state())
    XCTAssertTrue(wide.cc.compact)
    let compactFrame = wide.frame(wide.cc)
    XCTAssertLessThanOrEqual(compactFrame.height, 80, "call-controls height \(compactFrame)")
    let card = wide.frame(wide.cc.cardView)
    XCTAssertEqual(card.height, 60, accuracy: 2, "compact card ~60pt")
    XCTAssertLessThanOrEqual(card.width, 800.5)
    XCTAssertEqual(card.midX, 1078 / 2, accuracy: 1)
    assertCompactRow(wide, "1078x692")
    XCTAssertEqual(wide.shell.lastFooterInset, ceil(compactFrame.height) + ceil(max(0, wide.shell.view.safeAreaInsets.bottom - wide.cc.safeAreaInsets.bottom)), accuracy: 1.5, "footer inset follows the compact height")
    XCTAssertLessThanOrEqual(wide.shell.lastFooterInset, 100)
    print("CCFACT compact footer=\(compactFrame.height) card=\(card) inset=\(wide.shell.lastFooterInset)")

    // Full-screen iPad landscape (home-indicator inset 20): the card stays 60 pt, only the safe-area gap is added.
    let full = makeHost(CGSize(width: 1194, height: 834), idiom: .pad, inset: 20)
    enter(full, state())
    XCTAssertTrue(full.cc.compact)
    XCTAssertEqual(full.frame(full.cc.cardView).height, 60, accuracy: 2)
    XCTAssertLessThanOrEqual(full.frame(full.cc).height, 90)
    assertCompactRow(full, "1194x834")

    // Narrow iPad windows keep the tall card; the iPhone has the slim bar.
    var tallHeights: [CGFloat] = []
    for (size, idiom) in [(CGSize(width: 756, height: 1158), UIUserInterfaceIdiom.pad), (CGSize(width: 700, height: 692), .pad)] {
      let host = makeHost(size, idiom: idiom, inset: 0)
      enter(host, state())
      XCTAssertFalse(host.cc.compact, "\(size) \(idiom.rawValue)"); XCTAssertFalse(host.cc.slim)
      let h = host.frame(host.cc).height
      XCTAssertGreaterThanOrEqual(h, 200, "\(size) tall footer \(h)")
      XCTAssertLessThanOrEqual(host.frame(host.cc.cardView).width, 560.5)
      tallHeights.append(h)
      print("CCFACT tall \(size) \(idiom.rawValue) footer=\(h) inset=\(host.shell.lastFooterInset)")
    }
    XCTAssertEqual(tallHeights[0], tallHeights[1], accuracy: 0.5, "narrow iPad windows share one tall height")
    let phone = makeHost(CGSize(width: 393, height: 852), idiom: .phone, inset: 0)
    enter(phone, state())
    XCTAssertTrue(phone.cc.slim); XCTAssertFalse(phone.cc.compact)
    XCTAssertEqual(phone.frame(phone.cc.cardView).height, 44, accuracy: 0.5)
    XCTAssertLessThanOrEqual(phone.shell.lastFooterInset, 60, "the chat gets the space back")
  }

  @MainActor
  func testRotationMidCallKeepsStateAndFollowsInset() throws {
    UIView.setAnimationsEnabled(false); defer { UIView.setAnimationsEnabled(true) }
    let host = makeHost(CGSize(width: 1078, height: 692), idiom: .pad, inset: 0)
    let live = state { $0.muted = true; $0.phase = "paused"; $0.label = "Muted"; $0.speak = true }
    enter(host, live)
    let started = host.cc.state.startedAt
    let compactInset = host.shell.lastFooterInset
    XCTAssertTrue(host.cc.compact)
    for step in 0..<3 {
      host.resize(CGSize(width: 756, height: 1158))
      XCTAssertFalse(host.cc.compact, "portrait \(step)")
      XCTAssertGreaterThanOrEqual(host.frame(host.cc).height, 200)
      XCTAssertGreaterThanOrEqual(host.shell.lastFooterInset, 200, "inset follows tall")
      XCTAssertEqual(host.cc.state.startedAt, started); XCTAssertTrue(host.cc.state.muted); XCTAssertTrue(host.cc.state.speak)
      XCTAssertEqual(find("call-mute", in: host.cc)?.accessibilityLabel, "Unmute")
      host.resize(CGSize(width: 1078, height: 692))
      XCTAssertTrue(host.cc.compact, "landscape \(step)")
      XCTAssertLessThanOrEqual(host.frame(host.cc).height, 80)
      XCTAssertEqual(host.shell.lastFooterInset, compactInset, accuracy: 0.5, "inset follows compact")
      XCTAssertEqual(host.cc.state.startedAt, started); XCTAssertTrue(host.cc.state.muted)
      XCTAssertEqual(find("call-mute", in: host.cc)?.accessibilityLabel, "Unmute")
      assertCompactRow(host, "round trip \(step)")
    }
    // Just listen survives too, and re-applying the same state is idempotent (no change of frames).
    let listening = state { $0.listenOnly = true; $0.phase = "justListening"; $0.listenWords = 3; $0.listenPreview = "remind me to call" }
    enter(host, listening)
    let before = host.frame(host.cc.cardView)
    for _ in 0..<5 { host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: listening); host.layout() }
    XCTAssertEqual(host.frame(host.cc.cardView), before, "state pushes do not move the card")
    host.resize(CGSize(width: 756, height: 1158))
    XCTAssertEqual(find("call-listen", in: host.cc)?.accessibilityValue, "On")
    XCTAssertEqual(find("call-listen", in: host.cc)?.accessibilityLabel, "Send")
    host.resize(CGSize(width: 1078, height: 692))
    XCTAssertEqual(find("call-listen", in: host.cc)?.accessibilityValue, "On")
    // The caption takes the phase label's place in the single line.
    let caption = try XCTUnwrap(find("call-listen-preview", in: host.cc) as? UILabel)
    let phase = try XCTUnwrap(find("call-phase", in: host.cc))
    XCTAssertEqual(caption.alpha, 1); XCTAssertEqual(phase.alpha, 0)
    XCTAssertTrue(caption.text?.contains("3 words") ?? false)
    XCTAssertGreaterThan(host.frame(caption).width, 30)
    XCTAssertTrue(host.frame(host.cc.cardView).contains(host.frame(caption)))
  }

  @MainActor
  func testErrorAndAttachmentsAddARowAboveAndHideNothing() throws {
    UIView.setAnimationsEnabled(false); defer { UIView.setAnimationsEnabled(true) }
    let host = makeHost(CGSize(width: 1078, height: 692), idiom: .pad, inset: 0)
    enter(host, state())
    let plain = host.frame(host.cc.cardView)
    let rich = state {
      $0.phase = "error"; $0.label = "Error"; $0.error = "Call replies: live updates unavailable."; $0.canRetry = true
      $0.attachments = (0..<2).map { CallAttachmentState(path: "/tmp/freddai-attachments/x\($0)/file\($0).pdf", name: "file\($0).pdf", mime: "application/pdf", bytes: 1000, state: "ready", progress: nil) }
    }
    enter(host, rich)
    let card = host.frame(host.cc.cardView)
    XCTAssertGreaterThanOrEqual(card.height, plain.height + 56, "chip row grows the card")
    XCTAssertEqual(card.maxY, plain.maxY, accuracy: 1, "the card grows upward")
    let chips = try XCTUnwrap(find("call-attachments", in: host.cc))
    XCTAssertFalse(chips.isHidden)
    XCTAssertLessThanOrEqual(host.frame(chips).maxY, host.frame(try XCTUnwrap(find("call-mute", in: host.cc))).minY + 0.5, "chips sit above the main row")
    XCTAssertTrue(card.insetBy(dx: -0.5, dy: -0.5).contains(host.frame(chips)))
    assertCompactRow(host, "with chips")
    let err = try XCTUnwrap(find("call-error", in: host.cc) as? UILabel)
    XCTAssertEqual(err.text, "Call replies: live updates unavailable.")
    XCTAssertEqual(effectiveAlpha(err), 1, accuracy: 0.01, "error tab is visible")
    XCTAssertLessThanOrEqual(host.frame(err).minY, card.minY + 26, "error tab sits above the bar")
    XCTAssertGreaterThanOrEqual(host.frame(err).minY, 0)
    XCTAssertGreaterThanOrEqual(host.shell.lastFooterInset, card.height, "inset covers the grown card")
  }
}
