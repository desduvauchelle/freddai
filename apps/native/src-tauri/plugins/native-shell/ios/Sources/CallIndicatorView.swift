import UIKit

/// Active Commander call state pushed from JS inside `set_mode` (`call`). Decoded defensively: every field is optional.
struct CallState: Decodable, Equatable {
  var active: Bool = false
  var startedAt: Double?   // epoch milliseconds
  var muted: Bool = false
  var phase: String = "idle"
  /// True when the controls belong in the owning thread, replacing its composer (instead of the header indicator).
  var inline: Bool = false
  /// Plain-words phase ("Listening", "Speaking"…), error text (kept visible until dismissed) and the Speak-replies toggle.
  var label: String?
  var error: String?
  var speakable: Bool = false
  var speak: Bool = false
  var canRetry: Bool = false
  /// "Just listen": speech is captured but not sent. `listenPreview` is the one-line tail of the captured text.
  var listenOnly: Bool = false
  var listenWords: Int = 0
  var listenPreview: String?

  static let none = CallState()

  init() {}
  init(active: Bool, startedAt: Double?, muted: Bool, phase: String) {
    self.active = active; self.startedAt = startedAt; self.muted = muted; self.phase = phase
  }
  init(from decoder: Decoder) throws {
    // A malformed `call` means no call rather than failing the whole set_mode.
    guard let c = try? decoder.container(keyedBy: CodingKeys.self) else { return }
    active = (try? c.decodeIfPresent(Bool.self, forKey: .active)) ?? false
    startedAt = try? c.decodeIfPresent(Double.self, forKey: .startedAt)
    muted = (try? c.decodeIfPresent(Bool.self, forKey: .muted)) ?? false
    phase = (try? c.decodeIfPresent(String.self, forKey: .phase)) ?? "idle"
    inline = (try? c.decodeIfPresent(Bool.self, forKey: .inline)) ?? false
    label = try? c.decodeIfPresent(String.self, forKey: .label)
    error = try? c.decodeIfPresent(String.self, forKey: .error)
    speakable = (try? c.decodeIfPresent(Bool.self, forKey: .speakable)) ?? false
    speak = (try? c.decodeIfPresent(Bool.self, forKey: .speak)) ?? false
    canRetry = (try? c.decodeIfPresent(Bool.self, forKey: .canRetry)) ?? false
    listenOnly = (try? c.decodeIfPresent(Bool.self, forKey: .listenOnly)) ?? false
    listenWords = (try? c.decodeIfPresent(Int.self, forKey: .listenWords)) ?? 0
    listenPreview = try? c.decodeIfPresent(String.self, forKey: .listenPreview)
  }
  private enum CodingKeys: String, CodingKey { case active, startedAt, muted, phase, inline, label, error, speakable, speak, canRetry, listenOnly, listenWords, listenPreview }
}

/// Compact header group shown in place of the phone button while a call is active:
/// waveform, `m:ss` timer (ticks natively), pause/resume listening, red hang-up.
final class CallIndicatorView: UIView {
  var onMute: (() -> Void)?
  var onHangup: (() -> Void)?
  /// Same bar waveform as the in-place call controls, at header size; fixed size so no state moves the timer or buttons.
  let waveform = CallWaveView(bars: 5, height: 18)
  let timerLabel = UILabel()
  let muteButton = UIButton(type: .system)
  let hangupButton = UIButton(type: .system)
  private let stack = UIStackView()
  private var timer: Timer?
  private(set) var state = CallState.none

  override init(frame: CGRect) {
    super.init(frame: frame)
    waveform.setContentHuggingPriority(.required, for: .horizontal)
    timerLabel.font = .monospacedDigitSystemFont(ofSize: 15, weight: .medium)
    timerLabel.textColor = .label
    timerLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
    muteButton.addTarget(self, action: #selector(muteTapped), for: .touchUpInside)
    hangupButton.setImage(UIImage(systemName: "phone.down.fill"), for: .normal)
    hangupButton.tintColor = .systemRed
    hangupButton.accessibilityLabel = "End call"
    hangupButton.addTarget(self, action: #selector(hangupTapped), for: .touchUpInside)
    for button in [muteButton, hangupButton] {
      button.widthAnchor.constraint(equalToConstant: 44).isActive = true
      button.heightAnchor.constraint(equalToConstant: 44).isActive = true
    }
    stack.axis = .horizontal
    stack.alignment = .center
    stack.spacing = 4
    for v in [waveform, timerLabel, muteButton, hangupButton] { stack.addArrangedSubview(v) }
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: trailingAnchor),
      stack.topAnchor.constraint(equalTo: topAnchor),
      stack.bottomAnchor.constraint(equalTo: bottomAnchor),
      heightAnchor.constraint(equalToConstant: 44),
    ])
    apply(.none)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  deinit { timer?.invalidate() }

  /// Narrow headers drop the waveform first and keep timer + hang-up.
  var compact = false { didSet { if oldValue != compact { waveform.isHidden = compact } } }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { stopTimer() } else if state.active { startTimer() }
  }

  func apply(_ new: CallState) {
    let changed = new != state
    state = new
    guard changed else { return }
    muteButton.setImage(UIImage(systemName: new.muted ? "play.fill" : "pause.fill"), for: .normal)
    muteButton.tintColor = new.muted ? .systemRed : .label
    muteButton.accessibilityLabel = new.muted ? "Resume listening" : "Pause listening"
    muteButton.accessibilityValue = new.muted ? "Listening paused" : nil
    waveform.style = new.waveStyle
    waveform.isHidden = compact
    refreshTime()
    if new.active { startTimer() } else { stopTimer() }
  }

  /// Native call meter level (same feed as the in-place controls).
  func setLevel(_ level: CGFloat) { waveform.push(level) }

  static func format(elapsed seconds: Int) -> String {
    let s = max(0, seconds)
    return String(format: "%d:%02d", s / 60, s % 60)
  }

  private var elapsedText: String {
    guard let startedAt = state.startedAt else { return "0:00" }
    return Self.format(elapsed: Int(Date().timeIntervalSince1970 - startedAt / 1000))
  }

  private func refreshTime() {
    let text = elapsedText
    if timerLabel.text != text { timerLabel.text = text }
    let phase = state.muted ? "Listening paused" : state.phase
    waveform.isAccessibilityElement = false
    timerLabel.accessibilityLabel = "Master Chief call, \(phase), \(text)"
    accessibilityLabel = timerLabel.accessibilityLabel
  }

  private func startTimer() {
    guard timer == nil, window != nil else { return }
    let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.refreshTime() }
    RunLoop.main.add(t, forMode: .common)
    timer = t
  }

  private func stopTimer() { timer?.invalidate(); timer = nil }

  @objc private func muteTapped() { onMute?() }
  @objc private func hangupTapped() { onHangup?() }
}
