import Foundation

/// The call's "your message was sent" chime, generated in code (no asset). Pure value logic (Foundation only) so it compiles and is measured on macOS
/// by `scripts/tests/ios-call-endpointer`.
///
/// Soft two-note blip, about 160 ms: D5 then F#5 (a rising major third, the same notes as the desktop acknowledgement cue), each with a raised-cosine attack,
/// a bell-like decay and a raised-cosine release, so it starts and ends at exactly zero (no click). Its peak sits about 20 dB below full scale, which puts its loudness
/// roughly 12-15 dB under the normalised reply speech (-16 LUFS); `scripts/tests/ios-call-endpointer/chime-measure.sh` measures it.
enum ChimeSynth {
  static let sampleRate = 24000.0
  static let durationSeconds = 0.16
  /// Linear peak of the generated samples (-20.4 dBFS; about -29.6 LUFS over the sound itself).
  static let peak: Float = 0.095
  static let attackSeconds = 0.012
  static let releaseSeconds = 0.07
  /// How long the endpointer / barge-in detector must disregard the mic: the chime itself, one meter tick of start latency, and the room/route tail.
  static let tailSeconds = 0.08
  static let meterTickSeconds = 0.04
  static var guardSeconds: Double { durationSeconds + meterTickSeconds + tailSeconds }

  private static let notes: [(freq: Double, start: Double, length: Double, gain: Double)] = [
    (587.33, 0.0, 0.10, 1.0),
    (739.99, 0.05, 0.11, 0.9),
  ]

  /// The "call started, I am listening" cue: one soft rising two-note blip (A5 then D6, a perfect fourth), shorter and quieter than the sent chime
  /// (peak about -26 dBFS) so it reads as a gentle "ready" rather than a notification. Same envelope shape, so it starts and ends at exactly zero.
  static let startCueDurationSeconds = 0.14
  static let startCuePeak: Float = 0.05
  static var startCueGuardSeconds: Double { startCueDurationSeconds + meterTickSeconds + tailSeconds }
  private static let startCueNotes: [(freq: Double, start: Double, length: Double, gain: Double)] = [
    (880.0, 0.0, 0.09, 1.0),
    (1174.66, 0.04, 0.10, 0.85),
  ]

  /// Standby Mode cues. "Wake" (heard "Hey Freddy", listening for one command): soft rising E5 then B5. "Standby" (back to waiting): soft falling B5 then E5.
  /// Both are shorter and quieter than the sent chime and distinct from it and from the call-start cue; played on the engine's chime node so the echo canceller removes them from the mic.
  static let wakeDurationSeconds = 0.12
  static let wakePeak: Float = 0.08
  static let standbyDurationSeconds = 0.12
  static let standbyPeak: Float = 0.07
  private static let wakeNotes: [(freq: Double, start: Double, length: Double, gain: Double)] = [
    (659.25, 0.0, 0.08, 1.0),
    (987.77, 0.04, 0.08, 0.85),
  ]
  private static let standbyNotes: [(freq: Double, start: Double, length: Double, gain: Double)] = [
    (987.77, 0.0, 0.08, 1.0),
    (659.25, 0.04, 0.08, 0.85),
  ]
  /// "Say it again" (the command could not be cut exactly, so nothing of it was kept): two quick soft G5 ticks, distinct from the wake, standby, sent and start cues.
  static let repeatDurationSeconds = 0.12
  static let repeatPeak: Float = 0.06
  private static let repeatNotes: [(freq: Double, start: Double, length: Double, gain: Double)] = [
    (783.99, 0.0, 0.045, 1.0),
    (783.99, 0.065, 0.055, 0.9),
  ]
  static func repeatSamples(rate: Double = sampleRate) -> [Float] {
    render(notes: repeatNotes, duration: repeatDurationSeconds, peak: repeatPeak, rate: rate)
  }
  enum StandbyCue { case wake, standby, again }
  static func wakeSamples(rate: Double = sampleRate) -> [Float] {
    render(notes: wakeNotes, duration: wakeDurationSeconds, peak: wakePeak, rate: rate)
  }
  static func standbySamples(rate: Double = sampleRate) -> [Float] {
    render(notes: standbyNotes, duration: standbyDurationSeconds, peak: standbyPeak, rate: rate)
  }

  /// Mono Float samples at `rate`, peak-normalised to `peak`.
  static func samples(rate: Double = sampleRate) -> [Float] {
    render(notes: notes, duration: durationSeconds, peak: peak, rate: rate)
  }
  static func startCueSamples(rate: Double = sampleRate) -> [Float] {
    render(notes: startCueNotes, duration: startCueDurationSeconds, peak: startCuePeak, rate: rate)
  }

  private static func render(notes: [(freq: Double, start: Double, length: Double, gain: Double)], duration: Double, peak: Float, rate: Double) -> [Float] {
    let count = Int((duration * rate).rounded())
    var out = [Double](repeating: 0, count: count)
    for note in notes {
      let first = Int((note.start * rate).rounded()), length = Int((note.length * rate).rounded())
      for i in 0..<length where first + i < count {
        let t = Double(i) / rate
        let attack = 0.5 - 0.5 * cos(Double.pi * min(1, t / attackSeconds))
        let release = 0.5 - 0.5 * cos(Double.pi * min(1, (note.length - t) / releaseSeconds))
        out[first + i] += sin(2 * Double.pi * note.freq * t) * attack * release * exp(-t / 0.06) * note.gain
      }
    }
    let top = out.map { abs($0) }.max() ?? 1
    let scale = top > 0 ? Double(peak) / top : 0
    return out.map { Float($0 * scale) }
  }

  /// RIFF/WAVE, 16-bit mono PCM (for the legacy `AVAudioPlayer(data:)` path and for the measuring CLI).
  static func wav(rate: Double = sampleRate) -> Data { wav(samples: samples(rate: rate), rate: rate) }
  static func startCueWav(rate: Double = sampleRate) -> Data { wav(samples: startCueSamples(rate: rate), rate: rate) }

  private static func wav(samples: [Float], rate: Double) -> Data {
    let pcm = samples.map { Int16(max(-1, min(1, $0)) * 32767) }
    var data = Data()
    func u32(_ v: UInt32) { var x = v.littleEndian; withUnsafeBytes(of: &x) { data.append(contentsOf: $0) } }
    func u16(_ v: UInt16) { var x = v.littleEndian; withUnsafeBytes(of: &x) { data.append(contentsOf: $0) } }
    data.append(contentsOf: Array("RIFF".utf8)); u32(UInt32(36 + pcm.count * 2)); data.append(contentsOf: Array("WAVE".utf8))
    data.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(1); u32(UInt32(rate)); u32(UInt32(rate) * 2); u16(2); u16(16)
    data.append(contentsOf: Array("data".utf8)); u32(UInt32(pcm.count * 2))
    for s in pcm { u16(UInt16(bitPattern: s)) }
    return data
  }
}

/// Whether the call-start cue may play now. Pure so it is unit-tested on macOS. True only for the first successful, actually-recording start of a call
/// generation: never for a stale start, an inactive or interrupted call, a monitor-only path, or a generation that already played it (recovery / resume / reconnect).
enum CallStartCue {
  static func shouldPlay(token: Int, generation: Int, lastPlayed: Int, active: Bool, recording: Bool, interrupted: Bool) -> Bool {
    token == generation && lastPlayed != token && active && recording && !interrupted
  }
}
