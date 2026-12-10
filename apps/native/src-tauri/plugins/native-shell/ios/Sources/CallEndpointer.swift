import Foundation

/// Decides when the user has stopped talking during a hands-free call.
///
/// Pure value type (Foundation only) so it can be unit-tested on macOS. Feed it one linear
/// amplitude reading (10^(dBFS/20), 0...1) per meter tick together with the seconds elapsed since
/// the current recording started. A fixed threshold never ends a turn in a noisy room, so the
/// threshold here tracks the room: a minimum-statistics noise floor, a decaying speech peak, and a
/// burst filter so a click or tap does not keep the turn open.
/// The TypeScript twin lives in `packages/app/src/mobile/call-endpointer.ts`; keep constants in sync.
struct CallEndpointer {
  enum Reason: String, Equatable { case silence, limit }
  enum Decision: Equatable { case none, speechStart, endOfTurn(Reason) }
  enum Phase: String { case idle, speech, trailing }

  // MARK: Constants (seconds unless noted; amplitudes are linear, 0...1)
  static let smoothingSeconds = 0.08
  static let subWindowSeconds = 0.25
  static let historyCount = 6
  /// Sub-window minima needed before the floor leaves `initialFloor`.
  static let minHistoryForFloor = 2
  static let noiseBias = 1.5
  static let initialFloor = 0.003
  static let minFloor = 0.0003
  static let maxFloor = 0.02
  static let startMultiplier = 3.0
  static let voicedMultiplier = 1.8
  static let absoluteMinimum = 0.002
  static let startReadings = 3
  static let peakDecaySeconds = 3.0
  static let peakFraction = 0.12
  /// While an utterance is open the floor may not rise above this fraction of the speech peak.
  static let floorPeakCap = 0.4
  /// In-utterance floor (port of Tamias Duo's live floor): a low percentile of the last `liveWindowSeconds`,
  /// rising at most `liveRiseDbPerSecond`, so steady noise that starts mid-utterance is absorbed.
  static let liveWindowSeconds = 2.5
  static let liveMinSpanSeconds = 1.25
  static let livePercentile = 0.15
  static let liveRiseDbPerSecond = 6.0
  /// The percentile of an open utterance is already a low estimate of the room; no extra bias (speech dips would raise the floor).
  static let liveBias = 1.0
  static let silenceSeconds = 1.0
  /// A voiced run must last this long to count as a word (clicks and taps are shorter).
  static let minRunSeconds = 0.2
  /// Unvoiced gaps up to this long do not break a voiced run (gaps between syllables).
  static let bridgeSeconds = 0.13
  static let hardLimitSeconds = 20.0

  struct Snapshot {
    var phase: Phase
    var amplitude: Double
    var floor: Double
    var floorAtStart: Double
    var startThreshold: Double
    var voicedThreshold: Double
    var speechPeak: Double
    var msSinceVoiced: Int
    var elapsedMs: Int
  }

  private(set) var floor = CallEndpointer.initialFloor
  private(set) var phase = Phase.idle
  private(set) var amplitude = 0.0
  private(set) var speechPeak = 0.0
  private(set) var floorAtStart = CallEndpointer.initialFloor
  /// Loudest reading of the open utterance (does not decay); caps how high the in-utterance floor may rise.
  private(set) var utterancePeak = 0.0
  private var elapsed = 0.0
  private var smoothed: Double?
  private var windowMin = Double.infinity
  private var windowTime = 0.0
  private var minima: [Double] = []
  private var live: [(dt: Double, value: Double)] = []
  private var liveSpan = 0.0
  private var liveFloor = 0.0
  private var ignoreUntil = 0.0
  private var startRun = 0
  private var startRunMax = 0.0
  private var open = false
  private var lastVoicedAt = 0.0
  private var runVoiced = 0.0
  private var gap = 0.0
  private var committed = false

  var utteranceOpen: Bool { open }
  var startThreshold: Double { max(floor * Self.startMultiplier, Self.absoluteMinimum) }
  var voicedThreshold: Double { max(floor * Self.voicedMultiplier, Self.absoluteMinimum, speechPeak * Self.peakFraction) }
  var snapshot: Snapshot {
    Snapshot(phase: phase, amplitude: amplitude, floor: floor, floorAtStart: floorAtStart, startThreshold: startThreshold,
             voicedThreshold: voicedThreshold, speechPeak: speechPeak,
             msSinceVoiced: open ? Int(max(0, elapsed - lastVoicedAt) * 1000) : 0, elapsedMs: Int(elapsed * 1000))
  }
  static func db(_ amplitude: Double) -> Double { 20 * log10(max(amplitude, 1e-6)) }

