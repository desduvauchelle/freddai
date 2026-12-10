import UIKit

/// Call controls that take the place of the composer (in a thread and on the dashboard) while the call belongs to the screen on view (iPhone and iPad alike):
/// status + pause/resume + timer, then icon-only buttons (Speak replies, Just listen, End call) and any call error. Driven by `CallState` from `set_mode`; the timer ticks natively.
/// Nothing here ever moves: every element has a reserved slot that is always laid out, and content appears and disappears by alpha (0.15s), never by `isHidden`.
/// A call error floats above the status row (bottom-anchored, growing upward), so it cannot shift the row or the buttons.
final class CallControlsView: UIView {
  var onAction: ((String) -> Void)?
  private let dot = UIView()
  /// Live microphone bars (native `CompanionVoiceCall` meter); the dot stays only for errors.
  private let wave = CallWaveView(bars: 9, height: 24)
  private let statusLabel = UILabel()
  private let timerLabel = UILabel()
  private let errorLabel = UILabel()
  private let retryButton = UIButton(type: .system)
  private let dismissButton = UIButton(type: .system)
  private let errorRow = UIStackView()
  private let errorCard = UIView()
  private let speakButton = UIButton(type: .system)
  private let listenButton = UIButton(type: .system)
  private let listenLabel = UILabel()
  private let muteButton = UIButton(type: .system)
  private let endButton = UIButton(type: .system)
  private let root = UIStackView()
  private var timer: Timer?
  private(set) var state = CallState.none

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = ComposerView.threadBackground
    accessibilityIdentifier = "call-controls"

    dot.layer.cornerRadius = 4
    dot.widthAnchor.constraint(equalToConstant: 8).isActive = true
    dot.heightAnchor.constraint(equalToConstant: 8).isActive = true
    // Layout-stable status row: fixed-width wave slot, label slot and timer slot, so only the waveform bars ever move.
    statusLabel.font = .systemFont(ofSize: 15)
    statusLabel.textColor = .label
    statusLabel.lineBreakMode = .byTruncatingTail
    statusLabel.adjustsFontSizeToFitWidth = true
    statusLabel.minimumScaleFactor = 0.8
    statusLabel.textAlignment = .left
    statusLabel.widthAnchor.constraint(equalToConstant: 126).isActive = true
    timerLabel.font = .monospacedDigitSystemFont(ofSize: 15, weight: .medium)
    timerLabel.textColor = .secondaryLabel
    timerLabel.textAlignment = .right
    timerLabel.widthAnchor.constraint(equalToConstant: 48).isActive = true
    let waveSlot = UIView()
    waveSlot.translatesAutoresizingMaskIntoConstraints = false
    wave.translatesAutoresizingMaskIntoConstraints = false
    dot.translatesAutoresizingMaskIntoConstraints = false
    waveSlot.addSubview(wave); waveSlot.addSubview(dot)
    NSLayoutConstraint.activate([
      waveSlot.widthAnchor.constraint(equalToConstant: 46), waveSlot.heightAnchor.constraint(equalToConstant: 24),
      wave.leadingAnchor.constraint(equalTo: waveSlot.leadingAnchor), wave.centerYAnchor.constraint(equalTo: waveSlot.centerYAnchor),
      dot.centerXAnchor.constraint(equalTo: waveSlot.centerXAnchor), dot.centerYAnchor.constraint(equalTo: waveSlot.centerYAnchor),
    ])
    configure(muteButton, id: "call-mute", label: "Pause listening", action: "mute")
    muteButton.widthAnchor.constraint(equalToConstant: 44).isActive = true
    muteButton.heightAnchor.constraint(equalToConstant: 44).isActive = true
    let statusStack = UIStackView(arrangedSubviews: [waveSlot, statusLabel, muteButton, timerLabel])
    statusStack.axis = .horizontal; statusStack.alignment = .center; statusStack.spacing = 8
    statusStack.translatesAutoresizingMaskIntoConstraints = false
    let statusRow = UIView()
    statusRow.addSubview(statusStack)
    NSLayoutConstraint.activate([
      statusStack.centerXAnchor.constraint(equalTo: statusRow.centerXAnchor),
      statusStack.topAnchor.constraint(equalTo: statusRow.topAnchor), statusStack.bottomAnchor.constraint(equalTo: statusRow.bottomAnchor),
      statusStack.leadingAnchor.constraint(greaterThanOrEqualTo: statusRow.leadingAnchor),
    ])

