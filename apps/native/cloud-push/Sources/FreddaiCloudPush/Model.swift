import Foundation

/// Constants shared by the Mac writer and the phone subscriber.
public enum CloudPushConstants {
    /// Placeholder; forks must use their own container.
    public static let defaultContainerID = "iCloud.com.freddai.companion"
    public static let zoneName = "FreddaiNotices"
    public static let recordType = "FreddaiNotice"
    public static let subscriptionPrefix = "freddai-notice-"
    public static let alertTitle = "Freddai"
    public static let alertSound = "default"
    public static let desiredKeys = ["kind", "thread", "pair"]
    public static let maxFieldLength = 128
}

/// What happened. Never conversation text or titles: Apple only sees kind + opaque ids.
public enum NoticeKind: String, CaseIterable, Sendable {
    case threadDone, threadFailed, needsApproval

    /// Fixed English alert text.
    public var alertBody: String {
        switch self {
        case .threadDone: return "A task finished"
        case .threadFailed: return "A task failed"
        case .needsApproval: return "A task needs your approval"
        }
    }
}

/// The only data stored in CloudKit. `name` is the record name (dedupe key).
public struct NoticeRecord: Equatable, Sendable {
    public let name: String
    public let pair: String
    public let kind: NoticeKind
    public let thread: String?

    public init(name: String, pair: String, kind: NoticeKind, thread: String?) {
        self.name = name; self.pair = pair; self.kind = kind; self.thread = thread
    }

    /// Exactly the CloudKit field names stored.
    public var fieldNames: [String] {
        var f = ["pair", "kind"]
        if thread != nil { f.append("thread") }
        return f
    }
}

public struct SubscriptionSpec: Equatable, Sendable {
    public let id: String
    public let recordType: String
    public let pair: String
    public let kind: NoticeKind
    public let firesOnCreationOnly: Bool
    public let alertTitle: String
    public let alertBody: String
    public let alertSound: String
    public let desiredKeys: [String]
    public let zoneName: String

    /// Predicate text, for documentation and logs.
    public var predicateDescription: String { "pair == \(pair) AND kind == \(kind.rawValue)" }

    init(pair: String, kind: NoticeKind, idOverride: String) {
        self.init(pair: pair, kind: kind, id: idOverride)
    }

    public init(pair: String, kind: NoticeKind) {
        self.init(pair: pair, kind: kind, id: SubscriptionSpec.id(pair: pair, kind: kind))
    }

    private init(pair: String, kind: NoticeKind, id: String) {
        self.id = id
        self.recordType = CloudPushConstants.recordType
        self.pair = pair
        self.kind = kind
        self.firesOnCreationOnly = true
        self.alertTitle = CloudPushConstants.alertTitle
        self.alertBody = kind.alertBody
        self.alertSound = CloudPushConstants.alertSound
        self.desiredKeys = CloudPushConstants.desiredKeys
        self.zoneName = CloudPushConstants.zoneName
    }

    public static func id(pair: String, kind: NoticeKind) -> String {
        "\(CloudPushConstants.subscriptionPrefix)\(pair)-\(kind.rawValue)"
    }
}

public enum CloudAccountStatus: Equatable, Sendable {
    case available, noAccount, restricted, couldNotDetermine, temporarilyUnavailable
}

public enum SaveOutcome: Equatable, Sendable { case created, alreadyExists }

public enum CloudPushError: Error, Equatable, CustomStringConvertible {
    case notAuthenticated
    case other(String)
    public var description: String {
        switch self {
        case .notAuthenticated: return "Not signed in to iCloud (CloudKit notAuthenticated)"
        case .other(let m): return m
        }
    }
}

public protocol CloudDatabase: Sendable {
    func accountStatus() async throws -> CloudAccountStatus
    func ensureZone() async throws
    func saveRecordIfAbsent(_ notice: NoticeRecord) async throws -> SaveOutcome
    func allSubscriptionIDs() async throws -> Set<String>
    func saveSubscription(_ spec: SubscriptionSpec) async throws
    func deleteSubscriptions(ids: [String]) async throws
}

/// Parses the payload of a CloudKit query-subscription push.
public enum NoticePayload {
    public static func parse(userInfo: [AnyHashable: Any]) -> (kind: NoticeKind, thread: String?, pair: String)? {
        guard let ck = userInfo["ck"] as? [AnyHashable: Any],
              let qry = ck["qry"] as? [AnyHashable: Any],
              let sid = qry["sid"] as? String, sid.hasPrefix(CloudPushConstants.subscriptionPrefix),
              let af = qry["af"] as? [AnyHashable: Any],
              let kindRaw = af["kind"] as? String, let kind = NoticeKind(rawValue: kindRaw),
              let pair = af["pair"] as? String
        else { return nil }
        return (kind, af["thread"] as? String, pair)
    }
}
