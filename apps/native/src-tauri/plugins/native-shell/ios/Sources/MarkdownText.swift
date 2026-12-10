import UIKit

/// Renders markdown into an NSAttributedString that UILabel can display.
/// UILabel ignores presentation intents, so block structure (headings, lists,
/// paragraphs, code blocks) is converted to visible text and fonts here.
func markdownAttributedString(_ markdown: String, baseFont: UIFont, color: UIColor) -> NSAttributedString {
  let plain = NSAttributedString(string: markdown, attributes: [.font: baseFont, .foregroundColor: color])
  guard #available(iOS 15.0, *) else { return plain }
  let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .full, failurePolicy: .returnPartiallyParsedIfPossible)
  guard let parsed = try? AttributedString(markdown: markdown, options: options) else { return plain }

  func font(_ traits: UIFontDescriptor.SymbolicTraits, size: CGFloat? = nil, mono: Bool = false) -> UIFont {
    let pointSize = size ?? baseFont.pointSize
    let start = mono ? UIFont.monospacedSystemFont(ofSize: pointSize, weight: .regular) : baseFont.withSize(pointSize)
    guard let descriptor = start.fontDescriptor.withSymbolicTraits(start.fontDescriptor.symbolicTraits.union(traits)) else { return start }
    return UIFont(descriptor: descriptor, size: pointSize)
  }

  let out = NSMutableAttributedString()
  var lastBlock: Int?
  var lastWasHeader = false
  var lastWasListItem = false
  for run in parsed.runs {
    let components = run.presentationIntent?.components ?? []
    let block = components.first?.identity
    var header: Int?
    var codeBlock = false
    var listItems: [Int] = []  // ordinals, innermost first
    var orderedFlags: [Bool] = []
    for (index, component) in components.enumerated() {
      switch component.kind {
      case .header(let level): header = level
      case .codeBlock: codeBlock = true
      case .listItem(let ordinal):
        listItems.append(ordinal)
        if index + 1 < components.count, case .orderedList = components[index + 1].kind { orderedFlags.append(true) } else { orderedFlags.append(false) }
      default: break
      }
    }
    if let block, block != lastBlock, out.length > 0 {
      // Consecutive list items stay tight; headings hug their content.
      out.append(NSAttributedString(string: lastWasHeader || (lastWasListItem && !listItems.isEmpty) ? "\n" : "\n\n"))
    }
    if let block, block != lastBlock, let ordinal = listItems.first {
      let indent = String(repeating: "    ", count: listItems.count - 1)
      let marker = orderedFlags.first == true ? "\(ordinal). " : "• "
      out.append(NSAttributedString(string: indent + marker, attributes: [.font: baseFont, .foregroundColor: color]))
    }
    lastBlock = block
    lastWasHeader = header != nil
    lastWasListItem = !listItems.isEmpty

    var traits: UIFontDescriptor.SymbolicTraits = []
    var mono = codeBlock
    var size = baseFont.pointSize
    if let header {
      traits.insert(.traitBold)
      size = baseFont.pointSize * (header <= 2 ? 1.25 : 1.1)
    }
    if let inline = run.inlinePresentationIntent {
      if inline.contains(.stronglyEmphasized) { traits.insert(.traitBold) }
      if inline.contains(.emphasized) { traits.insert(.traitItalic) }
      if inline.contains(.code) { mono = true }
    }
    var attributes: [NSAttributedString.Key: Any] = [.font: font(traits, size: size, mono: mono), .foregroundColor: color]
    if run.inlinePresentationIntent?.contains(.strikethrough) == true { attributes[.strikethroughStyle] = NSUnderlineStyle.single.rawValue }
    if let link = run.link { attributes[.link] = link }
    out.append(NSAttributedString(string: String(parsed[run.range].characters), attributes: attributes))
  }
  return out.length == 0 ? plain : out
}