    listenLabel.font = .preferredFont(forTextStyle: .footnote)
    listenLabel.adjustsFontForContentSizeCategory = true
    listenLabel.textColor = .secondaryLabel
    listenLabel.numberOfLines = 1
    listenLabel.lineBreakMode = .byTruncatingHead
    listenLabel.textAlignment = .center
    listenLabel.accessibilityIdentifier = "call-listen-preview"
    // Reserved single-line slot: always laid out (empty when not just-listening) so the buttons never move.
    listenLabel.heightAnchor.constraint(equalToConstant: ceil(UIFont.preferredFont(forTextStyle: .footnote).lineHeight)).isActive = true

    errorLabel.font = .preferredFont(forTextStyle: .footnote)
    errorLabel.adjustsFontForContentSizeCategory = true
    errorLabel.textColor = .systemRed
    errorLabel.numberOfLines = 0
    errorLabel.accessibilityIdentifier = "call-error"
    retryButton.setTitle("Retry", for: .normal)
    retryButton.titleLabel?.font = .preferredFont(forTextStyle: .footnote)
    retryButton.addAction(UIAction { [weak self] _ in self?.onAction?("callRetry") }, for: .touchUpInside)
    retryButton.setContentHuggingPriority(.required, for: .horizontal)
    dismissButton.setImage(UIImage(systemName: "xmark.circle.fill"), for: .normal)
    dismissButton.tintColor = .secondaryLabel
    dismissButton.accessibilityLabel = "Dismiss error"
    dismissButton.addAction(UIAction { [weak self] _ in self?.onAction?("callDismissError") }, for: .touchUpInside)
    errorRow.axis = .horizontal; errorRow.alignment = .top; errorRow.spacing = 8
    for v in [errorLabel, retryButton, dismissButton] { errorRow.addArrangedSubview(v) }
    // Overlay card above the status row: not part of the stack, so it never takes part in the layout of the controls.
    errorCard.backgroundColor = .secondarySystemBackground
    errorCard.layer.cornerRadius = 12
    errorCard.alpha = 0
    errorCard.isUserInteractionEnabled = false
    errorRow.translatesAutoresizingMaskIntoConstraints = false
    errorCard.translatesAutoresizingMaskIntoConstraints = false
    errorCard.addSubview(errorRow)
    NSLayoutConstraint.activate([
      errorRow.topAnchor.constraint(equalTo: errorCard.topAnchor, constant: 10), errorRow.bottomAnchor.constraint(equalTo: errorCard.bottomAnchor, constant: -10),
      errorRow.leadingAnchor.constraint(equalTo: errorCard.leadingAnchor, constant: 12), errorRow.trailingAnchor.constraint(equalTo: errorCard.trailingAnchor, constant: -12),
    ])

    configure(speakButton, id: "call-speak", label: "Speak replies", action: "speak")
    configure(listenButton, id: "call-listen", label: "Just listen", action: "listenOnly")
    listenButton.toolTip = "Just listen — talk as long as you want, press again to send"
    configure(endButton, id: "call-end", label: "End call", action: "hangup")
    var end = UIButton.Configuration.filled()
    end.image = UIImage(systemName: "phone.down.fill")
    end.baseBackgroundColor = .systemRed; end.baseForegroundColor = .white; end.cornerStyle = .capsule
    Self.compact(&end)
    endButton.configuration = end
    let buttons = UIStackView(arrangedSubviews: [speakButton, listenButton, endButton])
    buttons.axis = .horizontal; buttons.alignment = .fill; buttons.distribution = .fillEqually; buttons.spacing = 8

