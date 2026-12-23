// Drives recognizer timelines through the REAL StandbyWakeMatcher + StandbyController (CallStandby.swift, compiled in unchanged; text-only command design).
// Replay clock == audio seconds fed. Every 50 ms frame: deliver due partials, voiced/silent from the clip's RMS, tick.
import Foundation

struct AdapterPartial { var t: Double; var text: String; var isFinal: Bool; var segs: [(String, Double, Double)] }
struct AdapterWakeEvent {
  var t: Double                 // when startCommandCapture was emitted (audio time)
  var fromWakeStart: Double?    // StandbyCommandCut seed (seconds) when the cut succeeded; nil when it failed closed
  var cutFailure: String?       // StandbyCutFailure raw value when failed closed (recording starts live at t)
  var repeatCue = false         // fail-closed while the command was already underway: "say it again"
  var speechStarted: Bool
  var captureEnd: Double?       // when the command was emitted / returned to standby
  var endReason: String         // command / timeout / empty / reply / open
  var commandText: String? = nil // text-only design: the command emitted (words after the wake phrase)
}
let standbyAdapterAvailable = true

/// Voiced-frame rule standing in for the command endpointer: threshold = max(0.01, 1.8 x the 20th-percentile frame RMS).
/// At 0 dB babble the floor is as loud as speech, so frames read as voiced almost always: a known limit of this stand-in.
func standbyAdapterRun(_ partials: [AdapterPartial], rms50ms: [Float], duration: Double) -> [AdapterWakeEvent] {
  var c = StandbyController()
  var events: [AdapterWakeEvent] = []
  var taskStart = 0.0
  var lastText = ""
  var lastWords: [StandbyWord]? = nil
  var pending = partials.sorted { $0.t < $1.t }[...]
  let sorted = rms50ms.sorted()
  let floor = sorted.isEmpty ? 0 : sorted[Int(Double(sorted.count) * 0.2)]
  let thr = max(0.01, floor * 1.8)
  let silenceFramesToEnd = 16 // 0.8 s of silence ~ end of turn

  func handle(_ effects: [StandbyEffect], now: Double) {
    var queue = effects
    while !queue.isEmpty {
      let e = queue.removeFirst()
      switch e {
      case .beginCommand(let started):
        // A fail-closed retry re-arms the command inside the same event.
        if let i = events.indices.last, events[i].endReason == "open" { break }
        events.append(AdapterWakeEvent(t: now, fromWakeStart: nil, cutFailure: nil, repeatCue: false, speechStarted: started, captureEnd: nil, endReason: "open"))
      case .playRepeatCue:
        if let i = events.indices.last { events[i].repeatCue = true }
      case .emitCommand(let text):
        if let i = events.indices.last { events[i].commandText = text }
      case .finalizeCommand:
        // The recognizer's final text is the newest partial (the replay has no separate final pass).
        queue += c.finalResult(text: lastText, words: lastWords, now: now)
      case .returnToStandby(let why):
        if let i = events.indices.last, events[i].endReason == "open" { events[i].captureEnd = now; events[i].endReason = why.rawValue }
      case .restartRecognizer: taskStart = now; lastText = ""; lastWords = nil
      default: break
      }
    }
  }

  handle(c.enable(now: 0), now: 0)
  var silentRun = 0
  let frames = Int((duration / 0.05).rounded(.up)) + 1
  for k in 0..<frames {
    let now = Double(k + 1) * 0.05
    while let p = pending.first, p.t <= now {
      pending = pending.dropFirst()
      var words: [StandbyWord] = []
      for (s, ts, dur) in p.segs {
        let hasTime = !(ts == 0 && dur == 0)
        if hasTime && ts < taskStart { continue } // a restarted recognizer never sees audio from before the restart
        // No timing = what a real recognizer reports: timestamp 0 of its session (-> StandbyCutFailure.zeroTimestamps).
        let st = hasTime ? ts : taskStart, en = hasTime ? ts + dur : taskStart
        words.append(StandbyWord(text: s, start: st, end: en))
      }
      lastText = words.map { $0.text }.joined(separator: " "); lastWords = words
      handle(c.partial(text: lastText, words: words, now: now), now: now)
    }
    let voiced = k < rms50ms.count && rms50ms[k] > thr
    if c.isCommandActive {
      if voiced { c.voiceStarted(now: now); silentRun = 0 } else { silentRun += 1 }
      if case .capturing = c.state, silentRun >= silenceFramesToEnd { handle(c.endOfTurn(now: now), now: now) }
    } else { silentRun = 0 }
    handle(c.tick(now: now), now: now)
  }
  return events
}

// ---- Text-order command extraction (design: no audio leaves the phone; command = recognizer text AFTER the wake phrase) ----
struct AdapterWakeText { var phraseStart: Double?; var phraseEnd: Double?; var command: [String] }

/// All wake phrases found by the REAL StandbyWakeMatcher in a (final) transcript, each with the tokens after it:
/// stops at the next wake phrase or at the first inter-word silence >= `endSilence` (a stand-in for the silence endpointer).
/// The first command word may follow any pause up to 6 s (people pause after "Hey Freddy").
func standbyCommandExtract(_ segs: [(String, Double, Double)], endSilence: Double = 0.8) -> [AdapterWakeText] {
  let words = segs.map { s -> StandbyWord in
    let timed = !(s.1 == 0 && s.2 == 0)
    return StandbyWord(text: s.0, start: timed ? s.1 : nil, end: timed ? s.1 + s.2 : nil)
  }
  let text = words.map { $0.text }.joined(separator: " ")
  var matches: [StandbyWakeMatch] = []
  var after: Double? = nil
  while let m = StandbyWakeMatcher.match(transcript: text, words: words, after: after) {
    matches.append(m)
    guard let ps = m.phraseStart else { break }
    after = ps + 0.01
  }
  var out: [AdapterWakeText] = []
  for (i, m) in matches.enumerated() {
    guard let pe = m.phraseEnd else { out.append(AdapterWakeText(phraseStart: m.phraseStart, phraseEnd: nil, command: [])); continue }
    let stopAt = i + 1 < matches.count ? (matches[i + 1].phraseStart ?? .infinity) : .infinity
    var cmd: [String] = []
    var prevEnd = pe
    for w in words {
      guard let s = w.start, let e = w.end, s >= pe - 0.02 else { continue }
      if s >= stopAt - 0.02 { break }
      if s - prevEnd >= (cmd.isEmpty ? 6.0 : endSilence) { break }
      cmd += StandbyWakeMatcher.tokens(w.text); prevEnd = e
    }
    out.append(AdapterWakeText(phraseStart: m.phraseStart, phraseEnd: pe, command: cmd))
  }
  return out
}
