import ActivityKit
import AppIntents
import SwiftUI
import WidgetKit

// Live Activity for an ongoing Master Chief voice call (lock screen + Dynamic Island).
// Privacy: shows only the call title, its state, the elapsed timer and two buttons. No transcript, thread title or reply text.
// There is deliberately NO live audio waveform: Live Activity updates are budgeted by iOS and must not carry audio levels.
// The "waveform" is a state-driven SF Symbol (animated by the system with .symbolEffect while listening/speaking).

/// MUST stay identical (type name + Codable shape) to plugins/native-shell/ios/Sources/FreddaiCallActivityAttributes.swift:
/// the app and this extension are separate modules and ActivityKit matches them by name + encoding.
struct FreddaiCallActivityAttributes: ActivityAttributes {
    struct ContentState: Codable, Hashable {
        /// listening | speaking | thinking | muted | listen_only | paused | standby | standby_repeat
        var phase: String
        var muted: Bool
        var startedAt: Date
    }
    var title: String
}

// MARK: - Intents (run in this extension; signal the app, which is alive via the audio background mode)

private func postCallCommand(_ name: String) {
    CFNotificationCenterPostNotification(CFNotificationCenterGetDarwinNotifyCenter(), CFNotificationName(name as CFString), nil, nil, true)
}

struct EndCallIntent: AppIntent {
    static var title: LocalizedStringResource = "End call"
    static var openAppWhenRun = false
    // Must work from the lock screen without unlocking.
    static var authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    func perform() async throws -> some IntentResult {
        postCallCommand("com.freddai.companion.call.end")
        return .result()
    }
}

struct ToggleCallMuteIntent: AppIntent {
    static var title: LocalizedStringResource = "Mute or unmute call"
    static var openAppWhenRun = false
    static var authenticationPolicy: IntentAuthenticationPolicy = .alwaysAllowed

    func perform() async throws -> some IntentResult {
        postCallCommand("com.freddai.companion.call.toggleMute")
        return .result()
    }
}

// MARK: - Presentation helpers

private extension FreddaiCallActivityAttributes.ContentState {
    var stateText: String {
        switch phase {
        case "speaking": return "Speaking"
        case "thinking": return "Thinking"
        case "muted": return "Muted"
        case "listen_only": return "Listening only"
        case "paused": return "Paused"
        case "standby": return "Standby — say “Hey Freddy”"
        case "standby_repeat": return "Say that again"
        case "mic_lost": return "Can't hear you. Open Freddai"
        case "reconnecting": return "Reconnecting"
        default: return "Listening"
        }
    }

    /// Where space is tight (Dynamic Island expanded leading).
    var shortStateText: String { phase == "standby" ? "Standby" : stateText }
    var symbol: String { muted || phase == "muted" || phase == "mic_lost" ? "mic.slash.fill" : phase == "standby" ? "moon.zzz.fill" : "waveform" }
    var animates: Bool { phase == "listening" || phase == "speaking" }
    var timerRange: ClosedRange<Date> { startedAt...Date.distantFuture }
}

private struct StateSymbol: View {
    let state: FreddaiCallActivityAttributes.ContentState
    var body: some View {
        if state.animates {
            Image(systemName: state.symbol).symbolEffect(.variableColor.iterative, isActive: true)
        } else {
            Image(systemName: state.symbol)
        }
    }
}

private struct ElapsedTimer: View {
    let state: FreddaiCallActivityAttributes.ContentState
    var body: some View {
        Text(timerInterval: state.timerRange, countsDown: false)
            .monospacedDigit()
            .multilineTextAlignment(.trailing)
            .accessibilityLabel("Call time")
    }
}

private struct CallButtons: View {
    let state: FreddaiCallActivityAttributes.ContentState
    var body: some View {
        HStack(spacing: 12) {
            Button(intent: ToggleCallMuteIntent()) {
                Label(state.muted ? "Unmute" : "Mute", systemImage: state.muted ? "mic.slash.fill" : "mic.fill")
                    .font(.subheadline.weight(.semibold))
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
            .buttonStyle(.plain)
            .background(.regularMaterial, in: Capsule())
            .accessibilityLabel(state.muted ? "Unmute microphone" : "Mute microphone")

            Button(intent: EndCallIntent()) {
                Label("Hang up", systemImage: "phone.down.fill")
                    .font(.subheadline.weight(.semibold))
                    .foregroundStyle(.white)
                    .frame(maxWidth: .infinity, minHeight: 44)
            }
            .buttonStyle(.plain)
            .background(Color.red, in: Capsule())
            .accessibilityLabel("Hang up")
        }
    }
}

private struct LockScreenCallView: View {
    let title: String
    let state: FreddaiCallActivityAttributes.ContentState
    var body: some View {
        VStack(spacing: 12) {
            HStack(spacing: 10) {
                StateSymbol(state: state).font(.title3).frame(width: 28)
                VStack(alignment: .leading, spacing: 2) {
                    Text(title).font(.headline).lineLimit(1)
                    Text(state.stateText).font(.subheadline).foregroundStyle(.secondary)
                }
                Spacer(minLength: 8)
                ElapsedTimer(state: state).font(.title3.weight(.semibold))
            }
            CallButtons(state: state)
        }
        .padding(16)
    }
}

// MARK: - Widget

struct FreddaiCallLiveActivity: Widget {
    var body: some WidgetConfiguration {
        ActivityConfiguration(for: FreddaiCallActivityAttributes.self) { context in
            LockScreenCallView(title: context.attributes.title, state: context.state)
                .activityBackgroundTint(Color(.systemBackground).opacity(0.6))
                .activitySystemActionForegroundColor(.primary)
        } dynamicIsland: { context in
            DynamicIsland {
                DynamicIslandExpandedRegion(.leading) {
                    VStack(alignment: .leading, spacing: 2) {
                        Text(context.attributes.title).font(.headline).lineLimit(1)
                        Text(context.state.shortStateText).font(.subheadline).foregroundStyle(.secondary)
                    }
                }
                DynamicIslandExpandedRegion(.trailing) {
                    ElapsedTimer(state: context.state).font(.title3.weight(.semibold))
                }
                DynamicIslandExpandedRegion(.bottom) {
                    CallButtons(state: context.state)
                }
            } compactLeading: {
                StateSymbol(state: context.state)
            } compactTrailing: {
                ElapsedTimer(state: context.state)
                    .frame(width: 48)
            } minimal: {
                StateSymbol(state: context.state)
            }
            .keylineTint(context.state.muted ? .red : .green)
        }
    }
}
