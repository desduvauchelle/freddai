import Foundation
#if canImport(ActivityKit)
import ActivityKit
#endif

/// Lock screen / Dynamic Island presence of an ongoing call (Live Activity). Shows only title, state, timer and two buttons.
/// The buttons run in the widget extension and reach us as Darwin notifications (the app is alive in the background thanks to
/// the audio background mode). `onHangUp` / `onToggleMute` must be wired to the SAME path as the in-app native buttons.
/// Failures are logged loudly and never affect the call.
final class CallLockScreen {
  static let shared = CallLockScreen()
  static let endName = "com.freddai.companion.call.end"
  static let toggleMuteName = "com.freddai.companion.call.toggleMute"

  var onHangUp: (() -> Void)?
  var onToggleMute: (() -> Void)?

  private var lastActive = false
  private var lastKey: String?
  private var startedAt = Date()
  private var observing = false
  /// True from a successful `callStarted` until `callEnded`; read by the hang-up safety net.
  private(set) var isShowing = false

  private func log(_ line: String, error: Bool = false) {
    if error { CompanionVoiceCall.callLog.error("\(line, privacy: .public)") } else { CompanionVoiceCall.callLog.info("\(line, privacy: .public)") }
    CallDiagnosticsFile.append(line)
  }

  /// Maps the in-app call state (the same `CallState` the native controls render) to a Live Activity phase. nil = keep the current one.
  static func phase(for call: CallState) -> String? {
    if call.phase == "error" || call.phase == "deliveryIssue" || call.error != nil { return nil }
    if call.muted { return "muted" }
    // `paused` without `muted` is the mic being held closed around a spoken reply (tap-to-interrupt path), not the user's mute: keep the current phase.
    if call.phase == "paused" { return nil }
    if call.listenOnly { return "listen_only" }
    if call.phase == "speaking" || call.phase == "responding" { return "speaking" }
    if call.phase == "working" { return "thinking" }
    // Standby Mode: waiting for "Hey Freddy" (the web layer reports phase "standby" only then), or awake but the command must be said again. Awake otherwise is plain listening.
    if call.standby == true {
      if call.phase == "standby" { return "standby" }
      if call.standbyState == "awake" && call.standbyRepeat { return "standby_repeat" }
    }
    return "listening"
  }

  /// Single feed from the shell (`ShellViewController.apply`): start on the inactive -> active edge, update while active, end on the active -> inactive edge.
  func sync(call: CallState) {
    userMuted = call.muted
    lastPhase = Self.phase(for: call) ?? lastPhase
    let wasActive = lastActive
    lastActive = call.active
    if call.active && !wasActive {
      // The native call already ended (stop / terminal error) and no new native start was requested: the shell state is a leftover, never show a card for a call whose mic is released.
      if nativeEnded { log("lockscreen start skipped: native call already ended"); lastActive = false; return }
      if let ms = call.startedAt { startedAt = Date(timeIntervalSince1970: ms / 1000) } else { startedAt = Date() }
      callStarted(title: "Master Chief", phase: Self.phase(for: call) ?? "listening", muted: call.muted)
    } else if call.active {
      if micLost { update(phase: "mic_lost", muted: call.muted) }
      else if let phase = Self.phase(for: call) { update(phase: phase, muted: call.muted) }
    } else if wasActive {
      callEnded(reason: "state_inactive")
    }
  }

  func callStarted(title: String, phase: String = "listening", muted: Bool = false) {
    guard #available(iOS 16.2, *) else { return }
    #if canImport(ActivityKit)
    guard ActivityAuthorizationInfo().areActivitiesEnabled else {
      log("lockscreen start skipped: live activities disabled by the user (areActivitiesEnabled=false)", error: true)
      return
    }
    endAll(reason: "restart") // never two at once
    let state = FreddaiCallActivityAttributes.ContentState(phase: phase, muted: muted, startedAt: startedAt)
    do {
      _ = try Activity.request(attributes: FreddaiCallActivityAttributes(title: title), content: .init(state: state, staleDate: nil), pushType: nil)
      isShowing = true
      lastKey = "\(phase)|\(muted)"
      log("lockscreen start ok phase=\(phase) muted=\(muted)")
    } catch {
      log("lockscreen start FAILED error=\(error)", error: true)
    }
    #endif
  }

  func update(phase: String, muted: Bool) {
    guard #available(iOS 16.2, *) else { return }
    #if canImport(ActivityKit)
    guard isShowing else { return }
    let key = "\(phase)|\(muted)"
    guard key != lastKey else { return }
    lastKey = key
    let state = FreddaiCallActivityAttributes.ContentState(phase: phase, muted: muted, startedAt: startedAt)
    Task {
      for activity in Activity<FreddaiCallActivityAttributes>.activities { await activity.update(.init(state: state, staleDate: nil)) }
    }
    log("lockscreen update phase=\(phase) muted=\(muted)")
    #endif
  }

  /// The user's own mute as the shell last reported it (the native `pausedByUser` flag is also set around replies, so it cannot tell).
  private(set) var userMuted = false
  private var lastPhase = "listening"
  private var micLost = false
  /// The microphone stopped while the app was away and iOS will not reopen it in the background: say so on the card until it is back.
  func setMicLost(_ lost: Bool) {
    guard micLost != lost else { return }
    micLost = lost
    log("lockscreen mic_lost=\(lost)")
    update(phase: lost ? "mic_lost" : lastPhase, muted: userMuted)
  }

  /// Set when the native call ends; cleared when the web layer asks the native layer to start a call.
  private var nativeEnded = false
  func nativeStartRequested() { nativeEnded = false }
  func nativeCallEnded(reason: String) { nativeEnded = true; micLost = false; lastActive = false; callEnded(reason: reason) }

  func callEnded(reason: String) {
    guard #available(iOS 16.2, *) else { return }
    #if canImport(ActivityKit)
    guard isShowing || !Activity<FreddaiCallActivityAttributes>.activities.isEmpty else { return }
    endAll(reason: reason)
    #endif
  }

  /// Ends leftovers from a previous process (app killed mid-call). Call once at plugin load; also starts listening for lock screen commands.
  func endStaleActivities() {
    startObserving()
    guard #available(iOS 16.2, *) else { return }
    #if canImport(ActivityKit)
    if !Activity<FreddaiCallActivityAttributes>.activities.isEmpty { endAll(reason: "stale_at_launch") }
    #endif
  }

  private func endAll(reason: String) {
    guard #available(iOS 16.2, *) else { return }
    #if canImport(ActivityKit)
    isShowing = false
    lastKey = nil
    let count = Activity<FreddaiCallActivityAttributes>.activities.count
    log("lockscreen end reason=\(reason) activities=\(count)")
    Task {
      for activity in Activity<FreddaiCallActivityAttributes>.activities { await activity.end(nil, dismissalPolicy: .immediate) }
    }
    #endif
  }

  private func startObserving() {
    guard !observing else { return }
    observing = true
    let center = CFNotificationCenterGetDarwinNotifyCenter()
    for name in [Self.endName, Self.toggleMuteName] {
      CFNotificationCenterAddObserver(center, nil, { _, _, name, _, _ in
        let raw = name?.rawValue as String? ?? ""
        DispatchQueue.main.async { CallLockScreen.shared.received(raw) }
      }, name as CFString, nil, .deliverImmediately)
    }
  }

  private func received(_ name: String) {
    if name == Self.endName {
      log("lockscreen command=end")
      onHangUp?()
    } else if name == Self.toggleMuteName {
      log("lockscreen command=toggle_mute")
      onToggleMute?()
    }
  }
}
