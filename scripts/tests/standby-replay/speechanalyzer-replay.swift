// SECOND-BEST engine: macOS SpeechAnalyzer/SpeechTranscriber (on-device). NOT the iPhone's SFSpeechRecognizer path.
// Writes timelines in replay.swift's JSON format so `replay --report-only --timelines timelines-speechanalyzer` scores them.
// usage: speechanalyzer-replay <clipsDir> <outDir> [filter] [jobs]
import Speech
import AVFoundation
import Foundation

struct Seg: Codable { var substring: String; var timestamp: Double; var duration: Double; var confidence: Float }
struct Partial: Codable { var t: Double; var text: String; var isFinal: Bool; var segments: [Seg] }
struct Timeline: Codable { var key: String; var onDevice: Bool; var partials: [Partial]; var error: String?; var wallSeconds: Double }

final class Box: @unchecked Sendable { let l = NSLock(); var fed = 0.0; var parts: [Partial] = []; var finals: [Seg] = []
  func get() -> Double { l.lock(); defer { l.unlock() }; return fed } }

func words(_ a: AttributedString) -> [Seg] {
  var out: [Seg] = []
  for run in a.runs {
    let txt = String(a[run.range].characters).trimmingCharacters(in: .whitespaces)
    guard !txt.isEmpty else { continue }
    if let r = run.audioTimeRange { out.append(Seg(substring: txt, timestamp: r.start.seconds, duration: r.duration.seconds, confidence: 0)) }
    else { out.append(Seg(substring: txt, timestamp: 0, duration: 0, confidence: 0)) }
  }
  return out
}

func runClip(key: String, path: String) async throws -> Timeline {
  let t0 = Date()
  let transcriber = SpeechTranscriber(locale: Locale(identifier: "en-US"), transcriptionOptions: [],
                                      reportingOptions: [.volatileResults], attributeOptions: [.audioTimeRange])
  let analyzer = SpeechAnalyzer(modules: [transcriber])
  let ctx = AnalysisContext(); ctx.contextualStrings[.general] = ["Hey Freddy"]
  try await analyzer.setContext(ctx)
  guard let fmt = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else { throw NSError(domain: "sa", code: 1, userInfo: [NSLocalizedDescriptionKey: "no audio format"]) }
  let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
  let conv = AVAudioConverter(from: file.processingFormat, to: fmt)!
  let (stream, cont) = AsyncStream.makeStream(of: AnalyzerInput.self)
  let box = Box()
  let collector = Task {
    for try await r in transcriber.results {
      let segs = words(r.text)
      box.l.lock()
      if r.isFinal { box.finals += segs }
      let all = box.finals + (r.isFinal ? [] : segs)
      box.parts.append(Partial(t: box.fed, text: all.map { $0.substring }.joined(separator: " "), isFinal: false, segments: all))
      box.l.unlock()
    }
  }
  try await analyzer.start(inputSequence: stream)
  let chunk: AVAudioFrameCount = 1600
  var pos: AVAudioFramePosition = 0, k = 0
  while pos < file.length {
    let n = AVAudioFrameCount(min(Int64(chunk), file.length - pos))
    let inb = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: n)!
    try file.read(into: inb, frameCount: n)
    let outb = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: n + 64)!
    var given = false; var err: NSError?
    conv.convert(to: outb, error: &err) { _, st in if given { st.pointee = .noDataNow; return nil }; given = true; st.pointee = .haveData; return inb }
    if let e = err { throw e }
    let due = t0.addingTimeInterval(Double(k) * 0.1)
    let w = due.timeIntervalSinceNow; if w > 0 { try await Task.sleep(nanoseconds: UInt64(w * 1e9)) }
    box.l.lock(); box.fed = Double(pos + Int64(n)) / 16000; box.l.unlock()
    cont.yield(AnalyzerInput(buffer: outb))
    pos += Int64(n); k += 1
  }
  cont.finish()
  try await analyzer.finalizeAndFinishThroughEndOfInput()
  try await collector.value
  box.l.lock(); defer { box.l.unlock() }
  var parts = box.parts
  if var last = parts.last { last.isFinal = true; last.t = box.fed; parts.append(last) }
  return Timeline(key: key, onDevice: true, partials: parts, error: nil, wallSeconds: Date().timeIntervalSince(t0))
}

@main struct Main {
  static func main() async {
    let a = CommandLine.arguments
    let clips = a[1], out = a[2] + "/timelines-speechanalyzer"
    let filter = a.count > 3 ? a[3] : "", jobs = a.count > 4 ? Int(a[4])! : 4
    try? FileManager.default.createDirectory(atPath: out, withIntermediateDirectories: true)
    let keys = ((try? FileManager.default.contentsOfDirectory(atPath: clips)) ?? []).filter { $0.hasSuffix(".wav") && (filter.isEmpty || $0.contains(filter)) }.map { String($0.dropLast(4)) }.sorted()
    var next = 0, done = 0
    await withTaskGroup(of: Void.self) { g in
      func add() { guard next < keys.count else { return }; let key = keys[next]; next += 1
        g.addTask {
          do {
            let tl = try await runClip(key: key, path: "\(clips)/\(key).wav")
            try JSONEncoder().encode(tl).write(to: URL(fileURLWithPath: "\(out)/\(key).json"))
            FileHandle.standardError.write(Data("ok \(key): \(tl.partials.last?.text ?? "")\n".utf8))
          } catch { FileHandle.standardError.write(Data("ERROR \(key): \(error)\n".utf8)) }
        } }
      for _ in 0..<jobs { add() }
      while await g.next() != nil { done += 1; add() }
    }
    print("done \(done)/\(keys.count)")
  }
}
