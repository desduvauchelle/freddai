import AVFoundation
import Foundation
import Speech

/// On-device recognizer for Standby Mode. It is fed the same 16 kHz mono buffers as the call engine (after the mute gate) and reports each transcript to the owner,
/// which evaluates it with `StandbyController`. Standby never records audio: the recognizer's TEXT is the only thing a wake can produce.
///
/// PRIVACY / ON-DEVICE: every request sets `requiresOnDeviceRecognition = true`, and `restart` refuses (never falls back to the server) when the recognizer
/// cannot run on the device. Transcript text is passed to the callbacks and never stored, logged or persisted here.
final class StandbyRecognizer {
  /// Main queue. Text is for immediate evaluation by the controller.
  var onPartial: ((String, [StandbyWord]?) -> Void)?
  /// Main queue. The result after `finish()`: the final text, or nil when the recognizer errored / ended without one.
  var onFinal: ((String?, [StandbyWord]?) -> Void)?
  /// Main queue. The task ended on its own while a command was active: the transcript can no longer be trusted (the owner fails closed).
  var onSessionLost: (() -> Void)?
  /// Main queue. The recognizer keeps failing: the owner turns standby off loudly with this message.
  var onFailure: ((String) -> Void)?
  /// Main queue. True while a command is active (the recognizer must not silently restart then).
  var commandActive: (() -> Bool)?

  private let lock = NSLock()
  private var recognizer: SFSpeechRecognizer?
  private var request: SFSpeechAudioBufferRecognitionRequest?
  private var task: SFSpeechRecognitionTask?
  private var generation = 0
  private var running = false
  /// `finish()` was called for this session: the next final result (or end) is delivered to `onFinal`, no restart.
  private var finishing = false
  /// `systemUptime` of the first buffer of the current request (segment timestamps are relative to it).
  private var sessionStart: Double?
  private var sessionStartedAt = 0.0
  private var fastFailures = 0

  // MARK: availability

  /// The locale standby listens in: English first (the wake phrase is English), then the current locale, and only if it can run on the device.
  static func onDeviceRecognizer() -> SFSpeechRecognizer? {
    for locale in [Locale(identifier: "en-US"), Locale.current] {
      if let r = SFSpeechRecognizer(locale: locale), r.supportsOnDeviceRecognition { return r }
    }
    return nil
  }

  /// nil when standby can run; otherwise the human reason (shown to the user as-is).
  static func unavailableReason() -> String? {
    guard SFSpeechRecognizer.authorizationStatus() != .restricted else { return "Speech recognition is restricted on this iPhone, so Standby Mode can't listen for \u{201C}Hey Freddy\u{201D}." }
    guard onDeviceRecognizer() != nil else { return "This iPhone can't recognize speech on the device for the current language, and Standby Mode never sends audio anywhere, so it can't turn on. Download the dictation language in Settings > General > Keyboard > Dictation, then try again." }
    return nil
  }

  /// Asks for speech-recognition permission (the first time, the system prompt appears). `completion(nil)` on the main queue means allowed.
  static func authorize(completion: @escaping (String?) -> Void) {
    SFSpeechRecognizer.requestAuthorization { status in
      DispatchQueue.main.async {
        switch status {
        case .authorized: completion(nil)
        case .denied: completion("Speech recognition permission was denied. Allow it in Settings > Freddai > Speech Recognition to use Standby Mode.")
        case .restricted: completion("Speech recognition is restricted on this iPhone, so Standby Mode can't turn on.")
        case .notDetermined: completion("Speech recognition permission was not granted.")
        @unknown default: completion("Speech recognition permission is unavailable.")
        }
      }
    }
  }

  // MARK: session

  /// Starts (or restarts) a fresh recognition session. Returns a human error when it cannot run on the device.
  @discardableResult
  func restart() -> String? {
    stopSession()
    guard let recognizer = Self.onDeviceRecognizer() else { return Self.unavailableReason() ?? "On-device speech recognition is unavailable." }
    let request = SFSpeechAudioBufferRecognitionRequest()
    request.requiresOnDeviceRecognition = true
    request.shouldReportPartialResults = true
    request.taskHint = .unspecified
    request.contextualStrings = ["Hey Freddy"]
    if #available(iOS 16.0, *) { request.addsPunctuation = false }
    lock.lock()
    generation += 1
    let token = generation
    self.recognizer = recognizer
    self.request = request
    sessionStart = nil
    finishing = false
    sessionStartedAt = ProcessInfo.processInfo.systemUptime
    running = true
    lock.unlock()
    let task = recognizer.recognitionTask(with: request) { [weak self] result, error in
      self?.handle(token: token, result: result, error: error)
    }
    lock.lock()
    if generation == token { self.task = task } else { task.cancel() }
    lock.unlock()
    return nil
  }

