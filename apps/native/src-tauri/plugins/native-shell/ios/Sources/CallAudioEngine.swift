import AVFoundation
import UIKit

/// What the call needs from "the thing that records": `VoiceRecorder` (AVAudioRecorder, the legacy path) and `CallAudioEngine` (voice-processing capture) both provide it.
protocol CallCapturing: AnyObject {
  var onTick: ((TimeInterval) -> Void)? { get set }
  var onLimit: (() -> Void)? { get set }
  var onTrouble: ((String) -> Void)? { get set }
  /// 0...1 with `level * level` = linear RMS since the previous read (the endpointer's amplitude scale).
  var level: CGFloat { get }
  var isRecording: Bool { get }
  func start(meterInterval: TimeInterval) throws
  func stop() -> (url: URL, durationMs: Int)?
  func cancel()
}
extension VoiceRecorder: CallCapturing {}

/// One `AVAudioEngine` for the whole call: capture through Apple's voice-processing I/O unit (acoustic echo cancellation,
/// so the reply coming out of the loudspeaker is removed from what the microphone hears) AND reply playback through an
/// `AVAudioPlayerNode` in the SAME engine. Playing through the same engine is what gives the canceller its reference signal:
/// Apple documents echo cancellation only for the unit's own output, nothing for audio from other players, so the reply
/// must not go through `AVAudioPlayer`/WebKit while the canceller is expected to remove it.
///
/// The engine is created, configured and started once per call (the audio session itself is configured once by the owner);
/// nothing here changes the session category, mode or activation between chunks.
/// Mode `.plain` (headset, wired, Bluetooth A2DP: no acoustic echo) uses the same engine without the voice-processing unit.
final class CallAudioEngine: NSObject, CallCapturing {
  enum Mode: String { case voiceProcessing = "voice_processing", plain }
  struct PlaybackError: LocalizedError { let message: String; var errorDescription: String? { message } }

  let mode: Mode
  var onTick: ((TimeInterval) -> Void)?
  var onLimit: (() -> Void)?
  var onTrouble: ((String) -> Void)?
  /// The engine was reconfigured by the system (route/format change). Main queue. The owner decides what to do.
  var onConfigurationChange: (() -> Void)?

