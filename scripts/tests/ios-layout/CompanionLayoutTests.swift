import XCTest
import UIKit

final class CompanionLayoutTests: XCTestCase {
  func testChatColumnTracksPanelWidth() {
    for (width, height, expected): (CGFloat, CGFloat, CGFloat) in [
      (1133, 744, 182.5), (813, 744, 62.5), (744, 1133, 28), (650, 744, 16), (1024, 1366, 168)
    ] {
      XCTAssertEqual(CompanionLayout.chatInset(size: CGSize(width: width, height: height), idiom: .pad), expected)
    }
    XCTAssertEqual(CompanionLayout.chatInset(size: CGSize(width: 393, height: 852), idiom: .phone), 12)
  }

  @MainActor
  func testCallRibbonSeparatesRoomNoiseFromQuietSpeech() {
    XCTAssertLessThanOrEqual(CallRibbonView.displayMicLevel(0.045), 0.11)
    XCTAssertGreaterThan(CallRibbonView.displayMicLevel(0.065), 0.28)
    XCTAssertGreaterThan(CallRibbonView.displayMicLevel(0.09), 0.5)
    XCTAssertEqual(CallRibbonView.displayMicLevel(1), 1)
  }

  @MainActor
  func testSpeakingOffersTapToInterruptInTheCallStatusRow() throws {
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let controls = CallControlsView(frame: CGRect(x: 0, y: 0, width: 393, height: 220))
    let interrupt = try XCTUnwrap(descendants(controls).first { $0.accessibilityIdentifier == "call-interrupt" } as? UIButton)
    XCTAssertTrue(interrupt.isHidden)
    var action: String?
    controls.onAction = { action = $0 }
    controls.apply(CallState(active: true, startedAt: nil, muted: false, phase: "speaking"))
    XCTAssertFalse(interrupt.isHidden)
    XCTAssertEqual(interrupt.accessibilityLabel, "Interrupt reply")
    interrupt.sendActions(for: .touchUpInside)
    XCTAssertEqual(action, "interruptReply")
    controls.apply(CallState(active: true, startedAt: nil, muted: false, phase: "listening"))
    XCTAssertTrue(interrupt.isHidden)
  }

  @MainActor
  func testCallResponseStatusFitsAndKeepsControlsStable() throws {
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    for width: CGFloat in [320, 393, 744, 1024] {
      let controls = CallControlsView(frame: CGRect(x: 0, y: 0, width: width, height: 220))
      let label = try XCTUnwrap(descendants(controls).first { $0.accessibilityIdentifier == "call-phase" } as? UILabel)
      let hangup = try XCTUnwrap(descendants(controls).first { $0.accessibilityIdentifier == "call-end" } as? UIButton)
      let header = CallIndicatorView()
      var endFrame: CGRect?
      for (phase, text) in [("listening", "Listening"), ("working", "Thinking…"), ("responding", "Responding…"), ("speaking", "Speaking"), ("error", "Error"), ("listening", "Listening")] {
        var state = CallState(active: true, startedAt: nil, muted: phase == "working", phase: phase)
        state.label = text
        controls.apply(state)
        controls.setNeedsLayout()
        controls.layoutIfNeeded()
        XCTAssertEqual(label.text, text)
        XCTAssertGreaterThanOrEqual(label.bounds.width, label.intrinsicContentSize.width * label.minimumScaleFactor, "\(width) pt: \(phase)")
        let frame = hangup.convert(hangup.bounds, to: controls)
        XCTAssertEqual(frame, endFrame ?? frame)
        endFrame = frame

        header.apply(state)
        header.frame.size = header.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
        header.layoutIfNeeded()
        XCTAssertTrue(header.timerLabel.accessibilityLabel?.contains(text) == true)
        if state.showsResponseStatus {
          let visible = try XCTUnwrap(descendants(header).compactMap { $0 as? UILabel }.first { $0.text == text })
          XCTAssertFalse(visible.isHidden)
          XCTAssertGreaterThanOrEqual(visible.bounds.width, visible.intrinsicContentSize.width)
          XCTAssertLessThanOrEqual(header.frame.width, 200)
        }
      }
    }
  }

  @MainActor
  func testInCallModelSelectionOnPhoneAndPad() throws {
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    for width: CGFloat in [393, 744, 1024] {
      let controls = CallControlsView(frame: CGRect(x: 0, y: 0, width: width, height: 220))
      let button = try XCTUnwrap(descendants(controls).first { $0.accessibilityIdentifier == "call-model" } as? UIButton)
      let startedAt = Date().timeIntervalSince1970 * 1000 - 65_000
      var call = CallState(active: true, startedAt: startedAt, muted: false, phase: "speaking")
      call.speakable = true
      call.speak = true
      call.modelLabel = "Sonnet · Fast"
      controls.apply(call)
      controls.layoutIfNeeded()
      XCTAssertFalse(button.isHidden)
      XCTAssertEqual(button.configuration?.title, "Sonnet · Fast")
      var actions: [String] = []
      controls.onAction = { actions.append($0) }
      button.sendActions(for: .touchUpInside)
      XCTAssertEqual(actions, ["callModel"])
      call.modelLabel = "Fable · Smart"
      controls.apply(call)
      XCTAssertEqual(button.accessibilityValue, "Fable · Smart")
      XCTAssertEqual(controls.state.startedAt, startedAt)
      XCTAssertEqual(controls.state.phase, "speaking")
      controls.layoutIfNeeded()
      let image = UIGraphicsImageRenderer(bounds: controls.bounds).image { context in
        controls.layer.render(in: context.cgContext)
      }
      let attachment = XCTAttachment(image: image)
      attachment.name = "Master-Chief-call-model-\(Int(width))"
      attachment.lifetime = .keepAlways
      add(attachment)
    }
  }

