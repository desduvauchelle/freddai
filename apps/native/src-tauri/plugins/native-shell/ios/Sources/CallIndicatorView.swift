import UIKit

/// One file attached during the call, as JS reports it in `call.attachments` (JS owns upload and chip state; native only renders it).
struct CallAttachmentState: Decodable, Equatable {
  var path: String
  var name: String
  var mime: String
  var bytes: Int64
  /// "uploading" | "ready" | "failed"
  var state: String
  var progress: Int?
  var error: String?

  init(path: String, name: String, mime: String, bytes: Int64, state: String, progress: Int? = nil, error: String? = nil) {
    self.path = path; self.name = name; self.mime = mime; self.bytes = bytes; self.state = state; self.progress = progress; self.error = error
  }
  init(from decoder: Decoder) throws {
    let c = try decoder.container(keyedBy: CodingKeys.self)
    path = try c.decode(String.self, forKey: .path)
    name = (try? c.decodeIfPresent(String.self, forKey: .name)) ?? (path as NSString).lastPathComponent
    mime = (try? c.decodeIfPresent(String.self, forKey: .mime)) ?? "application/octet-stream"
    bytes = (try? c.decodeIfPresent(Int64.self, forKey: .bytes)) ?? 0
    state = (try? c.decodeIfPresent(String.self, forKey: .state)) ?? "ready"
    progress = try? c.decodeIfPresent(Int.self, forKey: .progress)
    error = try? c.decodeIfPresent(String.self, forKey: .error)
  }
  private enum CodingKeys: String, CodingKey { case path, name, mime, bytes, state, progress, error }

  var file: AttachedFile { AttachedFile(path: path, name: name, mime: mime, bytes: bytes) }
}

