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
  /// On a `recording` event: milliseconds between the last voiced audio and this event (the end-of-turn detector's own measure), so the web layer can time the send from when the user actually stopped.
  var msSinceVoiced: Int? = nil
  /// On a `recording` event: this utterance started as a barge-in over a reply (the reply was paused, awaiting the Mac's verdict on this segment).
  var bargeIn: Bool? = nil
  /// `barge-in` events: `armed` / `unavailable` / `triggered` / `resumed` / `abandoned`, with the capture mode, route and the trigger numbers.
  var mode: String? = nil
  var route: String? = nil
  var floor: Double? = nil
  var msSinceOnset: Int? = nil
  var pausedMs: Int? = nil
  /// `chime` events (`state`: played / skipped / failed): the controller's turn id the chime was requested for, and the capture path it played on (`mode`: voice_processing / plain / legacy).
  var turn: String? = nil
  var chimeMs: Int? = nil
  /// On a `standby-command` event: the command text, i.e. the words recognized on this iPhone AFTER the "Hey Freddy" wake phrase. The only place recognizer text is ever emitted.
  var text: String? = nil
  /// On a failed `standby` `off` event: the microphone stays closed (no recording) until the user resumes or retries.
  var held: Bool? = nil
}

/// Foreground hands-free capture. Audio stays on the companion until each utterance
/// is handed to the existing authenticated Mac transcription path.
final class CompanionVoiceCall: NSObject, AVSpeechSynthesizerDelegate, AVAudioPlayerDelegate {
  private static let logger = Logger(subsystem: "com.freddai.companion", category: "voice-call")
  /// Visible in Console.app / `log stream --predicate 'subsystem == "com.freddai" AND category == "call"'`.
  static let callLog = Logger(subsystem: "com.freddai", category: "call")
  /// Read on device or simulator with: log stream --level info --predicate 'subsystem == "com.freddai.companion" AND category == "voice-call"'
  private static let settleAfterPlayback: TimeInterval = 0.3
  var emit: ((CompanionCallEvent) -> Void)?
  /// Raw 0...1 input level on every meter tick (main thread), for the native call controls' waveform. Never crosses to the web layer.
  var onLevel: ((CGFloat) -> Void)?
  private let recorder = VoiceRecorder()
  /// Whatever records the call: the legacy `AVAudioRecorder`, or (when voice barge-in is available) the voice-processing engine.
  private var capture: CallCapturing {
    #if targetEnvironment(simulator)
    if ControlProbe.enabled { return ControlProbe.shared }
    #endif
    return engineAudio ?? captureEngine ?? recorder
  }
  /// The barge-in engine (voice-processing or plain). Every barge-in branch keys off this; it is nil on routes where barge-in is unavailable.
  private var engineAudio: CallAudioEngine?
  /// Capture-only engine (`.plain`, nothing is ever scheduled on its player nodes): used where barge-in is unavailable for a ROUTE reason (Bluetooth HFP, CarPlay, AirPlay ...).
  /// One input tap runs for the whole call; turns, pauses and resumes only open/close files on it, because iOS refuses to START mic input from the background.
  /// Semantics stay "tap to interrupt": replies play through `AVAudioPlayer`, the mic is not monitored during replies.
  private var captureEngine: CallAudioEngine?
  /// The mic could not be (re)started while the app was not active. The call stays alive (replies still play); it is reopened on return to the foreground.
  private var micLost = false
  private var bargeInPolicy = BargeInPolicy.unavailable("not_started")
  private var bargeInDetector = BargeInDetector()
  /// A reply is being played (or is between its chunks) and the engine path is monitoring for the user's voice instead of recording.
  private var replyActive = false
  private var chunkSerial = 0
  private var lastMonitorElapsed = 0.0
  private var monitorTicks = 0
  private var lastResidualLogged = -1.0
  /// The reply was paused because the user spoke; waiting for the controller's verdict (`bargeInResume` / `stopSpeaking`).
  private var bargeInPending = false
  /// Recordings made while a barge-in is pending are flagged, so the controller can tell them from ordinary turns.
  private var bargeInSegment = false
  private var bargeInTriggeredAt: Date?
  private var bargeInEndedAt: Date?
  private var bargeInSafety: DispatchWorkItem?
  private var resumeAfterUtterance = false
  private var heldReply: (buffer: AVAudioPCMBuffer, completion: (String?) -> Void)?
  private var replyIdle: DispatchWorkItem?
  private var engineFlapTimes: [Date] = []
  private static let replyIdleSeconds: TimeInterval = 8
  private static let preRollSeconds = 1.0
  private static let bargeInSafetySeconds: TimeInterval = 12
  private let speaker = AVSpeechSynthesizer()
  private var replyPlayer: AVAudioPlayer?
  /// Legacy path only (no engine): the "sent" chime. Its own player, no delegate; never the reply player.
  private var chimeLegacyPlayer: AVAudioPlayer?
  private var replyCompletion: ((String?) -> Void)?
  private var active = false
  private(set) var inputBlocked = false

  // MARK: Standby Mode state (see CallStandby.swift; methods in the extension at the end of this file)
  private let standbyRecognizer = StandbyRecognizer()
  private var standby = StandbyController()
  private var standbyPump: Timer?
  /// The saved "Standby Mode" preference (`standby-arm`): the next call starts in standby and never opens a recording.
  private var standbyArmed = false
  /// A standby failure (or standby start-up) keeps the microphone CLOSED: no recording, input gated, until the user resumes or retries. Never falls back to recording.
  private var standbyHeld = false
  private var standbyHeldReported = false
  private var standbyLastFailure: String?
  /// True while `standbyEnable` runs: a recognizer failure then is reported by the action's completion, not also by an `off` event's `error`.
  private var standbyEnabling = false

  /// Independent of playback pauses. Only a matching user unmute can release it.
  func blockInput() {
    inputBlocked = true
    engineAudio?.setInputBlocked(true)
    captureEngine?.setInputBlocked(true)
    pausedByUser = true
    listening = false
    capture.cancel()
    engineAudio?.stopMonitoring()
    standbyRun(standby.mute(now: standbyNow()))
  }

  func releaseInput() {
    if !standbyHeld { engineAudio?.setInputBlocked(false); captureEngine?.setInputBlocked(false) }   // a held standby keeps the input gated
    inputBlocked = false
    // Standby only: unmuting must leave the call able to open the command recording even if no `resume` follows (normal mode is untouched).
    if standby.isEnabled { pausedByUser = false; listening = true }
    standbyRun(standby.unmute(now: standbyNow()))
  }
  private var generation = 0
  /// The `start` generation whose call-start cue already played (once per call: never again on recovery, resume, route restarts or later listening turns).
  private var startCueGeneration = -1
  private var endpointer = CallEndpointer()
  private var lastCadenceSecond = -1
  private var lastLoggedFloor = 0.0
  private var lastTraceSlot = -1
  private var background: NSObjectProtocol?
  private var interruption: NSObjectProtocol?
  private var routeChange: NSObjectProtocol?
  private var sessionActive = false
  /// True between an interruption beginning and ending; the call is paused, not dead.
  private var listening = true
  private var interrupted = false
  /// True only while the user's own `pause` is in force. Interruptions never touch it, and it decides whether recovery reopens the mic.
  private var pausedByUser = false
  private var didBecomeActive: NSObjectProtocol?
  private var willResignActive: NSObjectProtocol?
  private var protectedDataUnavailable: NSObjectProtocol?
  private var protectedDataAvailable: NSObjectProtocol?
  /// Holds mic input I/O open while the app is not active so recorders can start in the background.
  private let keepAlive = CallBackgroundKeepAlive()
  private var pickerPresented: NSObjectProtocol?
  private var pickerDismissed: NSObjectProtocol?
  /// Pending recovery attempts after an interruption began (about 1 s, 3 s, 7 s). Main queue only, like every handler here.
  private var watchdog: [DispatchWorkItem] = []
  static let watchdogDelays: [TimeInterval] = [1, 3, 7]

