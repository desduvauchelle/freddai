import FreddaiCloudPush
import CloudKit
import Foundation
import Security
import UIKit
import UserNotifications

struct ReconcileCloudPushArgs: Decodable { let pairs: [String] }

/// `state`: active | permissionDenied | iCloudUnavailable | cloudKitNotEnabled | failed.
struct CloudPushResult: Encodable {
  let state: String
  var detail: String?
  var subscribed: Int?
  var created: Int?
  var deleted: Int?
  var probe: String?
}

/// iPhone side of the CloudKit notification path (docs/cloudkit-push.md): subscriptions only, no server.
enum CloudPush {
  static var containerID: String {
    if let id = Bundle.main.object(forInfoDictionaryKey: "FreddaiCloudKitContainer") as? String, !id.isEmpty { return id }
    return CloudPushConstants.defaultContainerID
  }

  /// SAFETY GATE. `CKContainer(identifier:)` raises an Objective-C exception (crash) when the app lacks the iCloud container
  /// entitlement, so nothing in CloudKit may be touched until this returns true.
  static func containerEntitled(_ container: String) -> Bool {
    if let signed = signedContainerIdentifiers() { return matches(signed, container) }
    if let provisioned = provisionedContainerIdentifiers() { return matches(provisioned, container) }
    return false
  }

  private static func matches(_ ids: [String], _ container: String) -> Bool {
    ids.contains(container) || ids.contains("*")
  }

  /// The running binary's signed entitlements via SecTask (symbols exist on iOS but are not in the public SDK headers).
  /// Returns nil when they cannot be resolved; an empty array when the entitlement is absent.
  private static func signedContainerIdentifiers() -> [String]? {
    guard let ids = signedEntitlement("com.apple.developer.icloud-container-identifiers") else { return nil }
    return ids as? [String] ?? []
  }

  private static func signedEntitlement(_ name: String) -> CFTypeRef? {
    typealias CreateFn = @convention(c) (CFAllocator?) -> CFTypeRef?
    typealias CopyFn = @convention(c) (CFTypeRef, CFString, UnsafeMutablePointer<Unmanaged<CFError>?>?) -> CFTypeRef?
    guard let handle = dlopen(nil, RTLD_NOW),
          let createSym = dlsym(handle, "SecTaskCreateFromSelf"),
          let copySym = dlsym(handle, "SecTaskCopyValueForEntitlement")
    else { return nil }
    let create = unsafeBitCast(createSym, to: CreateFn.self)
    let copy = unsafeBitCast(copySym, to: CopyFn.self)
    guard let task = create(nil) else { return nil }
    return copy(task, name as CFString, nil) ?? NSNull()
  }

  /// Fallback: the embedded provisioning profile (same source PushNotifications.provisionedApsEnvironment reads).
  private static func provisionedContainerIdentifiers() -> [String]? {
    guard let entitlements = PushNotifications.provisionedEntitlements() else { return nil }
    return entitlements["com.apple.developer.icloud-container-identifiers"] as? [String] ?? []
  }

