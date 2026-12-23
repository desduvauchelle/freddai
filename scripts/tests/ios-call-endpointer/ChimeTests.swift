import Foundation

// Pure-logic scenarios for the "sent" chime: the generated sound itself, and what the endpointer / barge-in detector do while it plays.
// Readings are linear RMS at 40 ms ticks (the meter's rate); deterministic (seeded). Compiled with main.swift by run.sh.

private struct CRng {
  var state: UInt64
  mutating func next() -> Double {
    state = state &* 6364136223846793005 &+ 1442695040888963407
    return Double((state >> 33) & 0xFFFFFF) / Double(0x1000000)
  }
  mutating func range(_ lo: Double, _ hi: Double) -> Double { lo + (hi - lo) * next() }
}
private let ct = 0.04

private func chk(_ name: String, _ ok: Bool, _ detail: String = "") -> Int {
  print("  \(ok ? "PASS" : "FAIL") \(name)" + (detail.isEmpty ? "" : " -- \(detail)"))
  return ok ? 0 : 1
}

/// A recording timeline: room noise, speech bursts, and the chime as heard by the mic. `chimeAt` is when `markSelfSound` is called (a tick boundary).
private struct Timeline {
  var rng: CRng
  var level: [Double] = []
  var markAt: Int?          // tick index at which markSelfSound is called
  var seconds: Double { Double(level.count) * ct }
  init(seed: UInt64) { rng = CRng(state: seed &* 7919 &+ 29) }
  mutating func noise(_ v: Double, _ duration: Double) { for _ in 0..<Int((duration / ct).rounded()) { level.append(v * rng.range(0.7, 1.3)) } }
  /// Replaces the next `duration` of readings with `max(existing, chime)`: the mic hears the chime on top of whatever is there.
  mutating func overlayChime(at tick: Int, level chime: Double, tail: [Double] = []) {
    let n = Int((ChimeSynth.durationSeconds / ct).rounded())
    for i in 0..<n where tick + i < level.count { level[tick + i] = max(level[tick + i], chime * rng.range(0.8, 1.0)) }
    for (j, v) in tail.enumerated() where tick + n + j < level.count { level[tick + n + j] = max(level[tick + n + j], v) }
  }
  mutating func speech(from tick: Int, peak: Double, _ duration: Double, floor: Double) {
    var i = tick; let end = tick + Int((duration / ct).rounded())
    while i < end && i < level.count {
      let on = Int((rng.range(0.15, 0.30) / ct).rounded())
      for _ in 0..<on where i < end && i < level.count { level[i] = max(level[i], peak * rng.range(0.7, 1.0)); i += 1 }
      let off = Int((rng.range(0.04, 0.12) / ct).rounded())
      i += off
    }
  }
}

private struct EndpointerRun { var starts: [Double] = []; var ends: [Double] = [] }
private func runEndpointer(_ t: Timeline, mark: Bool = true) -> EndpointerRun {
  var e = CallEndpointer(); var out = EndpointerRun()
  for (i, v) in t.level.enumerated() {
    if mark, t.markAt == i { e.markSelfSound(duration: ChimeSynth.durationSeconds) }
    let now = Double(i + 1) * ct
    switch e.tick(amplitude: v, elapsed: now) {
    case .speechStart: out.starts.append(now)
    case .endOfTurn: out.ends.append(now); e.reset(); 
    case .none: break
    }
  }
  return out
}

