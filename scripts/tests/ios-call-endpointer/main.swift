import Foundation

// Standalone test for CallEndpointer. Run: bash scripts/tests/ios-call-endpointer/run.sh
// Amplitude sequences are fed at 40 ms ticks; everything is deterministic (seeded PRNG).

struct Rng {
  var state: UInt64
  mutating func next() -> Double {
    state = state &* 6364136223846793005 &+ 1442695040888963407
    return Double((state >> 33) & 0xFFFFFF) / Double(0x1000000)
  }
  mutating func range(_ lo: Double, _ hi: Double) -> Double { lo + (hi - lo) * next() }
}

let tick = 0.04
var currentSeed: UInt64 = 42
struct Builder {
  var rng = Rng(state: currentSeed)
  var samples: [Double] = []
  var seconds: Double { Double(samples.count) * tick }
  /// Noise-like level with +-30% fluctuation.
  mutating func noise(_ level: Double, _ duration: Double) {
    for _ in 0..<Int((duration / tick).rounded()) { samples.append(level * rng.range(0.7, 1.3)) }
  }
  /// Syllable-like bursts (150-300 ms on, 40-120 ms off) over a noise bed.
  mutating func speech(peak: Double, noise level: Double, _ duration: Double) {
    var left = Int((duration / tick).rounded())
    while left > 0 {
      let on = min(left, Int((rng.range(0.15, 0.30) / tick).rounded()))
      for _ in 0..<on { samples.append(max(peak * rng.range(0.7, 1.0), level * rng.range(0.7, 1.3))) }
      left -= on
      let off = min(left, Int((rng.range(0.04, 0.12) / tick).rounded()))
      for _ in 0..<off { samples.append(level * rng.range(0.7, 1.3)) }
      left -= off
    }
  }
  mutating func steady(_ level: Double, _ duration: Double) {
    for _ in 0..<Int((duration / tick).rounded()) { samples.append(level * rng.range(0.9, 1.1)) }
  }
  mutating func click(_ level: Double, _ duration: Double) {
    for _ in 0..<Int((duration / tick).rounded()) { samples.append(level) }
  }
}

struct Outcome { var starts: [Double] = []; var ends: [(time: Double, reason: String)] = [] }

/// The previous rule, kept here as a reference: fixed -50 dBFS threshold, 3 readings, 1.0 s, 20 s cut.
func runOriginal(_ samples: [Double]) -> Outcome {
  var out = Outcome(); var readings = 0; var heardAt: Double?; var t0 = 0.0
  for (i, a) in samples.enumerated() {
    let abs = Double(i + 1) * tick; let t = abs - t0
    readings = a > 0.003 ? min(readings + 1, 3) : 0
    if readings == 3 { if heardAt == nil { out.starts.append(abs) }; heardAt = t }
    if let last = heardAt, readings == 0, t - last >= 1.0 { out.ends.append((abs, "silence")); heardAt = nil; readings = 0; t0 = abs }
    else if t >= 20 { out.ends.append((abs, "limit")); heardAt = nil; readings = 0; t0 = abs }
  }
  return out
}

func runNew(_ samples: [Double]) -> Outcome {
  var out = Outcome(); var e = CallEndpointer()
  var t0 = 0.0
  for (i, a) in samples.enumerated() {
    let t = Double(i + 1) * tick
    switch e.tick(amplitude: a, elapsed: t - t0) {
    case .speechStart: out.starts.append(t)
    case .endOfTurn(let reason): out.ends.append((t, reason.rawValue)); e.reset(); t0 = t
    case .none: break
    }
  }
  return out
}

struct Scenario {
  let name: String
  let samples: [Double]
  let speechEnd: Double
  let check: (Outcome, Double) -> String?
}

