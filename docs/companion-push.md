# Companion push notifications (APNs through the relay)

Scope: iPhone and iPad. The production relay requires Apple Push Notification service provider credentials.

## Goal

When a thread on the Mac finishes, fails, or needs approval, the paired phone can get a
system push notification even when the companion app is closed. Scheduled routines use
their own notification policy and also work with the Mac window closed while the host is running.
Tapping a push with an associated thread opens it in the companion app.

## Privacy posture

The relay stays a dumb pipe that never sees conversation text. The push payload carries
only a notification *kind* and an opaque thread id. Visible text is fixed English chosen
by the relay from the kind (`"A task finished"` etc.), never free text from the Mac. The
relay learns, per push, the device token and the timing. The Mac holds device tokens; the
relay stores nothing (stateless as today). Rich text (thread titles) via an encrypted
envelope decrypted by a Notification Service Extension is a later phase, not v1.

## Flow

1. Phone: on first successful snapshot after launch, request notification permission and
   `registerForRemoteNotifications`. iOS returns a device token.
2. Phone → Mac (existing encrypted channel, LAN or relay): composer op `push_token`.
3. Mac stores the token on the paired `Device` record in `companion/devices.json`.
4. The Mac webview handles interactive thread events through `companion_push_notify`. The
   detached Mac host reads a separate phone cursor on the routine notification outbox, honoring
   the routine policy and the master and per-kind phone settings. An **Important only** run that
   reports `No important updates.` queues no alert. Routine pushes are attempted independently
   of macOS alerts. A failed attempt is logged and surfaced once for each distinct error per host
   session. The host does not replay acknowledged attempts or old notices.
5. Mac → relay: `POST /v1/push` with the relay admin bearer token (the same credential the
   admission worker reads from `companion/relay-admission.json`).
6. Relay → APNs over HTTP/2 with an ES256 provider JWT.
7. Phone shows the notification. On tap, the native shell emits `selectThread { id }` to
   JS; if JS is not up yet it buffers the id and JS pulls it with
   `consumePendingNotification` after mount.

## Wire shapes

### Phone → Mac: composer op `push_token`

Route `/v1/composer`, body `{ "operation": "push_token", "input": {...} }` through the
existing `companion_composer` command / `native-client.composer`. Must be added to the
allow-list in `apps/native/src-tauri/src/companion_operations.rs`.

```json
{ "platform": "ios", "token": "<hex, 1..256 chars, lowercase>", "environment": "sandbox" | "production" }
```

`{"platform":"ios","token":null}` unregisters. Result: `{ "registered": true|false }`.
Validation errors are returned as the usual `{"error": "..."}` with a field-level message
(`"push_token.token must be lowercase hex"`).

`environment` is the APNs environment the build was signed for: `development`
entitlement → `sandbox`, `production` entitlement → `production`. The phone reads
`aps-environment` from the embedded provisioning profile; if that cannot be read it uses
`sandbox` for `#if DEBUG` builds and `production` otherwise.

### Device record (Mac, `companion_pairing.rs`)

```rust
#[serde(default)] pub push: Option<PushRegistration>
pub struct PushRegistration { pub platform: String, pub token: String, pub environment: String, pub updated_at: u64 }
```

`status()` additionally exposes `"push": true|false` per device so Settings can show it.

### Mac → relay: `POST /v1/push`

Headers: `Authorization: Bearer <relay admin token>`, `Content-Type: application/json`.
Body (≤ 2 KiB):

```json
{
  "platform": "ios",
  "token": "<hex device token>",
  "environment": "sandbox" | "production",
  "kind": "threadDone" | "threadFailed" | "needsApproval",
  "thread": "<opaque thread id, ≤ 128 chars>" | null
}
```

Responses:

| Status | Body | Meaning |
|---|---|---|
| 200 | `{ "ok": true, "apnsId": "<apns-id header>" }` | accepted by APNs |
| 400 | `{ "error": "<field> ..." }` | invalid body (names the field) |
| 401 | `{ "error": "Unauthorized" }` | bad/missing admin token |
| 410 | `{ "error": "unregistered" }` | APNs said `BadDeviceToken`/`Unregistered`/`DeviceTokenNotForTopic`. Mac must clear the stored token. |
| 429 | `{ "error": "Rate limited" }` | over 60 pushes/min per socket address |
| 503 | `{ "error": "Push not configured" }` | relay has no APNs key in its environment |
| 502 | `{ "error": "apns <status> <reason>" }` | any other APNs failure |

