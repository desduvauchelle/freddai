import Foundation

public enum PermissionStatus: Equatable, Sendable { case authorized, provisional, denied, notDetermined }

public protocol NotificationPermissionProvider: Sendable {
    func status() async -> PermissionStatus
    func request() async -> Bool
}

public enum SubscriberState: Equatable, Sendable {
    case iCloudUnavailable(CloudAccountStatus)
    case permissionDenied
    case active(subscribed: Int, created: Int, deleted: Int)
    case failed(String)
}

/// iPhone side: keeps one visible-alert subscription per (pair, kind).
public struct PhoneSubscriber: Sendable {
    let db: CloudDatabase
    let permission: NotificationPermissionProvider

    public init(db: CloudDatabase, permission: NotificationPermissionProvider) {
        self.db = db; self.permission = permission
    }

    public func reconcile(pairs: [String], previousPairs: [String] = []) async -> SubscriberState {
        var step = "account"
        do {
            let status = try await db.accountStatus()
            guard status == .available else { return .iCloudUnavailable(status) }

            var perm = await permission.status()
            if !pairs.isEmpty && perm == .notDetermined { perm = (await permission.request()) ? .authorized : .denied }
            step = "list"
            // The private database may include subscriptions created by another installation.
            let owned = Set((pairs + previousPairs).filter { !$0.isEmpty }.flatMap { pair in
                NoticeKind.allCases.map { SubscriptionSpec.id(pair: pair, kind: $0) }
            })
            let existing = try await db.allSubscriptionIDs().intersection(owned)

            // Denied: no invisible pushes, so remove everything of ours.
            if perm == .denied || pairs.isEmpty {
                step = "remove"
                try await db.deleteSubscriptions(ids: existing.sorted())
                return pairs.isEmpty ? .active(subscribed: 0, created: 0, deleted: existing.count) : .permissionDenied
            }

            step = "zone"
            try await db.ensureZone()
            var desired: [String: SubscriptionSpec] = [:]
            for pair in Set(pairs) where !pair.isEmpty {
                for kind in NoticeKind.allCases {
                    let spec = SubscriptionSpec(pair: pair, kind: kind)
                    desired[spec.id] = spec
                }
            }
            let missing = desired.keys.filter { !existing.contains($0) }.sorted()
            step = "subscribe"
            for id in missing { try await db.saveSubscription(desired[id]!) }
            let stale = existing.filter { desired[$0] == nil }.sorted()
            step = "remove"
            try await db.deleteSubscriptions(ids: stale)
            return .active(subscribed: desired.count, created: missing.count, deleted: stale.count)
        } catch {
            let failure = error as NSError
            let underlying = (failure.userInfo[NSUnderlyingErrorKey] as? NSError)?.code ?? 0
            return .failed("[\(step):\(failure.domain):\(failure.code):\(underlying)] \(error)")
        }
    }
}
