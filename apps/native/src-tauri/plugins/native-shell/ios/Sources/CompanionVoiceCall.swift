import AVFoundation
import os
import UIKit

struct CompanionCallEvent: Encodable {
  let type: String
  var state: String? = nil
  var error: String? = nil
  var path: String? = nil
  var level: Double? = nil
  /// Why the turn ended on a `recording` event: `silence` or `limit` (the 20 s cut, i.e. no pause was heard).
  var reason: String? = nil
}

/// Foreground hands-free capture. Audio stays on the companion until each utterance
/// is handed to the existing authenticated Mac transcription path.
final class CompanionVoiceCall: NSObject, AVSpeechSynthesizerDelegate {
  private static let logger = Logger(subsystem: "com.freddai.companion", category: "voice-call")
  /// Visible in Console.app / `log stream --predicate 'subsystem == "com.freddai" AND category == "call"'`.
  static let callLog = Logger(subsystem: "com.freddai", category: "call")
  /// Read on device or simulator with: log stream --level info --predicate 'subsystem == "com.freddai.companion" AND category == "voice-call"'
  private static let settleAfterPlayback: TimeInterval = 0.3
  var emit: ((CompanionCallEvent) -> Void)?
  /// Raw 0...1 input level on every meter tick (main thread), for the native call controls' waveform. Never crosses to the web layer.
  var onLevel: ((CGFloat) -> Void)?
  private let recorder = VoiceRecorder()
  private let speaker = AVSpeechSynthesizer()
  private var active = false
  private var generation = 0
  private var endpointer = CallEndpointer()
  private var lastCadenceSecond = -1
  private var lastLoggedFloor = 0.0
  private var background: NSObjectProtocol?
  private var interruption: NSObjectProtocol?
  private var routeChange: NSObjectProtocol?
  private var sessionActive = false
  /// True between an interruption beginning and ending; the call is paused, not dead.
  private var listening = true
  private var interrupted = false