  override init() {
    super.init()
    speaker.delegate = self
    recorder.manageSession = false
    wire(recorder)
    didBecomeActive = NotificationCenter.default.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self = self else { return }
      // Foreground again: release the background mic hold whether or not a call is active.
      if self.keepAlive.isRunning { self.stopKeepAlive("did_become_active") }
      guard self.active else { return }
      self.audioLog("did_become_active \(self.snapshot())"); self.emitDiag("app_state did_become_active")
      if self.micLost, !self.interrupted { self.healMic(why: "did_become_active") }
      guard self.interrupted else { return }
      self.audioLog("did_become_active while interrupted: attempting recovery")
      self.attemptRecovery("did_become_active")
    }
    willResignActive = NotificationCenter.default.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self, self.active else { return }
      self.audioLog("will_resign_active \(self.snapshot())"); self.emitDiag("app_state will_resign_active")
      // The app is leaving the foreground (home, lock, app switch): hold the mic input open so per-turn recorders can still start.
      self.startKeepAlive("will_resign_active")
    }
    protectedDataUnavailable = NotificationCenter.default.addObserver(forName: UIApplication.protectedDataWillBecomeUnavailableNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self, self.active else { return }
      self.audioLog("device_locked \(self.snapshot())"); self.emitDiag("app_state device_locked")
    }
    protectedDataAvailable = NotificationCenter.default.addObserver(forName: UIApplication.protectedDataDidBecomeAvailableNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self, self.active else { return }
      self.audioLog("device_unlocked \(self.snapshot())"); self.emitDiag("app_state device_unlocked")
    }
    background = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      guard let self, self.active else { return }
      // The audio background mode keeps the already active play-and-record session running.
      // An actual audio-session interruption still uses the recovery path below.
      self.audioLog("did_enter_background \(self.snapshot())"); self.emitDiag("app_state did_enter_background")
      if !self.interrupted, !self.keepAlive.isRunning { self.startKeepAlive("did_enter_background") }
    }
    // Attachment pickers (the "+" button during a call): log them, and if the camera left the mic stopped, reopen it. Harmless when no call is active.
    pickerPresented = NotificationCenter.default.addObserver(forName: .freddaiAttachmentPickerPresented, object: nil, queue: .main) { [weak self] note in
      guard let self, self.active else { return }
      self.audioLog("attachment_picker_presented kind=\(note.userInfo?["kind"] as? String ?? "unknown") \(self.snapshot())")
    }
    pickerDismissed = NotificationCenter.default.addObserver(forName: .freddaiAttachmentPickerDismissed, object: nil, queue: .main) { [weak self] note in
      guard let self, self.active else { return }
      self.audioLog("attachment_picker_dismissed kind=\(note.userInfo?["kind"] as? String ?? "unknown") \(self.snapshot())")
      // An interruption has its own recovery. Otherwise, if the mic should be on but the recorder is not running, reuse the recorder-trouble path.
      guard !self.interrupted, !self.pausedByUser, self.listening, !self.capture.isRecording, !(self.replyActive && self.engineAudio != nil) else { return }
      self.recorderTrouble("attachment_picker_closed")
    }
    interruption = NotificationCenter.default.addObserver(forName: AVAudioSession.interruptionNotification, object: nil, queue: .main) { [weak self] note in
      self?.handleInterruption(note)
    }
    routeChange = NotificationCenter.default.addObserver(forName: AVAudioSession.routeChangeNotification, object: nil, queue: .main) { [weak self] note in
      // Log only: restarting on route changes would reintroduce the on/off churn.
      let raw = note.userInfo?[AVAudioSessionRouteChangeReasonKey] as? UInt ?? 0
      let reason = AVAudioSession.RouteChangeReason(rawValue: raw).map { "\($0)" } ?? "unknown(\(raw))"
      let session = AVAudioSession.sharedInstance()
      let ports: (AVAudioSessionRouteDescription?) -> String = { route in
        guard let route = route else { return "none" }
        return "in=[" + route.inputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",") + "] out=[" + route.outputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",") + "]"
      }
      let previous = note.userInfo?[AVAudioSessionRouteChangePreviousRouteKey] as? AVAudioSessionRouteDescription
      self?.applySpeakerRoute("route_change \(reason)")
      self?.audioLog("route_change reason=\(reason) old{\(ports(previous))} new{\(ports(session.currentRoute))} category=\(session.category.rawValue) mode=\(session.mode.rawValue) options=\(session.categoryOptions.rawValue) \(self?.snapshot() ?? "")")
    }
  }
  private func wire(_ source: CallCapturing) {
    source.onTick = { [weak self] elapsed in self?.tick(elapsed) }
    source.onLimit = { [weak self] in self?.segment(reason: .limit) }
    source.onTrouble = { [weak self] why in self?.recorderTrouble(why) }
  }
  deinit {
    keepAlive.stop(why: "deinit")
    captureEngine?.shutdown()
    if let willResignActive = willResignActive { NotificationCenter.default.removeObserver(willResignActive) }
    if let protectedDataUnavailable = protectedDataUnavailable { NotificationCenter.default.removeObserver(protectedDataUnavailable) }
    if let protectedDataAvailable = protectedDataAvailable { NotificationCenter.default.removeObserver(protectedDataAvailable) }
    if let background = background { NotificationCenter.default.removeObserver(background) }
    if let interruption = interruption { NotificationCenter.default.removeObserver(interruption) }
    if let routeChange = routeChange { NotificationCenter.default.removeObserver(routeChange) }
    if let didBecomeActive = didBecomeActive { NotificationCenter.default.removeObserver(didBecomeActive) }
    if let pickerPresented = pickerPresented { NotificationCenter.default.removeObserver(pickerPresented) }
    if let pickerDismissed = pickerDismissed { NotificationCenter.default.removeObserver(pickerDismissed) }
  }
  /// Timestamped line in both os_log and the on-disk call log (os_log cannot be pulled from the phone afterwards).
  private func audioLog(_ line: String) {
    Self.callLog.info("call.audio \(line, privacy: .public)")
    CallDiagnosticsFile.append("audio \(line)")
  }
  /// Log-only event so the full cause of a failure reaches the Mac log (JS logs it as `call.native_event type=diag`); the web layer never acts on it.
  private func emitDiag(_ line: String) {
    emit?(CompanionCallEvent(type: "diag", reason: line))
  }
  /// Starts the background mic hold when the policy allows; a failure is logged in full and emitted to the Mac log.
  private func startKeepAlive(_ why: String) {
    guard CallBackgroundPolicy.shouldRunKeepAlive(callActive: active, interrupted: interrupted, appActive: UIApplication.shared.applicationState == .active, continuousCapture: engineAudio != nil || captureEngine != nil) else {
      audioLog("keepalive skipped why=\(why) \(snapshot())"); return
    }
    let ok = keepAlive.start(why: why)
    audioLog("keepalive start why=\(why) ok=\(ok) \(snapshot())"); emitDiag("keepalive start why=\(why) ok=\(ok)")
    if !ok {
      let detail = keepAlive.lastFailure ?? "unknown"
      audioLog("keepalive start failed \(detail)")
      emitDiag("keepalive start failed \(detail) \(snapshot())")
    }
  }
  private func stopKeepAlive(_ why: String) {
    guard keepAlive.isRunning else { return }
    keepAlive.stop(why: why)
    audioLog("keepalive stop why=\(why)")
  }
  /// Local notification so a call that died while the app was not visible is never silent.
  private func notifyFailureIfHidden(title: String, body: String) {
    guard CallBackgroundPolicy.shouldNotifyFailure(appActive: UIApplication.shared.applicationState == .active) else { return }
    CallFailureNotice.post(title: title, body: body) { [weak self] line in
      DispatchQueue.main.async { self?.audioLog(line) }
    }
  }
  /// The VoiceRecorder start failure carries its one-line diagnostic in userInfo.
  private func diagnostic(of error: Error) -> String {
    (error as NSError).userInfo["diagnostic"] as? String ?? String(describing: error)
  }
  private func appStateName() -> String {
    switch UIApplication.shared.applicationState {
    case .active: return "active"
    case .inactive: return "inactive"
    case .background: return "background"
    @unknown default: return "unknown"
    }
  }
  /// Full NSError detail (domain, code, userInfo) for the log lines that must prove why a start was refused.
  private func errorDetail(_ error: Error) -> String {
    let ns = error as NSError
    return "domain=\(ns.domain) code=\(ns.code) userInfo=\(ns.userInfo) description=\(ns.localizedDescription)"
  }
  /// The mic could not be (re)started. In the background the call is NOT ended: mark the mic lost, tell the user, and let the foreground return (or the next `resume`) reopen it.
  /// Returns true when the failure was handled that way (app not active, call live); false means the caller handles it as before.
  @discardableResult
  private func markMicLostIfBackground(_ why: String, error: Error?) -> Bool {
    guard active, UIApplication.shared.applicationState != .active else { return false }
    let first = !micLost
    micLost = true
    let detail = error.map { errorDetail($0) } ?? "-"
    audioLog("mic_lost why=\(why) appState=\(appStateName()) first=\(first) error=\(detail) \(snapshot())")
    guard first else { return true }
    emitDiag("mic_lost why=\(why) appState=\(appStateName()) error=\(detail) \(snapshot())")
    emit?(CompanionCallEvent(type: "interruption", state: "mic_lost", error: error?.localizedDescription ?? why, reason: why))
    notifyFailureIfHidden(title: "Master Chief can't hear you", body: "The microphone stopped while Freddai was in the background. Open Freddai to continue the call.")
    return true
  }
  private func clearMicLost(_ why: String, emitRecovered: Bool = true) {
    guard micLost else { return }
    micLost = false
    audioLog("mic_recovered why=\(why) \(snapshot())"); emitDiag("mic_recovered why=\(why)")
    if emitRecovered { emit?(CompanionCallEvent(type: "interruption", state: "recovered", reason: why)) }
  }
  /// Foreground again (or a `resume`) with the mic lost: reopen the session if needed and start listening, unless a reply is still playing (the JS `resume` after it does that).
  /// `pausedByUser` is also set by the JS `pause` around replies on the legacy path, so it is cleared here rather than read as a user mute.
  private func healMic(why: String) {
    guard active, micLost, !interrupted else { return }
    if replyPlayer != nil { audioLog("mic_recover deferred why=\(why) reason=reply_playing \(snapshot())"); return }
    // The user's own mute (as the call controls show it) outlives a lost mic: never reopen the microphone for someone who muted.
    if inputBlocked || CallLockScreen.shared.userMuted { audioLog("mic_recover skipped why=\(why) reason=user_muted \(snapshot())"); clearMicLost(why); return }
    do {
      if !sessionActive { try activateSession() }
      pausedByUser = false; listening = true
      if capture.isRecording { state("listening") } else { try record(settle: Self.settleAfterPlayback) }
      clearMicLost(why)
    } catch {
      audioLog("mic_recover failed why=\(why) error=\(errorDetail(error)) \(snapshot())")
      emitDiag("mic_recover failed why=\(why) error=\(errorDetail(error)) \(snapshot())")
      emit?(CompanionCallEvent(type: "interruption", state: "unrecovered", error: error.localizedDescription, reason: why))
    }
  }
  private func snapshot() -> String {
    "standby=\(standby.eventState) active=\(active) interrupted=\(interrupted) pausedByUser=\(pausedByUser) listening=\(listening) micLost=\(micLost) recording=\(capture.isRecording) session=\(sessionActive)\(captureEngine.map { " capture=engine_plain running=\($0.running)" } ?? "")\(engineAudio.map { " engine=\($0.mode.rawValue) monitoring=\($0.monitoring) replyActive=\(replyActive) bargeInPending=\(bargeInPending)" } ?? "")"
  }
  /// One session for the whole call: no mixWithOthers/duckOthers, so other audio pauses and stays paused.
  private func activateSession() throws {
    let session = AVAudioSession.sharedInstance()
    do {
      // Mode .default, not .voiceChat: the call uses AVAudioRecorder + AVAudioPlayer, not the voice-processing I/O unit, and Apple documents that a chat mode without that unit
      // "disables dynamic processing on input and output, which results in a lower playback level". The same doc says that instantiating the voice-processing unit under
      // `.default` does NOT change the mode, so the engine path (`CallAudioEngine`, voice barge-in) keeps this mode and its full playback level. The legacy path (tap to interrupt) pauses the mic during replies.
      // Set once per call (no reconfiguration between mic pause and playback); defaultToSpeaker keeps the loudspeaker as the built-in output.
      try session.setCategory(.playAndRecord, mode: .default, options: [.allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker])
      try session.setActive(true)
      sessionActive = true
      applySpeakerRoute("activate")
      audioLog("activate ok category=playAndRecord requestedMode=default \(snapshot()) \(routeSummary())")
    } catch {
      audioLog("activate failed error=\(String(describing: error)) \(snapshot())")
      emitDiag("activate failed error=\(String(describing: error)) \(snapshot())")
      throw error
    }
  }
  /// Output ports + volumes, so the real route is provable from the phone log.
  private func routeSummary() -> String {
    let session = AVAudioSession.sharedInstance()
    let outs = session.currentRoute.outputs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",")
    return "routeOut=[\(outs)] mode=\(session.mode.rawValue) outputVolume=\(session.outputVolume)"
  }
  /// Speaker is the default call output. Re-applied after every session (re)configuration because iOS drops the override on category/route changes; external outputs are left alone.
  private func applySpeakerRoute(_ why: String) {
    let session = AVAudioSession.sharedInstance()
    let outputs = session.currentRoute.outputs.map { $0.portType.rawValue }
    guard CallRoutePolicy.shouldForceSpeaker(outputs: outputs, preferSpeaker: true) else { return }
    do { try session.overrideOutputAudioPort(.speaker); audioLog("route override speaker why=\(why) \(routeSummary())") }
    catch { audioLog("route override failed why=\(why) error=\(String(describing: error)) \(routeSummary())") }
  }
  private func deactivateSession(_ why: String) {
    guard sessionActive else { return }
    sessionActive = false
    do {
      try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
      audioLog("deactivate ok why=\(why) \(snapshot())")
    } catch {
      audioLog("deactivate failed why=\(why) error=\(String(describing: error))")
    }
  }
  private func cancelRecorder(_ why: String) {
    audioLog("recorder cancel why=\(why) wasRecording=\(capture.isRecording)")
    capture.cancel()
    engineAudio?.stopMonitoring()
  }
  private func cancelWatchdog() {
    if !watchdog.isEmpty { audioLog("watchdog cancelled pending=\(watchdog.filter { !$0.isCancelled }.count)") }
    watchdog.forEach { $0.cancel() }
    watchdog = []
  }
  private func scheduleWatchdog() {
    cancelWatchdog()
    let delays = Self.watchdogDelays
    for (index, delay) in delays.enumerated() {
      let item = DispatchWorkItem { [weak self] in
        guard let self = self, self.active, self.interrupted else { return }
        self.attemptRecovery("watchdog \(index + 1)/\(delays.count) after \(delay)s", last: index == delays.count - 1)
      }
      watchdog.append(item)
      DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: item)
    }
  }
  /// Reopens the session and, unless the user paused, the recorder. Idempotent: `record()` never starts a second recorder, and it is a no-op unless the call is active and interrupted.
  private func recover(_ why: String) throws {
    let plan = CallRecovery.plan(active: active, interrupted: interrupted, pausedByUser: pausedByUser)
    let before = snapshot()
    audioLog("recover why=\(why) plan=\(plan) before{\(before)}")
    guard plan != .none else { return }
    try activateSession()
    if plan == .reopenMic {
      if capture.isRecording { state("listening") }
      else {
        do { try record(settle: Self.settleAfterPlayback) }
        catch { markMicLostIfBackground("recover_failed:\(why)", error: error); throw error }
      }
    }
    interrupted = false
    standbyRun(standby.interruptionEnded(now: standbyNow()))
    cancelWatchdog()
    clearMicLost("recover:\(why)", emitRecovered: false)
    audioLog("recover ok why=\(why) plan=\(plan) after{\(snapshot())}")
    if UIApplication.shared.applicationState != .active { startKeepAlive("recovered_in_background") }
    emit?(CompanionCallEvent(type: "interruption", state: "recovered", reason: why))
  }
  /// One recovery attempt that never throws: a failed `setActive` (a real phone call, Siri) is expected, logged, and left for the next attempt.
  private func attemptRecovery(_ why: String, last: Bool = false) {
    do { try recover(why) }
    catch {
      audioLog("recover failed why=\(why) last=\(last) error=\(String(describing: error)) \(snapshot())")
      if last {
        state("paused", error: nil)
        emit?(CompanionCallEvent(type: "interruption", state: "unrecovered", error: error.localizedDescription, reason: why))
        notifyFailureIfHidden(title: "Call paused", body: "Freddai could not get the microphone back. Open Freddai to resume.")
      }
    }
  }
  /// The recorder died or the audio engine reconfigured under a listening call (not an interruption).
  private func recorderTrouble(_ why: String) {
    audioLog("recorder trouble why=\(why) \(snapshot())")
    // The engine's own configuration-change handler (`engineConfigurationChanged`) owns engine reconfigurations.
    if engineAudio != nil, why.hasPrefix("engine_configuration_change") { return }
    guard active, !interrupted, !pausedByUser, listening, !capture.isRecording else { return }
    do { try activateSession(); try record(settle: Self.settleAfterPlayback); audioLog("recorder restarted after \(why) \(snapshot())"); clearMicLost("recorder_trouble:\(why)") }
    catch {
      audioLog("recorder restart failed after \(why) error=\(errorDetail(error))")
      // Background: the call stays alive with a lost mic (`mic_lost` event + notice) instead of the generic "unrecovered" path.
      if markMicLostIfBackground("recorder_trouble:\(why)", error: error) { return }
      emit?(CompanionCallEvent(type: "interruption", state: "unrecovered", error: error.localizedDescription, reason: why))
      notifyFailureIfHidden(title: "Call paused", body: "Freddai could not get the microphone back. Open Freddai to resume.")
    }
  }
  private func handleInterruption(_ note: Notification) {
    guard let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt, let type = AVAudioSession.InterruptionType(rawValue: raw) else { return }
    switch type {
    case .began:
      var extras = ""
      if let reasonRaw = note.userInfo?[AVAudioSessionInterruptionReasonKey] as? UInt {
        extras += " reason=\(AVAudioSession.InterruptionReason(rawValue: reasonRaw).map { "\($0)" } ?? "unknown(\(reasonRaw))")"
      }
      if let suspended = note.userInfo?[AVAudioSessionInterruptionWasSuspendedKey] as? Bool { extras += " wasSuspended=\(suspended)" }
      let before = snapshot()
      guard active else { audioLog("interruption began (call inactive, ignored)\(extras) before{\(before)}"); return }
      interrupted = true
      stopKeepAlive("interruption_began")
      cancelRecorder("interruption_began"); stopPlayback()
      standbyRun(standby.interruptionBegan(now: standbyNow()))
      state("paused")
      emit?(CompanionCallEvent(type: "interruption", state: "began", reason: extras.trimmingCharacters(in: .whitespaces)))
      scheduleWatchdog()
      audioLog("interruption began\(extras) before{\(before)} after{\(snapshot())}")
    case .ended:
      let options = (note.userInfo?[AVAudioSessionInterruptionOptionKey] as? UInt).map { AVAudioSession.InterruptionOptions(rawValue: $0) } ?? []
      let shouldResume = options.contains(.shouldResume)
      audioLog("interruption ended shouldResume=\(shouldResume) \(snapshot())")
      guard active, interrupted else { return }
      // Recover whether or not iOS set shouldResume: its absence is not a reason to leave the call dead.
      attemptRecovery("interruption_ended shouldResume=\(shouldResume)")
    @unknown default: break
    }
  }
  private func state(_ value: String, error: String? = nil) { emit?(CompanionCallEvent(type: "state", state: value, error: error)) }
  private func interrupt(_ message: String) {
    guard active else { return }
    audioLog("interrupt message=\(message) before{\(snapshot())}")
    cancelWatchdog()
    standbyShutdown(.failed, resumeListening: false)
    standbyHeld = false; standbyHeldReported = false
    generation += 1; active = false; interrupted = false; pausedByUser = false; stopChime(); cancelRecorder("interrupt"); stopPlayback(); shutdownEngine("interrupt")
    stopKeepAlive("interrupt")
    deactivateSession("interrupt")
    state("error", error: message)
    notifyFailureIfHidden(title: "Call with Master Chief ended", body: "The call stopped while Freddai was in the background (\(message)). Open Freddai to call again.")
  }
  /// Plays host audio inside the app's existing call session. WebKit playback uses a separate
  /// audio client that can take the input route away from the recorder on every chunk.
  private func playReply(_ text: String?, completion: @escaping (String?) -> Void) {
    let invokedMs = Int64(Date().timeIntervalSince1970 * 1000)
    if let engine = engineAudio { playReplyOnEngine(engine, text, invokedMs: invokedMs, completion: completion); return }
    guard active, !interrupted else { completion("call_audio_interrupted"); return }
    guard replyPlayer == nil else { completion("A call audio chunk is already playing."); return }
    guard let text, let audio = Data(base64Encoded: text) else { completion("Invalid call audio data."); return }
    do {
      let player = try AVAudioPlayer(data: audio)
      player.delegate = self
      guard player.prepareToPlay() else { completion("Could not prepare call audio."); return }
      replyPlayer = player
      replyCompletion = completion
      applySpeakerRoute("play_reply")
      guard player.play() else { finishReply("Could not start call audio."); return }
      // No echo canceller on this path (plain capture engine): the reply + 0.8 s tail guard must still apply to standby.
      standbyRun(standby.replyStarted(now: standbyNow()))
      // Phone clock (epoch ms): when playReply was entered, and when play() returned true; with the payload sizes.
      let playingMs = Int64(Date().timeIntervalSince1970 * 1000)
      audioLog("play_reply invokedMs=\(invokedMs) playReturnedMs=\(playingMs) decodeAndPrepareMs=\(playingMs - invokedMs) b64Bytes=\(text.utf8.count) wavBytes=\(audio.count) durationMs=\(Int(player.duration * 1000)) playerVolume=\(player.volume) \(routeSummary())")
    } catch {
      completion("Could not decode call audio: \(error.localizedDescription)")
    }
  }
  /// The "your message was sent" chime. Local and immediate: the control call returns at once (nothing waits for the sound), the sound plays on
  /// the engine's own chime node (voice processing cancels it from the mic) or, on the legacy path, an `AVAudioPlayer`. No session, category or engine change.
  /// Every outcome is reported with a `chime` event: played / skipped (with the reason) / failed (with the error).
  private func playChime(turn: String?, completion: @escaping (String?) -> Void) {
    let route = routeName()
    func report(_ state: String, reason: String? = nil, mode: String? = nil, error: String? = nil) {
      audioLog("chime \(state) turn=\(turn ?? "-") reason=\(reason ?? "-") path=\(mode ?? "-") error=\(error ?? "-") \(snapshot())")
      emit?(CompanionCallEvent(type: "chime", state: state, error: error, reason: reason, mode: mode, route: route, turn: turn, chimeMs: Int(ChimeSynth.durationSeconds * 1000)))
    }
    guard active else { report("skipped", reason: "call_ended"); completion(nil); return }
    guard !interrupted else { report("skipped", reason: "interrupted"); completion(nil); return }
    // Standby Mode: the wake and back-to-standby cues already bracket the command; a sent chime right after would clip the standby cue (same node, `.interrupts`).
    if standby.isEnabled { report("skipped", reason: "standby"); completion(nil); return }
    // A reply is already starting, playing or held: the chime must never overlap or delay it.
    if replyActive || replyPlayer != nil || heldReply != nil || bargeInPending || (engineAudio?.chunkInFlight ?? false) { report("skipped", reason: "reply_already_starting"); completion(nil); return }
    if let engine = engineAudio {
      do { try engine.playChime() }
      catch { report("failed", error: error.localizedDescription); completion(nil); return }
      endpointer.markSelfSound(duration: ChimeSynth.durationSeconds)
      bargeInDetector.markSelfSound(duration: ChimeSynth.durationSeconds)
      standby.noteSelfSound(now: standbyNow(), duration: ChimeSynth.durationSeconds)
      report("played", mode: engine.mode.rawValue)
    } else {
      do {
        let player = try AVAudioPlayer(data: ChimeSynth.wav())
        player.volume = 1
        guard player.prepareToPlay(), player.play() else { report("failed", error: "AVAudioPlayer could not play the chime"); completion(nil); return }
        chimeLegacyPlayer = player
      } catch { report("failed", error: error.localizedDescription); completion(nil); return }
      endpointer.markSelfSound(duration: ChimeSynth.durationSeconds)
      report("played", mode: "legacy")
    }
    completion(nil)
  }
  /// The soft "call started, I am listening" cue. Called once per call generation, right after the recorder started and `listening` was emitted. Local, through the
  /// current route, on the engine's chime node (or an `AVAudioPlayer` on the legacy path); no session / category / engine change, and capture is never delayed.
  /// Never throws and never affects the call: every outcome is a `chime` event with turn `call_start` (played / skipped with the reason / failed with the error).
  private func playStartCue(token: Int) {
    let route = routeName()
    func report(_ state: String, reason: String? = nil, mode: String? = nil, error: String? = nil) {
      audioLog("chime \(state) turn=call_start reason=\(reason ?? "-") path=\(mode ?? "-") error=\(error ?? "-") \(snapshot())")
      emit?(CompanionCallEvent(type: "chime", state: state, error: error, reason: reason, mode: mode, route: route, turn: "call_start", chimeMs: Int(ChimeSynth.startCueDurationSeconds * 1000)))
    }
    guard CallStartCue.shouldPlay(token: token, generation: generation, lastPlayed: startCueGeneration, active: active, recording: capture.isRecording, interrupted: interrupted) else {
      let reason = token != generation ? "stale_start" : startCueGeneration == token ? "already_played" : !active ? "call_ended" : interrupted ? "interrupted" : "not_recording"
      report("skipped", reason: reason); return
    }
    startCueGeneration = token
    if let engine = engineAudio {
      do { try engine.playChime(startCue: true) }
      catch { report("failed", error: error.localizedDescription); return }
      endpointer.markSelfSound(duration: ChimeSynth.startCueDurationSeconds)
      bargeInDetector.markSelfSound(duration: ChimeSynth.startCueDurationSeconds)
      standby.noteSelfSound(now: standbyNow(), duration: ChimeSynth.startCueDurationSeconds)
      report("played", mode: engine.mode.rawValue)
    } else {
      do {
        let player = try AVAudioPlayer(data: ChimeSynth.startCueWav())
        player.volume = 1
        guard player.prepareToPlay(), player.play() else { report("failed", error: "AVAudioPlayer could not play the start cue"); return }
        chimeLegacyPlayer = player
      } catch { report("failed", error: error.localizedDescription); return }
      endpointer.markSelfSound(duration: ChimeSynth.startCueDurationSeconds)
      report("played", mode: "legacy")
    }
  }
  private func stopChime() {
    engineAudio?.stopChime()
    chimeLegacyPlayer?.stop(); chimeLegacyPlayer = nil
  }
  private func finishReply(_ error: String?) {
    let completion = replyCompletion
    replyCompletion = nil
    if replyPlayer != nil { standbyRun(standby.replyEnded(now: standbyNow())) }
    replyPlayer?.delegate = nil
    replyPlayer?.stop()
    replyPlayer = nil
    completion?(error)
  }
  private func stopPlayback() {
    speaker.stopSpeaking(at: .immediate)
    if let engine = engineAudio {
      let wasPending = bargeInPending
      let inFlight = engine.stopPlayback()
      let held = heldReply?.completion
      heldReply = nil
      endReply("stop_playback")
      if wasPending { emit?(CompanionCallEvent(type: "barge-in", state: "abandoned", reason: "stop_playback")); audioLog("barge_in abandoned (stopSpeaking) \(snapshot())") }
      inFlight?("call_audio_interrupted"); held?("call_audio_interrupted")
    }
    finishReply("call_audio_interrupted")
  }
  func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
    guard replyPlayer === player else { return }
    finishReply(flag ? nil : "call_audio_interrupted: Playback ended early.")
  }
  func audioPlayerDecodeErrorDidOccur(_ player: AVAudioPlayer, error: Error?) {
    guard replyPlayer === player else { return }
    finishReply("call_audio_interrupted: \(error?.localizedDescription ?? "Audio decode failed.")")
  }
  func control(_ action: String, text: String?, completion rawCompletion: @escaping (String?) -> Void) {
    // JS controller events written to the phone's own diagnostics file (survives the Mac's log rate limit); no state change, no per-call noise.
    #if targetEnvironment(simulator)
    if ControlProbe.enabled, text?.hasPrefix("probe ") == true { ControlProbe.shared.note(text!) }
    #endif
    if action == "diag" { CallDiagnosticsFile.append("js \(text ?? "")"); rawCompletion(nil); return }
    Self.callLog.info("control action=\(action, privacy: .public) active=\(self.active, privacy: .public)")
    audioLog("control action=\(action) before{\(snapshot())}")
    let completion: (String?) -> Void = { [weak self] error in
      if let error = error { Self.callLog.error("control action=\(action, privacy: .public) failed: \(error, privacy: .public)") }
      else { Self.callLog.info("control action=\(action, privacy: .public) ok") }
      self?.audioLog("control action=\(action) result=\(error.map { "failed: \($0)" } ?? "ok") after{\(self?.snapshot() ?? "")}")
      rawCompletion(error)
    }
    switch action {
    case "start":
      generation += 1
      let token = generation
      cancelWatchdog(); interrupted = false; pausedByUser = false
      standbyShutdown(.hangup, resumeListening: false)
      standbyHeld = false; standbyHeldReported = false
      #if targetEnvironment(simulator)
      if ControlProbe.enabled { active = true; listening = true; try! record(); completion(nil); return }
      #endif
      VoiceRecorder.requestPermission { [weak self] allowed in
        Self.callLog.info("microphone permission allowed=\(allowed, privacy: .public)")
        guard let self = self, token == self.generation else { completion("Call cancelled"); return }
        guard allowed else { completion(VoiceRecorder.deniedMessage); return }
        self.active = true
        self.listening = true
        self.endpointer = CallEndpointer()
        // Armed (saved Standby Mode preference): the mic stays CLOSED until standby is up; record() is never called and no file is ever opened.
        if self.standbyArmed { self.standbyHeld = true; self.standbyHeldReported = false; self.pausedByUser = true; self.listening = false }
        do {
          try self.activateSession(); self.shutdownEngine("start"); self.configureCapturePath(why: "call_start")
          if self.standbyArmed { completion(nil); self.standbyStartArmed(token: token) }
          else { try self.record(); completion(nil); self.playStartCue(token: token) }
        }
        catch { self.emitDiag("start failed error=\(error.localizedDescription) \(self.snapshot()) \(self.diagnostic(of: error))"); self.active = false; self.shutdownEngine("start_failed"); self.stopKeepAlive("start_failed"); self.deactivateSession("start_failed"); Self.callLog.error("record() failed: \(String(describing: error), privacy: .public)"); completion("Microphone could not start: \(error.localizedDescription)") }
      }
    case "stop":
      standbyShutdown(.hangup, resumeListening: false)
      standbyHeld = false; standbyHeldReported = false
      inputBlocked = false
      generation += 1; active = false; interrupted = false; pausedByUser = false; cancelWatchdog(); stopChime(); cancelRecorder("stop"); stopPlayback(); shutdownEngine("stop"); stopKeepAlive("stop"); deactivateSession("stop"); state("idle"); completion(nil)
    case "pause": pausedByUser = true; listening = false; cancelRecorder("pause"); engineAudio?.flushPreRoll(); captureEngine?.flushPreRoll(); standbyRun(standby.pause(now: standbyNow())); state("paused"); completion(nil)
    case "resume":
      // The explicit user action that ends a held standby failure: back to normal mode.
      if standbyHeld, active { standbyReleaseHold() }
      guard !inputBlocked else { audioLog("resume suppressed reason=user_mute"); completion(nil); return }
      guard active else { completion("No voice call is running"); return }
      standbyRun(standby.resume(now: standbyNow()))
      let wasPausedByUser = pausedByUser, wasListening = listening
      pausedByUser = false; listening = true
      if let engine = engineAudio, replyActive {
        if engine.chunkInFlight || heldReply != nil || bargeInPending {
          // Unmute / resync while a reply is still playing: keep monitoring for the user's voice.
          if !bargeInPending && !engine.monitoring && !engine.isRecording { beginMonitoring() }
          completion(nil); return
        }
        // Nothing of the reply is left to play: the controller's `resume` after the reply ended means the reply is over.
        endReply("resume_action")
      }
      do {
        if interrupted { try recover("resume_action") }
        else {
          // Reply audio heard by the mic while the user's turn was closed must never lead the next turn.
          captureEngine?.flushPreRoll()
          if micLost, !sessionActive { try activateSession() }
          try record(settle: Self.settleAfterPlayback)
          clearMicLost("resume_action")
        }
        completion(nil)
      } catch {
        // Background, call live, not an interruption: keep the call alive. `mic_lost` was emitted; the foreground return reopens the mic, so the controller is told the resume was accepted.
        if !interrupted, markMicLostIfBackground("resume_failed", error: error) { completion(nil); return }
        pausedByUser = wasPausedByUser; listening = wasListening
        completion("Microphone could not resume: \(error.localizedDescription)")
      }
    case "speak":
      speaker.speak(AVSpeechUtterance(string: text ?? "")); completion(nil)
    case "playCallAudio": playReply(text, completion: completion)
    case "playChime": playChime(turn: text, completion: completion)
    case "standby": standbyControl(text, completion: completion)
    case "standby-arm":
      // Accepted without an active call: it only records the saved preference.
      standbyArmed = (text ?? "").lowercased() == "on"
      audioLog("standby arm=\(standbyArmed)")
      completion(nil)
    case "stopSpeaking": stopPlayback(); completion(nil)
    case "bargeInResume": resumeBargeIn(reason: text ?? "controller"); completion(nil)
    default: completion("Unknown call action")
    }
  }
  /// `settle`: seconds at the start of the recording that only feed the noise floor (speaker tail after TTS).
  private func record(settle: TimeInterval = 0) throws {
    guard !inputBlocked else { pausedByUser = true; listening = false; state("paused"); return }
    guard !capture.isRecording else { return }
    if let engine = engineAudio {
      // A reply is playing and nobody has spoken over it: the engine only monitors (no file), the barge-in detector decides.
      if replyActive && !bargeInPending { beginMonitoring(); return }
      if !engine.running { try restartEngine(engine, why: "record") }
    } else if let engine = captureEngine, !engine.running {
      try restartCaptureEngine(engine, why: "record")
    }
    // Standby Mode, waiting: the engine keeps the mic open (restarted above if it stopped) but NO recording is opened. Audio goes only to the on-device recognizer (no ring, no file).
    // Standby never opens a recording file, whatever asks for one (recovery, picker, resume ...).
    // A held standby failure keeps the mic closed as well: nothing records until the user acts.
    if standbyHeld { return }
    if standby.isEnabled { if !standby.isCommandActive { state("listening") }; return }
    let handsFree = AVAudioSession.sharedInstance().currentRoute.inputs.contains { $0.portType == .bluetoothHFP }
    endpointer.reset(settle: settle, handsFree: handsFree)
    lastCadenceSecond = -1; lastTraceSlot = -1; lastLoggedFloor = endpointer.floor
    do { try capture.start(meterInterval: 0.04) }
    catch {
      audioLog("recorder start failed error=\(String(describing: error)) \(snapshot())")
      emitDiag("recorder start failed error=\(error.localizedDescription) \(snapshot()) \(diagnostic(of: error))")
      throw error
    }
    #if targetEnvironment(simulator)
    if ControlProbe.enabled { state("listening"); return }
    #endif
    applySpeakerRoute("recorder_start")
    audioLog("recorder start ok settle=\(settle) \(snapshot()) \(routeSummary())")
    state("listening")
  }
  // MARK: Voice barge-in (engine path)

  private func routePorts() -> (inputs: [String], outputs: [String]) {
    let route = AVAudioSession.sharedInstance().currentRoute
    return (route.inputs.map { $0.portType.rawValue }, route.outputs.map { $0.portType.rawValue })
  }
  private func routeName() -> String {
    let ports = routePorts()
    return "in=[\(ports.inputs.joined(separator: ","))] out=[\(ports.outputs.joined(separator: ","))]"
  }
  /// Decides the capture path once per call (and again when the route changes): voice-processing engine, plain engine, or the legacy recorder + tap-to-interrupt.
  private func configureCapturePath(why: String) {
    let ports = routePorts()
    let policy = BargeInPolicy.decide(inputs: ports.inputs, outputs: ports.outputs, voiceProcessingSupported: true)
    bargeInPolicy = policy
    guard policy.isAvailable else {
      announceBargeInUnavailable(policy, why: why)
      // Unavailable for a route reason (not an engine failure): still keep one input tap running for the whole call.
      armCaptureEngine(why: why)
      return
    }
    let mode: CallAudioEngine.Mode = policy == .voiceProcessing ? .voiceProcessing : .plain
    let engine = CallAudioEngine(mode: mode)
    do { try engine.prepare() }
    catch {
      engine.shutdown()
      announceBargeInUnavailable(.unavailable("engine_start_failed: \(error.localizedDescription)"), why: why)
      return
    }
    engine.onConfigurationChange = { [weak self] in self?.engineConfigurationChanged() }
    wire(engine)
    if inputBlocked || standbyHeld { engine.setInputBlocked(true) }
    if standby.isEnabled { standbyAttach(engine) }
    engineAudio = engine
    applySpeakerRoute("engine_ready")
    audioLog("barge_in armed why=\(why) mode=\(mode.rawValue) voiceProcessing=\(engine.voiceProcessingEnabled) \(engine.inputDescription) replyGainDb=\(engine.replyGainDb) \(routeName()) \(routeSummary())")
    emit?(CompanionCallEvent(type: "barge-in", state: "armed", mode: mode.rawValue, route: routeName()))
  }
  private func announceBargeInUnavailable(_ policy: BargeInPolicy, why: String) {
    var reason = policy.logName
    if reason.hasPrefix("unavailable:") { reason.removeFirst("unavailable:".count) }
    audioLog("barge_in unavailable why=\(why) reason=\(reason) \(routeName()) \(routeSummary()) fallback=tap_to_interrupt")
    emit?(CompanionCallEvent(type: "barge-in", state: "unavailable", reason: reason, route: routeName()))
    emitDiag("barge_in unavailable reason=\(reason) \(routeName())")
  }
  /// Capture-only engine: see `captureEngine`. A failure to create it is loud and falls back to the per-turn recorder exactly as before.
  private func armCaptureEngine(why: String) {
    let engine = CallAudioEngine(mode: .plain)
    do { try engine.prepare() }
    catch {
      engine.shutdown()
      let line = "capture_engine unavailable reason=\(errorDetail(error)) appState=\(appStateName()) fallback=recorder \(routeName())"
      audioLog(line); emitDiag(line)
      return
    }
    engine.onConfigurationChange = { [weak self] in self?.captureEngineConfigurationChanged() }
    wire(engine)
    if inputBlocked || standbyHeld { engine.setInputBlocked(true) }
    if standby.isEnabled { standbyAttach(engine) }
    captureEngine = engine
    applySpeakerRoute("capture_engine_ready")
    audioLog("capture_engine armed why=\(why) route=\(routeName()) \(engine.inputDescription) \(routeSummary())"); emitDiag("capture_engine armed why=\(why) route=\(routeName())")
  }
  private func shutdownCaptureEngine(_ why: String) {
    guard let engine = captureEngine else { return }
    audioLog("capture_engine shutdown why=\(why)")
    engine.shutdown()
    captureEngine = nil
  }
  private func restartCaptureEngine(_ engine: CallAudioEngine, why: String) throws {
    do { try engine.restart() }
    catch {
      let line = "capture_engine restart why=\(why) ok=false error=\(errorDetail(error)) appState=\(appStateName()) \(snapshot())"
      audioLog(line); emitDiag(line)
      throw error
    }
    audioLog("capture_engine restart why=\(why) ok=true appState=\(appStateName()) \(snapshot())")
    applySpeakerRoute("capture_engine_restart")
  }
  /// The system reconfigured the capture engine (route or format change, e.g. HFP <-> A2DP). Restart it in place. Only in the foreground may the path switch; in the background the tap is never torn down voluntarily.
  private func captureEngineConfigurationChanged() {
    guard active, let engine = captureEngine else { return }
    if interrupted { audioLog("capture_engine configuration_change ignored: interruption in progress running=\(engine.running) \(snapshot())"); return }
    let appActive = UIApplication.shared.applicationState == .active
    let ports = routePorts()
    let policy = BargeInPolicy.decide(inputs: ports.inputs, outputs: ports.outputs, voiceProcessingSupported: true)
    audioLog("capture_engine configuration_change running=\(engine.running) appState=\(appStateName()) policy=\(policy.logName) \(routeName()) \(snapshot())")
    if appActive, policy.isAvailable { switchPath(reason: "capture_route_policy_changed new=\(policy.logName)"); return }
    do {
      try restartCaptureEngine(engine, why: "configuration_change")
      if listening && !pausedByUser && !engine.isRecording { try record(settle: Self.settleAfterPlayback) }
    } catch {
      // Never `interrupt()` here: the call stays alive so replies still play and the mic can be recovered on return.
      if listening && !pausedByUser { markMicLostIfBackground("capture_engine_restart_failed", error: error) }
    }
  }
  private func shutdownEngine(_ why: String) {
    shutdownCaptureEngine(why)
    guard let engine = engineAudio else { return }
    audioLog("engine shutdown why=\(why)")
    engine.shutdown()
    engineAudio = nil
    replyActive = false; bargeInPending = false; bargeInSegment = false; resumeAfterUtterance = false
    cancelReplyIdle(); bargeInSafety?.cancel(); bargeInSafety = nil
    if let held = heldReply { heldReply = nil; held.completion("call_audio_interrupted") }
  }
  private func restartEngine(_ engine: CallAudioEngine, why: String) throws {
    audioLog("engine restart why=\(why) \(snapshot())")
    try engine.restart()
    applySpeakerRoute("engine_restart")
  }
  /// The system reconfigured the engine (route or format change). Rebuild in place, or switch path when the route no longer suits the current one. Never silent.
  private func engineConfigurationChanged() {
    guard active, let engine = engineAudio else { return }
    // An audio-session interruption (phone call, Siri) also stops the engine: recovery (`recover` -> `record` -> `restartEngine`) rebuilds it once the session is back. Restarting here would fail and wrongly drop the whole call to the legacy recorder.
    if interrupted { audioLog("engine_configuration_change ignored: interruption in progress running=\(engine.running) \(snapshot())"); return }
    let now = Date()
    engineFlapTimes = engineFlapTimes.filter { now.timeIntervalSince($0) < 10 } + [now]
    audioLog("engine_configuration_change running=\(engine.running) flaps10s=\(engineFlapTimes.count) \(routeName()) \(snapshot())")
    let ports = routePorts()
    let policy = BargeInPolicy.decide(inputs: ports.inputs, outputs: ports.outputs, voiceProcessingSupported: true)
    let wantedMode: CallAudioEngine.Mode? = policy == .voiceProcessing ? .voiceProcessing : (policy == .plain ? .plain : nil)
    if engineFlapTimes.count > 3 { switchToLegacy(reason: "engine_route_flaps count=\(engineFlapTimes.count) in 10 s"); return }
    // Background: never tear the running tap down for a policy change; restart in place below (the switch happens when the app is active again, on the next reconfiguration).
    if wantedMode != engine.mode, UIApplication.shared.applicationState == .active { switchPath(reason: "route_policy_changed old=\(engine.mode.rawValue) new=\(policy.logName)"); return }
    // Same mode: the in-flight chunk (if any) did not survive the reconfiguration.
    let lost = engine.stopPlayback()
    if lost != nil || heldReply != nil { audioLog("engine reconfigured: reply chunk cut") }
    lost?("call_audio_interrupted: audio engine reconfigured")
    do {
      try restartEngine(engine, why: "configuration_change")
      if listening && !pausedByUser && !interrupted {
        if replyActive && !bargeInPending { engine.startMonitoring(); bargeInDetector.reset() }
        else if !engine.isRecording { try record(settle: Self.settleAfterPlayback) }
      }
    } catch {
      switchToLegacy(reason: "engine_restart_failed: \(error.localizedDescription)")
    }
  }
  /// Route changed so much that the other engine mode (or none) fits: rebuild.
  private func switchPath(reason: String) {
    audioLog("barge_in switch_path reason=\(reason)")
    let lost = engineAudio?.stopPlayback()
    cancelRecorder("switch_path")
    shutdownEngine("switch_path")
    lost?("call_audio_interrupted: capture path changed")
    configureCapturePath(why: "switch_path")
    standbyAfterPathChange()
    if active, listening, !pausedByUser, !interrupted { do { try record(settle: Self.settleAfterPlayback) } catch { interrupt(error.localizedDescription) } }
  }
  private func switchToLegacy(reason: String) {
    audioLog("barge_in fallback_to_legacy reason=\(reason)")
    let lost = engineAudio?.stopPlayback()
    cancelRecorder("fallback_to_legacy")
    shutdownEngine("fallback_to_legacy")
    lost?("call_audio_interrupted: capture path changed")
    announceBargeInUnavailable(.unavailable(reason), why: "fallback")
    if standby.isEnabled || standbyHeld { standbyHold(.unavailable, "Standby Mode stopped: the call's audio path changed and no longer supports on-device listening (\(reason)). The microphone is closed; resume the call or turn Standby Mode on again.") }
    if active, listening, !pausedByUser, !interrupted { do { try record(settle: Self.settleAfterPlayback) } catch { interrupt(error.localizedDescription) } }
  }

  private func beginMonitoring() {
    guard !inputBlocked else { return }
    // Standby Mode: no voice barge-in while waiting (noise must not interrupt replies); the reply plays on normally.
    guard !standby.holdsMicWithoutRecording else { return }
    guard let engine = engineAudio, listening, !pausedByUser, !interrupted else { return }
    if engine.monitoring && !engine.isRecording { return }
    bargeInDetector.reset(); lastMonitorElapsed = 0; monitorTicks = 0; lastResidualLogged = -1
    engine.startMonitoring()
    audioLog("barge_in monitoring_start mode=\(engine.mode.rawValue) \(snapshot()) \(routeSummary())")
  }

  /// One 40 ms meter tick during playback: feed the detector with the echo-cancelled level.
  private func monitorTick(_ engine: CallAudioEngine, amplitude: Double, elapsed: TimeInterval) {
    let dt = max(0.001, elapsed - lastMonitorElapsed)
    lastMonitorElapsed = elapsed
    monitorTicks += 1
    let wasLearning = bargeInDetector.isLearning
    let event = bargeInDetector.tick(amplitude: amplitude, dt: dt, active: replyActive, chunkSerial: chunkSerial)
    if wasLearning && !bargeInDetector.isLearning {
      // Residual echo floor measured over the first few hundred ms of this reply (or chunk).
      audioLog("barge_in residual_floor residual=\(fmt(bargeInDetector.residual)) threshold=\(fmt(bargeInDetector.threshold)) chunk=\(chunkSerial) mode=\(engine.mode.rawValue) \(routeSummary())")
    }
    guard case .trigger(let trigger) = event else { return }
    triggerBargeIn(engine, trigger: trigger)
  }

  private func triggerBargeIn(_ engine: CallAudioEngine, trigger: BargeInDetector.Trigger) {
    guard !inputBlocked, !standby.isEnabled else { return }
    let started = Date()
    bargeInPending = true; bargeInSegment = true; bargeInTriggeredAt = started; bargeInEndedAt = nil
    engine.pausePlayback()                      // the reply stops now; the verdict decides whether it ever continues
    let pausedMs = Int(Date().timeIntervalSince(started) * 1000)
    var preMs = 0
    do { preMs = try engine.startWithPreRoll(seconds: Self.preRollSeconds) }
    catch {
      audioLog("barge_in preroll_open_failed error=\(error.localizedDescription)")
      emitDiag("barge_in preroll_open_failed error=\(error.localizedDescription)")
    }
    endpointer.reset(settle: 0)
    endpointer.forceSpeechStart(amplitude: trigger.level, elapsed: 0)
    lastCadenceSecond = -1; lastTraceSlot = -1; lastLoggedFloor = endpointer.floor
    audioLog("barge_in trigger level=\(fmt(trigger.level)) residual=\(fmt(trigger.residual)) threshold=\(fmt(trigger.threshold)) msSinceOnset=\(trigger.msSinceOnset) pausedMs=\(pausedMs) preRollMs=\(preMs) chunkInFlight=\(engine.chunkInFlight) \(snapshot())")
    emit?(CompanionCallEvent(type: "barge-in", state: "triggered", level: trigger.level, floor: trigger.residual, msSinceOnset: trigger.msSinceOnset, pausedMs: pausedMs))
    state("speech")
    armBargeInSafety(after: CallEndpointer.maxUtteranceSeconds + 10, why: "no_end_of_turn")
  }

  private func armBargeInSafety(after seconds: TimeInterval, why: String) {
    bargeInSafety?.cancel()
    let item = DispatchWorkItem { [weak self] in
      guard let self = self, self.active, self.bargeInPending else { return }
      self.audioLog("barge_in native_verdict_timeout why=\(why) \(self.snapshot())")
      self.emit?(CompanionCallEvent(type: "barge-in", state: "resumed", reason: "native_verdict_timeout"))
      self.resumeAfterUtterance = false
      self.performBargeInResume(reason: "native_verdict_timeout")
    }
    bargeInSafety = item
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
  }

  /// A barge-in recording was handed to the controller: the Mac now judges it.
  private func bargeInSegmentEnded(path: String, durationMs: Int, msSinceVoiced: Int) {
    bargeInEndedAt = Date()
    let sinceTrigger = bargeInTriggeredAt.map { Int(Date().timeIntervalSince($0) * 1000) } ?? -1
    audioLog("barge_in segment_sent path=\((path as NSString).lastPathComponent) durationMs=\(durationMs) msSinceVoiced=\(msSinceVoiced) sinceTriggerMs=\(sinceTrigger) usesEchoCancelledCapture=\(engineAudio?.mode == .voiceProcessing)")
    armBargeInSafety(after: Self.bargeInSafetySeconds, why: "no_verdict_after_segment")
  }

  /// Controller says: false alarm (or timeout), carry on with the same reply from where it stopped.
  private func resumeBargeIn(reason: String) {
    guard bargeInPending else { audioLog("barge_in resume ignored (nothing pending) reason=\(reason)"); return }
    if capture.isRecording && endpointer.utteranceOpen {
      // The person is talking again right now: stay paused until that utterance ends (it is flagged as barge-in too).
      resumeAfterUtterance = true
      audioLog("barge_in resume_deferred reason=\(reason) utteranceMs=\(endpointer.snapshot.utteranceMs)")
      return
    }
    performBargeInResume(reason: reason)
  }
  private func performBargeInResume(reason: String) {
    guard bargeInPending, let engine = engineAudio else { bargeInPending = false; bargeInSegment = false; return }
    bargeInPending = false; bargeInSegment = false; resumeAfterUtterance = false
    bargeInSafety?.cancel(); bargeInSafety = nil
    let pausedFor = bargeInTriggeredAt.map { Int(Date().timeIntervalSince($0) * 1000) } ?? -1
    chunkSerial += 1                      // the detector re-learns the residual as after a chunk start
    engine.resumePlayback()               // clears the paused flag (and continues the paused chunk, if there is one)
    if let held = heldReply {
      heldReply = nil
      schedule(engine, held.buffer, completion: held.completion, invokedMs: Int64(Date().timeIntervalSince1970 * 1000), bytes: 0, why: "barge_in_resume")
    }
    if listening && !pausedByUser && !interrupted {
      if engine.isRecording && !endpointer.utteranceOpen { engine.cancel() }
      if !engine.isRecording { beginMonitoring() }
    }
    audioLog("barge_in resumed reason=\(reason) pausedForMs=\(pausedFor) chunkInFlight=\(engine.chunkInFlight) \(snapshot()) \(routeSummary())")
    emit?(CompanionCallEvent(type: "barge-in", state: "resumed", reason: reason))
    state("listening")
  }

  // MARK: reply playback on the engine

  private func playReplyOnEngine(_ engine: CallAudioEngine, _ text: String?, invokedMs: Int64, completion: @escaping (String?) -> Void) {
    guard active, !interrupted else { completion("call_audio_interrupted"); return }
    guard !engine.chunkInFlight, heldReply == nil else { completion("A call audio chunk is already playing."); return }
    guard let text, let audio = Data(base64Encoded: text) else { completion("Invalid call audio data."); return }
    let buffer: AVAudioPCMBuffer
    do { buffer = try engine.decode(audio) } catch { completion("Could not decode call audio: \(error.localizedDescription)"); return }
    if !engine.running {
      do { try restartEngine(engine, why: "play_reply") } catch { completion("Audio engine could not start: \(error.localizedDescription)"); return }
    }
    chunkSerial += 1
    cancelReplyIdle()
    if !replyActive { startReplyMonitoring(engine) }
    if bargeInPending {
      // The person is already talking over this reply: hold the chunk until the verdict.
      heldReply = (buffer, completion)
      audioLog("barge_in chunk_held durationMs=\(Int(Double(buffer.frameLength) / buffer.format.sampleRate * 1000)) \(snapshot())")
      return
    }
    schedule(engine, buffer, completion: completion, invokedMs: invokedMs, bytes: (text.utf8.count, audio.count), why: "play_reply")
  }

  private func schedule(_ engine: CallAudioEngine, _ buffer: AVAudioPCMBuffer, completion: @escaping (String?) -> Void, invokedMs: Int64, bytes: Any, why: String) {
    applySpeakerRoute(why)
    do {
      try engine.play(buffer) { [weak self] error in
        self?.armReplyIdle()
        completion(error)
      }
    } catch { completion("Could not start call audio: \(error.localizedDescription)"); return }
    let playingMs = Int64(Date().timeIntervalSince1970 * 1000)
    let sizes = (bytes as? (Int, Int)).map { "b64Bytes=\($0.0) wavBytes=\($0.1)" } ?? "resumed=true"
    audioLog("play_reply invokedMs=\(invokedMs) playReturnedMs=\(playingMs) decodeAndPrepareMs=\(playingMs - invokedMs) \(sizes) durationMs=\(Int(Double(buffer.frameLength) / buffer.format.sampleRate * 1000)) playerVolume=1.0 engine=\(engine.mode.rawValue) replyGainDb=\(engine.replyGainDb) bargeInMonitoring=\(engine.monitoring) \(routeSummary())")
  }

  /// First chunk of a reply: leave normal recording and watch for the person's voice instead.
  private func startReplyMonitoring(_ engine: CallAudioEngine) {
    replyActive = true
    standbyRun(standby.replyStarted(now: standbyNow()))
    if standby.holdsMicWithoutRecording { return }
    guard listening, !pausedByUser else { return }
    if capture.isRecording && endpointer.utteranceOpen {
      // The person is already speaking when the reply is ready: do not talk over them; hold the reply and let the Mac judge what they say.
      bargeInPending = true; bargeInSegment = true; bargeInTriggeredAt = Date(); bargeInEndedAt = nil
      audioLog("barge_in speech_at_reply_start utteranceMs=\(endpointer.snapshot.utteranceMs) \(snapshot())")
      emit?(CompanionCallEvent(type: "barge-in", state: "triggered", level: endpointer.amplitude, floor: 0, msSinceOnset: endpointer.snapshot.utteranceMs, pausedMs: 0))
      armBargeInSafety(after: CallEndpointer.maxUtteranceSeconds + 10, why: "no_end_of_turn")
      return
    }
    cancelRecorder("reply_start")
    beginMonitoring()
  }

  private func armReplyIdle() {
    cancelReplyIdle()
    let item = DispatchWorkItem { [weak self] in
      guard let self = self, self.active, self.replyActive, let engine = self.engineAudio, !engine.chunkInFlight, self.heldReply == nil, !self.bargeInPending else { return }
      self.audioLog("barge_in reply_idle_timeout seconds=\(Self.replyIdleSeconds) \(self.snapshot())")
      self.endReply("reply_idle_timeout")
    }
    replyIdle = item
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.replyIdleSeconds, execute: item)
  }
  private func cancelReplyIdle() { replyIdle?.cancel(); replyIdle = nil }

  /// The reply is over (or was stopped): leave the playback phase and listen normally again.
  private func endReply(_ why: String) {
    cancelReplyIdle()
    let wasActive = replyActive
    replyActive = false; bargeInPending = false; bargeInSegment = false; resumeAfterUtterance = false
    bargeInSafety?.cancel(); bargeInSafety = nil
    if wasActive { standbyRun(standby.replyEnded(now: standbyNow())) }
    guard wasActive, let engine = engineAudio else { return }
    audioLog("barge_in reply_end why=\(why) \(snapshot())")
    if engine.monitoring && !engine.isRecording {
      engine.stopMonitoring()
      if active, listening, !pausedByUser, !interrupted { do { try record(settle: Self.settleAfterPlayback) } catch { interrupt(error.localizedDescription) } }
    }
  }

  private func tick(_ elapsed: TimeInterval) {
    guard !inputBlocked else { return }
    guard !standby.holdsMicWithoutRecording else { return }
    let amplitude = Double(capture.level * capture.level)
    // Playback phase on the engine path: the echo-cancelled level goes to the barge-in detector only (the meter would just show the reply's residual).
    if let engine = engineAudio, engine.monitoring, !capture.isRecording { monitorTick(engine, amplitude: amplitude, elapsed: elapsed); return }
    emit?(CompanionCallEvent(type: "level", level: amplitude))
    onLevel?(CGFloat(amplitude.squareRoot()))
    let decision = endpointer.tick(amplitude: amplitude, elapsed: elapsed)
    logCadence()
    switch decision {
    case .speechStart:
      // Standby: voiced audio inside the wake phrase's own tail is not the command. Reset the endpointer (no event) and keep listening for the real onset.
      if standby.isCommandActive, !standby.voiceStarted(now: standbyNow()) {
        endpointer.reset(settle: 0, handsFree: AVAudioSession.sharedInstance().currentRoute.inputs.contains { $0.portType == .bluetoothHFP })
        return
      }
      let s = endpointer.snapshot
      CallDiagnosticsFile.append("speech_start elapsedMs=\(s.elapsedMs) amplitude=\(fmt(s.amplitude)) floor=\(fmt(s.floor)) startThreshold=\(fmt(s.startThreshold))")
      Self.logger.notice("speech_start elapsedMs=\(s.elapsedMs, privacy: .public) amplitude=\(s.amplitude, privacy: .public) floor=\(s.floor, privacy: .public) startThreshold=\(s.startThreshold, privacy: .public)")
      emit?(CompanionCallEvent(type: "speech-start")); state("speech")
      if standby.isCommandActive { standbyRun([]) }
    case .endOfTurn(let reason):
      if standby.isCommandActive { standbyRun(standby.endOfTurn(now: standbyNow(), limit: reason == .limit)) }
      else { segment(reason: reason) }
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
    // Open utterance: one numbers-only trace line every 200 ms (idle periods keep the 1 s rate below).
    if endpointer.utteranceOpen, s.elapsedMs / 200 != lastTraceSlot {
      lastTraceSlot = s.elapsedMs / 200
      CallDiagnosticsFile.append("utterance_trace elapsedMs=\(s.elapsedMs) utteranceMs=\(s.utteranceMs) amplitude=\(fmt(s.amplitude)) floor=\(fmt(s.floor)) voicedThreshold=\(fmt(s.voicedThreshold)) speechPeak=\(fmt(s.speechPeak)) msSinceVoiced=\(s.msSinceVoiced)")
    }
    guard s.elapsedMs / 1000 != lastCadenceSecond else { return }
    lastCadenceSecond = s.elapsedMs / 1000
    Self.logger.info("meter state=\(s.phase.rawValue, privacy: .public) amplitude=\(s.amplitude, privacy: .public) db=\(CallEndpointer.db(s.amplitude), format: .fixed(precision: 1), privacy: .public) floor=\(s.floor, privacy: .public) startThreshold=\(s.startThreshold, privacy: .public) voicedThreshold=\(s.voicedThreshold, privacy: .public) speechPeak=\(s.speechPeak, privacy: .public) msSinceVoiced=\(s.msSinceVoiced, privacy: .public)")
  }
  private func segment(reason: CallEndpointer.Reason) {
    guard !inputBlocked else { return }
    guard active, listening, !interrupted else { return }
    let heard = endpointer.utteranceOpen
    let s = endpointer.snapshot
    let result = capture.stop()
    let flagged = bargeInSegment
    audioLog("recorder stop reason=\(reason.rawValue) heard=\(heard) kept=\(result != nil)")
    let durationMs = result?.durationMs ?? s.elapsedMs
    CallDiagnosticsFile.append("end_of_turn reason=\(reason.rawValue) heard=\(heard) durationMs=\(durationMs) utteranceMs=\(s.utteranceMs) recordingMs=\(s.elapsedMs) limitClock=\(endpointer.limitClock.rawValue) floorAtStart=\(fmt(s.floorAtStart)) floor=\(fmt(s.floor)) floorAtEnd=\(fmt(s.floor)) startThreshold=\(fmt(s.startThreshold)) voicedThreshold=\(fmt(s.voicedThreshold)) speechPeak=\(fmt(s.speechPeak)) utterancePeak=\(fmt(endpointer.utterancePeak)) msSinceVoiced=\(s.msSinceVoiced) lastAmplitude=\(fmt(s.amplitude))")
    Self.logger.notice("end_of_turn reason=\(reason.rawValue, privacy: .public) heard=\(heard, privacy: .public) durationMs=\(durationMs, privacy: .public) utteranceMs=\(s.utteranceMs, privacy: .public) recordingMs=\(s.elapsedMs, privacy: .public) clock=\(self.endpointer.limitClock.rawValue, privacy: .public) floorAtStart=\(s.floorAtStart, privacy: .public) floorAtEnd=\(s.floor, privacy: .public) voicedThreshold=\(s.voicedThreshold, privacy: .public) speechPeak=\(s.speechPeak, privacy: .public) lastAmplitude=\(s.amplitude, privacy: .public) lastDb=\(CallEndpointer.db(s.amplitude), format: .fixed(precision: 1), privacy: .public)")
    if heard && reason == .limit {
      CallDiagnosticsFile.append("endpoint_forced clock=\(endpointer.limitClock.rawValue) utteranceMs=\(s.utteranceMs) recordingMs=\(s.elapsedMs) maxUtteranceSeconds=\(Int(CallEndpointer.maxUtteranceSeconds)) durationMs=\(durationMs) floor=\(fmt(s.floor)) voicedThreshold=\(fmt(s.voicedThreshold)) speechPeak=\(fmt(s.speechPeak)) lastAmplitude=\(fmt(s.amplitude)) the utterance reached the maximum utterance length (clock counts from speech_start, not from the recording start)")
      Self.logger.warning("endpoint_forced clock=\(self.endpointer.limitClock.rawValue, privacy: .public) utteranceMs=\(s.utteranceMs, privacy: .public) recordingMs=\(s.elapsedMs, privacy: .public) durationMs=\(durationMs, privacy: .public) floor=\(s.floor, privacy: .public) voicedThreshold=\(s.voicedThreshold, privacy: .public) speechPeak=\(s.speechPeak, privacy: .public) lastAmplitude=\(s.amplitude, privacy: .public): the utterance reached the maximum utterance length (clock counts from speech_start, not from the recording start)")
    }
    if let result = result {
      if heard {
        emit?(CompanionCallEvent(type: "recording", path: result.url.path, reason: reason.rawValue, msSinceVoiced: s.msSinceVoiced, bargeIn: flagged ? true : nil))
        if flagged { bargeInSegmentEnded(path: result.url.path, durationMs: durationMs, msSinceVoiced: s.msSinceVoiced) }
      }
      else { AttachmentStore.discard([result.url.path]) }
    }
    if active {
      do { try record() } catch { interrupt(error.localizedDescription) }
    }
    if resumeAfterUtterance && bargeInPending { performBargeInResume(reason: "deferred_until_utterance_end") }
  }
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didStart utterance: AVSpeechUtterance) { standbyRun(standby.replyStarted(now: standbyNow())); emit?(CompanionCallEvent(type: "tts-start")) }
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didFinish utterance: AVSpeechUtterance) { standbyRun(standby.replyEnded(now: standbyNow())); emit?(CompanionCallEvent(type: "tts-end")) }
  func speechSynthesizer(_ synthesizer: AVSpeechSynthesizer, didCancel utterance: AVSpeechUtterance) { standbyRun(standby.replyEnded(now: standbyNow())); emit?(CompanionCallEvent(type: "tts-end")) }
}

