import UIKit
import XCTest

/// Master Chief "this one" chip in the call controls: hidden without focus, never moves the buttons, truncates, locked style, accessibility.
final class CallFocusChipTests: XCTestCase {
  private let longTitle = String(repeating: "Refactor the whole billing pipeline ", count: 6).prefix(200).description
  private let ids = ["call-mute", "call-speak", "call-listen", "call-end"]

  private func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
  private func find(_ id: String, in view: UIView) -> UIView? { descendants(view).first { $0.accessibilityIdentifier == id } }
  private func fit(_ c: CallControlsView, width: CGFloat) -> CGFloat {
    c.systemLayoutSizeFitting(CGSize(width: width, height: UIView.layoutFittingCompressedSize.height), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height
  }

  private func makeState(label: String? = nil, state: String? = "thread", locked: Bool = false) -> CallState {
    var s = CallState(active: true, startedAt: nil, muted: false, phase: "listening")
    s.inline = true; s.modelLabel = "Claude Opus 5.5 (extended thinking, 1M context) · High"; s.debugAvailable = true; s.attachAvailable = true; s.speakable = true
    if let label { s.focusLabel = label; s.focusState = state; s.focusLocked = locked }
    return s
  }

  /// Controls laid out at their fitted height inside a host; the card is bottom-anchored, so button frames are compared as distance from the bottom edge.
  @MainActor
  private func laidOut(_ call: CallState, width: CGFloat, compact: Bool = false) -> CallControlsView {
    let host = UIView(frame: CGRect(x: 0, y: 0, width: width, height: 600))
    let controls = CallControlsView(frame: host.bounds)
    host.addSubview(controls)
    if compact { controls.setCompact(true) }
    controls.apply(call)
    controls.frame = CGRect(x: 0, y: 0, width: width, height: fit(controls, width: width))
    controls.layoutIfNeeded()
    return controls
  }

  /// Frame of a control measured from the bottom-left of the controls view.
  private func rel(_ id: String, _ c: CallControlsView) throws -> CGRect {
    let v = try XCTUnwrap(find(id, in: c), id)
    let f = v.convert(v.bounds, to: c)
    return CGRect(x: f.minX, y: c.bounds.height - f.maxY, width: f.width, height: f.height)
  }

  private func assertButtonsUnchanged(_ a: CallControlsView, _ b: CallControlsView, _ tag: String) throws {
    for id in ids + ["call-model"] {
      let x = try rel(id, a), y = try rel(id, b)
      XCTAssertEqual(x.minX, y.minX, accuracy: 0.5, "\(tag) \(id) x"); XCTAssertEqual(x.minY, y.minY, accuracy: 0.5, "\(tag) \(id) y from bottom")
      XCTAssertEqual(x.width, y.width, accuracy: 0.5, "\(tag) \(id) w"); XCTAssertEqual(x.height, y.height, accuracy: 0.5, "\(tag) \(id) h")
    }
  }

  @MainActor
  func testHiddenWithoutFocusAndOlderPayloadsDecode() throws {
    let c = laidOut(makeState(), width: 393)
    XCTAssertTrue(c.focusChip.isHidden)
    let shown = laidOut(makeState(label: "x"), width: 393)
    XCTAssertEqual(shown.bounds.height - c.bounds.height, shown.focusChip.bounds.height, accuracy: 1, "hidden chip takes no space")
    let json = #"{"active":true,"phase":"listening","modelLabel":"x"}"#.data(using: .utf8)!
    let old = try JSONDecoder().decode(CallState.self, from: json)
    XCTAssertNil(old.focusLabel)
    let new = try JSONDecoder().decode(CallState.self, from: #"{"active":true,"phase":"listening","focusLabel":"Fix login","focusState":"thread","focusLocked":true}"#.data(using: .utf8)!)
    XCTAssertEqual(new.focusLabel, "Fix login"); XCTAssertEqual(new.focusState, "thread"); XCTAssertTrue(new.focusLocked)
  }

  @MainActor
  func testShortTitleShowsAndButtonsDoNotMove() throws {
    for width: CGFloat in [320, 393] {
      let off = laidOut(makeState(), width: width)
      let on = laidOut(makeState(label: "Fix login flow"), width: width)
      let tag = "\(Int(width))pt"
      XCTAssertFalse(on.focusChip.isHidden, tag)
      XCTAssertEqual(on.focusChip.label.text, "Fix login flow")
      XCTAssertGreaterThan(on.bounds.height, off.bounds.height, "\(tag) the chip row adds its own height above the status row")
      try assertButtonsUnchanged(off, on, tag)
      let chip = on.focusChip.convert(on.focusChip.bounds, to: on)
      for id in ids { XCTAssertLessThanOrEqual(chip.maxY, on.bounds.height - (try rel(id, on)).maxY + 0.5, "\(tag) chip overlaps \(id)") }
    }
  }

  @MainActor
  func testLongTitleTruncatesAndStaysInside() throws {
    XCTAssertEqual(longTitle.count, 200)
    for (width, compact) in [(CGFloat(320), false), (CGFloat(375), false), (CGFloat(1078), true)] {
      let off = laidOut(makeState(), width: width, compact: compact)
      let on = laidOut(makeState(label: longTitle), width: width, compact: compact)
      let tag = "\(Int(width))pt compact=\(compact)"
      let chip = on.focusChip.convert(on.focusChip.bounds, to: on)
      XCTAssertGreaterThanOrEqual(chip.minX, 0, tag); XCTAssertLessThanOrEqual(chip.maxX, width, "\(tag) chip wider than the view")
      let label = on.focusChip.label.convert(on.focusChip.label.bounds, to: on)
      XCTAssertGreaterThanOrEqual(label.minX, chip.minX - 0.5, tag); XCTAssertLessThanOrEqual(label.maxX, chip.maxX + 0.5, "\(tag) label overflows the chip")
      XCTAssertLessThan(label.width, on.focusChip.label.intrinsicContentSize.width, "\(tag) must truncate")
      XCTAssertEqual(on.focusChip.label.lineBreakMode, .byTruncatingTail); XCTAssertEqual(on.focusChip.label.numberOfLines, 1)
      XCTAssertEqual(label.height, on.focusChip.label.font.lineHeight, accuracy: 2, "\(tag) single line")
      XCTAssertLessThanOrEqual(on.bounds.height - off.bounds.height, CallFocusChipView.height + 12, "\(tag) long title must not grow the card more than one row")
      try assertButtonsUnchanged(off, on, tag)
      for id in ids {
        let f = try XCTUnwrap(find(id, in: on), id).convert(try XCTUnwrap(find(id, in: on)).bounds, to: on)
        XCTAssertFalse(f.intersects(chip), "\(tag) chip overlaps \(id)")
        XCTAssertLessThanOrEqual(f.maxX, width + 0.5, "\(tag) \(id) clipped")
      }
    }
  }

  @MainActor
  func testLockedIsStrongerAndMutedForNone() {
    let c = laidOut(makeState(label: "Fix login flow"), width: 393)
    let normal = c.focusChip.label.textColor
    XCTAssertEqual(normal, .secondaryLabel)
    c.apply(makeState(label: "Fix login flow", locked: true))
    XCTAssertEqual(c.focusChip.label.textColor, .label)
    XCTAssertEqual(c.focusChip.icon.tintColor, .label)
    XCTAssertTrue(c.focusChip.isLocked)
    c.apply(makeState(label: "No thread in focus", state: "none"))
    XCTAssertEqual(c.focusChip.label.textColor, .tertiaryLabel)
    c.apply(makeState())
    XCTAssertTrue(c.focusChip.isHidden, "a later state without focus clears the chip")
  }

  @MainActor
  func testAccessibility() {
    let c = laidOut(makeState(label: "Fix login flow"), width: 393)
    XCTAssertTrue(c.focusChip.isAccessibilityElement)
    XCTAssertFalse(c.focusChip.accessibilityTraits.contains(.button))
    XCTAssertEqual(c.focusChip.accessibilityLabel, "Master Chief will treat Fix login flow as this one")
    c.apply(makeState(label: "Freddai not in front", state: "none"))
    XCTAssertEqual(c.focusChip.accessibilityLabel, "Freddai not in front")
    c.apply(makeState(label: "Acme", state: "project"))
    XCTAssertEqual(c.focusChip.accessibilityLabel, "Acme")
    XCTAssertFalse(c.focusChip.isUserInteractionEnabled)
  }
}
