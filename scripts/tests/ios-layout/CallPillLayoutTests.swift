import XCTest
import UIKit
import WebKit

/// The floating bottom call pill: shown only during a call (idle: hidden, header phone button instead); a clear full-size overlay that reserves no space, so
/// everything else ends at the view's bottom exactly as without a call. Real ShellViewController inside a navigation controller; the home-indicator inset is simulated.
final class CallPillLayoutTests: XCTestCase {
  private enum Scenario: String, CaseIterable { case idle, unavailable, inCallHeader, inCallInline }

  private func callState(_ scenario: Scenario) -> CallState {
    switch scenario {
    case .idle: return .none
    case .unavailable:
      var s = CallState.none
      s.unavailableReason = "Mac offline"
      return s
    case .inCallHeader:
      return CallState(active: true, startedAt: Date().timeIntervalSince1970 * 1000 - 65_000, muted: false, phase: "listening")
    case .inCallInline:
      var s = CallState(active: true, startedAt: Date().timeIntervalSince1970 * 1000 - 5_000, muted: false, phase: "listening")
      s.inline = true
      return s
    }
  }

  private struct Host {
    let window: UIWindow
    let shell: ShellViewController
    let web: WKWebView
    var bar: CallPillBar { shell.callPillBar }
    func frame(_ view: UIView) -> CGRect { view.convert(view.bounds, to: window) }
  }

  @MainActor
  private func makeHost(size: CGSize, bottomInset: CGFloat) -> Host {
    let web = WKWebView(frame: .zero)
    let shell = ShellViewController(webView: web)
    let nav = UINavigationController(rootViewController: shell)
    nav.additionalSafeAreaInsets = UIEdgeInsets(top: 0, left: 0, bottom: bottomInset, right: 0)
    let window = UIWindow(frame: CGRect(origin: .zero, size: size))
    window.rootViewController = nav
    window.isHidden = false
    nav.view.frame = window.bounds
    nav.view.layoutIfNeeded()
    return Host(window: window, shell: shell, web: web)
  }

  private func layout(_ host: Host) {
    host.window.layoutIfNeeded()
    host.shell.view.layoutIfNeeded()
    host.window.layoutIfNeeded()
  }

  private let modes: [(String, ShellMode, Bool)] = [
    ("dashboard", .dashboard, false), ("conversation", .conversation, false), ("new", .new, false),
    ("project", .project, false), ("commander", .commander, false), ("commanderThread", .commander, true), ("callReview", .callReview, false),
  ]

  private func isInCall(_ scenario: Scenario) -> Bool { scenario == .inCallHeader || scenario == .inCallInline }
  /// Exactly one call UI: an inline call in a thread screen shows the in-place card, so the bottom bar is hidden and collapsed there.
  private func barShown(_ mode: ShellMode, _ scenario: Scenario) -> Bool {
    let thread = mode == .conversation || mode == .commander || mode == .new
    return isInCall(scenario) && !(scenario == .inCallInline && thread)
  }

