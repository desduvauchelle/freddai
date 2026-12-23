import AVFoundation
import Foundation
import UIKit

/// Push-to-talk recorder: mono 16 kHz AAC in `freddai-attachments/<uuid>/dictation.m4a`, capped at ten minutes.
final class VoiceRecorder: NSObject, AVAudioRecorderDelegate {
  static let maxSeconds: TimeInterval = 600
  static let minSeconds: TimeInterval = 0.3
  static let deniedMessage = "Microphone access is off — enable it in Settings › Freddai"

  private var recorder: AVAudioRecorder?
  private var timer: Timer?
  private(set) var fileURL: URL?
  private var previousIdleTimerDisabled: Bool?
  private var startedAt = Date()
  /// When false the owner (the voice call) holds the audio session for its whole lifetime, so start/stop/cancel never touch category or activation.
  var manageSession = true
  var elapsed: TimeInterval { min(Date().timeIntervalSince(startedAt), Self.maxSeconds) }

  /// Called on each metering tick with elapsed seconds while recording.
  var onTick: ((TimeInterval) -> Void)?
  /// Called when the cap is reached; the owner should treat it like a release.
  var onLimit: (() -> Void)?
  /// The recorder stopped without being asked (encode error) or the audio engine was reconfigured under it; the owner decides whether to restart. Main queue.
  var onTrouble: ((String) -> Void)?
  private var engineObserver: NSObjectProtocol?
  /// Every live recorder in the process (composer, dashboard, call), so a failed start can say whether another one holds the microphone.
  private static let registry = NSHashTable<VoiceRecorder>.weakObjects()

