# Build queue

Many agent threads share one checkout, one `target/` dir, one `gen/apple` dir and a few simulators and devices. `scripts/buildq.py` is the shared queue that stops them colliding. You do not call it for normal work: the entry scripts do it for you, so keep typing `pnpm native:install`, `pnpm ios:install`, `bash scripts/ios-sim-fixture.sh`, `bash scripts/test-ios-layout.sh`.

## What is queued

| Entry point | Kind | Keys | Resources |
|---|---|---|---|
| `pnpm native:install` | `macos-install` | profile, target triple, signing identity, timestamp | `cargo-release`, `mac-bundle`, `mac-install` |
| `pnpm native:install` (relaunch step) | lease | | `mac-relaunch` |
| `pnpm ios:install` (listener restart) | lease | | `companion-listener` |
| `pnpm ios:install` (build step) | `ios-device-build` | profile, target, export, team, fixture=0 | `ios-gen` |
| `scripts/ios-sim-fixture.sh` | `ios-sim-build` | profile, target, every `VITE_COMPANION_FIXTURE*` value | `ios-gen` |
| `scripts/test-ios-layout.sh` (lease) | iPad simulator + `ios-layout-tests` | | `sim:<udid>` |
| `scripts/test-ios-widgets.sh` (lease) | `FREDDAI_SIM_DEVICE` + `ios-widget-tests` | | `sim:<udid>` |
| `scripts/tests/nav-bench/run.sh` (lease) | both sims + `ios-nav-bench` | | `sim:<udid>` x2 |
| `scripts/tests/voice-replay/run.sh` (lease) | `cargo test --release` | | `cargo-release` |
| `pnpm ios:install` (per device) | lease | | `device:<udid>` |

Rules: identical requests (same kind, keys, inputs, resources, command) are batched into ONE run. Groups that share a resource run one at a time, FIFO. A result is reused with no build when the content fingerprint of the inputs (committed + uncommitted + untracked changes) is unchanged and the recorded artifacts still hash the same. If inputs change while a build runs, it rebuilds; it never serves a drifted build.

Stays parallel and unqueued: `tsc`, `vitest` (capped at 4 workers, `VITEST_MAX_WORKERS=n` to change), `cargo test -p freddai-core`, debug `cargo` builds.

## Reading the result

The waiter streams the build log, prints heartbeats, and ends with a `== buildq result ==` block: `status`, `ticket`, `build`, `reused`, `batch`, `fingerprint`, `artifact:` lines, `note:` lines (signing identity, team, archs, build-sha), `log:`.

Exit codes: 0 ok; the build command's own code on failure; 124 wait timeout; 125 build timeout; 130 cancelled; 75 inputs kept drifting (stop editing the tree, rerun); 70 runner crashed. `pnpm native:install` additionally exits 3 when a call kept the relaunch from happening (the new build IS installed).

**Relaunch is separate from the build.** The queued build only builds, signs and installs; it never relaunches, so waiting for a call cannot eat the build timeout and a failed relaunch is not recorded as a failed build. After the result block the script prints exactly one of `relaunch: done (pid N)`, `relaunch: not needed` (a window already runs the installed executable, so N batched waiters cause one relaunch), `relaunch: skipped (FREDDAI_NO_RELAUNCH=1)` or `relaunch: FAILED ...` (the new build is installed either way). Preview it with `bash scripts/install-macos.sh --relaunch --dry-run`. `FREDDAI_NO_RELAUNCH` does not change the build, so it no longer causes a second build. `pnpm ios:install` exits 4 if any device FAILED or was UNAVAILABLE.

Run long installs as background tasks so the thread is woken when the waiter exits, then read the block. `pnpm buildq:status` (or `python3 scripts/buildq.py status`) shows queued tickets, running builds and leases. `python3 scripts/buildq.py events` shows recent events.

## Simulators

- The queue owns a shared pool (one iPhone, one iPad; see `buildq.py sim-pool show`). Pool sims are reserved turn by turn, not owned by a thread; inside a lease the scripts verify the lease really holds the simulator (`lease-holds`) before using it. Never `simctl boot` or create your own named simulators.
- `ios-sim-fixture.sh` standalone leases an iPhone for `FREDDAI_SIM_HOLD_SECS` (default 1200 s), installs the fixture app and prints the lease id, expiry and the commands: `python3 scripts/buildq.py release <id>` when done, `python3 scripts/buildq.py renew --hold-timeout 1200 <id>` to extend. Inside a lease (the test scripts) it reuses that simulator.
- Turns are exclusive: another thread asking for the same simulator waits (`--wait-timeout`). Simulators the queue booted are shut down after ~10 minutes idle (`FREDDAI_BUILDQ_SIM_IDLE_SECS`, `FREDDAI_BUILDQ_KEEP_SIM=1` to keep).
- `FREDDAI_SIM_DEVICE=<udid|name>` asks for a specific simulator.