Relay builds the APNs request itself:

- URL `https://api.push.apple.com/3/device/<token>` (production) or
  `https://api.sandbox.push.apple.com/3/device/<token>` (sandbox). HTTP/2, Node `http2`.
- Headers: `authorization: bearer <jwt>`, `apns-topic: <FREDDAI_APNS_TOPIC>`,
  `apns-push-type: alert`, `apns-priority: 10`, `apns-expiration: now+3600`,
  `apns-collapse-id: <thread>` (first 64 bytes, only when there is a thread).
- A routine that fails before opening a thread sends `thread: null`. Its alert opens the app
  without navigating to a thread, and the APNs alert omits the thread grouping identifier.
- Payload:

```json
{
  "aps": { "alert": { "title": "Freddai", "body": "<text by kind>" }, "sound": "default", "thread-id": "<thread>" },
  "freddai": { "v": 1, "kind": "<kind>", "thread": "<thread>" }
}
```

Text by kind: `threadDone` → "A task finished", `threadFailed` → "A task failed",
`needsApproval` → "A task needs your approval".

- JWT: ES256, `{ "alg": "ES256", "kid": KEY_ID }`, claims `{ "iss": TEAM_ID, "iat": now }`,
  signed with Node `crypto.sign("sha256", data, { key, dsaEncoding: "ieee-p1363" })`.
  Cached and reissued every 50 minutes.
- Relay env: `FREDDAI_APNS_KEY_ID`, `FREDDAI_APNS_TEAM_ID`, `FREDDAI_APNS_PRIVATE_KEY`
  (PEM text of the `.p8`, newlines allowed as `\n`), `FREDDAI_APNS_TOPIC`
  (`com.freddai.companion`). All four present → push configured. `/health` reports
  `push: "configured" | "unconfigured"`.
- `createRelay(options)` accepts `options.apns` for tests: `{ send: async (req) => ({status, apnsId, reason}) }`
  replaces the real HTTP/2 client. Nothing about pushes is logged.

### Mac command `companion_push_notify`

```ts
invoke<PushReport>("companion_push_notify", { kind, threadId })
type PushReport = { sent: number; skipped: number; failures: { device: string; error: string }[] }
```

Rust module `apps/native/src-tauri/src/companion_push.rs` (macOS-gated like
`companion_relay`): `pub fn notify(root: &Path, kind: &str, thread: &str) -> Result<PushReport, String>`.

- Reads the registry via `pairing::edit` (relay URL + devices).
- No relay URL, or no admission file for that origin → `Err("Phone push needs the relay admission credential (companion/relay-admission.json)")`.
- No device with a push registration → `Ok { sent: 0, skipped: n }` (not an error).
- One POST per registered device; reqwest blocking, connect 5 s, total 10 s, no redirects.
- HTTP 410 → clear that device's `push` via `pairing::edit`, record a failure
  `"token unregistered, phone must reconnect"`.
- Other non-200 → failure with the relay's `error` string. Never silent.
- Also refuses with `Err("Phone push is off in notification settings")` if
  `notifications::load_settings(root).phone_push` is false, so the gate holds even if a
  caller forgets.

### Notification setting

`NotificationSettings.phone_push: bool`, default `true` (camelCase `phonePush` in TS).
Toggle in `packages/app/src/desktop/NotificationSettings.tsx` next to
`phonePush`: label "Also notify my iPhone", help text "Sends a push to paired
phones when a task finishes, fails or needs approval. The relay only sees which kind."

### Webview behaviour

In `useNotificationEngine.ts`, for every notification produced by
`deriveThreadNotifications` with kind `threadDone | threadFailed | needsApproval`, when
`settings.phonePush` is true: call `companion_push_notify` regardless of window focus or
active thread. On rejection, show a toast "Phone notification failed: <reason>" once per
distinct reason per session and `console.error` the full report. A report with
`failures.length > 0` is treated the same way (toast with the first failure).

### iOS native shell

