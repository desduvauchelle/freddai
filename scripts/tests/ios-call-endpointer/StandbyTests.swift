import Foundation

// Replay tests for Standby Mode (CallStandby.swift): timelines of recognizer partials/finals and endpointer events fed to the pure controller on a simulated clock.
// PROOF OF THE TEXT-ONLY DESIGN: nothing said before the wake phrase ("pineapple submarine" below) can ever be in an emitted `standby-command`, whatever the timestamps,
// revisions or failures; the command contains its full first word; and no native event other than `standby` / `standby-command` (never `recording`) is ever produced.

private func chk(_ name: String, _ ok: Bool, _ detail: String = "") -> Int {
  print("  \(ok ? "PASS" : "FAIL") \(name)" + (detail.isEmpty ? "" : " -- \(detail)"))
  return ok ? 0 : 1
}

private let markers = ["pineapple", "submarine"]
private func hasMarker(_ s: String) -> Bool { markers.contains { s.lowercased().contains($0) } }

/// Words of `text` laid out 0.3 s apart (0.25 s long), the last one ending at `ending`; `gapBefore`: 0.4 s of silence before that word index.
private func timedWords(_ text: String, ending: Double, gapBefore: Int? = nil) -> [StandbyWord] {
  let parts = text.split(separator: " ").map(String.init)
  return parts.enumerated().map { i, p in
    let start = ending - 0.25 - Double(parts.count - 1 - i) * 0.3 + ((gapBefore.map { i >= $0 } ?? false) ? 0.4 : 0)
    return StandbyWord(text: p, start: start, end: start + 0.25)
  }
}

private struct Sim {
  var c = StandbyController()
  var log: [(t: Double, e: StandbyEffect)] = []
  var events: [StandbyNativeEvent] = []
  @discardableResult mutating func run(_ t: Double, _ fx: [StandbyEffect]) -> [StandbyEffect] { for e in fx { log.append((t, e)) }; events += c.takeEvents(); return fx }
  @discardableResult mutating func enable(_ t: Double) -> [StandbyEffect] { run(t, c.enable(now: t)) }
  /// A recognizer partial at `t`. `timed`: words with timestamps (0.4 s of silence before word `gapBefore`), else the bare transcript.
  @discardableResult mutating func say(_ text: String, at t: Double, timed: Bool = false, gapBefore: Int? = nil) -> [StandbyEffect] {
    run(t, c.partial(text: text, words: timed ? timedWords(text, ending: t - 0.2, gapBefore: gapBefore) : nil, now: t))
  }
  @discardableResult mutating func partial(_ text: String, words: [StandbyWord]?, at t: Double) -> [StandbyEffect] { run(t, c.partial(text: text, words: words, now: t)) }
  @discardableResult mutating func tick(_ t: Double) -> [StandbyEffect] { run(t, c.tick(now: t)) }
  @discardableResult mutating func end(_ t: Double, limit: Bool = false) -> [StandbyEffect] { run(t, c.endOfTurn(now: t, limit: limit)) }
  @discardableResult mutating func final(_ text: String?, at t: Double) -> [StandbyEffect] { run(t, c.finalResult(text: text, now: t)) }
  @discardableResult mutating func failed(_ t: Double) -> [StandbyEffect] { run(t, c.commandFailed(now: t)) }
  mutating func voice(_ t: Double) -> Bool { let ok = c.voiceStarted(now: t); events += c.takeEvents(); return ok }
  func count(_ e: StandbyEffect) -> Int { log.filter { $0.e == e }.count }
  var wakes: Int { count(.playWakeChime) }
  var commands: [String] { events.filter { $0.type == "standby-command" }.compactMap { $0.text } }
}

/// Collected for the TS end-to-end fixture.
private var scenarioLog: [(name: String, about: String, events: [StandbyNativeEvent])] = []
private func record(_ name: String, _ about: String, _ s: Sim) { scenarioLog.append((name, about, s.events)) }

/// Every stored String / [String] / [StandbyWord] reachable from `value` (depth-limited).
private func storedTexts(_ value: Any, depth: Int = 0) -> [String] {
  if depth > 6 { return [] }
  if let s = value as? String { return [s] }
  if let s = value as? [String] { return s }
  if let w = value as? [StandbyWord] { return w.map { $0.text } }
  var out: [String] = []
  for child in Mirror(reflecting: value).children { out += storedTexts(child.value, depth: depth + 1) }
  return out
}

