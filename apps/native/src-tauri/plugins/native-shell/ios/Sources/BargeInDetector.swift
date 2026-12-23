import Foundation

/// Decides, while a reply is playing, whether the person is talking over it. Pure value type (Foundation only), so it
/// compiles and is tested on macOS in `scripts/tests/ios-call-endpointer`.
///
/// Input is the linear RMS (0...1) of the ECHO-CANCELLED capture (the voice-processing I/O unit's output), one reading per
/// meter tick, plus whether a reply is active and a serial that changes whenever a new reply chunk starts playing.
/// What stays of the reply after echo cancellation (the "residual") is learned from the signal itself:
/// the 98th percentile (about the peak) of the last `windowSeconds`, never including a run that is being judged. Speech must then be
/// clearly above it (`residualMultiplier`) and above `absoluteMinimum`, and stay there for `minVoicedSeconds`
/// (gaps up to `bridgeSeconds` between syllables do not break the run). Clicks, coughs and taps are shorter than that.
struct BargeInDetector {
  // MARK: Constants (seconds unless noted; levels are linear 0...1)
  /// Echo-cancelled speech at the phone is 0.03...0.16; the room floor is 0.002...0.007 (call logs). 0.008 is below quiet speech and above the floor.
  static let absoluteMinimum = 0.008
  /// Voiced level must exceed this multiple of the residual peak (+3.5 dB over the loudest echo of the last 2.5 s).
  static let residualMultiplier = 1.5
  /// A voiced run must last this long before it counts as a person talking (bursts shorter than this are clicks/coughs).
  static let minVoicedSeconds = 0.22
  /// Unvoiced gaps up to this long do not break a voiced run (gaps between syllables).
  static let bridgeSeconds = 0.2
  /// Readings right after a chunk starts (the canceller re-converges, the reply level may step) are ignored for decisions.
  static let chunkGuardSeconds = 0.15
  /// After a chunk starts the residual is re-learned from every reading, and nothing can trigger, for this long.
  static let chunkLearnSeconds = 0.4
  /// After a reply starts: learn the residual for this long before anything may trigger ("first few hundred ms").
  static let calibrationSeconds = 0.35
  static let windowSeconds = 2.5
  static let percentile = 0.98

  enum Event: Equatable { case none, trigger(Trigger) }
  struct Trigger: Equatable {
    /// Loudest reading of the run that triggered.
    var level: Double
    /// The residual-echo estimate the run was judged against.
    var residual: Double
    var threshold: Double
    /// Estimated ms between the start of the voiced run (speech onset) and this event.
    var msSinceOnset: Int
  }

  private(set) var residual = 0.0
  private var window: [(dt: Double, value: Double)] = []
  private var windowSpan = 0.0
  private var wasActive = false
  private var lastSerial = Int.min
  private var sinceActive = 0.0
  private var sinceChunk = 0.0
  private var runVoiced = 0.0
  private var runSpan = 0.0
  private var gap = 0.0
  private var runPeak = 0.0
  private var fired = false
  /// Seconds left of the app's own sound (the sent chime): readings inside it are neither judged nor learned.
  private var selfSoundLeft = 0.0

  var threshold: Double { max(Self.absoluteMinimum, residual * Self.residualMultiplier) }
  /// True while nothing may trigger yet (calibrating, or re-learning after a chunk start).
  var isLearning: Bool { sinceActive < Self.calibrationSeconds || sinceChunk < Self.chunkLearnSeconds }

  /// The app plays a short sound of its own for `duration` seconds from about now (the "sent" chime). It is played through the engine, so echo cancellation
  /// removes it; this covers what is left. Nothing can trigger, and nothing is learned, until it and its tail have passed.
  mutating func markSelfSound(duration: TimeInterval) {
    selfSoundLeft = max(selfSoundLeft, duration + ChimeSynth.meterTickSeconds + ChimeSynth.tailSeconds)
    clearRun()
  }

  mutating func reset() {
    selfSoundLeft = 0
    residual = 0; window = []; windowSpan = 0; wasActive = false; lastSerial = Int.min
    sinceActive = 0; sinceChunk = 0; clearRun(); fired = false
  }