  override init() {
    super.init()
    Self.registry.add(self)
    // Object is nil on purpose: any engine in the process reconfiguring (route or format change) is worth a line in the call log.
    engineObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: nil, queue: .main) { [weak self] note in
      guard let self = self else { return }
      let engine = (note.object as? AVAudioEngine).map { "running=\($0.isRunning)" } ?? "engine=unknown"
      CallDiagnosticsFile.append("audio engine_configuration_change \(engine) recording=\(self.isRecording) manageSession=\(self.manageSession)")
      if !self.manageSession { self.onTrouble?("engine_configuration_change \(engine)") }
    }
  }
  deinit { if let engineObserver = engineObserver { NotificationCenter.default.removeObserver(engineObserver) } }

  var level: CGFloat {
    guard let recorder = recorder else { return 0 }
    recorder.updateMeters()
    return CGFloat(max(0, min(1, pow(10, recorder.averagePower(forChannel: 0) / 40))))
  }

  var isRecording: Bool { recorder?.isRecording == true }

  static func requestPermission(_ completion: @escaping (Bool) -> Void) {
    let finish: (Bool) -> Void = { granted in DispatchQueue.main.async { completion(granted) } }
    if #available(iOS 17.0, *) {
      AVAudioApplication.requestRecordPermission(completionHandler: finish)
    } else {
      AVAudioSession.sharedInstance().requestRecordPermission(finish)
    }
  }

  /// Starts recording. Throws a user-presentable error if the session or file cannot be set up.
  func start(meterInterval: TimeInterval = 0.08) throws {
    guard !isRecording else { return }
    if manageSession {
      let session = AVAudioSession.sharedInstance()
      try session.setCategory(.playAndRecord, mode: .default, options: [.defaultToSpeaker, .allowBluetooth])
      // iOS otherwise suppresses the composer’s start haptic while the microphone is active.
      try session.setAllowHapticsAndSystemSoundsDuringRecording(true)
      try session.setActive(true)
    }
    let dir = AttachmentStore.root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let url = dir.appendingPathComponent("dictation.m4a")
    let settings: [String: Any] = [
      AVFormatIDKey: Int(kAudioFormatMPEG4AAC),
      AVSampleRateKey: 16000,
      AVNumberOfChannelsKey: 1,
      AVEncoderBitRateKey: 32000,
      AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue,
    ]
    let recorder: AVAudioRecorder
    do { recorder = try AVAudioRecorder(url: url, settings: settings) }
    catch {
      try? FileManager.default.removeItem(at: dir)
      throw failure(stage: "init", prepared: nil, underlying: error)
    }
    recorder.delegate = self
    recorder.isMeteringEnabled = true
    let prepared = recorder.prepareToRecord()
    guard recorder.record(forDuration: Self.maxSeconds) else {
      try? FileManager.default.removeItem(at: dir)
      throw failure(stage: prepared ? "record" : "prepare+record", prepared: prepared, underlying: nil)
    }
    self.recorder = recorder
    previousIdleTimerDisabled = UIApplication.shared.isIdleTimerDisabled
    UIApplication.shared.isIdleTimerDisabled = true
    fileURL = url
    startedAt = Date()
    timer = Timer.scheduledTimer(withTimeInterval: meterInterval, repeats: true) { [weak self] _ in
      guard let self = self, self.recorder != nil else { return }
      self.onTick?(self.elapsed)
    }
  }

  /// Builds the one-line diagnostic for a failed start, appends it to the on-disk call log and returns the error to throw.
  private func failure(stage: String, prepared: Bool?, underlying: Error?) -> NSError {
    let diagnostic = diagnosticLine(stage: stage, prepared: prepared, underlying: underlying)
    CallDiagnosticsFile.append("audio recorder_start_diagnostic \(diagnostic)")
    var info: [String: Any] = [NSLocalizedDescriptionKey: "Couldn’t start recording.", "diagnostic": diagnostic]
    if let underlying = underlying { info[NSUnderlyingErrorKey] = underlying }
    return NSError(domain: "Freddai.Voice", code: 1, userInfo: info)
  }

  private func diagnosticLine(stage: String, prepared: Bool?, underlying: Error?) -> String {
    let session = AVAudioSession.sharedInstance()
    func ports(_ list: [AVAudioSessionPortDescription]) -> String { list.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",") }
    let permission: String
    if #available(iOS 17.0, *) {
      switch AVAudioApplication.shared.recordPermission {
      case .granted: permission = "granted"
      case .denied: permission = "denied"
      case .undetermined: permission = "undetermined"
      @unknown default: permission = "unknown"
      }
    } else {
      switch session.recordPermission {
      case .granted: permission = "granted"
      case .denied: permission = "denied"
      case .undetermined: permission = "undetermined"
      @unknown default: permission = "unknown"
      }
    }
    let appState: String
    switch UIApplication.shared.applicationState {
    case .active: appState = "active"
    case .inactive: appState = "inactive"
    case .background: appState = "background"
    @unknown default: appState = "unknown"
    }
    let others = Self.registry.allObjects.filter { $0 !== self }
    let othersRecording = others.filter { $0.isRecording }.count
    let route = session.currentRoute
    var parts = [
      "stage=\(stage)",
      "prepare=\(prepared.map { String($0) } ?? "n/a")",
      "category=\(session.category.rawValue)",
      "mode=\(session.mode.rawValue)",
      "options=\(session.categoryOptions.rawValue)",
      "inputAvailable=\(session.isInputAvailable)",
      "permission=\(permission)",
      "sampleRate=\(session.sampleRate)",
      "inputChannels=\(session.inputNumberOfChannels)",
      "otherAudioPlaying=\(session.isOtherAudioPlaying)",
      "silenceHint=\(session.secondaryAudioShouldBeSilencedHint)",
      "routeIn=[\(ports(route.inputs))]",
      "routeOut=[\(ports(route.outputs))]",
      "availableInputs=\(session.availableInputs?.count ?? 0)",
      "manageSession=\(manageSession)",
      "otherRecorders=\(others.count)",
      "otherRecording=\(othersRecording)",
      "appState=\(appState)",
      "isInputAvailable=\(session.isInputAvailable)",
      "otherAudioPlaying=\(session.isOtherAudioPlaying)",
      "secondaryAudioShouldBeSilencedHint=\(session.secondaryAudioShouldBeSilencedHint)",
      "categoryMode=\(session.category.rawValue)/\(session.mode.rawValue)",
      "currentRouteInputs=[\(ports(route.inputs))]",
    ]
    if let underlying = underlying { parts.append("underlying=\(String(describing: underlying))") }
    return parts.joined(separator: " ")
  }

  /// Stops and returns the recording, or nil (and deletes the file) if shorter than the minimum.
  func stop() -> (url: URL, durationMs: Int)? {
    timer?.invalidate(); timer = nil
    if let previous = previousIdleTimerDisabled {
      UIApplication.shared.isIdleTimerDisabled = previous
      previousIdleTimerDisabled = nil
    }
    guard let recorder = recorder, let url = fileURL else { return nil }
    let seconds = elapsed
    recorder.stop()
    self.recorder = nil
    fileURL = nil
    if manageSession { try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation) }
    if seconds < Self.minSeconds {
      AttachmentStore.discard([url.path])
      return nil
    }
    return (url, Int((seconds * 1000).rounded()))
  }

  /// Aborts without producing a result.
  func cancel() {
    if let url = stop()?.url { AttachmentStore.discard([url.path]) }
  }

  func audioRecorderEncodeErrorDidOccur(_ recorder: AVAudioRecorder, error: Error?) {
    guard recorder === self.recorder else { return }
    CallDiagnosticsFile.append("audio recorder_encode_error error=\(String(describing: error))")
    DispatchQueue.main.async { [weak self] in self?.onTrouble?("encode_error \(error?.localizedDescription ?? "unknown")") }
  }

  func audioRecorderDidFinishRecording(_ recorder: AVAudioRecorder, successfully flag: Bool) {
    // Fires on the ten-minute cap (not on a manual stop, which clears `self.recorder` first).
    if recorder === self.recorder { DispatchQueue.main.async { [weak self] in self?.onLimit?() } }
  }
}