/// Active Commander call state pushed from JS inside `set_mode` (`call`). Decoded defensively: every field is optional.
struct CallState: Decodable, Equatable {
  var active: Bool = false
  var startedAt: Double?   // epoch milliseconds
  var muted: Bool = false
  var sequence: Int?
  var listenTap: Int?
  var micRetry = false
  var unmuting = false
  var listenPending = false
  var phase: String = "idle"
  /// True when the controls belong in the owning thread, replacing its composer (instead of the header indicator).
  var inline: Bool = false
  /// Plain-words phase ("Listening", "Speaking"…), error text (kept visible until dismissed) and the Speak-replies toggle.
  var modelLabel: String?
  var label: String?
  var error: String?
  var speakable: Bool = false
  var speak: Bool = false
  var canRetry: Bool = false
  /// "Just listen": speech is captured but not sent. `listenPreview` is the one-line tail of the captured text.
  var listenOnly: Bool = false
  var listenWords: Int = 0
  var listenPreview: String?
  /// Send was pressed but the last speech is still landing; the control shows a disabled "Sending…".
  var listenSending: Bool = false
  /// Standby Mode (on-device "Hey Freddy", phone calls). `standby` nil = this call has no Standby Mode (button hidden; also old JS); otherwise whether it is on.
  /// `standbyState` is the native wake-word state while on: waiting | awake | suspended.
  var standby: Bool?
  var standbyState: String?
  /// Awake, but the command could not be captured safely: the user must say it again.
  var standbyRepeat = false
  /// Voice barge-in is armed for this call: speaking over a reply interrupts it, so the caption must not say tapping is required.
  var voiceInterrupt: Bool = false
  /// Call debug recording: the compact button beside the model dropdown (`debugAvailable`) and whether this call is being recorded now (`debug`).
  var debugAvailable: Bool = false
  var debug: Bool = false
  /// The "+" attach button in the call controls, and the files attached so far (shown as chips above the status row).
  var attachAvailable: Bool = false
  var attachments: [CallAttachmentState] = []
  /// Why a call cannot start right now (the idle call pill dims but still sends "call" so the web layer shows its error). nil/absent = available. Ignored while `active`.
  var unavailableReason: String?
  /// Master Chief "this one" chip, worded by the web layer (shown verbatim). All nil = no chip (ordinary thread calls, older JS).
  /// `focusState` is thread | project | none | unavailable; `focusLocked` is true while the user is speaking.
  var focusLabel: String?
  var focusState: String?
  var focusLocked: Bool = false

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
    sequence = try? c.decodeIfPresent(Int.self, forKey: .sequence)
    listenTap = try? c.decodeIfPresent(Int.self, forKey: .listenTap)
    micRetry = (try? c.decodeIfPresent(Bool.self, forKey: .micRetry)) ?? false
    phase = (try? c.decodeIfPresent(String.self, forKey: .phase)) ?? "idle"
    inline = (try? c.decodeIfPresent(Bool.self, forKey: .inline)) ?? false
    modelLabel = try? c.decodeIfPresent(String.self, forKey: .modelLabel)
    label = try? c.decodeIfPresent(String.self, forKey: .label)
    error = try? c.decodeIfPresent(String.self, forKey: .error)
    speakable = (try? c.decodeIfPresent(Bool.self, forKey: .speakable)) ?? false
    speak = (try? c.decodeIfPresent(Bool.self, forKey: .speak)) ?? false
    canRetry = (try? c.decodeIfPresent(Bool.self, forKey: .canRetry)) ?? false
    listenOnly = (try? c.decodeIfPresent(Bool.self, forKey: .listenOnly)) ?? false
    listenWords = (try? c.decodeIfPresent(Int.self, forKey: .listenWords)) ?? 0
    listenPreview = try? c.decodeIfPresent(String.self, forKey: .listenPreview)
    listenSending = (try? c.decodeIfPresent(Bool.self, forKey: .listenSending)) ?? false
    voiceInterrupt = (try? c.decodeIfPresent(Bool.self, forKey: .voiceInterrupt)) ?? false
    standby = (try? c.decodeIfPresent(Bool.self, forKey: .standby)) ?? nil
    standbyState = (try? c.decodeIfPresent(String.self, forKey: .standbyState)) ?? nil
    standbyRepeat = (try? c.decodeIfPresent(Bool.self, forKey: .standbyRepeat)) ?? false
    debugAvailable = (try? c.decodeIfPresent(Bool.self, forKey: .debugAvailable)) ?? false
    debug = (try? c.decodeIfPresent(Bool.self, forKey: .debug)) ?? false
    attachAvailable = (try? c.decodeIfPresent(Bool.self, forKey: .attachAvailable)) ?? false
    if let reason = (try? c.decodeIfPresent(String.self, forKey: .unavailableReason)) ?? nil, !reason.isEmpty { unavailableReason = reason }
    if let label = (try? c.decodeIfPresent(String.self, forKey: .focusLabel)) ?? nil, !label.isEmpty {
      focusLabel = label
      focusState = (try? c.decodeIfPresent(String.self, forKey: .focusState)) ?? nil
      focusLocked = (try? c.decodeIfPresent(Bool.self, forKey: .focusLocked)) ?? false
    }
    // One malformed entry drops only itself.
    if var list = try? c.nestedUnkeyedContainer(forKey: .attachments) {
      while !list.isAtEnd {
        if let item = try? list.decode(CallAttachmentState.self) { attachments.append(item) } else { _ = try? list.decode(AnyDecodable.self) }
      }
    }
  }
  private struct AnyDecodable: Decodable { init(from decoder: Decoder) throws {} }
  private enum CodingKeys: String, CodingKey { case active, startedAt, muted, sequence, listenTap, micRetry, phase, inline, modelLabel, label, error, speakable, speak, canRetry, listenOnly, listenWords, listenPreview, listenSending, voiceInterrupt, standby, standbyState, standbyRepeat, debugAvailable, debug, attachAvailable, attachments, unavailableReason, focusLabel, focusState, focusLocked }
}

