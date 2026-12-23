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

  /// The thread of the Master Chief call in progress (set by JS `set_call_presence`, nil when no call). Read from the notification-center thread, written from the plugin thread.
  private static let inCallLock = NSLock()
  private static var inCallThreadStorage: String?
  static var inCallThread: String? {
    get { inCallLock.lock(); defer { inCallLock.unlock() }; return inCallThreadStorage }
    set { inCallLock.lock(); defer { inCallLock.unlock() }; inCallThreadStorage = newValue }
  }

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
    #if DEBUG
    // Simulator automation only (no way to tap the system alert): `simctl launch ... -skip-push-permission`. Logged, reported as denied.
    if ProcessInfo.processInfo.arguments.contains("-skip-push-permission") { NSLog("[push] permission prompt skipped by -skip-push-permission"); completion(.success(false)); return }
    #endif
    let center = UNUserNotificationCenter.current()
    center.requestAuthorization(options: Self.authorizationOptions) { granted, error in
      center.getNotificationSettings { settings in
        NSLog("[push] authorization=%d lockScreen=%d notificationCenter=%d alert=%d",
              settings.authorizationStatus.rawValue, settings.lockScreenSetting.rawValue,
              settings.notificationCenterSetting.rawValue, settings.alertSetting.rawValue)
      }
      DispatchQueue.main.async {
        if let error { completion(.failure(error)); return }
        guard granted else { NSLog("[push] notification permission denied"); completion(.success(false)); return }
        if let failure = self.hookAppDelegate() { completion(.failure(failure)); return }
        UIApplication.shared.registerForRemoteNotifications()
        completion(.success(true))
      }
    }
  }

  private static let authorizationOptions: UNAuthorizationOptions = [.alert, .sound, .badge]

  /// Same system prompt as `register`, without the APNs registration; used by the CloudKit path so the user is asked once.
  static func requestAuthorization(completion: @escaping (Bool) -> Void) {
    #if DEBUG
    if ProcessInfo.processInfo.arguments.contains("-skip-push-permission") { completion(false); return }
    #endif
    UNUserNotificationCenter.current().requestAuthorization(options: authorizationOptions) { granted, _ in completion(granted) }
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
    provisionedEntitlements()?["aps-environment"] as? String
  }

  /// The `Entitlements` dictionary of the embedded provisioning profile (nil on the simulator / unsigned builds).
  static func provisionedEntitlements() -> [String: Any]? {
    guard let path = Bundle.main.path(forResource: "embedded", ofType: "mobileprovision"),
          let data = FileManager.default.contents(atPath: path),
          let text = String(data: data, encoding: .isoLatin1),
          let start = text.range(of: "<plist"),
          let end = text.range(of: "</plist>", range: start.upperBound..<text.endIndex),
          let plistData = String(text[start.lowerBound..<end.upperBound]).data(using: .isoLatin1),
          let plist = try? PropertyListSerialization.propertyList(from: plistData, format: nil) as? [String: Any],
          let entitlements = plist["Entitlements"] as? [String: Any]
    else { return nil }
    return entitlements
  }

  /// Thread id of a notification: our relay payload (`freddai.thread`) or a CloudKit subscription push (`ck.qry.af.thread`).
  private static func thread(from userInfo: [AnyHashable: Any]) -> String? {
    let info = userInfo["freddai"] as? [String: Any]
    if let thread = (info?["thread"] as? String).flatMap({ $0.isEmpty ? nil : $0 }) { return thread }
    return CloudPush.thread(from: userInfo)
  }

  // MARK: UNUserNotificationCenterDelegate

  func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification, withCompletionHandler completionHandler: @escaping (UNNotificationPresentationOptions) -> Void) {
    #if DEBUG
    CloudPush.traceReceipt(notification.request.content.userInfo)
    #endif
    // A live Master Chief call on this thread: the Mac has stopped its pushes, and one already in flight must not banner or chime over the call.
    if let thread = Self.thread(from: notification.request.content.userInfo), thread == PushNotifications.inCallThread {
      NSLog("[push] push.suppressed_in_call thread=%@", thread)
      completionHandler([])
      return
    }
    if #available(iOS 14.0, *) { completionHandler([.banner, .sound]) } else { completionHandler([.alert, .sound]) }
  }

  func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse, withCompletionHandler completionHandler: @escaping () -> Void) {
    let thread = Self.thread(from: response.notification.request.content.userInfo)
    DispatchQueue.main.async {
      defer { completionHandler() }
      guard let thread else { return }
      if !self.jsAttached { self.pending = thread }
      self.onOpenThread?(thread)
    }
  }
}