  /// `amplitude`: echo-cancelled linear RMS for this tick. `dt`: seconds since the previous tick. `active`: a reply is
  /// playing or about to (between its chunks too). `chunkSerial`: any value that changes when a new chunk starts playing.
  mutating func tick(amplitude: Double, dt rawDt: Double, active: Bool, chunkSerial: Int) -> Event {
    let dt = min(max(rawDt, 0.001), 0.25)
    guard active else {
      // Not armed: forget the previous reply so the next one calibrates from scratch.
      if wasActive { reset() }
      return .none
    }
    if !wasActive { reset(); wasActive = true }
    if chunkSerial != lastSerial { lastSerial = chunkSerial; sinceChunk = 0; clearRun() }
    sinceActive += dt; sinceChunk += dt
    if fired { return .none }
    if selfSoundLeft > 0 { selfSoundLeft -= dt; clearRun(); return .none }

    // Readings inside the guard window are neither judged nor learned.
    if sinceChunk <= Self.chunkGuardSeconds && sinceActive > Self.chunkGuardSeconds { return .none }
    // While learning, every reading feeds the residual, voiced or not (an echo level step must be absorbed, not judged).
    if isLearning { learn(amplitude, dt); clearRun(); return .none }

    let limit = threshold
    if amplitude >= limit {
      if gap > Self.bridgeSeconds { clearRun() }
      gap = 0; runVoiced += dt; runSpan += dt; runPeak = max(runPeak, amplitude)
      if runVoiced >= Self.minVoicedSeconds {
        fired = true
        return .trigger(Trigger(level: runPeak, residual: residual, threshold: limit, msSinceOnset: Int((runSpan * 1000).rounded())))
      }
    } else {
      if runSpan > 0 {
        gap += dt; runSpan += dt
        if gap > Self.bridgeSeconds { clearRun() }
      }
      if runSpan == 0 { learn(amplitude, dt) }
    }
    return .none
  }

  private mutating func clearRun() { runVoiced = 0; runSpan = 0; gap = 0; runPeak = 0 }

  private mutating func learn(_ value: Double, _ dt: Double) {
    window.append((dt, value)); windowSpan += dt
    while window.count > 1 && windowSpan - window[0].dt >= Self.windowSeconds { windowSpan -= window.removeFirst().dt }
    let sorted = window.map { $0.value }.sorted()
    residual = sorted[min(sorted.count - 1, Int(Double(sorted.count) * Self.percentile))]
  }
}

/// Where barge-in can run: pure decision from the audio route, so the choice (and its reason) can be tested and logged.
enum BargeInPolicy: Equatable {
  /// Echo-cancelled capture through the voice-processing I/O unit (built-in speaker / receiver).
  case voiceProcessing
  /// No acoustic path from the reply to the mic (wired, USB, Bluetooth A2DP + built-in mic): plain capture.
  case plain
  /// Fall back to tap-to-interrupt, with the reason for the log and the notice.
  case unavailable(String)

  var isAvailable: Bool { if case .unavailable = self { return false }; return true }
  var logName: String {
    switch self {
    case .voiceProcessing: return "voice_processing"
    case .plain: return "plain"
    case .unavailable(let reason): return "unavailable:\(reason)"
    }
  }

  /// Raw `AVAudioSession.Port` values for the current route's inputs and outputs (BluetoothHFP, CarAudio, AirPlay, Speaker, Receiver, Headphones, BluetoothA2DPOutput, USBAudio ...).
  static func decide(inputs: [String], outputs: [String], voiceProcessingSupported: Bool) -> BargeInPolicy {
    let builtInOut: Set<String> = ["Speaker", "Receiver"]
    let hfp = "BluetoothHFP", carPlay = "CarAudio"
    if outputs.contains(carPlay) || inputs.contains(carPlay) { return .unavailable("carplay_route") }
    if outputs.contains(hfp) || inputs.contains(hfp) { return .unavailable("bluetooth_hfp_route") }
    if outputs.contains("AirPlay") { return .unavailable("airplay_route") }
    if outputs.isEmpty { return .unavailable("no_output_route") }
    if outputs.allSatisfy({ builtInOut.contains($0) }) {
      return voiceProcessingSupported ? .voiceProcessing : .unavailable("voice_processing_unsupported")
    }
    // Headphones, wired headset, USB, Bluetooth A2DP / LE: the reply cannot reach the microphone.
    if outputs.allSatisfy({ ["Headphones", "BluetoothA2DPOutput", "BluetoothLE", "USBAudio", "LineOut"].contains($0) }) { return .plain }
    return .unavailable("unknown_output_route:\(outputs.joined(separator: ","))")
  }
}