    root.axis = .vertical; root.spacing = 10
    for v in [statusRow, listenLabel, buttons] { root.addArrangedSubview(v) }
    root.translatesAutoresizingMaskIntoConstraints = false
    addSubview(root)
    addSubview(errorCard)
    NSLayoutConstraint.activate([
      errorCard.leadingAnchor.constraint(equalTo: root.leadingAnchor), errorCard.trailingAnchor.constraint(equalTo: root.trailingAnchor),
      errorCard.bottomAnchor.constraint(equalTo: root.topAnchor, constant: -8),
      statusRow.heightAnchor.constraint(equalToConstant: 44),
      root.leadingAnchor.constraint(equalTo: safeAreaLayoutGuide.leadingAnchor, constant: 16),
      root.trailingAnchor.constraint(equalTo: safeAreaLayoutGuide.trailingAnchor, constant: -16),
      root.topAnchor.constraint(equalTo: topAnchor, constant: 12),
      root.bottomAnchor.constraint(equalTo: safeAreaLayoutGuide.bottomAnchor, constant: -10),
      buttons.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
    ])
    apply(.none)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
  deinit { timer?.invalidate() }

  private func configure(_ b: UIButton, id: String, label: String, action: String) {
    var c = UIButton.Configuration.tinted()
    c.cornerStyle = .capsule
    c.baseForegroundColor = .label
    c.baseBackgroundColor = .secondarySystemFill
    Self.compact(&c)
    b.configuration = c
    b.accessibilityIdentifier = id
    b.accessibilityLabel = label
    b.toolTip = label
    b.addAction(UIAction { [weak self] _ in self?.onAction?(action) }, for: .touchUpInside)
  }

