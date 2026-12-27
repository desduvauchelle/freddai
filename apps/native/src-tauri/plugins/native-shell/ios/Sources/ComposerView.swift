import UIKit

/// Desktop composer layout: attachment chips, growing text, then an inset control row.
final class ComposerView: UIView, UITextViewDelegate {
  // Keep these paired with appearance.css and the desktop composer palette.
  static let threadBackground = UIColor { $0.userInterfaceStyle == .dark ? UIColor(rgb: 0x18191c) : UIColor(rgb: 0xfafafa) }
  private let surface = UIColor { $0.userInterfaceStyle == .dark ? UIColor(rgb: 0x25262c) : UIColor(rgb: 0xf0f0f3) }
  private let border = UIColor { $0.userInterfaceStyle == .dark ? UIColor(rgb: 0x484853) : UIColor(rgb: 0xd8d8e0) }
  /// Glass tuning, all in one place. The card is a translucent glass over the transcript scrolling behind it; raise the alphas for a more opaque card.
  /// iOS 26+: `UIGlassEffect` tinted with `surface` at `glassTintAlpha`. Earlier: a thin material plus a `surface` overlay at `fallbackOverlayAlpha`.
  static let glassTintAlpha: CGFloat = 0.65
  static let fallbackOverlayAlpha: CGFloat = 0.55
  static let borderAlpha: CGFloat = 0.7
  /// With the keyboard down the card rests `max(restingGapMinimum, safeAreaInsets.bottom)` above the screen bottom, so the mic (10pt above the card bottom) clears the
  /// home-indicator zone by 10pt (34pt rest on home-indicator phones). Devices without a bottom inset still get `restingGapMinimum`.
  static let restingGapMinimum: CGFloat = 16
  let field = UIView()
  private let glass = UIVisualEffectView(effect: nil)
  private let glassOverlay = UIView()
  private var restingBottomCap: NSLayoutConstraint?
  private let chipsScroll = UIScrollView()
  private let chipsStack = UIStackView()
  private let textView = PastingTextView()
  private let placeholderLabel = UILabel()
  private let sendButton = UIButton(type: .system)
  /// The agent pill has something to show: an agent with its model, or the "connection removed" prompt (which has no model).
  private var hasAgentPill = false
  private var hasAccess = false
  private let agentButton = ComposerIconButton(type: .system)
  private let modelButton = ComposerIconButton(type: .system)
  private let accessButton = ComposerIconButton(type: .system)
  var onSetting: ((String) -> Void)?
  private let attachButton = ComposerIconButton(type: .system)
  private let controlRow = UILayoutGuide()
  private let picker = AttachmentPicker()
  let micButton = ComposerIconButton(type: .system)  // 44pt hit target around the 34pt visual
  private let voiceStatusLabel = RecordingStatusLabel()
  private let recordingSendCue = UIButton(type: .system)
  private var followLifted: [UIView] = []
  private var fingerInWindow: CGPoint?
  private let recordingCancelButton = UIButton(type: .system)
  private var micDownAt: TimeInterval = 0
  private var recordingPresented = false
  private let voiceSpinner = UIActivityIndicatorView(style: .medium)
  private let transcriptionBadge = UIView()
  private let transcriptionText = UILabel()
  private var transcriptionPresented = false
  private let recorder = VoiceRecorder()
  private let recordingFeedback = UIImpactFeedbackGenerator(style: .medium)
  private var voiceEnabled = false
  private var voiceState = "idle"
  private var micPressing = false
  private var micOrigin = CGPoint.zero
  private var cancelArmed = false
  private var cancelProgress: CGFloat = 0
  private var sendArmed = false
  /// Identifies one recording end to end (native logs, the `voiceRecorded` payload, JS dedupe).
  private var recordingId = ""
  private let recordingSendHint = UILabel()
  private var sendProgress: CGFloat = 0
  private var permissionGeneration = 0
  private var recording = false
  /// True while the draft text was filled by dictation; cleared when the text is emptied or sent.
  private var draftFromVoice = false
  private var heightConstraint: NSLayoutConstraint!
  private var stackedRow: [NSLayoutConstraint] = []
  private var compactRow: [NSLayoutConstraint] = []
  private var placeholderLeading: NSLayoutConstraint!
  private var placeholderTop: NSLayoutConstraint!
  /// One line: "+", the text and the mic/send share a single 46 pt row, and the assistant and permission pickers are not shown (the icon rail's
  /// menu opens them instead). Used with the compact icon rail on the folding iPhone's home screens; everywhere else the composer is two rows.
  var compact = false {
    didSet {
      guard compact != oldValue else { return }
      NSLayoutConstraint.deactivate(compact ? stackedRow : compactRow)
      NSLayoutConstraint.activate(compact ? compactRow : stackedRow)
      textView.textContainerInset = compact ? UIEdgeInsets(top: 13, left: 44, bottom: 13, right: 52) : UIEdgeInsets(top: 14, left: 16, bottom: 8, right: 16)
      placeholderLeading.constant = compact ? 44 : 16
      placeholderTop.constant = compact ? 13 : 14
      if compact { agentButton.isHidden = true; accessButton.isHidden = true }
      updateVoiceUI()
      refresh()
      setNeedsLayout()
    }
  }
  private var chipsHeight: NSLayoutConstraint!
  private let maxLines: CGFloat = 6
  private(set) var files: [AttachedFile] = []

  weak var presenter: UIViewController?
  /// Returns the top-most presented controller; set by the shell so pickers/alerts stack over any sheet instead of being dropped.
  var presenterProvider: (() -> UIViewController?)?
  private func presentOnTop(_ controller: UIViewController) {
    guard let top = presenterProvider?() ?? TopPresenter.topMost(from: presenter) else { NavLog.diag("composer.present.failed no presenter for \(type(of: controller))"); return }
    top.present(controller, animated: true)
  }
  var onSend: ((String, [AttachedFile], Bool) -> Void)?
  /// The field gives up focus (the keyboard goes away) right after a send. Set by the shell from `CompanionLayout.dismissesKeyboardAfterSend`.
  var dismissesKeyboardAfterSend = false
  /// The text changed because the user typed or dictated into it (not for `restoreDraft`, which swaps whole drafts between threads).
  var onTextChanged: ((String) -> Void)?
  /// (path, durationMs, typed text, attachments, send, recordingId). `send` is true only for an explicit send: released on the armed up-arrow cue, the cue tapped in tap mode, or the VoiceOver action.
  var onVoiceRecorded: ((String, Int, String, [AttachedFile], Bool, String) -> Void)?
  var onVoiceError: ((String) -> Void)?

  var placeholder: String {
    get { placeholderLabel.text ?? "" }
    set { placeholderLabel.text = newValue }
  }

