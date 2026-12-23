# CloudKit push (no server, no APNs key)

**Status — Development delivery verified on 2026-12-18.** A physical iPad mini wrote one private notice. The paired iPhone found the matching CloudKit record ID in Notification Center after the app went into the background. Production and the Mac sender remain unverified. The iOS native shell uses the Swift package in `apps/native/cloud-push/`. The Mac companion uses the Rust writer in `companion_cloudpush.rs`. Both require signed CloudKit entitlements.

## Idea

The Mac saves a tiny record into the user's own CloudKit **private** database. The iPhone/iPad has created CloudKit query subscriptions whose notification info makes Apple send a visible alert. No developer-run server, no APNs key; Apple sees only `kind` and opaque ids.

## Design

- Container `iCloud.com.freddai.companion`, private zone `FreddaiNotices`, record type `FreddaiNotice`. Only `pair` and `kind` require queryable indexes.
- Fields: `pair` (pairing/device id), `kind` (`threadDone` | `threadFailed` | `needsApproval`), `thread` (optional opaque id). No conversation text, no titles, ever.
- Alert: title "Freddai", sound default, fixed English body per kind: "A task finished" / "A task failed" / "A task needs your approval".
- One subscription per (pair, kind): id `freddai-notice-<pair>-<kind>`, predicate `pair == <pair> AND kind == <kind>`, fires on creation only, desired keys `kind, thread, pair`. Per-kind subscriptions give fixed alert text; per-pair ones make unpairing a delete.
- `CloudKitDatabase` uses Apple's private database. `FakeCloud` models separate accounts and devices in memory. The fake models device-specific subscriptions and cannot establish real account-wide behavior.
- `PhoneSubscriber.reconcile(pairs:previousPairs:)` returns `.iCloudUnavailable` if the account is unavailable. It requests permission only for an active pairing. On denial or unpair, it removes only the exact subscription IDs for current and previous local pairs. The native shell retains those opaque IDs across partial failures for retry. An account-wide listing alone never establishes ownership.
- `MacNoticeWriter.post(pair:kind:thread:eventID:)`: validates input, checks iCloud, ensures zone, record name = `notice-` + first 32 hex of SHA256(`pair|kind|thread|eventID`), so the same event posted twice (window and host) yields `.duplicate`. Errors become `.failed(message)`; every outcome logs `cloudpush.post outcome=... kind=...`.
- `NoticePayload.parse(userInfo:)` reads the CloudKit query payload (`ck.qry.af/sid`); returns nil for non-CloudKit (e.g. relay) payloads.
- Failures are loud: no silent fallback to another push path.

## Constraints

- Mac and phone must use the **same iCloud account** (private database). Different accounts get nothing (tested).
- Open-source forks must use their own Apple team and their own container id.
- The physical devices saw pre-existing subscriptions. After scoping cleanup to locally owned pair IDs, both reported three active subscriptions with no further deletions. Verify alert counts when one Mac publishes to multiple devices sharing an account before claiming device-specific delivery.

## Signing and rollout

1. Create the CloudKit container `iCloud.com.freddai.companion` in the developer portal.
2. Enable iCloud + CloudKit on App IDs `com.freddai.companion` and `com.freddai.desktop`.
3. Generate a Developer ID provisioning profile for `com.freddai.desktop` with iCloud, and embed it as `Contents/embedded.provisionprofile` in the signing step of `scripts/install-macos.sh`.
4. Use `FREDDAI_IOS_CLOUDKIT=1 FREDDAI_IOS_CLOUDKIT_ENV=Development` with the iOS installer for development. Check the signed entitlements and embedded profile. The Developer ID Mac profile permits Production only. Keep it outside the automatic signing directory during development. For production set `FREDDAI_MAC_PROVISIONING_PROFILE` to the verified profile and use `FREDDAI_IOS_CLOUDKIT_ENV=Production` with the iOS flag enabled.
5. Create the record type and subscriptions in Development. Check for three subscriptions per pair and verify a harmless notice on a physical phone before reviewing the deployment diff. Deploy only verified notification schema changes.
6. Verify on a real Mac and iPhone (same Apple ID): alert shown with app closed, no duplicate, unpair stops alerts.

The phone reports its registration through `cloud_push`. Only active subscriptions supply a pair ID. The Mac writes once per event and pair. It prunes notices older than an hour on subsequent posts, so idle accounts may retain older notices. Devices without a CloudKit registration may still use the existing relay path. A failed CloudKit write is never retried through the relay.

For rollback, rebuild without the iOS flag and without a Mac profile in either signing location. Reconcile device registrations and verify the signed entitlements. This does not delete the container or production schema.

## How to run tests

`cd apps/native/cloud-push && swift test`

For an explicitly authorized physical test, both signed companion apps must use Development. The debug sender accepts a different device's opaque pair ID in `FREDDAI_CK_PROBE_PAIR` and writes a deterministic `threadDone` notice with no thread or conversation text. Launch the receiver with `-verify-cloud-probe` before dismissing the notification. The `cloudpush.state` diagnostic reports `delivered` only for a matching Notification Center record ID. A `savedOnly` result establishes storage but cannot distinguish a missed alert from one already cleared. These checks do not verify the Rust writer or prove the user saw a banner.
