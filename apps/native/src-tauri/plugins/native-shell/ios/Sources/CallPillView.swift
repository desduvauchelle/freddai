import UIKit

/// The in-call pill, floating above the bottom of the shell while a call is active and the in-place call card (`CallControlsView`) is NOT on screen
/// (Overview and other non-thread screens). In a thread the card is the only call UI and the bar is hidden.
/// A 36pt capsule, horizontally centred: the `CallIndicatorView` (ribbon, timer, red hang-up). Tapping the body sends "openCall", hang-up sends "hangup".
/// There is no idle state: the starting control is the header phone button, and the bar is hidden when no call is active.
final class CallPillView: UIView {
  static let height: CGFloat = 36
  /// Receives "openCall" and "hangup".
  var onAction: ((String) -> Void)?
  let indicator = CallIndicatorView()
  private let material = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterial))
  private(set) var state = CallState.none
  /// True while the contents are hidden for a frozen snapshot (the live pill must not appear twice, nor a stale timer next to the live one).
  private(set) var contentSuppressed = false
  /// The pill's drop shadow (a non-clipping sibling); it follows the pill's alpha so a hidden / suppressed / fading pill never leaves a shadow behind.
  fileprivate weak var shadowView: UIView?
  override var alpha: CGFloat { didSet { shadowView?.alpha = alpha; indicator.visibilityChanged() } }
  override var isHidden: Bool { didSet { indicator.visibilityChanged() } }

  override init(frame: CGRect) {
    super.init(frame: frame)
    layer.cornerRadius = Self.height / 2
    layer.cornerCurve = .continuous
    layer.borderWidth = 0.5
    layer.borderColor = UIColor.separator.cgColor
    clipsToBounds = true
    isAccessibilityElement = false

    material.translatesAutoresizingMaskIntoConstraints = false
    material.isUserInteractionEnabled = false
    addSubview(material)

    indicator.translatesAutoresizingMaskIntoConstraints = false
    indicator.onOpen = { [weak self] in self?.onAction?("openCall") }
    indicator.onHangup = { [weak self] in self?.onAction?("hangup") }
    addSubview(indicator)

    NSLayoutConstraint.activate([
      heightAnchor.constraint(equalToConstant: Self.height),
      material.leadingAnchor.constraint(equalTo: leadingAnchor), material.trailingAnchor.constraint(equalTo: trailingAnchor),
      material.topAnchor.constraint(equalTo: topAnchor), material.bottomAnchor.constraint(equalTo: bottomAnchor),
      indicator.trailingAnchor.constraint(equalTo: trailingAnchor), indicator.topAnchor.constraint(equalTo: topAnchor), indicator.bottomAnchor.constraint(equalTo: bottomAnchor),
      widthAnchor.constraint(equalTo: indicator.widthAnchor, constant: 14),
    ])
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func traitCollectionDidChange(_ previous: UITraitCollection?) {
    super.traitCollectionDidChange(previous)
    layer.borderColor = UIColor.separator.cgColor
  }

  /// The pill is 36pt tall; the hang-up control inside it gets a 44x44pt hit area without changing how anything looks.
  /// The pill itself claims the extra 4pt above and below, and `hitTest` hands those touches to the control.
  static let minTouchTarget: CGFloat = 44
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    let outset = (Self.minTouchTarget - Self.height) / 2
    return bounds.insetBy(dx: -outset, dy: -outset).contains(point)
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard isUserInteractionEnabled, !isHidden, alpha > 0.01, self.point(inside: point, with: event) else { return nil }
    let control = indicator.hangupButton
    if state.active, control.isUserInteractionEnabled {
      let visible = control.convert(control.bounds, to: self)
      let dx = max(0, (Self.minTouchTarget - visible.width) / 2), dy = max(0, (Self.minTouchTarget - visible.height) / 2)
      if visible.insetBy(dx: -dx, dy: -dy).contains(point) { return control }
    }
    return super.hitTest(point, with: event)
  }

  /// Native call meter level (same feed as the in-place controls).
  func setLevel(_ level: CGFloat) { indicator.setLevel(level) }

  /// Keeps the last active state on screen while the bar fades out after hang-up (an inactive state is not pushed into the indicator).
  func apply(_ new: CallState) {
    state = new
    if new.active { indicator.apply(new) }
    indicator.visibilityChanged()
  }

  /// Hides the pill (and its shadow) while a frozen snapshot is taken.
  func setContentSuppressed(_ suppressed: Bool) {
    contentSuppressed = suppressed
    alpha = suppressed ? 0 : 1
  }
}

