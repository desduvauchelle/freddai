import UIKit

/// Call controls that take the place of the composer (in a thread and on the dashboard) while the call belongs to the screen on view (iPhone and iPad alike):
/// on iPhone one slim 44 pt line of icons (`setSlim`); on iPad a card with a status row (who is heard chip, the voice ribbon with the phase label centred over it, timer chip), then icon-only buttons (Mute, Speak replies, Just listen, End call) and any call error. Driven by `CallState` from `set_mode`; the timer ticks natively.
/// Nothing here ever moves: every element has a reserved slot that is always laid out, and content appears and disappears by alpha (0.15s), never by `isHidden`.
/// A call error floats above the status row (bottom-anchored, growing upward), so it cannot shift the row or the buttons.
final class CallControlsView: UIView {
  /// The ribbon's display link only runs while it is effectively visible; a paused link cannot see a parent become visible, so forward every change.
  override var isHidden: Bool { didSet { ribbon.visibilityChanged() } }
  override var alpha: CGFloat { didSet { ribbon.visibilityChanged() } }
  static let cardRadius: CGFloat = 28
  /// Corner radius of the card in the current mode: the slim bar is a 44 pt capsule.
  var currentCardRadius: CGFloat { slim ? Self.slimHeight / 2 : Self.cardRadius }
  private static let statusHeight: CGFloat = 40
  var onAction: ((String) -> Void)?
  /// Validated files picked with the "+" button (refused ones are already discarded and explained).
  var onFilesPicked: (([AttachedFile]) -> Void)?
  /// "remove" or "retry" with the attachment's file path, from a chip.
  var onAttachmentAction: ((String, String) -> Void)?
  /// The card's height changed because the chip row (or the model row) appeared or went away; the shell re-measures the page's bottom inset.
  var onHeightChange: (() -> Void)?
  /// Returns the top-most presented controller (set by the shell) so pickers and alerts stack over any sheet.
  var presenterProvider: (() -> UIViewController?)?
  /// Chip row: 56 pt of chips plus 8 pt before the status row; zero when nothing is attached.
  static let attachRowHeight: CGFloat = 56
  static let attachRowSpacing: CGFloat = 8
  private let attachPicker = AttachmentPicker()
  private let attachButton = UIButton(type: .system)
  private let attachScroll = UIScrollView()
  private let attachStack = UIStackView()
  private var chips: [String: AttachmentChip] = [:]
  private var lastHeightKey = ""
  /// Voice ribbon (native `CompanionVoiceCall` meter drives it); the status chips and phase label sit over it.
  private let ribbon = CallRibbonView(height: 40)
  private let chipDot = UIView()
  private let whoLabel = UILabel()
  private let statusLabel = UILabel()
  private let interruptButton = UIButton(type: .system)
  private let timerLabel = UILabel()
  private let errorLabel = UILabel()
  private let retryButton = UIButton(type: .system)
  private let dismissButton = UIButton(type: .system)
  private let errorRow = UIStackView()
  private let errorCard = UIView()
  private let modelButton = UIButton(type: .system)
  private let debugButton = UIButton(type: .system)
  private let speakButton = UIButton(type: .system)
  private let listenButton = UIButton(type: .system)
  private let standbyButton = UIButton(type: .system)
  private let listenLabel = UILabel()
  private let muteButton = CallMuteButton(type: .system)
  private let endButton = UIButton(type: .system)
  private let root = UIStackView()
  private var modelRow: UIView?
  // Mode switching (iPad landscape compact one-row bar vs the tall card): the SAME control instances are re-parented between the two layouts.
  private let leftChip = CallChip(), rightChip = CallChip()
  private let statusRow = UIView()
  /// Master Chief "this one" chip: one non-interactive row above the status row, hidden (no space) unless the web layer sent a focus.
  let focusChip = CallFocusChipView()
  private let buttons = UIStackView()
  private let modelGroup = UIStackView()
  private let compactRow = UIStackView()
  private let statusHost = UIView()
  private let statusGroup = UIStackView()
  private let captionHost = UIView()
  private var tallStatus: [NSLayoutConstraint] = []
  private var tallModel: [NSLayoutConstraint] = []
  private var lastModelChipLog = ""
  private var compactExtra: [NSLayoutConstraint] = []
  private var circleSizes: [NSLayoutConstraint] = []
  private var endWidth: NSLayoutConstraint!, endHeight: NSLayoutConstraint!
  private var rootInsets: [NSLayoutConstraint] = []
  private var cardMaxWidth: NSLayoutConstraint!
  private var captionShown = false
  /// True while the one-row iPad landscape bar is in use (see `CompanionLayout.usesCompactCallBar`); set by the shell on every layout pass.
  private(set) var compact = false
  /// True while the one-line iPhone bar is in use (see `CompanionLayout.usesSlimCallBar`); set by the shell on every layout pass.
  private(set) var slim = false
  /// The slim bar's extra options row (model, speak, standby, record) is open.
  private(set) var optionsOpen = false
  static let slimHeight: CGFloat = 44
  /// Slim bar buttons: 38 pt wide so the waveform keeps the width it has in the card; their tap area is the bar's full height.
  static let slimButton: CGFloat = 38
  static let slimGap: CGFloat = 8
  private let slimRow = UIView(), slimLead = UIStackView(), slimTrail = UIStackView()
  /// Fills the space between the buttons; carries the call state for VoiceOver, since the bar shows no words.
  private let slimState = UIView()
  private let optionsButton = UIButton(type: .system)
  let optionsCard = UIView()
  private let optionsStack = UIStackView()
  private let errorTail = UIView()
  private let errorBadge = UILabel()
  private var slimConstraints: [NSLayoutConstraint] = []
  private var errorTall: [NSLayoutConstraint] = [], errorSlim: [NSLayoutConstraint] = [], errorInsets: [NSLayoutConstraint] = []
  private var errorAboveBar: NSLayoutConstraint!, errorAboveOptions: NSLayoutConstraint!
  private var attachSizes: [NSLayoutConstraint] = []
  private var modelHeight: NSLayoutConstraint!, modelSquare: NSLayoutConstraint!
  static let compactMaxWidth: CGFloat = 800
  static let compactControlSize: CGFloat = 44
  static let buttonSize: CGFloat = 54
  /// Compact debug-recording button: icon only, 44 pt square (the minimum tap target).
  static let debugButtonSize: CGFloat = 44
  static let cardMargin: CGFloat = 12
  /// Gap between the card and the top of the home-indicator safe area.
  static let homeIndicatorGap: CGFloat = 6
  /// Room above the card that belongs to this view (the attached error tab grows into it, never into the layout).
  static let errorHeadroom: CGFloat = 0
  static let errorTuck: CGFloat = 26
  /// Visible fill of the round buttons on the card.
  static let circleFill = UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.12) : UIColor(white: 0, alpha: 0.09) }
  private let card = UIView()
  /// The floating card inside this (transparent, full-width) view: the call transition grows into and shrinks out of its frame.
  var cardView: UIView { card }
  /// Snapshot of the card without its live blur (a snapshot of a blur renders as a grey wash); the tint, hairline and controls are kept.
  func snapshotCardWithoutGlass() -> UIView? {
    material.isHidden = true
    errorMaterial.isHidden = true
    defer { material.isHidden = false; errorMaterial.isHidden = slim }
    return card.snapshotView(afterScreenUpdates: true)
  }
  private let cardClip = UIView()
  private let cardTint = UIView()
  private let material = UIVisualEffectView(effect: nil)
  private let errorMaterial = UIVisualEffectView(effect: nil)
  private let errorTint = UIView()
  private let errorIcon = UIImageView(image: UIImage(systemName: "exclamationmark.circle.fill"))
  private var timer: Timer?
  private(set) var state = CallState.none

  override init(frame: CGRect) {
    super.init(frame: frame)
    // A floating rounded glass card inset from the screen sides and lifted above the home indicator; the view itself is transparent
    // so the page scrolls visibly behind and around it. Reduce Transparency falls back to an opaque card.
    backgroundColor = .clear
    card.translatesAutoresizingMaskIntoConstraints = false
    // `card` carries the soft shadow (so it cannot clip); `cardClip` holds glass + tint + hairline, clipped to the rounded shape.
    card.layer.shadowOffset = CGSize(width: 0, height: 4)
    card.layer.shadowRadius = 20
    cardClip.translatesAutoresizingMaskIntoConstraints = false
    cardClip.layer.cornerRadius = Self.cardRadius
    cardClip.layer.cornerCurve = .continuous
    cardClip.clipsToBounds = true
    cardClip.layer.borderWidth = 0.5
    cardClip.isUserInteractionEnabled = false
    cardTint.translatesAutoresizingMaskIntoConstraints = false
    cardTint.isUserInteractionEnabled = false
    card.addSubview(cardClip)
    material.translatesAutoresizingMaskIntoConstraints = false
    material.isUserInteractionEnabled = false
    cardClip.addSubview(material)
    cardClip.addSubview(cardTint)
    addSubview(card)
    NSLayoutConstraint.activate([
      cardClip.leadingAnchor.constraint(equalTo: card.leadingAnchor), cardClip.trailingAnchor.constraint(equalTo: card.trailingAnchor),
      cardClip.topAnchor.constraint(equalTo: card.topAnchor), cardClip.bottomAnchor.constraint(equalTo: card.bottomAnchor),
      material.leadingAnchor.constraint(equalTo: cardClip.leadingAnchor), material.trailingAnchor.constraint(equalTo: cardClip.trailingAnchor),
      material.topAnchor.constraint(equalTo: cardClip.topAnchor), material.bottomAnchor.constraint(equalTo: cardClip.bottomAnchor),
      cardTint.leadingAnchor.constraint(equalTo: cardClip.leadingAnchor), cardTint.trailingAnchor.constraint(equalTo: cardClip.trailingAnchor),
      cardTint.topAnchor.constraint(equalTo: cardClip.topAnchor), cardTint.bottomAnchor.constraint(equalTo: cardClip.bottomAnchor),
    ])
    applyTransparency()
    NotificationCenter.default.addObserver(self, selector: #selector(applyTransparency), name: UIAccessibility.reduceTransparencyStatusDidChangeNotification, object: nil)
    accessibilityIdentifier = "call-controls"

    // Layout-stable status row: [chip][ribbon + centred label][chip], fixed slots; only the ribbon and label contents ever change.
    // The phase caption sits BELOW the ribbon (never over it): a footnote-size semibold label that follows Dynamic Type, one line, with its own reserved row.
    statusLabel.font = UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .systemFont(ofSize: 13, weight: .semibold))
    statusLabel.adjustsFontForContentSizeCategory = true
    statusLabel.textColor = .label
    statusLabel.lineBreakMode = .byTruncatingTail
    statusLabel.adjustsFontSizeToFitWidth = true
    statusLabel.minimumScaleFactor = 0.8
    statusLabel.numberOfLines = 2
    statusLabel.heightAnchor.constraint(greaterThanOrEqualToConstant: 18).isActive = true
    statusLabel.textAlignment = .center
    statusLabel.accessibilityIdentifier = "call-phase"
    statusLabel.translatesAutoresizingMaskIntoConstraints = false
    statusLabel.setContentCompressionResistancePriority(.required, for: .vertical)
    timerLabel.font = .monospacedDigitSystemFont(ofSize: 15, weight: .medium)
    timerLabel.textColor = .secondaryLabel
    timerLabel.textAlignment = .center
    timerLabel.translatesAutoresizingMaskIntoConstraints = false

    // The ribbon fades in under the chips' inner 16pt.
    ribbon.edgeInset = CallChip.width - 16
    ribbon.translatesAutoresizingMaskIntoConstraints = false
    chipDot.layer.cornerRadius = 3.5
    chipDot.translatesAutoresizingMaskIntoConstraints = false
    whoLabel.font = .systemFont(ofSize: 10.5, weight: .semibold)
    whoLabel.textColor = .secondaryLabel
    whoLabel.adjustsFontSizeToFitWidth = true
    whoLabel.minimumScaleFactor = 0.7
    whoLabel.translatesAutoresizingMaskIntoConstraints = false
    leftChip.addSubview(chipDot); leftChip.addSubview(whoLabel)
    rightChip.addSubview(timerLabel)
    NSLayoutConstraint.activate([
      chipDot.widthAnchor.constraint(equalToConstant: 7), chipDot.heightAnchor.constraint(equalToConstant: 7),
      chipDot.leadingAnchor.constraint(equalTo: leftChip.leadingAnchor, constant: 9), chipDot.centerYAnchor.constraint(equalTo: leftChip.centerYAnchor),
      whoLabel.leadingAnchor.constraint(equalTo: chipDot.trailingAnchor, constant: 6), whoLabel.trailingAnchor.constraint(lessThanOrEqualTo: leftChip.trailingAnchor, constant: -6),
      whoLabel.centerYAnchor.constraint(equalTo: leftChip.centerYAnchor),
      timerLabel.centerXAnchor.constraint(equalTo: rightChip.centerXAnchor), timerLabel.centerYAnchor.constraint(equalTo: rightChip.centerYAnchor),
    ])
    statusRow.translatesAutoresizingMaskIntoConstraints = false
    interruptButton.translatesAutoresizingMaskIntoConstraints = false
    interruptButton.accessibilityLabel = "Interrupt reply"
    interruptButton.accessibilityIdentifier = "call-interrupt"
    interruptButton.addAction(UIAction { [weak self] _ in self?.onAction?("interruptReply") }, for: .touchUpInside)
    for v in [ribbon, leftChip, rightChip, interruptButton] as [UIView] { statusRow.addSubview(v) }
    tallStatus = [
      ribbon.leadingAnchor.constraint(equalTo: statusRow.leadingAnchor), ribbon.trailingAnchor.constraint(equalTo: statusRow.trailingAnchor),
      ribbon.topAnchor.constraint(equalTo: statusRow.topAnchor), ribbon.bottomAnchor.constraint(equalTo: statusRow.bottomAnchor),
      leftChip.leadingAnchor.constraint(equalTo: statusRow.leadingAnchor), leftChip.centerYAnchor.constraint(equalTo: statusRow.centerYAnchor),
      rightChip.trailingAnchor.constraint(equalTo: statusRow.trailingAnchor), rightChip.centerYAnchor.constraint(equalTo: statusRow.centerYAnchor),
      interruptButton.leadingAnchor.constraint(equalTo: statusRow.leadingAnchor), interruptButton.trailingAnchor.constraint(equalTo: statusRow.trailingAnchor),
      interruptButton.topAnchor.constraint(equalTo: statusRow.topAnchor), interruptButton.bottomAnchor.constraint(equalTo: statusRow.bottomAnchor),
    ]
    NSLayoutConstraint.activate(tallStatus)
    muteButton.addAction(UIAction { [weak self] _ in self?.onAction?("mute") }, for: .touchUpInside)

    // Small caption under the status row (Tap to interrupt / mic off / just-listen words). Always laid out in a fixed slot, alpha only.
    listenLabel.font = .systemFont(ofSize: 12, weight: .regular)
    listenLabel.adjustsFontForContentSizeCategory = false
    listenLabel.textColor = .secondaryLabel
    listenLabel.numberOfLines = 1
    listenLabel.lineBreakMode = .byTruncatingHead
    listenLabel.textAlignment = .center
    listenLabel.accessibilityIdentifier = "call-listen-preview"
    listenLabel.heightAnchor.constraint(equalToConstant: 16).isActive = true

    errorLabel.font = .preferredFont(forTextStyle: .footnote)
    errorLabel.adjustsFontForContentSizeCategory = true
    errorLabel.textColor = .label
    errorLabel.numberOfLines = 0
    errorLabel.accessibilityIdentifier = "call-error"
    errorLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    errorIcon.tintColor = .systemRed
    errorIcon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
    errorIcon.setContentHuggingPriority(.required, for: .horizontal)
    errorIcon.setContentCompressionResistancePriority(.required, for: .horizontal)
    retryButton.setTitle("Retry", for: .normal)
    retryButton.titleLabel?.font = .preferredFont(forTextStyle: .footnote).withWeight(.semibold)
    retryButton.addAction(UIAction { [weak self] _ in self?.onAction?("callRetry") }, for: .touchUpInside)
    retryButton.setContentHuggingPriority(.required, for: .horizontal)
    retryButton.setContentCompressionResistancePriority(.required, for: .horizontal)
    dismissButton.setImage(UIImage(systemName: "xmark.circle.fill"), for: .normal)
    dismissButton.tintColor = .tertiaryLabel
    dismissButton.accessibilityLabel = "Dismiss error"
    dismissButton.addAction(UIAction { [weak self] _ in self?.onAction?("callDismissError") }, for: .touchUpInside)
    dismissButton.setContentCompressionResistancePriority(.required, for: .horizontal)
    errorRow.axis = .horizontal; errorRow.alignment = .top; errorRow.spacing = 10
    for v in [errorIcon, errorLabel, retryButton, dismissButton] { errorRow.addArrangedSubview(v) }
    errorIcon.setContentHuggingPriority(.required, for: .horizontal)
    // Attached tab: same width and corner language as the card, tucked behind its top edge (the card's tint hides the overlap) and growing upward from it, so it never
    // takes part in the layout of the controls. Tinted glass with a red wash.
    errorCard.alpha = 0
    errorCard.isUserInteractionEnabled = false
    errorCard.layer.cornerRadius = Self.cardRadius
    errorCard.layer.cornerCurve = .continuous
    errorCard.clipsToBounds = true
    errorCard.layer.borderWidth = 0.5
    errorMaterial.translatesAutoresizingMaskIntoConstraints = false
    errorMaterial.isUserInteractionEnabled = false
    errorTint.translatesAutoresizingMaskIntoConstraints = false
    errorTint.isUserInteractionEnabled = false
    errorRow.translatesAutoresizingMaskIntoConstraints = false
    errorCard.translatesAutoresizingMaskIntoConstraints = false
    errorCard.addSubview(errorMaterial); errorCard.addSubview(errorTint); errorCard.addSubview(errorRow)
    errorInsets = [
      errorRow.topAnchor.constraint(equalTo: errorCard.topAnchor, constant: 14),
      errorRow.bottomAnchor.constraint(equalTo: errorCard.bottomAnchor, constant: -(Self.errorTuck + 12)),
      errorRow.leadingAnchor.constraint(equalTo: errorCard.leadingAnchor, constant: 18), errorRow.trailingAnchor.constraint(equalTo: errorCard.trailingAnchor, constant: -14),
    ]
    NSLayoutConstraint.activate(errorInsets + [
      errorMaterial.leadingAnchor.constraint(equalTo: errorCard.leadingAnchor), errorMaterial.trailingAnchor.constraint(equalTo: errorCard.trailingAnchor),
      errorMaterial.topAnchor.constraint(equalTo: errorCard.topAnchor), errorMaterial.bottomAnchor.constraint(equalTo: errorCard.bottomAnchor),
      errorTint.leadingAnchor.constraint(equalTo: errorCard.leadingAnchor), errorTint.trailingAnchor.constraint(equalTo: errorCard.trailingAnchor),
      errorTint.topAnchor.constraint(equalTo: errorCard.topAnchor), errorTint.bottomAnchor.constraint(equalTo: errorCard.bottomAnchor),
    ])

    configure(modelButton, id: "call-model", label: "Model for next turn", action: "callModel")
    modelButton.configuration = modelConfiguration()
    modelButton.setContentHuggingPriority(.required, for: .horizontal)
    modelButton.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    modelButton.titleLabel?.numberOfLines = 1
    // Compact attach button between the dropdown and the debug button: icon only, 44 x 44, opens the composer's attach menu.
    configure(attachButton, id: "call-attach", label: "Add attachment", action: nil)
    attachButton.configuration?.image = UIImage(systemName: "plus")
    attachButton.setContentCompressionResistancePriority(.required, for: .horizontal)
    attachButton.setContentHuggingPriority(.required, for: .horizontal)
    attachButton.showsMenuAsPrimaryAction = true
    attachPicker.present = { [weak self] controller in self?.presentOnTop(controller) }
    attachPicker.onFiles = { [weak self] files in self?.picked(files) }
    attachPicker.onError = { [weak self] message in self?.showAlert(title: "Couldn’t attach", message: message) }
    attachButton.menu = UIMenu(children: AttachmentMenu.actions(
      picker: attachPicker,
      remaining: { [weak self] in AttachmentLimits.maxFiles - (self?.state.attachments.count ?? 0) },
      onFull: { [weak self] in self?.showAlert(title: "Attachment limit reached", message: "You can attach up to \(AttachmentLimits.maxFiles) files to one message.") }))
    // Compact record button beside the dropdown: fixed 44x44, icon only; the label states the state.
    configure(debugButton, id: "call-debug", label: "Debug recording, off", action: "callDebug")
    debugButton.setContentCompressionResistancePriority(.required, for: .horizontal)
    debugButton.setContentHuggingPriority(.required, for: .horizontal)
    configure(muteButton, id: "call-mute", label: "Mute", action: nil)
    configure(speakButton, id: "call-speak", label: "Speak replies", action: "speak")
    configure(listenButton, id: "call-listen", label: "Just listen", action: "listenOnly")
    listenButton.toolTip = "Just listen — talk as long as you want, press again to send"
    // Standby Mode (opt-in, phone calls): audio stays on the phone until "Hey Freddy". Hidden when the web layer reports no standby support.
    configure(standbyButton, id: "call-standby", label: "Standby mode", action: "standby")
    standbyButton.isHidden = true
    configure(endButton, id: "call-end", label: "End call", action: "hangup")
    var end = UIButton.Configuration.filled()
    end.image = UIImage(systemName: "phone.down.fill")
    end.baseBackgroundColor = .systemRed; end.baseForegroundColor = .white; end.cornerStyle = .capsule
    Self.compact(&end)
    endButton.configuration = end
    for b in [muteButton, speakButton, listenButton, standbyButton, endButton] { buttons.addArrangedSubview(b) }
    buttons.axis = .horizontal; buttons.alignment = .center; buttons.distribution = .equalSpacing
    for b in [muteButton, speakButton, listenButton, standbyButton] {
      circleSizes.append(b.widthAnchor.constraint(equalToConstant: Self.buttonSize))
      circleSizes.append(b.heightAnchor.constraint(equalToConstant: Self.buttonSize))
    }
    endWidth = endButton.widthAnchor.constraint(equalToConstant: 96)
    endHeight = endButton.heightAnchor.constraint(equalToConstant: Self.buttonSize)
    NSLayoutConstraint.activate(circleSizes + [endWidth, endHeight])

    // [model dropdown (flexible, truncates)] [debug button (44 x 44)] on one row, centred as a group and never wider than the card.
    let modelRow = UIView()
    modelRow.translatesAutoresizingMaskIntoConstraints = false
    modelButton.translatesAutoresizingMaskIntoConstraints = false
    debugButton.translatesAutoresizingMaskIntoConstraints = false
    attachButton.translatesAutoresizingMaskIntoConstraints = false
    for b in [modelButton, attachButton, debugButton] { modelGroup.addArrangedSubview(b) }
    modelGroup.axis = .horizontal; modelGroup.alignment = .center; modelGroup.spacing = 6
    modelGroup.translatesAutoresizingMaskIntoConstraints = false
    modelRow.addSubview(modelGroup)
    tallModel = [
      modelGroup.centerXAnchor.constraint(equalTo: modelRow.centerXAnchor), modelGroup.centerYAnchor.constraint(equalTo: modelRow.centerYAnchor),
      modelGroup.leadingAnchor.constraint(greaterThanOrEqualTo: modelRow.leadingAnchor), modelGroup.trailingAnchor.constraint(lessThanOrEqualTo: modelRow.trailingAnchor),
    ]
    modelHeight = modelButton.heightAnchor.constraint(equalToConstant: 30)
    modelSquare = modelButton.widthAnchor.constraint(equalToConstant: Self.debugButtonSize)
    attachSizes = [attachButton.widthAnchor.constraint(equalToConstant: Self.debugButtonSize), attachButton.heightAnchor.constraint(equalToConstant: Self.debugButtonSize)]
    NSLayoutConstraint.activate(tallModel + attachSizes + [
      modelHeight,
      debugButton.widthAnchor.constraint(equalToConstant: Self.debugButtonSize), debugButton.heightAnchor.constraint(equalToConstant: Self.debugButtonSize),
      modelRow.heightAnchor.constraint(equalToConstant: Self.debugButtonSize),
    ])
    self.modelRow = modelRow

    // Chip row above the status row: collapses completely (hidden arranged view) when nothing is attached; the card is bottom anchored so it grows upward.
    attachScroll.translatesAutoresizingMaskIntoConstraints = false
    attachScroll.showsHorizontalScrollIndicator = false
    attachScroll.alwaysBounceHorizontal = false
    attachScroll.clipsToBounds = true
    attachScroll.isHidden = true
    attachScroll.accessibilityIdentifier = "call-attachments"
    attachStack.axis = .horizontal; attachStack.spacing = 8; attachStack.alignment = .fill
    attachStack.translatesAutoresizingMaskIntoConstraints = false
    attachScroll.addSubview(attachStack)
    NSLayoutConstraint.activate([
      attachStack.leadingAnchor.constraint(equalTo: attachScroll.contentLayoutGuide.leadingAnchor), attachStack.trailingAnchor.constraint(equalTo: attachScroll.contentLayoutGuide.trailingAnchor),
      attachStack.topAnchor.constraint(equalTo: attachScroll.contentLayoutGuide.topAnchor), attachStack.bottomAnchor.constraint(equalTo: attachScroll.contentLayoutGuide.bottomAnchor),
      attachStack.heightAnchor.constraint(equalTo: attachScroll.frameLayoutGuide.heightAnchor),
      attachScroll.heightAnchor.constraint(equalToConstant: Self.attachRowHeight),
    ])

    root.axis = .vertical; root.spacing = 0
    for v in [attachScroll, focusChip, statusRow, statusLabel, listenLabel, modelRow, buttons] { root.addArrangedSubview(v) }
    root.setCustomSpacing(Self.attachRowSpacing, after: attachScroll)
    root.setCustomSpacing(2, after: statusRow)
    root.setCustomSpacing(2, after: statusLabel)
    root.setCustomSpacing(2, after: listenLabel)
    root.setCustomSpacing(4, after: modelRow)
    root.translatesAutoresizingMaskIntoConstraints = false
    card.addSubview(root)
    insertSubview(errorCard, belowSubview: card)
    let bottomEqual = card.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -Self.cardMargin)
    bottomEqual.priority = .defaultHigh
    let widthFill = card.widthAnchor.constraint(equalTo: widthAnchor, constant: -2 * Self.cardMargin)
    widthFill.priority = .defaultHigh
    cardMaxWidth = card.widthAnchor.constraint(lessThanOrEqualToConstant: 560)
    rootInsets = [
      root.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 18),
      root.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -18),
      root.topAnchor.constraint(equalTo: card.topAnchor, constant: 14),
      root.bottomAnchor.constraint(equalTo: card.bottomAnchor, constant: -16),
    ]
    errorTall = [
      errorCard.leadingAnchor.constraint(equalTo: card.leadingAnchor), errorCard.trailingAnchor.constraint(equalTo: card.trailingAnchor),
      errorCard.bottomAnchor.constraint(equalTo: card.topAnchor, constant: Self.errorTuck),
    ]
    NSLayoutConstraint.activate(rootInsets + errorTall + [
      card.centerXAnchor.constraint(equalTo: centerXAnchor),
      cardMaxWidth,
      widthFill,
      card.leadingAnchor.constraint(greaterThanOrEqualTo: safeAreaLayoutGuide.leadingAnchor, constant: Self.cardMargin),
      card.topAnchor.constraint(equalTo: topAnchor, constant: Self.errorHeadroom),
      // Above the home indicator with a small gap; without one (iPad windows) the plain margin applies.
      card.bottomAnchor.constraint(lessThanOrEqualTo: safeAreaLayoutGuide.bottomAnchor, constant: -Self.homeIndicatorGap),
      card.bottomAnchor.constraint(lessThanOrEqualTo: bottomAnchor, constant: -Self.cardMargin),
      bottomEqual,
      statusRow.heightAnchor.constraint(equalToConstant: Self.statusHeight),
    ])
    buildCompact()
    buildSlim()
    apply(.none)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
  deinit { timer?.invalidate(); NotificationCenter.default.removeObserver(self) }

  @objc private func applyTransparency() {
    let opaque = UIAccessibility.isReduceTransparencyEnabled
    if opaque {
      material.effect = nil; errorMaterial.effect = nil
      cardClip.backgroundColor = .secondarySystemBackground
      cardTint.isHidden = true
      if !slim { errorCard.backgroundColor = .secondarySystemBackground }
    } else {
      // System glass on iOS 26+, ultra-thin material before; both clipped to the rounded card.
      if #available(iOS 26.0, *) {
        material.effect = UIGlassEffect(); errorMaterial.effect = UIGlassEffect()
        material.cornerConfiguration = .corners(radius: .fixed(currentCardRadius))
        errorMaterial.cornerConfiguration = .corners(radius: .fixed(Self.cardRadius))
      } else {
        material.effect = UIBlurEffect(style: .systemUltraThinMaterial); errorMaterial.effect = UIBlurEffect(style: .systemUltraThinMaterial)
      }
      cardClip.backgroundColor = .clear
      cardTint.isHidden = false
      if !slim { errorCard.backgroundColor = .clear }
    }
    updateChipColors()
  }

  // MARK: Compact one-row bar (iPad landscape)

  private func refreshCaptionAlpha() {
    let shown = captionShown, swap = compact
    fade { self.listenLabel.alpha = shown ? 1 : 0; self.statusLabel.alpha = (swap && shown) ? 0 : 1 }
  }

  /// One-time construction of the compact row's own containers; the controls themselves are moved in by `setCompact`.
  private func buildCompact() {
    compactRow.axis = .horizontal; compactRow.alignment = .center; compactRow.spacing = 12
    compactRow.translatesAutoresizingMaskIntoConstraints = false
    statusHost.translatesAutoresizingMaskIntoConstraints = false
    statusGroup.axis = .horizontal; statusGroup.alignment = .center; statusGroup.spacing = 8
    statusGroup.translatesAutoresizingMaskIntoConstraints = false
    captionHost.translatesAutoresizingMaskIntoConstraints = false
    captionHost.setContentHuggingPriority(.defaultLow, for: .horizontal)
    // The caption gives way first (truncates); the model button keeps its minimum width.
    captionHost.setContentCompressionResistancePriority(UILayoutPriority(249), for: .horizontal)
    statusHost.setContentHuggingPriority(.defaultLow, for: .horizontal)
    statusHost.setContentCompressionResistancePriority(UILayoutPriority(249), for: .horizontal)
    statusLabel.setContentCompressionResistancePriority(UILayoutPriority(248), for: .horizontal)
    listenLabel.setContentCompressionResistancePriority(UILayoutPriority(248), for: .horizontal)
    listenLabel.adjustsFontSizeToFitWidth = true
    listenLabel.minimumScaleFactor = 0.75
    statusHost.addSubview(statusGroup)
    let minCaption = captionHost.widthAnchor.constraint(greaterThanOrEqualToConstant: 56)
    minCaption.priority = .defaultHigh
    let minModel = modelButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 96)
    minModel.priority = .defaultHigh
    compactExtra = [
      statusGroup.leadingAnchor.constraint(equalTo: statusHost.leadingAnchor), statusGroup.trailingAnchor.constraint(equalTo: statusHost.trailingAnchor),
      statusGroup.topAnchor.constraint(equalTo: statusHost.topAnchor), statusGroup.bottomAnchor.constraint(equalTo: statusHost.bottomAnchor),
      statusHost.heightAnchor.constraint(equalToConstant: Self.compactControlSize),
      ribbon.widthAnchor.constraint(equalToConstant: 96),
      minCaption, minModel,
    ]
  }

  // MARK: Slim one-line bar (iPhone)

  /// One-time construction of the slim bar's own containers; the controls themselves are moved in by `setSlim`.
  private func buildSlim() {
    for s in [slimLead, slimTrail, optionsStack] { s.axis = .horizontal; s.alignment = .center; s.translatesAutoresizingMaskIntoConstraints = false }
    optionsStack.distribution = .equalSpacing
    slimRow.translatesAutoresizingMaskIntoConstraints = false
    slimState.translatesAutoresizingMaskIntoConstraints = false
    slimState.isUserInteractionEnabled = false
    slimState.isAccessibilityElement = true
    slimState.accessibilityTraits = .staticText
    slimState.accessibilityIdentifier = "call-phase"
    configure(optionsButton, id: "call-options", label: "More options", action: nil)
    optionsButton.addAction(UIAction { [weak self] _ in guard let self else { return }; self.setOptionsOpen(!self.optionsOpen, animated: true) }, for: .touchUpInside)
    optionsButton.translatesAutoresizingMaskIntoConstraints = false
    errorBadge.text = "!"
    errorBadge.font = .systemFont(ofSize: 11, weight: .bold)
    errorBadge.textColor = .white; errorBadge.textAlignment = .center
    errorBadge.backgroundColor = .systemRed
    errorBadge.layer.cornerRadius = 7.5; errorBadge.clipsToBounds = true
    errorBadge.isAccessibilityElement = false
    errorBadge.isHidden = true
    errorBadge.translatesAutoresizingMaskIntoConstraints = false

    // Extra options: a second capsule that floats over the chat above the bar, so opening it never moves the bar or the page.
    optionsCard.translatesAutoresizingMaskIntoConstraints = false
    optionsCard.accessibilityIdentifier = "call-options-row"
    optionsCard.backgroundColor = UIColor { $0.userInterfaceStyle == .dark ? UIColor(red: 0.149, green: 0.153, blue: 0.173, alpha: 1) : UIColor(white: 0.985, alpha: 1) }
    optionsCard.layer.cornerRadius = 28; optionsCard.layer.cornerCurve = .continuous; optionsCard.layer.borderWidth = 0.5
    optionsCard.layer.shadowOffset = CGSize(width: 0, height: 4); optionsCard.layer.shadowRadius = 16; optionsCard.layer.shadowOpacity = 0.2
    optionsCard.addSubview(optionsStack)
    addSubview(optionsCard)
    errorTail.translatesAutoresizingMaskIntoConstraints = false
    errorTail.isUserInteractionEnabled = false
    errorTail.transform = CGAffineTransform(rotationAngle: .pi / 4)
    errorTail.alpha = 0
    insertSubview(errorTail, belowSubview: errorCard)
    NSLayoutConstraint.activate([
      slimRow.heightAnchor.constraint(equalToConstant: Self.slimHeight),
      optionsButton.widthAnchor.constraint(equalToConstant: Self.slimButton), optionsButton.heightAnchor.constraint(equalToConstant: Self.slimButton),
      errorBadge.widthAnchor.constraint(equalToConstant: 15), errorBadge.heightAnchor.constraint(equalToConstant: 15),
      optionsCard.leadingAnchor.constraint(equalTo: card.leadingAnchor), optionsCard.trailingAnchor.constraint(equalTo: card.trailingAnchor),
      optionsCard.bottomAnchor.constraint(equalTo: card.topAnchor, constant: -Self.slimGap), optionsCard.heightAnchor.constraint(equalToConstant: 56),
      optionsStack.leadingAnchor.constraint(equalTo: optionsCard.leadingAnchor, constant: 26), optionsStack.trailingAnchor.constraint(equalTo: optionsCard.trailingAnchor, constant: -26),
      optionsStack.centerYAnchor.constraint(equalTo: optionsCard.centerYAnchor),
      errorTail.widthAnchor.constraint(equalToConstant: 11), errorTail.heightAnchor.constraint(equalToConstant: 11),
      errorTail.centerXAnchor.constraint(equalTo: card.leadingAnchor, constant: 21), errorTail.centerYAnchor.constraint(equalTo: errorCard.bottomAnchor, constant: -1),
    ])
    errorSlim = [
      errorCard.leadingAnchor.constraint(equalTo: card.leadingAnchor), errorCard.trailingAnchor.constraint(lessThanOrEqualTo: card.trailingAnchor),
    ]
    errorAboveBar = errorCard.bottomAnchor.constraint(equalTo: card.topAnchor, constant: -10)
    errorAboveOptions = errorCard.bottomAnchor.constraint(equalTo: optionsCard.topAnchor, constant: -Self.slimGap)
    setOptionsOpen(false, animated: false)
  }

  /// Switches to (or away from) the iPhone's one-line bar. Idempotent; the same control instances move, so the call state is untouched.
  func setSlim(_ on: Bool) {
    guard on != slim else { return }
    slim = on
    if on { compact = false }
    UIView.performWithoutAnimation {
      self.setOptionsOpen(false, animated: false)
      self.rebuildForMode()
      self.applyTransparency()
      self.apply(self.state)
    }
    onHeightChange?()
    setNeedsLayout()
  }

  func setOptionsOpen(_ open: Bool, animated: Bool) {
    let open = open && slim
    optionsOpen = open
    var c = optionsButton.configuration ?? .plain()
    c.image = UIImage(systemName: open ? "chevron.down" : "chevron.up")
    c.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
    c.baseBackgroundColor = .clear
    optionsButton.configuration = c
    optionsButton.accessibilityLabel = open ? "Hide options" : "More options"
    optionsButton.toolTip = optionsButton.accessibilityLabel
    optionsCard.isUserInteractionEnabled = open
    optionsCard.accessibilityElementsHidden = !open
    placeError()
    let changes = {
      self.optionsCard.alpha = open ? 1 : 0
      self.optionsCard.transform = open || Motion.reduced ? .identity : CGAffineTransform(translationX: 0, y: 10)
      self.layoutIfNeeded()
    }
    if animated, window != nil { Motion.animate(changes) } else { UIView.performWithoutAnimation { self.optionsCard.alpha = open ? 1 : 0; self.optionsCard.transform = .identity } }
  }

  /// The error bubble sits on the bar, or on the options row while that is open (without its pointer, which would point at the wrong thing).
  private func placeError() {
    guard slim, errorAboveBar != nil else { return }
    (optionsOpen ? errorAboveBar : errorAboveOptions).isActive = false
    (optionsOpen ? errorAboveOptions : errorAboveBar).isActive = true
    errorTail.alpha = !optionsOpen && state.error?.isEmpty == false ? 1 : 0
  }

  private func enterSlim() {
    NSLayoutConstraint.deactivate(tallStatus + tallModel + errorTall)
    for b in [muteButton, listenButton] { slimLead.addArrangedSubview(b) }
    for b in [attachButton, optionsButton, endButton] { slimTrail.addArrangedSubview(b) }
    for b in [modelButton, speakButton, standbyButton, debugButton] { optionsStack.addArrangedSubview(b) }
    // Back to front: the waveform's faded ends pass under the buttons, as they pass under the chips in the card.
    for v in [ribbon, slimState, interruptButton, slimLead, slimTrail, errorBadge] as [UIView] { slimRow.addSubview(v) }
    root.addArrangedSubview(slimRow)
    ribbon.setHeight(Self.statusHeight)
    ribbon.edgeInset = CallChip.width - 16
    for (i, c) in circleSizes.enumerated() { c.constant = [0, 1, 4, 5].contains(i) ? Self.slimButton : Self.debugButtonSize }
    for c in attachSizes { c.constant = Self.slimButton }
    endWidth.constant = 44; endHeight.constant = 36
    modelHeight.constant = Self.debugButtonSize; modelSquare.isActive = true
    for c in rootInsets { c.constant = 0 }
    attachScroll.contentInset = UIEdgeInsets(top: 0, left: 12, bottom: 0, right: 12)
    cardMaxWidth.constant = 560
    slimConstraints = [
      slimLead.leadingAnchor.constraint(equalTo: slimRow.leadingAnchor, constant: 3), slimLead.centerYAnchor.constraint(equalTo: slimRow.centerYAnchor),
      slimTrail.trailingAnchor.constraint(equalTo: slimRow.trailingAnchor, constant: -5), slimTrail.centerYAnchor.constraint(equalTo: slimRow.centerYAnchor),
      // Same width as in the card (card width - 2 x 18), centred in the gap between the buttons.
      ribbon.leadingAnchor.constraint(equalTo: slimRow.leadingAnchor, constant: -5), ribbon.widthAnchor.constraint(equalTo: slimRow.widthAnchor, constant: -36),
      ribbon.centerYAnchor.constraint(equalTo: slimRow.centerYAnchor),
      errorBadge.trailingAnchor.constraint(equalTo: muteButton.trailingAnchor, constant: 1), errorBadge.topAnchor.constraint(equalTo: muteButton.topAnchor, constant: -1),
    ]
    for v in [slimState, interruptButton] as [UIView] {
      slimConstraints += [v.leadingAnchor.constraint(equalTo: slimLead.trailingAnchor), v.trailingAnchor.constraint(equalTo: slimTrail.leadingAnchor),
                          v.topAnchor.constraint(equalTo: slimRow.topAnchor), v.bottomAnchor.constraint(equalTo: slimRow.bottomAnchor)]
    }
    NSLayoutConstraint.activate(slimConstraints + errorSlim)
    placeError()
    errorIcon.isHidden = true
    errorMaterial.isHidden = true; errorTint.isHidden = true
    errorRow.alignment = .center
    errorLabel.numberOfLines = 3
    errorCard.layer.cornerRadius = 19
    errorInsets[0].constant = 6; errorInsets[1].constant = -6; errorInsets[2].constant = 14; errorInsets[3].constant = -8
    cardClip.layer.cornerRadius = currentCardRadius
  }

  private func leaveSlim() {
    NSLayoutConstraint.deactivate(slimConstraints + errorSlim + [errorAboveBar, errorAboveOptions, modelSquare])
    slimConstraints.removeAll()
    for v in [ribbon, slimState, interruptButton, slimLead, slimTrail, errorBadge] as [UIView] { v.removeFromSuperview() }
    root.removeArrangedSubview(slimRow); slimRow.removeFromSuperview()
    for b in [modelButton, attachButton, debugButton] { b.removeFromSuperview(); modelGroup.addArrangedSubview(b) }
    for b in [muteButton, speakButton, listenButton, standbyButton, endButton] { b.removeFromSuperview(); buttons.addArrangedSubview(b) }
    for c in attachSizes { c.constant = Self.debugButtonSize }
    modelHeight.constant = 30
    attachScroll.contentInset = .zero
    NSLayoutConstraint.activate(errorTall)
    errorIcon.isHidden = false
    errorMaterial.isHidden = false; errorTint.isHidden = false
    errorRow.alignment = .top
    errorLabel.numberOfLines = 0
    errorCard.layer.cornerRadius = Self.cardRadius
    errorInsets[0].constant = 14; errorInsets[1].constant = -(Self.errorTuck + 12); errorInsets[2].constant = 18; errorInsets[3].constant = -14
    cardClip.layer.cornerRadius = currentCardRadius
  }

  /// What the slim bar shows differently: icons only, no fills except on the microphone and an active ear, and the error bubble's own colours.
  private func renderSlim(_ new: CallState) {
    guard slim else { return }
    let failing = new.phase == "error"
    var listen = listenButton.configuration ?? .tinted()
    // The ear stays an ear while it is on (filled purple); tapping it again sends, exactly like the card's Send button.
    if !new.listenPending && !new.listenSending { listen.image = UIImage(systemName: "ear") }
    if !new.listenOnly { listen.baseBackgroundColor = .clear }
    listenButton.configuration = listen
    attachButton.configuration?.baseBackgroundColor = .clear
    if failing && !new.muted {
      var mute = muteButton.configuration ?? .tinted()
      mute.baseForegroundColor = .systemRed
      mute.baseBackgroundColor = UIColor.systemRed.withAlphaComponent(0.2)
      muteButton.configuration = mute
    }
    errorBadge.isHidden = !failing
    slimState.accessibilityLabel = new.statusText
    slimState.isAccessibilityElement = interruptButton.isHidden
    for b in [muteButton, listenButton, attachButton, endButton] as [UIButton] {
      b.configuration?.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 18, weight: .semibold)
    }
    var model = modelButton.configuration ?? .plain()
    model.title = nil
    model.image = UIImage(systemName: "gauge.with.dots.needle.50percent") ?? UIImage(systemName: "speedometer")
    model.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 19, weight: .semibold)
    model.baseForegroundColor = .label
    model.imagePadding = 0; model.contentInsets = .zero
    model.background.cornerRadius = Self.debugButtonSize / 2
    model.background.backgroundColor = UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.04) : UIColor(white: 0, alpha: 0.03) }
    modelButton.configuration = model
    speakButton.isHidden = !new.speakable
    optionsButton.isHidden = modelButton.isHidden && speakButton.isHidden && standbyButton.isHidden && debugButton.isHidden
    if optionsOpen && (optionsButton.isHidden || !new.active) { setOptionsOpen(false, animated: false) }
    rootInsets[2].constant = new.attachments.isEmpty ? 0 : 10
    let hasError = new.error?.isEmpty == false
    retryButton.isHidden = !new.canRetry
    fade { self.errorTail.alpha = hasError && !self.optionsOpen ? 1 : 0 }
  }

  /// Switches between the tall card and the compact one-row bar. Idempotent; the same control instances move, so state (mute, speak, listen, model, attachments, timer) is untouched.
  func setCompact(_ on: Bool) {
    guard on != compact, !(on && slim) else { return }
    compact = on
    let animate = window != nil && !isHidden && alpha > 0.01 && !Motion.reduced && UIView.areAnimationsEnabled
    UIView.performWithoutAnimation { self.rebuildForMode() }
    apply(state)   // re-derives the mode-specific caption text and alphas from the unchanged state
    onHeightChange?()
    if animate {
      setNeedsLayout()
      UIView.animate(withDuration: 0.25, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState]) { self.superview?.layoutIfNeeded(); self.layoutIfNeeded() }
    } else { setNeedsLayout() }
  }

  private func rebuildForMode() {
    let tall: [UIView?] = [statusRow, statusLabel, listenLabel, modelRow, buttons]
    for case let v? in tall { root.removeArrangedSubview(v) }
    root.removeArrangedSubview(compactRow)
    if slimRow.superview != nil { leaveSlim(); restoreCardOnlyStyles() }
    if slim {
      for v in [statusRow, statusLabel, listenLabel, leftChip, rightChip, modelGroup, buttons] as [UIView] { v.removeFromSuperview() }
      modelRow?.removeFromSuperview()
      NSLayoutConstraint.deactivate(compactExtra + compactCaptionConstraints)
      compactCaptionConstraints.removeAll()
      compactRow.removeFromSuperview()
      enterSlim()
    } else if compact {
      NSLayoutConstraint.deactivate(tallStatus + tallModel)
      for v in [statusRow, statusLabel, listenLabel, leftChip, ribbon, rightChip, interruptButton, modelGroup, buttons] as [UIView] { v.removeFromSuperview() }
      modelRow?.removeFromSuperview()
      compactRow.removeFromSuperview()
      for v in statusGroup.arrangedSubviews { statusGroup.removeArrangedSubview(v); v.removeFromSuperview() }
      captionHost.addSubview(statusLabel); captionHost.addSubview(listenLabel)
      for l in [statusLabel, listenLabel] { l.textAlignment = .left }
      statusLabel.numberOfLines = 1
      statusHost.addSubview(interruptButton)
      for v in [leftChip, ribbon, captionHost, rightChip] as [UIView] { statusGroup.addArrangedSubview(v) }
      compactRow.addArrangedSubview(statusHost)
      compactRow.addArrangedSubview(modelGroup)
      compactRow.addArrangedSubview(buttons)
      root.addArrangedSubview(compactRow)
      ribbon.setHeight(28)
      ribbon.edgeInset = 10
      rightChip.widthConstraint.constant = 56
      for c in circleSizes { c.constant = Self.compactControlSize }
      endWidth.constant = 72; endHeight.constant = Self.compactControlSize
      buttons.distribution = .fill; buttons.spacing = 8
      cardMaxWidth.constant = Self.compactMaxWidth
      rootInsets[0].constant = 14; rootInsets[1].constant = -14; rootInsets[2].constant = 8; rootInsets[3].constant = -8
      compactCaptionConstraints = [
        statusLabel.leadingAnchor.constraint(equalTo: captionHost.leadingAnchor), statusLabel.trailingAnchor.constraint(equalTo: captionHost.trailingAnchor),
        statusLabel.centerYAnchor.constraint(equalTo: captionHost.centerYAnchor),
        listenLabel.leadingAnchor.constraint(equalTo: captionHost.leadingAnchor), listenLabel.trailingAnchor.constraint(equalTo: captionHost.trailingAnchor),
        listenLabel.centerYAnchor.constraint(equalTo: captionHost.centerYAnchor),
        interruptButton.leadingAnchor.constraint(equalTo: statusHost.leadingAnchor), interruptButton.trailingAnchor.constraint(equalTo: statusHost.trailingAnchor),
        interruptButton.topAnchor.constraint(equalTo: statusHost.topAnchor), interruptButton.bottomAnchor.constraint(equalTo: statusHost.bottomAnchor),
      ]
      NSLayoutConstraint.activate(compactExtra + compactCaptionConstraints)
    } else {
      NSLayoutConstraint.deactivate(compactExtra + compactCaptionConstraints)
      compactCaptionConstraints.removeAll()
      for v in [statusLabel, listenLabel, leftChip, ribbon, rightChip, interruptButton, modelGroup, buttons] as [UIView] { v.removeFromSuperview() }
      for v in statusGroup.arrangedSubviews { statusGroup.removeArrangedSubview(v) }
      compactRow.removeFromSuperview()
      for l in [statusLabel, listenLabel] { l.textAlignment = .center }
      // The tall card lets a long status ("Standby · say “Hey Freddy”" at large type) wrap to a second line instead of truncating; it grows upward, the control row stays put.
      statusLabel.numberOfLines = 2
      for v in [ribbon, leftChip, rightChip, interruptButton] as [UIView] { statusRow.addSubview(v) }
      modelRow?.addSubview(modelGroup)
      NSLayoutConstraint.activate(tallStatus + tallModel)
      let order: [UIView?] = [statusRow, statusLabel, listenLabel, modelRow, buttons]
      for case let v? in order { root.addArrangedSubview(v) }
      ribbon.setHeight(40)
      ribbon.edgeInset = CallChip.width - 16
      rightChip.widthConstraint.constant = CallChip.width
      for c in circleSizes { c.constant = Self.buttonSize }
      endWidth.constant = 96; endHeight.constant = Self.buttonSize
      buttons.distribution = .equalSpacing; buttons.spacing = 0
      cardMaxWidth.constant = 560
      rootInsets[0].constant = 18; rootInsets[1].constant = -18; rootInsets[2].constant = 14; rootInsets[3].constant = -16
    }
    root.setCustomSpacing(Self.attachRowSpacing, after: attachScroll)
    root.setCustomSpacing(2, after: statusRow)
    root.setCustomSpacing(2, after: statusLabel)
    root.setCustomSpacing(2, after: listenLabel)
    if let modelRow { root.setCustomSpacing(4, after: modelRow) }
  }
  private var compactCaptionConstraints: [NSLayoutConstraint] = []

  /// Undoes the slim bar's icon-only styling before the controls go back to the card.
  private func restoreCardOnlyStyles() {
    speakButton.isHidden = false
    retryButton.isHidden = false
    attachButton.configuration?.baseBackgroundColor = Self.circleFill
    for b in [attachButton, endButton] { b.configuration?.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 21, weight: .semibold) }
    modelButton.configuration = modelConfiguration()
  }

  private func configure(_ b: UIButton, id: String, label: String, action: String?) {
    var c = UIButton.Configuration.tinted()
    c.cornerStyle = .capsule
    c.baseForegroundColor = .label
    c.baseBackgroundColor = Self.circleFill
    Self.compact(&c)
    c.background.backgroundColorTransformer = nil
    b.configuration = c
    b.accessibilityIdentifier = id
    b.accessibilityLabel = label
    b.toolTip = label
    if let action = action { b.addAction(UIAction { [weak self] _ in self?.onAction?(action) }, for: .touchUpInside) }
  }

  private func modelConfiguration() -> UIButton.Configuration {
    var model = UIButton.Configuration.plain()
    model.baseForegroundColor = .secondaryLabel
    model.image = UIImage(systemName: "chevron.down")
    model.imagePlacement = .trailing
    model.imagePadding = 5
    model.contentInsets = NSDirectionalEdgeInsets(top: 5, leading: 12, bottom: 5, trailing: 10)
    model.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 10, weight: .bold)
    model.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = UIFont.systemFont(ofSize: 13, weight: .medium); return a }
    model.background.backgroundColor = UIColor.label.withAlphaComponent(0.07)
    model.background.cornerRadius = 15
    // One line that truncates in the middle (keeps both the model name and its effort suffix); the button takes whatever width the row leaves.
    model.titleLineBreakMode = .byTruncatingMiddle
    return model
  }

  /// Icon-only buttons: no title, a 20pt icon and a 44pt+ tap target; the accessibility label and tooltip carry the meaning.
  private static func compact(_ c: inout UIButton.Configuration) {
    c.contentInsets = NSDirectionalEdgeInsets(top: 8, leading: 8, bottom: 8, trailing: 8)
    c.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 21, weight: .semibold)
  }

  /// The tall card's button row: with Standby shown the 4 circles + End (~312 pt) no longer fit a 320 pt screen, so the circles (never below 44 pt) and the End pill shrink to keep at least `minGap` between controls.
  private func fitButtonRow() {
    guard !compact, !slim, !circleSizes.isEmpty, bounds.width > 0 else { return }
    let n = CGFloat([muteButton, speakButton, listenButton, standbyButton].filter { !$0.isHidden }.count)
    let avail = min(bounds.width - 2 * Self.cardMargin, 560) - 36
    let minGap: CGFloat = 6
    var size = Self.buttonSize, end: CGFloat = 96
    if n * size + end + n * minGap > avail {
      end = 72
      size = max(44, floor((avail - end - n * minGap) / n))
      end = max(52, min(end, avail - n * size - n * minGap))
    }
    guard circleSizes.first?.constant != size || endWidth.constant != end else { return }
    for c in circleSizes { c.constant = size }
    endWidth.constant = end; endHeight.constant = size
  }

  override func layoutSubviews() {
    fitButtonRow()
    super.layoutSubviews()
    card.layer.shadowPath = UIBezierPath(roundedRect: card.bounds, cornerRadius: currentCardRadius).cgPath
    if slim { optionsCard.layer.shadowPath = UIBezierPath(roundedRect: optionsCard.bounds, cornerRadius: 28).cgPath }
    // Diagnosis: where the model chip and its title actually land (logged only when it changes).
    if !modelButton.isHidden, modelButton.window != nil {
      let t = modelButton.titleLabel
      let line = "call.model_chip layout button=\(NSCoder.string(for: modelButton.frame)) title=\(t.map { NSCoder.string(for: $0.frame) } ?? "nil") text=\(t?.text.map { "\"\($0)\"" } ?? "nil") group=\(NSCoder.string(for: modelGroup.frame)) row=\(modelRow.map { NSCoder.string(for: $0.frame) } ?? "nil") compact=\(compact)"
      if line != lastModelChipLog { lastModelChipLog = line; NavLog.note(line) }
    }
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { stopTimer() } else if state.active { startTimer() }
    applyDebug(state)
  }

  /// Alpha changes animate over 0.15s (instant while off screen); layout is never touched.
  private func fade(_ changes: @escaping () -> Void) {
    if window == nil { changes() } else { UIView.animate(withDuration: 0.15, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction], animations: changes) }
  }

  func apply(_ new: CallState, localControl: Bool = false) {
    let direct = state.muted != new.muted || state.unmuting != new.unmuting ||
      state.listenOnly != new.listenOnly || state.listenPending != new.listenPending || state.listenSending != new.listenSending
    state = new
    if direct {
      // Do not leave a fading "mic is off" caption or slashed mic over live input.
      UIView.performWithoutAnimation {
        self.listenLabel.layer.removeAllAnimations()
        self.statusLabel.layer.removeAllAnimations()
        self.whoLabel.layer.removeAllAnimations()
        self.render(new, direct: true, localControl: localControl)
        self.muteButton.layoutIfNeeded()
        self.muteButton.imageView?.layer.removeAllAnimations()
      }
    } else {
      render(new, direct: false, localControl: localControl)
    }
  }

  private func applyModel(_ new: CallState) {
    let modelHidden = new.modelLabel == nil && !new.debugAvailable && !new.attachAvailable
    modelRow?.isHidden = modelHidden
    modelGroup.isHidden = modelHidden
    applyAttach(new)
    // The slim bar shows no words, so the "this one" label is not shown on it.
    focusChip.apply(label: slim ? nil : new.focusLabel, state: new.focusState, locked: new.focusLocked)
    modelButton.isHidden = new.modelLabel == nil
    if !slim { modelButton.configuration?.title = new.modelLabel }
    modelButton.accessibilityValue = new.modelLabel
    NavLog.note("call.model_chip apply label=\(new.modelLabel.map { "\"\($0)\" len=\($0.count)" } ?? "nil") hidden=\(modelButton.isHidden) compact=\(compact) configTitle=\(modelButton.configuration?.title.map { "\"\($0)\"" } ?? "nil")")
    applyDebug(new)
  }

  private func render(_ new: CallState, direct: Bool, localControl: Bool) {
    if !localControl { applyModel(new) }
    let failing = new.phase == "error" || new.error != nil
    let speaking = new.phase == "speaking"
    interruptButton.isHidden = !speaking
    ribbon.style = new.ribbonStyle
    ribbon.visibilityChanged()
    let text = new.statusText
    if statusLabel.text != text {
      if direct || window == nil || Motion.reduced { statusLabel.text = text }
      else { UIView.transition(with: statusLabel, duration: 0.15, options: [.transitionCrossDissolve, .allowUserInteraction]) { self.statusLabel.text = text } }
      if window != nil && !isHidden && UIAccessibility.isVoiceOverRunning && (new.phase == "working" || new.phase == "responding") {
        UIAccessibility.post(notification: .announcement, argument: text)
      }
    }
    let who = new.whoText.uppercased()
    if whoLabel.text != who {
      if direct || window == nil || Motion.reduced { whoLabel.text = who }
      else { UIView.transition(with: whoLabel, duration: 0.15, options: [.transitionCrossDissolve, .allowUserInteraction]) { self.whoLabel.text = who } }
    }
    updateChipColors()
    ribbon.setNeedsDisplay()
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
    // While it is on, this same control is the Send action; while the last words are still landing it is a disabled "Sending…".
    listen.image = UIImage(systemName: new.listenSending ? "ellipsis" : (new.listenOnly ? "paperplane.fill" : "ear"))
    listen.baseForegroundColor = new.listenOnly ? .white : .label
    listen.baseBackgroundColor = new.listenOnly ? .systemPurple : Self.circleFill
    if new.listenPending { listen.image = UIImage(systemName: "ellipsis") }
    listenButton.configuration = listen
    listenButton.isEnabled = !new.listenSending && !new.listenPending
    let listenText = new.listenPending ? "Updating…" : new.listenSending ? "Sending…" : (new.listenOnly ? "Send" : "Just listen")
    listenButton.accessibilityLabel = listenText
    listenButton.toolTip = new.listenOnly ? listenText : "Just listen — talk as long as you want, press again to send"
    listenButton.accessibilityValue = new.listenOnly ? "On" : "Off"
    listenButton.accessibilityTraits = !listenButton.isEnabled ? [.button, .notEnabled] : (new.listenOnly ? [.button, .selected] : .button)
    // Standby Mode: filled while on; absent state (`standby == nil`) means this call has no Standby Mode, so the button is not shown.
    let standbyOn = new.standby == true
    standbyButton.isHidden = new.standby == nil
    var standby: UIButton.Configuration = standbyOn ? .filled() : .tinted()
    standby.cornerStyle = .capsule
    Self.compact(&standby)
    standby.image = UIImage(systemName: standbyOn ? "moon.zzz.fill" : "moon.zzz")
    standby.baseForegroundColor = standbyOn ? .white : .label
    standby.baseBackgroundColor = standbyOn ? .systemIndigo : Self.circleFill
    standbyButton.configuration = standby
    standbyButton.accessibilityLabel = "Standby mode"
    standbyButton.toolTip = standbyOn ? "Standby mode is on — say “Hey Freddy” to talk" : "Standby mode — audio stays on this phone until you say “Hey Freddy”"
    standbyButton.accessibilityValue = standbyOn ? "On" : "Off"
    standbyButton.accessibilityTraits = standbyOn ? [.button, .selected] : .button
    // Reserved single-line slot: text is only swapped while muted / Just listen is on, and fades out with its last value.
    listenLabel.accessibilityLabel = nil
    if speaking {
      listenLabel.lineBreakMode = .byTruncatingTail
      // With voice barge-in armed, talking interrupts too: the caption must not claim that tapping is required (the tap control stays).
      listenLabel.text = new.voiceInterrupt ? "Speaking" : "Tap to interrupt"
    } else if new.muted {
      listenLabel.lineBreakMode = .byTruncatingTail
      let full = "Your mic is off. Master Chief can't hear you"
      // The compact bar's caption slot is narrow: the short form shows, the full sentence stays the spoken label.
      listenLabel.text = compact ? "Mic is off" : full
      listenLabel.accessibilityLabel = full
    } else if new.listenOnly {
      listenLabel.lineBreakMode = .byTruncatingHead
      let preview = new.listenPreview ?? ""
      listenLabel.text = "\(new.listenWords) \(new.listenWords == 1 ? "word" : "words")" + (preview.isEmpty ? "" : " · \(preview)")
    }
    captionShown = speaking || new.muted || new.listenOnly
    if direct && !captionShown { listenLabel.text = nil }
    refreshCaptionAlpha()
    var mute: UIButton.Configuration = new.muted ? .filled() : .tinted()
    mute.cornerStyle = .capsule
    Self.compact(&mute)
    mute.image = UIImage(systemName: new.muted ? "mic.slash.fill" : "mic.fill")
    mute.baseForegroundColor = new.muted ? .systemRed : .label
    mute.baseBackgroundColor = new.muted ? .white : Self.circleFill
    if new.unmuting { mute.image = UIImage(systemName: "ellipsis") }
    muteButton.configuration = mute
    renderSlim(new)
    muteButton.ringed = new.muted
    muteButton.accessibilityLabel = new.unmuting ? "Cancel unmute" : new.muted ? "Unmute" : "Mute"
    muteButton.toolTip = muteButton.accessibilityLabel
    muteButton.accessibilityTraits = new.muted ? [.button, .selected] : .button
    refreshTime()
    if new.active { startTimer() } else { stopTimer() }
    #if targetEnvironment(simulator)
    if ControlProbe.enabled && new.active {
      let p = ControlProbe.shared
      p.applied("\(new.muted) \(new.listenOnly) \(new.unmuting) \(new.listenPending)")
      if !p.running && new.inline {
        p.running = true
        for i in 0..<16 {
          DispatchQueue.main.asyncAfter(deadline:.now()+2+Double(i)*0.76) {
            p.note("tap \(i)")
            (i%4 < 2 ? self.muteButton : self.listenButton).sendActions(for:.touchUpInside)
            p.note("returned")
            DispatchQueue.main.async { p.note("main") }
          }
        }
      }
    }
    #endif
  }

  private func applyAttach(_ new: CallState) {
    attachButton.isHidden = !new.attachAvailable
    let count = new.attachments.count
    let text = count > 0 ? "Add attachment, \(count) attached" : "Add attachment"
    attachButton.accessibilityLabel = text
    attachButton.toolTip = text
    // Chips: diffed by path so unchanged chips (and their thumbnails) are never rebuilt.
    let keep = Set(new.attachments.map(\.path))
    for (path, chip) in chips where !keep.contains(path) { chip.removeFromSuperview(); chips[path] = nil }
    for (index, item) in new.attachments.enumerated() {
      let chip: AttachmentChip
      if let existing = chips[item.path] { chip = existing } else {
        let path = item.path
        chip = AttachmentChip(file: item.file) { [weak self] in self?.onAttachmentAction?("remove", path) }
        chip.onRetry = { [weak self] in self?.onAttachmentAction?("retry", path) }
        chips[path] = chip
      }
      if index < attachStack.arrangedSubviews.count, attachStack.arrangedSubviews[index] === chip {} else {
        attachStack.removeArrangedSubview(chip)
        attachStack.insertArrangedSubview(chip, at: min(index, attachStack.arrangedSubviews.count))
      }
      chip.setUpload(state: item.state, progress: item.progress)
    }
    attachScroll.isHidden = new.attachments.isEmpty
    attachScroll.isAccessibilityElement = false
    let key = "\(!attachScroll.isHidden)|\(slim || (modelRow?.isHidden ?? true))|\(compact)|\(slim)|\(!focusChip.isHidden)"
    if key != lastHeightKey {
      let first = lastHeightKey.isEmpty
      lastHeightKey = key
      if !first { setNeedsLayout(); onHeightChange?() }
    }
  }

  private func presentOnTop(_ controller: UIViewController) {
    let root = window?.rootViewController
    guard let top = presenterProvider?() ?? TopPresenter.topMost(from: root) else { NavLog.diag("call.attach.present.failed no presenter for \(type(of: controller))"); return }
    top.present(controller, animated: true)
  }

  private func showAlert(title: String, message: String) {
    let alert = UIAlertController(title: title, message: message, preferredStyle: .alert)
    alert.addAction(UIAlertAction(title: "OK", style: .default))
    presentOnTop(alert)
  }

  /// Screens picked files against the shared limits (counting what is already attached); refused files are discarded and explained in one alert.
  private func picked(_ files: [AttachedFile]) {
    let screened = AttachmentLimits.screen(files, existing: state.attachments.map(\.file))
    if !screened.accepted.isEmpty { onFilesPicked?(screened.accepted) }
    if !screened.problems.isEmpty { showAlert(title: "Some files weren’t attached", message: screened.problems.joined(separator: "\n")) }
  }

  /// Debug recording button: outline ring when off, filled red record dot with a red wash when on (shape and fill differ, not just colour), a slow pulse unless Reduce Motion.
  private func applyDebug(_ new: CallState) {
    debugButton.isHidden = !new.debugAvailable
    var c = debugButton.configuration ?? .tinted()
    // Off: a ring with a centre dot (outline). On: a solid red disc. The shapes differ, so the state never relies on colour alone.
    c.image = UIImage(systemName: new.debug ? "circle.fill" : "record.circle")
    c.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: new.debug ? 15 : 19, weight: .semibold)
    c.baseForegroundColor = new.debug ? .systemRed : .label
    c.baseBackgroundColor = new.debug ? UIColor.systemRed.withAlphaComponent(0.2) : Self.circleFill
    debugButton.configuration = c
    let text = new.debug ? "Debug recording, on" : "Debug recording, off"
    debugButton.accessibilityLabel = text
    debugButton.toolTip = text
    debugButton.accessibilityValue = nil
    debugButton.accessibilityTraits = new.debug ? [.button, .selected] : .button
    debugButton.layer.removeAnimation(forKey: "pulse")
    debugButton.alpha = 1
    if new.debug && !Motion.reduced && window != nil {
      let pulse = CABasicAnimation(keyPath: "opacity")
      pulse.fromValue = 1; pulse.toValue = 0.7; pulse.duration = 1.1; pulse.autoreverses = true; pulse.repeatCount = .infinity
      debugButton.layer.add(pulse, forKey: "pulse")
    }
  }

  /// The view is transparent around the card (the page scrolls behind it and stays touchable); only the card and the attached error tab take touches.
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    card.frame.contains(point) || (optionsOpen && optionsCard.frame.contains(point)) || (errorCard.alpha > 0 && errorCard.frame.contains(point))
  }
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    if slim {
      // Every button on the bar takes touches over the bar's full height.
      let p = convert(point, to: slimRow)
      if slimRow.bounds.contains(p) {
        for b in [muteButton, listenButton, attachButton, optionsButton, endButton] where !b.isHidden && b.isEnabled {
          let f = b.convert(b.bounds, to: slimRow)
          if p.x >= f.minX && p.x < f.maxX { return b }
        }
      }
      return super.hitTest(point, with: event)
    }
    // A 44pt-tall tap area for the slim model pill.
    if !attachButton.isHidden, !modelGroup.isHidden, modelGroup.window != nil {
      let f = attachButton.convert(attachButton.bounds, to: self)
      if f.contains(point) { return attachButton }
    }
    if !debugButton.isHidden, !modelGroup.isHidden, modelGroup.window != nil {
      let f = debugButton.convert(debugButton.bounds, to: self)
      if f.contains(point) { return debugButton }
    }
    if !modelButton.isHidden, !modelGroup.isHidden, modelGroup.window != nil, modelButton.isEnabled {
      let f = modelButton.convert(modelButton.bounds, to: self).insetBy(dx: -8, dy: -7)
      if f.contains(point) { return modelButton }
    }
    return super.hitTest(point, with: event)
  }

  /// Called by the native call meter (main thread, ~25 Hz). `level` is the recorder's 0...1 input level.
  func setLevel(_ level: CGFloat) { ribbon.push(level) }

  private func updateChipColors() {
    let dot = ribbon.accent
    chipDot.backgroundColor = dot
    chipDot.layer.shadowColor = dot.cgColor
    chipDot.layer.shadowOffset = .zero; chipDot.layer.shadowRadius = 4; chipDot.layer.shadowOpacity = 0.9
    // Halo behind the label in the page colour so the strands never fight the text.
    statusLabel.layer.shadowColor = ComposerView.threadBackground.resolvedColor(with: traitCollection).cgColor
    let dark = traitCollection.userInterfaceStyle == .dark
    let edge = (dark ? UIColor(white: 1, alpha: 0.08) : UIColor(white: 0, alpha: 0.06)).cgColor
    cardClip.layer.borderColor = edge
    cardTint.backgroundColor = ComposerView.threadBackground.withAlphaComponent(dark ? 0.72 : 0.74)
    card.layer.shadowColor = UIColor.black.cgColor
    card.layer.shadowOpacity = dark ? 0.25 : 0.10
    errorCard.layer.borderColor = UIColor.systemRed.withAlphaComponent(dark ? 0.35 : 0.3).cgColor
    if slim {
      let bubble = dark ? UIColor(red: 0.353, green: 0.141, blue: 0.161, alpha: 1) : UIColor(red: 1, green: 0.914, blue: 0.914, alpha: 1)
      errorCard.backgroundColor = bubble; errorTail.backgroundColor = bubble
      optionsCard.layer.borderColor = edge
    }
    errorTint.backgroundColor = UIColor.systemRed.withAlphaComponent(dark ? 0.2 : 0.12)
  }
  override func traitCollectionDidChange(_ previous: UITraitCollection?) { super.traitCollectionDidChange(previous); updateChipColors() }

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
  var showsResponseStatus: Bool { phase == "working" || phase == "responding" || phase == "speaking" }

  /// Standby Mode is on and native is waiting for "Hey Freddy" (the web layer reports phase "standby" only then).
  var standbyWaiting: Bool { standby == true && phase == "standby" }

  var statusText: String {
    // A brief web-layer line ("Didn't catch that…") replaces the standing hint; the plain "Standby" label does not.
    if standbyWaiting, label == nil || label == "Standby" { return "Standby · say “Hey Freddy”" }
    if standby == true, standbyState == "awake", phase == "listening" { return standbyRepeat ? "Say that again" : "Listening…" }
    if let label { return label }
    switch phase {
    case "starting": return "Starting call…"
    case "justListening": return "Just listening"
    case "hearing": return "Hearing you"
    case "working": return "Thinking…"
    case "responding": return "Responding…"
    case "deliveryIssue": return "Delivery issue"
    case "paused": return "Muted"
    case "standby": return "Standby · say “Hey Freddy”"
    default: return phase.capitalized
    }
  }

  /// Ribbon look for this call state. Colour semantics follow the desktop: purple just-listening, amber hearing, blue speaking, green listening.
  var ribbonStyle: CallRibbonView.Style {
    if phase == "error" || phase == "deliveryIssue" || error != nil { return .error }
    if phase == "speaking" { return .speaking }
    if showsResponseStatus { return .working }
    if muted || phase == "paused" { return .muted }
    if listenOnly { return .justListening }
    if standbyWaiting { return .standby }
    return phase == "hearing" ? .hearing : .listening
  }
  /// What the left chip names: who is being heard right now.
  var whoText: String {
    if unmuting { return "Opening…" }
    if phase == "error" { return "No mic" }
    if phase == "speaking" { return "Master Chief" }
    if muted || phase == "paused" { return "Mic off" }
    if phase == "hearing" { return "You" }
    if standbyWaiting { return "Standby" }
    return "Mic on"
  }
}

