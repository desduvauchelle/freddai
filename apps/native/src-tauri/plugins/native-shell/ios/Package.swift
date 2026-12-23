// swift-tools-version:5.9
import PackageDescription

let package = Package(
  name: "tauri-plugin-native-shell",
  platforms: [
    .macOS(.v13),
    .iOS(.v16),
  ],
  products: [
    .library(
      name: "tauri-plugin-native-shell",
      type: .static,
      targets: ["tauri-plugin-native-shell"])
  ],
  dependencies: [
    .package(name: "Tauri", path: "../.tauri/tauri-api"),
    // CloudKit push (docs/cloudkit-push.md). Local package; floor raised to iOS 16 (the app targets 17).
    .package(name: "FreddaiCloudPush", path: "../../../../cloud-push"),
  ],
  targets: [
    .target(
      name: "tauri-plugin-native-shell",
      dependencies: [
        .byName(name: "Tauri"),
        .product(name: "FreddaiCloudPush", package: "FreddaiCloudPush"),
      ],
      path: "Sources")
  ]
)
