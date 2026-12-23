import UIKit

final class StatusIndicatorView: UIView {
  static let slotWidth: CGFloat = 20
  /// Mirrors the desktop running dot (`.state-dot.state-In-progress`): #afb3bc, 1.8s ease-in-out cycle, opacity 1 -> 0.4 with a soft halo.
  private static let pulseColor = UIColor(red: 0xaf / 255, green: 0xb3 / 255, blue: 0xbc / 255, alpha: 1)
  private static let pulseKey = "freddai.running-pulse"
  private let dot = UIView()
  private var pulsing = false
  private var rowId: String?
  private var lastStatus: String?
  private var restingColor: UIColor?

  override init(frame: CGRect) {
    super.init(frame: frame)
    dot.layer.cornerRadius = 4
    dot.translatesAutoresizingMaskIntoConstraints = false
    addSubview(dot)
    NSLayoutConstraint.activate([
      widthAnchor.constraint(equalToConstant: StatusIndicatorView.slotWidth),
      dot.widthAnchor.constraint(equalToConstant: 8), dot.heightAnchor.constraint(equalToConstant: 8),
      dot.centerXAnchor.constraint(equalTo: centerXAnchor), dot.centerYAnchor.constraint(equalTo: centerYAnchor),
    ])
    // Core Animation removes animations when the app is backgrounded or the view leaves a window, so re-add them.
    let center = NotificationCenter.default
    center.addObserver(self, selector: #selector(refreshPulse), name: UIApplication.willEnterForegroundNotification, object: nil)
    center.addObserver(self, selector: #selector(refreshPulse), name: UIApplication.didBecomeActiveNotification, object: nil)
    center.addObserver(self, selector: #selector(refreshPulse), name: UIAccessibility.reduceMotionStatusDidChangeNotification, object: nil)
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
  deinit { NotificationCenter.default.removeObserver(self) }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    refreshPulse()
  }

  @objc private func refreshPulse() {
    dot.layer.removeAnimation(forKey: StatusIndicatorView.pulseKey)
    guard pulsing, window != nil, !UIAccessibility.isReduceMotionEnabled else { return }
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = 1.0
    fade.toValue = 0.4
    let grow = CABasicAnimation(keyPath: "transform.scale")
    grow.fromValue = 1.0
    grow.toValue = 1.3
    let group = CAAnimationGroup()
    group.animations = [fade, grow]
    group.duration = 0.9
    group.autoreverses = true
    group.repeatCount = .infinity
    group.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    group.isRemovedOnCompletion = false
    dot.layer.add(group, forKey: StatusIndicatorView.pulseKey)
  }

  /// Completion ping: the dot pops 1 -> 1.6 -> 1 while it turns done-green, then settles back to its resting look.
  func celebrateCompletion() {
    guard window != nil else { return }
    let resting = restingColor
    dot.isHidden = false
    dot.backgroundColor = Effects.doneGreen
    Effects.ring(in: self, at: dot.center, color: Effects.doneGreen)
    if !Motion.reduced {
      let pop = CAKeyframeAnimation(keyPath: "transform.scale")
      pop.values = [1.0, 1.6, 1.0]
      pop.keyTimes = [0, 0.4, 1]
      pop.duration = 0.42
      pop.timingFunctions = [CAMediaTimingFunction(name: .easeOut), CAMediaTimingFunction(controlPoints: 0.3, 1.6, 0.5, 1)]
      dot.layer.add(pop, forKey: "freddai.pop")
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.2) { [weak self] in
      guard let self = self, self.restingColor == resting else { return }
      Motion.crossfade(self) {
        self.dot.backgroundColor = resting
        self.dot.isHidden = resting == nil
      }
    }
  }

  /// Returns a spoken description of the status ("" when there is nothing to announce).
  @discardableResult
  func configure(status: String, unread: Bool, rowId: String? = nil) -> String {
    // Same row, different status: crossfade the dot instead of snapping it.
    let animateChange = rowId != nil && rowId == self.rowId && lastStatus != nil && lastStatus != status
    self.rowId = rowId
    lastStatus = status
    var dotColor: UIColor?
    var spoken = ""
    pulsing = status == "running" || status == "starting" || status == "sending"
    switch status {
    case "running", "starting": dotColor = StatusIndicatorView.pulseColor; spoken = status == "running" ? "Running" : "Starting"
    case "sending": dotColor = StatusIndicatorView.pulseColor; spoken = "Sending"
    case "queued": dotColor = .tertiaryLabel; spoken = "Queued"
    case "waiting": dotColor = .systemOrange; spoken = "Needs you"
    case "interrupted": dotColor = .systemOrange; spoken = "Interrupted"
    case "failed", "error": dotColor = .systemRed; spoken = "Failed"
    default: if unread { dotColor = .systemBlue; spoken = "Unread reply" }
    }
    restingColor = dotColor
    let apply = { [dot] in
      dot.backgroundColor = dotColor
      dot.isHidden = dotColor == nil
    }
    if animateChange { Motion.crossfade(self, apply) } else { apply() }
    // Re-evaluated on every configure so a reused cell never keeps (or loses) a previous row's pulse.
    refreshPulse()
    return spoken
  }
}