  override init() {
    super.init()
    speaker.delegate = self
    recorder.manageSession = false
    recorder.onTick = { [weak self] elapsed in self?.tick(elapsed) }
    recorder.onLimit = { [weak self] in self?.segment(reason: .limit) }
    background = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in self?.interrupt("Call paused while Freddai is in the background. End the call and start again to resume.") }
    interruption = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
      self?.handleInterruption(note)
    }
    routeChange = NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { note in
      // Log only: restarting on route changes would reintroduce the on/off churn.
      let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ?? 0
      let reason = AVAudioSession.RouteChangeReason(rawValue: raw).map { "\($0)" } ?? "unknown(\(raw))"
      let route = AVAudioSession.sharedInstance().currentRoute
      let inputs = route.inputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",")
      let outputs = route.outputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",")
      Self.callLog.info("call.audio route_change reason=\(reason, privacy: .public) inputs=[\(inputs, privacy: .public)] outputs=[\(outputs, privacy: .public)]")
    }
  }
  deinit {
    if let background = background { NotificationCenter.default.removeObserver(background) }
    if let interruption = interruption { NotificationCenter.default.removeObserver(interruption) }
    if let routeChange = routeChange { NotificationCenter.default.removeObserver(routeChange) }
  }
  /// One session for the whole call: no mixWithOthers/duckOthers, so other audio pauses and stays paused.
  private func activateSession() throws {
    let session = AVAudioSession.sharedInstance()
    try session.setCategory(.playAndRecord, mode: .voiceChat, options: [.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker])
    try session.setActive(true)
    sessionActive = true
    Self.callLog.info("call.audio activate category=playAndRecord mode=voiceChat")
  }
  private func deactivateSession(_ why: String) {
    guard sessionActive else { return }
    sessionActive = false
    do {
      try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
      Self.callLog.info("call.audio deactivate why=\(why, privacy: .public)")
    } catch {
      Self.callLog.error("call.audio deactivate failed why=\(why, privacy: .public): \(String(describing: error), privacy: .public)")
    }
  }
  private func handleInterruption(_ note: Notification) {
    guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt, let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
    switch type {
    case .began:
      Self.callLog.info("call.audio interruption began active=\(self.active, privacy: .public)")
      guard active else { return }
      interrupted = true
      recorder.cancel(); speaker.stopSpeaking(at: .immediate)
      state("paused")
    case .ended:
      let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map { AVAudioSession.InterruptionOptions(rawValue: $0) } ?? []
      let shouldResume = options.contains(.shouldResume)
      Self.callLog.info("call.audio interruption ended shouldResume=\(shouldResume, privacy: .public) active=\(self.active, privacy: .public)")
      guard interrupted else { return }
      interrupted = false
      guard active else { return }
      guard shouldResume else { interrupt("Microphone interrupted. End the call and start again to resume."); return }
      do { try activateSession(); if listening { try record(settle: Self.settleAfterPlayback) } }
      catch {
        Self.callLog.error("call.audio resume after interruption failed: \(String(describing: error), privacy: .public)")
        interrupt("Microphone could not resume: \(error.localizedDescription)")
      }
    @unknown default: break
    }
  }
  private func state(_ value: String, error: String? = nil) { emit?(CompanionCallEvent(type: "state", state: value, error: error)) }
  private func interrupt(_ message: String) {
    guard active else { return }
    generation += 1; active = false; interrupted = false; recorder.cancel(); speaker.stopSpeaking(at: .immediate)
    deactivateSession("interrupt")
    state("error", error: message)
  }
  func control(_ action: String, text: String?, completion rawCompletion: @escaping (String?) -> Void) {
    Self.callLog.info("control action=\(action, privacy: .public) active=\(self.active, privacy: .public)")
    let completion: (String?) -> Void = { error in
      if let error = error { Self.callLog.error("control action=\(action, privacy: .public) failed: \(error, privacy: .public)") }
      else { Self.callLog.info("control action=\(action, privacy: .public) ok") }
      rawCompletion(error)
    }
    switch action {
    case "start":
      generation += 1
      let token = generation
      VoiceRecorder.requestPermission { [weak self] allowed in
        Self.callLog.info("microphone permission allowed=\(allowed, privacy: .public)")
        guard let self = self, token == self.generation else { completion("Call cancelled"); return }
        guard allowed else { completion(VoiceRecorder.deniedMessage); return }
        self.active = true
        self.listening = true
        self.endpointer = CallEndpointer()
        do { try self.activateSession(); try self.record(); completion(nil) }
        catch { self.active = false; self.deactivateSession("start_failed"); Self.callLog.error("record() failed: \(String(describing: error), privacy: .public)"); completion("Microphone could not start: \(error.localizedDescription)") }
      }
    case "stop":
      generation += 1; active = false; interrupted = false; recorder.cancel(); speaker.stopSpeaking(at: .immediate); deactivateSession("stop"); state("idle"); completion(nil)
    case "pause": listening = false; recorder.cancel(); state("paused"); completion(nil)
    case "resume":
      guard active else { completion("No voice call is running"); return }
      guard !interrupted else { completion("The microphone is still interrupted"); return }
      do {
        try record(settle: Self.settleAfterPlayback)
        listening = true
        completion(nil)
      } catch { completion(error.localizedDescription) }
    case "speak":
      recorder.cancel()
      speaker.speak(AVSpeechUtterance(string: text ?? "")); completion(nil)
    case "stopSpeaking": speaker.stopSpeaking(at: .immediate); completion(nil)
    default: completion("Unknown call action")
    }
  }
  /// `settle`: seconds at the start of the recording that only feed the noise floor (speaker tail after TTS).
  private func record(settle: TimeInterval = 0) throws {
    guard !recorder.isRecording else { return }
    endpointer.reset(settle: settle); lastCadenceSecond = -1; lastLoggedFloor = endpointer.floor
    try recorder.start(meterInterval: 0.04); state("listening")
  }
  private func tick(_ elapsed: TimeInterval) {
    let amplitude = Double(recorder.level * recorder.level)
    emit?(CompanionCallEvent(type: "level", level: amplitude))
    onLevel?(CGFloat(amplitude.squareRoot()))
    let decision = endpointer.tick(amplitude: amplitude, elapsed: elapsed)
    logCadence()
    switch decision {
    case .speechStart:
      let s = endpointer.snapshot
      CallDiagnosticsFile.append("speech_start elapsedMs=\(s.elapsedMs) amplitude=\(fmt(s.amplitude)) floor=\(fmt(s.floor)) startThreshold=\(fmt(s.startThreshold))")
      Self.logger.notice("speech_start elapsedMs=\(s.elapsedMs, privacy: .public) amplitude=\(s.amplitude, privacy: .public) floor=\(s.floor, privacy: .public) startThreshold=\(s.startThreshold, privacy: .public)")
      emit?(CompanionCallEvent(type: "speech-start")); state("speech")
    case .endOfTurn(let reason): segment(reason: reason)
    case .none: break
    }
  }
  /// Once per second of the current recording: enough to see why a turn did or did not end.
  private func logCadence() {
    let s = endpointer.snapshot
    if endpointer.utteranceOpen, lastLoggedFloor > 0, abs(s.floor / lastLoggedFloor - 1) >= 0.25 {
      CallDiagnosticsFile.append("floor_update elapsedMs=\(s.elapsedMs) from=\(fmt(lastLoggedFloor)) to=\(fmt(s.floor)) amplitude=\(fmt(s.amplitude)) voicedThreshold=\(fmt(s.voicedThreshold)) speechPeak=\(fmt(s.speechPeak)) utterancePeak=\(fmt(endpointer.utterancePeak))")
      lastLoggedFloor = s.floor
    }
    guard s.elapsedMs / 1000 != lastCadenceSecond else { return }
    lastCadenceSecond = s.elapsedMs / 1000
    Self.logger.info("meter state=\(s.phase.rawValue, privacy: .public) amplitude=\(s.amplitude, privacy: .public) db=\(CallEndpointer.db(s.amplitude), format: .fixed(precision: 1), privacy: .public) floor=\(s.floor, privacy: .public) startThreshold=\(s.startThreshold, privacy: .public) voicedThreshold=\(s.voicedThreshold, privacy: .public) speechPeak=\(s.speechPeak, privacy: .public) msSinceVoiced=\(s.msSinceVoiced, privacy: .public)")
  }
  private func segment(reason: CallEndpointer.Reason) {
    guard active, listening, !interrupted else { return }
    let heard = endpointer.utteranceOpen
    let s = endpointer.snapshot
    let result = recorder.stop()
    let durationMs = result?.durationMs ?? s.elapsedMs
    CallDiagnosticsFile.append("end_of_turn reason=\(reason.rawValue) heard=\(heard) durationMs=\(durationMs) floorAtStart=\(fmt(s.floorAtStart)) floorAtEnd=\(fmt(s.floor)) startThreshold=\(fmt(s.startThreshold)) voicedThreshold=\(fmt(s.voicedThreshold)) speechPeak=\(fmt(s.speechPeak)) utterancePeak=\(fmt(endpointer.utterancePeak)) lastAmplitude=\(fmt(s.amplitude))")
    Self.logger.notice("end_of_turn reason=\(reason.rawValue, privacy: .public) heard=\(heard, privacy: .public) durationMs=\(durationMs, privacy: .public) floorAtStart=\(s.floorAtStart, privacy: .public) floorAtEnd=\(s.floor, privacy: .public) voicedThreshold=\(s.voicedThreshold, privacy: .public) speechPeak=\(s.speechPeak, privacy: .public) lastAmplitude=\(s.amplitude, privacy: .public) lastDb=\(CallEndpointer.db(s.amplitude), format: .fixed(precision: 1), privacy: .public)")
    if heard && reason == .limit {
      CallDiagnosticsFile.append("endpoint_forced durationMs=\(durationMs) floor=\(fmt(s.floor)) voicedThreshold=\(fmt(s.voicedThreshold)) speechPeak=\(fmt(s.speechPeak)) lastAmplitude=\(fmt(s.amplitude)) no pause was detected before the hard cut")
      Self.logger.warning("endpoint_forced durationMs=\(durationMs, privacy: .public) floor=\(s.floor, privacy: .public) voicedThreshold=\(s.voicedThreshold, privacy: .public) speechPeak=\(s.speechPeak, privacy: .public) lastAmplitude=\(s.amplitude, privacy: .public): no pause was detected before the hard cut")
    }
    if let result = result {
      if heard { emit?(CompanionCallEvent(type: "recording", path: result.url.path, reason: reason.rawValue)) }
      else { AttachmentStore.discard([result.url.path]) }
    }
    if active {
      do { try record() } catch { interrupt(error.localizedDescription) }
    }
  }
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) { emit?(CompanionCallEvent(type: "tts-start")) }
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { emit?(CompanionCallEvent(type: "tts-end")) }
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { emit?(CompanionCallEvent(type: "tts-end")) }
}

