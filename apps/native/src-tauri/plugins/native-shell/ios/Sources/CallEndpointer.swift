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
  /// 0.6 s so the Mac has the transcript and Smart Turn score ready before the call controller's 800 ms send target
  /// (the controller merges segments inside its own wait window, so closing earlier does not send the turn earlier).
  static let silenceSeconds = 0.6
  /// A voiced run must last this long to count as a word (clicks and taps are shorter).
  static let minRunSeconds = 0.2
  /// Unvoiced gaps up to this long do not break a voiced run (gaps between syllables).
  static let bridgeSeconds = 0.13
  /// Idle recordings (no utterance open) roll over after this long, unless speech onset is in progress. Counts the RECORDING.
  static let idleRecordingLimitSeconds = 20.0
  /// Once an utterance is open this is the only hard limit. Counts from `speech_start`, not from the recording start.
  static let maxUtteranceSeconds = 120.0
  /// While an utterance is open the floor may not rise above this multiple of the floor at speech start (it may still fall).
  static let floorRiseCap = 2.5
  /// While an utterance is open the voiced threshold never exceeds this fraction of the utterance's loudest reading
  /// (so a moved floor cannot put the threshold above the speaker's own level).
  static let voicedPeakCap = 0.5
  /// Inside an open utterance the voiced threshold is relative to the room (`floorAtStart`-capped floor) with a lower
  /// multiplier and minimum than at speech start: quiet speech spends whole words near the room floor, and with the
  /// start-time 1.8x / 0.002 the harness cut real speech at peak 0.0042 and 0.006. Speech start keeps its own sensitivity.
  static let utteranceVoicedMultiplier = 1.2
  static let utteranceAbsoluteMinimum = 0.0007
  /// The peak term of the voiced threshold uses the larger of the decaying peak and this fraction of the utterance peak.
  static let sustainedPeakFraction = 0.5
  /// The in-utterance floor may exceed the `floorRiseCap` only when the last `steadyWindowSeconds` are steady:
  /// 85th/15th percentile within `steadyRatio` (a fan or aircraft that began mid-utterance). Speech has a far larger dynamic range.
  static let steadyWindowSeconds = 2.4
  static let steadyRatio = 1.5
  /// Inside an open utterance a voiced reading refreshes the silence timer only as part of this many CONSECUTIVE voiced
  /// readings (a short run, not a single one): clicks, key taps and phone taps are 1-2 readings and must not hold a turn open.
  static let refreshReadings = 3
  /// At the end of a turn the last 0.2 s is checked with the same steadiness rule (see `steadyTailLevel`); the whole tail is only 0.6 s and the smoothed level is still decaying from speech earlier in it.
  static let tailSteadySeconds = 0.2
  /// Looser than `steadyRatio`: it only decides whether to keep the floor learned at the end of a turn, and room noise jitters.
  static let tailSteadyRatio = 2.0
  enum LimitClock: String { case none, idleRecording = "idle_recording", utterance }

  struct Snapshot {
    var phase: Phase
    var amplitude: Double
    var floor: Double
    var floorAtStart: Double
    private var stableRun = 0
  private var handsFree = false
  var startThreshold: Double
    var voicedThreshold: Double
    var speechPeak: Double
    var msSinceVoiced: Int
    var elapsedMs: Int
    var utteranceMs: Int
    var utterancePeak: Double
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
  private var live: [(dt: Double, value: Double, raw: Double)] = []
  private var liveSpan = 0.0
  private var liveFloor = 0.0
  private var ignoreUntil = 0.0
  /// The app's own sound (the sent chime) occupies the mic until this time on the recording clock: idle readings inside it never count toward speech start.
  private var selfSoundUntil = 0.0
  private var startRun = 0
  private var startRunMax = 0.0
  private var open = false
  private var lastVoicedAt = 0.0
  private var runVoiced = 0.0
  private var gap = 0.0
  private var committed = false
  private var utteranceStartedAt = 0.0
  /// The last in-utterance floor update saw a steady level (so a raised floor is real room noise, not speech valleys).
  private var floorSteady = false
  private var voicedStreak = 0
  /// Which clock produced the last `.limit` decision.
  private(set) var limitClock = LimitClock.none

  var utteranceOpen: Bool { open }
  private var stableRun = 0
  private var handsFree = false
  var startThreshold: Double { max(floor * Self.startMultiplier, Self.absoluteMinimum) }
  private var stableStartThreshold: Double {
    // Bluetooth hands-free background fluctuates. A single dip can bias
    // the minimum for 1.5 s and reopen a finished turn. Use the lower
    // median of window minima for onset only, never for quiet word endings.
    var onsetFloor = floor
    if handsFree, !open, minima.count >= Self.minHistoryForFloor {
      let typical = minima.sorted()[(minima.count - 1) / 2]
      onsetFloor = max(floor, min(typical * Self.noiseBias, floor * 1.5, Self.maxFloor))
    }
    return max(onsetFloor * Self.startMultiplier, Self.absoluteMinimum)
  }
  var voicedThreshold: Double {
    guard open else { return max(floor * Self.voicedMultiplier, Self.absoluteMinimum, speechPeak * Self.peakFraction) }
    let sustained = max(speechPeak, utterancePeak * Self.sustainedPeakFraction)
    // A floor raised above the cap by the steadiness exception is real room noise: it gets the full start-time multiplier.
    let multiplier = (floorSteady && floor > floorAtStart * Self.floorRiseCap) ? Self.voicedMultiplier : Self.utteranceVoicedMultiplier
    let raw = max(floor * multiplier, Self.utteranceAbsoluteMinimum, sustained * Self.peakFraction)
    return max(min(raw, utterancePeak * Self.voicedPeakCap), Self.utteranceAbsoluteMinimum)
  }
  var utteranceSeconds: Double { open ? max(0, elapsed - utteranceStartedAt) : 0 }
  var snapshot: Snapshot {
    Snapshot(phase: phase, amplitude: amplitude, floor: floor, floorAtStart: floorAtStart, startThreshold: startThreshold,
             voicedThreshold: voicedThreshold, speechPeak: speechPeak,
             msSinceVoiced: open ? Int(max(0, elapsed - lastVoicedAt) * 1000) : 0, elapsedMs: Int(elapsed * 1000),
             utteranceMs: Int(utteranceSeconds * 1000), utterancePeak: utterancePeak)
  }
  static func db(_ amplitude: Double) -> Double { 20 * log10(max(amplitude, 1e-6)) }

  /// The app is playing a short sound of its own (the "sent" chime, `duration` seconds from about now). On the legacy path the mic hears it; on the engine path
  /// echo cancellation removes most of it. Idle readings until `duration` + the route tail have passed cannot open a speech segment on their own.
  /// Only SPEECH START is guarded: the recording itself runs on (so the file keeps everything, including the onset of speech that begins during the chime),
  /// real speech that continues past the guard opens the segment about three readings after it, and an utterance that is already open is untouched.
  mutating func markSelfSound(duration: TimeInterval) {
    selfSoundUntil = max(selfSoundUntil, elapsed + duration + ChimeSynth.meterTickSeconds + ChimeSynth.tailSeconds)
    startRun = 0; startRunMax = 0
  }
  var selfSoundActive: Bool { elapsed < selfSoundUntil }

  /// Starts a new recording. The learned noise floor is kept; `settle` seconds of readings only feed the floor.
  /// If an utterance was open its pre-utterance floor is restored first, so a sentence continued in the next
  /// recording is detected from its first word (the in-utterance floor and the minima must not carry speech levels over).
  mutating func reset(settle: TimeInterval = 0, handsFree: Bool = false) {
    self.handsFree = handsFree
    // Speech valleys must not carry over; a steady raised level (noise that began mid-utterance) is the new room and stays.
    // A steady trailing second is room noise (a fan that began after the voice), not speech valleys: keep what was learned.
    if open {
      if let tailLow = steadyTailLevel() {
        // The turn ended into a steady level (room noise that began in the tail, e.g. a fan): learn it NOW. The 1.5 s minima
        // history is still full of speech valleys, so without this the next recording starts with the old low floor and the
        // noise reads as a new utterance. The peak cap keeps a loud steady tail that is really speech from raising the floor.
        let learned = min(max(tailLow * Self.noiseBias, floor), Self.maxFloor, max(utterancePeak * Self.floorPeakCap, floorAtStart))
        floor = learned
        let level = learned / Self.noiseBias
        minima = minima.map { max($0, level) }
      } else if !floorSteady {
        floor = floorAtStart
        let ceiling = floorAtStart / Self.noiseBias
        minima = minima.map { min($0, ceiling) }
      }
    }
    limitClock = .none; utteranceStartedAt = 0; floorSteady = false; voicedStreak = 0
    selfSoundUntil = max(0, selfSoundUntil - elapsed)   // a chime still sounding carries over into the next recording's clock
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
    // Avoid lowering the threshold through a stationary noise bed during the silence countdown.
    if !open || now - lastVoicedAt <= Self.minRunSeconds { speechPeak *= exp(-dt / Self.peakDecaySeconds) }

    if !open {
      guard now >= ignoreUntil, now >= selfSoundUntil, minima.count >= Self.minHistoryForFloor else { startRun = 0; startRunMax = 0; return idleLimit(now) }
      if reading >= startThreshold {
        startRun += 1; startRunMax = max(startRunMax, reading)
      } else { startRun = 0; startRunMax = 0 }
      // Sustained quieter speech still qualifies at the original threshold.
      stableRun = reading >= stableStartThreshold ? min(startRun, stableRun + 1) : 0
      if stableRun >= Self.startReadings || startRun >= Self.startReadings + 2 {
        open = true; phase = .speech; floorAtStart = floor
        speechPeak = startRunMax; utterancePeak = startRunMax; live = []; liveSpan = 0; liveFloor = floor
        startRun = 0; startRunMax = 0
        lastVoicedAt = now; runVoiced = Self.minRunSeconds; gap = 0; committed = true; utteranceStartedAt = now; voicedStreak = 0
        return .speechStart
      }
      return idleLimit(now)
    }

    if reading >= voicedThreshold {
      if gap > Self.bridgeSeconds { runVoiced = 0; committed = false }
      gap = 0; runVoiced += dt
      if runVoiced >= Self.minRunSeconds { committed = true }
      // Inside an open utterance a short run of consecutive voiced readings (refreshReadings) refreshes the silence timer
      // (short dips between words are bridged); the 0.2 s run requirement only guards the initial speech_start.
      voicedStreak += 1
      // Scattered peaks can accumulate a committed run without ever
      // forming a word. Only bridge them from recently confirmed speech.
      if voicedStreak >= Self.refreshReadings || (committed && now - lastVoicedAt <= Self.bridgeSeconds + Self.minRunSeconds) { lastVoicedAt = now }
      speechPeak = max(speechPeak, reading); utterancePeak = max(utterancePeak, reading)
    } else {
      voicedStreak = 0
      gap += dt
      if gap > Self.bridgeSeconds { runVoiced = 0; committed = false }
    }
    phase = (committed && gap == 0) ? .speech : .trailing
    if now - lastVoicedAt >= Self.silenceSeconds { return .endOfTurn(.silence) }
    if now - utteranceStartedAt >= Self.maxUtteranceSeconds { limitClock = .utterance; return .endOfTurn(.limit) }
    return .none
  }

  /// Opens an utterance now, without waiting for three loud readings: used when barge-in (judged on the echo-cancelled
  /// signal by `BargeInDetector`) has already decided that the person is speaking. Same state as the `.speechStart` branch of `tick`.
  mutating func forceSpeechStart(amplitude reading: Double, elapsed now: TimeInterval) {
    guard !open else { return }
    elapsed = now; amplitude = reading
    open = true; phase = .speech; floorAtStart = floor
    speechPeak = reading; utterancePeak = reading; live = []; liveSpan = 0; liveFloor = floor
    startRun = 0; startRunMax = 0
    lastVoicedAt = now; runVoiced = Self.minRunSeconds; gap = 0; committed = true; utteranceStartedAt = now; voicedStreak = 0
  }

  /// No utterance is open: roll the recording at 20 s, but never while a voiced run has begun (speech onset in progress).
  private mutating func idleLimit(_ now: TimeInterval) -> Decision {
    guard now >= Self.idleRecordingLimitSeconds, startRun == 0 else { return .none }
    limitClock = .idleRecording
    return .endOfTurn(.limit)
  }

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
    live.append((dt, value, reading)); liveSpan += dt
    while live.count > 1 && liveSpan - live[0].dt >= Self.liveWindowSeconds { liveSpan -= live.removeFirst().dt }
    if liveSpan >= Self.liveMinSpanSeconds {
      let sorted = live.map { $0.value }.sorted()
      let lowValue = sorted[min(sorted.count - 1, Int(Double(sorted.count) * Self.livePercentile))]
      let target = min(max(lowValue * Self.liveBias, floorAtStart), Self.maxFloor, max(utterancePeak * Self.floorPeakCap, floorAtStart))
      liveFloor = target <= liveFloor ? target : min(target, liveFloor * pow(10, Self.liveRiseDbPerSecond * dt / 20))
    }
    // The floor must not follow the speaker's own valleys: cap it relative to the floor at speech start.
    // Steady noise that began mid-utterance is exempt (it is absorbed by the rate-limited paths above).
    floorSteady = recentlySteady(window: Self.steadyWindowSeconds, ratio: Self.steadyRatio)
    let cap = floorSteady ? Self.maxFloor : max(floorAtStart * Self.floorRiseCap, Self.minFloor)
    floor = min(max(fast, liveFloor), cap)
  }

  /// Low percentile of the last `tailSteadySeconds` when that tail is steady (within `tailSteadyRatio`), else nil.
  private func steadyTailLevel() -> Double? {
    guard recentlySteady(window: Self.tailSteadySeconds, ratio: Self.tailSteadyRatio) else {
      // A noise step late in the silence window can still be ramping in
      // the smoother. Check the unsmoothed final three meter ticks too.
      let tail = live.suffix(3).map { $0.raw }
      guard elapsed - lastVoicedAt >= Self.silenceSeconds, tail.count == 3,
            let low = tail.min(), let high = tail.max(),
            high <= low * Self.tailSteadyRatio else { return nil }
      return low
    }
    var span = 0.0
    var values: [Double] = []
    for entry in live.reversed() {
      values.append(entry.value); span += entry.dt
      if span >= Self.tailSteadySeconds { break }
    }
    values.sort()
    return values[Int(Double(values.count) * 0.15)]
  }

  /// True when the smoothed level of the last `steadyWindowSeconds` stays within `steadyRatio` (15th..85th percentile).
  private func recentlySteady(window: Double, ratio: Double) -> Bool {
    var span = 0.0
    var values: [Double] = []
    for entry in live.reversed() {
      values.append(entry.value); span += entry.dt
      if span >= window { break }
    }
    guard span >= window * 0.9, values.count >= 4 else { return false }
    values.sort()
    let low = values[Int(Double(values.count) * 0.15)]
    let high = values[min(values.count - 1, Int(Double(values.count) * 0.85))]
    return high <= max(low, Self.minFloor) * ratio
  }
}

/// Pure route decision for calls: speaker is the default, an external output (headphones, Bluetooth, CarPlay, AirPlay, USB) wins, and the user may choose the earpiece.
enum CallRoutePolicy {
  /// Raw `AVAudioSession.Port` values that count as built-in outputs.
  static let builtInOutputs: Set<String> = ["Receiver", "Speaker"]
  /// `true` when the loudspeaker override must be (re)applied for the current outputs.
  static func shouldForceSpeaker(outputs: [String], preferSpeaker: Bool) -> Bool {
    guard preferSpeaker, !outputs.isEmpty else { return false }
    if outputs.contains(where: { !builtInOutputs.contains($0) }) { return false }
    return outputs.contains("Receiver")
  }
}
