import XCTest
@testable import FreddaiCloudPush

final class StubPermission: NotificationPermissionProvider, @unchecked Sendable {
    var current: PermissionStatus
    var grantOnRequest: Bool
    private(set) var requests = 0
    init(_ s: PermissionStatus, grant: Bool = true) { current = s; grantOnRequest = grant }
    func status() async -> PermissionStatus { current }
    func request() async -> Bool { requests += 1; return grantOnRequest }
}

final class LogBox: @unchecked Sendable {
    private let lock = NSLock(); private var _l: [String] = []
    func add(_ s: String) { lock.lock(); _l.append(s); lock.unlock() }
    var lines: [String] { lock.lock(); defer { lock.unlock() }; return _l }
}

final class CloudPushTests: XCTestCase {
    let cloud = FakeCloud()
    var phone: FakeCloud.Database { cloud.database(account: "A", device: "iphone") }
    var mac: FakeCloud.Database { cloud.database(account: "A", device: "mac") }
    func subscriber(_ p: StubPermission = StubPermission(.authorized), db: CloudDatabase? = nil) -> PhoneSubscriber {
        PhoneSubscriber(db: db ?? phone, permission: p)
    }
    func writer(_ log: LogBox = LogBox(), db: CloudDatabase? = nil) -> MacNoticeWriter {
        MacNoticeWriter(db: db ?? mac, logger: { log.add($0) })
    }

    func testPairing() async {
        let state = await subscriber().reconcile(pairs: ["p1"])
        XCTAssertEqual(state, .active(subscribed: 3, created: 3, deleted: 0))
        XCTAssertEqual(cloud.subscriptionIDs(account: "A", device: "iphone").count, 3)
        let r = await writer().post(pair: "p1", kind: .threadDone, thread: "t-9", eventID: "e1")
        guard case .posted = r else { return XCTFail("\(r)") }
        let alerts = cloud.alerts(for: "iphone")
        XCTAssertEqual(alerts.count, 1)
        XCTAssertEqual(alerts.first?.body, "A task finished")
        XCTAssertEqual(alerts.first?.title, "Freddai")
        XCTAssertEqual(alerts.first?.thread, "t-9")
        XCTAssertTrue(cloud.alerts(for: "mac").isEmpty)
    }

    func testExistingPairs() async {
        _ = await subscriber().reconcile(pairs: ["p1"])
        let before = cloud.subscriptionWrites
        let s = await subscriber().reconcile(pairs: ["p1", "p2"])
        XCTAssertEqual(s, .active(subscribed: 6, created: 3, deleted: 0))
        XCTAssertEqual(cloud.subscriptionWrites - before, 3)
        let again = cloud.subscriptionWrites
        let s2 = await subscriber().reconcile(pairs: ["p1", "p2"])
        XCTAssertEqual(s2, .active(subscribed: 6, created: 0, deleted: 0))
        XCTAssertEqual(cloud.subscriptionWrites, again)
    }

    func testUnpair() async throws {
        try await phone.saveSubscription(SubscriptionSpec(pair: "x", kind: .threadDone).withID("other-app-sub"))
        _ = await subscriber().reconcile(pairs: ["p1", "p2"])
        let s = await subscriber().reconcile(pairs: ["p2"], previousPairs: ["p1", "p2"])
        XCTAssertEqual(s, .active(subscribed: 3, created: 0, deleted: 3))
        let ids = cloud.subscriptionIDs(account: "A", device: "iphone")
        XCTAssertFalse(ids.contains(SubscriptionSpec.id(pair: "p1", kind: .threadDone)))
        XCTAssertTrue(ids.contains("other-app-sub"))
        _ = await writer().post(pair: "p1", kind: .threadDone, thread: nil, eventID: "e")
        XCTAssertTrue(cloud.alerts(for: "iphone").isEmpty)
        _ = await writer().post(pair: "p2", kind: .needsApproval, thread: nil, eventID: "e")
        XCTAssertEqual(cloud.alerts(for: "iphone").map(\.body), ["A task needs your approval"])
    }

    func testSharedListingPreservesOtherInstallOnRegistrationDenialAndUnpair() async throws {
        let foreign = SubscriptionSpec(pair: "tablet", kind: .threadDone)
        try await phone.saveSubscription(foreign)
        let expected: Set<String> = [foreign.id]
        let active = await subscriber().reconcile(pairs: ["phone"])
        XCTAssertEqual(active, .active(subscribed: 3, created: 3, deleted: 0))
        _ = await subscriber(StubPermission(.denied)).reconcile(pairs: ["phone"])
        XCTAssertEqual(cloud.subscriptionIDs(account: "A", device: "iphone"), expected)
        _ = await subscriber().reconcile(pairs: ["phone"])
        let permission = StubPermission(.notDetermined)
        let removed = await subscriber(permission).reconcile(pairs: [], previousPairs: ["phone"])
        XCTAssertEqual(removed, .active(subscribed: 0, created: 0, deleted: 3))
        XCTAssertEqual(permission.requests, 0)
        XCTAssertEqual(cloud.subscriptionIDs(account: "A", device: "iphone"), expected)
    }

    func testDedup() async {
        _ = await subscriber().reconcile(pairs: ["p1"])
        let w = writer()
        let a = await w.post(pair: "p1", kind: .threadFailed, thread: "t", eventID: "e1")
        let b = await w.post(pair: "p1", kind: .threadFailed, thread: "t", eventID: "e1")
        guard case .posted = a else { return XCTFail("\(a)") }
        XCTAssertEqual(b, .duplicate)
        XCTAssertEqual(cloud.alerts(for: "iphone").count, 1)
        _ = await w.post(pair: "p1", kind: .threadFailed, thread: "t", eventID: "e2")
        XCTAssertEqual(cloud.alerts(for: "iphone").count, 2)
        XCTAssertEqual(cloud.alerts(for: "iphone").first?.body, "A task failed")
    }

