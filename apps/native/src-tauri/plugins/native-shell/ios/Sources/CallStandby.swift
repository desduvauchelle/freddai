import Foundation

// Standby Mode: pure logic (Foundation only, so `scripts/tests/ios-call-endpointer` compiles and replays it on macOS).
//
// While a call is in standby NO AUDIO leaves the phone, ever. An on-device recognizer listens for "Hey Freddy"; on the wake phrase the SAME recognizer session
// keeps running, and the command is the recognizer's TEXT after the wake phrase (text order, never timestamps), sent as one `standby-command` event.
// Nothing said before the wake phrase can be in that text by construction. When the text cannot be trusted the controller fails closed: a "say it again" cue and
// a fresh capture whose whole transcript is the command.
//
// PRIVACY: the controller keeps only the words AFTER the wake phrase (the command itself, cleared the moment it is emitted or dropped). Wake-listening text is
// evaluated and dropped. Command text is placed ONLY in the `standby-command` event; it is never logged.

/// One recognized word. Times are seconds on the controller's monotonic clock (the recognizer adds its session start), nil when the recognizer gave none.
struct StandbyWord: Equatable {
  let text: String
  let start: Double?
  let end: Double?
}

struct StandbyWakeMatch: Equatable {
  /// When the "hey" of the wake phrase began (controller clock), nil without timestamps.
  let phraseStart: Double?
  /// When the name ended, nil without timestamps.
  let phraseEnd: Double?
  /// Tokens recognized after the name, i.e. the command is already being spoken.
  let trailingWords: Int
  /// The text after the wake phrase, in text order (empty when nothing follows).
  let commandText: String
}

enum StandbyWakeMatcher {
  /// The "hey" family. The name must follow IMMEDIATELY: a bare "Freddy" in a sentence never wakes.
  static let prefixes: Set<String> = ["hey", "hi", "hay", "okay", "ok"]
  /// With timestamps, the prefix must start an utterance: first word of the (unconsumed) text, or after at least this much silence.
  static let utteranceGapSeconds = 0.25
  static let names: Set<String> = ["freddy", "freddie", "freddi", "fredy", "fredi"]
  /// Two-token spelling of the name: "fred e".
  static let nameSecondHalves: Set<String> = ["e", "ee"]

  /// Tokens with their ranges in `text`: lower-case, diacritics folded, apostrophes dropped (joining the letters around them), anything else is a separator.
  static func scan(_ text: String) -> [(norm: String, range: Range<String.Index>)] {
    var out: [(norm: String, range: Range<String.Index>)] = []
    var current = ""
    var first: String.Index?
    var last: String.Index?
    func flush() {
      if let f = first, let l = last, !current.isEmpty { out.append((current.lowercased(), f..<l)) }
      current = ""; first = nil; last = nil
    }
    var i = text.startIndex
    while i < text.endIndex {
      let next = text.index(after: i)
      let ch = text[i]
      if ch == "'" || ch == "\u{2019}" { i = next; continue }
      let folded = String(ch).folding(options: [.diacriticInsensitive], locale: nil)
      if !folded.isEmpty && folded.unicodeScalars.allSatisfy({ CharacterSet.alphanumerics.contains($0) }) {
        if first == nil { first = i }
        current += folded; last = next
      } else { flush() }
      i = next
    }
    flush()
    return out
  }

  static func tokens(_ text: String) -> [String] { scan(text).map { $0.norm } }

  /// Trims whitespace and leading punctuation off a command string.
  static func clean(_ text: String) -> String {
    var s = Substring(text)
    let junk = CharacterSet.whitespacesAndNewlines.union(CharacterSet(charactersIn: ",.;:!?-\u{2013}\u{2014}\"\u{201C}\u{201D}"))
    while let f = s.unicodeScalars.first, junk.contains(f) { s = s.dropFirst() }
    while let l = s.unicodeScalars.last, CharacterSet.whitespacesAndNewlines.contains(l) { s = s.dropLast() }
    return String(s)
  }

  private struct Token { let text: String; let start: Double?; let end: Double?; let wordIndex: Int?; let range: Range<String.Index>? }