// MARK: - Standby Mode
// Opt-in, default off, only during a call. NO AUDIO leaves the phone and no audio file is ever written: the call engine's tap feeds an on-device recognizer.
// "Hey Freddy" keeps the same recognizer session running and the command is the recognized TEXT after the wake phrase, sent as one `standby-command` event, then
// back to waiting. PRIVACY: recognizer text is emitted only in `standby-command` (never logged); log lines carry only state names, counts, timings and booleans.
extension CompanionVoiceCall {
  fileprivate func standbyNow() -> Double { ProcessInfo.processInfo.systemUptime }

  /// The `standby` action: `text` is "on" or "off". Completion(nil) on success; a human message on failure (never a silent fallback).
  fileprivate func standbyControl(_ text: String?, completion: @escaping (String?) -> Void) {
    switch (text ?? "").lowercased() {
    case "off":
      standbyShutdown(.user, resumeListening: true)   // while held this is a no-op: the user ends a hold with `resume`
      completion(nil)
    case "on":
      guard active else { completion("Standby Mode needs a running voice call."); return }
      guard !interrupted else { completion("The call is paused by an interruption. Standby Mode can start once it resumes."); return }
      guard engineAudio != nil || captureEngine != nil else { completion("Standby Mode isn't available on this call's audio path (it needs the continuous microphone engine)."); return }
      if standby.isEnabled { completion(nil); return }
      if bargeInPending || (capture.isRecording && endpointer.utteranceOpen) { completion("Finish the current message first, then turn Standby Mode on."); return }
      if let reason = StandbyRecognizer.unavailableReason() { completion(reason); return }
      let token = generation
      StandbyRecognizer.authorize { [weak self] error in
        guard let self = self else { completion("The call ended before Standby Mode could start."); return }
        if let error = error { self.audioLog("standby authorization refused"); completion(error); return }
        guard self.active, token == self.generation, !self.interrupted else { completion("The call ended before Standby Mode could start."); return }
        self.standbyEnable(completion)
      }
    default:
      completion("Unknown standby setting")
    }
  }

