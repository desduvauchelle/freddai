import XCTest
import UIKit

/// The iPhone's one-line call bar (`CallControlsView.setSlim`): height, contents, options row, error bubble, touch areas and the way back to the card.
@MainActor final class SlimCallBarTests: XCTestCase {
  private func make(width: CGFloat = 382, _ change: (inout CallState) -> Void = { _ in }) -> (UIView, CallControlsView) {
    let host = UIWindow(frame: CGRect(x: 0, y: 0, width: width, height: 678))
    host.isHidden = false
    let c = CallControlsView()
    c.translatesAutoresizingMaskIntoConstraints = false
    host.addSubview(c)
    NSLayoutConstraint.activate([c.leadingAnchor.constraint(equalTo: host.leadingAnchor), c.trailingAnchor.constraint(equalTo: host.trailingAnchor), c.bottomAnchor.constraint(equalTo: host.bottomAnchor)])
    c.setSlim(true)
    var s = CallState(active: true, startedAt: 0, muted: false, phase: "listening")
    s.inline = true; s.modelLabel = "Normal"; s.debugAvailable = true; s.attachAvailable = true; s.speakable = true; s.speak = true; s.standby = false
    s.focusLabel = "Fix login"; s.focusState = "thread"
    change(&s)
    c.apply(s)
    host.layoutIfNeeded()
    return (host, c)
  }
  private func find(_ v: UIView, _ id: String) -> UIView? {
    if v.accessibilityIdentifier == id { return v }
    for s in v.subviews { if let r = find(s, id) { return r } }
    return nil
  }
  private func labels(_ v: UIView) -> [String] {
    if v.isHidden || v.alpha < 0.01 { return [] }
    return ((v as? UILabel)?.text.map { $0.isEmpty ? [] : [$0] } ?? []) + v.subviews.flatMap(labels)
  }

  func testRule() {
    XCTAssertTrue(CompanionLayout.usesSlimCallBar(idiom: .phone))
    XCTAssertFalse(CompanionLayout.usesSlimCallBar(idiom: .pad))
  }

  func testOneLineOfIconsWithoutTextInEveryState() {
    for width in [320, 375, 382, 402, 669] as [CGFloat] {
      for phase in ["listening", "hearing", "speaking", "working", "error", "paused"] {
        let (_, c) = make(width: width) { $0.phase = phase; $0.muted = phase == "paused"; $0.listenOnly = phase == "hearing" }
        XCTAssertEqual(c.cardView.frame.height, 44, accuracy: 0.5, "\(width) \(phase)")
        XCTAssertEqual(labels(c.cardView).filter { $0 != "!" }, [], "\(width) \(phase)")
        let xs = ["call-mute", "call-listen", "call-attach", "call-options", "call-end"].map { id -> CGRect in let b = find(c, id)!; return b.convert(b.bounds, to: c.cardView) }
        for (a, b) in zip(xs, xs.dropFirst()) { XCTAssertLessThanOrEqual(a.maxX, b.minX + 0.5, "overlap \(width) \(phase)") }
        XCTAssertGreaterThanOrEqual(xs[0].minX, 0); XCTAssertLessThanOrEqual(xs[4].maxX, c.cardView.bounds.width)
      }
    }
  }

  func testWaveformKeepsTheCardsGeometry() {
    let (host, c) = make()
    func ribbon() -> (CGSize, CGFloat) { let r = find(c, "call-ribbon") as! CallRibbonView; return (r.bounds.size, r.edgeInset) }
    let slim = ribbon()
    c.setSlim(false); host.layoutIfNeeded()
    let card = ribbon()
    XCTAssertEqual(slim.0.width, card.0.width, accuracy: 0.01); XCTAssertEqual(slim.0.height, card.0.height, accuracy: 0.01); XCTAssertEqual(slim.1, card.1)
  }