  @MainActor
  func testPillFloatsAndReservesNoSpaceOnEveryScreen() throws {
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(true) }
    for (size, inset) in [(CGSize(width: 393, height: 852), CGFloat(34)), (CGSize(width: 393, height: 700), 0), (CGSize(width: 1024, height: 768), 20), (CGSize(width: 320, height: 568), 0)] {
      let host = makeHost(size: size, bottomInset: inset)
      let expectedOffset = max(CGFloat(10), inset - 12)
      var restingPill: CGRect?
      for (name, mode, back) in modes {
        // Frames with no call (the scenario list starts with .idle): the pill must never change them.
        var idle: (dashboard: CGRect, web: CGRect, composer: CGRect)?
        for scenario in Scenario.allCases {
          host.shell.apply(mode: mode, title: "T", placeholder: "P", back: back, call: callState(scenario))
          layout(host)
          let ctx = "\(Int(size.width))x\(Int(size.height)) inset \(inset) \(name) \(scenario.rawValue)"
          let bar = host.frame(host.bar)
          let pill = host.frame(host.bar.pill)
          let shown = barShown(mode, scenario)
          XCTAssertEqual(host.shell.callBarVisible, shown, ctx)
          XCTAssertEqual(host.bar.pill.state.active, isInCall(scenario), ctx)
          // The bar never reserves space and paints nothing.
          XCTAssertEqual(bar, CGRect(origin: .zero, size: size), "bar is a full-size overlay: \(ctx)")
          XCTAssertEqual(host.bar.backgroundColor, .clear, "bar background: \(ctx)")
          XCTAssertFalse(host.bar.isOpaque, ctx)
          if shown {
            XCTAssertFalse(host.bar.isHidden, ctx)
            XCTAssertEqual(host.bar.alpha, 1, ctx)
            XCTAssertEqual(pill.height, CallPillView.height, accuracy: 0.5, ctx)
            XCTAssertEqual(pill.midX, size.width / 2, accuracy: 0.5, "pill is centred: \(ctx)")
            if host.shell.composer.isHidden {
              XCTAssertEqual(size.height - pill.maxY, expectedOffset, accuracy: 0.5, "pill bottom is max(10, safeBottom - 12) above the view bottom: \(ctx)")
              if let restingPill { XCTAssertEqual(pill, restingPill, ctx) } else { restingPill = pill; print("PILLFLOAT measured pill=\(pill) viewHeight=\(host.shell.view.bounds.height) inset=\(inset)") }
            } else {
              XCTAssertEqual(host.frame(host.shell.composer).minY - pill.maxY, 8, accuracy: 0.5, "pill is 8pt above the composer: \(ctx)")
            }
            // Touches outside the pill fall through the bar to the content.
            let outside = CGPoint(x: 6, y: size.height / 2)
            XCTAssertNil(host.bar.hitTest(host.bar.convert(outside, from: host.window), with: nil), "bar must not take touches outside the pill: \(ctx)")
            XCTAssertFalse(host.shell.view.hitTest(outside, with: nil) === host.bar, ctx)
            XCTAssertTrue(host.bar.hitTest(host.bar.convert(CGPoint(x: pill.midX, y: pill.midY), from: host.window), with: nil) != nil, "pill still takes touches: \(ctx)")
          } else {
            XCTAssertTrue(host.bar.isHidden, ctx)
            XCTAssertEqual(host.bar.alpha, 0, ctx)
            if isInCall(scenario) { XCTAssertFalse(host.shell.callControls.isHidden, "in-place card must show instead of the bar: \(ctx)"); XCTAssertEqual(host.frame(host.shell.callControls).maxY, size.height, accuracy: 0.5, "card ends at the view bottom: \(ctx)") }
          }
          // Nothing else ever moves or shrinks for the pill: content ends at the view bottom with its own safe-area handling.
          if !host.shell.dashboard.isHidden {
            XCTAssertEqual(host.frame(host.shell.dashboard).maxY, size.height, accuracy: 0.5, "dashboard bottom \(ctx)")
            XCTAssertEqual(host.shell.dashboard.safeAreaInsets.bottom, inset, accuracy: 0.5, "dashboard own safe area \(ctx)")
          }
          if !host.shell.composer.isHidden { XCTAssertEqual(host.frame(host.shell.composer).maxY, size.height, accuracy: 0.5, "composer bottom \(ctx)") }
          if !host.shell.callControls.isHidden { XCTAssertEqual(host.shell.callControls.safeAreaInsets.bottom, inset, accuracy: 0.5, "callControls own safe area \(ctx)") }
          if !host.web.isHidden, host.web.window != nil, host.shell.dashboard.isHidden, host.shell.callControls.isHidden, !host.shell.composer.isHidden == false {
            XCTAssertEqual(host.frame(host.web).maxY, size.height, accuracy: 0.5, "web bottom \(ctx)")
          }
          let now = (dashboard: host.frame(host.shell.dashboard), web: host.frame(host.web), composer: host.frame(host.shell.composer))
          if scenario == .idle { idle = now }
          else if let idle, shown {
            // Pill showing (card hidden): identical frames to the no-call state.
            XCTAssertEqual(now.dashboard, idle.dashboard, "dashboard frame changed by the pill: \(ctx)")
            XCTAssertEqual(now.web, idle.web, "web frame changed by the pill: \(ctx)")
            XCTAssertEqual(now.composer, idle.composer, "composer frame changed by the pill: \(ctx)")
          }
        }
      }
      host.window.isHidden = true
    }
  }

  /// Exactly one call UI at a time: the in-place card in a thread, the bottom bar everywhere else, nothing without a call. Switching screens mid-call swaps them.
  @MainActor
  func testExactlyOneCallUIAtATime() throws {
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(true) }
    let size = CGSize(width: 393, height: 852)
    let host = makeHost(size: size, bottomInset: 34)
    func expect(_ card: Bool, _ bar: Bool, _ ctx: String) {
      layout(host)
      XCTAssertEqual(!host.shell.callControls.isHidden, card, "card: \(ctx)")
      XCTAssertEqual(host.shell.callBarVisible, bar, "bar visible flag: \(ctx)")
      XCTAssertEqual(!host.bar.isHidden, bar, "bar isHidden: \(ctx)")
      XCTAssertEqual(host.bar.alpha, bar ? 1 : 0, accuracy: 0.01, "bar alpha: \(ctx)")
      if card { XCTAssertEqual(host.frame(host.shell.callControls).maxY, size.height, accuracy: 0.5, "card ends at the view bottom: \(ctx)") }
    }
    host.shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: callState(.idle))
    expect(false, false, "no call, dashboard")
    host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: callState(.idle))
    expect(false, false, "no call, thread")
    // Active + inline in a thread: card only.
    host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: callState(.inCallInline))
    expect(true, false, "inline call in thread")
    host.shell.apply(mode: .commander, title: "T", placeholder: "P", call: callState(.inCallInline))
    expect(true, false, "inline call in commander thread")
    // Same call, back on the dashboard (not inline there): bar only.
    host.shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: callState(.inCallHeader))
    expect(false, true, "call on dashboard")
    // Mid-call switches swap them, both ways, with no call-state flip.
    host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: callState(.inCallInline))
    expect(true, false, "dashboard -> thread mid-call")
    host.shell.apply(mode: .dashboard, title: "T", placeholder: "P", call: callState(.inCallInline))
    expect(false, true, "thread -> dashboard mid-call")
    // A call that belongs to another thread (not inline) shows the bar over this thread.
    host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: callState(.inCallHeader))
    expect(false, true, "other thread's call over a thread")
    // Hang up.
    host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: callState(.inCallInline))
    expect(true, false, "back in the call's thread")
    host.shell.apply(mode: .conversation, title: "T", placeholder: "P", call: callState(.idle))
    expect(false, false, "hung up in thread")
    host.window.isHidden = true
  }

  @MainActor
  func testHeaderHasOneStartCallButtonWhileIdleAndNoneInCall() throws {
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(true) }
    let host = makeHost(size: CGSize(width: 393, height: 852), bottomInset: 34)
    let idle: [String: [String]] = [
      "dashboard": ["Start call", "More"], "conversation": ["Thread actions", "Start call"], "new": ["Start call", "Global search"],
      "project": [], "commander": ["Start call", "More"], "commanderThread": ["Thread actions", "Start call"], "callReview": [],
    ]
    let inCall: [String: [String]] = [
      "dashboard": ["More"], "conversation": ["Thread actions"], "new": ["Global search"],
      "project": [], "commander": ["More"], "commanderThread": ["Thread actions"], "callReview": [],
    ]
    let known = ["More", "Thread actions", "Global search", "Start call"]
    for (name, mode, back) in modes {
      for scenario in Scenario.allCases {
        host.shell.apply(mode: mode, title: "T", placeholder: "P", back: back, threadSheet: back, call: callState(scenario))
        layout(host)
        let items = host.shell.navigationItem.rightBarButtonItems ?? []
        XCTAssertFalse(items.contains { $0.customView is CallIndicatorView }, "no in-header indicator: \(name) \(scenario.rawValue)")
        XCTAssertEqual(items.compactMap(\.accessibilityLabel).filter { known.contains($0) }, (isInCall(scenario) ? inCall : idle)[name], "\(name) \(scenario.rawValue)")
        XCTAssertEqual(items.filter { $0.accessibilityLabel == "Start call" }.count, isInCall(scenario) || (idle[name] ?? []).isEmpty ? 0 : 1, "\(name) \(scenario.rawValue)")
      }
    }
    host.window.isHidden = true
  }

  /// Evidence screenshots of the green start control (enabled, pressed, unavailable) in light and dark. Placeholder data only.
  @MainActor
  func testStartCallControlScreenshots() throws {
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(true) }
    let pad = UIDevice.current.userInterfaceIdiom == .pad
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("green-call-start").path
    try? FileManager.default.createDirectory(atPath: dir, withIntermediateDirectories: true)
    for (styleName, style) in [("light", UIUserInterfaceStyle.light), ("dark", .dark)] {
      for (state, unavailable, pressed) in [("", false, false), ("-pressed", false, true), ("-disabled", true, false)] {
        let host = makeHost(size: pad ? CGSize(width: 820, height: 1180) : CGSize(width: 393, height: 852), bottomInset: pad ? 20 : 34)
        if let scene = UIApplication.shared.connectedScenes.compactMap({ $0 as? UIWindowScene }).first { host.window.windowScene = scene }
        host.window.frame = CGRect(origin: .zero, size: host.window.bounds.size)
        host.window.overrideUserInterfaceStyle = style
        host.window.backgroundColor = style == .dark ? .black : .white
        host.window.makeKeyAndVisible()
        host.shell.apply(mode: .conversation, title: "Freddai", placeholder: nil, call: unavailable ? callState(.unavailable) : .none)
        layout(host)
        let button = host.shell.callPhoneButton
        button.isHighlighted = pressed
        button.configurationUpdateHandler?(button)
        layout(host)
        let img = UIGraphicsImageRenderer(bounds: host.window.bounds).image { _ in
          RunLoop.current.run(until: Date().addingTimeInterval(0.15))
          host.window.drawHierarchy(in: host.window.bounds, afterScreenUpdates: true)
        }
        let url = URL(fileURLWithPath: "\(dir)/ios-\(pad ? "ipad" : "iphone")-\(styleName)\(state).png")
        try XCTUnwrap(img.pngData()).write(to: url)
      }
    }
  }

  @MainActor
  func testHeaderButtonActionsAvailabilityAndBarActions() throws {
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(true) }
    let host = makeHost(size: CGSize(width: 393, height: 852), bottomInset: 34)
    var actions: [String] = []
    host.shell.onThreadAction = { actions.append($0) }
    let pill = host.bar.pill
    let phone = host.shell.callPhoneItem
    let phoneButton = host.shell.callPhoneButton
    func fire() { phoneButton.sendActions(for: .touchUpInside) }

    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: .none)
    layout(host)
    XCTAssertTrue((host.shell.navigationItem.rightBarButtonItems ?? []).contains { $0 === phone })
    XCTAssertEqual(phone.accessibilityLabel, "Start call")
    XCTAssertNil(phone.accessibilityValue)
    XCTAssertEqual(phoneButton.bounds.size, CGSize(width: 44, height: 44))
    let item = host.shell.navigationItem
    for appearance in [item.standardAppearance, item.scrollEdgeAppearance, item.compactAppearance, item.compactScrollEdgeAppearance] {
      let bar = try XCTUnwrap(appearance)
      XCTAssertNil(bar.backgroundEffect)
      XCTAssertEqual(bar.shadowColor?.cgColor.alpha ?? 0, 0)
      XCTAssertNil(bar.shadowImage)
    }
    if #available(iOS 26.0, *) { XCTAssertTrue(host.shell.dashboard.topEdgeEffect.isHidden) }
    // Enabled start control: green fill (#15803d), white glyph, pressed #14532d; label unchanged; 44pt hit target.
    phoneButton.layoutIfNeeded()
    XCTAssertEqual(phoneButton.configuration?.baseBackgroundColor, UIColor.callStartBase)
    XCTAssertEqual(phoneButton.configuration?.baseForegroundColor, .white)
    XCTAssertEqual(phoneButton.accessibilityLabel, "Start call")
    XCTAssertTrue(phoneButton.accessibilityTraits.contains(.button))
    XCTAssertEqual(UIColor.callStartBase, UIColor(red: 21/255, green: 128/255, blue: 61/255, alpha: 1))
    XCTAssertEqual(UIColor.callStartPressed, UIColor(red: 20/255, green: 83/255, blue: 45/255, alpha: 1))
    phoneButton.isHighlighted = true
    phoneButton.configurationUpdateHandler?(phoneButton)
    XCTAssertEqual(phoneButton.configuration?.baseBackgroundColor, UIColor.callStartPressed)
    phoneButton.isHighlighted = false
    phoneButton.configurationUpdateHandler?(phoneButton)
    XCTAssertTrue(phoneButton.point(inside: CGPoint(x: phoneButton.bounds.midX, y: phoneButton.bounds.maxY + 4), with: nil) || phoneButton.bounds.height >= 44)
    fire()
    XCTAssertEqual(actions, ["call"])

    // Unavailable: dimmed, reason exposed, but still enabled and the tap still reaches the web layer so it can show its error.
    actions = []
    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: callState(.unavailable))
    layout(host)
    XCTAssertEqual(phone.accessibilityValue, "Mac offline")
    XCTAssertEqual(phone.accessibilityHint, "Unavailable")
    phoneButton.layoutIfNeeded()
    XCTAssertNotEqual(phoneButton.configuration?.baseBackgroundColor, UIColor.callStartBase, "unavailable start control must not be green")
    XCTAssertEqual(phoneButton.configuration?.baseForegroundColor, .tertiaryLabel)
    XCTAssertTrue(phone.isEnabled)
    XCTAssertTrue((host.shell.navigationItem.rightBarButtonItems ?? []).contains { $0 === phone })
    fire()
    XCTAssertEqual(actions, ["call"])
    XCTAssertTrue(host.bar.isHidden, "no idle pill anywhere")

    // In call: the header item is gone, the bar is up; body tap opens the call, hang-up ends it. The reason is ignored.
    actions = []
    var live = callState(.inCallHeader)
    live.unavailableReason = "Mac offline"
    host.shell.apply(mode: .project, title: "T", placeholder: nil, call: live)
    layout(host)
    XCTAssertFalse((host.shell.navigationItem.rightBarButtonItems ?? []).contains { $0 === phone })
    XCTAssertNil(phone.accessibilityValue)
    XCTAssertFalse(host.bar.isHidden)
    XCTAssertFalse(pill.indicator.isHidden)
    XCTAssertEqual(pill.indicator.timerLabel.accessibilityIdentifier, "active-call-return")
    XCTAssertTrue(pill.indicator.gestureRecognizers?.contains { $0 is UITapGestureRecognizer } ?? false)
    pill.indicator.perform(NSSelectorFromString("openTapped"))
    pill.indicator.perform(NSSelectorFromString("hangupTapped"))
    XCTAssertEqual(actions, ["openCall", "hangup"])
    XCTAssertEqual(pill.indicator.hangupButton.accessibilityLabel, "End call")

    // Touch target: 4pt above (and below) the visible 36pt hang-up button still hits it (44pt minimum), through the whole shell hit-test chain.
    let hang = pill.indicator.hangupButton
    let visibleHang = hang.convert(hang.bounds, to: host.shell.view)
    XCTAssertEqual(visibleHang.height, 36, accuracy: 0.5)
    for (name, p) in [("above", CGPoint(x: visibleHang.midX, y: visibleHang.minY - 4)), ("below", CGPoint(x: visibleHang.midX, y: visibleHang.maxY + 3.5)),
                      ("centre", CGPoint(x: visibleHang.midX, y: visibleHang.midY)), ("right", CGPoint(x: visibleHang.maxX + 3.5, y: visibleHang.midY))] {
      XCTAssertTrue(host.shell.view.hitTest(p, with: nil) === hang, "hang-up hit area \(name): \(String(describing: host.shell.view.hitTest(p, with: nil)))")
    }
    XCTAssertFalse(host.shell.view.hitTest(CGPoint(x: visibleHang.midX, y: visibleHang.minY - 5), with: nil) === hang, "hit area stops at 44pt")

    // Hang-up: bar removed, row collapsed, header phone back.
    host.shell.apply(mode: .project, title: "T", placeholder: nil, call: .none)
    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: .none)
    layout(host)
    XCTAssertTrue(host.bar.isHidden)
    XCTAssertTrue((host.shell.navigationItem.rightBarButtonItems ?? []).contains { $0 === phone })
    host.window.isHidden = true
  }

  /// Start/end/start with repeated identical pushes (the web layer re-sends the state about once a second): the bar neither flickers nor restarts.
  @MainActor
  func testCallTransitionIsIdempotentAndCorrectUnderRapidStartEnd() throws {
    // Animations ON here: the rapid sequence must end in the right state even with the 0.25s fades overlapping.
    let host = makeHost(size: CGSize(width: 393, height: 852), bottomInset: 34)
    let live = callState(.inCallHeader)
    func settle(_ seconds: TimeInterval = 0.6) { RunLoop.main.run(until: Date().addingTimeInterval(seconds)); layout(host) }
    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: .none)
    settle(0.1)
    XCTAssertTrue(host.bar.isHidden)
    for round in 0..<2 {
      for _ in 0..<4 { host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: live) }
      settle()
      XCTAssertTrue(host.shell.callBarVisible, "round \(round)")
      XCTAssertFalse(host.bar.isHidden); XCTAssertEqual(host.bar.alpha, 1, accuracy: 0.01)
      let barFrame = host.frame(host.bar)
      XCTAssertEqual(barFrame.height, 852)
      // Identical pushes change nothing.
      for _ in 0..<5 { host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: live); layout(host) }
      XCTAssertEqual(host.frame(host.bar), barFrame)
      XCTAssertEqual(host.bar.alpha, 1, accuracy: 0.01)
      for _ in 0..<4 { host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: .none) }
      settle()
      XCTAssertFalse(host.shell.callBarVisible)
      XCTAssertTrue(host.bar.isHidden, "round \(round)")
    }
    // Rapid start -> end -> start with no time between: ends visible, not hidden by the stale first completion.
    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: live)
    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: .none)
    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: live)
    settle()
    XCTAssertTrue(host.shell.callBarVisible)
    XCTAssertFalse(host.bar.isHidden)
    XCTAssertEqual(host.bar.alpha, 1, accuracy: 0.01)
    // ... and start -> end ends hidden.
    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: .none)
    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: live)
    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: .none)
    settle()
    XCTAssertFalse(host.shell.callBarVisible)
    XCTAssertTrue(host.bar.isHidden)
    host.window.isHidden = true
  }

  @MainActor
  func testSnapshotHidesPillContent() throws {
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(true) }
    let host = makeHost(size: CGSize(width: 393, height: 852), bottomInset: 34)
    host.shell.apply(mode: .dashboard, title: "T", placeholder: nil, call: callState(.inCallHeader))
    layout(host)
    let before = host.frame(host.bar)
    _ = host.shell.snapshotWithoutCallPill(of: host.shell.view)
    XCTAssertEqual(host.bar.pill.alpha, 1, "pill is restored after the snapshot")
    XCTAssertFalse(host.bar.pill.contentSuppressed)
    XCTAssertEqual(host.frame(host.bar), before)
    host.window.isHidden = true
  }

  /// Composer over the pill bar with a stand-in keyboard guide: 8pt above the keyboard when it is up, resting `restingGap` above the bar when it is
  /// down, hidden or floating (guide at the very bottom), and the bar never moves.
  @MainActor
  func testComposerSitsAboveKeyboardOrPillBarAndBarNeverMoves() throws {
    UIView.setAnimationsEnabled(false)
    defer { UIView.setAnimationsEnabled(true) }
    for inset in [CGFloat(0), 34] {
      let size = CGSize(width: 393, height: 852)
      let vc = UIViewController()
      vc.additionalSafeAreaInsets = UIEdgeInsets(top: 0, left: 0, bottom: inset, right: 0)
      let window = UIWindow(frame: CGRect(origin: .zero, size: size))
      window.rootViewController = vc
      window.isHidden = false
      let root = vc.view!
      let composer = ComposerView()
      let guide = UILayoutGuide()
      root.addSubview(composer); root.addLayoutGuide(guide)
      composer.translatesAutoresizingMaskIntoConstraints = false
      let guideTop = guide.topAnchor.constraint(equalTo: root.topAnchor, constant: size.height)  // keyboard down: the real guide (usesBottomSafeArea = false) rests at the view's bottom edge
      NSLayoutConstraint.activate([
        composer.leadingAnchor.constraint(equalTo: root.leadingAnchor), composer.trailingAnchor.constraint(equalTo: root.trailingAnchor), composer.bottomAnchor.constraint(equalTo: root.bottomAnchor),
        guide.leadingAnchor.constraint(equalTo: root.leadingAnchor), guide.widthAnchor.constraint(equalToConstant: 10), guide.heightAnchor.constraint(equalToConstant: 1), guideTop,
      ])
      composer.bindKeyboard(to: guide)
      func settle() { window.layoutIfNeeded(); root.layoutIfNeeded(); window.layoutIfNeeded() }
      func frame(_ v: UIView) -> CGRect { v.convert(v.bounds, to: window) }
      settle()
      let barFrame = CGRect(x: 0, y: size.height, width: size.width, height: 0)
      let ctx = "inset \(inset)"
      // Keyboard down (guide at the view's bottom edge): the field rests restingGap above the screen bottom (the safe-area inset, at least 16pt), so the mic
      // (10pt above the field bottom) clears the home-indicator zone by >= 8pt and is a >= 44pt hit target.
      let rest = ComposerView.restingGap(safeBottom: inset)
      XCTAssertEqual(frame(composer.field).maxY, size.height - rest, accuracy: 0.5, "down \(ctx)")
      XCTAssertGreaterThanOrEqual(size.height - inset - frame(composer.micButton).maxY, 8, "mic clears the home-indicator zone \(ctx)")
      let micHit = composer.micButton.convert(composer.micButton.bounds.insetBy(dx: min(0, (composer.micButton.bounds.width - 44) / 2), dy: min(0, (composer.micButton.bounds.height - 44) / 2)), to: window)
      XCTAssertGreaterThanOrEqual(micHit.width, 44); XCTAssertGreaterThanOrEqual(micHit.height, 44)
      XCTAssertTrue(composer.micButton.point(inside: CGPoint(x: composer.micButton.bounds.midX, y: composer.micButton.bounds.maxY + 4), with: nil), "hit area extends past the 34pt visual")
      XCTAssertEqual(frame(composer).maxY, barFrame.minY, accuracy: 0.5, "down \(ctx)")
      // Floating / undocked keyboard: the guide sits at the very bottom edge; same resting place.
      guideTop.constant = size.height; settle()
      XCTAssertEqual(frame(composer.field).maxY, barFrame.minY - rest, accuracy: 0.5, "floating \(ctx)")
      // Keyboard up: the field is exactly 8pt above the keyboard (no extra gap the height of the bar), the bar is untouched.
      for keyboardTop: CGFloat in [size.height - 291, size.height - 336, barFrame.minY - 40] {
        guideTop.constant = keyboardTop; settle()
        XCTAssertEqual(frame(composer.field).maxY, keyboardTop - 8, accuracy: 0.5, "up \(keyboardTop) \(ctx)")
        XCTAssertEqual(frame(composer).maxY, barFrame.minY, accuracy: 0.5)
      }
      guideTop.constant = size.height; settle()
      XCTAssertEqual(frame(composer.field).maxY, size.height - rest, accuracy: 0.5, "down again \(ctx)")
      window.isHidden = true
    }
  }
}