/// Swipe feedback and the tap-versus-hold release decision.
enum RecordingSwipe {
  static func sendsOnRelease(duration: TimeInterval, armed: Bool) -> Bool {
    duration >= 0.3 || armed
  }

  /// What lifting the finger after a press on the mic means. Only `.send` (released on the armed up-arrow cue) asks the web layer to send;
  /// `.transcribeToComposer` (a plain hold release) lands the transcript in the composer and sends nothing; `.keepRecording` is a quick tap (tap mode).
  enum Release: Equatable { case cancel, send, transcribeToComposer, keepRecording }
  static func release(origin: CGPoint, end: CGPoint, duration: TimeInterval) -> Release {
    if shouldCancel(origin: origin, end: end) { return .cancel }
    if shouldSend(origin: origin, end: end) { return .send }
    return duration >= 0.3 ? .transcribeToComposer : .keepRecording
  }
  static func shouldCancel(origin: CGPoint, end: CGPoint) -> Bool {
    origin.x - end.x >= 96 && origin.x - end.x > max(0, origin.y - end.y)
  }
  static func shouldSend(origin: CGPoint, end: CGPoint) -> Bool {
    origin.y - end.y >= 64 && !shouldCancel(origin: origin, end: end)
  }

  /// Eased 0...1 follow amount for a linear send progress (0 when cancel is the dominant direction).
  static func followAmount(sendProgress: CGFloat) -> CGFloat {
    let t = max(0, min(1, sendProgress))
    return 1 - (1 - t) * (1 - t)
  }
  enum FollowAxis { case horizontal, vertical }

  static func followScale(for view: UIView, progress: CGFloat) -> CGFloat {
    let scale = 1 + max(0, min(1, progress))
    guard let window = view.window, let parent = view.superview, view.bounds.width > 0 else { return scale }
    let safe = window.bounds.inset(by: window.safeAreaInsets)
    let rest = parent.convert(view.center, to: window)
    return max(1, min(scale, 2 * min(rest.x - safe.minX, safe.maxX - rest.x) / view.bounds.width))
  }
  /// Translation (in `view.superview` space) that moves the send cue from rest toward the finger.
  /// `fingerInWindow` is in window coordinates; keep the enlarged cue inside the visible safe area.
  static func followTranslation(for view: UIView, fingerInWindow: CGPoint, sendProgress: CGFloat, axis: FollowAxis = .vertical) -> CGPoint {
    guard let superview = view.superview else { return .zero }
    let finger = superview.convert(fingerInWindow, from: nil)
    let amount = followAmount(sendProgress: sendProgress)
    guard amount > 0 else { return .zero }
    var target = CGPoint(x: view.center.x + (finger.x - view.center.x) * amount,
                         y: view.center.y + (finger.y - view.center.y) * amount)
    if let window = view.window {
      let safe = window.bounds.inset(by: window.safeAreaInsets)
      let scale = axis == .vertical ? followScale(for: view, progress: sendProgress) : 1 + 0.5 * max(0, min(1, sendProgress))
      // Convert the final scaled footprint, rather than the previous frame's transform.
      let halfSize = CGSize(width: view.bounds.width * scale / 2, height: view.bounds.height * scale / 2)
      var centre = superview.convert(target, to: window)
      centre.x = max(safe.minX + halfSize.width, min(safe.maxX - halfSize.width, centre.x))
      centre.y = max(safe.minY + halfSize.height, min(safe.maxY - halfSize.height, centre.y))
      target = superview.convert(centre, from: window)
    }
    // Project after safe-area clamping so clamping cannot move the locked axis.
    return axis == .horizontal
      ? CGPoint(x: target.x - view.center.x, y: 0)
      : CGPoint(x: 0, y: target.y - view.center.y)
  }
  /// Lets a following cue draw outside clipping ancestors and above siblings. Returns the views whose clipping was disabled.
  static func liftForFollow(_ view: UIView, already: [UIView]) -> [UIView] {
    guard already.isEmpty else { return already }
    var changed: [UIView] = []
    var ancestor = view.superview
    while let node = ancestor {
      if node.clipsToBounds && !(node is UIScrollView) { node.clipsToBounds = false; changed.append(node) }
      ancestor = node.superview
    }
    view.layer.zPosition = 100
    return changed
  }
  static func restoreAfterFollow(_ view: UIView, lifted: [UIView]) {
    lifted.forEach { $0.clipsToBounds = true }
    view.layer.zPosition = 0
  }
}
