import Foundation

/// Test-target stand-in for the DEBUG-only DebugLog in ShellViewController.swift (not part of this target).
enum DebugLog {
  static func shell(_ message: String) { NSLog("[shell] %@", message) }
}

/// Test-target stand-in for NavLog in NativeShellPlugin.swift (not part of this target); DrawerContainerViewController logs through it.
enum NavLog {
  static func diag(_ message: String) {}
  static func note(_ message: String) {}
}
