# Pin background correction

Removed the persistent yellow button background from the shared conversation pin control. The icon's small circular halo, animation, toggle behavior, and 44px target remain. Also removed the Android native drawer pin's button-sized background, preserving its 48dp target. iOS native drawer pins already use an image without that background.

Browser checks passed at 390, 768, 1024 and 1440px, including pin/unpin and keyboard interactions. Computed pinned-button backgrounds in desktop and companion components were `rgba(0, 0, 0, 0)`, with both targets at least 44px. The dark preview uses actual application components in a browser fixture; it is not a physical-device screenshot.

Native builds, signing, installation and launch results are recorded below. No live-provider turn was run.

## Delivery

Mac: rebuilt through `pnpm native:install`, signed with the existing Developer ID, strictly verified and installed in `/Applications/Freddai.app`. Gracefully relaunched via native app controls; PID 49768 maps that installed executable, and its SHA-256 matches the built bundle (`910e5a7b3a190a35ac3224206ffe1094b9d2b02c5fa4ece6d1f5775b96abade7`). This task continued through restart; no reboot recovery claim.

DiPhone: rebuilt, Apple development signed, verified and installed with `FREDDAI_IOS_DEVICE=00008140-00144DE80A7B001C pnpm ios:install`; container 9078AC7F-6EC8-4F6E-BA65-E4BA42F9A6F6. Launch was denied by iOS because the device is locked (CoreDevice 10002 / FBSOpenApplicationErrorDomain 7). Unlock this device and open Freddai. Launch and physical visual verification are not claimed.

2021 iPad Pro 12: rebuilt, Apple development signed, verified and installed with `FREDDAI_IOS_DEVICE=00008103-001209062279001E pnpm ios:install`; container F5D3DAD3-8487-43C6-91E6-127AC48A9617. Launch was denied by iOS because the device is locked (CoreDevice 10002 / FBSOpenApplicationErrorDomain 7). Unlock this device and open Freddai. Launch and physical visual verification are not claimed.

2022 iPad mini: rebuilt, Apple development signed, verified and installed with `FREDDAI_IOS_DEVICE=00008110-000579E00E7A801E pnpm ios:install`; container 6DE13522-309D-4D75-A546-7924A0705DEF. Launch was denied by iOS because the device is locked (CoreDevice 10002 / FBSOpenApplicationErrorDomain 7). Unlock this device and open Freddai. Launch and physical visual verification are not claimed.

Android: rebuilt after the final native drawer styling change; APK v2 signature verified. adb lists no physical devices, so install and launch are blocked. Connect/unlock an intended Android device and authorize USB debugging on this Mac.

[Dark component preview](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/pin-background-2026-11-16/no-yellow-square.png) · [Browser checks](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/pin-background-2026-11-16/freddai-pin-background-browser.log) · [Mac process/hash verification](/Users/denisduvauchelle/Documents/code/freddai/docs/verification/pin-background-2026-11-16/freddai-pin-background-macos-launch.json)