  /// Icon-only buttons: no title, a 20pt icon and a 44pt+ tap target; the accessibility label and tooltip carry the meaning.
  private static func compact(_ c: inout UIButton.Configuration) {
    c.contentInsets = NSDirectionalEdgeInsets(top: 12, leading: 8, bottom: 12, trailing: 8)
    c.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 20, weight: .semibold)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { stopTimer() } else if state.active { startTimer() }
  }

  /// Plain-words phase for callers that send no `label` (the dashboard call reports only its phase).
  private static func defaultLabel(_ phase: String) -> String {
    switch phase {
    case "starting": return "Starting call"
    case "listening", "justListening": return "Listening"
    case "hearing": return "Hearing you"
    case "transcribing": return "Transcribing"
    case "working": return "Agent working"
    case "speaking": return "Speaking"
    case "paused": return "Paused"
    case "error": return "Error"
    default: return phase.capitalized
    }
  }

  /// Alpha changes animate over 0.15s (instant while off screen); layout is never touched.
  private func fade(_ changes: @escaping () -> Void) {
    if window == nil { changes() } else { UIView.animate(withDuration: 0.15, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction], animations: changes) }
  }

  func apply(_ new: CallState) {
    state = new
    let failing = new.phase == "error" || new.error != nil
    dot.backgroundColor = .systemRed
    // Error: the wave fades and the red dot takes the same slot.
    wave.style = new.waveStyle
    fade { self.wave.alpha = failing ? 0 : 1; self.dot.alpha = failing ? 1 : 0 }
    let text = new.label ?? Self.defaultLabel(new.phase)
    if statusLabel.text != text {
      if window == nil || Motion.reduced { statusLabel.text = text }
      else { UIView.transition(with: statusLabel, duration: 0.15, options: [.transitionCrossDissolve, .allowUserInteraction]) { self.statusLabel.text = text } }
    }
    let hasError = new.error?.isEmpty == false
    if hasError { errorLabel.text = new.error }
    errorCard.isUserInteractionEnabled = hasError
    retryButton.isEnabled = new.canRetry
    fade { self.errorCard.alpha = hasError ? 1 : 0; self.retryButton.alpha = new.canRetry ? 1 : 0 }
    // The Speak slot is always laid out; it only fades out (and goes inert) when replies cannot be spoken.
    speakButton.isEnabled = new.speakable
    speakButton.isAccessibilityElement = new.speakable
    fade { self.speakButton.alpha = new.speakable ? 1 : 0 }
    var speak = speakButton.configuration ?? .tinted()
    speak.image = UIImage(systemName: new.speak ? "speaker.wave.2.fill" : "speaker.slash")
    speak.baseForegroundColor = new.speak ? .tintColor : .label
    speakButton.configuration = speak
    let speakLabel = new.speak ? "Stop speaking replies" : "Speak replies"
    speakButton.accessibilityLabel = speakLabel
    speakButton.toolTip = speakLabel
    speakButton.accessibilityValue = new.speak ? "On" : "Off"
    // Filled while Just listen is on, so it is obvious the call is capturing without sending.
    var listen: UIButton.Configuration = new.listenOnly ? .filled() : .tinted()
    listen.cornerStyle = .capsule
    Self.compact(&listen)
    listen.image = UIImage(systemName: "ear")
    listen.baseForegroundColor = new.listenOnly ? .white : .label
    listen.baseBackgroundColor = new.listenOnly ? .systemPurple : .secondarySystemFill
    listenButton.configuration = listen
    listenButton.accessibilityValue = new.listenOnly ? "On" : "Off"
    listenButton.accessibilityTraits = new.listenOnly ? [.button, .selected] : .button
    // Reserved single-line slot: the text is only swapped while Just listen is on, and fades out with its last value.
    if new.listenOnly {
      let preview = new.listenPreview ?? ""
      listenLabel.text = "\(new.listenWords) \(new.listenWords == 1 ? "word" : "words")" + (preview.isEmpty ? "" : " · \(preview)")
    }
    fade { self.listenLabel.alpha = new.listenOnly ? 1 : 0 }
    var mute = muteButton.configuration ?? .tinted()
    mute.image = UIImage(systemName: new.muted ? "play.fill" : "pause.fill")
    mute.baseForegroundColor = new.muted ? .systemRed : .label
    muteButton.configuration = mute
    let muteLabel = new.muted ? "Resume listening" : "Pause listening"
    muteButton.accessibilityLabel = muteLabel
    muteButton.toolTip = muteLabel
    muteButton.accessibilityValue = new.muted ? "Listening paused" : nil
    refreshTime()
    if new.active { startTimer() } else { stopTimer() }
  }

  /// The error card floats above this view's bounds, so taps on it must still reach it.
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    super.point(inside: point, with: event) || (errorCard.alpha > 0 && errorCard.frame.contains(point))
  }

  /// Called by the native call meter (main thread, ~25 Hz). `level` is the recorder's 0...1 input level.
  func setLevel(_ level: CGFloat) { wave.push(level) }

  private func refreshTime() {
    let text: String
    if let startedAt = state.startedAt { text = CallIndicatorView.format(elapsed: Int(Date().timeIntervalSince1970 - startedAt / 1000)) } else { text = "0:00" }
    if timerLabel.text != text { timerLabel.text = text }
    accessibilityLabel = "Call, \(statusLabel.text ?? ""), \(text)"
  }
  private func startTimer() {
    guard timer == nil, window != nil else { return }
    let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.refreshTime() }
    RunLoop.main.add(t, forMode: .common)
    timer = t
  }
  private func stopTimer() { timer?.invalidate(); timer = nil }
}

extension CallState {
  /// Waveform look for this call state. Colour semantics follow the desktop: purple just-listening, amber hearing, green listening.
  var waveStyle: CallWaveView.Style {
    if phase == "error" || error != nil { return .error }
    if muted || phase == "paused" { return .paused }
    if phase == "speaking" { return .speaking }
    if listenOnly { return .justListening }
    return phase == "hearing" ? .hearing : .listening
  }
}

/// Mirrored bar waveform, drawn into one shape layer and driven by a display link that sleeps whenever it is off screen or settled.
/// The newest mic level enters at the centre bar and ripples outward under a bell envelope; bars ease toward their targets
/// (fast attack, slower release). Silent listening breathes gently, Freddy speaking shimmers, paused and error are a flat line.
/// The size is fixed (`init(bars:height:)`), so no state ever changes layout.
final class CallWaveView: UIView {
  enum Style: Equatable { case listening, hearing, justListening, speaking, paused, error }