/// Soft drop shadow for the floating pill. The pill itself clips its contents, so the shadow lives on this non-clipping sibling that is pinned to the pill's
/// frame. Its `shadowPath` is the exact capsule, and a mask cuts the capsule out again so the shadow never darkens the pill's translucent material.
private final class PillShadowView: UIView {
  private let cutout = CAShapeLayer()
  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    isAccessibilityElement = false
    backgroundColor = .clear
    layer.shadowColor = UIColor.black.cgColor
    layer.shadowOpacity = 0.12
    layer.shadowRadius = 10
    layer.shadowOffset = CGSize(width: 0, height: 3)
    cutout.fillRule = .evenOdd
    layer.mask = cutout
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
  override func layoutSubviews() {
    super.layoutSubviews()
    let capsule = UIBezierPath(roundedRect: bounds, cornerRadius: bounds.height / 2)
    layer.shadowPath = capsule.cgPath
    let outer = UIBezierPath(rect: bounds.insetBy(dx: -60, dy: -60))
    outer.append(capsule)
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    cutout.frame = bounds
    cutout.path = outer.cgPath
    CATransaction.commit()
  }
}

/// The floating bottom layer of the shell while a call is active and the in-place call card (`CallControlsView`) is NOT on screen.
/// It is a full-size, clear, non-opaque overlay that reserves NO layout space: dashboard, web view, composer and call card lay out exactly as if it did not exist,
/// and the pill floats over the content (blur material, border and a soft shadow keep it legible). `hitTest` passes every touch outside the pill (and its 44pt
/// hit area) through to the content underneath. Showing or hiding it is only an alpha fade; no other view moves.
/// Vertical position: the pill's bottom edge is `restingBottomOffset(safeBottom:)` above the view's bottom edge, or, while the message composer is visible
/// (`setFloatsAboveComposer`), `composerGap` above the composer's top edge so it never covers the composer.
final class CallPillBar: UIView {
  /// Tuning: the pill never sits closer than this to the bottom edge, and sits `safeAreaLift` below the bottom safe-area edge (still clear of the home indicator).
  static let minBottomOffset: CGFloat = 10
  static let safeAreaLift: CGFloat = 12
  /// Gap between the pill's bottom edge and the composer's top edge when it floats over the message list.
  static let composerGap: CGFloat = 8
  /// Distance from the view's bottom edge to the pill's bottom edge: `max(10, safeBottom - 12)`.
  static func restingBottomOffset(safeBottom: CGFloat) -> CGFloat { max(minBottomOffset, safeBottom - safeAreaLift) }

  let pill = CallPillView()
  private let shadow = PillShadowView()
  private var restingBottom: NSLayoutConstraint!
  private var composerBottom: NSLayoutConstraint?
  private(set) var floatsAboveComposer = false
  /// The pill's ribbon only animates while this bar (and the pill) are visible; forward changes so its display link wakes / sleeps.
  override var isHidden: Bool { didSet { pill.indicator.visibilityChanged() } }
  override var alpha: CGFloat { didSet { pill.indicator.visibilityChanged() } }

  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = .clear
    isOpaque = false
    accessibilityIdentifier = "call-pill-bar"
    shadow.translatesAutoresizingMaskIntoConstraints = false
    pill.translatesAutoresizingMaskIntoConstraints = false
    pill.shadowView = shadow
    addSubview(shadow)
    addSubview(pill)
    restingBottom = pill.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -Self.restingBottomOffset(safeBottom: 0))
    NSLayoutConstraint.activate([
      restingBottom,
      pill.centerXAnchor.constraint(equalTo: centerXAnchor),
      pill.leadingAnchor.constraint(greaterThanOrEqualTo: leadingAnchor, constant: 8),
      pill.trailingAnchor.constraint(lessThanOrEqualTo: trailingAnchor, constant: -8),
      shadow.leadingAnchor.constraint(equalTo: pill.leadingAnchor), shadow.trailingAnchor.constraint(equalTo: pill.trailingAnchor),
      shadow.topAnchor.constraint(equalTo: pill.topAnchor), shadow.bottomAnchor.constraint(equalTo: pill.bottomAnchor),
    ])
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  /// The composer the pill must stay above while it is visible (a sibling in the same view). Call once, after both are in the hierarchy.
  func attach(composer: UIView) {
    composerBottom?.isActive = false
    composerBottom = pill.bottomAnchor.constraint(equalTo: composer.topAnchor, constant: -Self.composerGap)
    composerBottom?.isActive = floatsAboveComposer
    restingBottom.isActive = !floatsAboveComposer
  }

  /// Composer visible: bottom edge `composerGap` above its top edge. Otherwise: the resting offset from the view's bottom. Layout is the caller's to flush.
  func setFloatsAboveComposer(_ floats: Bool) {
    guard floats != floatsAboveComposer else { return }
    floatsAboveComposer = floats
    if floats { restingBottom.isActive = false; composerBottom?.isActive = true } else { composerBottom?.isActive = false; restingBottom.isActive = true }
  }

  override func safeAreaInsetsDidChange() {
    super.safeAreaInsetsDidChange()
    restingBottom.constant = -Self.restingBottomOffset(safeBottom: safeAreaInsets.bottom)
  }

  /// Only the pill (with its own 44pt hit area) takes touches; everything else falls through to the content underneath.
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard isUserInteractionEnabled, !isHidden, alpha > 0.01 else { return nil }
    return pill.hitTest(convert(point, to: pill), with: event)
  }
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    pill.point(inside: convert(point, to: pill), with: event)
  }
}
