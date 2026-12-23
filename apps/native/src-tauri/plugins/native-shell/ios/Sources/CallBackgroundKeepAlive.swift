import AVFoundation
import UIKit
import UserNotifications

/// Holds the microphone input I/O open while the app is not active, so per-turn recorders and engine restarts
/// can start from the background (iOS only lets already-running input continue; it refuses to start input there).
///
/// Implementation: an `AVAudioRecorder` recording to `/dev/null`. NOTHING is ever written to disk: the sink is the
/// null device, so no audio is retained. It never touches the AVAudioSession category, mode or active state; the call owns the session.
final class CallBackgroundKeepAlive {
  private var recorder: AVAudioRecorder?
  /// Full failure detail of the most recent failed `start`, for the caller to log.
  private(set) var lastFailure: String?
  var isRunning: Bool { recorder?.isRecording == true }

  /// Idempotent. Returns false on failure; `lastFailure` then holds NSError domain/code/userInfo plus session and app state.
  @discardableResult
  func start(why: String) -> Bool {
    if isRunning { return true }
    recorder = nil
    let settings: [String: Any] = [
      AVFormatIDKey: kAudioFormatLinearPCM,
      AVSampleRateKey: 16_000,
      AVNumberOfChannelsKey: 1,
      AVLinearPCMBitDepthKey: 16,
      AVLinearPCMIsFloatKey: false,
    ]
    do {
      let candidate = try AVAudioRecorder(url: URL(fileURLWithPath: "/dev/null"), settings: settings)
      let prepared = candidate.prepareToRecord()
      guard candidate.record() else {
        lastFailure = "why=\(why) record()=false prepare=\(prepared) \(Self.environment())"
        return false
      }
      recorder = candidate
      lastFailure = nil
      return true
    } catch {
      let ns = error as NSError
      lastFailure = "why=\(why) error domain=\(ns.domain) code=\(ns.code) userInfo=\(ns.userInfo) \(Self.environment())"
      return false
    }
  }

  /// Idempotent.
  func stop(why: String) {
    guard let recorder else { return }
    recorder.stop()
    self.recorder = nil
  }

  static func environment() -> String {
    let session = AVAudioSession.sharedInstance()
    let inputs = session.currentRoute.inputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",")
    let appState: String
    switch UIApplication.shared.applicationState {
    case .active: appState = "active"
    case .inactive: appState = "inactive"
    case .background: appState = "background"
    @unknown default: appState = "unknown"
    }
    return "category=\(session.category.rawValue) mode=\(session.mode.rawValue) otherAudioPlaying=\(session.isOtherAudioPlaying) routeIn=[\(inputs)] appState=\(appState)"
  }
}

/// Immediate local notification when a call dies while the app is not visible, so the failure is never silent.
enum CallFailureNotice {
  static let identifier = "freddai.call.failure"

  /// `log` receives a line for the phone call log (permission state, add result).
  static func post(title: String, body: String, log: @escaping (String) -> Void) {
    guard CallBackgroundPolicy.shouldNotifyFailure(appActive: UIApplication.shared.applicationState == .active) else { return }
    let center = UNUserNotificationCenter.current()
    center.getNotificationSettings { settings in
      guard settings.authorizationStatus == .authorized || settings.authorizationStatus == .provisional else {
        log("failure_notice skipped (notification permission status=\(settings.authorizationStatus.rawValue)) title=\(title)")
        return
      }
      let content = UNMutableNotificationContent()
      content.title = title
      content.body = body
      content.sound = .default
      // No "freddai" userInfo: the push delegate's in-call suppression and thread routing only act on pushes that carry it.
      let request = UNNotificationRequest(identifier: identifier, content: content, trigger: nil)
      center.add(request) { error in
        log("failure_notice \(error.map { "failed: \($0.localizedDescription)" } ?? "posted") title=\(title)")
      }
    }
  }
}
