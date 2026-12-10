import Foundation
import ObjectiveC
import UIKit
import UserNotifications

struct PushTokenPayload: Encodable { let token: String; let environment: String }
struct PushTokenErrorPayload: Encodable { let message: String }
struct PushRegistrationResult: Encodable { let granted: Bool }
/// Encodes `thread` as an explicit `null` when nothing is pending (JSONEncoder would drop the key).
struct PendingNotificationPayload: Encodable {
  let thread: String?
  enum CodingKeys: String, CodingKey { case thread }
  func encode(to encoder: Encoder) throws {
    var container = encoder.container(keyedBy: CodingKeys.self)
    try container.encode(thread, forKey: .thread)
  }
}

/// Companion push notifications (docs/companion-push.md, "iOS native shell").
/// tao owns the UIApplicationDelegate, so the two remote-notification callbacks are added to its class at runtime.
final class PushNotifications: NSObject, UNUserNotificationCenterDelegate {
  static let shared = PushNotifications()

  var onToken: ((PushTokenPayload) -> Void)?
  var onTokenError: ((String) -> Void)?
  var onOpenThread: ((String) -> Void)?

  /// Thread from a notification tapped before JS pulled it. Only buffered until JS first calls `consumePending`;
  /// after that JS has its `selectThread` listener attached and taps are delivered live.
  private var pending: String?
  private var jsAttached = false
  private var appDelegateHooked = false

  /// Must run before the app finishes launching so a tap that launched the app reaches `didReceive`.
  func installCenterDelegate() {
    UNUserNotificationCenter.current().delegate = self
  }

  func consumePending() -> String? {
    dispatchPrecondition(condition: .onQueue(.main))
    jsAttached = true
    defer { pending = nil }
    return pending
  }

  /// Asks for alert permission, then registers with APNs. Denied permission completes with `false` and registers nothing.
  func register(completion: @escaping (Result<Bool, Error>) -> Void) {
    UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound, .badge]) { granted, error in
      DispatchQueue.main.async {
        if let error { completion(.failure(error)); return }
        guard granted else { NSLog("[push] notification permission denied"); completion(.success(false)); return }
        if let failure = self.hookAppDelegate() { completion(.failure(failure)); return }
        UIApplication.shared.registerForRemoteNotifications()
        completion(.success(true))
      }
    }
  }

  // MARK: Runtime UIApplicationDelegate methods

  private struct HookError: LocalizedError { let errorDescription: String? }

  private func hookAppDelegate() -> Error? {
    dispatchPrecondition(condition: .onQueue(.main))
    if appDelegateHooked { return nil }
    guard let delegate = UIApplication.shared.delegate else { return HookError(errorDescription: "The app has no UIApplicationDelegate to receive the push token.") }
    let cls: AnyClass = type(of: delegate)

    let tokenSelector = #selector(UIApplicationDelegate.application(_:didRegisterForRemoteNotificationsWithDeviceToken:))
    typealias TokenIMP = @convention(c) (AnyObject, Selector, UIApplication, Data) -> Void
    let originalToken = class_getInstanceMethod(cls, tokenSelector).map(method_getImplementation)
    let tokenBlock: @convention(block) (AnyObject, UIApplication, Data) -> Void = { object, application, token in
      if let originalToken { unsafeBitCast(originalToken, to: TokenIMP.self)(object, tokenSelector, application, token) }
      PushNotifications.shared.didRegister(token: token)
    }
    install(imp_implementationWithBlock(tokenBlock), for: tokenSelector, on: cls)

    let failSelector = #selector(UIApplicationDelegate.application(_:didFailToRegisterForRemoteNotificationsWithError:))
    typealias FailIMP = @convention(c) (AnyObject, Selector, UIApplication, NSError) -> Void
    let originalFail = class_getInstanceMethod(cls, failSelector).map(method_getImplementation)
    let failBlock: @convention(block) (AnyObject, UIApplication, NSError) -> Void = { object, application, error in
      if let originalFail { unsafeBitCast(originalFail, to: FailIMP.self)(object, failSelector, application, error) }
      PushNotifications.shared.didFailToRegister(error: error)
    }
    install(imp_implementationWithBlock(failBlock), for: failSelector, on: cls)

    // UIKit caches which optional delegate methods exist when the delegate is assigned; re-assigning refreshes it.
    UIApplication.shared.delegate = delegate
    appDelegateHooked = true
    return nil
  }

  /// Adds the method to `cls`; if `cls` itself already implements it, replaces the implementation (the block chains to the original).
  private func install(_ imp: IMP, for selector: Selector, on cls: AnyClass) {
    if !class_addMethod(cls, selector, imp, "v@:@@"), let method = class_getInstanceMethod(cls, selector) {
      method_setImplementation(method, imp)
    }
  }

  private func didRegister(token: Data) {
    let hex = token.map { String(format: "%02x", $0) }.joined()
    let environment = Self.apnsEnvironment()
    NSLog("[push] registered with APNs (%@, %d bytes)", environment, token.count)
    onToken?(PushTokenPayload(token: hex, environment: environment))
  }

  private func didFailToRegister(error: Error) {
    NSLog("[push] APNs registration failed: %@", error.localizedDescription)
    onTokenError?(error.localizedDescription)
  }

  /// `aps-environment` from the embedded provisioning profile: development → sandbox, production → production.
  static func apnsEnvironment() -> String {
    if let value = provisionedApsEnvironment() { return value == "production" ? "production" : "sandbox" }
    #if DEBUG
    return "sandbox"
    #else
    return "production"
    #endif
  }

  private static func provisionedApsEnvironment() -> String? {
    guard let path = Bundle.main.path(forResource: "embedded", ofType: "mobileprovision"),
          let data = FileManager.default.contents(atPath: path),
          let text = String(data: data, encoding: .isoLatin1),
          let start = text.range(of: "<plist"),
          let end = text.range(of: "</plist>", range: start.upperBound..<text.endIndex),
          let plistData = String(text[start.lowerBound..<end.upperBound]).data(using: .isoLatin1),
          let plist = try? PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any],
          let entitlements = plist["Entitlements"] as? [String: Any]
    else { return nil }
    return entitlements["aps-environment"] as? String
  }

  // MARK: UNUserNotificationCenterDelegate

  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
    if #available(iOS 14.0, *) { completionHandler([.banner, .sound]) } else { completionHandler([.alert, .sound]) }
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
    let info = response.notification.request.content.userInfo["freddai"] as? [String: Any]
    let thread = (info?["thread"] as? String).flatMap { $0.isEmpty ? nil : $0 }
    DispatchQueue.main.async {
      defer { completionHandler() }
      guard let thread else { NSLog("[push] tapped notification without a freddai.thread"); return }
      if !self.jsAttached { self.pending = thread }
      self.onOpenThread?(thread)
    }
  }
}