  private func standbyEnable(_ completion: @escaping (String?) -> Void) {
    guard !standby.isEnabled else { completion(nil); return }
    let engines = [engineAudio, captureEngine].compactMap { $0 }
    guard !engines.isEmpty else { completion("Standby Mode isn't available on this call's audio path (it needs the continuous microphone engine)."); return }
    if bargeInPending || (capture.isRecording && endpointer.utteranceOpen) { completion("Finish the current message first, then turn Standby Mode on."); return }
    standbyLastFailure = nil
    engines.forEach { standbyAttach($0) }
    standbyRecognizer.onPartial = { [weak self] text, words in
      guard let self = self, self.active else { return }
      let canCapture = self.listening && !self.pausedByUser && !self.inputBlocked && !self.interrupted
      self.standbyRun(self.standby.partial(text: text, words: words, now: self.standbyNow(), canCapture: canCapture))
    }
    standbyRecognizer.onFinal = { [weak self] text, words in
      guard let self = self, self.active else { return }
      self.standbyRun(self.standby.finalResult(text: text, words: words, now: self.standbyNow()))
    }
    standbyRecognizer.onSessionLost = { [weak self] in
      guard let self = self, self.active else { return }
      self.audioLog("standby recognizer_session_lost")
      self.standbyRun(self.standby.commandFailed(now: self.standbyNow()))
    }
    standbyRecognizer.commandActive = { [weak self] in self?.standby.isCommandActive ?? false }
    standbyRecognizer.onFailure = { [weak self] message in self?.standbyHold(.failed, message) }
    // No file is opened while waiting: drop the open (idle) recording and anything in the ring.
    cancelRecorder("standby_on")
    engines.forEach { $0.flushPreRoll() }
    standbyEnabling = true
    standbyRun(standby.enable(now: standbyNow()))
    standbyEnabling = false
    guard standby.isEnabled else {
      completion(standbyLastFailure ?? "Standby Mode could not start the on-device recognizer.")
      return
    }
    if standbyHeld {
      // Retry (or start-up) succeeded: the microphone opens now, into the recognizer only.
      standbyHeld = false; standbyHeldReported = false
      if !inputBlocked { pausedByUser = false; listening = true; engines.forEach { $0.setInputBlocked(false) } }
      state("listening")
    }
    if inputBlocked { standbyRun(standby.mute(now: standbyNow())) }
    if replyActive || replyPlayer != nil { standbyRun(standby.replyStarted(now: standbyNow())) }
    standbyPump?.invalidate()
    standbyPump = Timer.scheduledTimer(withTimeInterval: 0.25, repeats: true) { [weak self] _ in
      guard let self = self else { return }
      self.standbyRun(self.standby.tick(now: self.standbyNow()))
    }
    audioLog("standby on \(snapshot()) \(routeName())")
    completion(nil)
  }

