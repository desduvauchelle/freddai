import Foundation

// Pure-logic scenarios for BargeInDetector / BargeInPolicy (compiled together with main.swift by run.sh).
// Levels are linear RMS of the ECHO-CANCELLED capture at 40 ms ticks; everything is seeded and deterministic.
// Echo model: a reply is syllabic (4 Hz-ish amplitude modulation) at some residual level; music-like residual swings widely.

private struct BRng {
  var state: UInt64
  mutating func next() -> Double {
    state = state &* 6364136223846793005 &+ 1442695040888963407
    return Double((state >> 33) & 0xFFFFFF) / Double(0x1000000)
  }
  mutating func range(_ lo: Double, _ hi: Double) -> Double { lo + (hi - lo) * next() }
}

private let bt = 0.04

private struct Frame { var amplitude: Double; var chunk: Int; var active: Bool }

private struct Script {
  var rng: BRng
  var frames: [Frame] = []
  var chunk = 0
  var seconds: Double { Double(frames.count) * bt }
  init(seed: UInt64) { rng = BRng(state: seed &* 7919 &+ 13) }
  /// Reply echo: syllabic modulation around `base` (peak about base * 1.2).
  mutating func echo(_ base: Double, _ duration: Double, newChunk: Bool = true) {
    if newChunk { chunk += 1 }
    let n = Int((duration / bt).rounded())
    let phase = rng.range(0, 6.28)
    for i in 0..<n {
      let t = Double(i) * bt
      let mod = 0.45 + 0.55 * abs(sin(phase + t * 2 * Double.pi * 2.3))
      frames.append(Frame(amplitude: base * mod * rng.range(0.85, 1.2), chunk: chunk, active: true))
    }
  }
  /// Music-like residual: wide, slowly drifting dynamic range between `lo` and `hi`.
  mutating func music(lo: Double, hi: Double, step: Double = 0.1, _ duration: Double) {
    chunk += 1
    var level = (lo + hi) / 2
    for _ in 0..<Int((duration / bt).rounded()) {
      level += rng.range(-0.25, 0.25) * (hi - lo) * step
      level = min(hi, max(lo, level))
      frames.append(Frame(amplitude: level * rng.range(0.9, 1.1), chunk: chunk, active: true))
    }
  }
  /// Speech over the current echo: syllable bursts (150-300 ms on, 40-120 ms off) at `peak`, echo `base` underneath.
  mutating func speech(peak: Double, over base: Double, _ duration: Double) {
    var left = Int((duration / bt).rounded())
    var i = 0
    while left > 0 {
      let on = min(left, Int((rng.range(0.15, 0.30) / bt).rounded()))
      for _ in 0..<on { frames.append(Frame(amplitude: max(peak * rng.range(0.7, 1.0), base * rng.range(0.6, 1.1)), chunk: chunk, active: true)); i += 1 }
      left -= on
      let off = min(left, Int((rng.range(0.04, 0.12) / bt).rounded()))
      for _ in 0..<off { frames.append(Frame(amplitude: base * rng.range(0.5, 1.0), chunk: chunk, active: true)) }
      left -= off
    }
  }
  mutating func burst(_ level: Double, _ duration: Double, over base: Double) {
    for _ in 0..<Int((duration / bt).rounded()) { frames.append(Frame(amplitude: level * rng.range(0.9, 1.0), chunk: chunk, active: true)) }
    _ = base
  }
  mutating func quiet(_ level: Double, _ duration: Double, active: Bool = true) {
    for _ in 0..<Int((duration / bt).rounded()) { frames.append(Frame(amplitude: level * rng.range(0.7, 1.3), chunk: chunk, active: active)) }
  }
}

private func triggers(_ script: Script) -> [(time: Double, trigger: BargeInDetector.Trigger)] {
  var detector = BargeInDetector()
  var out: [(Double, BargeInDetector.Trigger)] = []
  for (i, f) in script.frames.enumerated() {
    if case .trigger(let t) = detector.tick(amplitude: f.amplitude, dt: bt, active: f.active, chunkSerial: f.chunk) { out.append((Double(i + 1) * bt, t)) }
  }
  return out
}