/// In-call content of the bottom call pill: mini ribbon, `m:ss` timer (ticks natively), red hang-up. (Mute lives in the call controls.)
/// Fixed 36pt tall so the pill never changes height between states.
final class CallIndicatorView: UIView {
  override var isHidden: Bool { didSet { waveform.visibilityChanged() } }
  override var alpha: CGFloat { didSet { waveform.visibilityChanged() } }
  /// Ancestors (pill, bar) forward their isHidden / alpha changes here so the ribbon's display link can wake or sleep.
  func visibilityChanged() { waveform.visibilityChanged() }
  var onHangup: (() -> Void)?
  /// Tapping the indicator itself (not its buttons) goes back to the call's conversation.
  var onOpen: (() -> Void)?
  /// Same ribbon as the in-place call controls, at pill size; fixed size so no state moves the timer or hang-up.
  static let height: CGFloat = 36
  let waveform = CallRibbonView(height: 24)
  let timerLabel = UILabel()
  private let phaseLabel = UILabel()
  let hangupButton = UIButton(type: .system)
  private let stack = UIStackView()
  private var timer: Timer?
  private(set) var state = CallState.none

  override init(frame: CGRect) {
    super.init(frame: frame)
    waveform.setContentHuggingPriority(.required, for: .horizontal)
    waveform.edgeInset = 6
    waveform.widthAnchor.constraint(equalToConstant: 56).isActive = true
    timerLabel.font = .monospacedDigitSystemFont(ofSize: 15, weight: .medium)
    timerLabel.textColor = .label
    timerLabel.setContentCompressionResistancePriority(.required, for: .horizontal)
    timerLabel.isAccessibilityElement = true
    timerLabel.accessibilityIdentifier = "active-call-return"
    timerLabel.accessibilityCustomActions = [UIAccessibilityCustomAction(name: "Return to call") { [weak self] _ in
      self?.onOpen?()
      return self?.onOpen != nil
    }]
    phaseLabel.font = .systemFont(ofSize: 11, weight: .semibold)
    phaseLabel.textColor = .label
    phaseLabel.textAlignment = .center
    phaseLabel.isAccessibilityElement = false
    phaseLabel.isHidden = true
    let labels = UIStackView(arrangedSubviews: [phaseLabel, timerLabel])
    labels.axis = .vertical
    labels.alignment = .center
    hangupButton.setImage(UIImage(systemName: "phone.down.fill"), for: .normal)
    hangupButton.tintColor = .systemRed
    hangupButton.accessibilityLabel = "End call"
    hangupButton.addTarget(self, action: #selector(hangupTapped), for: .touchUpInside)
    hangupButton.accessibilityIdentifier = "call-pill-hangup"
    hangupButton.widthAnchor.constraint(equalToConstant: Self.height).isActive = true
    hangupButton.heightAnchor.constraint(equalToConstant: Self.height).isActive = true
    stack.axis = .horizontal
    stack.alignment = .center
    stack.spacing = 4
    for v in [waveform, labels, hangupButton] { stack.addArrangedSubview(v) }
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: leadingAnchor),
      stack.trailingAnchor.constraint(equalTo: trailingAnchor),
      stack.topAnchor.constraint(equalTo: topAnchor),
      stack.bottomAnchor.constraint(equalTo: bottomAnchor),
      heightAnchor.constraint(equalToConstant: Self.height),
    ])
    addGestureRecognizer(UITapGestureRecognizer(target: self, action: #selector(openTapped)))
    isAccessibilityElement = false
    apply(.none)
  }

  @objc private func openTapped() { onOpen?() }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  deinit { timer?.invalidate() }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { stopTimer() } else if state.active { startTimer() }
  }

  func apply(_ new: CallState) {
    let changed = new != state
    state = new
    waveform.visibilityChanged()
    guard changed else { return }
    waveform.style = new.ribbonStyle
    phaseLabel.text = new.statusText
    phaseLabel.isHidden = !new.active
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
    waveform.isAccessibilityElement = false
    timerLabel.accessibilityLabel = "Active call, \(state.statusText), \(text)"
    accessibilityLabel = timerLabel.accessibilityLabel
  }

  private func startTimer() {
    guard timer == nil, window != nil else { return }
    let t = Timer(timeInterval: 1, repeats: true) { [weak self] _ in self?.refreshTime() }
    RunLoop.main.add(t, forMode: .common)
    timer = t
  }

  private func stopTimer() { timer?.invalidate(); timer = nil }

  @objc private func hangupTapped() { onHangup?() }
}