func endsBySilence(_ o: Outcome, _ speechEnd: Double, within: Double = 1.5) -> String? {
  guard o.starts.count == 1 else { return "speech starts: \(o.starts.count) (want 1)" }
  guard let end = o.ends.first else { return "turn never ended" }
  if end.reason != "silence" { return "ended by \(end.reason) at \(end.time)s, not silence" }
  if end.time < speechEnd { return "cut early at \(end.time)s, speech ran to \(speechEnd)s" }
  if end.time - speechEnd > within { return String(format: "ended %.2fs after speech stopped (want <= %.2fs)", end.time - speechEnd, within) }
  if o.ends.count != 1 { return "ends: \(o.ends.count) (want 1)" }
  return nil
}

var scenarios: [Scenario] = []
func add(_ name: String, _ b: Builder, speechEnd: Double, _ check: @escaping (Outcome, Double) -> String?) {
  scenarios.append(Scenario(name: name, samples: b.samples, speechEnd: speechEnd, check: check))
}

func build() {
  do { // 1
    var b = Builder(); b.noise(0.0008, 1); b.speech(peak: 0.08, noise: 0.0008, 2); let end = b.seconds; b.noise(0.006, 4)
    add("1 quiet room, speech, then 0.006 room noise", b, speechEnd: end) { endsBySilence($0, $1) }
  }
  do { // 2
    var b = Builder(); b.noise(0.005, 1); b.speech(peak: 0.08, noise: 0.005, 2); let end = b.seconds; b.noise(0.005, 4)
    add("2 noise 0.005 throughout", b, speechEnd: end) { endsBySilence($0, $1) }
  }
  do { // 3
    var b = Builder(); b.noise(0.012, 1); b.speech(peak: 0.1, noise: 0.012, 2); let end = b.seconds; b.noise(0.012, 4)
    add("3 loud cafe 0.012", b, speechEnd: end) { endsBySilence($0, $1) }
  }
  do { // 4
    var b = Builder(); b.noise(0.0008, 1); b.speech(peak: 0.08, noise: 0.0008, 1); b.noise(0.0008, 0.4)
    b.speech(peak: 0.08, noise: 0.0008, 1); let end = b.seconds; b.noise(0.0008, 3)
    add("4 400 ms pause mid-sentence stays one utterance", b, speechEnd: end) { endsBySilence($0, $1) }
  }
  do { // 5: click 500 ms into the trailing silence
    var b = Builder(); b.noise(0.0008, 1); b.speech(peak: 0.08, noise: 0.0008, 2); let end = b.seconds
    b.noise(0.0008, 0.5); b.click(0.05, 0.08); b.noise(0.0008, 3)
    add("5 80 ms click does not extend the endpoint", b, speechEnd: end) { endsBySilence($0, $1, within: CallEndpointer.silenceSeconds + 0.15 + 0.04) }
  }
  do { // 6
    var b = Builder(); b.noise(0.0008, 1); b.steady(0.06, 3); let end = b.seconds; b.noise(0.0008, 3)
    add("6 steady 0.06 held 3 s is not cut early", b, speechEnd: end) { endsBySilence($0, $1) }
  }
  do { // 7
    var b = Builder(); b.noise(0.0006, 1); b.speech(peak: 0.01, noise: 0.0006, 2); let end = b.seconds; b.noise(0.0006, 3)
    add("7 quiet speaker 0.01 in quiet room", b, speechEnd: end) { endsBySilence($0, $1) }
  }
  do { // 8
    var b = Builder(); b.noise(0.006, 10)
    add("8 noise only 0.006, no speech", b, speechEnd: 0) { o, _ in o.starts.isEmpty ? nil : "false speech-start at \(o.starts)" }
  }
  do { // 9
    let limit = CallEndpointer.maxUtteranceSeconds
    var b = Builder(); b.noise(0.0008, 1); b.steady(0.06, limit + 2)
    add("9 never-ending speech hits the \(Int(limit)) s limit, counted from speech start", b, speechEnd: limit + 3) { o, _ in
      // The limit counts from speech start (not from the recording start).
      guard let start = o.starts.first else { return "no speech-start" }
      return o.ends.first.map { $0.reason == "limit" && abs($0.time - (start + limit)) < 0.1 ? nil : "ended \($0.reason) at \($0.time)" } ?? "no end"
    }
  }

  // 10-14: a plane / wind arrives mid-utterance and never goes away (mirrors companion-call.test.ts).
  for (name, n) in [("10 steady noise 2x floor mid-utterance (0.0016)", 0.0016), ("11 steady noise 4x floor mid-utterance (0.0032)", 0.0032), ("12 steady noise 8x floor mid-utterance (0.0064)", 0.0064)] {
    var b = Builder(); b.noise(0.0008, 1); b.speech(peak: 0.05, noise: 0.0008, 2); b.speech(peak: 0.05, noise: n, 4); let end = b.seconds; b.noise(n, 6)
    add(name, b, speechEnd: end) { endsBySilence($0, $1, within: 3) }
  }
  do { // 13
    var b = Builder(); b.noise(0.0008, 1); b.speech(peak: 0.03, noise: 0.0008, 2); b.speech(peak: 0.03, noise: 0.012, 6); let end = b.seconds; b.noise(0.012, 8)
    add("13 loud plane 0.012 over quieter speech 0.03 mid-utterance", b, speechEnd: end) { endsBySilence($0, $1, within: 3) }
  }
  do { // 14
    var b = Builder(); b.noise(0.0008, 1)
    for _ in 0..<6 { b.speech(peak: 0.05, noise: 0.0008, 1.8); b.noise(0.0008, 0.25) }
    let end = b.seconds; b.noise(0.0008, 3)
    add("14 12 s of continuous speech with short pauses is not cut early", b, speechEnd: end) { endsBySilence($0, $1) }
  }

  // 15-16: noise begins right after the turn ends (within the 0.6 s tail / just after it): must not read as a new utterance.
  for (name, gap, n) in [("15 noise 0.006 begins 0.3 s after speech ends", 0.3, 0.006), ("16 noise 0.004 begins right at speech end", 0.0, 0.004)] {
    var b = Builder(); b.noise(0.0008, 1); b.speech(peak: 0.08, noise: 0.0008, 2); let end = b.seconds
    b.noise(0.0008, gap); b.noise(n, 5)
    add(name, b, speechEnd: end) { endsBySilence($0, $1) }
  }
}
build()