  /// Narrow phones with a LONG model name: the dropdown and the compact debug button share one row, the label truncates (never wraps or clips vertically),
  /// nothing overlaps the call controls, and the phase caption sits beneath the ribbon with a height that does not change between phases.
  @MainActor
  func testCallModelAndDebugRowAndStatusCaptionAtNarrowWidths() throws {
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let longModel = "Claude Opus 5.5 (extended thinking) · High"
    for width: CGFloat in [320, 375, 393] {
      let controls = CallControlsView(frame: CGRect(x: 0, y: 0, width: width, height: 260))
      let model = try XCTUnwrap(descendants(controls).first { $0.accessibilityIdentifier == "call-model" } as? UIButton)
      let debug = try XCTUnwrap(descendants(controls).first { $0.accessibilityIdentifier == "call-debug" } as? UIButton)
      let caption = try XCTUnwrap(descendants(controls).first { $0.accessibilityIdentifier == "call-phase" } as? UILabel)
      let ribbon = try XCTUnwrap(descendants(controls).first { $0 is CallRibbonView })
      let startedAt = Date().timeIntervalSince1970 * 1000 - 65_000
      var captionHeights: Set<CGFloat> = []
      for phase in ["listening", "working", "responding", "speaking", "error"] {
        var call = CallState(active: true, startedAt: startedAt, muted: false, phase: phase)
        call.speakable = true; call.speak = true; call.modelLabel = longModel; call.debugAvailable = true; call.debug = phase == "responding"
        if phase == "error" { call.error = "Voice engine failed: microphone permission was revoked." }
        controls.apply(call)
        controls.frame = CGRect(x: 0, y: 0, width: width, height: controls.systemLayoutSizeFitting(CGSize(width: width, height: UIView.layoutFittingCompressedSize.height), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height)
        controls.layoutIfNeeded()
        let tag = "\(Int(width))pt/\(phase)"
        let modelFrame = model.convert(model.bounds, to: controls), debugFrame = debug.convert(debug.bounds, to: controls)
        let captionFrame = caption.convert(caption.bounds, to: controls), ribbonFrame = ribbon.convert(ribbon.bounds, to: controls)
        // One row: both controls fully inside the card, side by side, vertically centred together; the dropdown is a single 30 pt line.
        XCTAssertFalse(model.isHidden); XCTAssertFalse(debug.isHidden)
        XCTAssertEqual(modelFrame.height, 30, accuracy: 0.5, "\(tag) dropdown height")
        XCTAssertGreaterThanOrEqual(debugFrame.width, 44, tag); XCTAssertGreaterThanOrEqual(debugFrame.height, 44, "\(tag) tap target")
        XCTAssertLessThanOrEqual(modelFrame.maxX, debugFrame.minX + 0.5, "\(tag) dropdown overlaps the debug button")
        XCTAssertEqual(modelFrame.midY, debugFrame.midY, accuracy: 1, "\(tag) not on one row")
        XCTAssertGreaterThanOrEqual(modelFrame.minX, 0, tag); XCTAssertLessThanOrEqual(debugFrame.maxX, width, tag)
        // The title is one line and its glyphs fit the button's text area, or it is truncated; it is never taller than the button.
        let button = try XCTUnwrap(model as UIButton?)
        XCTAssertEqual(button.configuration?.titleLineBreakMode, .byTruncatingMiddle, tag)
        // The call controls (mute / just listen / hang up) stay below the row, inside the screen.
        for id in ["call-mute", "call-listen", "call-end"] {
          let v = try XCTUnwrap(descendants(controls).first { $0.accessibilityIdentifier == id }, "\(tag) \(id) missing")
          let f = v.convert(v.bounds, to: controls)
          XCTAssertGreaterThanOrEqual(f.minY, max(modelFrame.maxY, debugFrame.maxY) - 0.5, "\(tag) \(id) overlaps the model row")
          XCTAssertGreaterThanOrEqual(f.minX, 0, tag); XCTAssertLessThanOrEqual(f.maxX, width, "\(tag) \(id) pushed off screen")
        }
        // Caption: beneath the ribbon, never over it, same height in every phase.
        XCTAssertGreaterThanOrEqual(captionFrame.minY, ribbonFrame.maxY - 0.5, "\(tag) caption overlaps the animation")
        XCTAssertFalse(captionFrame.intersects(ribbonFrame), tag)
        XCTAssertFalse(captionFrame.intersects(modelFrame), "\(tag) caption overlaps the dropdown")
        XCTAssertLessThanOrEqual(captionFrame.maxX, width, tag)
        captionHeights.insert(captionFrame.height.rounded())
        XCTAssertEqual(caption.text, call.statusText, tag)
        // Accessible state of the debug button.
        XCTAssertEqual(debug.accessibilityLabel, call.debug ? "Debug recording, on" : "Debug recording, off", tag)
        XCTAssertEqual(debug.accessibilityTraits.contains(.selected), call.debug, tag)
      }
      XCTAssertEqual(captionHeights.count, 1, "caption height changed between phases at \(Int(width)) pt: \(captionHeights)")
    }
  }

  /// Dynamic Type: the phase caption is never clipped at the default size or one size larger, and still sits beneath the animation.
  @MainActor
  func testStatusCaptionIsNotClippedAtDefaultAndLargerTextSizes() throws {
    guard #available(iOS 17.0, *) else { throw XCTSkip("trait overrides need iOS 17") }
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    for category: UIContentSizeCategory in [.large, .extraLarge] {
      let host = UIView(frame: CGRect(x: 0, y: 0, width: 375, height: 300))
      let controls = CallControlsView(frame: host.bounds)
      host.addSubview(controls)
      host.traitOverrides.preferredContentSizeCategory = category
      var call = CallState(active: true, startedAt: nil, muted: false, phase: "working")
      call.modelLabel = "Claude Opus 5.5 (extended thinking, 1M context) · High"; call.debugAvailable = true
      controls.apply(call)
      controls.frame = CGRect(x: 0, y: 0, width: 375, height: controls.systemLayoutSizeFitting(CGSize(width: 375, height: UIView.layoutFittingCompressedSize.height), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height)
      controls.layoutIfNeeded()
      let caption = try XCTUnwrap(descendants(controls).first { $0.accessibilityIdentifier == "call-phase" } as? UILabel)
      let ribbon = try XCTUnwrap(descendants(controls).first { $0 is CallRibbonView })
      XCTAssertEqual(caption.text, "Thinking…")
      XCTAssertGreaterThanOrEqual(caption.bounds.height, caption.font.lineHeight - 0.5, "caption clipped at \(category.rawValue)")
      XCTAssertGreaterThanOrEqual(caption.convert(caption.bounds, to: controls).minY, ribbon.convert(ribbon.bounds, to: controls).maxY - 0.5)
    }
  }

  /// The debug button reports a tap as the `callDebug` action, and its look differs by shape (ring vs filled dot), not only by colour.
  @MainActor
  func testDebugButtonActionAndStateShapes() throws {
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let controls = CallControlsView(frame: CGRect(x: 0, y: 0, width: 375, height: 260))
    let debug = try XCTUnwrap(descendants(controls).first { $0.accessibilityIdentifier == "call-debug" } as? UIButton)
    var call = CallState(active: true, startedAt: nil, muted: false, phase: "listening")
    call.modelLabel = "Sonnet · Fast"; call.debugAvailable = false
    controls.apply(call); controls.layoutIfNeeded()
    XCTAssertTrue(debug.isHidden, "no debug button when the Mac cannot set it")
    call.debugAvailable = true; controls.apply(call)
    let off = debug.configuration?.image
    var actions: [String] = []
    controls.onAction = { actions.append($0) }
    debug.sendActions(for: .touchUpInside)
    XCTAssertEqual(actions, ["callDebug"])
    call.debug = true; controls.apply(call)
    XCTAssertNotEqual(off?.withTintColor(.black, renderingMode: .alwaysOriginal).pngData(), debug.configuration?.image?.withTintColor(.black, renderingMode: .alwaysOriginal).pngData(), "recording glyph must differ in shape (ring vs filled dot)")
    XCTAssertEqual(debug.configuration?.baseForegroundColor, .systemRed)
    // A debug button with no model label still shows (the model row is hidden only when it has neither).
    call.modelLabel = nil; controls.apply(call); controls.layoutIfNeeded()
    XCTAssertFalse(debug.isHidden)
  }

  @MainActor
  func testComposerAgentAndDifficultyRemainVisibleAtPhoneAndTabletWidths() throws {
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    for width: CGFloat in [320, 393, 744, 1024] {
      let composer = ComposerView()
      composer.frame = CGRect(x: 0, y: 0, width: width, height: 180)
      composer.setSettings(agent: "Codex · Work", model: "Smart", access: "Ask", disabled: false)
      composer.setText("Keep my draft")
      composer.layoutIfNeeded()
      let agent = try XCTUnwrap(descendants(composer).first { $0.accessibilityLabel == "Agent: Codex · Work" } as? UIButton)
      let level = try XCTUnwrap(descendants(composer).first { $0.accessibilityLabel == "Difficulty: Smart" } as? UIButton)
      XCTAssertFalse(agent.isHidden); XCTAssertFalse(level.isHidden)
      XCTAssertEqual(level.configuration?.title, "Smart")
      let agentFrame = agent.convert(agent.bounds, to: composer)
      let levelFrame = level.convert(level.bounds, to: composer)
      XCTAssertLessThanOrEqual(agentFrame.maxX, levelFrame.minX)
      XCTAssertLessThanOrEqual(levelFrame.maxX, width)
      composer.setSettings(agent: "Claude · Work", model: "Custom", access: "Ask", disabled: false)
      XCTAssertEqual(level.configuration?.title, "Custom")
      XCTAssertTrue(descendants(composer).contains { ($0 as? UITextView)?.text == "Keep my draft" })
    }
  }

  @MainActor
  func testRecordingCuesStayOnTheirAxesAndReturnHome() {
    for width: CGFloat in [390, 744, 1024, 1366] {
      let window = UIWindow(frame: CGRect(x: 0, y: 0, width: width, height: 1000))
      let bar = DashboardRecordingBar(frame: CGRect(x: 0, y: 400, width: width, height: 160))
      window.addSubview(bar); bar.layoutIfNeeded()
      UIView.setAnimationsEnabled(false)
      defer { UIView.setAnimationsEnabled(true) }
      bar.update(active: true, destination: "Project")
      let finger = CGPoint(x: width - 80, y: 490)
      bar.update(active: true, destination: "Project", sendProgress: 0.5, fingerInWindow: finger)
      XCTAssertEqual(bar.sendCue.transform.tx, 0, accuracy: 0.01, "Send must stay on its vertical rail")
      bar.update(active: true, destination: "Project", cancelProgress: 0.5, fingerInWindow: finger)
      XCTAssertEqual(bar.cancelButton.transform.ty, 0, accuracy: 0.01, "Cancel must stay on its horizontal rail")
      XCTAssertEqual(bar.sendCue.transform.tx, 0, accuracy: 0.01)
      XCTAssertEqual(bar.sendCue.transform.ty, 0, accuracy: 0.01)
      bar.update(active: true, destination: "Project")
      XCTAssertEqual(bar.cancelButton.transform, .identity)
      XCTAssertEqual(bar.sendCue.transform, .identity)
    }
  }

  // Presentation-only quota samples: no connected accounts or provider calls.
  @MainActor
  func testComposerPrimaryActionSwitchesWithText() throws {
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let composer = ComposerView()
    composer.frame = CGRect(x: 0, y: 0, width: 393, height: 150)
    composer.setVoice(enabled: true, state: "idle")
    composer.layoutIfNeeded()
    let mic = try XCTUnwrap(descendants(composer).first { $0.accessibilityLabel == "Dictate" })
    let send = try XCTUnwrap(descendants(composer).first { $0.accessibilityLabel == "Send" } as? UIButton)
    XCTAssertFalse(mic.isHidden)
    XCTAssertTrue(send.isHidden)
    XCTAssertEqual(mic.bounds.width, 34, accuracy: 1)
    XCTAssertEqual(mic.convert(mic.bounds, to: composer).midX, send.convert(send.bounds, to: composer).midX, accuracy: 1)
    composer.setText("Hello")
    XCTAssertTrue(mic.isHidden)
    XCTAssertFalse(send.isHidden)
    XCTAssertTrue(send.isEnabled)
    composer.setText(" \n")
    XCTAssertFalse(mic.isHidden)
    XCTAssertTrue(send.isHidden)
    composer.appendText("Dictated draft")
    XCTAssertTrue(mic.isHidden)
    XCTAssertFalse(send.isHidden)
    composer.setText("")
    composer.setVoice(enabled: false, state: "idle")
    XCTAssertTrue(mic.isHidden)
    XCTAssertFalse(send.isHidden)
    XCTAssertFalse(send.isEnabled)
  }

  @MainActor
  func testTranscriptionBadgeLiftsAndNewTranscriptionInterruptsItsExit() async throws {
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 250))
    let root = UIViewController()
    window.rootViewController = root
    let composer = ComposerView()
    root.view.addSubview(composer)
    composer.frame = CGRect(x: 0, y: 0, width: 393, height: 150)
    window.isHidden = false
    defer { window.isHidden = true }
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    composer.setVoice(enabled: true, state: "transcribing")
    composer.layoutIfNeeded()
    let badge = try XCTUnwrap(descendants(composer).first { $0.accessibilityIdentifier == "transcription-badge" })
    composer.setVoice(enabled: true, state: "idle")
    XCTAssertEqual(badge.alpha, 0)
    XCTAssertEqual(badge.transform.ty, Motion.reduced ? 0 : -22, accuracy: 0.01)
    composer.setVoice(enabled: true, state: "transcribing")
    try await Task.sleep(nanoseconds: 400_000_000)
    XCTAssertFalse(badge.isHidden)
    XCTAssertEqual(badge.alpha, 1)
    XCTAssertTrue(badge.transform.isIdentity)
  }