  /// Feeds the engine's gated 16 kHz capture to the recognizer and keeps a longer in-memory ring.
  fileprivate func standbyAttach(_ engine: CallAudioEngine) {
    engine.onStandbyBuffer = { [weak recognizer = standbyRecognizer] buffer in recognizer?.append(buffer) }
    engine.setRingCapacity(0)   // standby keeps no audio at all, not even in RAM
  }
  private func standbyDetach(_ engine: CallAudioEngine) {
    engine.onStandbyBuffer = nil
    engine.setRingCapacity(CallAudioEngine.ringCapacitySeconds)
    engine.flushPreRoll()
  }

  /// Turns standby off and tears down everything it started. `resumeListening`: restore the normal listening recording (user toggled it off, or it failed mid-call).
  fileprivate func standbyShutdown(_ reason: StandbyOffReason, resumeListening: Bool) {
    guard standby.isEnabled else { return }
    standbyRun(standby.disable(now: standbyNow(), reason: reason))
    standbyTeardown()
    audioLog("standby off reason=\(reason.rawValue) \(snapshot())")
    // Only a user-initiated off may resume normal recording on its own.
    guard resumeListening, reason == .user, active, !interrupted, !inputBlocked, !pausedByUser else { return }
    do { try record(settle: Self.settleAfterPlayback) }
    catch { markMicLostIfBackground("standby_off", error: error) }
  }