var failed = 0
func fmt(_ o: Outcome) -> String {
  "starts=\(o.starts.map { String(format: "%.2f", $0) }) ends=\(o.ends.map { String(format: "%.2f(%@)", $0.time, $0.reason) })"
}
print("== reference (original fixed 0.003 rule) ==")
for s in scenarios {
  let o = runOriginal(s.samples)
  let verdict = s.check(o, s.speechEnd)
  print("  \(verdict == nil ? "PASS" : "FAIL") \(s.name) [\(fmt(o))]" + (verdict.map { " -- \($0)" } ?? ""))
}
print("== new CallEndpointer ==")
for s in scenarios {
  let o = runNew(s.samples)
  let verdict = s.check(o, s.speechEnd)
  print("  \(verdict == nil ? "PASS" : "FAIL") \(s.name) [\(fmt(o))]" + (verdict.map { " -- \($0)" } ?? ""))
  if verdict != nil { failed += 1 }
}

print("== robustness: scenarios 1-7 and 9 over seeds 1...200 (new endpointer) ==")
var seedFailures: [String: Int] = [:]
for seed in 1...200 {
  currentSeed = UInt64(seed); scenarios = []; build()
  for s in scenarios where !s.name.hasPrefix("8") || true {
    let outcome = runNew(s.samples)
    if let why = s.check(outcome, s.speechEnd) {
      if seedFailures[s.name] == nil { print("  first failure of \(s.name): seed \(seed): \(why) [starts=\(outcome.starts) ends=\(outcome.ends.map { "\($0.time)(\($0.reason))" })]") }
      seedFailures[s.name, default: 0] += 1
    }
  }
}
for (name, n) in seedFailures.sorted(by: { $0.key < $1.key }) { print("  FAIL \(name): \(n)/200 seeds") }
if seedFailures.isEmpty { print("  PASS all scenarios on all 200 seeds") } else { failed += 1 }