func runStandbyTests() -> Int {
  var failed = 0
  print("== standby mode ==")
  scenarioLog = []

  // MARK: matcher
  do {
    let positives = ["Hey Freddy", "hey, Freddie!", "Okay Freddy", "ok freddy what's up", "hi freddi", "Hay Fredy", "hey fred e", "HEY FREDDY", "heyfreddy", "HÉY Fredý", "so uh hey freddy can you check"]
    for text in positives { failed += chk("matcher accepts \"\(text)\"", StandbyWakeMatcher.match(transcript: text) != nil) }
    let negatives = ["Fred said hey", "ready freddy", "hey fred", "freddy's car", "I told freddy to call", "hey there", "they freddy", "freddy hey", "hey my friend freddy", "Freddy", "hey freddy's", "", "the weather is nice today", "hey fredrick", "a Freddie Mercury song", "a freddy"]
    for text in negatives { failed += chk("matcher rejects \"\(text)\"", StandbyWakeMatcher.match(transcript: text) == nil) }
    /// `timedWords` with a pause of `gap` seconds inserted before word `index`.
    func gapped(_ text: String, ending: Double, before index: Int, gap: Double) -> [StandbyWord] {
      timedWords(text, ending: ending).enumerated().map { i, w in i < index ? w : StandbyWord(text: w.text, start: w.start.map { $0 + gap }, end: w.end.map { $0 + gap }) }
    }
    let words = gapped("what time hey freddy remind me", ending: 10, before: 2, gap: 0.4)
    if let m = StandbyWakeMatcher.match(transcript: "", words: words) {
      failed += chk("matcher reports the phrase start/end from the words", m.phraseStart == words[2].start && m.phraseEnd == words[3].end && m.trailingWords == 2, "\(m)")
    } else { failed += chk("matcher finds the phrase in timed words", false) }
    failed += chk("matcher ignores a phrase older than the offset", StandbyWakeMatcher.match(transcript: "", words: words, after: (words[2].start ?? 0) + 0.01) == nil)
    failed += chk("matcher keeps a phrase at the offset", StandbyWakeMatcher.match(transcript: "", words: words, after: words[2].start) != nil)
    failed += chk("matcher finds a second phrase after the offset", StandbyWakeMatcher.match(transcript: "", words: gapped("hey freddy hey freddy", ending: 10, before: 2, gap: 0.4), after: 9.0) != nil)
  }

  // MARK: timed matching needs the prefix to start an utterance
  do {
    func timedMatch(_ text: String, gapBefore: Int? = nil) -> Bool {
      let base = timedWords(text, ending: 10)
      let ws = base.enumerated().map { i, w in (gapBefore.map { i >= $0 } ?? false) ? StandbyWord(text: w.text, start: w.start.map { $0 + 0.4 }, end: w.end.map { $0 + 0.4 }) : w }
      return StandbyWakeMatcher.match(transcript: text, words: ws) != nil
    }
    failed += chk("timed: \"a Freddie Mercury song\" never wakes", !timedMatch("a Freddie Mercury song"))
    failed += chk("timed: \"I saw a Freddy Krueger movie\" never wakes", !timedMatch("I saw a Freddy Krueger movie"))
    failed += chk("timed: \"she said hi freddy's here\" (no gap) never wakes", !timedMatch("she said hi freddy's here"))
    failed += chk("timed: mid-sentence \"hey freddy\" with no pause before it does not wake", !timedMatch("so I said hey freddy what time"))
    failed += chk("timed: pause (0.4 s) then \"hey Freddy what time\" wakes", timedMatch("so I said hey freddy what time", gapBefore: 3))
    failed += chk("timed: utterance-initial \"hey freddy\" wakes", timedMatch("hey freddy what time"))
    failed += chk("untimed: mid-sentence \"hey freddy\" still matches anywhere", StandbyWakeMatcher.match(transcript: "so I said hey freddy what time") != nil)
  }

  // MARK: a wake the call cannot capture (not listening) is consumed
  do {
    var s = Sim(); s.enable(0)
    let fx = s.run(10, s.c.partial(text: "hey freddy", words: timedWords("hey freddy", ending: 9.8), now: 10, canCapture: false))
    failed += chk("wake while the call cannot capture: ignored, state stays waiting, no chime", fx.isEmpty && s.c.state == .waiting && s.wakes == 0)
    failed += chk("the same stale phrase cannot wake later once capture is possible", s.partial("hey freddy", words: timedWords("hey freddy", ending: 9.8), at: 12).isEmpty)
    failed += chk("a fresh wake works afterwards", s.say("hey freddy", at: 14).contains(.playWakeChime))
  }


  // MARK: proof: pre-wake words never leave the phone
  do {
    // 1. One breath: the command is already in the transcript when the wake phrase is heard (untimed transcripts).
    var s = Sim(); s.enable(0)
    let w = s.say("pineapple submarine hey freddy remind me to call anna", at: 10.0)
    failed += chk("one-breath wake: command under way, same recognizer session keeps running (no stop, no restart)", w == [.beginCommand(speechStarted: true), .playWakeChime] && s.c.state == .capturing)
    s.say("pineapple submarine hey freddy remind me to call anna now", at: 10.5)
    failed += chk("silence inside the 1.2 s post-wake grace does not end the command", s.end(10.9).isEmpty)
    failed += chk("silence after the grace finalizes (recognizer told to finish)", s.end(11.4) == [.finalizeCommand] && s.c.state == .finalizing(since: 11.4))
    let done = s.final("Pineapple submarine hey Freddy remind me to call Anna now", at: 11.7)
    failed += chk("one-breath immediate command: emitted text = full command incl. its FIRST word, zero pre-wake words",
                  s.commands == ["remind me to call Anna now"] && !hasMarker(s.commands[0]) && s.commands[0].hasPrefix("remind"), "\(s.commands)")
    failed += chk("then standby cue, fresh recognizer, ring flush, back to waiting", done.contains(.playStandbyChime) && done.contains(.restartRecognizer) && done.contains(.discardAudio) && s.c.state == .waiting)
    failed += chk("events are exactly: waiting, awake, standby-command, waiting(command)",
                  s.events == [StandbyNativeEvent(type: "standby", state: "waiting"), StandbyNativeEvent(type: "standby", state: "awake"),
                               StandbyNativeEvent(type: "standby-command", text: "remind me to call Anna now"), StandbyNativeEvent(type: "standby", state: "waiting", reason: "command")], "\(s.events)")
    record("one-breath-immediate-command", "Pre-wake words, then the wake phrase and the command in one breath", s)
  }
  do {
    // 2. Same, with timestamps (0.4 s of silence before the wake phrase).
    var s = Sim(); s.enable(0)
    s.say("pineapple submarine hey freddy remind me to call anna", at: 10.0, timed: true, gapBefore: 2)
    s.end(11.4); s.final("pineapple submarine hey freddy remind me to call anna", at: 11.7)
    failed += chk("timed one-breath command: text after the phrase only", s.commands == ["remind me to call anna"], "\(s.commands)")
  }
  do {
    // 3. Paused command: the phrase first, the command arrives 2 s later.
    var s = Sim(); s.enable(0)
    let w = s.say("pineapple submarine hey freddy", at: 10.0)
    failed += chk("bare wake: awake, endpointer to judge, no command yet", w == [.beginCommand(speechStarted: false), .playWakeChime] && s.c.state == .awake(since: 10.0))
    s.tick(11.0); s.tick(12.0)
    s.say("pineapple submarine hey freddy what time is it", at: 12.8)
    failed += chk("voice after the pause -> capturing", s.voice(12.2) && s.c.state == .capturing)
    failed += chk("end after speech", s.end(14.0) == [.finalizeCommand])
    s.final("pineapple submarine hey freddy what time is it", at: 14.3)
    failed += chk("paused command: emitted text is the full command, no pre-wake words", s.commands == ["what time is it"], "\(s.commands)")
    record("paused-command", "Wake phrase, a 2 s pause, then the command", s)
  }
  do {
    // 4. Timestamps absent / zero / mixed / early: text order decides, never timestamps; unusable timings fail safe (no wake), never leak.
    var zero = Sim(); zero.enable(0)
    let zw = "pineapple submarine hey freddy what time".split(separator: " ").map { StandbyWord(text: String($0), start: 0, end: 0) }
    zero.partial("pineapple submarine hey freddy what time", words: zw, at: 10.0)
    failed += chk("all-zero timestamps: no wake (the phrase does not start an utterance), nothing emitted", zero.wakes == 0 && zero.commands.isEmpty)
    var mixed = Sim(); mixed.enable(0)
    let mw = zip("pineapple submarine hey freddy what time".split(separator: " "), [0.0, 0.3, 0.0, 0.0, 1.0, 1.3]).map { StandbyWord(text: String($0.0), start: $0.1, end: $0.1 + 0.25) }
    mixed.partial("pineapple submarine hey freddy what time", words: mw, at: 10.0)
    failed += chk("mixed zero timestamps: no wake, nothing emitted", mixed.wakes == 0 && mixed.commands.isEmpty)
    var early = Sim(); early.enable(0)
    // The wake phrase is stamped EARLIER than the pre-wake words, and "what" earlier than all of it: only text order may matter.
    let ew = [StandbyWord(text: "pineapple", start: 1.0, end: 1.25), StandbyWord(text: "submarine", start: 1.3, end: 1.55), StandbyWord(text: "hey", start: 2.0, end: 2.2),
              StandbyWord(text: "freddy", start: 2.3, end: 2.6), StandbyWord(text: "what", start: 0.1, end: 0.3), StandbyWord(text: "time", start: 0.4, end: 0.6)]
    early.partial("pineapple submarine hey freddy what time", words: ew, at: 10.0)
    early.end(11.4); early.final("pineapple submarine hey freddy what time", at: 11.7)
    failed += chk("early / non-monotone timestamps: command = words after the phrase in text order, zero pre-wake words", early.commands == ["what time"], "\(early.commands)")
    var absent = Sim(); absent.enable(0)
    absent.say("pineapple submarine hey freddy what time", at: 10.0)
    absent.end(11.4); absent.final("pineapple submarine hey freddy what time", at: 11.7)
    failed += chk("absent timestamps: command = words after the phrase", absent.commands == ["what time"], "\(absent.commands)")
    record("timestamps-early-nonmonotone", "Wake phrase stamped earlier than the pre-wake words", early)
  }
  do {
    // 5. Revisions / flicker / wake phrase revised away and back.
    var s = Sim(); s.enable(0)
    for (i, t) in ["pineapple", "pineapple submarine hey", "pineapple submarine hey fred", "pineapple submarine hey ready"].enumerated() { s.say(t, at: 9.0 + Double(i) * 0.2) }
    failed += chk("flicker before the phrase settles never wakes", s.wakes == 0)
    s.say("pineapple submarine hey freddy", at: 10.0)
    s.say("pineapple submarine a freddy what", at: 10.4)    // the phrase is revised away
    s.say("pineapple submarine hey freddy what time", at: 10.8)   // re-anchored in the newest text
    s.voice(10.9); s.end(11.5)
    s.final("pineapple submarine hey freddy what time is it", at: 11.8)
    failed += chk("wake phrase revised away and back: re-anchored, no pre-wake words, full command", s.commands == ["what time is it"] && s.wakes == 1, "\(s.commands)")
    record("revised-wake-phrase", "Partials flicker; the phrase disappears from one partial and comes back", s)
  }
  do {
    // 6. Lost anchor at the final -> fail closed with the repeat cue, then the whole fresh session is the command.
    var s = Sim(); s.enable(0)
    s.say("pineapple submarine hey freddy what time", at: 10.0)
    s.end(11.4)
    let fx = s.final("pineapple submarine a freddy what time", at: 11.7)
    failed += chk("final without the wake phrase: nothing emitted, repeat cue, fresh recognizer, new capture", s.commands.isEmpty && fx == [.restartRecognizer, .playRepeatCue, .beginCommand(speechStarted: false)] && s.c.state == .awake(since: 11.7) && s.c.reason == "repeat")
    failed += chk("repeat is reported as awake/repeat", s.events.last == StandbyNativeEvent(type: "standby", state: "awake", reason: "repeat"))
    s.say("what time is it", at: 13.0)   // the fresh session: starts after the wake, all of it is the command
    failed += chk("repeat: voice then end", s.voice(12.5) && s.end(14.0) == [.finalizeCommand])
    s.final("what time is it", at: 14.3)
    failed += chk("repeat: the whole fresh transcript is the command", s.commands == ["what time is it"] && s.c.state == .waiting, "\(s.commands)")
    record("lost-anchor-repeat", "Final text lost the wake phrase: repeat cue, then the command said again", s)
  }
  do {
    // 7. Final-result timeout.
    var s = Sim(); s.enable(0)
    s.say("pineapple submarine hey freddy what time", at: 10.0)
    s.end(11.4)
    failed += chk("no final yet: keeps waiting for it (1.5 s)", s.tick(12.8).isEmpty && s.c.state == .finalizing(since: 11.4))
    s.tick(12.9)
    failed += chk("final timeout with the newest partial still anchored: it is used", s.commands == ["what time"], "\(s.commands)")
    var l = Sim(); l.enable(0)
    l.say("pineapple submarine hey freddy what time", at: 10.0)
    l.say("pineapple submarine a freddy what time", at: 10.5)   // anchor lost in the newest partial
    l.end(11.4)
    let fx = l.tick(12.9)
    failed += chk("final timeout with a lost anchor: fail closed (repeat), no text emitted", l.commands.isEmpty && fx.contains(.playRepeatCue) && l.c.reason == "repeat")
    record("final-timeout-anchored", "No final text arrives; the anchored partial is used", s)
    record("final-timeout-lost-anchor", "No final text and the phrase left the newest partial: repeat", l)
  }
  do {
    // 8. Empty command, recognizer error; the retry may fail too.
    var s = Sim(); s.enable(0)
    s.say("pineapple submarine hey freddy", at: 10.0)
    s.voice(12.0); s.end(13.5)
    let fx = s.final("pineapple submarine hey freddy", at: 13.8)
    failed += chk("empty command text: repeat cue, nothing emitted", s.commands.isEmpty && fx.contains(.playRepeatCue) && s.c.reason == "repeat")
    s.voice(15.0); s.end(16.5)
    let again = s.final("", at: 16.8)
    failed += chk("the retry fails too: standby cue + waiting/not_caught event (loud), no second repeat, nothing emitted",
                  s.commands.isEmpty && !again.contains(.playRepeatCue) && again.contains(.playStandbyChime) && s.c.state == .waiting && s.c.reason == "not_caught" && s.events.last == StandbyNativeEvent(type: "standby", state: "waiting", reason: "not_caught"))
    record("empty-command-repeat-then-not-caught", "Empty command twice: repeat once, then back to waiting with reason not_caught (UI shows a brief line)", s)
    var e = Sim(); e.enable(0)
    e.say("pineapple submarine hey freddy what time", at: 10.0)
    let lost = e.failed(10.6)
    failed += chk("recognizer lost mid-command: repeat, nothing emitted", e.commands.isEmpty && lost.contains(.playRepeatCue) && e.c.reason == "repeat")
    var f = Sim(); f.enable(0)
    f.say("pineapple submarine hey freddy what time", at: 10.0); f.end(11.4)
    failed += chk("recognizer error instead of a final: repeat", f.final(nil, at: 11.6).contains(.playRepeatCue) && f.commands.isEmpty)
    var r = Sim(); r.enable(0); r.say("pineapple submarine hey freddy", at: 10.0); r.tick(16.0)
    failed += chk("bare wake and 6 s of nothing: back to waiting (timeout), nothing emitted", r.c.reason == "timeout" && r.commands.isEmpty && r.c.state == .waiting)
    var q = Sim(); q.enable(0); q.say("pineapple submarine hey freddy", at: 10.0); q.final(nil, at: 10.5)
    var fr = Sim(); fr.enable(0); fr.say("pineapple submarine hey freddy what", at: 10.0); fr.end(11.4); fr.final("", at: 11.5)
    fr.tick(17.6)
    failed += chk("repeat window times out after 6 s without speech", fr.c.reason == "timeout" && fr.c.state == .waiting)
  }
  do {
    // 9. Text-stability endpoint: noise that never goes silent (no energy end-of-turn at all).
    var s = Sim(); s.enable(0)
    s.say("pineapple submarine hey freddy turn the lights off", at: 10.0)
    failed += chk("babble-like energy (no end-of-turn ever) + unchanged text: no end before 1.0 s", s.tick(10.5).isEmpty && s.tick(10.9).isEmpty)
    failed += chk("text unchanged for 1.0 s after a command word -> finalize", s.tick(11.0) == [.finalizeCommand])
    s.final("pineapple submarine hey freddy turn the lights off", at: 11.4)
    failed += chk("stability endpoint emits the command", s.commands == ["turn the lights off"])
    var g = Sim(); g.enable(0)
    g.say("pineapple submarine hey freddy turn", at: 10.0); g.say("pineapple submarine hey freddy turn the", at: 10.5); g.say("pineapple submarine hey freddy turn the lights", at: 11.2)
    failed += chk("any new or changed word restarts the 1.0 s", g.tick(12.1).isEmpty && g.tick(12.2) == [.finalizeCommand], "stable since 11.2")
    var b = Sim(); b.enable(0)
    b.say("pineapple submarine hey freddy", at: 10.0)
    failed += chk("no command word yet: stability does not end anything (6 s window applies)", b.tick(11.5).isEmpty && b.tick(15.9).isEmpty)
    var w = Sim(); w.enable(0)
    w.say("pineapple submarine hey freddy", at: 10.0); w.say("pineapple submarine hey freddy what", at: 10.6)
    failed += chk("words arriving while still awake (bare wake) also use the text endpoint", w.tick(11.5).isEmpty && w.tick(11.6) == [.finalizeCommand])
    record("text-stability-endpoint", "Energy never goes silent; unchanged text for 1 s ends the command", s)
    // 10. Hard cap.
    var c = Sim(); c.enable(0)
    var text = "pineapple submarine hey freddy"
    c.say(text, at: 10.0)
    var t = 10.5
    var finalizedAt: Double?
    while t <= 24.0 {
      text += " word\(Int(t * 10))"          // a new word every 0.5 s: stable-text never triggers
      c.say(text, at: t)
      if !c.tick(t).isEmpty, finalizedAt == nil { finalizedAt = t }
      t += 0.5
    }
    failed += chk("endless changing words: finalized exactly at the 12 s cap after the wake (not before)", finalizedAt == 22.0, "finalizedAt=\(String(describing: finalizedAt))")
    c.final(text, at: 22.3)
    failed += chk("the capped command is what was anchored, with no pre-wake words", c.commands.count == 1 && !hasMarker(c.commands[0]) && c.commands[0].hasPrefix("word105"), "\(c.commands)")
    record("hard-cap-12s", "Words keep changing: finalize at 12 s after the wake", c)
  }
  do {
    // 11. No recording, ever.
    var s = Sim(); s.enable(0)
    s.say("pineapple submarine hey freddy what time", at: 10.0); s.end(11.4); s.final("pineapple submarine hey freddy what time", at: 11.7)
    var every = scenarioLog.flatMap { $0.events }
    every += s.events
    failed += chk("every native event Standby produces is `standby` or `standby-command`; never `recording`", every.allSatisfy { $0.type == "standby" || $0.type == "standby-command" } && !every.contains { $0.type == "recording" })
    failed += chk("only `standby-command` carries text", every.allSatisfy { $0.type == "standby-command" || $0.text == nil })
    failed += chk("no effect writes or sends audio (the effect vocabulary has no file/upload case)", !String(describing: s.log).lowercased().contains("record") && !String(describing: s.log).lowercased().contains("upload"))
    let root = FileManager.default.currentDirectoryPath + "/apps/native/src-tauri/plugins/native-shell/ios/Sources/"
    let call = (try? String(contentsOfFile: root + "CompanionVoiceCall.swift", encoding: .utf8)) ?? ""
    let engine = (try? String(contentsOfFile: root + "CallAudioEngine.swift", encoding: .utf8)) ?? ""
    failed += chk("integration source: no standbyCommand recording flag, no standby recording/seeding code; `standby-command` is the only text event",
                  !call.isEmpty && !call.contains("standbyCommand") && !call.contains("startStandbyCommand") && !engine.contains("startStandbyCommand") && !engine.contains("standbyRingState") && call.contains("standby-command"))
    failed += chk("integration source: record() never opens a file while standby is enabled", call.contains("if standby.isEnabled { if !standby.isCommandActive { state(\"listening\") }; return }"))
  }

  // MARK: wake + simple lifecycle
  do {
    var s = Sim(); s.enable(0)
    failed += chk("enable -> waiting, recognizer started", s.c.state == .waiting && s.c.eventState == "waiting" && s.log.first?.e == .restartRecognizer)
    failed += chk("silence after the wake that is inside the 1.2 s grace is not an end; a hard limit still is", { var t = Sim(); t.enable(0); t.say("hey freddy do it", at: 10); return t.end(10.3).isEmpty && t.end(10.3, limit: true) == [.finalizeCommand] }())
  }

  // MARK: wake phrase tail is not the command onset
  do {
    var s = Sim(); s.enable(0)
    s.say("Hey Freddy", at: 10.0, timed: true)   // phrase ends 9.8; wake heard at 10.0
    failed += chk("onset inside the wake phrase's tail is rejected", !s.voice(10.05) && s.c.state == .awake(since: 10.0))
    failed += chk("onset after phrase end + 0.15 s is accepted", s.voice(12.1) && s.c.state == .capturing)
    var q = Sim(); q.enable(0); q.say("Hey Freddy", at: 10.0, timed: true); q.tick(15.9)
    failed += chk("7 s of silence after the wake: timeout back to waiting, nothing emitted", q.tick(16.0).contains(.returnToStandby(.timeout)) && q.commands.isEmpty)
    var u = Sim(); u.enable(0); u.say("hey freddy", at: 10.0)
    failed += chk("untimed wake: no phrase end known, first voiced start counts", u.voice(10.1) && u.c.state == .capturing)
  }

  // MARK: repeated wakes
  do {
    var s = Sim(); s.enable(0)
    var t = 5.0
    var ok = true
    for n in 1...3 {
      let phrase = "pineapple submarine hey freddy do thing \(n)"
      let w = timedWords(phrase, ending: t - 0.2, gapBefore: 2)
      if !s.partial(phrase, words: w, at: t).contains(.playWakeChime) { ok = false }
      s.end(t + 1.4); s.final(phrase, at: t + 1.7)
      // The old session's text can never wake again, inside the debounce or later.
      if !s.partial(phrase, words: w, at: t + 2.2).isEmpty || !s.partial(phrase, words: w, at: t + 4.0).isEmpty { ok = false }
      t += 6
    }
    failed += chk("three commands in a row, each returns to standby; stale text never re-triggers", ok && s.commands == ["do thing 1", "do thing 2", "do thing 3"] && s.c.state == .waiting, "\(s.commands)")
    record("three-commands-in-a-row", "Three wake+command cycles", s)
  }

  // MARK: chatter, flicker
  do {
    var s = Sim(); s.enable(0)
    var t = 1.0
    for text in ["Fred said hey", "ready freddy", "hey fred", "freddy's car", "so I told freddy to call me back", "the hey is gone freddy", "freddy"] { s.say(text, at: t); s.say(text, at: t + 0.5, timed: true); t += 2 }
    failed += chk("TV-like chatter never wakes (timed and untimed)", s.wakes == 0 && s.c.state == .waiting && s.commands.isEmpty)
  }

  // MARK: reply playback
  do {
    var s = Sim(); s.enable(0)
    s.run(5, s.c.replyStarted(now: 5))
    failed += chk("wake during reply playback is ignored (untimed: fresh session instead)", s.say("hey freddy", at: 6.0) == [.restartRecognizer] && s.wakes == 0)
    failed += chk("reply end restarts the recognizer", s.run(8, s.c.replyEnded(now: 8)) == [.restartRecognizer])
    failed += chk("wake within the 0.8 s tail is ignored (untimed: restart instead)", s.say("hey freddy", at: 8.5) == [.restartRecognizer] && s.wakes == 0)
    failed += chk("a real wake after the tail works", s.say("hey freddy", at: 9.5).contains(.playWakeChime))
    var r = Sim(); r.enable(0); r.say("hey freddy", at: 10)
    let fx = r.run(11, r.c.replyStarted(now: 11))
    failed += chk("a reply starting during the wake window ends it LOUDLY: standby cue + waiting/not_caught, nothing emitted",
                  fx.contains(.returnToStandby(.notCaught)) && fx.contains(.playStandbyChime) && r.c.state == .waiting && r.commands.isEmpty && r.events.last == StandbyNativeEvent(type: "standby", state: "waiting", reason: "not_caught"))
    record("reply-during-wake-window", "A reply starts while awake: not_caught + standby cue", r)
    var q = Sim(); q.enable(0); q.say("hey freddy do it", at: 10)
    failed += chk("a reply starting mid-command also closes it (no audio exists to hold it back)", q.run(11, q.c.replyStarted(now: 11)).contains(.returnToStandby(.notCaught)) && q.commands.isEmpty && q.events.last?.reason == "not_caught")
  }
  do {
    var s = Sim(); s.enable(0)
    s.c.noteSelfSound(now: 20, duration: 0.16)
    failed += chk("wake within the 0.4 s tail of our own chime is ignored", s.say("hey freddy", at: 20.3) == [.restartRecognizer] && s.wakes == 0)
    failed += chk("wake after the chime tail works", s.say("hey freddy", at: 21.5).contains(.playWakeChime))
    var d = Sim(); d.enable(0)
    d.say("hey freddy go", at: 10); d.end(11.4); d.final("hey freddy go", at: 11.7)
    failed += chk("a wake within 1.0 s after returning is ignored", d.say("hey freddy", at: 12.1).first == .restartRecognizer && d.wakes == 1)
    failed += chk("a wake after the debounce works", d.say("hey freddy", at: 13.2).contains(.playWakeChime) && d.wakes == 2)
  }

  // MARK: mute / interruption / hangup
  do {
    var s = Sim(); s.enable(0)
    s.say("hey freddy what time", at: 10)
    let muted = s.run(10.5, s.c.mute(now: 10.5))
    failed += chk("mute mid-command: recognizer stopped, metering/ring dropped, suspended(muted), nothing emitted", muted == [.stopRecognizer, .discardAudio] && s.c.state == .suspended(.muted) && s.c.reason == "muted" && s.commands.isEmpty)
    failed += chk("muted: no detection, no end, no timeout, no final", s.say("hey freddy", at: 11).isEmpty && s.tick(30).isEmpty && s.end(31).isEmpty && s.final("hey freddy what time", at: 32).isEmpty)
    failed += chk("unmute -> waiting with a fresh recognizer", s.run(40, s.c.unmute(now: 40)) == [.restartRecognizer] && s.c.state == .waiting)
    failed += chk("works again after unmute", s.say("hey freddy", at: 41).contains(.playWakeChime))
    var p = Sim(); p.enable(0)
    failed += chk("pause suspends, resume returns to waiting", p.run(1, p.c.pause(now: 1)).contains(.stopRecognizer) && p.c.state == .suspended(.paused) && p.run(2, p.c.resume(now: 2)) == [.restartRecognizer])
    var i = Sim(); i.enable(0); i.say("hey freddy what time", at: 10)
    failed += chk("interruption mid-command: suspended, nothing emitted", i.run(10.4, i.c.interruptionBegan(now: 10.4)).contains(.discardAudio) && i.c.state == .suspended(.interrupted) && i.final("hey freddy what time", at: 12).isEmpty && i.commands.isEmpty)
    failed += chk("interruption end -> waiting with recognizer restart", i.run(20, i.c.interruptionEnded(now: 20)) == [.restartRecognizer])
    var m = Sim(); m.enable(0); m.run(1, m.c.mute(now: 1)); m.run(2, m.c.interruptionBegan(now: 2))
    failed += chk("muted + interrupted reports muted first; unmute alone stays suspended", m.c.state == .suspended(.muted) && { m.run(3, m.c.unmute(now: 3)); return m.c.state == .suspended(.interrupted) }())
    failed += chk("both cleared -> waiting", m.run(5, m.c.interruptionEnded(now: 5)) == [.restartRecognizer] && m.c.state == .waiting)
    var h = Sim(); h.enable(0); h.say("hey freddy do it", at: 10)
    failed += chk("hangup mid-command -> off, recognizer stopped, nothing emitted", h.run(11, h.c.hangup(now: 11)) == [.stopRecognizer, .discardAudio] && h.c.state == .off && h.c.reason == "hangup" && h.commands.isEmpty)
    failed += chk("off: nothing reacts; a second hangup is a no-op; can be enabled again", h.say("hey freddy", at: 12).isEmpty && h.tick(100).isEmpty && h.run(15, h.c.hangup(now: 15)).isEmpty && h.enable(20) == [.restartRecognizer])
    var d = Sim(); d.enable(0)
    failed += chk("user disable stops the recognizer", d.run(1, d.c.disable(now: 1)) == [.stopRecognizer, .discardAudio] && d.c.reason == "user")
  }

  // MARK: recycling + abort
  do {
    var s = Sim(); s.enable(0)
    failed += chk("no recycle before 50 s; recycle at 50 s; next 50 s later", s.tick(49.9).isEmpty && s.tick(50.0) == [.restartRecognizer] && s.tick(99.9).isEmpty && s.tick(100.0) == [.restartRecognizer])
    var a = Sim(); a.enable(0); a.say("hey freddy", at: 40)
    failed += chk("no recycle while awake", a.tick(44).isEmpty)
    let ab = a.run(45, a.c.abortCommand(now: 45))
    failed += chk("abort (path change / not ready): standby cue + waiting/not_caught, never a silent vanish", ab.contains(.returnToStandby(.notCaught)) && ab.contains(.playStandbyChime) && a.c.state == .waiting && a.events.last == StandbyNativeEvent(type: "standby", state: "waiting", reason: "not_caught"))
    record("abort-path-change", "The call path changed mid-wake: not_caught + standby cue", a)
  }

  // MARK: turning standby off restores normal recording (integration source checks: UIKit-bound, not runnable here)
  do {
    let root = FileManager.default.currentDirectoryPath + "/apps/native/src-tauri/plugins/native-shell/ios/Sources/"
    let call = (try? String(contentsOfFile: root + "CompanionVoiceCall.swift", encoding: .utf8)) ?? ""
    let off = call.range(of: "fileprivate func standbyShutdown")
    let body = off.map { String(call[$0.lowerBound...].prefix(1400)) } ?? ""
    let iDisable = body.range(of: "standby.disable(")?.lowerBound, iDetach = body.range(of: "standbyTeardown()")?.lowerBound, iRecord = body.range(of: "try record(settle:")?.lowerBound
    failed += chk("standby off: controller disabled, then ring capacity restored, then record() reopens the normal recording (in that order)",
                  iDisable != nil && iDetach != nil && iRecord != nil && iDisable! < iDetach! && iDetach! < iRecord! && call.contains("engine.setRingCapacity(CallAudioEngine.ringCapacitySeconds)") && call.contains("forEach { standbyDetach($0) }"))
    failed += chk("off by the user resumes listening; a hangup/interrupt does not", call.contains("standbyShutdown(.user, resumeListening: true)") && call.contains("standbyShutdown(.hangup, resumeListening: false)"))
  }

  // MARK: anchor pinning
  do {
    var s = Sim(); s.enable(0)
    s.say("I told him hey freddy is cool hey freddy what time", at: 10.0)
    s.voice(12.0); s.end(13.5)
    s.final("I told him hey freddy is cool hey freddy what time is it", at: 13.8)
    failed += chk("two wake phrases in one partial: the newest is the real wake, command = \"what time is it\" (never the earlier phrase's text)", s.commands == ["what time is it"], "\(s.commands)")
    var a = Sim(); a.enable(0)
    a.say("I told him hey freddy is cool hey freddy what time", at: 10.0)
    a.say("I told him hey freddy is cool hey freddy what time is", at: 10.5)
    a.say("I told him hey freddy is cool", at: 10.9)    // the real phrase is revised away; the earlier occurrence must NOT take over
    a.voice(11.0); a.end(12.5); a.tick(12.6); a.tick(14.2)
    failed += chk("pinned occurrence: when the pinned phrase is revised away, re-anchoring never moves EARLIER (fails closed, nothing from the earlier phrase)", a.commands.isEmpty && !a.events.contains { $0.text?.contains("is cool") == true })
    var b = Sim(); b.enable(0)
    b.say("hey freddy tell anna", at: 10.0)
    b.say("hey freddy tell anna hey freddy what time", at: 10.6)
    b.voice(10.9); b.end(12.0); b.final("hey freddy tell anna hey freddy what time", at: 12.3)
    failed += chk("a later phrase INSIDE the command stays part of it (pinned to the first occurrence)", b.commands == ["tell anna hey freddy what time"], "\(b.commands)")
    record("two-wake-phrases-newest-wins", "Two wake phrases in one partial: the second is the real wake", s)
  }

  // MARK: held failures (mic stays closed; never a fallback to recording)
  do {
    var s = Sim(); s.enable(0)
    s.say("hey freddy what time", at: 10)
    let fx = s.run(10.5, s.c.disable(now: 10.5, reason: .failed, error: "The on-device speech recognizer keeps stopping.", held: true))
    failed += chk("held failure mid-command: recognizer stopped, audio dropped, ONE off event with reason/error/held, nothing emitted",
                  fx == [.stopRecognizer, .discardAudio] && s.events.last == StandbyNativeEvent(type: "standby", state: "off", reason: "failed", error: "The on-device speech recognizer keeps stopping.", held: true) && s.commands.isEmpty)
    failed += chk("held (off): partials, ticks, ends, finals produce nothing; nothing is recorded or emitted afterwards",
                  s.say("hey freddy", at: 11).isEmpty && s.tick(60).isEmpty && s.end(61).isEmpty && s.final("x", at: 62).isEmpty && !s.events.dropFirst(0).contains { $0.type == "recording" } && s.events.last?.held == true)
    record("held-failure-transient", "Recognizer failed mid-command: off/failed with held:true, the mic stays closed", s)
    var u = Sim(); u.c.reportHeld(reason: .unavailable, error: "Speech recognition permission was denied."); u.run(0, [])
    failed += chk("held start-up failure (permission denied) reports off/unavailable with held:true", u.events == [StandbyNativeEvent(type: "standby", state: "off", reason: "unavailable", error: "Speech recognition permission was denied.", held: true)])
    failed += chk("after a held start-up failure the user can retry: standby on -> waiting", u.enable(5) == [.restartRecognizer] && u.c.state == .waiting)
    record("held-failure-startup-permission-denied", "Armed start: speech permission denied -> held, unavailable", u)

    let root = FileManager.default.currentDirectoryPath + "/apps/native/src-tauri/plugins/native-shell/ios/Sources/"
    let call = (try? String(contentsOfFile: root + "CompanionVoiceCall.swift", encoding: .utf8)) ?? ""
    func body(_ marker: String, _ length: Int) -> String { call.range(of: marker).map { String(call[$0.lowerBound...].prefix(length)) } ?? "" }
    // standby-arm
    let arm = body("case \"standby-arm\":", 330)
    failed += chk("standby-arm needs no active call and only sets the saved preference", arm.contains("standbyArmed = ") && !arm.contains("guard active") && !arm.contains("record(") && arm.contains("completion(nil)"))
    // start with the preference armed never opens a recording
    let start = body("case \"start\":", 2600).components(separatedBy: "case \"stop\":").first ?? ""
    let armedBranch = start.range(of: "if self.standbyArmed { completion(nil); self.standbyStartArmed(token: token) }").map { String(start[$0.upperBound...].prefix(160)) } ?? ""
    failed += chk("start: armed -> standbyStartArmed, and `try self.record()` exists ONLY in the unarmed else-branch", start.contains("self.standbyHeld = true") && armedBranch.hasPrefix("\n          else { try self.record()") && start.components(separatedBy: "try self.record()").count == 2 && !start.components(separatedBy: "else { try self.record()").first!.contains("try self.record()"))
    failed += chk("start: the held gate is set BEFORE the capture path is built (engines are created gated shut)", { let a = start.range(of: "self.standbyHeld = true")?.lowerBound, b = start.range(of: "configureCapturePath")?.lowerBound; return a != nil && b != nil && a! < b! }())
    // hold
    let hold = body("fileprivate func standbyHold(", 1500).components(separatedBy: "fileprivate func standbyReleaseHold").first ?? ""
    failed += chk("standbyHold: stops the recognizer, gates the input shut, cancels any recording, pauses; never calls record()", hold.contains("standbyTeardown()") && hold.contains("setInputBlocked(true)") && hold.contains("cancelRecorder(\"standby_held\")") && hold.contains("pausedByUser = true") && !hold.contains("record(settle") && !hold.contains("try record()"))
    // every failure site holds; only a user off resumes recording
    failed += chk("failure sites hold: recognizer onFailure, failed restart, route unsupported (legacy / path change)",
                  call.contains("onFailure = { [weak self] message in self?.standbyHold(.failed, message) }") && call.contains("standbyHold(StandbyRecognizer.unavailableReason() != nil ? .unavailable : .failed, message)")
                    && call.contains("if standby.isEnabled || standbyHeld { standbyHold(.unavailable,") && call.contains("standbyHold(.unavailable, \"Standby Mode stopped: the call's audio path changed"))
    failed += chk("no failure path calls record(): resumeListening is honoured only for a user-initiated off", call.components(separatedBy: "resumeListening: true").count == 2 && call.contains("guard resumeListening, reason == .user,"))
    failed += chk("a held standby keeps the input gated: unmute and new engines respect it", call.contains("if !standbyHeld { engineAudio?.setInputBlocked(false); captureEngine?.setInputBlocked(false) }") && call.contains("if inputBlocked || standbyHeld { engine.setInputBlocked(true) }"))
    failed += chk("record() is a no-op while held; resume releases the hold BEFORE reopening; standby on retries",
                  call.contains("if standbyHeld { return }") && call.contains("if standbyHeld, active { standbyReleaseHold() }") && call.contains("// Retry (or start-up) succeeded"))
    failed += chk("a rejected cue is a structured log (`standby_cue_failed`), no text", call.contains("standby_cue_failed cue="))
  }

  // MARK: privacy
  do {
    var s = Sim(); s.enable(0)
    s.say("pineapple submarine", at: 9)
    s.say("pineapple submarine hey freddy secret plans", at: 10)
    let during = storedTexts(s.c)
    failed += chk("while awake the controller holds only the words AFTER the wake phrase, never the pre-wake words", !during.contains { hasMarker($0) } && during.contains("secret plans"), "\(during)")
    s.end(11.4); s.final("pineapple submarine hey freddy secret plans", at: 11.7)
    let after = storedTexts(s.c)
    failed += chk("after the command is emitted nothing of it is retained (only the fixed-vocabulary reason string)", after.allSatisfy { ["command", "waiting", ""].contains($0) } && !after.contains { hasMarker($0) || $0.contains("secret") }, "\(after)")
    failed += chk("no pre-wake words anywhere in the controller's events, effects log or dump", !String(reflecting: s.c).contains("pineapple") && !String(describing: s.events).contains("pineapple") && !String(describing: s.log).contains("pineapple"))
    var f = Sim(); f.enable(0); f.say("pineapple submarine hey freddy x", at: 10); f.run(10.5, f.c.mute(now: 10.5))
    failed += chk("a dropped command (mute) leaves no text behind", storedTexts(f.c).allSatisfy { $0 == "muted" || $0.isEmpty })
  }

  // MARK: cues
  do {
    let wake = ChimeSynth.wakeSamples(), standby = ChimeSynth.standbySamples()
    let sent = ChimeSynth.samples(), start = ChimeSynth.startCueSamples()
    func peak(_ x: [Float]) -> Float { x.map { abs($0) }.max() ?? 0 }
    failed += chk("wake cue: ~0.12 s, peak <= 0.08, starts and ends at zero",
                  abs(Double(wake.count) / ChimeSynth.sampleRate - 0.12) < 0.002 && peak(wake) <= 0.0801 && peak(wake) > 0.07 && wake.first == 0 && abs(wake.last ?? 1) < 0.002)
    failed += chk("standby cue: ~0.12 s, peak <= 0.07, starts and ends at zero",
                  abs(Double(standby.count) / ChimeSynth.sampleRate - 0.12) < 0.002 && peak(standby) <= 0.0701 && peak(standby) > 0.06 && standby.first == 0 && abs(standby.last ?? 1) < 0.002)
    failed += chk("wake and standby are distinct from each other, the sent chime and the start cue", wake != standby && wake != sent && wake != start && standby != sent && standby != start)
    // Rising vs falling: the zero-crossing rate of the second half is higher for the rising cue.
    func crossings(_ x: ArraySlice<Float>) -> Int { zip(x, x.dropFirst()).filter { ($0 < 0) != ($1 < 0) }.count }
    let half = wake.count / 2
    let again = ChimeSynth.repeatSamples()
    func pk(_ x: [Float]) -> Float { x.map { abs($0) }.max() ?? 0 }
    failed += chk("repeat cue: ~0.12 s, peak <= 0.07, zero at both ends, distinct from every other cue",
                  abs(Double(again.count) / ChimeSynth.sampleRate - 0.12) < 0.002 && pk(again) <= 0.0701 && pk(again) > 0.05 && again.first == 0 && abs(again.last ?? 1) < 0.002 && again != wake && again != standby && again != sent && again != start)
    failed += chk("wake rises, standby falls", crossings(wake[half...]) > crossings(wake[..<half]) && crossings(standby[half...]) < crossings(standby[..<half]))
  }


  failed += writeOutboundFixture()
  return failed
}