  private func standbyTeardown() {
    standbyRecognizer.stop()
    standbyRecognizer.onPartial = nil; standbyRecognizer.onFinal = nil; standbyRecognizer.onSessionLost = nil; standbyRecognizer.commandActive = nil; standbyRecognizer.onFailure = nil
    standbyPump?.invalidate(); standbyPump = nil
    [engineAudio, captureEngine].compactMap { $0 }.forEach { standbyDetach($0) }
  }

  /// A standby failure is HELD, never a fallback: the recognizer stops, the microphone input is gated shut (no recording, no ring), and one `standby` `off` event
  /// carries `held: true`, the reason (`unavailable` = permanent, `failed` = transient) and the human message. Only the user ends it (`resume`, or `standby on` to retry).
  fileprivate func standbyHold(_ reason: StandbyOffReason, _ message: String) {
    guard active else { return }
    let first = !standbyHeldReported
    standbyHeld = true; standbyHeldReported = true
    if standby.isEnabled { standbyRun(standby.disable(now: standbyNow(), reason: reason, error: message, held: true)) }
    else if first { standby.reportHeld(reason: reason, error: message); standbyRun([]) }
    standbyTeardown()
    for engine in [engineAudio, captureEngine].compactMap({ $0 }) { engine.setInputBlocked(true); engine.setRingCapacity(0); engine.flushPreRoll() }
    cancelRecorder("standby_held")
    pausedByUser = true; listening = false
    audioLog("standby held reason=\(reason.rawValue) \(snapshot())")
    state("paused")
  }