print("== unit checks ==")
func check(_ name: String, _ ok: Bool) { print("  \(ok ? "PASS" : "FAIL") \(name)"); if !ok { failed += 1 } }
do {
  var e = CallEndpointer(); var t = 0.0
  for _ in 0..<50 { t += tick; _ = e.tick(amplitude: 0.004, elapsed: t) }
  let learned = e.floor
  e.reset(settle: 0.3)
  var started = false; var t2 = 0.0
  for _ in 0..<7 { t2 += tick; if e.tick(amplitude: 0.2, elapsed: t2) == .speechStart { started = true } }
  check("no speech-start during the 300 ms settle window", !started)
  check("learned floor survives reset (\(String(format: "%.4f", learned)))", e.floor <= learned * 1.01 + 0.0001 && e.floor > 0.003)
  var later = false
  for _ in 0..<5 { t2 += tick; if e.tick(amplitude: 0.2, elapsed: t2) == .speechStart { later = true } }
  check("speech starts after the settle window", later)
}
do {
  var b = Builder(); b.noise(0.0008, 1); b.speech(peak: 0.08, noise: 0.0008, 3); b.noise(0.0008, 3)
  check("speechStart emitted exactly once per utterance", runNew(b.samples).starts.count == 1)
}
check("route: receiver forces speaker", CallRoutePolicy.shouldForceSpeaker(outputs: ["Receiver"], preferSpeaker: true))
check("route: speaker already, no override", !CallRoutePolicy.shouldForceSpeaker(outputs: ["Speaker"], preferSpeaker: true))
check("route: bluetooth kept", !CallRoutePolicy.shouldForceSpeaker(outputs: ["BluetoothA2DPOutput"], preferSpeaker: true))
check("route: headphones kept", !CallRoutePolicy.shouldForceSpeaker(outputs: ["Headphones"], preferSpeaker: true))
check("route: earpiece preference held", !CallRoutePolicy.shouldForceSpeaker(outputs: ["Receiver"], preferSpeaker: false))
check("route: no outputs, no override", !CallRoutePolicy.shouldForceSpeaker(outputs: [], preferSpeaker: true))
// 40 ms meter replay. A brief dip in cabin noise precedes a passing burst.
do {
  func replay(_ hfp: Bool, _ room: Double, _ burst: Int) -> Outcome {
    var e = CallEndpointer(), out = Outcome()
    e.reset(handsFree: hfp)
    var t = 0.0, origin = 0.0
    func feed(_ level: Double, _ count: Int) {
      for _ in 0..<count {
        t += tick
        switch e.tick(amplitude: level, elapsed: t - origin) {
        case .speechStart: out.starts.append(t)
        case .endOfTurn(let reason):
          out.ends.append((t, reason.rawValue)); origin = t; e.reset(handsFree: hfp)
        case .none: break
        }
      }
    }
    feed(room, 45); feed(0.09, 20); feed(room, 11) // 440 ms pause
    feed(0.018, 8); feed(room, 40) // softer final word
    feed(room / 2, 7); feed(room, 14); feed(room * 3, burst); feed(room, 45)
    return out
  }
  let baseline = replay(false, 0.004, 3), cabin = replay(true, 0.004, 3)
  let quiet = replay(true, 0.0004, 0)
  for (name, result) in [("baseline", baseline), ("cabin", cabin), ("quiet", quiet)] {
    print(name, result.starts, result.ends)
    check("\(name) preserves pause and final word", result.ends.first.map { abs($0.0 - 3.96) < 0.05 } == true)
  }
  check("control reproduces reopening", baseline.starts.count == 2)
  check("HFP rejects short surge", cabin.starts.count == 1 && quiet.starts.count == 1)
  check("HFP accepts sustained soft continuation", replay(true, 0.004, 8).starts.count == 2)
}
failed += runBargeInTests()
failed += runChimeTests()
failed += runStartCueTests()
failed += runKeepAliveTests()
failed += runInputGateTests()
failed += runStandbyTests()
print(failed == 0 ? "ALL NEW-ENDPOINTER CHECKS PASSED" : "\(failed) CHECK(S) FAILED")
exit(failed == 0 ? 0 : 1)