  /// `after`: only a wake phrase whose "hey" starts at or after this time counts (older text of the same recognizer task cannot re-trigger).
  /// It filters only words that carry timestamps. When `words` are given the command text is the words after the phrase; otherwise the transcript after it.
  static func matchAll(transcript: String, words: [StandbyWord]? = nil, after: Double? = nil) -> [StandbyWakeMatch] {
    var tokens: [Token] = []
    let useWords = (words?.isEmpty == false)
    if useWords, let words = words {
      for (wi, word) in words.enumerated() { for t in scan(word.text) { tokens.append(Token(text: t.norm, start: word.start, end: word.end, wordIndex: wi, range: nil)) } }
    } else {
      tokens = scan(transcript).map { Token(text: $0.norm, start: nil, end: nil, wordIndex: nil, range: $0.range) }
    }
    guard !tokens.isEmpty else { return [] }
    func allowed(_ token: Token) -> Bool {
      guard let after = after, let start = token.start else { return true }
      return start >= after
    }
    func startsUtterance(_ i: Int) -> Bool {
      guard i > 0, let start = tokens[i].start else { return true }
      let prev = tokens[i - 1]
      guard let prevEnd = prev.end else { return true }
      if let after = after, let ps = prev.start, ps < after { return true }
      return start - prevEnd >= utteranceGapSeconds
    }
    func result(from i: Int, lastIndex e: Int) -> StandbyWakeMatch {
      let command: String
      if useWords, let words = words, let wi = tokens[e].wordIndex {
        command = clean(words[(wi + 1)...].map { $0.text }.joined(separator: " "))
      } else if let r = tokens[e].range {
        command = clean(String(transcript[r.upperBound...]))
      } else { command = "" }
      return StandbyWakeMatch(phraseStart: tokens[i].start, phraseEnd: tokens[e].end, trailingWords: tokens.count - e - 1, commandText: command)
    }
    /// Index of the last token of a wake phrase starting at token `i`, if one does.
    func phraseEnd(_ i: Int) -> Int? {
      let token = tokens[i]
      // "heyfreddy" run together.
      for prefix in prefixes where prefix.count > 1 {
        for name in names where token.text == prefix + name && allowed(token) && startsUtterance(i) { return i }
      }
      guard prefixes.contains(token.text), allowed(token), startsUtterance(i), i + 1 < tokens.count else { return nil }
      let next = tokens[i + 1]
      if names.contains(next.text) { return i + 1 }
      if next.text == "fred", i + 2 < tokens.count, nameSecondHalves.contains(tokens[i + 2].text) { return i + 2 }
      return nil
    }
    var out: [StandbyWakeMatch] = []
    var i = 0
    while i < tokens.count {
      if let e = phraseEnd(i) { out.append(result(from: i, lastIndex: e)); i = e + 1 } else { i += 1 }
    }
    return out
  }

  /// The first wake phrase in the text (nil when none).
  static func match(transcript: String, words: [StandbyWord]? = nil, after: Double? = nil) -> StandbyWakeMatch? {
    matchAll(transcript: transcript, words: words, after: after).first
  }
}

enum StandbySuspendReason: String, CaseIterable {
  /// Highest priority first: the reason reported while several apply.
  case muted, interrupted, paused
}

enum StandbyState: Equatable {
  case off
  case waiting
  /// Wake heard, the command is being awaited; no speech of the command heard yet.
  case awake(since: Double)
  /// The command is being spoken.
  case capturing
  /// The command ended: the recognizer was told to finish, waiting for its final text.
  case finalizing(since: Double)
  case suspended(StandbySuspendReason)
}

enum StandbyReturnReason: String {
  /// The command text was emitted.
  case command
  /// No speech within the wake window.
  case timeout
  /// The wake window ended without a command (the say-it-again retry failed, a reply started, the call path changed): never silent, so the UI can show "Didn't catch that".
  case notCaught = "not_caught"
}

enum StandbyOffReason: String {
  case user, hangup, unavailable, failed
}

/// A native call event the controller produces (the owner turns each into a `CompanionCallEvent`). Only `standby` and `standby-command` exist here:
/// there is no `recording` event and no audio file in Standby Mode.
struct StandbyNativeEvent: Equatable {
  var type: String
  var state: String? = nil
  var reason: String? = nil
  /// Only on a held failure: the human message, and `held` (the mic stays closed until the user acts).
  var error: String? = nil
  var held: Bool? = nil
  /// Only on `standby-command`: the command text. The one place recognizer text may ever be emitted.
  var text: String? = nil
}