func runChimeTests() -> Int {
  var failed = 0
  print("== sent chime: the sound ==")
  let samples = ChimeSynth.samples()
  let peak = samples.map { abs($0) }.max() ?? 0
  let rms = (samples.map { Double($0 * $0) }.reduce(0, +) / Double(samples.count)).squareRoot()
  let peakDb = 20 * log10(Double(peak)), rmsDb = 20 * log10(rms)
  failed += chk("duration 120-200 ms", Double(samples.count) / ChimeSynth.sampleRate >= 0.12 && Double(samples.count) / ChimeSynth.sampleRate <= 0.2, "\(Int(Double(samples.count) / ChimeSynth.sampleRate * 1000)) ms")
  failed += chk("peak about -20 dBFS (soft, well below speech)", peakDb > -22 && peakDb < -18, String(format: "peak %.1f dBFS, rms %.1f dBFS", peakDb, rmsDb))
  failed += chk("starts and ends at zero (no click)", abs(samples.first!) < 1e-4 && abs(samples.last!) < 1e-3, "first \(samples.first!) last \(samples.last!)")
  var maxStep: Float = 0
  for i in 1..<samples.count { maxStep = max(maxStep, abs(samples[i] - samples[i - 1])) }
  failed += chk("no step bigger than a 880 Hz sine at peak (smooth)", maxStep < peak * 0.35, "max step \(maxStep) of peak \(peak)")
  let wav = ChimeSynth.wav()
  failed += chk("WAV is RIFF/WAVE 16-bit mono 24 kHz", wav.count == 44 + samples.count * 2 && String(data: wav.prefix(4), encoding: .ascii) == "RIFF" && String(data: wav[8..<12], encoding: .ascii) == "WAVE")

  print("== sent chime: endpointer ==")
  // Quiet room, floor learned (2 s), then the chime is played at tick `at`.
  let at = 50
  func base(_ seed: UInt64, total: Double) -> Timeline {
    var t = Timeline(seed: seed); t.noise(0.0008, total); t.markAt = at; return t
  }
  // 1. Chime alone, echo-cancelled (small residual, short tail): no speech start, no segment.
  var aloneFails = 0, controlStarts = 0
  for seed in 1...200 {
    var t = base(UInt64(seed), total: 6)
    t.overlayChime(at: at, level: 0.012, tail: [0.006, 0.004])
    let o = runEndpointer(t)
    if !o.starts.isEmpty || !o.ends.isEmpty { aloneFails += 1 }
    if !runEndpointer(t, mark: false).starts.isEmpty { controlStarts += 1 }
  }
  failed += chk("chime alone (echo-cancelled level): no speech_start, no segment", aloneFails == 0, "\(aloneFails)/200 seeds")
  failed += chk("(control) the same chime without the guard WOULD open a segment", controlStarts > 150, "\(controlStarts)/200 seeds")
  // 2. Legacy path, chime at speaker level in the mic, with a room tail.
  var legacyFails = 0, legacyControl = 0
  for seed in 1...200 {
    var t = base(UInt64(seed), total: 6)
    t.overlayChime(at: at, level: 0.06, tail: [0.03, 0.012])
    let o = runEndpointer(t)
    if !o.starts.isEmpty || !o.ends.isEmpty { legacyFails += 1 }
    if !runEndpointer(t, mark: false).starts.isEmpty { legacyControl += 1 }
  }
  failed += chk("legacy path, chime at speaker level: no segment", legacyFails == 0, "\(legacyFails)/200 seeds")
  failed += chk("(control) without the guard the legacy chime WOULD open a segment", legacyControl > 190, "\(legacyControl)/200 seeds")
  // 3. User speech starting DURING the chime: still detected, once, ends by silence; onset delayed by at most the rest of the guard + the normal 3 readings.
  var late = 0, missed = 0, worst = 0.0, normalWorst = 0.0
  for seed in 1...200 {
    let onsetTick = at + 2                                  // 80 ms into the chime
    var t = base(UInt64(seed), total: 7)
    t.overlayChime(at: at, level: 0.012, tail: [0.006])
    t.speech(from: onsetTick, peak: 0.08, 2.5, floor: 0.0008)
    let o = runEndpointer(t)
    guard o.starts.count == 1, o.ends.count == 1 else { missed += 1; continue }
    let delay = o.starts[0] - Double(onsetTick) * ct
    worst = max(worst, delay)
    if delay > 0.55 { late += 1 }
    var n = base(UInt64(seed), total: 7); n.speech(from: onsetTick, peak: 0.08, 2.5, floor: 0.0008)
    if let first = runEndpointer(n, mark: false).starts.first { normalWorst = max(normalWorst, first - Double(onsetTick) * ct) }
  }
  failed += chk("speech starting during the chime: one segment, start within 550 ms of onset (rest of the guard + the normal 3 readings)", missed == 0 && late == 0, String(format: "missed %d late %d, worst %.0f ms (no chime: worst %.0f ms)", missed, late, worst * 1000, normalWorst * 1000))
  // 4. The chime does not poison the floor: speech 1.5 s later is detected as fast as ever.
  var poisoned = 0
  for seed in 1...200 {
    let onsetTick = at + 40
    var t = base(UInt64(seed), total: 7)
    t.overlayChime(at: at, level: 0.06, tail: [0.03, 0.012])
    t.speech(from: onsetTick, peak: 0.05, 2.5, floor: 0.0008)
    let o = runEndpointer(t)
    if o.starts.count != 1 || (o.starts.first ?? 9) - Double(onsetTick) * ct > 0.25 { poisoned += 1 }
  }
  failed += chk("speech 1.6 s after the chime is detected within 250 ms (floor not poisoned)", poisoned == 0, "\(poisoned)/200 seeds")
  // 5. An open utterance is untouched by the guard; the guard carries across a recording rollover.
  do {
    var e = CallEndpointer(); var clock = 0.0
    for _ in 0..<60 { clock += ct; _ = e.tick(amplitude: 0.0008, elapsed: clock) }
    e.markSelfSound(duration: ChimeSynth.durationSeconds)
    failed += chk("guard active right after markSelfSound", e.selfSoundActive)
    clock += ct; _ = e.tick(amplitude: 0.0008, elapsed: clock)
    e.reset()
    failed += chk("guard carries into the next recording after a rollover", e.selfSoundActive)
    var opened = false; var t2 = 0.0
    for _ in 0..<12 { t2 += ct; if e.tick(amplitude: 0.1, elapsed: t2) == .speechStart { opened = true } }
    failed += chk("loud speech right after the rollover still opens once the guard has passed", opened)
  }

  print("== sent chime: barge-in detector ==")
  func detector(chime: Bool, speechAtTick: Int?, seed: UInt64) -> (fired: Bool, time: Double) {
    var d = BargeInDetector(); var rng = CRng(state: seed)
    var i = 0
    func feed(_ v: Double, serial: Int = 1) -> BargeInDetector.Event { i += 1; return d.tick(amplitude: v, dt: ct, active: true, chunkSerial: serial) }
    var fired = false; var when = 0.0
    // Reply echo residual 0.01 for 3 s, then silence between chunks (the chime would play in a gap), then the chime.
    for _ in 0..<75 { if case .trigger = feed(0.01 * rng.range(0.8, 1.2)) { fired = true } }
    for _ in 0..<15 { if case .trigger = feed(0.003 * rng.range(0.8, 1.2), serial: 2) { fired = true } }
    if chime { d.markSelfSound(duration: ChimeSynth.durationSeconds) }
    let start = i
    for k in 0..<30 {
      var v = 0.003 * rng.range(0.8, 1.2)
      if k < 4 { v = 0.04 * rng.range(0.8, 1.0) } else if k < 7 { v = 0.02 }
      if let s = speechAtTick, k >= s { v = max(v, 0.08 * rng.range(0.7, 1.0)) }
      if case .trigger = feed(v, serial: 2) { if !fired { when = Double(i - start) * ct }; fired = true }
    }
    return (fired, when)
  }
  var bargeAloneFails = 0, bargeControl = 0, speechMissed = 0, speechLate = 0
  for seed in 1...100 {
    if detector(chime: true, speechAtTick: nil, seed: UInt64(seed)).fired { bargeAloneFails += 1 }
    if detector(chime: false, speechAtTick: nil, seed: UInt64(seed)).fired { bargeControl += 1 }
    let r = detector(chime: true, speechAtTick: 2, seed: UInt64(seed))
    if !r.fired { speechMissed += 1 } else if r.time - 2 * ct > 0.55 { speechLate += 1 }
  }
  failed += chk("chime alone during reply monitoring: no barge-in trigger", bargeAloneFails == 0, "\(bargeAloneFails)/100 seeds")
  failed += chk("(control) the same chime without the guard WOULD trigger barge-in", bargeControl > 90, "\(bargeControl)/100 seeds")
  failed += chk("speech starting during the chime still triggers barge-in (within 550 ms of onset)", speechMissed == 0 && speechLate == 0, "missed \(speechMissed) late \(speechLate)")
  return failed
}