/// Fixed-width translucent pill used for the symmetric chips on both sides of the ribbon.
final class CallChip: UIView {
  static let width: CGFloat = 84, height: CGFloat = 28
  let content = UIView()
  private(set) var widthConstraint: NSLayoutConstraint!
  override init(frame: CGRect) {
    super.init(frame: frame)
    layer.cornerRadius = Self.height / 2
    layer.borderWidth = 1
    layer.cornerCurve = .continuous
    translatesAutoresizingMaskIntoConstraints = false
    widthConstraint = widthAnchor.constraint(equalToConstant: Self.width)
    NSLayoutConstraint.activate([widthConstraint, heightAnchor.constraint(equalToConstant: Self.height)])
    updateColors()
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
  private func updateColors() {
    let dark = traitCollection.userInterfaceStyle == .dark
    backgroundColor = dark ? UIColor(white: 1, alpha: 0.05) : UIColor(white: 0, alpha: 0.04)
    layer.borderColor = (dark ? UIColor(white: 1, alpha: 0.09) : UIColor(white: 0, alpha: 0.08)).cgColor
  }
  override func traitCollectionDidChange(_ previous: UITraitCollection?) { super.traitCollectionDidChange(previous); updateColors() }
}

/// Mute button: tinted capsule normally; while muted a white capsule with a red slashed mic and a red ring + glow.
final class CallMuteButton: UIButton {
  var ringed = false { didSet { updateRing() } }
  override func layoutSubviews() {
    super.layoutSubviews()
    layer.shadowPath = UIBezierPath(roundedRect: bounds, cornerRadius: bounds.height / 2).cgPath
  }
  private func updateRing() {
    layer.borderWidth = ringed ? 2 : 0
    layer.borderColor = UIColor.systemRed.withAlphaComponent(0.55).cgColor
    layer.cornerRadius = bounds.height / 2
    layer.shadowColor = UIColor.systemRed.cgColor
    layer.shadowOffset = .zero
    layer.shadowRadius = 10
    layer.shadowOpacity = ringed ? 0.4 : 0
  }
}

private extension UIFont {
  func withWeight(_ weight: UIFont.Weight) -> UIFont { UIFont.systemFont(ofSize: pointSize, weight: weight) }
}


/// The "this one" chip: scope glyph + the web-worded label ("Fix login", "No thread in focus", ...). Non-interactive, one line, tail truncation.
/// Thread/project: secondary label colour; none/unavailable: tertiary (muted); locked (the user is speaking): primary label colour.
final class CallFocusChipView: UIView {
  static let height: CGFloat = 22
  let label = UILabel()
  let icon = UIImageView()
  private(set) var isLocked = false
  private(set) var focusState: String?