New plugin commands (Swift `NativeShellPlugin`, Rust `plugins/native-shell/src/lib.rs`
+ `build.rs` COMMANDS, JS `native-shell.ts`):

- `registerForPush()` → requests `UNUserNotificationCenter` authorization
  (`.alert, .sound, .badge`) then `UIApplication.shared.registerForRemoteNotifications()`.
  Resolves `{ "granted": bool }`. Denied permission resolves `granted:false`, no event.
- Event `pushToken` `{ token: string (lowercase hex), environment: "sandbox"|"production" }`
  emitted from `application(_:didRegisterForRemoteNotificationsWithDeviceToken:)`.
- Event `pushTokenError` `{ message: string }` from
  `application(_:didFailToRegisterForRemoteNotificationsWithError:)`.
- `consumePendingNotification()` → `{ thread: string | null }`; returns and clears a
  thread id from a notification tapped before JS attached listeners.
- `UNUserNotificationCenterDelegate` set by the plugin: `willPresent` shows
  `[.banner, .sound]` in the foreground; `didReceive` reads `userInfo.freddai.thread`,
  emits `selectThread { id }` and also stores it as pending.

The delegate methods are added at runtime to the app's existing `UIApplicationDelegate`
class (tao owns it; there is no custom AppDelegate). If the class already implements the
selector, chain to the original implementation.

Entitlement: `aps-environment` = `development` must be present in the generated
`gen/apple/freddai-native_iOS/freddai-native_iOS.entitlements`. `gen/apple` is untracked,
so the durable source is a tracked custom XcodeGen template referenced from
`tauri.ios.conf.json` (`bundle.iOS.template`), with
`entitlements: { path: ..., properties: { aps-environment: development } }`. No
`UIBackgroundModes` are needed for alert pushes.

### JS companion client (`packages/app/src/mobile/native-client.ts`, `MobileApp.tsx`)

- After the first successful `snapshot()` per launch: `registerForPush()`.
- On `pushToken`: `composer("push_token", { platform: "ios", token, environment })`.
  Remember the last token+environment sent in `localStorage` (`freddai.push.sent`) and
  re-send only when it differs or is older than 24 h.
- Denied iOS authorization, APNs registration failure, and token registration failures show
  up in the companion's error surface. For denied authorization, use **Settings → Notifications →
  Freddai → Allow Notifications** and reopen Freddai. Enable **Lock Screen** there to see alerts
  while locked.
- On mount: `consumePendingNotification()` → if `thread`, `openThreadSheet(thread)`.

## Operations

Relay (Railway project `freddai-companion-relay`): add the four `FREDDAI_APNS_*`
variables and redeploy. The APNs key is created in the Apple Developer portal under
Certificates, Identifiers & Profiles → Keys → "+", enable Apple Push Notifications
service, download the `.p8` once, note the Key ID. Team ID is `BSH2UEDLU5`. The App ID
`com.freddai.companion` needs the Push Notifications capability; Xcode automatic signing
adds it when the entitlement is present.

## Checks

- Relay: `node --test services/relay/server.test.mjs`.
- Mac: `cargo test -p freddai-native --lib companion` and `--lib notifications`.
- Webview: `pnpm --filter @freddai/app vitest run src/desktop/notifications src/desktop/NotificationSettings.test.tsx`,
  `pnpm typecheck`, eslint on touched files.
- iOS: `pnpm --filter @freddai/native tauri ios build --debug --ci --target aarch64-sim`
  (compiles the Swift plugin), then physical install per AGENTS.md.

### Physical signing verification

The install and distribution scripts regenerate the Xcode project from the tracked
template before building, to remove stale simulator/no-sign settings.
`scripts/verify-ios-push.py <Freddai.app>` checks the signed entitlement against the
embedded profile; unsigned or push-ineligible bundles cannot be installed through
the install script. The installer terminates the previous companion instance on
launch so verification uses the new executable.

If Xcode reports “No Accounts” or a profile without Push Notifications, sign in via
Xcode Settings → Accounts, enable Push Notifications for `com.freddai.companion`,
and refresh its provisioning profile. Do not strip the entitlement to bypass this
error: that recreates the registration failure. Relay APNs credentials and deployment
remain necessary separately from successful device registration.