  private static let barWidth: CGFloat = 3, gap: CGFloat = 2
  private static let attack: CGFloat = 0.06, release: CGFloat = 0.2, colorTau: CGFloat = 0.12
  private static let shiftInterval: CFTimeInterval = 0.05

  var style: Style = .listening { didSet { if style != oldValue { retarget(animated: window != nil) } } }

  private let barCount: Int
  private let barHeight: CGFloat
  private let mid: Int
  private let envelope: [CGFloat]
  private let shape = CAShapeLayer()
  /// Ripple history by distance from the centre bar (index 0 = newest level).
  private var ripple: [CGFloat]
  private var shown: [CGFloat]
  private var peak: CGFloat = 0
  private var sinceShift: CFTimeInterval = 0
  private var clock: CFTimeInterval = 0
  private var lastStamp: CFTimeInterval = 0
  private var rgba: [CGFloat] = [0, 0.8, 0.3, 1]
  private var targetRGBA: [CGFloat] = [0, 0.8, 0.3, 1]
  private var link: CADisplayLink?
  private var reduceMotion: Bool { UIAccessibility.isReduceMotionEnabled }

  init(bars: Int = 9, height: CGFloat = 24) {
    let n = max(3, bars | 1)   // odd, so there is a true centre bar
    barCount = n
    barHeight = height
    mid = n / 2
    envelope = (0...n / 2).map { d in
      let x = CGFloat(d) / CGFloat(max(1, n / 2))
      return 0.3 + 0.7 * exp(-x * x * 1.6)
    }
    ripple = [CGFloat](repeating: 0, count: n / 2 + 1)
    shown = [CGFloat](repeating: 0, count: n)
    super.init(frame: .zero)
    isAccessibilityElement = false
    accessibilityIdentifier = "call-wave"
    isOpaque = false
    layer.addSublayer(shape)
    shape.actions = ["path": NSNull(), "fillColor": NSNull(), "position": NSNull(), "bounds": NSNull()]
    NotificationCenter.default.addObserver(self, selector: #selector(motionChanged), name: UIAccessibility.reduceMotionStatusDidChangeNotification, object: nil)
    retarget(animated: false)
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
  deinit { link?.invalidate(); NotificationCenter.default.removeObserver(self) }

  override var intrinsicContentSize: CGSize {
    CGSize(width: CGFloat(barCount) * Self.barWidth + CGFloat(barCount - 1) * Self.gap, height: barHeight)
  }

  /// Native mic level, 0...1 (main thread). Only the listening styles react to it.
  func push(_ level: CGFloat) {
    guard !reduceMotion else { return }
    switch style {
    case .listening, .hearing, .justListening: break
    default: return
    }
    peak = max(peak, min(1, level * 3))
    wake()
  }

  override var isHidden: Bool { didSet { if isHidden { link?.isPaused = true } else { wake() } } }

  override func layoutSubviews() {
    super.layoutSubviews()
    shape.frame = bounds
    redraw()
  }
  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { link?.invalidate(); link = nil } else { retarget(animated: false); wake() }
  }
  override func traitCollectionDidChange(_ previous: UITraitCollection?) {
    super.traitCollectionDidChange(previous)
    retarget(animated: false)
  }
  override func tintColorDidChange() { super.tintColorDidChange(); retarget(animated: false) }
  @objc private func motionChanged() { retarget(animated: false); wake() }

  private func resolvedColor() -> [CGFloat] {
    let base: UIColor
    switch style {
    case .listening: base = .systemGreen
    case .hearing: base = .systemOrange
    case .justListening: base = .systemPurple
    case .speaking: base = tintColor ?? .systemBlue
    case .paused: base = UIColor.systemGray.withAlphaComponent(0.4)
    case .error: base = .systemRed
    }
    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
    base.resolvedColor(with: traitCollection).getRed(&r, green: &g, blue: &b, alpha: &a)
    return [r, g, b, a]
  }

  private func retarget(animated: Bool) {
    targetRGBA = resolvedColor()
    if !animated || reduceMotion { rgba = targetRGBA }
    if reduceMotion { settleStatic() }
    wake()
  }

  /// Reduce Motion: one gently shaped frame, no display link.
  private func settleStatic() {
    for i in 0..<barCount {
      switch style {
      case .paused, .error: shown[i] = 0
      default: shown[i] = 0.1 + 0.4 * envelope[abs(i - mid)]
      }
    }
    redraw()
  }

  private var animatesForever: Bool {
    switch style {
    case .paused, .error: return false
    default: return true
    }
  }

  private func wake() {
    guard window != nil else { return }
    if reduceMotion { link?.invalidate(); link = nil; redraw(); return }
    if link == nil {
      let proxy = LinkTarget(self)
      let l = CADisplayLink(target: proxy, selector: #selector(LinkTarget.tick(_:)))
      l.add(to: .main, forMode: .common)
      link = l
      lastStamp = 0
    }
    link?.isPaused = false
  }

  fileprivate func step(_ stamp: CFTimeInterval) {
    let dt = lastStamp == 0 ? 1.0 / 60 : min(0.05, stamp - lastStamp)
    lastStamp = stamp
    clock += dt
    sinceShift += dt
    if sinceShift >= Self.shiftInterval {
      sinceShift = 0
      for d in stride(from: ripple.count - 1, to: 0, by: -1) { ripple[d] = ripple[d - 1] }
      ripple[0] = peak; peak = 0
    }
    let t = CGFloat(clock)
    var settled = true
    for i in 0..<barCount {
      let d = abs(i - mid)
      let fi = CGFloat(i)
      let target: CGFloat
      switch style {
      case .listening, .hearing, .justListening:
        let breath = 0.15 * (0.5 + 0.5 * sin(t * 2.4 - fi * 0.75)) * (0.6 + 0.4 * envelope[d])
        target = max(ripple[d] * envelope[d], breath)
      case .speaking:
        let s = (sin(t * 3.1 + fi * 0.9) + 0.7 * sin(t * 5.3 - fi * 1.4) + 0.5 * sin(t * 1.7 + fi * 0.5)) / 2.2
        target = (0.45 + 0.35 * s) * envelope[d]
      case .paused, .error:
        target = 0
      }
      let tau = target > shown[i] ? Self.attack : Self.release
      shown[i] += (target - shown[i]) * (1 - exp(-CGFloat(dt) / tau))
      if abs(target - shown[i]) > 0.002 { settled = false }
    }
    let k = 1 - exp(-CGFloat(dt) / Self.colorTau)
    for c in 0..<4 {
      rgba[c] += (targetRGBA[c] - rgba[c]) * k
      if abs(targetRGBA[c] - rgba[c]) > 0.003 { settled = false }
    }
    redraw()
    if settled && !animatesForever && peak == 0 { link?.isPaused = true; lastStamp = 0 }
  }

  private func redraw() {
    let w = Self.barWidth
    let path = UIBezierPath()
    let midY = bounds.height / 2
    for i in 0..<barCount {
      let h = w + (barHeight - w) * min(1, max(0, shown[i]))
      let rect = CGRect(x: CGFloat(i) * (w + Self.gap), y: midY - h / 2, width: w, height: h)
      path.append(UIBezierPath(roundedRect: rect, cornerRadius: w / 2))
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    shape.path = path.cgPath
    shape.fillColor = UIColor(red: rgba[0], green: rgba[1], blue: rgba[2], alpha: rgba[3]).cgColor
    CATransaction.commit()
  }

  /// Weak target so the display link never keeps the view alive.
  private final class LinkTarget: NSObject {
    weak var owner: CallWaveView?
    init(_ owner: CallWaveView) { self.owner = owner; super.init() }
    @objc func tick(_ l: CADisplayLink) {
      guard let owner = owner else { l.invalidate(); return }
      owner.step(l.timestamp)
    }
  }
}