  override init(frame: CGRect) {
    super.init(frame: frame)
    accessibilityIdentifier = "call-focus"
    isAccessibilityElement = true
    accessibilityTraits = .staticText
    isUserInteractionEnabled = false
    translatesAutoresizingMaskIntoConstraints = false
    icon.contentMode = .scaleAspectFit
    icon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 12, weight: .semibold)
    icon.image = UIImage(systemName: "scope")
    icon.setContentHuggingPriority(.required, for: .horizontal)
    icon.setContentCompressionResistancePriority(.required, for: .horizontal)
    icon.translatesAutoresizingMaskIntoConstraints = false
    icon.accessibilityIdentifier = "call-focus-icon"
    label.font = UIFontMetrics(forTextStyle: .footnote).scaledFont(for: .systemFont(ofSize: 13, weight: .semibold))
    label.adjustsFontForContentSizeCategory = true
    label.lineBreakMode = .byTruncatingTail
    label.numberOfLines = 1
    label.setContentCompressionResistancePriority(UILayoutPriority(1), for: .horizontal)
    label.setContentHuggingPriority(.defaultLow, for: .horizontal)
    label.translatesAutoresizingMaskIntoConstraints = false
    label.accessibilityIdentifier = "call-focus-label"
    addSubview(icon); addSubview(label)
    // Centred as a group; the label truncates before the group can touch the edges.
    let group = UILayoutGuide(); addLayoutGuide(group)
    NSLayoutConstraint.activate([
      group.centerXAnchor.constraint(equalTo: centerXAnchor),
      group.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor), group.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor),
      icon.leadingAnchor.constraint(equalTo: group.leadingAnchor), icon.centerYAnchor.constraint(equalTo: centerYAnchor),
      label.leadingAnchor.constraint(equalTo: icon.trailingAnchor, constant: 5), label.trailingAnchor.constraint(equalTo: group.trailingAnchor),
      label.centerYAnchor.constraint(equalTo: centerYAnchor),
      heightAnchor.constraint(greaterThanOrEqualToConstant: Self.height),
      topAnchor.constraint(lessThanOrEqualTo: label.topAnchor, constant: -2), bottomAnchor.constraint(greaterThanOrEqualTo: label.bottomAnchor, constant: 2),
    ])
    isHidden = true
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  func apply(label text: String?, state: String?, locked: Bool) {
    guard let text, !text.isEmpty else { isHidden = true; label.text = nil; focusState = nil; isLocked = false; accessibilityLabel = nil; return }
    isHidden = false
    label.text = text
    focusState = state
    isLocked = locked
    let muted = state == "none" || state == "unavailable"
    let color: UIColor = locked ? .label : (muted ? .tertiaryLabel : .secondaryLabel)
    label.textColor = color
    icon.tintColor = color
    accessibilityLabel = state == "thread" ? "Master Chief will treat \(text) as this one" : text
    accessibilityValue = locked ? "Locked while you speak" : nil
  }
}

#if targetEnvironment(simulator)
final class ControlProbe: NSObject, CallCapturing {
  static let enabled = ProcessInfo.processInfo.environment["FDPROBE"] == "1"
  static let shared = ControlProbe()
  static var started = false
  var running = false, isRecording = false
  var onTick: ((TimeInterval) -> Void)?, onLimit: (() -> Void)?, onTrouble: ((String) -> Void)?
  var level: CGFloat = 0
  func start(meterInterval: TimeInterval) throws { isRecording = true; note("open") }
  func stop() -> (url:URL,durationMs:Int)? { cancel(); return nil }
  func cancel() { isRecording = false; note("closed") }
  var last = ""
  func note(_ s:String) { print("FDCTRL \(Date().timeIntervalSince1970*1000) \(s)"); fflush(stdout) }
  func applied(_ s:String) {
    if last == s { return }
    last = s
    note("apply "+s)
    let link = CADisplayLink(target:self, selector:#selector(frame(_:)))
    link.add(to:.main, forMode:.common)
  }
  @objc func frame(_ link:CADisplayLink) { note("frame"); link.invalidate() }
}
#endif