enum StandbyEffect: Equatable {
  case playWakeChime
  case playStandbyChime
  /// The "say it again" cue.
  case playRepeatCue
  /// Start metering the microphone for the command endpointer (no file). `speechStarted`: words after the phrase were already recognized (open the endpointer now).
  case beginCommand(speechStarted: Bool)
  /// The command ended: stop metering, tell the recognizer to finish and wait for its final text.
  case finalizeCommand
  /// The command text goes out in a `standby-command` event (queued in `takeEvents`).
  case emitCommand(String)
  case returnToStandby(StandbyReturnReason)
  case restartRecognizer
  case stopRecognizer
  /// Stop metering and drop the in-memory ring. Standby never writes audio.
  case discardAudio
}

struct StandbyController {
  /// No voiced audio within this long after the wake: back to standby.
  static let awakeTimeoutSeconds = 6.0
  /// Right after the wake phrase the endpointer's silence is not allowed to end the command yet (people pause after "Hey Freddy").
  static let postWakeSilenceGraceSeconds = 1.2
  /// The command ends when its recognized text has not changed for this long (after at least one command word): robust against noise that never goes silent.
  static let textStabilitySeconds = 1.0
  /// Hard cap on a command: finalize with what is anchored this long after the wake.
  static let commandCapSeconds = 12.0
  /// How long to wait for the recognizer's final text after it was told to finish.
  static let finalWaitSeconds = 1.5
  /// Wake matches are ignored while a reply plays and this long after it ends (the speaker tail), and after our own chimes.
  static let replyTailSeconds = 0.8
  static let chimeTailSeconds = 0.4
  static let wakeCueSeconds = 0.14
  static let repeatCueSeconds = 0.12
  /// A wake within this long after returning to standby is ignored.
  static let debounceSeconds = 1.0
  /// Voiced audio counts as the command's onset only when it starts this long after the wake phrase ended (the phrase's own tail does not).
  static let onsetMarginSeconds = 0.15
  /// The endpointer reports a speech start about this long after the real onset (3 meter readings).
  static let endpointerOnsetLagSeconds = 0.12
  /// The on-device recognizer is recycled this often while waiting.
  static let recycleSeconds = 50.0

  private(set) var state = StandbyState.off
  /// Why the last visible transition happened (a fixed vocabulary, never transcript text).
  private(set) var reason: String?

  private var events: [StandbyNativeEvent] = []
  private var suspensions = Set<StandbySuspendReason>()
  private var replyPlaying = false
  private var replyEndedAt = -Double.infinity
  private var chimeGuardUntil = -Double.infinity
  private var returnedAt = -Double.infinity
  private var consumedUntil = -Double.infinity
  private var recognizerStartedAt = 0.0
  private var wakeAt = 0.0
  /// End of the wake phrase on the controller clock (nil: no timestamps, or a fresh retry session).
  private var phraseEnd: Double?
  // The command itself: the words after the wake phrase in the newest partial (cleared when emitted or dropped).
  private var commandText = ""
  private var textChangedAt = 0.0
  /// The newest partial still contained the wake phrase (so `commandText` is anchored in it).
  private var anchorValid = false
  /// Only matches at or after this time count while anchoring (what was consumed before the wake).
  private var anchorAfter = -Double.infinity
  /// After a fail-closed retry the session started AFTER the wake: its whole transcript is the command.
  private var freshSession = false
  /// Which wake-phrase occurrence in the text this command is anchored to (0 = the first). Re-anchoring never moves to an EARLIER one.
  private var pinnedOccurrence = 0

  var isEnabled: Bool { state != .off }
  /// A command is being awaited, spoken or finalized.
  var isCommandActive: Bool {
    switch state { case .awake, .capturing, .finalizing: return true; default: return false }
  }
  /// The microphone is held open and metering is off: waiting, or suspended.
  var holdsMicWithoutRecording: Bool { isEnabled && !isCommandActive }
  /// What the web layer is told: `off` / `waiting` / `awake` / `suspended`.
  var eventState: String { Self.eventName(state) }

