import UIKit

/// Shared motion: a short, subtle spring (damping 0.85, 0.3s) that degrades to a quick crossfade-length ease under Reduce Motion.
enum Motion {
  static var reduced: Bool { UIAccessibility.isReduceMotionEnabled }

  static func animate(_ animations: @escaping () -> Void, completion: ((Bool) -> Void)? = nil) {
    if reduced {
      UIView.animate(withDuration: 0.15, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState], animations: animations, completion: completion)
    } else {
      UIView.animate(withDuration: 0.3, delay: 0, usingSpringWithDamping: 0.85, initialSpringVelocity: 0,
                     options: [.allowUserInteraction, .beginFromCurrentState], animations: animations, completion: completion)
    }
  }

  /// Crossfades a view's content change (text, image, tint). No-op animation when detached or Reduce Motion is on.
  static func crossfade(_ view: UIView, _ change: @escaping () -> Void) {
    guard view.window != nil, !reduced else { change(); return }
    UIView.transition(with: view, duration: 0.2, options: [.transitionCrossDissolve, .allowUserInteraction], animations: change)
  }
}

enum CompanionLayout {
  /// The compact transcript in mobile.css has a 16pt gutter inside its centered column.
  static func chatInset(size: CGSize, idiom: UIUserInterfaceIdiom) -> CGFloat {
    guard idiom == .pad else { return 12 }
    let column: CGFloat = size.width >= 900 && size.width > size.height ? 800 : 720
    return 16 + max(0, (size.width - column) / 2)
  }

  /// Sending a message puts the keyboard away on a phone, so the reply has the whole screen (owner decision 2026-12-26). iPad keeps the
  /// keyboard: its screen has room for both, and a hardware keyboard is common there.
  static func dismissesKeyboardAfterSend(idiom: UIUserInterfaceIdiom) -> Bool { idiom == .phone }

  /// Width of the native footer (composer, call card, call pill): the shell's width inside the side safe-area insets, which is also the page's column.
  static func footerWidth(viewWidth: CGFloat, safe: UIEdgeInsets) -> CGFloat {
    max(0, viewWidth - safe.left - safe.right)
  }

  /// Use the app window, not the screen: iPad multitasking must leave enough room for both panes.
  static func showsSidebar(size: CGSize, isPad: Bool, regularWidth: Bool) -> Bool {
    isPad && regularWidth && size.width >= 900 && size.width > size.height
  }

  /// iPhone calls use one slim line of icons instead of the card (owner decision 2026-12-26). iPad keeps the card and its landscape row.
  static func usesSlimCallBar(idiom: UIUserInterfaceIdiom) -> Bool { idiom == .phone }

  /// The in-call footer collapses to one compact row on a wide iPad shell (landscape, full window or a wide sheet). Uses the SHELL view's size, not the screen:
  /// Split View, Slide Over and portrait fall below the gate and keep the tall card. iPhone is never compact.
  static func usesCompactCallBar(width: CGFloat, height: CGFloat, idiom: UIUserInterfaceIdiom) -> Bool {
    idiom == .pad && width >= 900 && width > height
  }
}

/// Optional two-pane layout for a wide iPhone screen (the unfolded inner display of a folding iPhone): the conversation on the left, the workspace pane on the right.
/// The pane is given to the page as extra trailing safe area (`additionalSafeAreaInsets`), so the page's column, the navigation bar and the native footer
/// (all of which follow the safe area) end at the divider with no second layout of their own. Pure rules here; `ShellViewController` applies them.
enum SplitLayout {
  /// The shell must offer at least this much usable width (inside the system's side insets) and height. 600 x 480 admits the unfolded display
  /// (951 x 669 pt, 669 x 951 upright) and nothing else: the cover display is 466 pt wide, and a landscape iPhone Pro Max (956 x 440) is too short.
  static let minWidth: CGFloat = 600
  static let minHeight: CGFloat = 480
  static let minChat: CGFloat = 300
  static let minPane: CGFloat = 280
  /// Share of the usable width the conversation gets by default (the workspace gets the larger part).
  static let defaultRatio: CGFloat = 0.44
  static let enabledKey = "freddai.splitView.enabled"
  static let ratioKey = "freddai.splitView.ratio"

  /// Split view is on until the user turns it off (owner decision 2026-12-26): an unset preference means on, a stored choice is kept as it is.
  /// It only ever shows where `available` says so (the unfolded folding iPhone in landscape), so other devices are unaffected.
  static func enabled(stored: Any?) -> Bool { (stored as? Bool) ?? true }

  struct Panes: Equatable {
    let chat: CGFloat
    let pane: CGFloat
  }

  /// The unfolded display of a folding iPhone, in either orientation. `side` is the system's own left + right safe-area inset (e.g. a vertical bar),
  /// without the pane. iPad keeps its own layout.
  static func roomy(size: CGSize, side: CGFloat, idiom: UIUserInterfaceIdiom) -> Bool {
    idiom == .phone && size.width - side >= minWidth && size.height >= minHeight
  }

  /// Split view is a landscape layout: held upright, the unfolded screen stays one column (owner decision, 2026-12-26).
  static func available(size: CGSize, side: CGFloat, idiom: UIUserInterfaceIdiom) -> Bool {
    roomy(size: size, side: side, idiom: idiom) && size.width > size.height
  }

  /// The conversation share actually used: the stored ratio (or the default) limited so that neither pane goes below its minimum width.
  static func clampedRatio(_ ratio: CGFloat?, usable: CGFloat) -> CGFloat {
    guard usable > 0 else { return defaultRatio }
    let low = minChat / usable, high = (usable - minPane) / usable
    guard low <= high else { return defaultRatio }
    return min(high, max(low, ratio ?? defaultRatio))
  }

  /// Widths of the two panes, or nil when the layout stays single pane: the option is off, the screen is narrow (folded), or the screen shown is not a
  /// conversation (`chat`: Master Chief or a thread; the Overview, new-thread, board and settings screens keep the full width).
  static func panes(enabled: Bool, chat: Bool, size: CGSize, side: CGFloat, idiom: UIUserInterfaceIdiom, ratio: CGFloat?) -> Panes? {
    guard enabled, chat, available(size: size, side: side, idiom: idiom) else { return nil }
    let usable = size.width - side
    let chatWidth = (usable * clampedRatio(ratio, usable: usable)).rounded()
    return Panes(chat: chatWidth, pane: usable - chatWidth)
  }
}
