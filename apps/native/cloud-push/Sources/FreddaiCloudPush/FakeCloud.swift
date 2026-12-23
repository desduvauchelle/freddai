import Foundation

public struct DeliveredAlert: Equatable, Sendable {
    public let device: String
    public let subscriptionID: String
    public let title: String
    public let body: String
    public let kind: NoticeKind
    public let thread: String?
    public let pair: String
}

/// In-memory simulation of CloudKit private databases for several iCloud accounts.
/// For tests and simulation only. Subscriptions are scoped to the device that created
/// them; alerts go to the creating device unless it originated the record (Apple
/// suppresses the originating device's own push).
public final class FakeCloud: @unchecked Sendable {
    private struct Account {
        var zone = false
        var records: [String: NoticeRecord] = [:]
        var subs: [String: [String: SubscriptionSpec]] = [:]   // device -> id -> spec
    }
    private let lock = NSLock()
    private var accounts: [String: Account] = [:]
    private var statuses: [String: CloudAccountStatus] = [:]   // device -> status
    private var _alerts: [DeliveredAlert] = []
    private var _subscriptionWrites = 0

    public init() {}

    public func database(account: String, device: String) -> Database {
        Database(cloud: self, account: account, device: device)
    }

    public func setAccountStatus(_ s: CloudAccountStatus, device: String) {
        lock.lock(); defer { lock.unlock() }; statuses[device] = s
    }

    public func alerts(for device: String) -> [DeliveredAlert] {
        lock.lock(); defer { lock.unlock() }; return _alerts.filter { $0.device == device }
    }
    public var allAlerts: [DeliveredAlert] { lock.lock(); defer { lock.unlock() }; return _alerts }
    /// Number of subscription saves + deletes performed so far.
    public var subscriptionWrites: Int { lock.lock(); defer { lock.unlock() }; return _subscriptionWrites }
    public func records(account: String) -> [NoticeRecord] {
        lock.lock(); defer { lock.unlock() }; return Array(accounts[account]?.records.values ?? [:].values)
    }
    public func subscriptionIDs(account: String, device: String) -> Set<String> {
        lock.lock(); defer { lock.unlock() }; return Set(accounts[account]?.subs[device]?.keys ?? [:].keys)
    }
    public func subscriptionSpecs(account: String) -> [SubscriptionSpec] {
        lock.lock(); defer { lock.unlock() }
        return (accounts[account]?.subs.values.flatMap { $0.values }) ?? []
    }

    public struct Database: CloudDatabase {
        let cloud: FakeCloud
        public let account: String
        public let device: String

        // Synchronous so NSLock is never held across an await.
        private func locked<T>(_ body: () throws -> T) rethrows -> T {
            cloud.lock.lock(); defer { cloud.lock.unlock() }
            return try body()
        }

        private func requireAuth() throws {
            if (cloud.statuses[device] ?? .available) != .available { throw CloudPushError.notAuthenticated }
        }

        public func accountStatus() async throws -> CloudAccountStatus {
            locked { cloud.statuses[device] ?? .available }
        }

        public func ensureZone() async throws {
            try locked {
                try requireAuth()
                cloud.accounts[account, default: Account()].zone = true
            }
        }

        public func saveRecordIfAbsent(_ n: NoticeRecord) async throws -> SaveOutcome {
            try locked {
                try requireAuth()
                var acct = cloud.accounts[account, default: Account()]
                guard acct.zone else { throw CloudPushError.other("zone \(CloudPushConstants.zoneName) missing") }
                if acct.records[n.name] != nil { return .alreadyExists }
                acct.records[n.name] = n
                for (dev, subs) in acct.subs where dev != device {
                    for spec in subs.values where spec.pair == n.pair && spec.kind == n.kind && spec.recordType == CloudPushConstants.recordType {
                        cloud._alerts.append(DeliveredAlert(device: dev, subscriptionID: spec.id, title: spec.alertTitle,
                                                            body: spec.alertBody, kind: n.kind, thread: n.thread, pair: n.pair))
                    }
                }
                cloud.accounts[account] = acct
                return .created
            }
        }

        public func allSubscriptionIDs() async throws -> Set<String> {
            try locked {
                try requireAuth()
                return Set(cloud.accounts[account]?.subs[device]?.keys ?? [:].keys)
            }
        }

        public func saveSubscription(_ spec: SubscriptionSpec) async throws {
            try locked {
                try requireAuth()
                cloud.accounts[account, default: Account()].subs[device, default: [:]][spec.id] = spec
                cloud._subscriptionWrites += 1
            }
        }

        public func deleteSubscriptions(ids: [String]) async throws {
            try locked {
                try requireAuth()
                for id in ids {
                    cloud.accounts[account, default: Account()].subs[device, default: [:]][id] = nil
                    cloud._subscriptionWrites += 1
                }
            }
        }
    }
}
