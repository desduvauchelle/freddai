import Foundation

/// Pure decisions for the background mic keep-alive and the hidden-failure notice.
func runKeepAliveTests() -> Int {
  var failed = 0
  func chk(_ name: String, _ ok: Bool) { print("  \(ok ? "PASS" : "FAIL") \(name)"); if !ok { failed += 1 } }
  print("keep-alive policy")
  chk("runs for an active call when the app is not active", CallBackgroundPolicy.shouldRunKeepAlive(callActive: true, interrupted: false, appActive: false, continuousCapture: false))
  chk("not while the app is active", !CallBackgroundPolicy.shouldRunKeepAlive(callActive: true, interrupted: false, appActive: true, continuousCapture: false))
  chk("not while interrupted", !CallBackgroundPolicy.shouldRunKeepAlive(callActive: true, interrupted: true, appActive: false, continuousCapture: false))
  chk("not without a call", !CallBackgroundPolicy.shouldRunKeepAlive(callActive: false, interrupted: false, appActive: false, continuousCapture: false))
  chk("not when an engine already holds the input continuously", !CallBackgroundPolicy.shouldRunKeepAlive(callActive: true, interrupted: false, appActive: false, continuousCapture: true))
  chk("notice only when not visible", CallBackgroundPolicy.shouldNotifyFailure(appActive: false) && !CallBackgroundPolicy.shouldNotifyFailure(appActive: true))
  return failed
}