  /// Starts a new recording. The learned noise floor is kept; `settle` seconds of readings only feed the floor.
  mutating func reset(settle: TimeInterval = 0) {
    elapsed = 0; ignoreUntil = settle
    startRun = 0; startRunMax = 0; open = false; phase = .idle
    speechPeak = 0; utterancePeak = 0; live = []; liveSpan = 0; liveFloor = 0; runVoiced = 0; gap = 0; committed = false; lastVoicedAt = 0
    smoothed = nil; windowMin = .infinity; windowTime = 0
  }

  mutating func tick(amplitude reading: Double, elapsed now: TimeInterval) -> Decision {
    let dt = min(max(now - elapsed, 0.001), 0.25)
    elapsed = now
    amplitude = reading
    trackFloor(reading, dt: dt)
    speechPeak *= exp(-dt / Self.peakDecaySeconds)

    if !open {
      guard now >= ignoreUntil, minima.count >= Self.minHistoryForFloor else { startRun = 0; return limit(now) }
      if reading >= startThreshold {
        startRun += 1; startRunMax = max(startRunMax, reading)
      } else { startRun = 0; startRunMax = 0 }
      if startRun >= Self.startReadings {
        open = true; phase = .speech; floorAtStart = floor
        speechPeak = startRunMax; utterancePeak = startRunMax; live = []; liveSpan = 0; liveFloor = floor
        startRun = 0; startRunMax = 0
        lastVoicedAt = now; runVoiced = Self.minRunSeconds; gap = 0; committed = true
        return .speechStart
      }
      return limit(now)
    }

    if reading >= voicedThreshold {
      if gap > Self.bridgeSeconds { runVoiced = 0; committed = false }
      gap = 0; runVoiced += dt
      if runVoiced >= Self.minRunSeconds { committed = true }
      if committed { lastVoicedAt = now; speechPeak = max(speechPeak, reading); utterancePeak = max(utterancePeak, reading) }
    } else {
      gap += dt
      if gap > Self.bridgeSeconds { runVoiced = 0; committed = false }
    }
    phase = (committed && gap == 0) ? .speech : .trailing
    if now - lastVoicedAt >= Self.silenceSeconds { return .endOfTurn(.silence) }
    return limit(now)
  }

  private func limit(_ now: TimeInterval) -> Decision { now >= Self.hardLimitSeconds ? .endOfTurn(.limit) : .none }

  private mutating func trackFloor(_ reading: Double, dt: Double) {
    let alpha = 1 - exp(-dt / Self.smoothingSeconds)
    let value = smoothed.map { $0 + alpha * (reading - $0) } ?? reading
    smoothed = value
    windowMin = min(windowMin, value); windowTime += dt
    if windowTime >= Self.subWindowSeconds {
      minima.append(windowMin); if minima.count > Self.historyCount { minima.removeFirst() }
      windowMin = .infinity; windowTime = 0
    }
    guard minima.count >= Self.minHistoryForFloor, let low = minima.min() else { return }
    let estimate = min(max(low * Self.noiseBias, Self.minFloor), Self.maxFloor)
    guard open else { floor = estimate; return }
    // Open utterance, fast path: noise that starts after the voice (the decaying peak is the only cap).
    let fast = max(floorAtStart, min(estimate, speechPeak * Self.floorPeakCap))
    // Slow path: low percentile of the last 2.5 s, rising at a bounded rate, so steady noise that began
    // mid-utterance (and keeps the speech peak alive) is still absorbed.
    live.append((dt, value)); liveSpan += dt
    while live.count > 1 && liveSpan - live[0].dt >= Self.liveWindowSeconds { liveSpan -= live.removeFirst().dt }
    if liveSpan >= Self.liveMinSpanSeconds {
      let sorted = live.map { $0.value }.sorted()
      let lowValue = sorted[min(sorted.count - 1, Int(Double(sorted.count) * Self.livePercentile))]
      let target = min(max(lowValue * Self.liveBias, floorAtStart), Self.maxFloor, max(utterancePeak * Self.floorPeakCap, floorAtStart))
      liveFloor = target <= liveFloor ? target : min(target, liveFloor * pow(10, Self.liveRiseDbPerSecond * dt / 20))
    }
    floor = max(fast, liveFloor)
  }
}