private func fmt(_ value: Double) -> String { String(format: "%.5f", value) }

/// Structured call-endpointer lines in a file the Mac can pull (os_log is not retrievable after the fact):
/// `xcrun devicectl device copy from --device <id> --domain-type appDataContainer --domain-identifier com.freddai.companion --source Library/Caches/call-endpointer.log --destination ./call-endpointer.log`
/// Capped: when the file passes 256 KB it is rotated to `call-endpointer.previous.log`.
enum CallDiagnosticsFile {
  private static let queue = DispatchQueue(label: "com.freddai.call-diagnostics")
  private static let limit = 256 * 1024
  static func append(_ line: String) {
    let stamp = Date().timeIntervalSince1970
    queue.async {
      guard let dir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first else { return }
      let url = dir.appendingPathComponent("call-endpointer.log")
      let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? Int) ?? 0
      if size > limit {
        let previous = dir.appendingPathComponent("call-endpointer.previous.log")
        try? FileManager.default.removeItem(at: previous)
        try? FileManager.default.moveItem(at: url, to: previous)
      }
      guard let data = String(format: "%.3f call.endpointer.%@\n", stamp, line).data(using: .utf8) else { return }
      if let handle = try? FileHandle(forWritingTo: url) { defer { try? handle.close() }; _ = try? handle.seekToEnd(); try? handle.write(contentsOf: data) }
      else { try? data.write(to: url) }
    }
  }
}