/// The exact native events per scenario, for the TS end-to-end test that replays them and captures the real outbound payload.
private func writeOutboundFixture() -> Int {
  let dir = URL(fileURLWithPath: FileManager.default.currentDirectoryPath).appendingPathComponent("scripts/tests/ios-call-endpointer/fixtures", isDirectory: true)
  try? FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
  func dict(_ e: StandbyNativeEvent) -> [String: Any] {
    var d: [String: Any] = ["type": e.type]
    if let v = e.state { d["state"] = v }
    if let v = e.reason { d["reason"] = v }
    if let v = e.text { d["text"] = v }
    if let v = e.error { d["error"] = v }
    if let v = e.held { d["held"] = v }
    return d
  }
  let scenarios = scenarioLog.map { ["name": $0.name, "about": $0.about, "events": $0.events.map(dict)] as [String: Any] }
  let doc: [String: Any] = [
    "generatedBy": "scripts/tests/ios-call-endpointer/StandbyTests.swift",
    "contract": "Native call events produced by Standby Mode (type + fields exactly as emitted on `callEvent`). `standby-command.text` is the only recognizer text that ever leaves the native layer; there is no `recording` event and no audio file in Standby Mode.",
    "preWakeMarkerWords": markers,
    "invariants": ["noRecordingEvents": true, "preWakeMarkerWordsNeverInAnyEventText": true],
    "scenarios": scenarios,
  ]
  guard let data = try? JSONSerialization.data(withJSONObject: doc, options: [.prettyPrinted, .sortedKeys]) else { return chk("outbound fixture serializes", false) }
  try? data.write(to: dir.appendingPathComponent("standby-outbound.json"))
  let allText = scenarioLog.flatMap { $0.events }.compactMap { $0.text }
  return chk("fixture written: standby-outbound.json (\(scenarioLog.count) scenarios, \(allText.count) commands, none with a pre-wake word)", !scenarioLog.isEmpty && !allText.contains { hasMarker($0) })
}
