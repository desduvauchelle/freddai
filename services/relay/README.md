# Freddai companion relay

An ephemeral encrypted mailbox service for paired Mac/iPhone devices. It has no provider integrations, account database, plaintext conversation access, or persistent message storage. Run **one replica** behind HTTPS; replicas do not share mailboxes. Restarting it discards in-flight messages. Clients report uncertain sends rather than replaying them automatically.

The deployed service is https://freddai-companion-relay-production.up.railway.app in the separate Railway project `freddai-companion-relay`. Railway terminates HTTPS and forwards to port 8787. The service uses the existing Railway workspace and incurs its normal hosting usage. `PORT=8787` is explicitly configured. Local Docker deployment: `docker build -t freddai-relay .` then supply `FREDDAI_RELAY_ADMIN_TOKEN` to the container (see admission below). Do not configure clients with an HTTP URL; the app accepts HTTPS origins only.

Each approved device has a random mailbox capability distinct from its end-to-end encryption key. Mailbox IDs are SHA-256 hashes of capabilities. Requests authenticate the capability over HTTPS; the relay never receives encryption keys or LAN bearer credentials. AES-256-GCM envelopes authenticate direction, device identity and request identity. Fresh nonces are generated with the OS RNG. Request expiry and durable mutation receipts on the Mac prevent replay across listener restarts. Revoked devices are checked again immediately before dispatch. The relay can observe traffic size, timing and mailbox identifiers and can drop messages. It cannot decrypt or forge authenticated device messages.

The Mac explicitly allows snapshot, start, reply, respond, action, composer, read, wake and desktop operations. Paired devices retain full existing desktop/terminal access; admission does not introduce device permission tiers. Pairing and credential exchange are **local only**, over the Mac's pinned private TLS authority. Codes expire after three minutes, allow at most five attempts, and require explicit Mac approval. The approval grant can be claimed once using the phone's independent 256-bit claim secret. Phone credentials are stored in iOS Keychain. The Mac registry is locked and stored with private filesystem permissions. No authentication credential is embedded in new iPhone builds; they retain this Mac's address and public TLS trust certificate. Initial discovery of other Macs is not implemented.

The server bounds message sizes, total retained ciphertext (64 MiB), mailbox counts, queue depths and request rates. Each mailbox permits 32 pending requests and retains up to 4096 total records, including completed replies for safe retries. Completed replies do not consume pending slots, so sequential file and dictation chunks can continue beyond 32 requests. Messages expire after 120 seconds; memory is swept every ten seconds. Body uploads are limited to eight at a time and 32 MiB globally. It keeps no payload/access logs. Avoid enabling proxy logs that capture authorization headers or bodies. A compromised relay can deny service; this personal relay is not a highly available service.

**Long-poll (optional, backward compatible).** `GET .../requests` and `GET .../responses/<id>` accept `?wait=<seconds>` (capped at 25). If nothing is available the relay holds the request until a request/response arrives or the wait ends, then answers exactly as without `wait` (`[]` / `202 {waiting:true}`). Holds are limited to 128 globally and 4 per mailbox/response id; beyond that, or when `wait` is absent, invalid or 0, the answer is immediate. `/health` reports `longPoll: true`. Clients that get instant empty answers to `wait` requests treat the relay as old and fall back to 1 s polling (`ev=relay.long_poll_unsupported`).

**Preview tunnel.** `GET /v1/tunnels/<mailbox>/<session>?role=mac|device` (WebSocket, `Authorization: Bearer <token>`, same auth as mailboxes; session is 64 hex) pairs one `mac` and one `device` socket and forwards binary messages verbatim (see `docs/preview-tunnel.md`). Close codes: 4408 peer did not arrive within 30 s, 4409 role already taken, 4400 text message, 4413 message over 1 MiB. Either side closing closes the other; 10 minutes without traffic closes the session. Limits: 4 sessions per mailbox, 64 sessions globally (including paired sessions); senders are paused when the peer's send buffer exceeds 4 MiB. Pending tunnel data is limited to 16 MiB globally and outgoing WebSocket buffers to 32 MiB globally. Upgrade attempts have a separate 120/minute/socket-address limit. Nothing about tunnels is logged. This adds the `ws` dependency, so the Docker build runs `npm ci --omit=dev`.

To configure the installed Mac without touching providers:

```sh
'/Applications/Freddai.app/Contents/MacOS/freddai-native' --companion-relay \
  "$HOME/Library/Application Support/com.freddai.desktop" \
  https://freddai-companion-relay-production.up.railway.app
```

