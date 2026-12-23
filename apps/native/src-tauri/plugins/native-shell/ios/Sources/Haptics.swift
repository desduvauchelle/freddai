import UIKit

/// Light, shared haptics for interaction polish (sheet open / dismiss commit, Dashboard <-> Master Chief, web-requested selection ticks).
/// Generators are reused and `prepare()`d so the tap lands with the gesture, not a beat after it.
enum Haptics {
  private static let light = UIImpactFeedbackGenerator(style: .light)
  private static let selection = UISelectionFeedbackGenerator()

  /// Call a moment before the haptic is expected (touch down, gesture begin) to wake the Taptic Engine.
  static func prepare() { light.prepare(); selection.prepare() }
  static func lightImpact() { light.impactOccurred() }
  static func selectionChanged() { selection.selectionChanged() }

  /// Bridge entry: `kind` is "selection" (default), "light" or "success"/"warning"/"error" (notification feedback).
  static func play(_ kind: String?) {
    switch kind {
    case "light": lightImpact()
    case "success": UINotificationFeedbackGenerator().notificationOccurred(.success)
    case "warning": UINotificationFeedbackGenerator().notificationOccurred(.warning)
    case "error": UINotificationFeedbackGenerator().notificationOccurred(.error)
    default: selectionChanged()
    }
  }
}