  private static func eventName(_ s: StandbyState) -> String {
    switch s {
    case .off: return "off"
    case .waiting: return "waiting"
    case .awake, .capturing, .finalizing: return "awake"
    case .suspended: return "suspended"
    }
  }

  private mutating func set(_ new: StandbyState, _ newReason: String?, error: String? = nil, held: Bool? = nil) {
    let changed = Self.eventName(state) != Self.eventName(new) || reason != newReason
    state = new; reason = newReason
    if changed { events.append(StandbyNativeEvent(type: "standby", state: Self.eventName(new), reason: newReason, error: error, held: held)) }
  }

  /// The native events produced since the last call, in order.
  mutating func takeEvents() -> [StandbyNativeEvent] { defer { events = [] }; return events }

  private var topSuspension: StandbySuspendReason? { StandbySuspendReason.allCases.first { suspensions.contains($0) } }

  private mutating func clearCommand() { commandText = ""; anchorValid = false; freshSession = false; phraseEnd = nil }

  // MARK: lifecycle

  mutating func enable(now: Double) -> [StandbyEffect] {
    guard state == .off else { return [] }
    suspensions = []; replyPlaying = false; replyEndedAt = -.infinity; chimeGuardUntil = -.infinity; returnedAt = -.infinity
    consumedUntil = now; recognizerStartedAt = now
    clearCommand()
    set(.waiting, nil)
    return [.restartRecognizer]
  }

  /// `held`: a failure, not a choice: the owner keeps the microphone CLOSED (no recording) until the user acts. `error` is the human message.
  mutating func disable(now: Double, reason why: StandbyOffReason = .user, error: String? = nil, held: Bool = false) -> [StandbyEffect] {
    guard state != .off else { return [] }
    suspensions = []; replyPlaying = false
    clearCommand()
    set(.off, why.rawValue, error: error, held: held ? true : nil)
    return [.stopRecognizer, .discardAudio]
  }

  /// A held failure while standby was not (yet) enabled (start-up, a failed enable): reports `off` + `held` without any state change.
  mutating func reportHeld(reason why: StandbyOffReason, error: String) {
    clearCommand()
    reason = why.rawValue
    events.append(StandbyNativeEvent(type: "standby", state: "off", reason: why.rawValue, error: error, held: true))
  }

  mutating func hangup(now: Double) -> [StandbyEffect] { disable(now: now, reason: .hangup) }

  // MARK: recognizer

  /// One recognizer result. While waiting the text is evaluated and dropped; once awake only the words after the wake phrase are kept.
  mutating func partial(text: String, words: [StandbyWord]? = nil, now: Double, canCapture: Bool = true) -> [StandbyEffect] {
    switch state {
    case .awake, .capturing, .finalizing:
      track(text: text, words: words, now: now)
      return []
    case .waiting:
      break
    default:
      return []
    }
    // The newest phrase is the real wake (an earlier one would have woken earlier, unless it was ignored): pin to that occurrence.
    let all = StandbyWakeMatcher.matchAll(transcript: text, words: words, after: consumedUntil)
    guard let match = all.last else { return [] }
    let hasTimes = match.phraseStart != nil
    let guarded = replyPlaying || now < replyEndedAt + Self.replyTailSeconds || now < chimeGuardUntil || now - returnedAt < Self.debounceSeconds || !canCapture
    if guarded {
      // The phrase is consumed. Timed words let later partials of the same task skip it; untimed ones need a fresh recognizer session.
      consumedUntil = now
      if hasTimes { return [] }
      recognizerStartedAt = now
      return [.restartRecognizer]
    }
    wakeAt = now; anchorAfter = consumedUntil; consumedUntil = now; phraseEnd = match.phraseEnd
    chimeGuardUntil = max(chimeGuardUntil, now + Self.wakeCueSeconds + Self.chimeTailSeconds)
    freshSession = false; anchorValid = true; pinnedOccurrence = all.count - 1
    commandText = match.commandText; textChangedAt = now
    let underway = match.trailingWords > 0
    set(underway ? .capturing : .awake(since: now), nil)
    // The recognizer session keeps running: the words after the phrase land in the same transcript.
    return [.beginCommand(speechStarted: underway), .playWakeChime]
  }