func runStartCueTests() -> Int {
  var failed = 0
  print("== call-start cue ==")
  let cue = ChimeSynth.startCueSamples(), sent = ChimeSynth.samples()
  let cuePeak = cue.map { abs($0) }.max() ?? 0, sentPeak = sent.map { abs($0) }.max() ?? 0
  failed += chk("start cue is short (<= 200 ms)", ChimeSynth.startCueDurationSeconds <= 0.2 && cue.count == Int((ChimeSynth.startCueDurationSeconds * ChimeSynth.sampleRate).rounded()), "\(Int(ChimeSynth.startCueDurationSeconds * 1000)) ms, \(cue.count) samples")
  failed += chk("start cue is shorter than the sent chime", ChimeSynth.startCueDurationSeconds < ChimeSynth.durationSeconds)
  failed += chk("start cue peak is lower than the sent chime", cuePeak < sentPeak && cuePeak > 0.01, "cue \(cuePeak) sent \(sentPeak)")
  failed += chk("start cue has no click (first and last samples near zero)", abs(cue.first ?? 1) < 0.002 && abs(cue.last ?? 1) < 0.002, "first \(cue.first ?? 1) last \(cue.last ?? 1)")
  let wav = ChimeSynth.startCueWav()
  failed += chk("start cue WAV is a valid RIFF of the right size", wav.count == 44 + cue.count * 2 && String(data: wav.prefix(4), encoding: .ascii) == "RIFF", "\(wav.count) bytes")
  print("== call-start cue: once-per-call decision ==")
  failed += chk("first successful recording start plays", CallStartCue.shouldPlay(token: 3, generation: 3, lastPlayed: 2, active: true, recording: true, interrupted: false))
  failed += chk("first start of the very first call plays (lastPlayed -1)", CallStartCue.shouldPlay(token: 1, generation: 1, lastPlayed: -1, active: true, recording: true, interrupted: false))
  failed += chk("same generation again (recovery / reconnect) does not play", !CallStartCue.shouldPlay(token: 3, generation: 3, lastPlayed: 3, active: true, recording: true, interrupted: false))
  failed += chk("not recording (monitor-only path) does not play", !CallStartCue.shouldPlay(token: 3, generation: 3, lastPlayed: 2, active: true, recording: false, interrupted: false))
  failed += chk("inactive call does not play", !CallStartCue.shouldPlay(token: 3, generation: 3, lastPlayed: 2, active: false, recording: true, interrupted: false))
  failed += chk("interrupted call does not play", !CallStartCue.shouldPlay(token: 3, generation: 3, lastPlayed: 2, active: true, recording: true, interrupted: true))
  failed += chk("stale token does not play", !CallStartCue.shouldPlay(token: 2, generation: 3, lastPlayed: 1, active: true, recording: true, interrupted: false))
  // Self-sound: markSelfSound only guards speech START (recording itself is never gated), so the window just needs to stay short.
  failed += chk("endpointer self-sound window is the start cue only (<= 0.3 s)", ChimeSynth.startCueGuardSeconds <= 0.3, "\(ChimeSynth.startCueGuardSeconds) s")
  return failed
}