func runBargeInTests() -> Int {
  var failed = 0
  func check(_ name: String, _ ok: Bool, _ detail: String = "") { print("  \(ok ? "PASS" : "FAIL") \(name)\(detail.isEmpty ? "" : " (\(detail))")"); if !ok { failed += 1 } }
  print("== barge-in detector ==")

  // 1. Residual echo only, 30 s, several chunks with different levels (including loud ones): zero triggers on every seed.
  var echoFails = 0
  for seed in 1...200 {
    var s = Script(seed: UInt64(seed))
    var remaining = 30.0
    let levels = [0.010, 0.020, 0.008, 0.030, 0.015, 0.012]
    var k = 0
    while remaining > 0 {
      let d = min(remaining, 3.0 + Double(k % 3))
      s.echo(levels[k % levels.count], d); remaining -= d
      if remaining > 0 { s.quiet(0.003, 0.3) }
      k += 1
    }
    if !triggers(s).isEmpty { echoFails += 1 }
  }
  check("residual echo only for 30 s: zero triggers", echoFails == 0, "\(echoFails)/200 seeds triggered")

  // 2. Echo + speech onset mid-chunk: trigger within 400 ms of the onset.
  var late = 0, missed = 0, worst = 0.0, total = 0.0
  for seed in 1...200 {
    var s = Script(seed: UInt64(seed))
    s.echo(0.012, 5.0)
    let onset = s.seconds
    s.speech(peak: 0.07, over: 0.012, 2.0)
    s.echo(0.012, 1.0, newChunk: false)
    let t = triggers(s)
    guard let first = t.first else { missed += 1; continue }
    let latency = first.time - onset
    worst = max(worst, latency); total += latency
    if latency > 0.40 { late += 1 }
  }
  check("echo + speech onset: trigger within 400 ms", late == 0 && missed == 0, "worst \(Int(worst * 1000)) ms, mean \(Int(total / Double(200 - missed) * 1000)) ms, late \(late), missed \(missed)")

  // 3. Coughs, clicks and taps: no trigger.
  var shortFails = 0
  for seed in 1...200 {
    var s = Script(seed: UInt64(seed))
    s.echo(0.012, 3.0)
    s.burst(0.15, 0.04, over: 0.012)   // click
    s.echo(0.012, 1.0, newChunk: false)
    s.burst(0.12, 0.16, over: 0.012)   // single cough
    s.echo(0.012, 1.0, newChunk: false)
    s.burst(0.10, 0.12, over: 0.012); s.echo(0.012, 0.3, newChunk: false); s.burst(0.10, 0.12, over: 0.012)  // double tap with a clear gap
    s.echo(0.012, 2.0, newChunk: false)
    if !triggers(s).isEmpty { shortFails += 1 }
  }
  check("click / cough / double tap: no trigger", shortFails == 0, "\(shortFails)/200 seeds triggered")

  // 4. Loud music-like residual with wide swings: no trigger, even at a high level.
  var musicFails = 0
  for seed in 1...200 {
    var s = Script(seed: UInt64(seed))
    s.music(lo: 0.01, hi: 0.07, 30.0)
    if !triggers(s).isEmpty { musicFails += 1 }
  }
  check("loud music-like residual (0.01...0.07, drifting): zero triggers", musicFails == 0, "\(musicFails)/200 seeds triggered")
  // Informational stress: a residual that swings across its whole range inside a second is indistinguishable from speech onset by level alone.
  var crescendo = 0
  for seed in 1...200 { var s = Script(seed: UInt64(seed)); s.music(lo: 0.01, hi: 0.07, step: 0.3, 30.0); if !triggers(s).isEmpty { crescendo += 1 } }
  print("  INFO sub-second crescendo stress (step 0.3): \(crescendo)/200 seeds produced a (false-alarm) trigger")

  // 5. Speech at low volume over a low echo: still triggers within 400 ms.
  var lowLate = 0, lowMissed = 0
  for seed in 1...200 {
    var s = Script(seed: UInt64(seed))
    s.echo(0.005, 4.0)
    let onset = s.seconds
    s.speech(peak: 0.022, over: 0.005, 2.0)
    guard let first = triggers(s).first else { lowMissed += 1; continue }
    if first.time - onset > 0.40 { lowLate += 1 }
  }
  check("low-volume speech over echo: trigger within 400 ms", lowLate == 0 && lowMissed == 0, "late \(lowLate), missed \(lowMissed)")

  // 6. The echo level steps up 3x at a chunk boundary: no trigger (the residual is re-learned).
  var stepFails = 0
  for seed in 1...200 {
    var s = Script(seed: UInt64(seed))
    s.echo(0.008, 3.0); s.quiet(0.003, 0.2); s.echo(0.024, 3.0); s.quiet(0.003, 0.2); s.echo(0.008, 3.0)
    if !triggers(s).isEmpty { stepFails += 1 }
  }
  check("echo level step at a chunk start: no trigger", stepFails == 0, "\(stepFails)/200 seeds triggered")

  // 7. Speech in the gap between two chunks (no echo at all): triggers.
  var gapMissed = 0
  for seed in 1...100 {
    var s = Script(seed: UInt64(seed))
    s.echo(0.012, 3.0); s.quiet(0.003, 0.3)
    s.speech(peak: 0.06, over: 0.003, 1.5)
    if triggers(s).isEmpty { gapMissed += 1 }
  }
  check("speech between chunks: triggers", gapMissed == 0, "missed \(gapMissed)/100")

  // 8. No reply active: speech never triggers, and a new reply starts clean afterwards.
  do {
    var s = Script(seed: 5)
    s.quiet(0.003, 1.0, active: false)
    s.speech(peak: 0.08, over: 0.003, 2.0)
    for i in 0..<s.frames.count { s.frames[i].active = false }
    check("no active reply: no trigger", triggers(s).isEmpty)
    var detector = BargeInDetector()
    var fired = false
    for f in s.frames { if case .trigger = detector.tick(amplitude: f.amplitude, dt: bt, active: false, chunkSerial: 0) { fired = true } }
    for _ in 0..<50 { if case .trigger = detector.tick(amplitude: 0.01, dt: bt, active: true, chunkSerial: 1) { fired = true } }
    check("a new reply calibrates from scratch after speech while idle", !fired)
  }

  // 9. First 150 ms after a chunk start are ignored: a burst there cannot start a run.
  do {
    var detector = BargeInDetector()
    var fired = false
    for _ in 0..<40 { if case .trigger = detector.tick(amplitude: 0.01, dt: bt, active: true, chunkSerial: 1) { fired = true } }
    for _ in 0..<3 { if case .trigger = detector.tick(amplitude: 0.3, dt: bt, active: true, chunkSerial: 2) { fired = true } }
    check("burst inside the chunk guard window is ignored", !fired)
  }

  // 10. Trigger fields: level, onset estimate and the residual used.
  do {
    var s = Script(seed: 9)
    s.echo(0.01, 4.0); s.speech(peak: 0.08, over: 0.01, 1.5)
    if let first = triggers(s).first {
      check("trigger reports a plausible onset and residual", first.trigger.msSinceOnset >= 200 && first.trigger.msSinceOnset <= 450 && first.trigger.residual > 0.004 && first.trigger.level > 0.05, "onset \(first.trigger.msSinceOnset) ms residual \(String(format: "%.4f", first.trigger.residual)) level \(String(format: "%.3f", first.trigger.level))")
    } else { check("trigger reports a plausible onset and residual", false, "no trigger") }
  }

  print("== barge-in policy ==")
  check("speaker -> voice processing", BargeInPolicy.decide(inputs: ["MicrophoneBuiltIn"], outputs: ["Speaker"], voiceProcessingSupported: true) == .voiceProcessing)
  check("receiver -> voice processing", BargeInPolicy.decide(inputs: ["MicrophoneBuiltIn"], outputs: ["Receiver"], voiceProcessingSupported: true) == .voiceProcessing)
  check("wired headphones -> plain", BargeInPolicy.decide(inputs: ["MicrophoneWired"], outputs: ["Headphones"], voiceProcessingSupported: true) == .plain)
  check("A2DP output + built-in mic -> plain", BargeInPolicy.decide(inputs: ["MicrophoneBuiltIn"], outputs: ["BluetoothA2DPOutput"], voiceProcessingSupported: true) == .plain)
  check("Bluetooth HFP -> unavailable (logged reason)", BargeInPolicy.decide(inputs: ["BluetoothHFP"], outputs: ["BluetoothHFP"], voiceProcessingSupported: true) == .unavailable("bluetooth_hfp_route"))
  check("CarPlay -> unavailable", BargeInPolicy.decide(inputs: ["CarAudio"], outputs: ["CarAudio"], voiceProcessingSupported: true) == .unavailable("carplay_route"))
  check("voice processing unsupported -> unavailable", BargeInPolicy.decide(inputs: ["MicrophoneBuiltIn"], outputs: ["Speaker"], voiceProcessingSupported: false) == .unavailable("voice_processing_unsupported"))
  check("no output -> unavailable", BargeInPolicy.decide(inputs: [], outputs: [], voiceProcessingSupported: true) == .unavailable("no_output_route"))
  check("AirPlay -> unavailable", BargeInPolicy.decide(inputs: ["MicrophoneBuiltIn"], outputs: ["AirPlay"], voiceProcessingSupported: true) == .unavailable("airplay_route"))
  return failed
}