  /// The user resumed while held: standby stays off and normal mode takes over (the `resume` action then reopens the recording).
  fileprivate func standbyReleaseHold() {
    standbyHeld = false; standbyHeldReported = false
    for engine in [engineAudio, captureEngine].compactMap({ $0 }) { if !inputBlocked { engine.setInputBlocked(false) }; engine.setRingCapacity(CallAudioEngine.ringCapacitySeconds); engine.flushPreRoll() }
    audioLog("standby hold released by user")
  }

  /// Call start with the saved preference: speech authorization (the first-run prompt may show; the mic stays closed meanwhile), then standby. Any failure is held.
  fileprivate func standbyStartArmed(token: Int) {
    for engine in [engineAudio, captureEngine].compactMap({ $0 }) { engine.setRingCapacity(0) }
    guard engineAudio != nil || captureEngine != nil else {
      standbyHold(.unavailable, "Standby Mode isn't available on this call's audio route (it needs the continuous microphone engine). The microphone is closed; resume the call to talk normally.")
      return
    }
    if let reason = StandbyRecognizer.unavailableReason() { standbyHold(.unavailable, reason); return }
    StandbyRecognizer.authorize { [weak self] error in
      guard let self = self, self.active, token == self.generation, self.standbyHeld else { return }
      if let error = error { self.standbyHold(.unavailable, error); return }
      self.standbyEnable { err in
        if let err = err, !self.standbyHeldReported { self.standbyHold(.failed, err) }
      }
    }
  }

