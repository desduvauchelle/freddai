#if canImport(ActivityKit)
import ActivityKit
import Foundation

/// Live Activity attributes for an ongoing Master Chief voice call.
/// MUST stay identical (type name + Codable shape) to the copy in src-tauri/ios-widgets/CallLiveActivity.swift:
/// the app and the widget extension are separate modules and ActivityKit matches them by name + encoding.
@available(iOS 16.2, *)
struct FreddaiCallActivityAttributes: ActivityAttributes {
  struct ContentState: Codable, Hashable {
    /// listening | speaking | thinking | muted | listen_only | paused | standby | standby_repeat (an older widget shows unknown phases as Listening)
    var phase: String
    var muted: Bool
    var startedAt: Date
  }
  var title: String
}
#endif
