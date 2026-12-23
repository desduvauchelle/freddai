import UIKit
import XCTest

/// The call controls' "+" attach button, the attachment chip row and the shared attachment screening.
final class CallAttachLayoutTests: XCTestCase {
  private let longModel = "Claude Opus 5.5 (extended thinking, 1M context) · High"

  private func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
  private func find(_ id: String, in view: UIView) -> UIView? { descendants(view).first { $0.accessibilityIdentifier == id } }

  private func fit(_ controls: CallControlsView, width: CGFloat) -> CGFloat {
    controls.systemLayoutSizeFitting(CGSize(width: width, height: UIView.layoutFittingCompressedSize.height), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height
  }

  private func makeState(attachments: Int = 0, available: Bool = true) -> CallState {
    var call = CallState(active: true, startedAt: nil, muted: false, phase: "listening")
    call.modelLabel = longModel; call.debugAvailable = true; call.attachAvailable = available; call.speakable = true
    call.attachments = (0..<attachments).map {
      CallAttachmentState(path: "/tmp/freddai-attachments/x\($0)/file\($0).pdf", name: "file\($0).pdf", mime: "application/pdf", bytes: 1000, state: $0 == 1 ? "uploading" : "ready", progress: $0 == 1 ? 40 : nil)
    }
    return call
  }

  private func laidOut(_ call: CallState, width: CGFloat) -> CallControlsView {
    let host = UIView(frame: CGRect(x: 0, y: 0, width: width, height: 600))
    let controls = CallControlsView(frame: host.bounds)
    host.addSubview(controls)
    controls.apply(call)
    controls.frame = CGRect(x: 0, y: 0, width: width, height: fit(controls, width: width))
    controls.layoutIfNeeded()
    return controls
  }

  @MainActor
  func testModelAttachDebugShareOneRowAtNarrowWidths() throws {
    for width: CGFloat in [320, 375, 393] {
      let controls = laidOut(makeState(), width: width)
      let tag = "\(Int(width))pt"
      let model = try XCTUnwrap(find("call-model", in: controls)), attach = try XCTUnwrap(find("call-attach", in: controls)), debug = try XCTUnwrap(find("call-debug", in: controls))
      XCTAssertFalse(model.isHidden, tag); XCTAssertFalse(attach.isHidden, tag); XCTAssertFalse(debug.isHidden, tag)
      let m = model.convert(model.bounds, to: controls), a = attach.convert(attach.bounds, to: controls), d = debug.convert(debug.bounds, to: controls)
      XCTAssertEqual(m.midY, a.midY, accuracy: 1, "\(tag) model/attach row"); XCTAssertEqual(a.midY, d.midY, accuracy: 1, "\(tag) attach/debug row")
      XCTAssertFalse(m.intersects(a), "\(tag) model overlaps attach"); XCTAssertFalse(a.intersects(d), "\(tag) attach overlaps debug"); XCTAssertFalse(m.intersects(d), "\(tag) model overlaps debug")
      XCTAssertEqual(a.width, 44, accuracy: 0.5, tag); XCTAssertEqual(a.height, 44, accuracy: 0.5, tag)
      XCTAssertEqual(d.width, 44, accuracy: 0.5, tag); XCTAssertEqual(d.height, 44, accuracy: 0.5, tag)
      XCTAssertGreaterThanOrEqual(m.minX, 0, tag); XCTAssertLessThanOrEqual(d.maxX, width - 2 * CallControlsView.cardMargin, "\(tag) row wider than the card")
      XCTAssertGreaterThan(m.width, 90, "\(tag) model name must stay readable")
      XCTAssertEqual(a.minX - m.maxX, 6, accuracy: 1, "\(tag) spacing"); XCTAssertEqual(d.minX - a.maxX, 6, accuracy: 1, "\(tag) spacing")
      for id in ["call-mute", "call-speak", "call-listen", "call-end"] {
        let v = try XCTUnwrap(find(id, in: controls), "\(tag) \(id)")
        let f = v.convert(v.bounds, to: controls)
        XCTAssertGreaterThanOrEqual(f.minY, max(m.maxY, a.maxY, d.maxY) - 0.5, "\(tag) \(id) overlaps the row")
        XCTAssertGreaterThanOrEqual(f.minX, 0, tag); XCTAssertLessThanOrEqual(f.maxX, width, "\(tag) \(id) off screen")
        XCTAssertLessThanOrEqual(f.maxY, controls.bounds.height + 0.5, "\(tag) \(id) outside the bottom area")
      }
    }
  }

  @MainActor
  func testChipRowAddsOnlyItsOwnHeightAndSitsAboveTheStatusRow() throws {
    for width: CGFloat in [320, 375, 393] {
      let plain = laidOut(makeState(attachments: 0), width: width)
      let withChips = laidOut(makeState(attachments: 3), width: width)
      let base = fit(plain, width: width), extra = fit(withChips, width: width)
      XCTAssertEqual(extra - base, CallControlsView.attachRowHeight + CallControlsView.attachRowSpacing, accuracy: 0.5, "\(Int(width)) chip row height")
      let row = try XCTUnwrap(find("call-attachments", in: withChips))
      XCTAssertFalse(row.isHidden); XCTAssertTrue(try XCTUnwrap(find("call-attachments", in: plain)).isHidden)
      XCTAssertEqual(row.bounds.height, CallControlsView.attachRowHeight, accuracy: 0.5)
      // Everything below the chip row stays put relative to the bottom.
      for id in ["call-end", "call-model", "call-phase"] {
        let a = try XCTUnwrap(find(id, in: plain)), b = try XCTUnwrap(find(id, in: withChips))
        let fromBottomA = plain.bounds.height - a.convert(a.bounds, to: plain).maxY
        let fromBottomB = withChips.bounds.height - b.convert(b.bounds, to: withChips).maxY
        XCTAssertEqual(fromBottomA, fromBottomB, accuracy: 0.5, "\(Int(width)) \(id) moved")
      }
      let status = try XCTUnwrap(find("call-phase", in: withChips))
      XCTAssertLessThanOrEqual(row.convert(row.bounds, to: withChips).maxY, status.convert(status.bounds, to: withChips).minY + 0.5, "chips above the status row")
      // Chips: remove buttons labelled, and the uploading one shows a progress state.
      XCTAssertNotNil(descendants(withChips).first { $0.accessibilityLabel == "Remove file0.pdf" })
      XCTAssertNotNil(find("attachment-state-uploading", in: withChips))
    }
  }

  @MainActor
  func testChipsReportRemoveAndRetryAndAreNotRebuilt() throws {
    let controls = laidOut(makeState(attachments: 0), width: 375)
    var actions: [String] = []
    controls.onAttachmentAction = { actions.append("\($0):\($1)") }
    var call = makeState(attachments: 2)
    call.attachments[1].state = "failed"
    controls.apply(call); controls.layoutIfNeeded()
    let chipsBefore = descendants(controls).compactMap { $0 as? AttachmentChip }
    XCTAssertEqual(chipsBefore.count, 2)
    let remove = try XCTUnwrap(descendants(controls).first { $0.accessibilityLabel == "Remove file0.pdf" } as? UIButton)
    remove.sendActions(for: .touchUpInside)
    let retry = try XCTUnwrap(descendants(controls).first { $0.accessibilityLabel == "Retry upload of file1.pdf" } as? UIButton)
    retry.sendActions(for: .touchUpInside)
    XCTAssertEqual(actions, ["remove:/tmp/freddai-attachments/x0/file0.pdf", "retry:/tmp/freddai-attachments/x1/file1.pdf"])
    // Same attachments again (progress/state change only): same chip instances.
    call.attachments[1].state = "ready"
    controls.apply(call)
    let chipsAfter = descendants(controls).compactMap { $0 as? AttachmentChip }
    XCTAssertEqual(chipsBefore.map { ObjectIdentifier($0) }, chipsAfter.map { ObjectIdentifier($0) })
    XCTAssertNil(chipsAfter[1].uploadState)
    // Removing one keeps the other.
    call.attachments.removeFirst(); controls.apply(call)
    XCTAssertEqual(descendants(controls).compactMap { $0 as? AttachmentChip }.count, 1)
  }

  @MainActor
  func testHeightChangeCallbackFiresWhenChipRowAppearsAndGoes() throws {
    let controls = laidOut(makeState(attachments: 0), width: 375)
    var fired = 0
    controls.onHeightChange = { fired += 1 }
    controls.apply(makeState(attachments: 1)); XCTAssertEqual(fired, 1)
    controls.apply(makeState(attachments: 2)); XCTAssertEqual(fired, 1)
    controls.apply(makeState(attachments: 0)); XCTAssertEqual(fired, 2)
  }

  @MainActor
  func testAttachButtonLabelsAndVisibility() throws {
    let controls = laidOut(makeState(attachments: 0), width: 375)
    let attach = try XCTUnwrap(find("call-attach", in: controls) as? UIButton)
    XCTAssertEqual(attach.accessibilityLabel, "Add attachment", "label")
    XCTAssertTrue(attach.showsMenuAsPrimaryAction)
    XCTAssertNotNil(attach.menu)
    XCTAssertTrue(attach.menu?.children.contains { ($0 as? UIAction)?.title == "Photo Library" } ?? false)
    XCTAssertTrue(attach.menu?.children.contains { ($0 as? UIAction)?.title == "Files" } ?? false)
    controls.apply(makeState(attachments: 2))
    XCTAssertEqual(attach.accessibilityLabel, "Add attachment, 2 attached", "label")
    controls.apply(makeState(attachments: 2, available: false)); controls.layoutIfNeeded()
    XCTAssertTrue(attach.isHidden)
    // No model label and no debug: the attach button alone keeps the row, and hides it again when not available.
    var onlyAttach = CallState(active: true, startedAt: nil, muted: false, phase: "listening"); onlyAttach.attachAvailable = true
    controls.apply(onlyAttach)
    XCTAssertFalse(attach.isHidden)
    XCTAssertFalse(try XCTUnwrap(find("call-attach", in: controls)).superview?.superview?.isHidden ?? true)
  }

  @MainActor
  func testAttachButtonGetsItsFullTapAreaInHitTest() throws {
    let controls = laidOut(makeState(), width: 375)
    let attach = try XCTUnwrap(find("call-attach", in: controls))
    let f = attach.convert(attach.bounds, to: controls)
    XCTAssertTrue(controls.hitTest(CGPoint(x: f.midX, y: f.midY), with: nil) === attach)
    XCTAssertTrue(controls.hitTest(CGPoint(x: f.minX + 1, y: f.minY + 1), with: nil) === attach)
  }

  func testCallStateDecodesAttachments() throws {
    let json = """
    {"active":true,"phase":"listening","attachAvailable":true,
     "attachments":[
       {"path":"/tmp/a.png","name":"a.png","mime":"image/png","bytes":1234,"state":"uploading","progress":55},
       {"bogus":1},
       {"path":"/tmp/b.pdf","name":"b.pdf","mime":"application/pdf","bytes":99,"state":"failed","error":"offline"}
     ]}
    """
    let call = try JSONDecoder().decode(CallState.self, from: Data(json.utf8))
    XCTAssertTrue(call.attachAvailable)
    XCTAssertEqual(call.attachments.map(\.name), ["a.png", "b.pdf"])
    XCTAssertEqual(call.attachments[0], CallAttachmentState(path: "/tmp/a.png", name: "a.png", mime: "image/png", bytes: 1234, state: "uploading", progress: 55))
    XCTAssertEqual(call.attachments[1].error, "offline")
    XCTAssertNil(call.attachments[1].progress)
    let empty = try JSONDecoder().decode(CallState.self, from: Data(#"{"active":true}"#.utf8))
    XCTAssertFalse(empty.attachAvailable); XCTAssertTrue(empty.attachments.isEmpty)
    let wrong = try JSONDecoder().decode(CallState.self, from: Data(#"{"active":true,"attachAvailable":"yes","attachments":"nope"}"#.utf8))
    XCTAssertFalse(wrong.attachAvailable); XCTAssertTrue(wrong.attachments.isEmpty)
  }

  private func file(_ name: String, mb: Double) -> AttachedFile {
    AttachedFile(path: "/nonexistent/\(name)", name: name, mime: "application/octet-stream", bytes: Int64(mb * 1024 * 1024))
  }

  func testScreenRefusesTooLargeFilesAndKeepsOrder() {
    let result = AttachmentLimits.screen([file("a", mb: 1), file("big", mb: 26), file("b", mb: 2)], existing: [])
    XCTAssertEqual(result.accepted.map(\.name), ["a", "b"])
    XCTAssertEqual(result.problems, ["“big” is larger than 25 MB."])
    XCTAssertEqual(AttachmentLimits.screen([file("edge", mb: 25)], existing: []).accepted.count, 1)
  }

  func testScreenEnforcesFileCountIncludingExistingAndDeduplicatesProblems() {
    let existing = (0..<18).map { file("e\($0)", mb: 0.1) }
    let result = AttachmentLimits.screen((0..<5).map { file("n\($0)", mb: 0.1) }, existing: existing)
    XCTAssertEqual(result.accepted.map(\.name), ["n0", "n1"])
    XCTAssertEqual(result.problems, ["You can attach up to 20 files to one message."])
  }

  func testScreenEnforcesTotalSize() {
    let existing = [file("e1", mb: 25), file("e2", mb: 25), file("e3", mb: 25)]
    let result = AttachmentLimits.screen([file("n1", mb: 24), file("n2", mb: 2), file("n3", mb: 1)], existing: existing)
    XCTAssertEqual(result.accepted.map(\.name), ["n1", "n3"])
    XCTAssertEqual(result.problems, ["Attachments can total at most 100 MB per message."])
  }
}