  /// The capture path was rebuilt under standby: re-arm it, or turn standby off loudly when no continuous engine is left.
  fileprivate func standbyAfterPathChange() {
    guard standby.isEnabled else { return }
    guard engineAudio != nil || captureEngine != nil else {
      standbyHold(.unavailable, "Standby Mode stopped: the call's audio path changed and no longer supports on-device listening. The microphone is closed; resume the call or turn Standby Mode on again.")
      return
    }
    // The command in progress lost its meter clock with the old engine.
    if standby.isCommandActive { standbyRun(standby.abortCommand(now: standbyNow())) }
  }

  /// Performs the controller's effects in order, then reports any visible state change to the web layer.
  fileprivate func standbyRun(_ effects: [StandbyEffect]) {
    for effect in effects {
      switch effect {
      case .playWakeChime: standbyPlayCue(.wake)
      case .playStandbyChime: standbyPlayCue(.standby)
      case .playRepeatCue: standbyPlayCue(.again)
      case .beginCommand(let speechStarted): standbyBeginCommand(speechStarted: speechStarted)
      case .finalizeCommand:
        // Stop metering, tell the recognizer to finish; its final text arrives in `onFinal` (the controller waits up to 1.5 s).
        cancelRecorder("standby_finalize")
        standbyRecognizer.finish()
      case .emitCommand: break   // the text is carried by the controller's `standby-command` event, drained below
      case .returnToStandby(let why): audioLog("standby return reason=\(why.rawValue)")
      case .restartRecognizer:
        if let message = standbyRecognizer.restart() {
          standbyLastFailure = message
          standbyHold(StandbyRecognizer.unavailableReason() != nil ? .unavailable : .failed, message)
        }
      case .stopRecognizer: standbyRecognizer.stop()
      case .discardAudio:
        cancelRecorder("standby_discard")
        engineAudio?.flushPreRoll(); captureEngine?.flushPreRoll()
      }
    }
    for event in standby.takeEvents() {
      if event.type == "standby" {
        audioLog("standby state=\(event.state ?? "-") reason=\(event.reason ?? "-") held=\(event.held ?? false)")
        emit?(CompanionCallEvent(type: "standby", state: event.state, error: event.error, reason: event.reason, held: event.held))
      } else {
        audioLog("standby command_emitted")   // never the text
        emit?(CompanionCallEvent(type: event.type, text: event.text))
      }
    }
  }

  private func standbyPlayCue(_ cue: ChimeSynth.StandbyCue) {
    guard let engine = engineAudio ?? captureEngine else { return }
    do { try engine.playStandbyCue(cue); audioLog("standby cue \(cue)") }
    catch { audioLog("standby_cue_failed cue=\(cue) error=\(error.localizedDescription)"); emitDiag("standby_cue_failed cue=\(cue)") }
  }

  /// Wake heard (or a fail-closed retry): meter the microphone for the command endpointer. NO recording file, no ring, no audio kept: the command is the recognizer's text.
  private func standbyBeginCommand(speechStarted: Bool) {
    guard active, !inputBlocked, !interrupted, listening, !pausedByUser, let engine = engineAudio ?? captureEngine else {
      audioLog("standby capture_failed why=not_ready"); emitDiag("standby capture_failed why=not_ready")
      standbyRun(standby.abortCommand(now: standbyNow()))
      return
    }
    engine.startMetering()
    let handsFree = AVAudioSession.sharedInstance().currentRoute.inputs.contains { $0.portType == .bluetoothHFP }
    endpointer.reset(settle: 0, handsFree: handsFree)
    endpointer.markSelfSound(duration: max(ChimeSynth.wakeDurationSeconds, ChimeSynth.repeatDurationSeconds))
    lastCadenceSecond = -1; lastTraceSlot = -1; lastLoggedFloor = endpointer.floor
    if speechStarted {
      // The command is already being spoken (words after the phrase were recognized): the open utterance starts now.
      endpointer.forceSpeechStart(amplitude: max(endpointer.startThreshold * 2, 0.02), elapsed: 0)
      emit?(CompanionCallEvent(type: "speech-start")); state("speech")
    }
    audioLog("standby command_begin speechStarted=\(speechStarted) \(snapshot())")
  }
}

/// The decision behind interruption recovery, kept pure so it can be reasoned about (and compiled) without audio hardware.
enum CallRecovery: Equatable {
  /// Not an active, interrupted call: nothing to do (also what makes recovery idempotent).
  case none
  /// Reactivate the session and restart the recorder.
  case reopenMic
  /// Reactivate the session only: the user paused, so the call stays paused.
  case sessionOnly
  static func plan(active: Bool, interrupted: Bool, pausedByUser: Bool) -> CallRecovery {
    guard active, interrupted else { return .none }
    return pausedByUser ? .sessionOnly : .reopenMic
  }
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