  static func reconcile(pairs: [String]) async -> CloudPushResult {
    let container = containerID
    guard containerEntitled(container) else {
      NSLog("[cloudpush] state=cloudKitNotEnabled container=%@", container)
      return CloudPushResult(state: "cloudKitNotEnabled",
                             detail: "This build is not signed with the iCloud container \(container).")
    }
    let subscriber = PhoneSubscriber(db: CloudKitDatabase(containerID: container), permission: SystemPermission())
    // Store only local, opaque pair IDs. Retain them across partial failures for a later cleanup.
    let key = "freddai.cloudpush.owned." + container
    let defaults = UserDefaults.standard
    let previous = defaults.stringArray(forKey: key) ?? []
    defaults.set(Array(Set(previous + pairs)), forKey: key)
    let state = await subscriber.reconcile(pairs: pairs, previousPairs: previous)
    if case .active = state { defaults.set(pairs, forKey: key) }
    NSLog("[cloudpush] reconcile pairs=%d -> %@", pairs.count, String(describing: state))
    switch state {
    case .active(let subscribed, let created, let deleted):
      var response = CloudPushResult(state: "active", subscribed: subscribed, created: created, deleted: deleted)
      #if DEBUG
      if ProcessInfo.processInfo.arguments.contains("-verify-cloud-probe"), let pair = pairs.first,
         signedEntitlement("com.apple.developer.icloud-container-environment") as? String == "Development" {
        let name = MacNoticeWriter.recordName(pair: pair, kind: .threadDone, thread: nil, eventID: "development-probe-v1")
        let delivered = await UNUserNotificationCenter.current().deliveredNotifications()
        let matched = delivered.contains { item in
          let info = item.request.content.userInfo
          let query = CKNotification(fromRemoteNotificationDictionary: info) as? CKQueryNotification
          return query?.recordID?.recordName == name
        }
        let zone = CKRecordZone.ID(zoneName: CloudPushConstants.zoneName, ownerName: CKCurrentUserDefaultName)
        do {
          let record = try await CKContainer(identifier: container).privateCloudDatabase.record(for: .init(recordName: name, zoneID: zone))
          response.probe = matched ? "delivered" : "savedOnly"
          if record.recordType != CloudPushConstants.recordType { response.probe = "wrongType" }
        } catch {
          response.probe = matched ? "delivered" : "lookupError-\((error as NSError).code)"
        }
      }
      if subscribed > 0, let pair = ProcessInfo.processInfo.environment["FREDDAI_CK_PROBE_PAIR"],
         pair.range(of: "^[0-9a-f]{32}$", options: .regularExpression) != nil,
         !pairs.contains(pair),
         signedEntitlement("com.apple.developer.icloud-container-environment") as? String == "Development" {
        let writer = MacNoticeWriter(db: CloudKitDatabase(containerID: container))
        let result = await writer.post(pair: pair, kind: .threadDone, thread: nil, eventID: "development-probe-v1")
        switch result {
        case .posted(let name): print("cloudprobe.saved", name)
        case .duplicate: print("cloudprobe.duplicate")
        default: print("cloudprobe.failed", result)
        }
        fflush(stdout)
      }
      #endif
      return response
    case .permissionDenied:
      return CloudPushResult(state: "permissionDenied", detail: "Notifications are off for Freddai.")
    case .iCloudUnavailable(let status):
      return CloudPushResult(state: "iCloudUnavailable", detail: "iCloud account status: \(status)")
    case .failed(let message):
      return CloudPushResult(state: "failed", detail: message)
    }
  }

  /// Handles a CloudKit alert push's payload: the thread to open, if any.
  static func thread(from userInfo: [AnyHashable: Any]) -> String? {
    guard let parsed = NoticePayload.parse(userInfo: userInfo) else { return nil }
    return parsed.thread.flatMap { $0.isEmpty ? nil : $0 }
  }

  #if DEBUG
  static func traceReceipt(_ info: [AnyHashable: Any]) {
    guard ProcessInfo.processInfo.environment["FREDDAI_CK_TRACE"] == "1",
          let notification = CKNotification(fromRemoteNotificationDictionary: info) as? CKQueryNotification,
          let name = notification.recordID?.recordName, name.hasPrefix("notice-") else { return }
    print("cloudprobe.received", name)
    fflush(stdout)
  }
  #endif
}

/// Uses the same system prompt as `PushNotifications.register`, so the user is asked once.
struct SystemPermission: NotificationPermissionProvider {
  func status() async -> PermissionStatus {
    let settings = await UNUserNotificationCenter.current().notificationSettings()
    switch settings.authorizationStatus {
    case .authorized, .ephemeral: return .authorized
    case .provisional: return .provisional
    case .denied: return .denied
    case .notDetermined: return .notDetermined
    @unknown default: return .notDetermined
    }
  }

  func request() async -> Bool {
    await withCheckedContinuation { cont in PushNotifications.requestAuthorization { cont.resume(returning: $0) } }
  }
}
