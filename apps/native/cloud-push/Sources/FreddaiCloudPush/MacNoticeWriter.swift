import CryptoKit
import Foundation

public enum PostResult: Equatable, Sendable {
    case posted(String)
    case duplicate
    case iCloudUnavailable(CloudAccountStatus)
    case invalid(String)
    case failed(String)
}

/// Mac side: writes one small record per event; CloudKit pushes it to subscribed phones.
public struct MacNoticeWriter: Sendable {
    let db: CloudDatabase
    let log: @Sendable (String) -> Void

    public init(db: CloudDatabase, logger: @escaping @Sendable (String) -> Void = { _ in }) {
        self.db = db; self.log = logger
    }

    public static func recordName(pair: String, kind: NoticeKind, thread: String?, eventID: String) -> String {
        let digest = SHA256.hash(data: Data("\(pair)|\(kind.rawValue)|\(thread ?? "")|\(eventID)".utf8))
        return "notice-" + String(digest.map { String(format: "%02x", $0) }.joined().prefix(32))
    }

    public func post(pair: String, kind: NoticeKind, thread: String?, eventID: String) async -> PostResult {
        let result = await run(pair: pair, kind: kind, thread: thread, eventID: eventID)
        let outcome: String
        switch result {
        case .posted: outcome = "posted"
        case .duplicate: outcome = "duplicate"
        case .iCloudUnavailable(let s): outcome = "icloud_unavailable status=\(s)"
        case .invalid(let m): outcome = "invalid reason=\(m)"
        case .failed(let m): outcome = "failed error=\(m)"
        }
        log("cloudpush.post outcome=\(outcome) kind=\(kind.rawValue)")
        return result
    }

    private func run(pair: String, kind: NoticeKind, thread: String?, eventID: String) async -> PostResult {
        let max = CloudPushConstants.maxFieldLength
        guard (1...max).contains(pair.count) else { return .invalid("pair length") }
        guard (1...max).contains(eventID.count) else { return .invalid("eventID length") }
        if let t = thread, !(1...max).contains(t.count) { return .invalid("thread length") }
        do {
            let status = try await db.accountStatus()
            guard status == .available else { return .iCloudUnavailable(status) }
            try await db.ensureZone()
            let name = Self.recordName(pair: pair, kind: kind, thread: thread, eventID: eventID)
            switch try await db.saveRecordIfAbsent(NoticeRecord(name: name, pair: pair, kind: kind, thread: thread)) {
            case .created: return .posted(name)
            case .alreadyExists: return .duplicate
            }
        } catch {
            return .failed(String(describing: error))
        }
    }
}