  /// The pinned wake-phrase occurrence in `text`, nil when the text no longer has that many (never falls back to an earlier occurrence).
  private func pinnedMatch(_ text: String, _ words: [StandbyWord]?) -> StandbyWakeMatch? {
    let all = StandbyWakeMatcher.matchAll(transcript: text, words: words, after: anchorAfter)
    return all.count > pinnedOccurrence ? all[pinnedOccurrence] : nil
  }

  /// Re-anchors the command in the newest text (partials revise).
  private mutating func track(text: String, words: [StandbyWord]?, now: Double) {
    let newText: String
    if freshSession { newText = StandbyWakeMatcher.clean(text); anchorValid = true }
    else if let m = pinnedMatch(text, words) { newText = m.commandText; anchorValid = true }
    else { anchorValid = false; return }   // keep the last good command text, but it is no longer anchored
    if newText != commandText { commandText = newText; textChangedAt = now }
  }

  /// The recognizer's FINAL text after `finalizeCommand` (nil: it errored).
  mutating func finalResult(text: String?, words: [StandbyWord]? = nil, now: Double) -> [StandbyEffect] {
    guard case .finalizing = state else { return [] }
    var command: String?
    if let text = text {
      if freshSession { command = StandbyWakeMatcher.clean(text) }
      else if let m = pinnedMatch(text, words) { command = m.commandText }
    }
    guard let c = command, !c.isEmpty else { return failClosed(now: now) }
    return deliver(c, now: now)
  }

  /// The recognizer failed or ended under an open command: the text cannot be trusted.
  mutating func commandFailed(now: Double) -> [StandbyEffect] {
    guard isCommandActive else { return [] }
    return failClosed(now: now)
  }

  /// The call cannot take the command (not listening, path lost): drop it without a cue.
  mutating func abortCommand(now: Double) -> [StandbyEffect] {
    guard isCommandActive else { return [] }
    return toStandby(now: now, reason: .notCaught, chime: true)
  }

  private mutating func deliver(_ command: String, now: Double) -> [StandbyEffect] {
    events.append(StandbyNativeEvent(type: "standby-command", text: command))
    return [.emitCommand(command)] + toStandby(now: now, reason: .command, chime: true)
  }

  /// Fail closed: say-it-again cue, a fresh recognizer session (it starts after the wake, so all of its text is the command), normal 6 s window.
  /// A second failure in the fresh session gives up LOUDLY (`not_caught`).
  private mutating func failClosed(now: Double) -> [StandbyEffect] {
    if freshSession { return toStandby(now: now, reason: .notCaught, chime: true) }
    freshSession = true; commandText = ""; anchorValid = false; phraseEnd = nil; textChangedAt = now
    wakeAt = now; consumedUntil = now; recognizerStartedAt = now
    chimeGuardUntil = max(chimeGuardUntil, now + Self.repeatCueSeconds + Self.chimeTailSeconds)
    set(.awake(since: now), "repeat")
    return [.restartRecognizer, .playRepeatCue, .beginCommand(speechStarted: false)]
  }

  // MARK: command

  /// The command endpointer heard voiced audio.
  /// Returns false when the audio began inside the wake phrase's own tail (not a command): the owner resets its endpointer and keeps waiting.
  @discardableResult
  mutating func voiceStarted(now: Double) -> Bool {
    guard case .awake = state else { return true }
    if let end = phraseEnd, now - Self.endpointerOnsetLagSeconds < end + Self.onsetMarginSeconds { return false }
    set(.capturing, nil)
    return true
  }

  /// The energy endpointer reports end of turn. `.finalizeCommand` means: accept it. Silence right after the wake phrase is not accepted yet.
  mutating func endOfTurn(now: Double, limit: Bool = false) -> [StandbyEffect] {
    guard state == .capturing else { return [] }
    if !limit && now - wakeAt < Self.postWakeSilenceGraceSeconds { return [] }
    return finalize(now: now)
  }

  private mutating func finalize(now: Double) -> [StandbyEffect] {
    set(.finalizing(since: now), nil)
    return [.finalizeCommand]
  }

