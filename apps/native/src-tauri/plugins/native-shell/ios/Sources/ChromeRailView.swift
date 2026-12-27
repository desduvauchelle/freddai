import UIKit

/// The icon rail of the folding iPhone ("Duo chrome"): the home controls stacked in one tall rounded pill instead of a header bar.
/// Every control is a 44 pt target with a clear gap to the next (owner feedback 2026-12-26: 30 pt icons 6 pt apart were too small to hit).
/// - `.capsule`: on the small (cover) screen, hosted in a bar item that the system places in its vertical bar under the clock.
/// - `.column`: on the unfolded screen, the same pill at the top of a 68 pt column on the leading edge, with the split toggle and the menu last.
/// The shell owns what the buttons do; this view only lays them out and shows state.
final class ChromeRailView: UIView {
  enum Style { case capsule, column }
  static let icon: CGFloat = 44
  /// Gap between two controls: 12 pt in the column, 8 pt in the system's bar (which is shorter once the keyboard is up).
  static let spacing: CGFloat = 12
  static let capsuleSpacing: CGFloat = 8
  static let padding: CGFloat = 6
  static let capsuleWidth: CGFloat = icon + 2 * padding
  static let columnWidth: CGFloat = capsuleWidth + 12

  let chief = RailButton()
  let office = RailButton()
  let call = StartCallButton(type: .custom)
  let split = RailButton()
  let more = RailButton()
  var onPage: ((Int) -> Void)?
  var onSplit: (() -> Void)?

  private let stack = UIStackView()
  private let background = UIView()
  private var pillTop: NSLayoutConstraint!
  private var pillFill: NSLayoutConstraint!

  var style: Style = .capsule { didSet { applyStyle() } }

  override init(frame: CGRect) {
    super.init(frame: frame)
    accessibilityIdentifier = "chrome-rail"
    background.translatesAutoresizingMaskIntoConstraints = false
    background.isUserInteractionEnabled = false
    addSubview(background)
    stack.axis = .vertical
    stack.alignment = .center
    stack.spacing = Self.spacing
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    for view in [chief, office, call, split, more] as [UIView] { stack.addArrangedSubview(view) }

    chief.accessibilityLabel = "Master Chief"; chief.accessibilityIdentifier = "home-page-chief"
    office.accessibilityLabel = "Overview"; office.accessibilityIdentifier = "home-page-overview"
    chief.addAction(UIAction { [weak self] _ in self?.onPage?(0) }, for: .touchUpInside)
    office.addAction(UIAction { [weak self] _ in self?.onPage?(1) }, for: .touchUpInside)
    split.setImage(UIImage(systemName: "rectangle.split.2x1", withConfiguration: UIImage.SymbolConfiguration(pointSize: 19, weight: .medium)), for: .normal)
    split.accessibilityLabel = "Split view"
    split.addAction(UIAction { [weak self] _ in self?.onSplit?() }, for: .touchUpInside)
    more.setImage(UIImage(systemName: "ellipsis", withConfiguration: UIImage.SymbolConfiguration(pointSize: 20, weight: .semibold)), for: .normal)
    more.tintColor = .label
    split.tintColor = .label
    more.accessibilityLabel = "More"
    more.accessibilityIdentifier = "home-menu"
    more.showsMenuAsPrimaryAction = true
    // The pill hugs its controls; in the bar item it also fills the item, which the shell sizes to `capsuleHeight`.
    pillTop = background.topAnchor.constraint(equalTo: topAnchor)
    pillFill = background.bottomAnchor.constraint(equalTo: bottomAnchor)
    NSLayoutConstraint.activate([
      pillTop, background.centerXAnchor.constraint(equalTo: centerXAnchor), background.widthAnchor.constraint(equalToConstant: Self.capsuleWidth),
      stack.centerXAnchor.constraint(equalTo: centerXAnchor),
      stack.topAnchor.constraint(equalTo: background.topAnchor, constant: Self.padding),
      stack.bottomAnchor.constraint(equalTo: background.bottomAnchor, constant: -Self.padding),
    ])
    applyStyle()
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }

  func setImages(chief chiefImage: UIImage?, office officeImage: UIImage?) {
    chief.setImage(chiefImage, for: .normal)
    office.setImage(officeImage, for: .normal)
  }

  /// `selected`: 0 Master Chief, 1 Overview. `splitOn` nil hides the split toggle (a screen or a page that cannot split).
  func update(selected: Int, showsCall: Bool, splitOn: Bool?, menu: UIMenu) {
    chief.ringed = selected == 0
    office.ringed = selected == 1
    chief.accessibilityTraits = selected == 0 ? [.button, .selected] : .button
    office.accessibilityTraits = selected == 1 ? [.button, .selected] : .button
    call.isHidden = !showsCall
    split.isHidden = splitOn == nil
    setNeedsLayout()
    if let on = splitOn {
      // On = selected, shown the way every dock item shows it (the ring), not with a fill of its own.
      split.ringed = on
      split.accessibilityTraits = on ? [.button, .selected] : .button
      split.accessibilityIdentifier = on ? "split-view-off" : "split-view-on"
      split.accessibilityValue = on ? "On" : "Off"
    }
    more.menu = menu
  }

  private var shown: CGFloat { CGFloat([chief, office, call, split, more].filter { !$0.isHidden }.count) }
  /// Height of the capsule for the buttons now showing (the bar item's custom view is sized to it).
  var capsuleHeight: CGFloat { shown * Self.icon + max(0, shown - 1) * Self.capsuleSpacing + 2 * Self.padding }

  private func applyStyle() {
    let capsule = style == .capsule
    background.backgroundColor = .secondarySystemBackground
    background.layer.cornerRadius = Self.capsuleWidth / 2
    background.layer.cornerCurve = .continuous
    background.layer.borderWidth = 1 / max(1, UIScreen.main.scale)
    background.layer.borderColor = UIColor.separator.cgColor
    pillTop.constant = capsule ? 0 : 8
    pillFill.isActive = capsule
    stack.spacing = capsule ? Self.capsuleSpacing : Self.spacing
    setNeedsLayout()
  }
  /// The column ends above the keyboard, so it can be shorter than the pill wants: the gaps then shrink instead of the pill running under the keys.
  override func layoutSubviews() {
    if style == .column, shown > 1 {
      let room = bounds.height - 16 - 2 * Self.padding - shown * Self.icon
      let gap = min(Self.spacing, max(2, floor(room / (shown - 1))))
      if stack.spacing != gap { stack.spacing = gap }
    }
    super.layoutSubviews()
  }
  override func traitCollectionDidChange(_ previous: UITraitCollection?) {
    super.traitCollectionDidChange(previous)
    background.layer.borderColor = UIColor.separator.cgColor
  }
}

/// The one dock button: a 44 pt circle on the same quiet backdrop for every item (art and symbols are clipped inside it), and one selected look,
/// a 2 pt blue ring (`ringed`), used by the page buttons and the split toggle alike. The call button is the same circle in its green action
/// colour. Its touch area also covers half the gap to each neighbour and the rail's full width.
final class RailButton: UIButton {
  var ringed = false { didSet { layer.borderWidth = ringed ? 2 : 0 } }
  override var isHighlighted: Bool { didSet { alpha = isHighlighted ? 0.6 : 1 } }
  override init(frame: CGRect) {
    super.init(frame: frame)
    translatesAutoresizingMaskIntoConstraints = false
    layer.cornerRadius = ChromeRailView.icon / 2
    layer.borderColor = UIColor.systemBlue.cgColor
    clipsToBounds = true
    backgroundColor = .tertiarySystemFill
    adjustsImageWhenHighlighted = false
    imageView?.contentMode = .scaleAspectFill
    NSLayoutConstraint.activate([widthAnchor.constraint(equalToConstant: ChromeRailView.icon), heightAnchor.constraint(equalToConstant: ChromeRailView.icon)])
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) has not been implemented") }
  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    bounds.insetBy(dx: -(ChromeRailView.columnWidth - ChromeRailView.icon) / 2, dy: -ChromeRailView.spacing / 2).contains(point)
  }
}