  private let engine = AVAudioEngine()
  private let player = AVAudioPlayerNode()
  /// Its own player node for the "sent" chime: it never touches the reply node's scheduling (a reply stop/pause cannot cut it and it cannot disturb a reply chunk), yet it is
  /// this engine's output, so voice processing treats it as the unit's own playback and cancels it from the capture like the reply.
  private let chimePlayer = AVAudioPlayerNode()
  private let eq = AVAudioUnitEQ(numberOfBands: 1)
  /// Replies come from the Mac as 24 kHz mono 16-bit WAV; the player node is connected at this format (other rates are converted before scheduling).
  private let playFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 24000, channels: 1, interleaved: false)!
  /// What recordings are written as (matches the legacy recorder's AAC settings).
  private let captureFormat = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: 16000, channels: 1, interleaved: false)!
  /// Always the engine's own state: an audio-session interruption stops the engine without a configuration-change notification, so a cached flag would go stale and leave a silent mic.
  var running: Bool { engine.isRunning }
  private var tapInstalled = false
  private var configObserver: NSObjectProtocol?
  /// Gain applied to replies after the voice-processing unit's own output processing; `freddai.call.replyGainDb` in UserDefaults overrides it (default 0).
  private(set) var replyGainDb: Float = 0

  // MARK: capture (audio thread -> write queue)
  private let writeQueue = DispatchQueue(label: "com.freddai.call-engine.write")
  private let meterLock = NSLock()
  private var sumSquares = 0.0
  private var sampleCount = 0
  private var lastLevel: CGFloat = 0
  private var converter: AVAudioConverter?
  private var converterRate = 0.0
  private let inputGate = CallInputGate()
  private var converterEpoch: UInt64 = 0 // tap thread only

  func setInputBlocked(_ blocked: Bool) {
    inputGate.setBlocked(blocked)
    flushPreRoll()
  }
  /// Rolling pre-roll of the converted capture (16 kHz mono), ~1.6 s. Only touched on `writeQueue`.
  private var ring: [AVAudioPCMBuffer] = []
  private var ringSeconds = 0.0
  static let ringCapacitySeconds = 1.6
  /// Pre-roll length in effect (writeQueue only). Standby Mode enlarges it so a wake phrase spoken just before it was recognized is still in memory.
  private var ringCapacity = CallAudioEngine.ringCapacitySeconds
  /// Standby Mode: receives every gated 16 kHz mono capture buffer (write queue). The buffer is only read. Never set outside standby.
  var onStandbyBuffer: ((AVAudioPCMBuffer) -> Void)? {
    get { standbySinkLock.lock(); defer { standbySinkLock.unlock() }; return standbySink }
    set { standbySinkLock.lock(); standbySink = newValue; standbySinkLock.unlock() }
  }
  private var standbySink: ((AVAudioPCMBuffer) -> Void)?
  private let standbySinkLock = NSLock()
  private var file: AVAudioFile?
  private var fileURL: URL?
  private var fileFrames: AVAudioFramePosition = 0
  private var segmentStartedAt = Date()
  private var monitorStartedAt = Date()
  private(set) var monitoring = false
  private var timer: Timer?
  private var meterInterval: TimeInterval = 0.04

  init(mode: Mode) {
    self.mode = mode
    super.init()
  }

  deinit { if let configObserver = configObserver { NotificationCenter.default.removeObserver(configObserver) } }

  var isRecording: Bool { writeQueue.sync { file != nil } }
  var voiceProcessingEnabled: Bool { engine.inputNode.isVoiceProcessingEnabled }

  // MARK: lifecycle

  /// Builds the graph and starts the engine. Throws with a specific message (the owner logs it and falls back).
  func prepare() throws {
    let input = engine.inputNode
    if mode == .voiceProcessing {
      do { try input.setVoiceProcessingEnabled(true) }
      catch { throw PlaybackError(message: "setVoiceProcessingEnabled failed: \(error.localizedDescription)") }
      // Apple: "Typically, when playing other audio during voice chat, applying a higher level of ducking can increase the intelligibility."
      // The default ducks everything that is not the voice unit's own output. The reply is that output here, but a minimal level guarantees it is never made quieter.
      if #available(iOS 17.0, *) {
        input.voiceProcessingOtherAudioDuckingConfiguration = AVAudioVoiceProcessingOtherAudioDuckingConfiguration(enableAdvancedDucking: false, duckingLevel: .min)
      }
    }
    if let db = UserDefaults.standard.object(forKey: "freddai.call.replyGainDb") as? Double { replyGainDb = Float(max(-12, min(12, db))) }
    eq.globalGain = replyGainDb
    eq.bands[0].bypass = true
    engine.attach(player); engine.attach(eq); engine.attach(chimePlayer)
    engine.connect(player, to: eq, format: playFormat)
    engine.connect(eq, to: engine.mainMixerNode, format: playFormat)
    // Wired before the engine starts, like the reply path: playing the chime later changes no graph and no session setting.
    engine.connect(chimePlayer, to: engine.mainMixerNode, format: playFormat)
    try installTap()
    engine.prepare()
    do { try engine.start() } catch { throw PlaybackError(message: "engine.start failed: \(Self.detail(error))") }
    configObserver = NotificationCenter.default.addObserver(forName: .AVAudioEngineConfigurationChange, object: engine, queue: .main) { [weak self] _ in
      self?.onConfigurationChange?()
    }
  }

  /// After a system reconfiguration or an interruption: rebuild the tap for the (possibly new) hardware format and start again.
  func restart() throws {
    if tapInstalled { engine.inputNode.removeTap(onBus: 0); tapInstalled = false }
    try installTap()
    engine.prepare()
    do { try engine.start() } catch { throw PlaybackError(message: "engine.start failed: \(Self.detail(error))") }
  }

  func shutdown() {
    stopTimer()
    cancel()
    monitoring = false
    player.stop(); chimePlayer.stop()
    if tapInstalled { engine.inputNode.removeTap(onBus: 0); tapInstalled = false }
    if engine.isRunning { engine.stop() }
    if let configObserver = configObserver { NotificationCenter.default.removeObserver(configObserver); self.configObserver = nil }
    writeQueue.sync { ring = []; ringSeconds = 0 }
  }

  private func installTap() throws {
    let input = engine.inputNode
    let format = input.outputFormat(forBus: 0)
    guard format.sampleRate > 0, format.channelCount > 0 else { throw PlaybackError(message: "input format invalid sampleRate=\(format.sampleRate) channels=\(format.channelCount)") }
    converter = nil; converterRate = 0
    input.installTap(onBus: 0, bufferSize: 1024, format: format) { [weak self] buffer, _ in self?.capture(buffer) }
    tapInstalled = true
  }

  /// Full NSError detail so a refused start (e.g. from the background) is provable from the log.
  static func detail(_ error: Error) -> String {
    let ns = error as NSError
    return "\(ns.localizedDescription) domain=\(ns.domain) code=\(ns.code) userInfo=\(ns.userInfo)"
  }

  var inputDescription: String {
    let f = engine.inputNode.outputFormat(forBus: 0)
    let o = engine.outputNode.inputFormat(forBus: 0)
    return "inputRate=\(Int(f.sampleRate)) inputChannels=\(f.channelCount) outputRate=\(Int(o.sampleRate)) outputChannels=\(o.channelCount) vpEnabled=\(engine.inputNode.isVoiceProcessingEnabled)"
  }

  // MARK: capture

  /// Audio thread: channel 0 only (voice processing may deliver more channels), RMS for the meter, 16 kHz mono copy for the pre-roll ring and the open file.
  private func capture(_ buffer: AVAudioPCMBuffer) {
    guard let epoch = inputGate.inputEpoch() else { return }
    if converterEpoch != epoch {
      // A converter may retain samples. Also drop the callback straddling unmute.
      converterEpoch = epoch
      converter = nil
      return
    }
    let frames = Int(buffer.frameLength)
    guard frames > 0, let channels = buffer.floatChannelData else { return }
    var sum = 0.0
    let samples = channels[0]
    for i in 0..<frames { let v = Double(samples[i]); sum += v * v }
    meterLock.lock(); sumSquares += sum; sampleCount += frames; meterLock.unlock()
    guard let mono = AVAudioPCMBuffer(pcmFormat: AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: buffer.format.sampleRate, channels: 1, interleaved: false)!, frameCapacity: buffer.frameLength) else { return }
    mono.frameLength = buffer.frameLength
    mono.floatChannelData![0].update(from: samples, count: frames)
    let rate = buffer.format.sampleRate
    if converter == nil || converterRate != rate { converter = AVAudioConverter(from: mono.format, to: captureFormat); converterRate = rate }
    let converted: AVAudioPCMBuffer
    if rate == captureFormat.sampleRate { converted = mono }
    else {
      guard let converter = converter, let out = AVAudioPCMBuffer(pcmFormat: captureFormat, frameCapacity: AVAudioFrameCount(Double(frames) * captureFormat.sampleRate / rate) + 16) else { return }
      var supplied = false
      var error: NSError?
      converter.convert(to: out, error: &error) { _, status in
        if supplied { status.pointee = .noDataNow; return nil }
        supplied = true; status.pointee = .haveData; return mono
      }
      if error != nil || out.frameLength == 0 { return }
      converted = out
    }
    writeQueue.async { [weak self] in
      guard let self, self.inputGate.inputEpoch() == epoch else { return }
      self.append(converted)
    }
  }

  /// Write queue.
  private func append(_ buffer: AVAudioPCMBuffer) {
    ring.append(buffer); ringSeconds += Double(buffer.frameLength) / captureFormat.sampleRate
    onStandbyBuffer?(buffer)
    while ringSeconds > ringCapacity, let first = ring.first {
      ringSeconds -= Double(first.frameLength) / captureFormat.sampleRate; ring.removeFirst()
    }
    guard let file = file else { return }
    do { try file.write(from: buffer); fileFrames += AVAudioFramePosition(buffer.frameLength) }
    catch {
      CallDiagnosticsFile.append("audio engine_write_failed error=\(error.localizedDescription)")
      self.file = nil
      DispatchQueue.main.async { [weak self] in self?.onTrouble?("engine_write_failed \(error.localizedDescription)") }
    }
  }

  var level: CGFloat {
    meterLock.lock(); defer { meterLock.unlock() }
    if sampleCount > 0 { lastLevel = CGFloat(min(1, (sumSquares / Double(sampleCount)).squareRoot().squareRoot())); sumSquares = 0; sampleCount = 0 }
    return lastLevel
  }

  private func openFile(preRollSeconds: Double) throws -> Int {
    let dir = AttachmentStore.root.appendingPathComponent(UUID().uuidString, isDirectory: true)
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    let url = dir.appendingPathComponent("dictation.m4a")
    let settings: [String: Any] = [AVFormatIDKey: Int(kAudioFormatMPEG4AAC), AVSampleRateKey: 16000, AVNumberOfChannelsKey: 1, AVEncoderBitRateKey: 32000, AVEncoderAudioQualityKey: AVAudioQuality.medium.rawValue]
    var preMs = 0
    try writeQueue.sync {
      let f = try AVAudioFile(forWriting: url, settings: settings, commonFormat: .pcmFormatFloat32, interleaved: false)
      fileFrames = 0
      if preRollSeconds > 0 {
        var picked: [AVAudioPCMBuffer] = []; var seconds = 0.0
        for b in ring.reversed() { picked.append(b); seconds += Double(b.frameLength) / captureFormat.sampleRate; if seconds >= preRollSeconds { break } }
        for b in picked.reversed() { try f.write(from: b); fileFrames += AVAudioFramePosition(b.frameLength) }
        preMs = Int(seconds * 1000)
      }
      file = f; fileURL = url
    }
    segmentStartedAt = Date().addingTimeInterval(-Double(preMs) / 1000)
    return preMs
  }

  /// Opens a normal recording (no pre-roll).
  func start(meterInterval interval: TimeInterval = 0.04) throws {
    guard !isRecording else { return }
    monitoring = false
    // The tap runs for the whole call and the meter only accumulates while no timer reads it: drop what accrued since the last turn (e.g. a reply heard on the loudspeaker).
    meterLock.lock(); sumSquares = 0; sampleCount = 0; lastLevel = 0; meterLock.unlock()
    _ = try openFile(preRollSeconds: 0)
    meterInterval = interval
    startTimer()
    UIApplication.shared.isIdleTimerDisabled = true
  }

  /// Barge-in: closes nothing, opens the utterance recording seeded with the last `seconds` of echo-cancelled capture. Returns the pre-roll actually written (ms).
  func startWithPreRoll(seconds: Double) throws -> Int {
    if isRecording { cancel() }
    monitoring = false
    let ms = try openFile(preRollSeconds: seconds)
    // The meter clock of the utterance starts at the trigger (the endpointer's own time base), not at the start of the pre-roll.
    segmentStartedAt = Date()
    startTimer()
    return ms
  }

  /// Playback phase: no file is held open; the meter keeps ticking for the barge-in detector and the pre-roll ring keeps filling.
  func startMonitoring() {
    if isRecording { cancel() }
    monitoring = true; monitorStartedAt = Date()
    startTimer()
    UIApplication.shared.isIdleTimerDisabled = true   // `cancel()` above re-enabled the idle timer; a long reply must not let the screen lock mid-call
  }

  /// Standby Mode: runs the meter clock (`onTick`) with NO recording file, so the energy endpointer can judge the command. Standby never writes audio.
  func startMetering() {
    monitoring = false
    meterLock.lock(); sumSquares = 0; sampleCount = 0; lastLevel = 0; meterLock.unlock()
    segmentStartedAt = Date()
    startTimer()
  }

  /// Changes how much capture the in-memory ring keeps (Standby Mode: about 4 s; normal calls: `ringCapacitySeconds`). Memory only, never written.
  func setRingCapacity(_ seconds: Double) {
    writeQueue.sync {
      ringCapacity = seconds
      while ringSeconds > ringCapacity, let first = ring.first { ringSeconds -= Double(first.frameLength) / captureFormat.sampleRate; ring.removeFirst() }
    }
  }

  /// Drops the in-memory pre-roll (e.g. while muted, so audio heard during a mute can never be prepended to a later utterance).
  func flushPreRoll() { writeQueue.sync { ring = []; ringSeconds = 0 } }

  func stopMonitoring() { monitoring = false; if !isRecording { stopTimer() } }

  func stop() -> (url: URL, durationMs: Int)? {
    var url: URL?; var frames: AVAudioFramePosition = 0
    writeQueue.sync { url = fileURL; frames = fileFrames; file = nil; fileURL = nil }
    if !monitoring { stopTimer() }
    UIApplication.shared.isIdleTimerDisabled = false
    guard let url = url else { return nil }
    let ms = Int((Double(frames) / captureFormat.sampleRate * 1000).rounded())
    if Double(ms) / 1000 < VoiceRecorder.minSeconds { AttachmentStore.discard([url.path]); return nil }
    return (url, ms)
  }

  func cancel() { if let url = stop()?.url { AttachmentStore.discard([url.path]) } }

  private func startTimer() {
    guard timer == nil else { return }
    timer = Timer.scheduledTimer(withTimeInterval: meterInterval, repeats: true) { [weak self] _ in
      guard let self = self else { return }
      let origin = self.monitoring ? self.monitorStartedAt : self.segmentStartedAt
      self.onTick?(Date().timeIntervalSince(origin))
    }
  }
  private func stopTimer() { timer?.invalidate(); timer = nil }

  // MARK: playback

  private var playbackToken = 0
  private(set) var chunkInFlight = false
  private var pending: (buffer: AVAudioPCMBuffer, completion: (String?) -> Void)?
  private(set) var paused = false
  var hasPendingChunk: Bool { chunkInFlight }

  /// Decodes a reply chunk (WAV bytes). 24 kHz mono 16-bit is parsed directly; anything else goes through a temporary file and `AVAudioFile`.
  func decode(_ data: Data) throws -> AVAudioPCMBuffer {
    if let buffer = Self.parsePCM16WAV(data, into: playFormat) { return buffer }
    let url = FileManager.default.temporaryDirectory.appendingPathComponent("call-reply-\(UUID().uuidString).wav")
    try data.write(to: url); defer { try? FileManager.default.removeItem(at: url) }
    let file = try AVAudioFile(forReading: url)
    guard let src = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length)) else { throw PlaybackError(message: "could not allocate audio buffer") }
    try file.read(into: src)
    guard let converter = AVAudioConverter(from: file.processingFormat, to: playFormat), let out = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(Double(src.frameLength) * playFormat.sampleRate / file.processingFormat.sampleRate) + 64) else { throw PlaybackError(message: "could not convert reply audio") }
    var supplied = false; var error: NSError?
    converter.convert(to: out, error: &error) { _, status in if supplied { status.pointee = .noDataNow; return nil }; supplied = true; status.pointee = .haveData; return src }
    if let error = error { throw error }
    return out
  }

  /// RIFF/WAVE, PCM 16-bit, mono, 24000 Hz only (what the Mac's voice returns); nil for anything else.
  static func parsePCM16WAV(_ data: Data, into format: AVAudioFormat) -> AVAudioPCMBuffer? {
    guard data.count > 44, data[0] == 0x52, data[1] == 0x49, data[2] == 0x46, data[3] == 0x46 else { return nil }
    func u16(_ o: Int) -> Int { Int(data[o]) | Int(data[o + 1]) << 8 }
    func u32(_ o: Int) -> Int { u16(o) | u16(o + 2) << 16 }
    var offset = 12; var fmtOK = false; var dataStart = 0; var dataLen = 0
    while offset + 8 <= data.count {
      let id = String(bytes: data[offset..<offset + 4], encoding: .ascii) ?? ""
      let size = u32(offset + 4); let body = offset + 8
      if id == "fmt " {
        guard body + 16 <= data.count else { return nil }
        fmtOK = u16(body) == 1 && u16(body + 2) == 1 && u32(body + 4) == Int(format.sampleRate) && u16(body + 14) == 16
      } else if id == "data" { dataStart = body; dataLen = min(size, data.count - body); break }
      offset = body + size + (size & 1)
    }
    guard fmtOK, dataLen > 0 else { return nil }
    let frames = dataLen / 2
    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(frames)), let out = buffer.floatChannelData?[0] else { return nil }
    buffer.frameLength = AVAudioFrameCount(frames)
    data.withUnsafeBytes { raw in
      let base = raw.baseAddress!.advanced(by: dataStart).assumingMemoryBound(to: Int16.self)
      for i in 0..<frames { out[i] = Float(Int16(littleEndian: base[i])) / 32768 }
    }
    return buffer
  }

  /// Schedules one chunk. `completion` fires on the main queue (with nil) when it has been played back completely.
  func play(_ buffer: AVAudioPCMBuffer, completion: @escaping (String?) -> Void) throws {
    guard running || engine.isRunning else { throw PlaybackError(message: "audio engine is not running") }
    playbackToken += 1
    let token = playbackToken
    chunkInFlight = true
    pending = (buffer, completion)
    player.scheduleBuffer(buffer, at: nil, options: [], completionCallbackType: .dataPlayedBack) { [weak self] _ in
      DispatchQueue.main.async {
        guard let self = self, self.playbackToken == token, self.chunkInFlight else { return }
        self.chunkInFlight = false; self.pending = nil
        completion(nil)
      }
    }
    if !paused { player.play() }
  }

  private lazy var chimeBuffer: AVAudioPCMBuffer? = {
    let samples = ChimeSynth.samples(rate: playFormat.sampleRate)
    guard let buffer = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(samples.count)), let out = buffer.floatChannelData?[0] else { return nil }
    buffer.frameLength = AVAudioFrameCount(samples.count)
    for (i, v) in samples.enumerated() { out[i] = v }
    return buffer
  }()
  private lazy var startCueBuffer: AVAudioPCMBuffer? = {
    let samples = ChimeSynth.startCueSamples(rate: playFormat.sampleRate)
    guard let buffer = AVAudioPCMBuffer(pcmFormat: playFormat, frameCapacity: AVAudioFrameCount(samples.count)), let out = buffer.floatChannelData?[0] else { return nil }
    buffer.frameLength = AVAudioFrameCount(samples.count)
    for (i, v) in samples.enumerated() { out[i] = v }
    return buffer
  }()
  /// Plays the sent chime (or, with `startCue`, the softer call-start cue) now on its own node. Never waits for anything and never touches the reply chunk state.
  func playChime(startCue: Bool = false) throws {
    guard engine.isRunning else { throw PlaybackError(message: "audio engine is not running") }
    guard let buffer = startCue ? startCueBuffer : chimeBuffer else { throw PlaybackError(message: "chime buffer unavailable") }
    chimePlayer.scheduleBuffer(buffer, at: nil, options: .interrupts, completionHandler: nil)
    if !chimePlayer.isPlaying { chimePlayer.play() }
  }
  private lazy var wakeCueBuffer: AVAudioPCMBuffer? = Self.cueBuffer(ChimeSynth.wakeSamples(rate: playFormat.sampleRate), playFormat)
  private lazy var standbyCueBuffer: AVAudioPCMBuffer? = Self.cueBuffer(ChimeSynth.standbySamples(rate: playFormat.sampleRate), playFormat)
  private lazy var repeatCueBuffer: AVAudioPCMBuffer? = Self.cueBuffer(ChimeSynth.repeatSamples(rate: playFormat.sampleRate), playFormat)
  private static func cueBuffer(_ samples: [Float], _ format: AVAudioFormat) -> AVAudioPCMBuffer? {
    guard let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(samples.count)), let out = buffer.floatChannelData?[0] else { return nil }
    buffer.frameLength = AVAudioFrameCount(samples.count)
    for (i, v) in samples.enumerated() { out[i] = v }
    return buffer
  }
  /// Standby Mode cues ("heard you" / "back to standby") on the same chime node, so echo cancellation treats them like the other chimes.
  func playStandbyCue(_ cue: ChimeSynth.StandbyCue) throws {
    guard engine.isRunning else { throw PlaybackError(message: "audio engine is not running") }
    let chosen: AVAudioPCMBuffer?
    switch cue { case .wake: chosen = wakeCueBuffer; case .standby: chosen = standbyCueBuffer; case .again: chosen = repeatCueBuffer }
    guard let buffer = chosen else { throw PlaybackError(message: "standby cue buffer unavailable") }
    chimePlayer.scheduleBuffer(buffer, at: nil, options: .interrupts, completionHandler: nil)
    if !chimePlayer.isPlaying { chimePlayer.play() }
  }
  func stopChime() { chimePlayer.stop() }

  /// Pauses the player node. Position and the scheduled chunk are kept; `resumePlayback` continues from the same sample.
  func pausePlayback() { paused = true; player.pause() }
  func resumePlayback() { paused = false; if chunkInFlight { player.play() } }

  /// Stops and discards the current chunk without calling its completion (the owner completes it itself).
  func stopPlayback() -> ((String?) -> Void)? {
    playbackToken += 1
    let completion = pending?.completion
    chunkInFlight = false; pending = nil; paused = false
    player.stop()
    return completion
  }
}
