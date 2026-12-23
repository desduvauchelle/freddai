import CloudKit
import Foundation

/// Real CloudKit adapter (private database, custom zone). Needs the iCloud/CloudKit
/// entitlements; not exercised by tests.
public final class CloudKitDatabase: CloudDatabase, @unchecked Sendable {
    private let container: CKContainer
    private let db: CKDatabase
    private let zoneID: CKRecordZone.ID

    public init(containerID: String = CloudPushConstants.defaultContainerID) {
        container = CKContainer(identifier: containerID)
        db = container.privateCloudDatabase
        zoneID = CKRecordZone.ID(zoneName: CloudPushConstants.zoneName, ownerName: CKCurrentUserDefaultName)
    }

    private func map(_ error: Error) -> Error {
        if let ck = error as? CKError, ck.code == .notAuthenticated { return CloudPushError.notAuthenticated }
        return error
    }

    public func accountStatus() async throws -> CloudAccountStatus {
        do {
            switch try await container.accountStatus() {
            case .available: return .available
            case .noAccount: return .noAccount
            case .restricted: return .restricted
            case .temporarilyUnavailable: return .temporarilyUnavailable
            case .couldNotDetermine: return .couldNotDetermine
            @unknown default: return .couldNotDetermine
            }
        } catch { throw map(error) }
    }

    public func ensureZone() async throws {
        do { _ = try await db.save(CKRecordZone(zoneID: zoneID)) } catch { throw map(error) }
    }

    public func saveRecordIfAbsent(_ notice: NoticeRecord) async throws -> SaveOutcome {
        let record = CKRecord(recordType: CloudPushConstants.recordType,
                              recordID: CKRecord.ID(recordName: notice.name, zoneID: zoneID))
        record["pair"] = notice.pair as CKRecordValue
        record["kind"] = notice.kind.rawValue as CKRecordValue
        if let t = notice.thread { record["thread"] = t as CKRecordValue }
        do {
            let result = try await db.modifyRecords(saving: [record], deleting: [], savePolicy: .ifServerRecordUnchanged)
            for (_, r) in result.saveResults {
                if case .failure(let e) = r { throw e }
            }
            return .created
        } catch let e as CKError where e.code == .serverRecordChanged {
            return .alreadyExists
        } catch { throw map(error) }
    }

    public func allSubscriptionIDs() async throws -> Set<String> {
        do { return Set(try await db.allSubscriptions().map(\.subscriptionID)) } catch { throw map(error) }
    }

    public func saveSubscription(_ spec: SubscriptionSpec) async throws {
        let predicate = NSPredicate(format: "pair == %@ AND kind == %@", spec.pair, spec.kind.rawValue)
        let sub = CKQuerySubscription(recordType: spec.recordType, predicate: predicate,
                                      subscriptionID: spec.id,
                                      options: spec.firesOnCreationOnly ? [.firesOnRecordCreation] : [.firesOnRecordCreation, .firesOnRecordUpdate])
        sub.zoneID = zoneID
        let info = CKSubscription.NotificationInfo()
        info.title = spec.alertTitle
        info.alertBody = spec.alertBody
        info.soundName = spec.alertSound
        info.desiredKeys = spec.desiredKeys
        sub.notificationInfo = info
        do { _ = try await db.save(sub) } catch { throw map(error) }
    }

    public func deleteSubscriptions(ids: [String]) async throws {
        guard !ids.isEmpty else { return }
        do {
            let result = try await db.modifySubscriptions(saving: [], deleting: ids)
            for outcome in result.deleteResults.values {
                if case .failure(let error) = outcome { throw error }
            }
        } catch { throw map(error) }
    }
}