    func testDeniedPermission() async {
        _ = await subscriber().reconcile(pairs: ["p1"])
        XCTAssertEqual(cloud.subscriptionIDs(account: "A", device: "iphone").count, 3)
        let denied = await subscriber(StubPermission(.denied)).reconcile(pairs: ["p1"])
        XCTAssertEqual(denied, .permissionDenied)
        XCTAssertTrue(cloud.subscriptionIDs(account: "A", device: "iphone").isEmpty)

        let c2 = FakeCloud()
        let db2 = c2.database(account: "A", device: "iphone")
        let no = StubPermission(.notDetermined, grant: false)
        let r1 = await PhoneSubscriber(db: db2, permission: no).reconcile(pairs: ["p1"])
        XCTAssertEqual(r1, .permissionDenied)
        XCTAssertEqual(no.requests, 1)
        XCTAssertTrue(c2.subscriptionIDs(account: "A", device: "iphone").isEmpty)
        let yes = StubPermission(.notDetermined, grant: true)
        let r2 = await PhoneSubscriber(db: db2, permission: yes).reconcile(pairs: ["p1"])
        XCTAssertEqual(r2, .active(subscribed: 3, created: 3, deleted: 0))
    }

    func testMissingICloud() async {
        cloud.setAccountStatus(.noAccount, device: "iphone")
        let s = await subscriber().reconcile(pairs: ["p1"])
        XCTAssertEqual(s, .iCloudUnavailable(.noAccount))
        XCTAssertTrue(cloud.subscriptionSpecs(account: "A").isEmpty)

        cloud.setAccountStatus(.noAccount, device: "mac")
        let log = LogBox()
        let r = await writer(log).post(pair: "p1", kind: .threadDone, thread: nil, eventID: "e")
        XCTAssertEqual(r, .iCloudUnavailable(.noAccount))
        XCTAssertTrue(cloud.records(account: "A").isEmpty)
        XCTAssertEqual(log.lines.count, 1)
        XCTAssertTrue(log.lines[0].hasPrefix("cloudpush.post outcome=icloud_unavailable"))
    }

    func testDifferentAccounts() async {
        _ = await subscriber().reconcile(pairs: ["p1"])
        let macB = cloud.database(account: "B", device: "macB")
        let r = await writer(db: macB).post(pair: "p1", kind: .threadDone, thread: nil, eventID: "e")
        guard case .posted = r else { return XCTFail("\(r)") }
        XCTAssertTrue(cloud.alerts(for: "iphone").isEmpty, "Different Apple ID: no delivery")
    }

    func testMultiDevice() async {
        _ = await subscriber().reconcile(pairs: ["p1"])
        let ipad = cloud.database(account: "A", device: "ipad")
        _ = await subscriber(db: ipad).reconcile(pairs: ["p1"])
        _ = await writer().post(pair: "p1", kind: .threadDone, thread: nil, eventID: "e")
        XCTAssertEqual(cloud.alerts(for: "iphone").count, 1)
        XCTAssertEqual(cloud.alerts(for: "ipad").count, 1)
    }

    func testPayloadParse() {
        let real: [AnyHashable: Any] = [
            "aps": ["alert": ["title": "Freddai", "body": "A task finished"], "sound": "default"],
            "ck": ["ckuserid": "_abc", "qry": ["sid": "freddai-notice-p1-threadDone", "fo": 1, "rid": "notice-x",
                   "zid": "FreddaiNotices", "dbs": 1,
                   "af": ["kind": "threadDone", "thread": "t-1", "pair": "p1"]]],
        ]
        let p = NoticePayload.parse(userInfo: real)
        XCTAssertEqual(p?.kind, .threadDone)
        XCTAssertEqual(p?.thread, "t-1")
        XCTAssertEqual(p?.pair, "p1")
        let relay: [AnyHashable: Any] = ["aps": ["alert": "hi"], "freddai": ["thread": "t"]]
        XCTAssertNil(NoticePayload.parse(userInfo: relay))
    }

    func testPrivacy() async {
        let rec = NoticeRecord(name: "n", pair: "p", kind: .threadDone, thread: "t")
        XCTAssertEqual(Set(rec.fieldNames), ["pair", "kind", "thread"])
        XCTAssertEqual(Set(Mirror(reflecting: rec).children.compactMap(\.label)), ["name", "pair", "kind", "thread"])
        let allowed: Set<String> = ["A task finished", "A task failed", "A task needs your approval"]
        for k in NoticeKind.allCases {
            let s = SubscriptionSpec(pair: "p", kind: k)
            XCTAssertTrue(allowed.contains(s.alertBody))
            XCTAssertEqual(s.alertTitle, "Freddai")
            XCTAssertEqual(s.desiredKeys, ["kind", "thread", "pair"])
            XCTAssertTrue(s.firesOnCreationOnly)
            XCTAssertEqual(s.id, "freddai-notice-p-\(k.rawValue)")
        }
        _ = await subscriber().reconcile(pairs: ["p1"])
        _ = await writer().post(pair: "p1", kind: .threadDone, thread: "t", eventID: "e")
        XCTAssertTrue(allowed.contains(cloud.alerts(for: "iphone")[0].body))
    }

    func testValidation() async {
        let r = await writer().post(pair: "p", kind: .threadDone, thread: String(repeating: "x", count: 129), eventID: "e")
        guard case .invalid = r else { return XCTFail("\(r)") }
    }
}

extension SubscriptionSpec {
    func withID(_ id: String) -> SubscriptionSpec { SubscriptionSpec(pair: pair, kind: kind, idOverride: id) }
}
