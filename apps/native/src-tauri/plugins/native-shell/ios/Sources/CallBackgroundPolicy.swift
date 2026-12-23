import Foundation

/// Pure decisions for keeping a call's microphone alive while the app is not frontmost. Foundation only, so scripts/tests/ios-call-endpointer can run it on macOS.
enum CallBackgroundPolicy {
  /// iOS refuses to START audio input from the background but lets already-running input continue,
  /// so while a live (not interrupted) call is not in the foreground we hold the input open.
  /// Not needed (and never run alongside) when a continuous engine capture already holds the input for the whole call.
  static func shouldRunKeepAlive(callActive: Bool, interrupted: Bool, appActive: Bool, continuousCapture: Bool) -> Bool {
    callActive && !interrupted && !appActive && !continuousCapture
  }

  /// A terminal call failure while the user cannot see the app needs a local notification.
  static func shouldNotifyFailure(appActive: Bool) -> Bool { !appActive }
}