  @MainActor
  func testTranscriptionKeepsAColoredCapsuleAndResetsForNextJob() throws {
    let animations = UIView.areAnimationsEnabled
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(animations) }
    for width: CGFloat in [320, 393, 744] {
      let composer = ComposerView()
      composer.frame = CGRect(x: 0, y: 0, width: width, height: 150)
      composer.setVoice(enabled: true, state: "transcribing")
      composer.layoutIfNeeded()
      func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
      let badge = try XCTUnwrap(descendants(composer).first { $0.accessibilityIdentifier == "transcription-badge" })
      let mic = try XCTUnwrap(descendants(composer).first { $0.accessibilityLabel == "Dictate" })
      let spinner = try XCTUnwrap(descendants(badge).first { $0 is UIActivityIndicatorView } as? UIActivityIndicatorView)
      XCTAssertFalse(badge.isHidden)
      XCTAssertTrue(spinner.isAnimating)
      XCTAssertEqual(badge.layer.cornerRadius, badge.bounds.height / 2, accuracy: 1)
      XCTAssertGreaterThan(badge.backgroundColor?.cgColor.alpha ?? 0, 0)
      let recordingPill = try XCTUnwrap(descendants(composer).first { $0 is RecordingStatusLabel })
      XCTAssertEqual(badge.frame, recordingPill.frame)
      XCTAssertEqual(badge.bounds.height, 44)
      let caption = try XCTUnwrap(descendants(badge).first { $0 is UILabel } as? UILabel)
      XCTAssertEqual(caption.text, "Transcribing…")
      XCTAssertEqual(caption.textColor, RecordingStatusLabel.recordingGreen)
      XCTAssertEqual(spinner.color, RecordingStatusLabel.recordingGreen)
      XCTAssertTrue(mic.isUserInteractionEnabled)
      if width == 393 {
        for style in [UIUserInterfaceStyle.light, .dark] {
          composer.overrideUserInterfaceStyle = style
          let renderer = UIGraphicsImageRenderer(bounds: composer.bounds)
          let attachment = XCTAttachment(image: renderer.image { context in composer.layer.render(in: context.cgContext) })
          attachment.name = style == .dark ? "Green transcription pill dark" : "Green transcription pill light"
          attachment.lifetime = .keepAlways
          add(attachment)
        }
      }
      XCTAssertGreaterThanOrEqual(badge.bounds.height, 32)
      composer.setVoice(enabled: true, state: "idle")
      XCTAssertTrue(badge.isHidden)
      XCTAssertFalse(spinner.isAnimating)
      composer.setVoice(enabled: true, state: "transcribing")
      XCTAssertFalse(badge.isHidden)
      XCTAssertEqual(badge.alpha, 1)
      XCTAssertTrue(badge.transform.isIdentity)
    }
  }

  @MainActor
  func testMicrophoneRemainsAvailableWhileTranscribing() throws {
    let composer = ComposerView()
    composer.setVoice(enabled: true, state: "transcribing")
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let mic = try XCTUnwrap(descendants(composer).first { $0.accessibilityLabel == "Dictate" } as? UIButton)
    XCTAssertTrue(mic.isEnabled)
    XCTAssertFalse(mic.isHidden)
  }

  func testCommanderDashboardDecodesMissingAndNullCounts() throws {
    for counts in ["", #", "needsYou":1, "running":2"#, #", "needsYou":null, "running":null, "doneToday":null"#, #", "needsYou":3, "running":4, "doneToday":5"#] {
      let json = """
      {"connected":true,"busy":false,"agent":"","projects":[],"commander":{"id":"c","name":"Commander"\(counts)}}
      """
      let model = try JSONDecoder().decode(DashboardModel.self, from: Data(json.utf8))
      let commander = try XCTUnwrap(model.commander)
      XCTAssertEqual(commander.doneToday, counts.contains("5") ? 5 : 0)
      XCTAssertEqual(commander.needsYou, counts.contains("3") ? 3 : counts.contains("1") ? 1 : 0)
      XCTAssertEqual(commander.running, counts.contains("4") ? 4 : counts.contains("2") ? 2 : 0)
    }
  }

  func testVoiceRecordingAllowsTenMinutesOfSpeech() {
    XCTAssertEqual(VoiceRecorder.maxSeconds, 600)
  }

  @MainActor
  func testRecordingArrowStaysInsideTabletWindowDuringSwipe() {
    for size in [CGSize(width: 744, height: 1133), CGSize(width: 1133, height: 744)] {
      let window = UIWindow(frame: CGRect(origin: .zero, size: size))
      let root = UIViewController()
      window.rootViewController = root
      window.isHidden = false
      defer { window.isHidden = true }
      let bar = DashboardRecordingBar(frame: CGRect(x: 0, y: size.height - 120, width: size.width, height: 120))
      root.view.addSubview(bar)
      bar.update(active: true, destination: "Sample")
      bar.layoutIfNeeded()
      for finger in [CGPoint(x: size.width - 2, y: 2), CGPoint(x: -20, y: -20), CGPoint(x: size.width + 20, y: size.height + 20)] {
        bar.update(active: true, destination: "Sample", sendProgress: 1, fingerInWindow: finger)
        let rect = bar.sendCue.convert(bar.sendCue.bounds, to: window)
        XCTAssertTrue(window.bounds.inset(by: window.safeAreaInsets).contains(rect), "Arrow left visible window: \(rect)")
      }
      bar.update(active: false, destination: "Sample")
    }
  }

  @MainActor
  func testRecordingFeedbackFitsPhoneAndTabletControlRow() throws {
    let animationsEnabled = UIView.areAnimationsEnabled
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(animationsEnabled) }
    for dark in [false, true] {
    for width: CGFloat in [320, 393, 744] {
      let composer = ComposerView()
      let window = UIWindow(frame: CGRect(x: 0, y: 0, width: width, height: 200))
      let root = UIViewController()
      window.rootViewController = root
      window.overrideUserInterfaceStyle = dark ? .dark : .light
      root.view.addSubview(composer)
      window.isHidden = false
      defer { window.isHidden = true }
      composer.setVoice(enabled: true, state: "idle")
      composer.frame = CGRect(x: 0, y: 0, width: width, height: 150)
      func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
      let label = try XCTUnwrap(descendants(composer).first { $0 is RecordingStatusLabel } as? RecordingStatusLabel)
      label.isHidden = false
      label.showWaveform = true
      for index in 0..<32 { label.level = 0.12 + abs(sin(CGFloat(index) * 0.7)) * 0.7 }
      label.elapsed = 12
      label.text = "0:12"
      composer.presentRecording(true, armed: false)
      composer.layoutIfNeeded()
      XCTAssertGreaterThanOrEqual(label.bounds.width, label.intrinsicContentSize.width - 1)
      XCTAssertGreaterThanOrEqual(label.bounds.height, label.intrinsicContentSize.height - 1)
      let cue = try XCTUnwrap(descendants(composer).first { $0.accessibilityIdentifier == "recording-send-cue" })
      XCTAssertEqual(cue.alpha, 1)
      XCTAssertTrue(cue.isUserInteractionEnabled)
      let cancel = try XCTUnwrap(descendants(composer).first { $0.accessibilityIdentifier == "recording-cancel" })
      XCTAssertFalse(cancel.isHidden)
      XCTAssertEqual(cancel.bounds.width, 44)
      XCTAssertTrue(composer.hitTest(cue.convert(CGPoint(x: 22, y: 22), to: composer), with: nil) === cue)
      let mic = try XCTUnwrap(descendants(composer).first { $0.accessibilityLabel == "Dictate" })
      XCTAssertEqual(cue.convert(cue.bounds, to: composer).midX, mic.convert(mic.bounds, to: composer).midX, accuracy: 1)
      XCTAssertEqual(mic.convert(mic.bounds, to: composer).midY - cue.convert(cue.bounds, to: composer).midY, 64, accuracy: 1)
      let renderer = UIGraphicsImageRenderer(bounds: composer.bounds)
      var image: UIImage!
      composer.traitCollection.performAsCurrent {
        image = renderer.image { context in composer.layer.render(in: context.cgContext) }
      }
      let attachment = XCTAttachment(image: image)
      attachment.name = "Recording pill \(Int(width))pt \(dark ? "dark" : "light")"
      attachment.lifetime = .keepAlways
      add(attachment)
      composer.presentRecording(true, armed: false, progress: 0.5)
      XCTAssertEqual(cue.transform.a, 1.5, accuracy: 0.001)
      if !Motion.reduced { XCTAssertEqual(cue.transform.ty, -4, accuracy: 0.001) }
      composer.presentRecording(true, armed: true)
      XCTAssertEqual(cue.transform.a, 2, accuracy: 0.001)
      if !Motion.reduced { XCTAssertEqual(cue.transform.ty, -8, accuracy: 0.001) }
      if !Motion.reduced {
        composer.presentRecording(true, armed: false, progress: 0)
        let rest = cue.superview!.convert(cue.center, to: nil)
        composer.presentRecording(true, armed: false, progress: 0, fingerInWindow: CGPoint(x: rest.x + 30, y: rest.y - 80))
        XCTAssertEqual(cue.superview!.convert(cue.center, to: nil).y, rest.y, accuracy: 0.5)
        let finger = CGPoint(x: rest.x + 30, y: rest.y - 80)
        composer.presentRecording(true, armed: true, progress: 1, fingerInWindow: finger)
        let armedCentre = cue.convert(CGPoint(x: cue.bounds.midX, y: cue.bounds.midY), to: nil)
        let safe = window.bounds.inset(by: window.safeAreaInsets)
        XCTAssertEqual(armedCentre.x, rest.x, accuracy: 0.5)
        let halfHeight = cue.bounds.height * cue.transform.d / 2
        XCTAssertEqual(armedCentre.y, max(safe.minY + halfHeight, min(safe.maxY - halfHeight, finger.y)), accuracy: 0.5)
        composer.presentRecording(true, armed: true)
      }
      let actual = try XCTUnwrap(cue.backgroundColor?.cgColor.components)
      let expected = try XCTUnwrap(composer.tintColor.resolvedColor(with: composer.traitCollection).cgColor.components)
      XCTAssertEqual(actual.count, expected.count)
      for (a, e) in zip(actual, expected) { XCTAssertEqual(a, e, accuracy: 0.0001) }
      if width == 393 {
        composer.traitCollection.performAsCurrent {
          image = renderer.image { context in composer.layer.render(in: context.cgContext) }
        }
        let active = XCTAttachment(image: image)
        active.name = "Recording active target \(dark ? "dark" : "light")"
        active.lifetime = .keepAlways
        add(active)
      }
      composer.presentRecording(true, armed: false, cancelProgress: 1)
      XCTAssertEqual(cancel.transform.a, 1.5, accuracy: 0.001)
      let cancelComponents = try XCTUnwrap(cancel.tintColor.cgColor.components)
      let redComponents = try XCTUnwrap(UIColor.systemRed.resolvedColor(with: composer.traitCollection).cgColor.components)
      XCTAssertEqual(cancelComponents.count, redComponents.count)
      for (a, e) in zip(cancelComponents, redComponents) { XCTAssertEqual(a, e, accuracy: 0.0001) }
      composer.presentRecording(false, armed: false)
      XCTAssertEqual(cancel.transform.a, 1, accuracy: 0.001)
      XCTAssertEqual(cue.alpha, 0)
    }
    }
  }

  func testTapLatchesAndHoldReleaseSends() {
    XCTAssertFalse(RecordingSwipe.sendsOnRelease(duration: 0.1, armed: false))
    XCTAssertFalse(RecordingSwipe.sendsOnRelease(duration: 0.299, armed: false))
    XCTAssertTrue(RecordingSwipe.sendsOnRelease(duration: 0.3, armed: false))
    XCTAssertTrue(RecordingSwipe.sendsOnRelease(duration: 2, armed: false))
    XCTAssertTrue(RecordingSwipe.sendsOnRelease(duration: 0.1, armed: true))
  }

  func testRecordingUpwardSwipeFeedback() {
    let origin = CGPoint(x: 160, y: 400)
    XCTAssertFalse(RecordingSwipe.shouldSend(origin: origin, end: origin))
    XCTAssertFalse(RecordingSwipe.shouldSend(origin: origin, end: CGPoint(x: 160, y: 337)))
    XCTAssertTrue(RecordingSwipe.shouldSend(origin: origin, end: CGPoint(x: 160, y: 336)))
    XCTAssertTrue(RecordingSwipe.shouldSend(origin: origin, end: CGPoint(x: 200, y: 280)))
    XCTAssertTrue(RecordingSwipe.shouldSend(origin: origin, end: CGPoint(x: 257, y: 280)))
    XCTAssertTrue(RecordingSwipe.shouldSend(origin: origin, end: CGPoint(x: 300, y: -800)))
    XCTAssertTrue(RecordingSwipe.shouldCancel(origin: origin, end: CGPoint(x: -100, y: 350)))
    XCTAssertFalse(RecordingSwipe.shouldSend(origin: origin, end: CGPoint(x: -100, y: 350)))
    XCTAssertFalse(RecordingSwipe.shouldCancel(origin: origin, end: CGPoint(x: -100, y: -800)))
    XCTAssertFalse(RecordingSwipe.shouldSend(origin: origin, end: CGPoint(x: 160, y: 450)))
    // Returning below the threshold cancels even after previously reaching send.
    XCTAssertFalse(RecordingSwipe.shouldSend(origin: origin, end: CGPoint(x: 160, y: 390)))
  }

  func testCardMenuSuppressedOnMicAndWhileRecording() {
    let mic = CGRect(x: 100, y: 50, width: 44, height: 44)
    let create = CGRect(x: 40, y: 50, width: 44, height: 44)
    XCTAssertFalse(DashboardCardView.menuAllowed(at: CGPoint(x: 122, y: 72), excluded: [mic, create], recording: false))
    XCTAssertFalse(DashboardCardView.menuAllowed(at: CGPoint(x: 150, y: 72), excluded: [mic, create], recording: false))
    XCTAssertFalse(DashboardCardView.menuAllowed(at: CGPoint(x: 62, y: 72), excluded: [mic, create], recording: false))
    XCTAssertTrue(DashboardCardView.menuAllowed(at: CGPoint(x: 200, y: 200), excluded: [mic, create], recording: false))
    XCTAssertFalse(DashboardCardView.menuAllowed(at: CGPoint(x: 200, y: 200), excluded: [mic, create], recording: true))
    let card = DashboardCardView(frame: CGRect(x: 0, y: 0, width: 300, height: 300))
    let micView = UIButton(frame: mic); card.addSubview(micView)
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 300, height: 300)); window.addSubview(card); window.isHidden = false
    card.visibilityAction = {}
    card.menuExcludedViews = [micView]
    let interaction = UIContextMenuInteraction(delegate: card)
    XCTAssertNil(card.contextMenuInteraction(interaction, configurationForMenuAtLocation: CGPoint(x: 122, y: 72)))
    XCTAssertNotNil(card.contextMenuInteraction(interaction, configurationForMenuAtLocation: CGPoint(x: 250, y: 250)))
    card.isRecordingActive = { true }
    XCTAssertNil(card.contextMenuInteraction(interaction, configurationForMenuAtLocation: CGPoint(x: 250, y: 250)))
  }

  @MainActor
  func testPinnedGroupCardMenu() throws {
    let json = #"""
    {"connected":true,"busy":false,"agent":"x","workspaces":[{"id":"w1","name":"W1"},{"id":"w2","name":"W2"}],
     "projects":[
      {"id":"a","name":"Alpha","color":"#4f8cff","assistant":"","activity":"","model":"","canStart":true,"pinned":true},
      {"id":"b","name":"Beta","color":"#34c759","assistant":"","activity":"","model":"","canStart":true}],
     "projectGroups":[{"id":"__pinned__","name":"Pinned","projects":["a"]},{"id":"w1","name":"W1","projects":["b"]}]}
    """#
    let model = try JSONDecoder().decode(DashboardModel.self, from: Data(json.utf8))
    XCTAssertEqual(model.projects[0].pinned, true)
    XCTAssertNil(model.projects[1].pinned, "a model without pinned must decode")
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
    let dashboard = DashboardView(frame: window.bounds)
    window.addSubview(dashboard); window.isHidden = false
    defer { window.isHidden = true }
    var actions: [DashboardActionPayload] = []
    dashboard.onAction = { actions.append($0) }
    dashboard.apply(model); dashboard.layoutIfNeeded()
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let cards = descendants(dashboard).compactMap { $0 as? DashboardCardView }
    XCTAssertEqual(cards.count, 2)
    func titles(_ card: DashboardCardView) throws -> [String] {
      let menu = card.buildMenu()
      return menu.children.compactMap { ($0 as? UIAction)?.title }
    }
    let pinned = try titles(cards[0])
    XCTAssertEqual(pinned, ["Unpin project", "Hide project"])
    let other = try titles(cards[1])
    XCTAssertEqual(other.first, "Pin project")
    XCTAssertTrue(other.contains("Remove from workspace"))
    XCTAssertTrue(other.contains("Move to another workspace…"))
  }

  @MainActor
  func testDashboardRecordingControlsStayAbovePressedMic() {
    for size in [CGSize(width: 393, height: 852), CGSize(width: 768, height: 1024), CGSize(width: 1194, height: 834)] {
      let dashboard = DashboardView(frame: CGRect(origin: .zero, size: size))
      let mic = UIButton(frame: CGRect(x: size.width / 2, y: 300, width: 48, height: 48))
      dashboard.addSubview(mic)
      dashboard.presentRecordingBar(active: true, destination: "Sample", anchor: mic)
      let bar = dashboard.subviews.compactMap { $0 as? DashboardRecordingBar }.first!
      XCTAssertLessThanOrEqual(bar.frame.maxY, mic.frame.minY - 8)
      XCTAssertLessThan(abs(bar.frame.maxX - 38 - mic.frame.midX), 50)
      XCTAssertGreaterThanOrEqual(bar.frame.minX, dashboard.bounds.minX)
      XCTAssertLessThanOrEqual(bar.frame.maxX, dashboard.bounds.maxX)
    }
  }

  @MainActor
  func testDashboardRecordingControlsFlipBelowTopEdge() {
    for size in [CGSize(width: 393, height: 852), CGSize(width: 768, height: 1024), CGSize(width: 1194, height: 834)] {
      for x in [CGFloat(0), size.width - 48] {
        let dashboard = DashboardView(frame: CGRect(origin: .zero, size: size))
        let mic = UIButton(frame: CGRect(x: x, y: 8, width: 48, height: 48))
        dashboard.addSubview(mic)
        dashboard.presentRecordingBar(active: true, destination: "Sample", anchor: mic)
        let bar = dashboard.subviews.compactMap { $0 as? DashboardRecordingBar }.first!
        XCTAssertGreaterThanOrEqual(bar.frame.minY, mic.frame.maxY + 8)
        XCTAssertLessThanOrEqual(bar.frame.maxY, dashboard.bounds.maxY)
        XCTAssertGreaterThanOrEqual(bar.frame.minX, dashboard.bounds.minX)
        XCTAssertLessThanOrEqual(bar.frame.maxX, dashboard.bounds.maxX)
      }
    }
  }

  func testDashboardRecordingBarPinsToBottomAndMatchesComposerControls() throws {
    let animationsEnabled = UIView.areAnimationsEnabled
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(animationsEnabled) }
    var sent: [String] = []
    for dark in [false, true] {
      let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 852))
      window.overrideUserInterfaceStyle = dark ? .dark : .light
      let root = UIViewController()
      let dashboard = DashboardView(frame: window.bounds)
      root.view.addSubview(dashboard)
      window.rootViewController = root
      window.isHidden = false
      defer { window.isHidden = true }
      dashboard.onAction = { sent.append($0.action) }
      let data = Data(##"{"connected":true,"busy":false,"agent":"Project defaults","projects":[{"id":"sample","name":"Sample","color":"#123456","assistant":"","activity":"","model":"","canStart":true}]}"##.utf8)
      dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: data))
      dashboard.layoutIfNeeded()
      func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
      let bar = try XCTUnwrap(descendants(dashboard).first { $0.accessibilityIdentifier == "dashboard-recording-bar" } as? DashboardRecordingBar)
      XCTAssertTrue(bar.isHidden)
      dashboard.presentRecordingBar(active: true, destination: "Sample")
      for index in 0..<32 { bar.pill.level = 0.12 + abs(sin(CGFloat(index) * 0.7)) * 0.7 }
      bar.tick(elapsed: 12, level: 0.5)
      dashboard.contentOffset = CGPoint(x: 0, y: 0)
      dashboard.layoutIfNeeded()
      XCTAssertFalse(bar.isHidden)
      XCTAssertEqual(bar.destination.text, "To Sample")
      XCTAssertEqual(bar.frame.maxY, dashboard.bounds.maxY, accuracy: 0.5)
      XCTAssertEqual(bar.pill.bounds.width, 224, accuracy: 0.5)
      XCTAssertLessThan(bar.sendCue.frame.maxY, bar.pill.frame.minY)
      XCTAssertEqual(bar.cancelButton.frame.minX, bar.pill.frame.minX, accuracy: 0.5)
      XCTAssertEqual(bar.cancelButton.bounds.width, 44)
      XCTAssertEqual(bar.sendCue.bounds.width, 44)
      XCTAssertEqual(bar.cancelButton.accessibilityLabel, "Cancel recording")
      let renderer = UIGraphicsImageRenderer(bounds: dashboard.bounds)
      var image: UIImage!
      dashboard.traitCollection.performAsCurrent {
        image = renderer.image { context in dashboard.layer.render(in: context.cgContext) }
      }
      let shot = XCTAttachment(image: image)
      shot.name = "Dashboard recording bar \(dark ? "dark" : "light")"
      shot.lifetime = .keepAlways
      add(shot)
      dashboard.presentRecordingBar(active: true, destination: "Sample", sendProgress: 1)
      XCTAssertEqual(bar.sendCue.transform.a, 2, accuracy: 0.001)
      if !Motion.reduced {
        dashboard.presentRecordingBar(active: true, destination: "Sample", sendProgress: 0, fingerInWindow: CGPoint(x: 50, y: 50))
        let rest = bar.sendCue.superview!.convert(bar.sendCue.center, to: nil)
        let finger = CGPoint(x: rest.x - 40, y: rest.y - 200)
        dashboard.presentRecordingBar(active: true, destination: "Sample", sendProgress: 1, fingerInWindow: finger)
        let centre = bar.sendCue.convert(CGPoint(x: bar.sendCue.bounds.midX, y: bar.sendCue.bounds.midY), to: nil)
        XCTAssertEqual(centre.x, rest.x, accuracy: 0.5)
        XCTAssertEqual(centre.y, finger.y, accuracy: 0.5)
      }
      dashboard.presentRecordingBar(active: true, destination: "Sample", cancelProgress: 1)
      XCTAssertEqual(bar.cancelButton.transform.a, 1.5, accuracy: 0.001)
      if !Motion.reduced {
        let rest = bar.cancelButton.superview!.convert(bar.cancelButton.center, to: nil)
        let finger = CGPoint(x: rest.x - 80, y: rest.y - 30)
        dashboard.presentRecordingBar(active: true, destination: "Sample", cancelProgress: 1, fingerInWindow: finger)
        let centre = bar.cancelButton.convert(CGPoint(x: 22, y: 22), to: nil)
        XCTAssertEqual(centre.x, finger.x, accuracy: 0.5)
        XCTAssertEqual(centre.y, rest.y, accuracy: 0.5)
      }
      dashboard.presentRecordingBar(active: false, destination: "Sample")
      XCTAssertFalse(bar.presented)
    }
    let payload = try JSONEncoder().encode(DashboardActionPayload(action: "voice", project: "p", path: "/x", send: true))
    XCTAssertTrue(String(decoding: payload, as: UTF8.self).contains("\"send\":true"))
    let plain = try JSONEncoder().encode(DashboardActionPayload(action: "open"))
    XCTAssertFalse(String(decoding: plain, as: UTF8.self).contains("send"))
  }

  @MainActor
  func testDashboardSendingDoesNotMoveCards() throws {
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    for width: CGFloat in [393, 768, 1024, 1366] {
      let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: width, height: 1000))
      func apply(_ sending: Bool) throws {
        let json = """
        {"connected":true,"busy":false,"agent":"Project defaults","projects":[
        {"id":"a","name":"A","color":"#777777","assistant":"","activity":"","model":"","canStart":true,"sending":\(sending)},
        {"id":"b","name":"Second","color":"#777777","assistant":"","activity":"","model":"","canStart":true}]}
        """
        dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: Data(json.utf8)))
        dashboard.layoutIfNeeded(); dashboard.layoutIfNeeded()
      }
      func frames() -> [CGRect] { descendants(dashboard).filter { $0 is DashboardCardView }.map { $0.convert($0.bounds, to: dashboard) } }
      try apply(false)
      let idle = frames()
      XCTAssertEqual(idle.count, 2)
      try apply(true)
      XCTAssertEqual(frames(), idle, "Sending changed card geometry at width \(width)")
      XCTAssertTrue(descendants(dashboard).contains { ($0 as? UIActivityIndicatorView)?.isAnimating == true })
      try apply(false)
      XCTAssertEqual(frames(), idle)
    }
  }

  @MainActor
  func testDashboardRecentSectionSitsBetweenCardsAndStatsAndOpensThread() throws {
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let json = """
    {"connected":true,"busy":false,"agent":"Project defaults","projects":[
    {"id":"a","name":"A","color":"#777777","assistant":"","activity":"","model":"","canStart":true}],
    "recentThreads":[
    {"id":"r1","title":"First recent","project":"a","projectName":"Alpha","status":"running","unread":false,"extra":1},
    {"id":"r2","title":"Second recent","project":"b","projectName":"Beta","status":"idle","unread":true}],
    "stats":{"tiles":[{"label":"Threads","value":"3"}]}}
    """
    let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: 393, height: 1400))
    var actions: [DashboardActionPayload] = []
    dashboard.onAction = { actions.append($0) }
    dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: Data(json.utf8)))
    dashboard.layoutIfNeeded(); dashboard.layoutIfNeeded()
    let all = descendants(dashboard)
    let recent = try XCTUnwrap(all.first { $0.accessibilityIdentifier == "dashboard-recent" })
    let r1 = try XCTUnwrap(all.first { $0.accessibilityIdentifier == "dashboard-recent-r1" } as? UIButton)
    XCTAssertNotNil(all.first { $0.accessibilityIdentifier == "dashboard-recent-r2" })
    XCTAssertNil(all.first { $0.accessibilityIdentifier == "dashboard-needs-you" })
    XCTAssertTrue(all.contains { ($0 as? UILabel)?.text == "RECENT" })
    let recentFrame = recent.convert(recent.bounds, to: dashboard)
    let cards = all.filter { $0 is DashboardCardView }.map { $0.convert($0.bounds, to: dashboard) }
    let stats = try XCTUnwrap(all.first { $0.accessibilityIdentifier == "dashboard-stats" })
    let statsFrame = stats.convert(stats.bounds, to: dashboard)
    XCTAssertFalse(cards.isEmpty)
    XCTAssertGreaterThanOrEqual(recentFrame.minY, cards.map(\.maxY).max() ?? .infinity, "Recent must sit below the project cards")
    XCTAssertLessThanOrEqual(recentFrame.maxY, statsFrame.minY, "Recent must sit above Stats")
    XCTAssertTrue((r1.accessibilityLabel ?? "").contains("First recent"))
    r1.sendActions(for: .touchUpInside)
    XCTAssertEqual(actions.map(\.action), ["thread"])
    XCTAssertEqual(actions.first?.project, "a")
    XCTAssertEqual(actions.first?.thread, "r1")
  }

  @MainActor
  func testDashboardRecentSectionHiddenWhenEmptyOrMissing() throws {
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    for extra in ["", ",\"recentThreads\":[]", ",\"recentThreads\":null"] {
      let json = """
      {"connected":true,"busy":false,"agent":"Project defaults","projects":[
      {"id":"a","name":"A","color":"#777777","assistant":"","activity":"","model":"","canStart":true}]\(extra)}
      """
      let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: 393, height: 1000))
      dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: Data(json.utf8)))
      dashboard.layoutIfNeeded()
      let all = descendants(dashboard)
      XCTAssertFalse(all.contains { $0.accessibilityIdentifier?.hasPrefix("dashboard-recent") == true }, "extra=\(extra)")
      XCTAssertFalse(all.contains { ($0 as? UILabel)?.text == "RECENT" }, "extra=\(extra)")
    }
  }

  @MainActor
  func testDashboardRendersScreenshotsAcrossDevices() throws {
    let animationsEnabled = UIView.areAnimationsEnabled
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(animationsEnabled) }
    func thread(_ n: Int, _ title: String) -> String { ##"{"status":"running","unread":false,"id":"t\##(n)","title":"\##(title)"}"## }
    let long = "Investigate why the nightly export job silently drops attachments larger than ten megabytes on retry"
    let json = ##"""
    {"connected":true,"busy":false,"agent":"Project defaults","workspace":"Personal",
     "projects":[
      {"id":"a","name":"Lucy Platform","color":"#4f8cff","assistant":"","activity":"","model":"","canStart":true,"recent":[\##(thread(1, "Fix onboarding email bounce")),\##(thread(2, long)),\##(thread(3, "Refactor pipeline view"))]},
      {"id":"b","name":"Lucy Website","color":"#34c759","assistant":"","activity":"","model":"","canStart":true,"recent":[\##(thread(4, "Update pricing page copy"))]},
      {"id":"c","name":"Lucy Mobile","color":"#ff9f0a","assistant":"","activity":"","model":"","canStart":true},
      {"id":"d","name":"AI Juicing","color":"#bf5af2","assistant":"","activity":"","model":"","canStart":true,"recent":[\##(thread(5, "Recipe ranking prompt")),\##(thread(6, "Customer interview synthesis")),\##(thread(7, "Landing page A/B test plan"))]},
      {"id":"e","name":"A Very Long Project Name That Must Truncate Cleanly","color":"#ff453a","assistant":"","activity":"","model":"","canStart":true,"recent":[\##(thread(8, "Short"))]},
      {"id":"f","name":"Freddai","color":"#64d2ff","assistant":"","activity":"","model":"","canStart":true}],
     "projectGroups":[{"id":"g1","name":"Lucy","projects":["a","b","c"]},{"id":"g2","name":"AI Juicing","projects":["d","e"]},{"id":"g3","name":"Personal","projects":["f"]}]}
    """##
    let model = try JSONDecoder().decode(DashboardModel.self, from: Data(json.utf8))
    let out = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("output/dashboard-screens")
    try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
    let sizes: [(String, CGSize)] = [("ipad-landscape", CGSize(width: 1366, height: 1024)), ("ipad-portrait", CGSize(width: 1024, height: 1366)), ("iphone", CGSize(width: 393, height: 852))]
    for (name, size) in sizes {
      let window = UIWindow(frame: CGRect(origin: .zero, size: size))
      window.overrideUserInterfaceStyle = .dark
      let root = UIViewController()
      root.view.backgroundColor = ComposerView.threadBackground
      let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: size.width, height: size.height))
      root.view.addSubview(dashboard)
      window.rootViewController = root
      window.isHidden = false
      defer { window.isHidden = true }
      dashboard.setVoice(true)
      dashboard.apply(model)
      dashboard.layoutIfNeeded()
      dashboard.layoutIfNeeded()
      func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
      let views = descendants(dashboard)
      let cards = views.filter { $0 is DashboardCardView }
      XCTAssertEqual(cards.count, 6)
      // Controls share the header baseline and keep 44 pt targets.
      for id in ["a", "b", "c", "d", "e", "f"] {
        let create = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-new-\(id)" })
        let mic = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-mic-\(id)" })
        let card = try XCTUnwrap(cards.first { create.isDescendant(of: $0) })
        XCTAssertEqual(create.bounds.size, CGSize(width: 44, height: 44))
        XCTAssertEqual(create.convert(create.bounds, to: card).minY, mic.convert(mic.bounds, to: card).minY, accuracy: 0.5)
        XCTAssertEqual(mic.convert(mic.bounds, to: card).minX - create.convert(create.bounds, to: card).maxX, 12, accuracy: 0.5)
        if size.width >= 600 { XCTAssertEqual(create.convert(create.bounds, to: card).minY, 12, accuracy: 0.5) }
      }
      let row = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-thread-t1" })
      XCTAssertEqual(row.bounds.height, 34, accuracy: 0.5)
      let longRow = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-thread-t2" })
      let longTitle = try XCTUnwrap(descendants(longRow).compactMap { $0 as? UILabel }.first { $0.text == long })
      XCTAssertEqual(longTitle.numberOfLines, 1)
      XCTAssertEqual(longTitle.lineBreakMode, .byTruncatingTail)
      let status = try XCTUnwrap(descendants(longRow).first { $0 is StatusIndicatorView })
      XCTAssertEqual(status.convert(status.bounds, to: longRow).maxX, longRow.bounds.width, accuracy: 1)
      XCTAssertEqual(longTitle.convert(longTitle.bounds, to: longRow).maxX + 4, status.convert(status.bounds, to: longRow).minX, accuracy: 1)
      XCTAssertEqual(descendants(longRow).filter { $0 is StatusIndicatorView }.count, 1)

      XCTAssertNotNil(views.first { ($0 as? UILabel)?.text == "No threads yet" })
      let renderer = UIGraphicsImageRenderer(bounds: root.view.bounds)
      var image: UIImage!
      window.traitCollection.performAsCurrent {
        image = renderer.image { context in root.view.layer.render(in: context.cgContext) }
      }
      try XCTUnwrap(image.pngData()).write(to: out.appendingPathComponent("dashboard-\(name).png"))
      let shot = XCTAttachment(image: image); shot.name = "Dashboard \(name)"; shot.lifetime = .keepAlways; add(shot)
    }
  }

  @MainActor
  func testDashboardSharedDefaultsAreCompactAndResponsive() throws {
    for width: CGFloat in [320, 393, 744, 834, 1194] {
      let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: width, height: 1100))
      let window = UIWindow(frame: dashboard.bounds)
      window.overrideUserInterfaceStyle = .dark
      let root = UIViewController(); root.view.backgroundColor = .systemBackground
      root.view.addSubview(dashboard); window.rootViewController = root; window.isHidden = false
      defer { window.isHidden = true }
      let data = Data(##"{"connected":true,"busy":false,"agent":"Codex","hasControls":true,"model":"Smart","difficulty":"Smart","scope":{"selected":"all","options":[{"id":"all","label":"All projects","kind":"all"},{"id":"ws:w","label":"Work","kind":"workspace"},{"id":"project:sample","label":"Sample","kind":"project"}]},"projects":[{"id":"sample","name":"Sample","color":"#123456","assistant":"a","activity":"","model":"Old per-project model","canStart":true}]}"##.utf8)
      dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: data)); dashboard.layoutIfNeeded()
      func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
      let views = descendants(dashboard)
      XCTAssertFalse(views.contains { ($0 as? UILabel)?.text == "Your projects" }, "the Your projects heading is gone")
      let scope = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-scope" } as? UIButton)
      XCTAssertEqual(scope.configuration?.title, "All projects")
      XCTAssertNotNil(scope.menu, "scope is a menu")
      let options = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-view-options" } as? UIButton)
      let picker = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-agent" } as? UIButton)
      XCTAssertEqual(picker.configuration?.title, "Codex · Smart")
      XCTAssertEqual(picker.accessibilityValue, "Codex · Smart")
      XCTAssertFalse(views.contains { $0.accessibilityIdentifier == "dashboard-difficulty" || $0.accessibilityIdentifier == "dashboard-model-sample" })
      func rect(_ view: UIView) -> CGRect { view.convert(view.bounds, to: dashboard) }
      XCTAssertLessThan(rect(scope).maxX, rect(options).minX)
      XCTAssertLessThan(rect(options).maxX, rect(picker).minX)
      for view in [scope, options, picker] {
        XCTAssertEqual(rect(view).midY, rect(scope).midY, accuracy: 1)
        XCTAssertGreaterThanOrEqual(rect(view).height, 44)
        XCTAssertGreaterThanOrEqual(rect(view).minX, 0)
        XCTAssertLessThanOrEqual(rect(view).maxX, width)
        XCTAssertLessThanOrEqual(rect(view).maxY, rect(dashboard.workspace).minY)
      }
      var actions: [String] = []; dashboard.onAction = { actions.append($0.action) }
      picker.sendActions(for: .touchUpInside)
      XCTAssertEqual(actions, ["agent"])
      let out = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("output/dashboard-screens")
      try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
      let image = UIGraphicsImageRenderer(bounds: dashboard.bounds).image { context in dashboard.layer.render(in: context.cgContext) }
      try XCTUnwrap(image.pngData()).write(to: out.appendingPathComponent("shared-defaults-\(Int(width)).png"))
    }
  }

  @MainActor
  func testDashboardCompactControlsShareTitleRows() throws {
    let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: 393, height: 700))
    let data = Data(##"{"connected":true,"busy":false,"agent":"Project defaults","projects":[{"id":"sample","name":"Sample","color":"#123456","assistant":"","activity":"No activity","model":"Model default","canStart":false}]}"##.utf8)
    dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: data))
    dashboard.layoutIfNeeded()
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let views = descendants(dashboard)
    let create = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-new-sample" } as? UIButton)
    let mic = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-mic-sample" } as? UIButton)
    XCTAssertTrue(dashboard.touchesShouldCancel(in: create))
    XCTAssertNil(create.configuration?.title)
    XCTAssertNil(mic.configuration?.title)
    XCTAssertLessThanOrEqual(create.bounds.width, 48)
    XCTAssertEqual(mic.bounds.width, mic.bounds.height, accuracy: 0.5)
    XCTAssertEqual(mic.bounds.size, create.bounds.size)
    XCTAssertEqual(mic.configuration?.baseForegroundColor, create.configuration?.baseForegroundColor)
    XCTAssertEqual(mic.configuration?.background.backgroundColor, create.configuration?.background.backgroundColor)
    let title = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-project-sample" } as? UIButton)
    XCTAssertEqual(title.configuration?.baseForegroundColor, .label)
    let dot = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-dot-sample" })
    XCTAssertEqual(dot.backgroundColor, UIColor(red: 18.0 / 255, green: 52.0 / 255, blue: 86.0 / 255, alpha: 1))
    XCTAssertEqual(create.convert(create.bounds, to: dashboard).midY, mic.convert(mic.bounds, to: dashboard).midY, accuracy: 1)
    XCTAssertFalse(views.contains { ($0 as? UILabel)?.text == "No activity" })
    XCTAssertFalse(views.contains { ($0 as? UIButton)?.configuration?.title == "Model default" })
    XCTAssertFalse(views.contains { $0.accessibilityIdentifier == "dashboard-model-sample" })
    let agent = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-agent" })
    XCTAssertFalse(views.contains { ($0 as? UILabel)?.text == "Your projects" })
    XCTAssertLessThanOrEqual(agent.convert(agent.bounds, to: dashboard).maxY, dashboard.workspace.convert(dashboard.workspace.bounds, to: dashboard).minY)

  }

  @MainActor
  func testDashboardScopeMenuMarksSelectionAndReportsChoice() throws {
    let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: 393, height: 900))
    let data = Data(##"{"connected":true,"busy":false,"agent":"Defaults","scope":{"selected":"ws:w","options":[{"id":"all","label":"All projects","kind":"all"},{"id":"ws:w","label":"Work","kind":"workspace"},{"id":"project:a","label":"Alpha","kind":"project"}]},"projects":[{"id":"a","name":"Alpha","color":"","assistant":"","activity":"","model":"","canStart":false}]}"##.utf8)
    var action: DashboardActionPayload?
    dashboard.onAction = { action = $0 }
    dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: data)); dashboard.layoutIfNeeded()
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let scope = try XCTUnwrap(descendants(dashboard).first { $0.accessibilityIdentifier == "dashboard-scope" } as? UIButton)
    XCTAssertEqual(scope.configuration?.title, "Work")
    func actions(_ element: UIMenuElement) -> [UIAction] { (element as? UIMenu)?.children.flatMap(actions) ?? (element as? UIAction).map { [$0] } ?? [] }
    let all = (scope.menu?.children ?? []).flatMap(actions)
    XCTAssertEqual(all.map(\.title), ["All projects", "Work", "Alpha"])
    XCTAssertEqual(all.map(\.state), [.off, .on, .off])
    let alpha = try XCTUnwrap(all.first { $0.title == "Alpha" })
    alpha.performWithSender(nil, target: nil)
    XCTAssertEqual(action?.action, "scope")
    XCTAssertEqual(action?.scopeId, "project:a")
  }

  @MainActor
  func testDashboardPhoneHasTwoColumnsAndThreadLinks() throws {
    let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: 393, height: 900))
    let data = Data(##"{"connected":true,"busy":false,"agent":"Defaults","projects":[{"id":"a","name":"Alpha","color":"","assistant":"","activity":"","model":"","canStart":false,"recent":[{"id":"t1","title":"Recent task"}]},{"id":"b","name":"Beta","color":"","assistant":"","activity":"","model":"","canStart":false}]}"##.utf8)
    var action: DashboardActionPayload?
    dashboard.onAction = { action = $0 }
    dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: data))
    dashboard.layoutIfNeeded()
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    XCTAssertEqual(dashboard.workspace.bounds.width, 393, accuracy: 1)
    XCTAssertEqual(dashboard.workspace.convert(dashboard.workspace.bounds, to: dashboard).minX, 0, accuracy: 1)
    let views = descendants(dashboard)
    let a = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-project-a" })
    let b = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-project-b" })
    XCTAssertEqual(a.convert(a.bounds, to: dashboard).minY, b.convert(b.bounds, to: dashboard).minY, accuracy: 1)
    XCTAssertLessThan(a.convert(a.bounds, to: dashboard).maxX, b.convert(b.bounds, to: dashboard).minX)
    let link = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-thread-t1" } as? UIButton)
    link.sendActions(for: .touchUpInside)
    XCTAssertEqual(action?.action, "thread")
    XCTAssertEqual(action?.project, "a")
    XCTAssertEqual(action?.thread, "t1")
  }

  @MainActor
  func testDashboardWorkspaceFillsTabletWidthAndHasNoRedundantPicker() throws {
    let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: 900, height: 1000))
    dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: Data(#"{"connected":true,"busy":false,"agent":"Project defaults","workspace":"All workspaces","workspaceHeight":607,"projects":[]}"#.utf8)))
    dashboard.layoutIfNeeded()
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    XCTAssertFalse(descendants(dashboard).contains { $0.accessibilityIdentifier == "dashboard-workspace-picker" })
    XCTAssertEqual(dashboard.workspace.bounds.width, 900, accuracy: 1)
    do {
      XCTAssertEqual(dashboard.workspace.bounds.height, 607, accuracy: 1)
      dashboard.frame.size.width = 500
      dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: Data(#"{"connected":true,"busy":false,"agent":"Project defaults","workspaceHeight":345,"projects":[]}"#.utf8)))
      dashboard.setNeedsLayout()
      dashboard.layoutIfNeeded()
      XCTAssertEqual(dashboard.workspace.bounds.height, 345, accuracy: 1)
    }
  }

  @MainActor
  func testDashboardWorkspaceHeadingsPrecedeTheirShortcuts() throws {
    let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: 393, height: 1100))
    let data = Data(##"{"connected":true,"busy":false,"agent":"Project defaults","projects":[{"id":"a","name":"Alpha","color":"#123456","assistant":"","activity":"","model":"","canStart":true},{"id":"b","name":"Beta","color":"#123456","assistant":"","activity":"","model":"","canStart":true}],"projectGroups":[{"id":"work","name":"Work","projects":["a"]},{"id":"home","name":"Home","projects":["b"]}]}"##.utf8)
    dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: data))
    dashboard.layoutIfNeeded()
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let views = descendants(dashboard)
    let work = try XCTUnwrap(views.first { ($0 as? UILabel)?.text == "WORK" })
    let home = try XCTUnwrap(views.first { ($0 as? UILabel)?.text == "HOME" })
    let alpha = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-new-a" })
    let beta = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-new-b" })
    XCTAssertLessThan(work.convert(work.bounds, to: dashboard).midY, alpha.convert(alpha.bounds, to: dashboard).midY)
    XCTAssertLessThan(alpha.convert(alpha.bounds, to: dashboard).midY, home.convert(home.bounds, to: dashboard).midY)
    XCTAssertLessThan(home.convert(home.bounds, to: dashboard).midY, beta.convert(beta.bounds, to: dashboard).midY)
  }

  @MainActor
  func testDashboardProjectsPrecedeSummariesAndRefreshIsCompact() throws {
    let dashboard = DashboardView(frame: CGRect(x: 0, y: 0, width: 393, height: 900))
    let data = Data(##"{"connected":true,"busy":false,"agent":"Project defaults","projects":[{"id":"sample","name":"Sample","color":"#123456","assistant":"","activity":"No activity","model":"Model default","canStart":false}],"summaries":[{"date":"2026-11-05","label":"Today","text":"Cached summary","action":"Refresh","busy":false}]}"##.utf8)
    dashboard.apply(try JSONDecoder().decode(DashboardModel.self, from: data))
    dashboard.layoutIfNeeded()
    func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
    let views = descendants(dashboard)
    let project = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-new-sample" })
    let summary = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-summary-2026-11-05" })
    let refresh = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "dashboard-summary-action-2026-11-05" } as? UIButton)
    XCTAssertLessThan(dashboard.workspace.convert(dashboard.workspace.bounds, to: dashboard).maxY, project.convert(project.bounds, to: dashboard).minY)
    XCTAssertLessThan(project.convert(project.bounds, to: dashboard).maxY, summary.convert(summary.bounds, to: dashboard).minY)
    XCTAssertNil(refresh.configuration?.title)
    XCTAssertEqual(refresh.bounds.width, 44, accuracy: 1)
    XCTAssertEqual(refresh.accessibilityLabel, "Refresh Today summary")
  }

  func testSidebarUsesWindowSizeAndDeviceRatherThanScreenSize() {
    for size in [CGSize(width: 1133, height: 744), CGSize(width: 1194, height: 834), CGSize(width: 1366, height: 1024)] {
      XCTAssertTrue(CompanionLayout.showsSidebar(size: size, isPad: true, regularWidth: true))
      XCTAssertFalse(CompanionLayout.showsSidebar(size: size, isPad: false, regularWidth: true))
      XCTAssertFalse(CompanionLayout.showsSidebar(size: size, isPad: true, regularWidth: false))
    }
    for size in [CGSize(width: 834, height: 1194), CGSize(width: 744, height: 1133), CGSize(width: 600, height: 500), CGSize(width: 899, height: 600)] {
      XCTAssertFalse(CompanionLayout.showsSidebar(size: size, isPad: true, regularWidth: true))
    }
  }

  /// The drawer is gone: the container just hosts the navigation controller full size and follows its own bounds.
  @MainActor
  func testShellContainerHostsContentFullSizeWithoutADrawer() {
    let content = UIViewController()
    let container = ShellContainerViewController(content: content)
    container.loadViewIfNeeded()
    for size in [CGSize(width: 430, height: 932), CGSize(width: 1194, height: 834), CGSize(width: 600, height: 500)] {
      container.view.frame = CGRect(origin: .zero, size: size)
      container.view.setNeedsLayout()
      container.view.layoutIfNeeded()
      XCTAssertTrue(container.content === content)
      XCTAssertTrue(content.parent === container)
      XCTAssertEqual(content.view.frame, CGRect(origin: .zero, size: size))
      XCTAssertEqual(container.view.gestureRecognizers?.count ?? 0, 0, "No edge-swipe recognizers any more")
      XCTAssertFalse(content.view.accessibilityElementsHidden)
    }
  }

  @MainActor
  func testPreviewControllerRendersBannerAndScreenshot() throws {
    let out = URL(fileURLWithPath: #filePath).deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("output/preview-screens")
    try FileManager.default.createDirectory(at: out, withIntermediateDirectories: true)
    for (name, style, error) in [("preview-light-error", UIUserInterfaceStyle.light, true), ("preview-dark-status", .dark, false)] {
      let preview = PreviewViewController(url: URL(string: "about:blank")!, title: "localhost:3000")
      let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 430, height: 932))
      window.overrideUserInterfaceStyle = style
      window.rootViewController = preview
      window.isHidden = false
      defer { window.isHidden = true }
      preview.loadViewIfNeeded()
      preview.setStatus(message: error ? "Preview failed to load: Could not connect to the server. (NSURLErrorDomain -1004)" : "Connecting to your Mac...", error: error)
      preview.view.layoutIfNeeded()
      func descendants(_ view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants($0) } }
      let views = descendants(preview.view)
      XCTAssertNotNil(views.compactMap { $0 as? UIButton }.first { $0.accessibilityLabel == "Close preview" })
      let banner = try XCTUnwrap(views.first { $0.accessibilityIdentifier == "preview-banner" })
      XCTAssertEqual(banner.superview?.isHidden, false)
      var png = Data()
      window.traitCollection.performAsCurrent { png = UIGraphicsImageRenderer(bounds: window.bounds).pngData { c in preview.view.layer.render(in: c.cgContext) } }
      try png.write(to: out.appendingPathComponent("\(name).png"))
      var closed = false
      preview.onDismissed = { closed = true }
      preview.setStatus(message: "", error: false)
      XCTAssertEqual(banner.superview?.isHidden, true)
      _ = closed
    }
  }

  @MainActor
  func testCallIndicatorShowsTimerAndControlsAndDecodesDefensively() throws {
    let view = CallIndicatorView()
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 390, height: 100))
    window.addSubview(view); window.isHidden = false
    defer { window.isHidden = true }
    var actions: [String] = []
    view.onHangup = { actions.append("hangup") }
    view.apply(CallState(active: true, startedAt: Date().timeIntervalSince1970 * 1000 - 83_000, muted: false, phase: "listening"))
    view.frame.size = view.systemLayoutSizeFitting(UIView.layoutFittingCompressedSize)
    view.layoutIfNeeded()
    XCTAssertLessThanOrEqual(view.frame.width, 200, "group must fit beside the other bar items")
    XCTAssertEqual(view.timerLabel.text, "1:23")
    XCTAssertEqual(view.hangupButton.accessibilityLabel, "End call")
    XCTAssertEqual(view.hangupButton.bounds.height, CallPillView.height, "hang-up fills the 36pt pill")
    XCTAssertTrue(view.accessibilityLabel?.hasPrefix("Active call, Listening, 1:2") ?? false)
    // No UIApplication in the unit-test host, so sendActions is a no-op: fire the wired selectors directly.
    for (button, name) in [(view.hangupButton, "hangupTapped")] {
      XCTAssertTrue(button.actions(forTarget: view, forControlEvent: .touchUpInside)?.contains(name) ?? false)
      view.perform(Selector(name))
    }
    XCTAssertEqual(actions, ["hangup"])
    let listeningFrames = [view.hangupButton.frame]
    view.apply(CallState(active: true, startedAt: nil, muted: true, phase: "paused"))
    view.layoutIfNeeded()
    XCTAssertEqual([view.hangupButton.frame], listeningFrames)
    let ok = try JSONDecoder().decode(CallState.self, from: Data(#"{"active":true,"startedAt":1000,"muted":true,"phase":"hearing"}"#.utf8))
    XCTAssertEqual(ok.phase, "hearing")
    XCTAssertTrue(ok.muted)
    XCTAssertNil(ok.unavailableReason)
    let off = try JSONDecoder().decode(CallState.self, from: Data(#"{"active":false,"unavailableReason":"Mac offline"}"#.utf8))
    XCTAssertEqual(off.unavailableReason, "Mac offline")
    let nul = try JSONDecoder().decode(CallState.self, from: Data(#"{"active":false,"unavailableReason":null}"#.utf8))
    XCTAssertNil(nul.unavailableReason)
    let bad = try JSONDecoder().decode(CallState.self, from: Data(#"{"active":"yes","phase":7}"#.utf8))
    XCTAssertFalse(bad.active)
    XCTAssertEqual(bad.phase, "idle")
  }

  func testPasteDecisionPrefersRealTextButNotLoneURLs() {
    XCTAssertEqual(PasteDecision.decide(imageCount: 1, text: nil), .attachImages)
    XCTAssertEqual(PasteDecision.decide(imageCount: 1, text: "  \n"), .attachImages)
    XCTAssertEqual(PasteDecision.decide(imageCount: 1, text: "https://example.com/a.png"), .attachImages)
    XCTAssertEqual(PasteDecision.decide(imageCount: 1, text: "file:///tmp/a.png"), .attachImages)
    XCTAssertEqual(PasteDecision.decide(imageCount: 1, text: "see https://example.com"), .pasteText)
    XCTAssertEqual(PasteDecision.decide(imageCount: 1, text: "Quarterly numbers"), .pasteText)
    XCTAssertEqual(PasteDecision.decide(imageCount: 0, text: nil), .pasteText)
  }

  func testPastedImageNamesAreUnique() {
    XCTAssertEqual(PastedImages.uniqueNames(extensions: ["png"], taken: []), ["Pasted image.png"])
    XCTAssertEqual(PastedImages.uniqueNames(extensions: ["png"], taken: ["Pasted image.png"]), ["Pasted image 2.png"])
    XCTAssertEqual(PastedImages.uniqueNames(extensions: ["png", "jpg", "png"], taken: []), ["Pasted image.png", "Pasted image 2.jpg", "Pasted image 3.png"])
    XCTAssertEqual(PastedImages.uniqueNames(extensions: ["png"], taken: ["pasted image.PNG", "Pasted image 2.png"]), ["Pasted image 3.png"])
  }

  func testPastedImageProvidersBecomeNamedAttachments() throws {
    UIGraphicsBeginImageContext(CGSize(width: 8, height: 8))
    UIColor.red.setFill(); UIRectFill(CGRect(x: 0, y: 0, width: 8, height: 8))
    let image = try XCTUnwrap(UIGraphicsGetImageFromCurrentImageContext())
    UIGraphicsEndImageContext()
    let providers = [NSItemProvider(object: image), NSItemProvider(object: image)]
    let done = expectation(description: "loaded")
    var result: ([AttachedFile], Int) = ([], -1)
    PastedImages.load(providers, taken: ["Pasted image.png"]) { files, failures in result = (files, failures); done.fulfill() }
    wait(for: [done], timeout: 10)
    XCTAssertEqual(result.1, 0)
    XCTAssertEqual(result.0.count, 2)
    XCTAssertEqual(result.0.map(\.name).first, "Pasted image 2.png")
    XCTAssertEqual(Set(result.0.map(\.name)).count, 2)
    for file in result.0 { XCTAssertTrue(file.isImage); XCTAssertTrue(AttachmentStore.exists(file)); XCTAssertGreaterThan(file.bytes, 0) }
    AttachmentStore.discard(result.0.map(\.path))
  }

  // MARK: Paste end to end (real ComposerView + PastingTextView + UIPasteboard)

  override func tearDown() {
    UIPasteboard.general.items = []
    super.tearDown()
  }

  private func descendants(of view: UIView) -> [UIView] { view.subviews.flatMap { [$0] + descendants(of: $0) } }

  private func makePasteImage(_ color: UIColor = .systemTeal) -> UIImage {
    let format = UIGraphicsImageRendererFormat(); format.scale = 1
    return UIGraphicsImageRenderer(size: CGSize(width: 120, height: 90), format: format).image { ctx in
      color.setFill(); ctx.fill(CGRect(x: 0, y: 0, width: 120, height: 90))
      UIColor.white.setFill(); ctx.fill(CGRect(x: 20, y: 20, width: 40, height: 40))
    }
  }

  @MainActor
  private func hostComposer() throws -> (UIWindow, ComposerView, PastingTextView) {
    let window = UIWindow(frame: CGRect(x: 0, y: 0, width: 393, height: 260))
    let root = UIViewController()
    window.rootViewController = root
    let composer = ComposerView()
    root.view.addSubview(composer)
    composer.frame = CGRect(x: 0, y: 40, width: 393, height: 200)
    window.isHidden = false
    composer.layoutIfNeeded()
    let tv = try XCTUnwrap(descendants(of: composer).first { $0 is PastingTextView } as? PastingTextView)
    return (window, composer, tv)
  }

  @MainActor
  private func waitForFiles(_ composer: ComposerView, count: Int, timeout: TimeInterval = 10) {
    let deadline = Date().addingTimeInterval(timeout)
    while composer.files.count < count && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.05)) }
    composer.layoutIfNeeded()
  }

  @MainActor
  private func settle(_ seconds: TimeInterval = 0.6) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)) }

  @MainActor
  func testPasteImageOnlyPasteboardAttachesPNGChipsEndToEnd() throws {
    let (window, composer, tv) = try hostComposer()
    defer { window.isHidden = true; composer.files.forEach { AttachmentStore.discard([$0.path]) } }
    UIPasteboard.general.items = []
    UIPasteboard.general.image = makePasteImage()
    XCTAssertTrue(UIPasteboard.general.hasImages)
    XCTAssertFalse(UIPasteboard.general.hasStrings)
    XCTAssertTrue(tv.canPerformAction(#selector(UIResponderStandardEditActions.paste(_:)), withSender: nil))
    tv.paste(nil)
    waitForFiles(composer, count: 1)
    XCTAssertEqual(composer.files.count, 1)
    let first = try XCTUnwrap(composer.files.first)
    XCTAssertEqual(first.mime, "image/png")
    XCTAssertEqual(first.name, "Pasted image.png")
    XCTAssertTrue(FileManager.default.fileExists(atPath: first.path))
    XCTAssertGreaterThan(try XCTUnwrap(FileManager.default.attributesOfItem(atPath: first.path)[.size] as? Int), 0)
    XCTAssertEqual(tv.text ?? "", "")
    XCTAssertEqual(descendants(of: composer).compactMap { $0 as? AttachmentChip }.count, 1)

    UIPasteboard.general.items = []
    UIPasteboard.general.image = makePasteImage(.systemOrange)
    tv.paste(nil)
    waitForFiles(composer, count: 2)
    XCTAssertEqual(composer.files.map(\.name), ["Pasted image.png", "Pasted image 2.png"])
    XCTAssertEqual(composer.files.count, 2)
    for f in composer.files { XCTAssertTrue(FileManager.default.fileExists(atPath: f.path)); XCTAssertGreaterThan(f.bytes, 0) }
    settle()
    composer.layoutIfNeeded()
    let chips = descendants(of: composer).compactMap { $0 as? AttachmentChip }
    XCTAssertEqual(chips.count, 2)
    XCTAssertTrue(chips.allSatisfy { !$0.isHidden && $0.window != nil })

    let shotBounds = CGRect(x: 0, y: 0, width: 393, height: 260)
    let image = UIGraphicsImageRenderer(bounds: shotBounds).image { ctx in
      UIColor.systemBackground.setFill(); ctx.fill(shotBounds)
      window.rootViewController?.view.layer.render(in: ctx.cgContext)
    }
    try FileManager.default.createDirectory(atPath: "/tmp/freddai-paste-delivery", withIntermediateDirectories: true)
    try XCTUnwrap(image.pngData()).write(to: URL(fileURLWithPath: "/tmp/freddai-paste-delivery/ios-composer-paste.png"))
    let shot = XCTAttachment(image: image); shot.name = "Composer with pasted image chips"; shot.lifetime = .keepAlways; add(shot)
  }

  @MainActor
  func testPasteTextOnlyInsertsTextAndNoAttachment() throws {
    let (window, composer, tv) = try hostComposer()
    defer { window.isHidden = true }
    UIPasteboard.general.items = []
    UIPasteboard.general.string = "plain pasted words"
    XCTAssertFalse(UIPasteboard.general.hasImages)
    tv.paste(nil)
    settle()
    XCTAssertEqual(tv.text, "plain pasted words")
    XCTAssertTrue(composer.files.isEmpty)
    XCTAssertTrue(descendants(of: composer).compactMap { $0 as? AttachmentChip }.isEmpty)
  }

  @MainActor
  func testPasteImageWithRealTextInsertsTextAndImageWithLoneURLAttaches() throws {
    let (window, composer, tv) = try hostComposer()
    defer { window.isHidden = true; composer.files.forEach { AttachmentStore.discard([$0.path]) } }
    let png = try XCTUnwrap(makePasteImage().pngData())
    UIPasteboard.general.items = [["public.png": png, "public.utf8-plain-text": "Quarterly numbers"]]
    XCTAssertTrue(UIPasteboard.general.hasImages)
    XCTAssertTrue(UIPasteboard.general.hasStrings)
    tv.paste(nil)
    settle(1.0)
    XCTAssertEqual(tv.text, "Quarterly numbers")
    XCTAssertTrue(composer.files.isEmpty)

    UIPasteboard.general.items = [["public.png": png, "public.utf8-plain-text": "https://example.com/a.png"]]
    tv.paste(nil)
    waitForFiles(composer, count: 1)
    XCTAssertEqual(composer.files.count, 1)
    XCTAssertEqual(composer.files.first?.name, "Pasted image.png")
    XCTAssertEqual(tv.text, "Quarterly numbers")
  }

  @MainActor
  func testPasteHEICOnlyPasteboardBecomesPNGOrJPEGAttachment() throws {
    let (window, composer, tv) = try hostComposer()
    defer { window.isHidden = true; composer.files.forEach { AttachmentStore.discard([$0.path]) } }
    let image = makePasteImage()
    var typeUsed = "public.heic"
    var data: Data? = nil
    if #available(iOS 17.0, *) { data = image.heicData() }
    if data == nil { typeUsed = "public.tiff"; data = image.cgImage.flatMap { cg in
      let out = NSMutableData()
      guard let dest = CGImageDestinationCreateWithData(out, "public.tiff" as CFString, 1, nil) else { return nil }
      CGImageDestinationAddImage(dest, cg, nil); return CGImageDestinationFinalize(dest) ? out as Data : nil } }
    let payload = try XCTUnwrap(data, "neither HEIC nor TIFF could be encoded")
    // Probe how hasImages treats other encodings (diagnostic output only).
    if let tiff = image.cgImage.flatMap({ cg -> Data? in
      let out = NSMutableData()
      guard let dest = CGImageDestinationCreateWithData(out, "public.tiff" as CFString, 1, nil) else { return nil }
      CGImageDestinationAddImage(dest, cg, nil); return CGImageDestinationFinalize(dest) ? out as Data : nil }) {
      UIPasteboard.general.items = [["public.tiff": tiff]]
      print("PASTE-HEIC-REPORT probe tiff-only hasImages=\(UIPasteboard.general.hasImages)")
    }
    if let jpg = image.jpegData(compressionQuality: 0.9) {
      UIPasteboard.general.items = [[typeUsed: payload, "public.jpeg": jpg]]
      print("PASTE-HEIC-REPORT probe heic+jpeg hasImages=\(UIPasteboard.general.hasImages)")
    }
    UIPasteboard.general.items = [[typeUsed: payload]]
    let hasImages = UIPasteboard.general.hasImages
    let canPaste = tv.canPerformAction(#selector(UIResponderStandardEditActions.paste(_:)), withSender: nil)
    let providerTypes = UIPasteboard.general.itemProviders.map(\.registeredTypeIdentifiers)
    print("PASTE-HEIC-REPORT type=\(typeUsed) bytes=\(payload.count) hasImages=\(hasImages) canPerformPaste=\(canPaste) providerTypes=\(providerTypes)")
    // hasImages is false for HEIC-only pasteboards; PastingTextView must still offer Paste.
    XCTAssertTrue(canPaste)
    tv.paste(nil)
    waitForFiles(composer, count: 1)
    XCTAssertEqual(composer.files.count, 1, "providerTypes=\(providerTypes)")
    let file = try XCTUnwrap(composer.files.first)
    print("PASTE-HEIC-REPORT attached name=\(file.name) mime=\(file.mime) bytes=\(file.bytes)")
    XCTAssertTrue(["image/png", "image/jpeg"].contains(file.mime))
    XCTAssertTrue(file.name.hasSuffix(".png") || file.name.hasSuffix(".jpg"))
    XCTAssertTrue(FileManager.default.fileExists(atPath: file.path))
    XCTAssertGreaterThan(file.bytes, 0)
  }
}