Alternatively save the relay address in Mac Settings → iPhone connection. Connect a paired phone locally once after changing the address so it learns the new address. On a different network, the phone tries a local snapshot then the internet relay. Once the relay is selected, sends use it directly. An uncertain local mutation is never automatically retried over a second transport. The Mac must remain awake, online and logged in with the companion listener running; remote wake is not supported. Task-completion push notifications go through `/v1/push` (below).

Checks:

```sh
node --test services/relay/server.test.mjs
node services/relay/smoke.mjs https://freddai-companion-relay-production.up.railway.app
cargo test -p freddai-native --lib
```

The smoke test uses ephemeral synthetic device material and sends no user data or provider turns. Device pairing and cellular operation must still be accepted on the actual phone; relay transport tests alone do not establish that acceptance.

## Private relay admission

Production startup requires a 64-character lowercase hex `FREDDAI_RELAY_ADMIN_TOKEN`. Generate 32 random bytes; do not commit or print the token. Public hosting is available only through explicit `FREDDAI_RELAY_ALLOW_PUBLIC=1` when no administrative token is configured. `createRelay()` without a token is retained for isolated synthetic tests. Health reports `admission: restricted|public` and the protocol revision without revealing identifiers or credentials.

The hosting Mac stores `{ "origin": "https://your-relay", "token": "<administrative token>" }` in `<data-root>/companion/relay-admission.json`, mode 0600 inside the existing 0700 companion directory. Bind this credential to the exact HTTPS relay origin; it is never returned by pairing, snapshots or desktop commands. It is an administrative credential stored with the same filesystem boundary as the current device registry, not a migration of device keys to Keychain. Use a trusted configuration channel and avoid command-line arguments or logs containing the token.

An independent Mac worker renews the hashes of its approved mailbox capabilities through `POST /v1/admission` every 15 seconds. The route requires the administrative bearer token, accepts at most 16 hashes/2 KiB per call, and caps admission records at 1024. Each lease lasts 180 seconds. Registration is additive so independent hosts or synthetic diagnostics do not erase other devices. Devices removed from the Mac stop renewing; Mac-side revocation still blocks dispatch immediately. Expired leases reject requests/upgrades and close existing preview tunnels during sweeping. A relay restart starts with no admitted mailboxes and the Mac automatically restores them at its next renewal. A long-running command cannot stall renewal. An initial pairing can take up to one renewal interval to gain remote access; local pairing continues normally.

Rollout order: install/start the supporting Mac listener with its private configuration, then set the matching Railway variable and deploy the restricted relay. Existing phone/iPad/Android credentials and wire envelopes remain valid. Do not configure admission on a shared public relay without provisioning every intended host. The admin credential authorizes relay capacity only, never decryption or Mac commands. Initial local setup remains required on any additional hosting Mac.

The HTTPS smoke check can enroll an ephemeral synthetic mailbox when `FREDDAI_RELAY_SMOKE_ADMIN_TOKEN` is supplied privately through its environment. It first verifies unregistered admission is denied, then verifies encrypted request/response, 34 sequential upload chunks, and preview forwarding. It never reads real device credentials or contacts a real Mac/provider; the synthetic lease expires automatically.

Native readers independently enforce a 16 MiB response-body limit on iPhone/iPad, Android and Mac satellites, and a bounded sixteen-request batch on the host, before JSON parsing/decryption. Chunked responses are bounded too. Existing compression/decompression limits and replay receipts remain unchanged.

The rate limit uses the actual socket address rather than trusting caller-provided forwarding headers. Behind Railway this may be a shared proxy address; edge-level flood protection and proxy configuration remain a separate operational boundary.

## Push notifications

`POST /v1/push` (see `docs/companion-push.md`) sends an APNs alert when a Mac thread finishes, fails or needs approval. It requires the administrative bearer token (timing-safe, same as admission); mailbox tokens never authorize it. Configure all four of `FREDDAI_APNS_KEY_ID`, `FREDDAI_APNS_TEAM_ID`, `FREDDAI_APNS_PRIVATE_KEY` (PEM of the `.p8`; literal `\n` sequences are accepted) and `FREDDAI_APNS_TOPIC` (`com.freddai.companion`). A partial set fails startup naming the missing variable. Without them, or in public mode, the route returns 503 `Push not configured`; health reports `push: configured|unconfigured`.

The relay sees the device token, APNs environment, notification kind and an opaque thread id per push. Visible text is fixed English chosen from the kind; no conversation text reaches the relay. It stores nothing and logs nothing about pushes. Limits: 2 KiB body, 60 pushes/minute/socket address (separate from the request limit), 10 s APNs timeout. APNs `BadDeviceToken`/`Unregistered`/`DeviceTokenNotForTopic` map to 410 `unregistered` so the Mac clears the token; other APNs failures map to 502 `apns <status> <reason>`. The provider JWT (ES256) is reissued every 50 minutes over a reused HTTP/2 session per APNs host.