  /// Ends the session and drops everything it held. After this no buffer is read.
  func stop() {
    lock.lock(); running = false; lock.unlock()
    stopSession()
    fastFailures = 0
  }

  /// The command ended: no more audio goes in, and the task's FINAL text is delivered to `onFinal` (the session stays alive until then).
  func finish() {
    lock.lock()
    finishing = true
    request?.endAudio()   // under the lock `append` holds
    lock.unlock()
  }

  private func stopSession() {
    lock.lock()
    generation += 1
    let task = self.task
    // endAudio under the lock that `append` holds, so a buffer is never appended to a request being ended.
    self.request?.endAudio()
    self.task = nil; self.request = nil; self.recognizer = nil; sessionStart = nil; finishing = false
    lock.unlock()
    task?.cancel()
  }

  /// Any thread (the call engine's write queue). Buffers are only read, never kept.
  func append(_ buffer: AVAudioPCMBuffer) {
    lock.lock()
    defer { lock.unlock() }
    guard let request = self.request, !finishing else { return }
    if sessionStart == nil { sessionStart = ProcessInfo.processInfo.systemUptime - Double(buffer.frameLength) / buffer.format.sampleRate }
    request.append(buffer)
  }

  private func handle(token: Int, result: SFSpeechRecognitionResult?, error: Error?) {
    lock.lock()
    guard generation == token, running else { lock.unlock(); return }
    let base = sessionStart ?? sessionStartedAt
    let startedAt = sessionStartedAt
    let wasFinishing = finishing
    lock.unlock()
    var text: String?
    var words: [StandbyWord]?
    if let result = result {
      text = result.bestTranscription.formattedString
      let segments = result.bestTranscription.segments
      words = segments.map { StandbyWord(text: $0.substring, start: base + $0.timestamp, end: base + $0.timestamp + $0.duration) }
      // Timestamps only feed the stale-phrase and utterance-start rules, never the command text. No timing, or any non-first segment at time 0: untimed.
      if segments.allSatisfy({ $0.timestamp == 0 && $0.duration == 0 }) || segments.dropFirst().contains(where: { $0.timestamp == 0 }) { words = nil }
    }
    let ended = error != nil || result?.isFinal == true
    if wasFinishing {
      guard ended else {
        if let text = text, !text.isEmpty { DispatchQueue.main.async { [weak self] in guard let self = self, self.isCurrent(token) else { return }; self.onPartial?(text, words) } }
        return
      }
      // The final text (or nil on an error) goes to the owner once; the session is over, the owner restarts a fresh one.
      let final = (error == nil) ? text : nil
      DispatchQueue.main.async { [weak self] in
        guard let self = self, self.isCurrent(token) else { return }
        self.lock.lock(); self.finishing = false; self.lock.unlock()
        self.onFinal?(final, words)
      }
      return
    }
    if let text = text, !text.isEmpty { DispatchQueue.main.async { [weak self] in
      guard let self = self, self.isCurrent(token) else { return }
      self.onPartial?(text, words)
    } }
    guard ended else { return }
    // The task ended (silence timeout, the ~1 min on-device limit, or a failure). A command in progress cannot continue on a new session: the owner fails closed.
    let lived = ProcessInfo.processInfo.systemUptime - startedAt
    DispatchQueue.main.async { [weak self] in
      guard let self = self, self.isCurrent(token) else { return }
      if self.commandActive?() == true { self.onSessionLost?(); return }
      self.fastFailures = lived < 1.5 ? self.fastFailures + 1 : 0
      if self.fastFailures >= 5 {
        let detail = error.map { ($0 as NSError).domain + " " + String(($0 as NSError).code) } ?? "ended immediately"
        self.stop()
        self.onFailure?("The on-device speech recognizer keeps stopping (\(detail)), so Standby Mode turned off.")
        return
      }
      if let message = self.restart() { self.stop(); self.onFailure?(message) }
    }
  }

  private func isCurrent(_ token: Int) -> Bool { lock.lock(); defer { lock.unlock() }; return generation == token && running }
}
