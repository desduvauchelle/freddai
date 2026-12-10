# Thread pin fix — 16 November 2026

The reported desktop row unpin control incorrectly inherited `working`, native-host/update availability, and `threadCapabilities.change`. Those restrictions belong to turn and structural operations, not a saved pin preference. The conversation pin also inherited turn-control disabling.

## Changes

- Desktop row unpin and conversation pin no longer inherit those restrictions. Existing local persistence remains unchanged.
- Companion pins no longer wait for unrelated send/stop/archive operations. Host writes are serialized separately; connection and host pin support are still required.
- Native iPhone/iPad and Android drawers have direct unpin targets and long-press pin/unpin menus, routed by the row's thread ID without navigating to it.
- Companion project lists have pin toggles. Touch targets are 44pt/web pixels on Apple/shared UI and 48dp on Android. iOS provides an accessibility unpin action.
- Offline drawer/project attempts produce a connection error. This change does not implement offline host synchronization or cross-device synchronization for desktop-local pins.

## Automated proof

- 58 relevant tests passed: companion activity, project list, native shell, native thread model, recent lists, desktop activity, and local pin persistence.
- 7 desktop row regressions passed, including all six runtime statuses during host-update deferral.
- Native drawer routing regression passed: unpin affects the specified row without opening a conversation.
- Rust persistence test passed: pin/unpin preserves running state, timestamp and queue state.
- Browser interactions passed at 390, 768, 1024 and 1440 pixels: click pin/unpin in actual desktop activity, companion activity and project-list components; keyboard unpin; selection unchanged.
- Broader initial 42-test run: 41 passed; one existing navigation assertion expects Commander immediately after Dashboard, but another tile (since removed) sat between them. The pin regressions pass independently.
- Full app package typecheck was blocked by pre-existing errors in a since-removed desktop module. Native production builds use their own entrypoint/typecheck and are recorded separately.

The PNGs are browser regression fixtures using real application components, **not physical-device screenshots**. They intentionally show running threads with turn controls disabled.

## Delivery

| Device | Build / signature / installation | Launch verification |
| --- | --- | --- |
| macOS | `pnpm native:install` completed (also through the iOS installers); strict Developer ID signature valid; installed in `/Applications/Freddai.app` | Gracefully relaunched with native app controls. PID 24805 maps the installed executable. SHA-256 matches the built bundle: `79654c951a993e25f2786060b623e61c88c81f03551989b49053740730abab2a`. Native window 12322 rendered the dashboard and thread list. |
| DiPhone | Apple development signed, strictly verified; installed at container D903854E-80DA-4251-B583-8B6828F8B6D8 | Launch succeeded; PID 4750 was verified running from that new container. |
| 2021 iPad Pro 12 | Apple development signed, strictly verified; installed at container 47A457E1-0307-4363-98D5-43E0F23B1055 | **Blocked:** CoreDevice 10002 / FBSOpenApplicationErrorDomain 7, Locked. Unlock this iPad and open Freddai. Launch and physical interaction are not verified. |
| 2022 iPad mini | Apple development signed, strictly verified; installed at container 186C4F99-A3AE-486C-8C0F-B612B7A3845B | **Blocked:** CoreDevice 10002 / FBSOpenApplicationErrorDomain 7, Locked. Unlock this iPad and open Freddai. Launch and physical interaction are not verified. |
| Android | Final APK rebuilt via `pnpm android:build`; APK v2 signature verified | **Blocked:** adb lists no physical devices. Connect an intended device, unlock it, enable USB debugging and authorize this Mac; then run the per-device installer. No physical installation or launch claimed. |

The background host (PID 12524) and observed watchers (13122 and 13694) survived the desktop restart. This task continued after restart. No OS reboot recovery claim is made. A deferred background-host update banner can remain while work runs; desktop pin controls no longer depend on it.

No account creation, sign-in, or live provider test turn was used. Physical pin interactions were not tested. Attempted desktop pixel interaction was refused because the animated window changed between capture and input, so live pin mutation is not claimed; automated component and full-app row tests supply the interaction proof.

## Proof files

- [Pinned controls at phone width](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/pins-enabled-390.png)
- [After keyboard unpin, selection unchanged](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/pins-unpinned-390.png)
- [Desktop-width pin controls](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/pins-enabled-1440.png)
- [58-test suite](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-validation.log)
- [7 desktop row regressions](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-desktop-regression.log)
- [Native event routing](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-native-routing.log)
- [Browser interactions](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-browser.log)
- [Backend persistence](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-rust.log)
- [macOS process/hash verification](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-macos-launch.json)
- [macOS signature](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-macos-signature.log)
- [iPhone running process](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-iphone-process.log)
- [iOS signature](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-ios-signature.log)
- [Android signature](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-android-signature.log)
- [Full-package typecheck limitation](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/thread-pins-2026-11-16/freddai-pin-typecheck-final.log)
