# iOS motion pass verification

Verdict: compiles; NOT visually verified.

- Compile: `cd apps/native/src-tauri/plugins/native-shell/ios && xcodebuild -scheme tauri-plugin-native-shell -destination 'generic/platform=iOS Simulator' build` -> BUILD SUCCEEDED, 4 warnings, all pre-existing.
- Sim: `pnpm --filter @freddai/native ios:sim:fixture` built, installed and launched on iPhone 17 (about 52s), but the app showed a blank screen (launch.png, launch2.png) 10+ seconds after launch. No UI driver (idb/axe) is installed, so taps could not be scripted anyway. No recordings made.
- Not exercised: drawer completion ping, row press, send squash, confetti, mic glow, chip settle, dashboard rise.