  private mutating func toStandby(now: Double, reason why: StandbyReturnReason, chime: Bool) -> [StandbyEffect] {
    clearCommand()
    set(.waiting, why.rawValue)
    returnedAt = now; consumedUntil = now; recognizerStartedAt = now
    var out: [StandbyEffect] = [.returnToStandby(why), .discardAudio]
    if chime { chimeGuardUntil = max(chimeGuardUntil, now + Self.wakeCueSeconds + Self.chimeTailSeconds); out.append(.playStandbyChime) }
    out.append(.restartRecognizer)
    return out
  }

  // MARK: clock

  mutating func tick(now: Double) -> [StandbyEffect] {
    switch state {
    case .waiting:
      guard now - recognizerStartedAt >= Self.recycleSeconds else { return [] }
      recognizerStartedAt = now
      return [.restartRecognizer]
    case .awake(let since):
      // Words already arrived (the person spoke): the text endpoints apply. Otherwise the 6 s no-speech window.
      if !commandText.isEmpty {
        if now - textChangedAt >= Self.textStabilitySeconds || now - wakeAt >= Self.commandCapSeconds { return finalize(now: now) }
        return []
      }
      return now - since >= Self.awakeTimeoutSeconds ? toStandby(now: now, reason: .timeout, chime: true) : []
    case .capturing:
      if (!commandText.isEmpty && now - textChangedAt >= Self.textStabilitySeconds) || now - wakeAt >= Self.commandCapSeconds { return finalize(now: now) }
      return []
    case .finalizing(let since):
      guard now - since >= Self.finalWaitSeconds else { return [] }
      // No final text in time: the newest partial counts only while it still contains the anchored wake phrase.
      if anchorValid && !commandText.isEmpty { return deliver(commandText, now: now) }
      return failClosed(now: now)
    default:
      return []
    }
  }

  // MARK: playback

  mutating func replyStarted(now: Double) -> [StandbyEffect] {
    replyPlaying = true
    // A reply starting during the wake window ends it (no audio files exist to hold a command back): loudly (`not_caught`), never a silent vanish.
    if isCommandActive { return toStandby(now: now, reason: .notCaught, chime: true) }
    return []
  }

  mutating func replyEnded(now: Double) -> [StandbyEffect] {
    guard replyPlaying else { return [] }
    replyPlaying = false; replyEndedAt = now
    consumedUntil = max(consumedUntil, now + Self.replyTailSeconds)
    // Whatever the recognizer heard of the reply stays out of the next session.
    guard state == .waiting else { return [] }
    recognizerStartedAt = now
    return [.restartRecognizer]
  }

  /// A sound of our own (sent chime, start cue) of `duration` seconds is playing now.
  mutating func noteSelfSound(now: Double, duration: Double) {
    chimeGuardUntil = max(chimeGuardUntil, now + duration + Self.chimeTailSeconds)
  }

  // MARK: suspension

  mutating func mute(now: Double) -> [StandbyEffect] { suspend(.muted, now: now) }
  mutating func unmute(now: Double) -> [StandbyEffect] { resume(.muted, now: now) }
  mutating func interruptionBegan(now: Double) -> [StandbyEffect] { suspend(.interrupted, now: now) }
  mutating func interruptionEnded(now: Double) -> [StandbyEffect] { resume(.interrupted, now: now) }
  mutating func pause(now: Double) -> [StandbyEffect] { suspend(.paused, now: now) }
  mutating func resume(now: Double) -> [StandbyEffect] { resume(.paused, now: now) }

  private mutating func suspend(_ why: StandbySuspendReason, now: Double) -> [StandbyEffect] {
    guard state != .off else { return [] }
    suspensions.insert(why)
    guard let top = topSuspension else { return [] }
    if case .suspended = state { set(.suspended(top), top.rawValue); return [] }
    clearCommand()
    set(.suspended(top), top.rawValue)
    return [.stopRecognizer, .discardAudio]
  }

  private mutating func resume(_ why: StandbySuspendReason, now: Double) -> [StandbyEffect] {
    suspensions.remove(why)
    guard case .suspended = state else { return [] }
    if let top = topSuspension { set(.suspended(top), top.rawValue); return [] }
    consumedUntil = now; recognizerStartedAt = now
    set(.waiting, nil)
    return [.restartRecognizer]
  }
}
