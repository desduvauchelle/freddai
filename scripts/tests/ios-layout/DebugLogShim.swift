import Foundation

/// Test-target stand-in for NavLog in NativeShellPlugin.swift (not part of this target); ShellContainerViewController logs through it.
enum NavLog {
  static func diag(_ message: String) {}
  static func note(_ message: String) { if message.hasPrefix("call.transition") { print("NAVNOTE \(message)") } }
}