  init() {
    super.init(frame: .zero)
    setup()
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  private func setup() {
    // The wrapper is fully transparent: only the rounded card is visible and touches in the margins reach the web view (see `point(inside:with:)`).
    backgroundColor = .clear
    isOpaque = false

    field.translatesAutoresizingMaskIntoConstraints = false
    field.backgroundColor = .clear
    field.layer.borderWidth = 0.5
    field.layer.borderColor = border.withAlphaComponent(Self.borderAlpha).resolvedColor(with: traitCollection).cgColor
    field.layer.cornerRadius = 22
    field.layer.cornerCurve = .continuous
    field.clipsToBounds = true
    addSubview(field)

    glass.translatesAutoresizingMaskIntoConstraints = false
    glass.isUserInteractionEnabled = false
    glassOverlay.translatesAutoresizingMaskIntoConstraints = false
    glassOverlay.isUserInteractionEnabled = false
    field.addSubview(glass)
    field.addSubview(glassOverlay)
    NSLayoutConstraint.activate([
      glass.topAnchor.constraint(equalTo: field.topAnchor), glass.bottomAnchor.constraint(equalTo: field.bottomAnchor),
      glass.leadingAnchor.constraint(equalTo: field.leadingAnchor), glass.trailingAnchor.constraint(equalTo: field.trailingAnchor),
      glassOverlay.topAnchor.constraint(equalTo: field.topAnchor), glassOverlay.bottomAnchor.constraint(equalTo: field.bottomAnchor),
      glassOverlay.leadingAnchor.constraint(equalTo: field.leadingAnchor), glassOverlay.trailingAnchor.constraint(equalTo: field.trailingAnchor),
    ])
    applyGlass()
    NotificationCenter.default.addObserver(self, selector: #selector(transparencyChanged), name: UIAccessibility.reduceTransparencyStatusDidChangeNotification, object: nil)

    chipsScroll.translatesAutoresizingMaskIntoConstraints = false
    chipsScroll.showsHorizontalScrollIndicator = false
    chipsScroll.isHidden = true
    chipsScroll.alwaysBounceVertical = false
    chipsScroll.clipsToBounds = true
    field.addSubview(chipsScroll)
    chipsStack.axis = .horizontal
    chipsStack.spacing = 8
    chipsStack.translatesAutoresizingMaskIntoConstraints = false
    chipsScroll.addSubview(chipsStack)

    textView.translatesAutoresizingMaskIntoConstraints = false
    textView.font = UIFontMetrics(forTextStyle: .body).scaledFont(for: .systemFont(ofSize: 16))
    textView.textColor = .label
    textView.adjustsFontForContentSizeCategory = true
    textView.backgroundColor = .clear
    textView.textContainerInset = UIEdgeInsets(top: 14, left: 16, bottom: 8, right: 16)
    textView.textContainer.lineFragmentPadding = 0
    textView.isScrollEnabled = false
    textView.returnKeyType = .default
    textView.delegate = self
    field.addSubview(textView)

    placeholderLabel.translatesAutoresizingMaskIntoConstraints = false
    placeholderLabel.font = textView.font
    placeholderLabel.adjustsFontForContentSizeCategory = true
    placeholderLabel.textColor = .secondaryLabel
    placeholderLabel.text = "Message"
    placeholderLabel.isUserInteractionEnabled = false
    field.addSubview(placeholderLabel)

    var plus = UIButton.Configuration.plain()
    plus.image = UIImage(systemName: "plus")
    plus.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 17, weight: .regular)
    plus.baseForegroundColor = .secondaryLabel
    plus.contentInsets = .zero
    attachButton.configuration = plus
    attachButton.translatesAutoresizingMaskIntoConstraints = false
    attachButton.accessibilityLabel = "Attach"
    attachButton.accessibilityHint = "Photo Library, Take Photo or Files"
    attachButton.showsMenuAsPrimaryAction = true
    attachButton.menu = UIMenu(children: attachActions())
    field.addSubview(attachButton)

    for (button, symbol, action) in [(agentButton, "person", "agent"), (modelButton, "cpu", "model"), (accessButton, "checkmark.shield", "permissions")] {
      var setting = UIButton.Configuration.plain()
      setting.image = UIImage(systemName: symbol)
      setting.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 17, weight: .regular)
      setting.baseForegroundColor = .secondaryLabel
      setting.contentInsets = .zero
      button.configuration = setting
      button.translatesAutoresizingMaskIntoConstraints = false
      button.isHidden = true
      button.addAction(UIAction { [weak self] _ in self?.onSetting?(action) }, for: .touchUpInside)
      field.addSubview(button)
    }

    var config = UIButton.Configuration.plain()
    config.image = UIImage(systemName: "arrow.up")
    config.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
    config.baseForegroundColor = .systemBackground
    config.contentInsets = .zero
    sendButton.configuration = config
    sendButton.translatesAutoresizingMaskIntoConstraints = false
    sendButton.accessibilityLabel = "Send"
    sendButton.addTarget(self, action: #selector(send), for: .touchUpInside)
    sendButton.addTarget(self, action: #selector(sendPressDown), for: [.touchDown, .touchDragEnter])
    sendButton.addTarget(self, action: #selector(sendPressUp), for: [.touchUpInside, .touchUpOutside, .touchCancel, .touchDragExit])
    field.addSubview(sendButton)

    var mic = UIButton.Configuration.plain()
    mic.image = UIImage(systemName: "mic.fill")
    mic.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
    mic.baseForegroundColor = .white
    mic.contentInsets = .zero
    micButton.configuration = mic
    micButton.translatesAutoresizingMaskIntoConstraints = false
    micButton.accessibilityLabel = "Dictate"
    micButton.accessibilityHint = "Hold and release to dictate into the message. Slide up to the arrow and release to send. Slide left to cancel. Tap to record until Send or Cancel."
    micButton.isHidden = true
    micButton.backgroundColor = tintColor
    micButton.layer.cornerRadius = 17
    let hold = UILongPressGestureRecognizer(target: self, action: #selector(micHold(_:)))
    hold.minimumPressDuration = 0
    hold.allowableMovement = .greatestFiniteMagnitude
    micButton.addGestureRecognizer(hold)
    field.addSubview(micButton)

    NotificationCenter.default.addObserver(self, selector: #selector(cancelRecording), name: UIApplication.willResignActiveNotification, object: nil)
    micButton.accessibilityCustomActions = [
      UIAccessibilityCustomAction(name: "Start recording", target: self, selector: #selector(accessibleStartRecording)),
      UIAccessibilityCustomAction(name: "Send recording", target: self, selector: #selector(accessibleSendRecording)),
      UIAccessibilityCustomAction(name: "Cancel recording", target: self, selector: #selector(accessibleCancelRecording))
    ]
    recordingSendCue.translatesAutoresizingMaskIntoConstraints = false
    recordingSendCue.setImage(UIImage(systemName: "arrow.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 19, weight: .semibold)), for: .normal)
    recordingSendCue.accessibilityIdentifier = "recording-send-cue"
    recordingSendCue.accessibilityLabel = "Send recording"
    recordingSendCue.addTarget(self, action: #selector(sendRecording), for: .touchUpInside)
    recordingSendCue.layer.cornerRadius = 22
    recordingSendCue.layer.shadowColor = UIColor.black.cgColor
    recordingSendCue.layer.shadowOpacity = 0.12
    recordingSendCue.layer.shadowRadius = 8
    recordingSendCue.layer.shadowOffset = CGSize(width: 0, height: 3)
    recordingSendCue.alpha = 0
    addSubview(recordingSendCue)
    recordingSendHint.translatesAutoresizingMaskIntoConstraints = false
    recordingSendHint.text = "Release to send"
    recordingSendHint.accessibilityIdentifier = "recording-send-hint"
    recordingSendHint.font = UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .systemFont(ofSize: 13, weight: .semibold))
    recordingSendHint.adjustsFontForContentSizeCategory = true
    recordingSendHint.textColor = .white
    recordingSendHint.textAlignment = .center
    recordingSendHint.backgroundColor = tintColor
    recordingSendHint.layer.cornerRadius = 12
    recordingSendHint.layer.masksToBounds = true
    recordingSendHint.alpha = 0
    recordingSendHint.isUserInteractionEnabled = false
    addSubview(recordingSendHint)
    NSLayoutConstraint.activate([
      recordingSendHint.trailingAnchor.constraint(equalTo: recordingSendCue.trailingAnchor),
      recordingSendHint.bottomAnchor.constraint(equalTo: recordingSendCue.topAnchor, constant: -46),
      recordingSendHint.heightAnchor.constraint(equalToConstant: 24),
      recordingSendHint.widthAnchor.constraint(greaterThanOrEqualToConstant: 120)
    ])
    NSLayoutConstraint.activate([
      recordingSendCue.centerXAnchor.constraint(equalTo: micButton.centerXAnchor),
      recordingSendCue.centerYAnchor.constraint(equalTo: micButton.centerYAnchor, constant: -64),
      recordingSendCue.widthAnchor.constraint(equalToConstant: 44),
      recordingSendCue.heightAnchor.constraint(equalToConstant: 44)
    ])
    recordingCancelButton.translatesAutoresizingMaskIntoConstraints = false
    recordingCancelButton.setImage(UIImage(systemName: "xmark"), for: .normal)
    recordingCancelButton.accessibilityLabel = "Cancel recording"
    recordingCancelButton.accessibilityIdentifier = "recording-cancel"
    recordingCancelButton.isHidden = true
    recordingCancelButton.addTarget(self, action: #selector(cancelRecording), for: .touchUpInside)
    field.addSubview(recordingCancelButton)
    voiceStatusLabel.textAlignment = .center
    voiceStatusLabel.numberOfLines = 1
    voiceStatusLabel.translatesAutoresizingMaskIntoConstraints = false
    voiceStatusLabel.font = UIFontMetrics(forTextStyle: .subheadline).scaledFont(for: .monospacedDigitSystemFont(ofSize: 13, weight: .regular))
    voiceStatusLabel.adjustsFontForContentSizeCategory = true
    voiceStatusLabel.textColor = .secondaryLabel
    voiceStatusLabel.isHidden = true
    voiceStatusLabel.isUserInteractionEnabled = false
    field.insertSubview(voiceStatusLabel, belowSubview: micButton)
    NSLayoutConstraint.activate([
      recordingCancelButton.leadingAnchor.constraint(equalTo: voiceStatusLabel.leadingAnchor),
      recordingCancelButton.centerYAnchor.constraint(equalTo: voiceStatusLabel.centerYAnchor),
      recordingCancelButton.widthAnchor.constraint(equalToConstant: 44),
      recordingCancelButton.heightAnchor.constraint(equalToConstant: 44)
    ])
    voiceSpinner.translatesAutoresizingMaskIntoConstraints = false
    voiceSpinner.hidesWhenStopped = true
    transcriptionBadge.translatesAutoresizingMaskIntoConstraints = false
    transcriptionBadge.accessibilityIdentifier = "transcription-badge"
    transcriptionBadge.isAccessibilityElement = true
    transcriptionBadge.accessibilityLabel = "Transcribing"
    transcriptionBadge.backgroundColor = .secondarySystemGroupedBackground
    transcriptionBadge.layer.cornerRadius = 22
    transcriptionBadge.isHidden = true
    transcriptionBadge.isUserInteractionEnabled = false
    transcriptionText.translatesAutoresizingMaskIntoConstraints = false
    transcriptionText.text = "Transcribing…"
    transcriptionText.font = UIFontMetrics(forTextStyle: .subheadline).scaledFont(for: .monospacedDigitSystemFont(ofSize: 14, weight: .medium))
    transcriptionText.adjustsFontForContentSizeCategory = true
    transcriptionText.textColor = RecordingStatusLabel.recordingGreen
    transcriptionText.setContentCompressionResistancePriority(.defaultHigh, for: .horizontal)
    transcriptionText.adjustsFontSizeToFitWidth = true
    transcriptionText.minimumScaleFactor = 0.85
    voiceSpinner.color = RecordingStatusLabel.recordingGreen
    transcriptionBadge.addSubview(voiceSpinner)
    transcriptionBadge.addSubview(transcriptionText)
    field.insertSubview(transcriptionBadge, belowSubview: micButton)
    recorder.onTick = { [weak self] seconds in self?.showElapsed(seconds) }
    recorder.onLimit = { [weak self] in self?.finishRecording(send: false, trigger: "limit") }

    picker.present = { [weak self] controller in self?.presentOnTop(controller) }
    picker.onFiles = { [weak self] files in self?.add(files) }
    picker.onError = { [weak self] message in self?.alert(title: "Couldn’t attach", message: message) }
    textView.canAttachPastedImages = { [weak self] in !(self?.recording ?? false) && self?.voiceState != "transcribing" }
    textView.onPasteImages = { [weak self] providers in self?.pasteImages(providers) }

    insetsLayoutMarginsFromSafeArea = false
    layoutMargins = UIEdgeInsets(top: 0, left: 12, bottom: 0, right: 12)
    field.addLayoutGuide(controlRow)
    heightConstraint = textView.heightAnchor.constraint(equalToConstant: 44)
    stackedRow = [controlRow.topAnchor.constraint(equalTo: textView.bottomAnchor), controlRow.bottomAnchor.constraint(equalTo: field.bottomAnchor, constant: -10)]
    compactRow = [textView.bottomAnchor.constraint(equalTo: field.bottomAnchor), controlRow.bottomAnchor.constraint(equalTo: field.bottomAnchor, constant: -6)]
    placeholderLeading = placeholderLabel.leadingAnchor.constraint(equalTo: textView.leadingAnchor, constant: 16)
    placeholderTop = placeholderLabel.topAnchor.constraint(equalTo: textView.topAnchor, constant: 14)
    chipsHeight = chipsScroll.heightAnchor.constraint(equalToConstant: 0)
    NSLayoutConstraint.activate([
      field.topAnchor.constraint(equalTo: topAnchor, constant: 8),
      field.leadingAnchor.constraint(equalTo: layoutMarginsGuide.leadingAnchor),
      field.trailingAnchor.constraint(equalTo: layoutMarginsGuide.trailingAnchor),

      // One shared centre line: 34pt row, 10pt from the field bottom, directly under the text.
      stackedRow[0], stackedRow[1],
      controlRow.heightAnchor.constraint(equalToConstant: 34),
      controlRow.leadingAnchor.constraint(equalTo: field.leadingAnchor),
      controlRow.trailingAnchor.constraint(equalTo: field.trailingAnchor),

      // 32pt frames; the + glyph's optical left edge lands on the 16pt text edge.
      attachButton.leadingAnchor.constraint(equalTo: field.leadingAnchor, constant: 8),
      attachButton.centerYAnchor.constraint(equalTo: controlRow.centerYAnchor),
      attachButton.widthAnchor.constraint(equalToConstant: 32),
      attachButton.heightAnchor.constraint(equalToConstant: 32),

      agentButton.leadingAnchor.constraint(equalTo: attachButton.trailingAnchor, constant: 4),
      agentButton.centerYAnchor.constraint(equalTo: controlRow.centerYAnchor),
      // Sized to its title + caret (capped) so the trailing caret can never be laid over a stale title width.
      agentButton.widthAnchor.constraint(lessThanOrEqualToConstant: 200),
      agentButton.heightAnchor.constraint(equalToConstant: 32),
      modelButton.leadingAnchor.constraint(equalTo: agentButton.trailingAnchor),
      modelButton.centerYAnchor.constraint(equalTo: controlRow.centerYAnchor),
      modelButton.widthAnchor.constraint(equalToConstant: 0),
      modelButton.heightAnchor.constraint(equalToConstant: 32),
      accessButton.leadingAnchor.constraint(equalTo: modelButton.trailingAnchor, constant: 6),
      accessButton.centerYAnchor.constraint(equalTo: controlRow.centerYAnchor),
      accessButton.widthAnchor.constraint(equalToConstant: 32),
      accessButton.heightAnchor.constraint(equalToConstant: 32),

      chipsScroll.topAnchor.constraint(equalTo: field.topAnchor),
      chipsScroll.leadingAnchor.constraint(equalTo: field.leadingAnchor),
      chipsScroll.trailingAnchor.constraint(equalTo: field.trailingAnchor),
      chipsHeight,
      chipsStack.leadingAnchor.constraint(equalTo: chipsScroll.contentLayoutGuide.leadingAnchor, constant: 10),
      chipsStack.trailingAnchor.constraint(equalTo: chipsScroll.contentLayoutGuide.trailingAnchor, constant: -10),
      chipsStack.topAnchor.constraint(equalTo: chipsScroll.contentLayoutGuide.topAnchor, constant: 8),
      chipsStack.bottomAnchor.constraint(equalTo: chipsScroll.contentLayoutGuide.bottomAnchor),
      chipsStack.heightAnchor.constraint(equalToConstant: 56),

      textView.topAnchor.constraint(equalTo: chipsScroll.bottomAnchor),
      textView.leadingAnchor.constraint(equalTo: field.leadingAnchor),
      textView.trailingAnchor.constraint(equalTo: field.trailingAnchor),
      heightConstraint,

      placeholderLeading,
      placeholderLabel.trailingAnchor.constraint(lessThanOrEqualTo: textView.trailingAnchor, constant: -16),
      placeholderTop,

      micButton.centerXAnchor.constraint(equalTo: sendButton.centerXAnchor),
      micButton.centerYAnchor.constraint(equalTo: sendButton.centerYAnchor),
      micButton.widthAnchor.constraint(equalToConstant: 34),
      micButton.heightAnchor.constraint(equalToConstant: 34),
      transcriptionBadge.leadingAnchor.constraint(equalTo: voiceStatusLabel.leadingAnchor),
      transcriptionBadge.trailingAnchor.constraint(equalTo: voiceStatusLabel.trailingAnchor),
      transcriptionBadge.topAnchor.constraint(equalTo: voiceStatusLabel.topAnchor),
      transcriptionBadge.heightAnchor.constraint(equalTo: voiceStatusLabel.heightAnchor),
      voiceSpinner.leadingAnchor.constraint(equalTo: transcriptionBadge.leadingAnchor, constant: 20),
      voiceSpinner.centerYAnchor.constraint(equalTo: transcriptionBadge.centerYAnchor),
      voiceSpinner.widthAnchor.constraint(equalToConstant: 12),
      voiceSpinner.heightAnchor.constraint(equalToConstant: 12),
      transcriptionText.leadingAnchor.constraint(equalTo: voiceSpinner.trailingAnchor, constant: 4),
      transcriptionText.trailingAnchor.constraint(equalTo: transcriptionBadge.trailingAnchor, constant: -44),
      transcriptionText.topAnchor.constraint(equalTo: transcriptionBadge.topAnchor, constant: 7),
      transcriptionText.bottomAnchor.constraint(equalTo: transcriptionBadge.bottomAnchor, constant: -7),
      voiceStatusLabel.trailingAnchor.constraint(equalTo: micButton.trailingAnchor, constant: 4),
      voiceStatusLabel.leadingAnchor.constraint(greaterThanOrEqualTo: field.leadingAnchor, constant: 8),
      voiceStatusLabel.widthAnchor.constraint(equalToConstant: 224),
      voiceStatusLabel.heightAnchor.constraint(equalToConstant: 44),
      voiceStatusLabel.centerYAnchor.constraint(equalTo: micButton.centerYAnchor),

      sendTrailing,
      sendButton.centerYAnchor.constraint(equalTo: controlRow.centerYAnchor),
      sendButton.widthAnchor.constraint(equalToConstant: 34),
      sendButton.heightAnchor.constraint(equalToConstant: 34),
    ])
    sendButton.layer.cornerRadius = 17
    refresh()
  }

  func setSettings(agent: String? = nil, agentMissing: Bool = false, model: String?, access: String?, disabled: Bool) {
    let missing = agentMissing && !(agent ?? "").isEmpty
    hasAgentPill = model != nil || missing
    hasAccess = access != nil
    modelButton.isHidden = true
    accessButton.isHidden = compact || !hasAccess || recording || voiceState == "transcribing"
    modelButton.isEnabled = !disabled
    accessButton.isEnabled = !disabled
    agentButton.isHidden = compact || agent == nil || !hasAgentPill || recording || voiceState == "transcribing"
    agentButton.isEnabled = !disabled
    agentButton.accessibilityLabel = missing ? "Connection removed. Choose a connection to continue." : "Assistant and difficulty: " + (agent ?? "Unavailable") + " · " + (model ?? "Normal")
    var agentConfig = agentButton.configuration ?? .plain()
    agentConfig.baseForegroundColor = missing ? .systemOrange : .secondaryLabel
    agentConfig.image = UIImage(systemName: "arrowtriangle.down.fill"); agentConfig.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 8, weight: .semibold); agentConfig.imagePlacement = .trailing; agentConfig.imagePadding = 4; agentConfig.title = (missing ? "⚠ " : "") + [agent, model].compactMap { $0 }.joined(separator: " · "); agentConfig.titleLineBreakMode = .byTruncatingTail
    agentConfig.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in var outgoing = incoming; outgoing.font = UIFont.systemFont(ofSize: 11); return outgoing }
    agentButton.configuration = agentConfig
    agentButton.invalidateIntrinsicContentSize(); agentButton.setNeedsLayout()
    var levelConfig = modelButton.configuration ?? .plain()
    levelConfig.image = nil; levelConfig.title = model
    levelConfig.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in var outgoing = incoming; outgoing.font = UIFont.systemFont(ofSize: 11); return outgoing }
    modelButton.configuration = levelConfig
    modelButton.accessibilityLabel = "Difficulty: " + (model ?? "Unavailable")
    accessButton.accessibilityLabel = "Permissions: " + (access ?? "Unavailable")
    // Three states, told apart without reading a label: asking, Full access, and Full access the owner chose that this agent
    // cannot give right now ("Full access (on hold)": half-filled shield, since the thread asks until an agent allows it again).
    let onHold = access?.hasPrefix("Full access (") == true
    let symbol = access == "Full access" ? "exclamationmark.shield" : onHold ? "shield.lefthalf.filled" : "checkmark.shield"
    accessButton.setImage(UIImage(systemName: symbol) ?? UIImage(systemName: "shield"), for: .normal)
  }

  override func traitCollectionDidChange(_ previousTraitCollection: UITraitCollection?) {
    super.traitCollectionDidChange(previousTraitCollection)
    field.layer.borderColor = border.withAlphaComponent(Self.borderAlpha).resolvedColor(with: traitCollection).cgColor
    applyGlass()
    refresh()
  }

  @objc private func transparencyChanged() { applyGlass() }

  /// Subtle glass behind the card's content; opaque `surface` when Reduce Transparency is on.
  private func applyGlass() {
    if UIAccessibility.isReduceTransparencyEnabled {
      glass.effect = nil
      glassOverlay.isHidden = false
      glassOverlay.backgroundColor = surface
    } else if #available(iOS 26.0, *) {
      let effect = UIGlassEffect()
      effect.tintColor = surface.withAlphaComponent(Self.glassTintAlpha)
      glass.effect = effect
      glass.cornerConfiguration = .corners(radius: .fixed(22))
      glassOverlay.isHidden = true
    } else {
      glass.effect = UIBlurEffect(style: .systemThinMaterial)
      glassOverlay.isHidden = false
      glassOverlay.backgroundColor = surface.withAlphaComponent(Self.fallbackOverlayAlpha)
    }
  }

  /// Only the card and visible composer subviews take touches; the transparent margins pass through to the web view underneath.
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    subviews.contains { $0.isUserInteractionEnabled && !$0.isHidden && $0.alpha > 0.01 && $0.frame.contains(point) }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    restingBottomCap?.constant = -Self.restingGap(safeBottom: safeAreaInsets.bottom)
  }
  static func restingGap(safeBottom: CGFloat) -> CGFloat { max(restingGapMinimum, safeBottom) }

  // MARK: Attachments

  private func attachActions() -> [UIMenuElement] {
    AttachmentMenu.actions(
      picker: picker,
      remaining: { [weak self] in AttachmentLimits.maxFiles - (self?.files.count ?? 0) },
      onFull: { [weak self] in _ = self?.hasRoom() })
  }

  private func hasRoom() -> Bool {
    if files.count >= AttachmentLimits.maxFiles {
      alert(title: "Attachment limit reached", message: "You can attach up to \(AttachmentLimits.maxFiles) files to one message.")
      return false
    }
    return true
  }

  /// Pasted pasteboard images become attachment chips; failures are always shown.
  private func pasteImages(_ providers: [NSItemProvider]) {
    guard hasRoom() else { return }
    PastedImages.load(providers, taken: files.map(\.name)) { [weak self] loaded, failures in
      guard let self = self else { return }
      if !loaded.isEmpty { self.add(loaded) }
      if failures > 0 {
        self.alert(title: "Couldn’t attach", message: failures == 1 ? "The pasted image could not be read." : "\(failures) pasted images could not be read.")
      }
    }
  }

  private func alert(title: String, message: String) {
    let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "OK", style: .default))
    presentOnTop(alert)
  }

  /// Adds picked files, enforcing 20 files, 25 MB each and 100 MB per message. Refused files are deleted and explained in one alert.
  func add(_ new: [AttachedFile]) {
    let screened = AttachmentLimits.screen(new, existing: files)
    setFiles(files + screened.accepted)
    if !screened.problems.isEmpty {
      alert(title: "Some files weren’t attached", message: screened.problems.joined(separator: "\n"))
    }
  }

  private func setFiles(_ new: [AttachedFile]) {
    files = new
    let animate = window != nil
    var existing: [String: AttachmentChip] = [:]
    for case let chip as AttachmentChip in chipsStack.arrangedSubviews { existing[chip.filePath] = chip }
    let keep = Set(new.map(\.path))
    let removed = existing.filter { !keep.contains($0.key) }.map(\.value)
    var added: [AttachmentChip] = []
    for (index, file) in new.enumerated() {
      if let chip = existing[file.path] {
        if chipsStack.arrangedSubviews.firstIndex(of: chip) != index { chipsStack.removeArrangedSubview(chip); chipsStack.insertArrangedSubview(chip, at: min(index, chipsStack.arrangedSubviews.count)) }
        continue
      }
      let chip = AttachmentChip(file: file) { [weak self] in self?.remove(file) }
      if animate { chip.isHidden = true; chip.alpha = 0; if !Motion.reduced { chip.transform = CGAffineTransform(scaleX: 0.8, y: 0.8) } }
      chipsStack.insertArrangedSubview(chip, at: min(index, chipsStack.arrangedSubviews.count))
      added.append(chip)
    }
    if !new.isEmpty { chipsScroll.isHidden = false }
    chipsHeight.constant = new.isEmpty ? 0 : 64
    refresh()
    setNeedsLayout()
    guard animate else {
      removed.forEach { $0.removeFromSuperview() }
      chipsScroll.isHidden = new.isEmpty
      return
    }
    Motion.animate({
      for chip in removed { chip.isHidden = true; chip.alpha = 0; if !Motion.reduced { chip.transform = CGAffineTransform(scaleX: 0.8, y: 0.8) } }
      for chip in added { chip.isHidden = false; chip.alpha = 1; chip.transform = .identity }
      self.superview?.layoutIfNeeded()
    }, completion: { [weak self] _ in
      removed.forEach { $0.removeFromSuperview() }
      added.forEach { Effects.squashSettle($0) }
      if let self = self { self.chipsScroll.isHidden = self.files.isEmpty }
    })
  }

  private func remove(_ file: AttachedFile) {
    AttachmentStore.discard([file.path])
    setFiles(files.filter { $0 != file })
  }

  // MARK: Text and sending

  func bindKeyboard(to guide: UILayoutGuide) {
    // The composer's own bottom edge rests on the shell's bottom edge (the call pill floats above the composer, it reserves no space). The field never goes
    // below that edge or below the keyboard, and sits as low as both allow: 8pt above the keyboard when it is up, `restingGap` above the bottom edge otherwise (no lift is stacked on the keyboard inset).
    // The guide's top is the keyboard top, or the view's bottom edge (not the safe area) when the keyboard is down, so the resting gap is set by the cap below.
    if #available(iOS 17.0, *) { (guide as? UIKeyboardLayoutGuide)?.usesBottomSafeArea = false }
    field.bottomAnchor.constraint(lessThanOrEqualTo: guide.topAnchor, constant: -8).isActive = true
    let cap = field.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor, constant: -Self.restingGap(safeBottom: safeAreaInsets.bottom))
    cap.isActive = true
    restingBottomCap = cap
    let rest = field.bottomAnchor.constraint(equalTo: guide.topAnchor, constant: -8)
    rest.priority = .defaultHigh
    rest.isActive = true
  }

  private var lastWidth: CGFloat = 0
  /// The send / stop button and the mic that shares its slot sit concentric with the pill's rounded end: the gap to the right edge equals the gap
  /// under the button (6 pt in the one-line pill), instead of a fixed 14 pt that left the button visibly too far in (owner feedback 2026-12-26).
  private lazy var sendTrailing = sendButton.trailingAnchor.constraint(equalTo: field.trailingAnchor, constant: -Self.sendInset(below: 6))
  static func sendInset(below gap: CGFloat) -> CGFloat { min(14, max(6, gap.rounded())) }
  override func layoutSubviews() {
    super.layoutSubviews()
    let inset = Self.sendInset(below: field.bounds.maxY - sendButton.frame.maxY)
    if field.bounds.height > 0, sendTrailing.constant != -inset { sendTrailing.constant = -inset }
    transcriptionBadge.layer.cornerRadius = transcriptionBadge.bounds.height / 2
    if textView.bounds.width != lastWidth { lastWidth = textView.bounds.width; refresh() }
  }

  @objc private func sendPressDown() {
    Motion.animate { self.sendButton.transform = CGAffineTransform(scaleX: 0.94, y: 0.94) }
  }

  @objc private func sendPressUp() {
    Motion.animate { self.sendButton.transform = .identity }
  }

  override var keyCommands: [UIKeyCommand]? {
    [UIKeyCommand(input: "\r", modifierFlags: .command, action: #selector(steerSend))]
  }

  @objc private func steerSend() { if textView.isFirstResponder { submit(steer: true) } }
  @objc private func send() { submit(steer: false) }
  private func submit(steer: Bool) {
    let text = textView.text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !text.isEmpty else { return }
    let sending = files
    // Voice-originated sends get a confetti cone from the send control; typed sends only squash the button.
    if draftFromVoice {
      UIImpactFeedbackGenerator(style: .medium).impactOccurred()
      Effects.confetti(in: self, from: convert(sendButton.center, from: sendButton.superview))
    }
    draftFromVoice = false
    textView.text = ""
    // The tmp copies stay on disk until JS confirms the send; a rejected send hands them back via `setText`.
    setFiles([])
    onSend?(text, sending, steer)
    if dismissesKeyboardAfterSend, textView.isFirstResponder { textView.resignFirstResponder() }
  }

  struct Draft {
    let text: String
    let files: [AttachedFile]
    let selection: NSRange
    let fromVoice: Bool
  }

  var draft: Draft {
    Draft(text: textView.text ?? "", files: files, selection: textView.selectedRange, fromVoice: draftFromVoice)
  }

  func restoreDraft(_ draft: Draft?) {
    setText(draft?.text ?? "", files: draft?.files ?? [])
    if let draft {
      textView.selectedRange = draft.selection
      draftFromVoice = draft.fromVoice
    }
  }

  /// Replaces the text; when `restored` is given, also replaces the attachment chips (files that vanished are skipped).
  func setText(_ text: String, files restored: [AttachedFile]? = nil) {
    textView.text = text
    draftFromVoice = false
    if let restored = restored { setFiles(restored.filter(AttachmentStore.exists)) }
    refresh()
  }

  /// Appends dictated text to the current text with a single space separator and moves the caret to the end.
  /// With `submit`, the combined text goes out through the same path as tapping Send (attachments included).
  func appendText(_ addition: String, submit: Bool = false) {
    let add = addition.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !add.isEmpty else { return }
    let current = textView.text ?? ""
    textView.text = current.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? add : current.trimmingCharacters(in: .whitespaces.union(.newlines)) + " " + add
    textView.selectedRange = NSRange(location: (textView.text as NSString).length, length: 0)
    draftFromVoice = true
    refresh()
    onTextChanged?(textView.text ?? "")
    if submit { send() }
  }

  // MARK: Voice dictation

  /// `enabled` shows the mic button; `state` is "idle" or "transcribing" (Mac is working on the last recording).
  func setVoice(enabled: Bool, state: String?) {
    voiceEnabled = enabled
    if let state = state { voiceState = state }
    if !enabled { cancelRecording() }
    updateVoiceUI()
  }

  private func updatePrimaryAction() {
    let hasText = !textView.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    let showMic = voiceEnabled && (!hasText || recording || voiceState == "transcribing")
    micButton.isHidden = !showMic
    sendButton.isHidden = showMic
  }

  private func updateVoiceUI() {
    let transcribing = voiceState == "transcribing"
    agentButton.isHidden = compact || !hasAgentPill || recording || transcribing
    modelButton.isHidden = true
    accessButton.isHidden = compact || !hasAccess || recording || transcribing
    updatePrimaryAction()
    micButton.isEnabled = voiceEnabled
    micButton.configuration?.image = UIImage(systemName: "mic.fill")
    if !recording { micButton.transform = .identity }
    if recording {
      micButton.backgroundColor = .clear
      micButton.configuration?.baseForegroundColor = .systemRed
      voiceStatusLabel.textColor = .label
      voiceStatusLabel.isHidden = false
      voiceSpinner.stopAnimating()
      startRecordingGlow()
    } else {
      stopRecordingGlow()
      micButton.backgroundColor = tintColor
      micButton.configuration?.baseForegroundColor = .white
      voiceStatusLabel.textColor = .secondaryLabel
      voiceStatusLabel.isHidden = true
    }
    presentRecording(recording, armed: sendArmed, progress: sendProgress, cancelProgress: cancelProgress)
    presentTranscription(transcribing && !recording && voiceEnabled, completed: !transcribing && !recording)
    if transcribing && !recording { attachButton.alpha = 0; attachButton.isUserInteractionEnabled = false }
  }


  private static let glowKey = "freddai.recording-glow"

  /// Red glow pulse on the mic while recording (shadow radius and opacity 0 -> 10 / 0.8, 1.1s autoreverse). Skipped under Reduce Motion.
  private func startRecordingGlow() {
    guard !Motion.reduced else { return }
    let layer = micButton.layer
    guard layer.animation(forKey: ComposerView.glowKey) == nil else { return }
    layer.shadowColor = UIColor.systemRed.cgColor
    layer.shadowOffset = .zero
    layer.shadowPath = UIBezierPath(ovalIn: CGRect(x: 0, y: 0, width: 34, height: 34)).cgPath
    let radius = CABasicAnimation(keyPath: "shadowRadius")
    radius.fromValue = 0
    radius.toValue = 10
    let opacity = CABasicAnimation(keyPath: "shadowOpacity")
    opacity.fromValue = 0
    opacity.toValue = 0.8
    let group = CAAnimationGroup()
    group.animations = [radius, opacity]
    group.duration = 1.1
    group.autoreverses = true
    group.repeatCount = .infinity
    group.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    layer.add(group, forKey: ComposerView.glowKey)
  }

  private func stopRecordingGlow() {
    micButton.layer.removeAnimation(forKey: ComposerView.glowKey)
  }

  private func micPressDown() {
    guard !Motion.reduced else { return }
    micButton.layer.removeAnimation(forKey: "freddai.mic-release")
    Motion.animate { self.micButton.transform = CGAffineTransform(scaleX: 0.92, y: 0.92) }
  }

  /// Spring back past 1 to 1.06 and settle (0.32s).
  private func micPressUp() {
    guard !Motion.reduced else { return }
    micButton.transform = .identity
    let bounce = CAKeyframeAnimation(keyPath: "transform.scale")
    bounce.values = [0.92, 1.06, 1.0]
    bounce.keyTimes = [0, 0.55, 1]
    bounce.duration = 0.32
    bounce.timingFunctions = [CAMediaTimingFunction(name: .easeOut), CAMediaTimingFunction(name: .easeInEaseOut)]
    micButton.layer.add(bounce, forKey: "freddai.mic-release")
  }

  private func presentTranscription(_ active: Bool, completed: Bool) {
    guard active != transcriptionPresented else { return }
    transcriptionPresented = active
    transcriptionBadge.layer.removeAllAnimations()
    if active {
      voiceSpinner.startAnimating()
      transcriptionBadge.isHidden = false
      transcriptionBadge.alpha = 1
      transcriptionBadge.transform = .identity
    } else if completed && window != nil && UIView.areAnimationsEnabled {
      // Keep the capsule intact while it lifts toward the newly submitted message.
      Motion.animate({
        self.transcriptionBadge.alpha = 0
        self.transcriptionBadge.transform = CGAffineTransform(translationX: 0, y: Motion.reduced ? 0 : -22)
      }, completion: { [weak self] _ in
        guard let self = self, !self.transcriptionPresented else { return }
        self.transcriptionBadge.isHidden = true
        self.transcriptionBadge.transform = .identity
        self.voiceSpinner.stopAnimating()
      })
    } else {
      // A new recording takes over the row without a completion animation.
      transcriptionBadge.isHidden = true
      transcriptionBadge.alpha = 1
      transcriptionBadge.transform = .identity
      voiceSpinner.stopAnimating()
    }
  }

  /// Presentation is independent of capture, so layout/motion can be verified without a microphone.
  func presentRecording(_ active: Bool, armed: Bool, progress: CGFloat? = nil, cancelProgress: CGFloat = 0, fingerInWindow finger: CGPoint? = nil) {
    if active { voiceStatusLabel.isHidden = false; micButton.configuration?.baseForegroundColor = .systemRed }
    recordingCancelButton.isHidden = !active
    recordingSendCue.isUserInteractionEnabled = active
    recordingSendCue.isAccessibilityElement = active
    voiceStatusLabel.showWaveform = active
    voiceStatusLabel.setNeedsDisplay()
    attachButton.alpha = active ? 0 : 1
    sendButton.alpha = active ? 0 : 1
    attachButton.isUserInteractionEnabled = !active
    sendButton.isUserInteractionEnabled = !active
    let amount = max(0, min(1, progress ?? (armed ? 1 : 0)))
    let accent = tintColor.resolvedColor(with: traitCollection)
    // Armed (finger is on the cue, release sends): solid accent fill, white arrow, larger. Not armed: soft tinted fill with an accent arrow.
    recordingSendCue.backgroundColor = armed ? accent : accent.withAlphaComponent(0.16)
    recordingSendCue.tintColor = armed ? .white : accent
    recordingSendCue.layer.borderWidth = armed ? 0 : 1.5
    recordingSendCue.layer.borderColor = accent.withAlphaComponent(0.5).cgColor
    recordingSendHint.backgroundColor = accent
    let hintVisible = active && armed
    if (recordingSendHint.alpha > 0.5) != hintVisible { Motion.animate { self.recordingSendHint.alpha = hintVisible ? 1 : 0 } }
    recordingSendCue.accessibilityValue = armed ? "Release to send" : nil
    let cancelAmount = active ? max(0, min(1, cancelProgress)) : 0
    recordingCancelButton.tintColor = UIColor.label.resolvedColor(with: traitCollection).mixed(with: UIColor.systemRed.resolvedColor(with: traitCollection), amount: cancelAmount)
    recordingCancelButton.backgroundColor = UIColor.systemRed.withAlphaComponent(0.15 * cancelAmount)
    recordingCancelButton.layer.cornerRadius = 22
    let cancelTranslation: CGPoint
    if active && !Motion.reduced, let finger = finger {
      cancelTranslation = RecordingSwipe.followTranslation(for: recordingCancelButton, fingerInWindow: finger, sendProgress: cancelAmount, axis: .horizontal)
    } else { cancelTranslation = .zero }
    recordingCancelButton.layer.zPosition = cancelAmount > 0 ? 100 : 0
    recordingCancelButton.transform = CGAffineTransform(translationX: cancelTranslation.x, y: 0).scaledBy(x: 1 + 0.5 * cancelAmount, y: 1 + 0.5 * cancelAmount)
    let scale = 1 + amount
    let following = active && !Motion.reduced && finger != nil && amount > 0 && cancelAmount == 0
    if following, let finger = finger {
      followLifted = RecordingSwipe.liftForFollow(recordingSendCue, already: followLifted)
      let t = RecordingSwipe.followTranslation(for: recordingSendCue, fingerInWindow: finger, sendProgress: amount)
      let railScale = RecordingSwipe.followScale(for: recordingSendCue, progress: amount)
      recordingSendCue.transform = CGAffineTransform(translationX: t.x, y: t.y).scaledBy(x: railScale, y: railScale)
    } else {
      if !followLifted.isEmpty { RecordingSwipe.restoreAfterFollow(recordingSendCue, lifted: followLifted); followLifted = [] }
      recordingSendCue.transform = active ? CGAffineTransform(translationX: 0, y: Motion.reduced ? 0 : -8 * amount).scaledBy(x: scale, y: scale) : CGAffineTransform(translationX: 0, y: 54)
    }
    if recordingPresented != active {
      recordingPresented = active
      layoutIfNeeded()
      if active {
        voiceStatusLabel.alpha = 0
        if !Motion.reduced {
          voiceStatusLabel.transform = CGAffineTransform(translationX: 94, y: 0).scaledBy(x: 0.16, y: 1)
          recordingSendCue.transform = CGAffineTransform(translationX: 0, y: 54).scaledBy(x: 0.72, y: 0.72)
        }
        Motion.animate {
          self.voiceStatusLabel.alpha = 1
          self.voiceStatusLabel.transform = .identity
          self.recordingSendCue.alpha = 1
          self.recordingSendCue.transform = .identity
        }
      } else {
        Motion.animate { self.recordingSendCue.alpha = 0 }
        voiceStatusLabel.transform = .identity
        voiceStatusLabel.alpha = 1
      }
    }
  }

  private func showElapsed(_ seconds: TimeInterval) {
    let total = Int(seconds)
    voiceStatusLabel.text = String(format: "%d:%02d", total / 60, total % 60)
    micButton.accessibilityValue = "\(voiceStatusLabel.text ?? "") — " + (micPressing ? (sendArmed ? "Release to send" : "Release to dictate") : "Tap Send or Cancel")
    voiceStatusLabel.elapsed = seconds
    voiceStatusLabel.level = recorder.level
    voiceStatusLabel.setNeedsDisplay()
  }

  @objc private func micHold(_ gesture: UILongPressGestureRecognizer) {
    switch gesture.state {
    case .began:
      micPressDown()
      guard !recording, !micPressing else { return }
      micDownAt = ProcessInfo.processInfo.systemUptime
      recordingFeedback.prepare()
      micPressing = true
      sendArmed = false
      cancelArmed = false
      cancelProgress = 0
      sendProgress = 0
      micOrigin = gesture.location(in: self)
      NavLog.diag("voice.gesture.began origin=\(Int(micOrigin.x)),\(Int(micOrigin.y))")
      permissionGeneration += 1
      let generation = permissionGeneration
      VoiceRecorder.requestPermission { [weak self] granted in
        guard let self = self, self.permissionGeneration == generation, self.voiceEnabled else { return }
        guard granted else {
          self.micPressing = false
          self.onVoiceError?(VoiceRecorder.deniedMessage)
          return
        }
        self.beginRecording()
      }
    case .changed:
      let point = gesture.location(in: self)
      guard micPressing else { return }
      let cancel = RecordingSwipe.shouldCancel(origin: micOrigin, end: point)
      let armed = RecordingSwipe.shouldSend(origin: micOrigin, end: point)
      let left = max(0, micOrigin.x - point.x)
      let up = max(0, micOrigin.y - point.y)
      cancelProgress = left > up ? min(1, left / 96) : 0
      sendProgress = left > up ? 0 : min(1, up / 64)
      // Light haptic whenever a release target is armed or disarmed, so the user feels what lifting the finger will do.
      if armed != sendArmed || cancel != cancelArmed {
        UIImpactFeedbackGenerator(style: .light).impactOccurred()
        NavLog.diag("voice.gesture.\(armed != sendArmed ? (armed ? "arm" : "disarm") : (cancel ? "cancel-arm" : "cancel-disarm")) id=\(recordingId) up=\(Int(up)) left=\(Int(left)) recording=\(recording)")
      }
      sendArmed = armed
      cancelArmed = cancel
      if recording { presentRecording(true, armed: armed, progress: sendProgress, cancelProgress: cancelProgress, fingerInWindow: gesture.location(in: nil)) }
      if recording { showElapsed(recorder.elapsed) }
    case .ended:
      micPressUp()
      guard micPressing else { return }
      let end = gesture.location(in: self)
      let held = ProcessInfo.processInfo.systemUptime - micDownAt
      let release = RecordingSwipe.release(origin: micOrigin, end: end, duration: held)
      NavLog.diag("voice.gesture.ended id=\(recordingId) release=\(release) armedFlag=\(sendArmed) held=\(String(format: "%.2f", held)) recording=\(recording)")
      switch release {
      case .cancel:
        cancelRecording(); return
      case .send, .transcribeToComposer:
        sendArmed = release == .send
        micPressing = false
        permissionGeneration += 1
        finishRecording(send: release == .send, trigger: "release")
      case .keepRecording:
        sendArmed = false
        micPressing = false
        if recording { showElapsed(recorder.elapsed) }
      }
    case .cancelled, .failed:
      micPressUp()
      cancelRecording()
    default:
      break
    }
  }

  private func beginRecording() {
    do {
      try recorder.start()
    } catch {
      onVoiceError?("Couldn’t start recording: \(error.localizedDescription)")
      return
    }
    recording = true
    recordingId = UUID().uuidString
    NavLog.diag("voice.record.begin id=\(recordingId) pressing=\(micPressing)")
    recordingFeedback.impactOccurred()
    showElapsed(0)
    updateVoiceUI()
  }

  @objc private func accessibleStartRecording() -> Bool {
    guard voiceEnabled, !recording else { return false }
    permissionGeneration += 1
    let generation = permissionGeneration
    micPressing = true
    VoiceRecorder.requestPermission { [weak self] granted in
      guard let self = self, self.micPressing, self.permissionGeneration == generation else { return }
      if granted { self.beginRecording() } else { self.cancelRecording(); self.onVoiceError?(VoiceRecorder.deniedMessage) }
    }
    return true
  }
  @objc private func accessibleSendRecording() -> Bool { finishRecording(send: true, trigger: "voiceover"); return true }
  @objc private func accessibleCancelRecording() -> Bool { cancelRecording(); return true }

  @objc func cancelRecording() {
    if recording || micPressing { NavLog.diag("voice.cancel id=\(recordingId) recording=\(recording) armedFlag=\(sendArmed)") }
    micPressing = false
    permissionGeneration += 1
    sendArmed = false
    cancelArmed = false
    cancelProgress = 0
    sendProgress = 0
    recorder.cancel()
    recording = false
    updateVoiceUI()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { cancelRecording() }
  }

  /// Tapping the up-arrow cue (tap mode) is an explicit send.
  @objc private func sendRecording() { finishRecording(send: true, trigger: "cue-tap") }

  // The send cue sits above the composer; include it in hit testing.
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    if recordingSendCue.isUserInteractionEnabled, recordingSendCue.alpha > 0.01,
       recordingSendCue.point(inside: recordingSendCue.convert(point, from: self), with: event) {
      return recordingSendCue
    }
    return super.hitTest(point, with: event)
  }

  private func finishRecording(send: Bool, trigger: String) {
    guard recording else { NavLog.diag("voice.finish.ignored id=\(recordingId) trigger=\(trigger) send=\(send) reason=not-recording"); return }
    let id = recordingId
    recording = false
    micPressing = false
    permissionGeneration += 1
    sendArmed = false
    cancelArmed = false
    cancelProgress = 0
    sendProgress = 0
    let result = recorder.stop()
    updateVoiceUI()
    guard let result = result else { NavLog.diag("voice.finish.discarded id=\(id) trigger=\(trigger) reason=too-short"); return } // too short: discarded silently
    UIImpactFeedbackGenerator(style: .light).impactOccurred()
    let text = textView.text ?? ""
    let capturedFiles = files
    draftFromVoice = false
    textView.text = ""
    setFiles([])
    NavLog.diag("voice.payload id=\(id) trigger=\(trigger) send=\(send) ms=\(result.durationMs) chars=\(text.count) files=\(capturedFiles.count)")
    onVoiceRecorded?(result.url.path, result.durationMs, text, capturedFiles, send, id)
  }

  override func resignFirstResponder() -> Bool { textView.resignFirstResponder() }

  func textViewDidChange(_ textView: UITextView) {
    if textView.text.isEmpty { draftFromVoice = false }
    refresh(animated: true)
    onTextChanged?(textView.text ?? "")
  }

  func textViewDidEndEditing(_ textView: UITextView) { onComposerResigned?() }
  /// The keyboard went away; the shell flushes any pending draft right then.
  var onComposerResigned: (() -> Void)?

  private func refresh(animated: Bool = false) {
    updatePrimaryAction()
    placeholderLabel.isHidden = !textView.text.isEmpty
    let enabled = !textView.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    let styleSend = { [self] in
      sendButton.isEnabled = enabled
      let dark = traitCollection.userInterfaceStyle == .dark
      sendButton.backgroundColor = enabled
        ? tintColor
        : UIColor(rgb: dark ? 0x393642 : 0xe9e9ef)
      sendButton.configuration?.baseForegroundColor = enabled ? .white : UIColor(rgb: dark ? 0x8f889e : 0x62626d)
    }
    if sendButton.isEnabled != enabled { Motion.crossfade(sendButton, styleSend) } else { styleSend() }
    let lineHeight = (textView.font?.lineHeight ?? 17)
    let insets = textView.textContainerInset.top + textView.textContainerInset.bottom
    let minHeight = ceil(lineHeight + insets)
    let maxHeight = ceil(lineHeight * maxLines + insets)
    let fitting = textView.sizeThatFits(CGSize(width: max(textView.bounds.width, 200), height: .greatestFiniteMagnitude)).height
    let newHeight = min(max(fitting, minHeight), maxHeight)
    let heightChanged = heightConstraint.constant != newHeight
    heightConstraint.constant = newHeight
    textView.isScrollEnabled = fitting > maxHeight
    if animated, heightChanged, window != nil { Motion.animate { self.superview?.layoutIfNeeded() } }
  }
}

private extension UIColor {
  convenience init(rgb: UInt32) {
    self.init(red: CGFloat((rgb >> 16) & 255) / 255, green: CGFloat((rgb >> 8) & 255) / 255, blue: CGFloat(rgb & 255) / 255, alpha: 1)
  }
}

/// Neutral capsule anchored to the held microphone. Audio history scrolls toward the mic.
final class RecordingStatusLabel: UILabel {
  static let recordingGreen = UIColor { $0.userInterfaceStyle == .dark ? UIColor(red: 0.34, green: 0.84, blue: 0.55, alpha: 1) : UIColor(red: 0.08, green: 0.48, blue: 0.27, alpha: 1) }
  var level: CGFloat = 0 {
    didSet { samples.append(max(0, min(1, level))); if samples.count > 32 { samples.removeFirst() } }
  }
  var elapsed: TimeInterval = 0
  var showWaveform = false
  private var samples = Array(repeating: CGFloat(0), count: 32)
  override var intrinsicContentSize: CGSize { CGSize(width: 224, height: 44) }
  override func draw(_ rect: CGRect) {
    guard showWaveform else { super.draw(rect); return }
    UIColor.secondarySystemGroupedBackground.setFill()
    UIBezierPath(roundedRect: bounds, cornerRadius: bounds.height / 2).fill()
    let timer = text ?? "0:00"
    let timerFont = UIFont.monospacedDigitSystemFont(ofSize: 14, weight: .medium)
    timer.draw(at: CGPoint(x: 44, y: (bounds.height - timerFont.lineHeight) / 2), withAttributes: [.font: timerFont, .foregroundColor: Self.recordingGreen])
    Self.recordingGreen.setFill()
    let count = max(0, Int((bounds.width - 142) / 5))
    for (index, sample) in samples.suffix(count).enumerated() {
      let height = 3 + 23 * sample
      UIBezierPath(roundedRect: CGRect(x: 100 + CGFloat(index) * 5, y: (bounds.height - height) / 2, width: 2.5, height: height), cornerRadius: 1.25).fill()
    }
  }
}

extension UIColor {
  func mixed(with other: UIColor, amount: CGFloat) -> UIColor {
    var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
    var rr: CGFloat = 0, gg: CGFloat = 0, bb: CGFloat = 0, aa: CGFloat = 0
    getRed(&r, green: &g, blue: &b, alpha: &a)
    other.getRed(&rr, green: &gg, blue: &bb, alpha: &aa)
    return UIColor(red: r + (rr-r)*amount, green: g + (gg-g)*amount, blue: b + (bb-b)*amount, alpha: a + (aa-a)*amount)
  }
}

/// 32pt icon button that keeps a 44pt touch target.
final class ComposerIconButton: UIButton {
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    bounds.insetBy(dx: min(0, (bounds.width - 44) / 2), dy: min(0, (bounds.height - 44) / 2)).contains(point)
  }
}
