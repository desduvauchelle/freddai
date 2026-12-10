import UIKit

/// The one hex -> UIColor helper for project colours. Accepts "#rgb", "#rrggbb" (leading "#" optional); nil when missing or invalid.
func color(fromHex hex: String) -> UIColor? { ProjectPillView.parseHex(hex) }

/// Shared project tag: 1px separator border, fully rounded, 6pt dot in the project colour on the left, then the project name
/// (already cased by JS; never transformed) in secondary label colour. Matches the React project pill.
final class ProjectPillView: UIView {
  static let height: CGFloat = 20
  static let maxNameWidth: CGFloat = 140
  static func parseHex(_ hex: String) -> UIColor? {
    var h = hex.trimmingCharacters(in: .whitespaces)
    if h.hasPrefix("#") { h.removeFirst() }
    if h.count == 3 { h = h.map { "\($0)\($0)" }.joined() }
    guard h.count == 6, let v = UInt32(h, radix: 16) else { return nil }
    return UIColor(red: CGFloat((v >> 16) & 0xff) / 255, green: CGFloat((v >> 8) & 0xff) / 255, blue: CGFloat(v & 0xff) / 255, alpha: 1)
  }
  private let dot = UIView()
  private let label = UILabel()

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    backgroundColor = .clear
    layer.borderWidth = 1
    layer.cornerRadius = Self.height / 2
    layer.masksToBounds = true
    dot.layer.cornerRadius = 3
    dot.translatesAutoresizingMaskIntoConstraints = false
    label.font = UIFontMetrics(forTextStyle: .caption1).scaledFont(for: .systemFont(ofSize: 11, weight: .regular), maximumPointSize: 15)
    label.adjustsFontForContentSizeCategory = true
    label.textColor = .secondaryLabel
    label.numberOfLines = 1
    label.lineBreakMode = .byTruncatingTail
    label.translatesAutoresizingMaskIntoConstraints = false
    label.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    addSubview(dot); addSubview(label)
    NSLayoutConstraint.activate([
      heightAnchor.constraint(greaterThanOrEqualToConstant: Self.height),
      dot.widthAnchor.constraint(equalToConstant: 6),
      dot.heightAnchor.constraint(equalToConstant: 6),
      dot.leadingAnchor.constraint(equalTo: leadingAnchor, constant: 7),
      dot.centerYAnchor.constraint(equalTo: centerYAnchor),
      label.leadingAnchor.constraint(equalTo: dot.trailingAnchor, constant: 5),
      label.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -7),
      label.topAnchor.constraint(equalTo: topAnchor, constant: 1),
      label.bottomAnchor.constraint(equalTo: bottomAnchor, constant: -1),
      label.widthAnchor.constraint(lessThanOrEqualToConstant: Self.maxNameWidth),
    ])
    updateBorder()
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  /// `colorHex` falls back to the secondary label colour when nil or not a valid hex string.
  func configure(name: String, colorHex: String?) {
    label.text = name
    dot.backgroundColor = colorHex.flatMap { Self.parseHex($0) } ?? .secondaryLabel
    accessibilityLabel = name
  }

  override func traitCollectionDidChange(_ previous: UITraitCollection?) {
    super.traitCollectionDidChange(previous)
    updateBorder()
  }
  private func updateBorder() { layer.borderColor = UIColor.separator.resolvedColor(with: traitCollection).cgColor }
}