  func testOptionsOpenAboveTheBarWithoutMovingItAndAreTappable() {
    let (host, c) = make()
    var actions: [String] = []; c.onAction = { actions.append($0) }
    let bar = c.convert(c.cardView.frame, to: host)
    let inside = CGPoint(x: c.optionsCard.frame.midX, y: c.optionsCard.frame.midY)
    XCTAssertFalse(c.point(inside: inside, with: nil), "a closed row must let touches through to the chat")
    c.setOptionsOpen(true, animated: false); host.layoutIfNeeded()
    XCTAssertEqual(c.convert(c.cardView.frame, to: host), bar)
    XCTAssertEqual(c.optionsCard.frame.maxY, c.cardView.frame.minY - 8, accuracy: 0.5)
    for id in ["call-model", "call-speak", "call-standby", "call-debug"] {
      let b = find(c, id)!, p = b.convert(CGPoint(x: b.bounds.midX, y: b.bounds.midY), to: c)
      XCTAssertTrue(c.hitTest(p, with: nil)?.isDescendant(of: b) == true, id)
      (b as! UIButton).sendActions(for: .touchUpInside)
    }
    XCTAssertEqual(actions, ["callModel", "speak", "standby", "callDebug"])
    var ended = c.state; ended.active = false
    c.apply(ended)
    XCTAssertFalse(c.optionsOpen, "the next call starts with the row closed")
  }

  func testBarButtonsTakeTouchesOverTheFullHeight() {
    let (_, c) = make()
    for id in ["call-mute", "call-listen", "call-attach", "call-options", "call-end"] {
      let b = find(c, id)!, f = b.convert(b.bounds, to: c), bar = c.cardView.frame
      for y in [bar.minY + 1, bar.midY, bar.maxY - 1] { XCTAssertTrue(c.hitTest(CGPoint(x: f.midX, y: y), with: nil) === b, "\(id) y=\(y)") }
    }
  }

  func testErrorIsABubbleAboveTheBar() {
    let (host, c) = make { $0.phase = "error"; $0.error = "Voice engine failed: microphone permission was revoked."; $0.canRetry = true }
    var actions: [String] = []; c.onAction = { actions.append($0) }
    let bubble = find(c, "call-error")!.superview!.superview!
    XCTAssertEqual(c.cardView.frame.height, 44, accuracy: 0.5)
    XCTAssertEqual(bubble.frame.maxY, c.cardView.frame.minY - 10, accuracy: 0.5)
    XCTAssertLessThanOrEqual(bubble.frame.maxX, c.cardView.frame.maxX + 0.5); XCTAssertLessThan(bubble.frame.height, 60)
    c.setOptionsOpen(true, animated: false); host.layoutIfNeeded()
    XCTAssertEqual(bubble.frame.maxY, c.optionsCard.frame.minY - 8, accuracy: 0.5)
  }

  func testVoiceOverStillNamesTheState() {
    let (_, c) = make { $0.phase = "working" }
    let state = find(c, "call-phase")!
    XCTAssertTrue(state.isAccessibilityElement); XCTAssertEqual(state.accessibilityLabel, "Thinking…")
    XCTAssertEqual(find(c, "call-mute")!.accessibilityLabel, "Mute"); XCTAssertEqual(find(c, "call-listen")!.accessibilityLabel, "Just listen")
  }

  func testBackToTheCardIsUnchanged() {
    let (host, c) = make()
    let (freshHost, fresh) = make()
    // Never slim from here on: rebuild it as a plain card at the same width, so both size their buttons to the width.
    let plain = CallControlsView(); plain.translatesAutoresizingMaskIntoConstraints = false
    freshHost.addSubview(plain); fresh.removeFromSuperview()
    NSLayoutConstraint.activate([plain.leadingAnchor.constraint(equalTo: freshHost.leadingAnchor), plain.trailingAnchor.constraint(equalTo: freshHost.trailingAnchor), plain.bottomAnchor.constraint(equalTo: freshHost.bottomAnchor)])
    plain.apply(c.state); freshHost.layoutIfNeeded()
    c.setSlim(false); host.layoutIfNeeded(); c.setNeedsLayout(); host.layoutIfNeeded()
    let size = CGSize(width: 382, height: 0)
    XCTAssertEqual(c.systemLayoutSizeFitting(size, withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height,
                   plain.systemLayoutSizeFitting(size, withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height, accuracy: 0.5)
    XCTAssertEqual((find(c, "call-model") as! UIButton).configuration?.title, "Normal")
  }
}