## Physical devices

With `FREDDAI_NO_RELAUNCH=1`, `ios:install` never quits or relaunches the Mac app (the chained `pnpm native:install` prints `relaunch: skipped (FREDDAI_NO_RELAUNCH=1)`) and also skips the listener restart below, with a loud WARNING that the Mac app and listener keep running the old build until the next relaunch; the iOS build and device installs still run. Test: `bash scripts/tests/ios-install-no-relaunch.sh`.

Before building, `ios:install` restarts the companion listener under a `companion-listener` lease (restarting it from two runs at once made one fail). The restart is skipped when the running listener already is the installed build, and skipped with a loud warning during a live phone call (a restart drops the call).

`pnpm ios:install` targets the owner's current iPhone only. Since 2026-12-26 iPads and the retired iPhone 16 Pro Max are not updated unless the owner asks: naming one in `FREDDAI_IOS_DEVICES` (or the legacy `FREDDAI_IOS_DEVICE`) is skipped loudly unless `FREDDAI_IOS_OWNER_ASKED=1` is also set, and if nothing is left the default is used. A new iPhone is picked up automatically once paired; add a replaced one to `RETIRED` in `scripts/install-ios.sh`. The iPad Pro is excluded with no override. `bash scripts/install-ios.sh --list-targets` prints it. One build is made, stored immutably, then installed on every device in parallel, each under its own `device:<udid>` lease. Per device outcome: INSTALLED, ALREADY INSTALLED (same build hash, skipped, app not restarted), INSTALLED NOT LAUNCHED (device locked: unlock it and open Freddai; not retried, not waited on), FAILED (unreachable with the devicectl error line), UNAVAILABLE (not paired / developer mode off). A locked or unreachable device never delays the others. The skip-if-same-build mark (`ios-device-install:<udid>`) is only set after install + launch succeeded (or the launch failed because the device is locked), cleared on any other failure, and is only honoured if `devicectl device info apps` confirms the app is on the device. Device and simulator builds are reused for at most 12 h (`--reuse-max-age`) so an old archive with an expired provisioning profile is not served forever; the stored build is pinned until the installs finish, then unpinned.

## Env knobs

`FREDDAI_IOS_CLOUDKIT=1` (with `FREDDAI_CLOUDKIT_CONTAINER`, `FREDDAI_IOS_CLOUDKIT_ENV`) adds the iCloud/CloudKit entitlements to the iOS build and is part of the `ios-device-build` keys, so a toggled build is never reused; `FREDDAI_BUILDQ_FORCE=1` rebuild and reinstall even if reusable; `FREDDAI_BUILDQ_WAIT_SECS` / `FREDDAI_BUILDQ_BUILD_SECS` timeouts; `FREDDAI_BUILDQ_DIR` state dir (default `~/Library/Caches/freddai-buildq`); `FREDDAI_NO_RELAUNCH=1`; `FREDDAI_RELAUNCH_CALL_WAIT_SECS` (default 1200); `FREDDAI_SIGNING_IDENTITY`; `FREDDAI_CODESIGN_TIMESTAMP=0` (local only); `FREDDAI_IOS_SIGNED_BUNDLE`, `FREDDAI_IOS_USE_INSTALLED_MAC=1`; `FREDDAI_SIM_FIXTURE_NO_LEASE=1` (inside a lease that already covers `FREDDAI_SIM_DEVICE`).

## Recovery

`python3 scripts/buildq.py recover` clears dead runners, orphaned locks and expired leases. `python3 scripts/buildq.py cancel <ticket>` cancels a ticket. A stuck lease: `release <lease-id>`.

## Limitations

- The Mac installer verifies a private temporary copy named Freddai.app outside Applications. If it detects a live call before replacement, it stops with the original bundle in place. Retry after the call. This prevents moving a live caller to a new backup path, which macOS can treat as grounds for another Local Network prompt. A call starting after replacement still uses the separate relaunch wait above.
- Call detection uses desktop and companion heartbeats for installation, relaunch and listener restart. Older clients can also be detected through a fresh debug recording marker. A device install waits for a live call to end before replacing the app.
- The input fingerprint covers tracked and untracked-but-not-ignored files. Ignored files (for example `.env` files) are not part of it, so changing one does not trigger a rebuild; use `FREDDAI_BUILDQ_FORCE=1`.
- `scripts/distribute-ios.sh` is not queued and can collide with iOS builds (same `gen/apple` dir).
- Anything that calls the tools directly (`tauri build`, `xcodebuild`, `devicectl install`, `simctl boot`, `cargo build --release`) bypasses the queue and is not coordinated.
- A tree that keeps changing under a build yields exit 75; stop editing, then rerun.
- `native:install` ignores `FREDDAI_INSTALL_SERIALIZED`. Old copies of the script still running elsewhere are handled by a bounded (600 s) legacy-lock wait.
