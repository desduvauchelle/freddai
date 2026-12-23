// Replays synthetic clips through SFSpeechRecognizer (ON-DEVICE ONLY) and scores a "Hey Freddy" wake matcher.
// usage: replay --clips DIR --truth truth.json --out DIR [--filter s] [--jobs N] [--speed X] [--report-only]
import Foundation
import Speech
import AVFoundation

func die(_ s: String) -> Never { FileHandle.standardError.write(Data(("FATAL: " + s + "\n").utf8)); exit(1) }
func log(_ s: String) { FileHandle.standardError.write(Data((s + "\n").utf8)) }

var clipsDir = "/tmp/standby-replay/clips", truthPath = "/tmp/standby-replay/truth.json", outDir = "/tmp/standby-replay"
var tlName = "", filter = "", jobs = 4, speed = 1.0, reportOnly = false, synthetic = false
do {
    var a = Array(CommandLine.arguments.dropFirst())
    while !a.isEmpty {
        let k = a.removeFirst()
        switch k {
        case "--clips": clipsDir = a.removeFirst()
        case "--truth": truthPath = a.removeFirst()
        case "--out": outDir = a.removeFirst()
        case "--filter": filter = a.removeFirst()
        case "--jobs": jobs = Int(a.removeFirst())!
        case "--speed": speed = Double(a.removeFirst())!
        case "--report-only": reportOnly = true
        case "--synthetic": synthetic = true
        case "--timelines": tlName = a.removeFirst()
        default: die("unknown arg \(k)")
        }
    }
}
let tlDir = outDir + "/" + (!tlName.isEmpty ? tlName : (synthetic ? "timelines-synthetic" : "timelines"))
try? FileManager.default.createDirectory(atPath: tlDir, withIntermediateDirectories: true)

struct Seg: Codable { var substring: String; var timestamp: Double; var duration: Double; var confidence: Float }
struct Partial: Codable { var t: Double; var text: String; var isFinal: Bool; var segments: [Seg] }
struct Timeline: Codable {
    var key: String; var onDevice: Bool; var partials: [Partial]; var error: String?
    var wallSeconds: Double
}

// ---------------- recognition ----------------
func recognize(key: String, path: String) -> Timeline {
    guard let rec = SFSpeechRecognizer(locale: Locale(identifier: "en-US")) else { die("no recognizer for en-US") }
    guard rec.supportsOnDeviceRecognition else { die("en-US supportsOnDeviceRecognition == false; refusing to use server recognition") }
    let q = OperationQueue(); q.maxConcurrentOperationCount = 1
    rec.queue = q
    let req = SFSpeechAudioBufferRecognitionRequest()
    req.requiresOnDeviceRecognition = true
    req.shouldReportPartialResults = true
    req.contextualStrings = ["Hey Freddy"]
    guard let file = try? AVAudioFile(forReading: URL(fileURLWithPath: path)) else { die("cannot open \(path)") }
    let fmt = file.processingFormat
    guard fmt.sampleRate == 16000, fmt.channelCount == 1 else { die("\(path) is not 16 kHz mono") }

    let lock = NSLock()
    var fed = 0.0
    var partials: [Partial] = []
    var errorText: String? = nil
    let done = DispatchSemaphore(value: 0)
    var finished = false
    let t0 = Date()

    let task = rec.recognitionTask(with: req) { result, error in
        lock.lock(); defer { lock.unlock() }
        if let r = result {
            let segs = r.bestTranscription.segments.map {
                Seg(substring: $0.substring, timestamp: $0.timestamp, duration: $0.duration, confidence: $0.confidence)
            }
            partials.append(Partial(t: fed, text: r.bestTranscription.formattedString, isFinal: r.isFinal, segments: segs))
            if r.isFinal && !finished { finished = true; done.signal() }
        }
        if let e = error as NSError? {
            // 1110 = "No speech detected": expected for tones/noise; anything else is loud.
            if !(e.domain == "kAFAssistantErrorDomain" && e.code == 1110) {
                errorText = "\(e.domain) \(e.code) \(e.localizedDescription)"
                log("ERROR [\(key)] \(errorText!)")
            }
            if !finished { finished = true; done.signal() }
        }
    }

    let chunk: AVAudioFrameCount = 1600
    let total = file.length
    var pos: AVAudioFramePosition = 0
    var k = 0
    while pos < total {
        let n = AVAudioFrameCount(min(Int64(chunk), total - pos))
        let buf = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: n)!
        try! file.read(into: buf, frameCount: n)
        let due = t0.addingTimeInterval(Double(k) * 0.1 / speed)
        let wait = due.timeIntervalSinceNow
        if wait > 0 { Thread.sleep(forTimeInterval: wait) }
        lock.lock(); fed = Double(pos + Int64(n)) / 16000.0; lock.unlock()
        req.append(buf)
        pos += Int64(n); k += 1
    }
    req.endAudio()
    if done.wait(timeout: .now() + 30) == .timedOut {
        lock.lock(); errorText = "timeout waiting for final result"; lock.unlock()
        log("ERROR [\(key)] timeout waiting for final result"); task.cancel()
    }
    lock.lock(); defer { lock.unlock() }
    return Timeline(key: key, onDevice: req.requiresOnDeviceRecognition, partials: partials, error: errorText,
                    wallSeconds: Date().timeIntervalSince(t0))
}

// ---------------- own matcher ----------------
let heyFamily: Set<String> = ["hey", "hi", "hay", "a", "okay", "ok"]
let freddyFamily: Set<String> = ["freddy", "freddie", "freddi", "fredy", "fredi"]
func norm(_ s: String) -> String { s.lowercased().filter { $0.isLetter || $0.isNumber } }

struct Match { var heyIdx: Int; var heyTs: Double; var heyDur: Double; var fTs: Double; var fDur: Double }
func matches(in segs: [Seg]) -> [Match] {
    var out: [Match] = []
    // A segment's text may carry a trailing comma etc.; split multiword substrings defensively.
    var toks: [(String, Double, Double)] = []
    for s in segs {
        let parts = s.substring.split(separator: " ").map { norm(String($0)) }.filter { !$0.isEmpty }
        for p in parts { toks.append((p, s.timestamp, s.duration)) }
    }
    if toks.count >= 2 {
        for i in 0..<(toks.count - 1) where heyFamily.contains(toks[i].0) && freddyFamily.contains(toks[i+1].0) {
            out.append(Match(heyIdx: i, heyTs: toks[i].1, heyDur: toks[i].2, fTs: toks[i+1].1, fDur: toks[i+1].2))
        }
    }
    return out
}

struct Detection: Codable { var t: Double; var heyTs: Double; var heyDur: Double; var fTs: Double; var fDur: Double; var text: String }
func ownDetections(_ tl: Timeline) -> [Detection] {
    var out: [Detection] = []
    var fired = 0
    for p in tl.partials {
        let ms = matches(in: p.segments)
        if ms.count > fired {
            for j in fired..<ms.count {
                let m = ms[j]
                out.append(Detection(t: p.t, heyTs: m.heyTs, heyDur: m.heyDur, fTs: m.fTs, fDur: m.fDur, text: p.text))
            }
            fired = ms.count
        }
    }
    return out
}

// ---------------- scoring ----------------
struct Wake { var start: Double; var end: Double; var command: String; var commandStart: Double?; var commandEnd: Double? }
struct TPart { var text: String; var role: String; var start: Double; var end: Double }
struct Truth { var key: String; var clip: String; var variant: String; var kind: String; var snr: Double?; var noise: String?; var duration: Double; var wakes: [Wake]; var parts: [TPart] }
func loadTruth() -> [String: Truth] {
    guard let d = try? Data(contentsOf: URL(fileURLWithPath: truthPath)),
          let j = try? JSONSerialization.jsonObject(with: d) as? [String: Any],
          let c = j["clips"] as? [String: [String: Any]] else { die("cannot read truth \(truthPath); run make-clips.sh first") }
    var out: [String: Truth] = [:]
    for (k, v) in c {
        let ws = (v["wakes"] as! [[String: Any]]).map {
            Wake(start: $0["start"] as! Double, end: $0["end"] as! Double, command: $0["command"] as! String, commandStart: $0["commandStart"] as? Double, commandEnd: $0["commandEnd"] as? Double)
        }
        out[k] = Truth(key: k, clip: v["clip"] as! String, variant: v["variant"] as! String, kind: v["kind"] as! String,
                       snr: v["snr"] as? Double, noise: v["noise"] as? String, duration: v["duration"] as! Double, wakes: ws,
                       parts: (v["parts"] as! [[String: Any]]).map { TPart(text: $0["text"] as! String, role: $0["role"] as! String, start: $0["start"] as! Double, end: $0["end"] as! Double) })
    }
    return out
}

struct Score {
    var expected = 0, detected = 0, falseAccepts = 0, misses = 0
    var latencies: [Double] = []
    var startErr: [Double] = []      // heyTs - truth start
    var endErr: [Double] = []        // (fTs+fDur) - truth wake end
    var tsMissing = 0                // matched wakes whose segment timestamp was 0/absent
    var clipRisk = 0                 // estimated wake end would swallow >=0.1 s of the command
    var cmdRecall: [Double] = []
    var clipped = 0, truncated = 0, timeouts = 0, windowChecked = 0, underway = 0
    var seedErr: [Double] = []         // real cut seed - true wake onset (>=0: nothing before the wake leaks)
    var cutFail: [String: Int] = [:]; var repeats = 0
    var windowLead: [Double] = []     // first command word start - capture window start (>=0 means no clipping)
}
func score(_ tr: Truth, dets: [Detection], finalSegs: [Seg]) -> Score {
    var s = Score(); s.expected = tr.wakes.count
    var used = Set<Int>()
    for (wi, w) in tr.wakes.enumerated() {
        let hi = w.end + 3.5
        var best: Int? = nil
        for (di, d) in dets.enumerated() where !used.contains(di) && d.t >= w.start && d.t <= hi {
            best = di; break
        }
        if let di = best {
            used.insert(di); s.detected += 1
            let d = dets[di]
            s.latencies.append(d.t - w.end)
            if d.fTs <= 0 && d.heyTs <= 0 { s.tsMissing += 1 } else {
                s.startErr.append(d.heyTs - w.start); s.endErr.append(d.fTs + d.fDur - w.end)
                if let cs = w.commandStart, d.fTs + d.fDur > cs + 0.1 { s.clipRisk += 1 }
            }
            // command recall from final transcript, words after the (wi-th) match until next match
            let ms = matches(in: finalSegs)
            if wi < ms.count {
                let startIdx = ms[wi].heyIdx + 2
                let endIdx = wi + 1 < ms.count ? ms[wi+1].heyIdx : finalSegs.count
                if startIdx <= endIdx && startIdx <= finalSegs.count {
                    let got = Set(finalSegs[min(startIdx, finalSegs.count)..<min(endIdx, finalSegs.count)].map { norm($0.substring) })
                    let want = w.command.split(separator: " ").map { norm(String($0)) }.filter { !$0.isEmpty }
                    if !want.isEmpty { s.cmdRecall.append(Double(want.filter { got.contains($0) }.count) / Double(want.count)) }
                }
            }
        } else { s.misses += 1 }
    }
    s.falseAccepts = dets.count - used.count
    return s
}

func scoreReal(_ tr: Truth, events: [AdapterWakeEvent]) -> Score {
    var s = Score(); s.expected = tr.wakes.count
    var used = Set<Int>()
    s.timeouts = events.filter { $0.endReason == "timeout" }.count
    for w in tr.wakes {
        guard let di = events.indices.first(where: { !used.contains($0) && events[$0].t >= w.start && events[$0].t <= w.end + 3.5 }) else { s.misses += 1; continue }
        used.insert(di); s.detected += 1
        let e = events[di]
        s.latencies.append(e.t - w.end)
        if e.speechStarted { s.underway += 1 }
        if let f = e.cutFailure { s.cutFail[f, default: 0] += 1; s.tsMissing += 1 }
        if e.repeatCue { s.repeats += 1 }
        if let f = e.fromWakeStart { s.seedErr.append(f - w.start) }
        guard let cs = w.commandStart, let ce = w.commandEnd else { continue }
        s.windowChecked += 1
        let ws = e.fromWakeStart ?? e.t   // fail-closed: the recording starts live at detection time
        s.windowLead.append(cs - ws)
        if ws > cs && !e.repeatCue { s.clipped += 1 }   // first command word lost without the person being asked to repeat
        if (e.captureEnd ?? .infinity) < ce - 0.1 && e.endReason != "open" || e.endReason == "timeout" { s.truncated += 1 }
    }
    s.falseAccepts = events.count - used.count
    return s
}
func frameRMS(_ path: String) -> [Float] {
    guard let f = try? AVAudioFile(forReading: URL(fileURLWithPath: path)),
          let b = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length)) else { return [] }
    try? f.read(into: b)
    let x = b.floatChannelData![0]; let n = Int(b.frameLength)
    var out: [Float] = []
    var i = 0
    while i + 800 <= n { var e: Float = 0; for j in i..<i+800 { e += x[j]*x[j] }; out.append(sqrt(e / 800)); i += 800 }
    return out
}

// ---------------- synthetic timelines (no speech recognizer) ----------------
// ASSUMED recognizer behaviour, NOT measured: per-word latency U(0.3,1.2) s after the word ends, word error and flicker rates by SNR.
struct SplitMix { var s: UInt64
    mutating func next() -> Double { s &+= 0x9E3779B97F4A7C15; var z = s; z = (z ^ (z >> 30)) &* 0xBF58476D1CE4E5B9; z = (z ^ (z >> 27)) &* 0x94D049BB133111EB; return Double((z ^ (z >> 31)) >> 11) / Double(1 << 53) } }
func synthTimeline(_ tr: Truth) -> Timeline {
    var h: UInt64 = 1469598103934665603
    for b in tr.key.utf8 { h = (h ^ UInt64(b)) &* 1099511628211 }
    var rng = SplitMix(s: h)
    let werCut = tr.snr == nil ? 0.02 : (tr.snr! >= 10 ? 0.05 : (tr.snr! >= 5 ? 0.12 : 0.30))
    let flicker = tr.snr == nil ? 0.15 : 0.30
    let subs: [String: [String]] = ["freddy": ["ready", "fred", "friday", "freddie", "eddie"], "hey": ["a", "hay", "hi", "hate", "they"], "freddie": ["ready", "freddy", "fred"]]
    struct W { var start: Double, end: Double, truth: String, shown: String, firstShown: String, vis: Double, fixAt: Double }
    var ws: [W] = []
    for p in tr.parts where p.role != "tones" {
        let toks = p.text.split(separator: " ").map { String($0).lowercased().filter { $0.isLetter || $0 == "'" } }.filter { !$0.isEmpty }
        let total = Double(toks.map { $0.count + 1 }.reduce(0, +))
        var t = p.start
        for tok in toks {
            let d = (p.end - p.start) * Double(tok.count + 1) / total
            let lat = 0.3 + 0.9 * rng.next()
            var shown = tok
            if rng.next() < werCut { shown = pick(subs[tok] ?? [tok + "s", "the"], &rng) }
            // "hey Fred" is sometimes heard as a Freddy variant
            if tok == "fred", rng.next() < 0.10 { shown = "freddie" }
            var first = shown, vis = t + d + lat, fix = vis
            if rng.next() < flicker, shown == tok { first = pick(subs[tok] ?? [tok], &rng); fix = vis + 0.2 + 0.4 * rng.next() }
            ws.append(W(start: t, end: t + d, truth: tok, shown: shown, firstShown: first, vis: vis, fixAt: fix))
            t += d
        }
    }
    // change points
    var times = Set<Double>()
    for w in ws { times.insert((w.vis * 20).rounded() / 20); if w.fixAt > w.vis { times.insert((w.fixAt * 20).rounded() / 20) } }
    var partials: [Partial] = []
    for t in times.sorted() {
        var segs: [Seg] = []
        for w in ws where w.vis <= t {
            let txt = t >= w.fixAt ? w.shown : w.firstShown
            segs.append(Seg(substring: txt, timestamp: max(0.01, w.start + (rng.next() - 0.5) * 0.1), duration: w.end - w.start, confidence: 0.8))
        }
        partials.append(Partial(t: t, text: segs.map { $0.substring }.joined(separator: " "), isFinal: false, segments: segs))
    }
    if var last = partials.last { last.isFinal = true; last.t = tr.duration; partials.append(last) }
    return Timeline(key: tr.key, onDevice: false, partials: partials, error: nil, wallSeconds: 0)
}
func pick(_ a: [String], _ r: inout SplitMix) -> String { a[min(a.count - 1, Int(r.next() * Double(a.count)))] }

// ---------------- text-order command design (command = tokens after the wake phrase in the transcript) ----------------
func normTokens(_ t: String) -> [String] {
    t.lowercased().replacingOccurrences(of: "'", with: "").replacingOccurrences(of: "\u{2019}", with: "")
        .split(whereSeparator: { !($0.isLetter || $0.isNumber) }).map(String.init)
}
func wer(_ ref: [String], _ hyp: [String]) -> Double {
    if ref.isEmpty { return hyp.isEmpty ? 0 : 1 }
    var d = Array(0...hyp.count)
    for i in 1...ref.count {
        var prev = d[0]; d[0] = i
        for j in 1...max(hyp.count, 1) where j <= hyp.count {
            let tmp = d[j]
            d[j] = min(d[j] + 1, d[j-1] + 1, prev + (ref[i-1] == hyp[j-1] ? 0 : 1))
            prev = tmp
        }
    }
    return Double(d[hyp.count]) / Double(ref.count)
}
struct TextScore { var expected = 0, caught = 0, fa = 0, firstWord = 0, leaks = 0, exact = 0; var wers: [Double] = [] }
func textScore(_ tr: Truth, finalSegs: [Seg]) -> TextScore {
    var s = TextScore(); s.expected = tr.wakes.count
    let found = standbyCommandExtract(finalSegs.map { ($0.substring, $0.timestamp, $0.duration) })
    var used = Set<Int>()
    for w in tr.wakes {
        guard let i = found.indices.first(where: { !used.contains($0) && (found[$0].phraseStart ?? -99) >= w.start - 0.6 && (found[$0].phraseStart ?? -99) <= w.end + 0.6 }) else { continue }
        used.insert(i); s.caught += 1
        let got = found[i].command, ref = normTokens(w.command)
        let e = wer(ref, got); s.wers.append(e); if e == 0 { s.exact += 1 }
        if let f = ref.first, got.prefix(2).contains(f) { s.firstWord += 1 }
        // pre-wake manifest words (everything said before this wake) must not show up in the command: any shared bigram not in the expected command
        let pre = tr.parts.filter { $0.end <= w.start + 0.01 }.flatMap { normTokens($0.text) }
        func bigrams(_ t: [String]) -> Set<String> { Set((0..<max(0, t.count - 1)).map { t[$0] + " " + t[$0+1] }) }
        if !bigrams(got).intersection(bigrams(pre)).subtracting(bigrams(ref)).isEmpty { s.leaks += 1 }
    }
    s.fa = found.count - used.count
    return s
}
func median(_ x: [Double]) -> Double? { x.isEmpty ? nil : x.sorted()[x.count / 2] }
func fmt(_ x: Double?, _ f: String = "%.2f") -> String { x.map { String(format: f, $0) } ?? "-" }

// ---------------- main ----------------
func analysisAndReport(_ truths: [String: Truth]) {
    var rows: [(Truth, Timeline, Score, Score?)] = []
    for key in truths.keys.sorted() {
        guard let d = FileManager.default.contents(atPath: "\(tlDir)/\(key).json"),
              let tl = try? JSONDecoder().decode(Timeline.self, from: d) else { continue }
        let tr = truths[key]!
        let fin = tl.partials.last(where: { $0.isFinal })?.segments ?? tl.partials.last?.segments ?? []
        let own = score(tr, dets: ownDetections(tl), finalSegs: fin)
        var real: Score? = nil
        if standbyAdapterAvailable {
            let ap = tl.partials.map { AdapterPartial(t: $0.t, text: $0.text, isFinal: $0.isFinal, segs: $0.segments.map { ($0.substring, $0.timestamp, $0.duration) }) }
            let ev = standbyAdapterRun(ap, rms50ms: frameRMS("\(clipsDir)/\(key).wav"), duration: tr.duration)
            real = scoreReal(tr, events: ev)
        }
        rows.append((tr, tl, own, real))
    }
    if rows.isEmpty { die("no timelines in \(tlDir)") }
    let errs = rows.filter { $0.1.error != nil }
    print("\nRecognition errors: \(errs.count)\(errs.isEmpty ? "" : " -> " + errs.map { $0.0.key + ": " + $0.1.error! }.joined(separator: "; "))")
    print(synthetic ? "SYNTHETIC timelines (not recognizer output)" : "All runs on-device: \(rows.allSatisfy { $0.1.onDevice })")

    func snrLabel(_ t: Truth) -> String { t.snr.map { "\(Int($0))dB" } ?? "clean" }
    let snrs = ["clean", "10dB", "5dB", "0dB"]
    func cell(_ rs: [(Truth, Timeline, Score, Score?)], real: Bool = false) -> String {
        let ss = rs.compactMap { real ? $0.3 : $0.2 }
        if ss.isEmpty { return "-" }
        let e = ss.map { $0.expected }.reduce(0, +), d = ss.map { $0.detected }.reduce(0, +), fa = ss.map { $0.falseAccepts }.reduce(0, +)
        let lat = median(ss.flatMap { $0.latencies })
        return "\(d)/\(e) fa\(fa)" + (lat.map { String(format: " %.1fs", $0) } ?? "")
    }
    for real in (standbyAdapterAvailable ? [false, true] : [false]) {
        print("\n=== \(real ? "REAL CallStandby.swift (StandbyWakeMatcher/StandbyController)" : "OWN matcher rule"): detected/expected, false-accepts, median latency (partial arrival - truth wake end) ===")
        print("(each cell aggregates all noise kinds at that SNR; clean=1 run, 10dB=pink+babble, 5dB=babble+brown, 0dB=pink+babble)")
        print("clip".padding(toLength: 26, withPad: " ", startingAt: 0) + snrs.map { $0.padding(toLength: 18, withPad: " ", startingAt: 0) }.joined())
        for clip in Set(rows.map { $0.0.clip }).sorted() {
            var line = clip.padding(toLength: 26, withPad: " ", startingAt: 0)
            for s in snrs { line += cell(rows.filter { $0.0.clip == clip && snrLabel($0.0) == s }, real: real).padding(toLength: 18, withPad: " ", startingAt: 0) }
            print(line)
        }
        print("---- by SNR (all clips)")
        for s in snrs {
            let rs = rows.filter { snrLabel($0.0) == s }
            let ss = rs.compactMap { real ? $0.3 : $0.2 }
            let pos = ss.filter { $0.expected > 0 }
            let e = pos.map { $0.expected }.reduce(0, +), d = pos.map { $0.detected }.reduce(0, +)
            let fa = ss.map { $0.falseAccepts }.reduce(0, +)
            let lats = ss.flatMap { $0.latencies }.sorted()
            let p90 = lats.isEmpty ? nil : lats[min(lats.count - 1, Int(Double(lats.count) * 0.9))]
            print("\(s.padding(toLength: 6, withPad: " ", startingAt: 0)) wakes \(d)/\(e) (miss \(e - d))  false accepts \(fa) over \(rs.filter{$0.0.kind=="negative"}.count) neg + \(rs.filter{$0.0.kind=="positive"}.count) pos runs  latency median \(fmt(median(lats)))s p90 \(fmt(p90))s")
        }
        print("---- by noise kind")
        for n in ["pink", "brown", "babble"] {
            let rs = rows.filter { $0.0.noise == n }
            let ss = rs.compactMap { real ? $0.3 : $0.2 }
            let e = ss.map { $0.expected }.reduce(0, +), d = ss.map { $0.detected }.reduce(0, +), fa = ss.map { $0.falseAccepts }.reduce(0, +)
            print("\(n.padding(toLength: 7, withPad: " ", startingAt: 0)) wakes \(d)/\(e)  false accepts \(fa)")
        }
    }
    // false accept detail + segment timestamp analysis (own matcher)
    print("\n---- false accepts / misses detail (own matcher)")
    for r in rows where r.2.falseAccepts > 0 || r.2.misses > 0 {
        print("  \(r.0.key): misses \(r.2.misses) FA \(r.2.falseAccepts)  final: \"\(r.1.partials.last?.text ?? "")\"")
    }
    let all = rows.map { $0.2 }
    let se = all.flatMap { $0.startErr }, ee = all.flatMap { $0.endErr }
    print("\n---- segment timestamps (matched wakes)")
    print("matched wakes with usable timestamps: \(se.count), with ts==0: \(all.map{$0.tsMissing}.reduce(0,+))")
    if !se.isEmpty {
        let ase = se.map { abs($0) }.sorted(), aee = ee.map { abs($0) }.sorted()
        print("wake START error (hey.timestamp - truth): median \(fmt(median(se)))s  |err| p90 \(fmt(ase[min(ase.count-1, Int(Double(ase.count)*0.9))]))s  max \(fmt(ase.last))s  within 0.25s: \(ase.filter{$0<=0.25}.count)/\(ase.count)")
        let early = se.filter { $0 < 0 }
        let sse = se.sorted()
        print("wake START error p95(signed) \(fmt(sse[min(sse.count-1, Int(Double(sse.count)*0.95))]))s min(signed) \(fmt(sse.first))s; timestamp EARLIER than true onset: \(early.count)/\(se.count), by median \(fmt(median(early.map{-$0})))s max \(fmt(early.map{-$0}.max()))s; earlier than 0.2s inward guard: \(se.filter{$0 < -0.2}.count)")
        print("wake END error ((freddy.ts+dur) - truth): median \(fmt(median(ee)))s  |err| p90 \(fmt(aee[min(aee.count-1, Int(Double(aee.count)*0.9))]))s  max \(fmt(aee.last))s")
        print("runs where estimated wake end overlaps command by >0.1s (clipping risk): \(all.map{$0.clipRisk}.reduce(0,+))/\(se.count)")
    }
    let cr = all.flatMap { $0.cmdRecall }
    print("command word recall after wake (final transcript): mean \(fmt(cr.isEmpty ? nil : cr.reduce(0,+)/Double(cr.count))) over \(cr.count) wakes")
    if standbyAdapterAvailable {
        let rr = rows.compactMap { $0.3 }
        let chk = rr.map { $0.windowChecked }.reduce(0, +)
        let lead = rr.flatMap { $0.windowLead }
        print("\n---- REAL StandbyController capture windows vs ground truth (matched wakes)")
        print("windows checked \(chk): clipped (window opened after first command word) \(rr.map{$0.clipped}.reduce(0,+)), command truncated/timed out \(rr.map{$0.truncated}.reduce(0,+)), awake timeouts (any) \(rr.map{$0.timeouts}.reduce(0,+)), wakes already 'underway' at detection \(rr.map{$0.underway}.reduce(0,+))")
        print("lead = first-command-word start - window start: median \(fmt(median(lead)))s min \(fmt(lead.min()))s")
        let se = rr.flatMap { $0.seedErr }
        var tally: [String: Int] = [:]; for r in rr { for (k, v) in r.cutFail { tally[k, default: 0] += v } }
        let det = rr.map { $0.detected }.reduce(0, +)
        print("cut: seeded \(se.count)/\(det), failed closed \(det - se.count) \(tally), repeat cues \(rr.map{$0.repeats}.reduce(0,+))")
        if !se.isEmpty { print("seed - true wake onset: min \(fmt(se.min()))s median \(fmt(median(se)))s; seeds BEFORE true onset (pre-wake audio would leak): \(se.filter{$0 < 0}.count)/\(se.count)") }
        for sn in snrs {
            let r2 = rows.filter { snrLabel($0.0) == sn }.compactMap { $0.3 }
            print("  \(sn.padding(toLength: 6, withPad: " ", startingAt: 0)) clipped \(r2.map{$0.clipped}.reduce(0,+))/\(r2.map{$0.windowChecked}.reduce(0,+))  truncated \(r2.map{$0.truncated}.reduce(0,+))  timeouts \(r2.map{$0.timeouts}.reduce(0,+))  FA \(r2.map{$0.falseAccepts}.reduce(0,+))")
        }
    }
    // text-order command design
    if standbyAdapterAvailable {
        print("\n=== TEXT-ORDER COMMAND DESIGN (real StandbyWakeMatcher on the FINAL transcript; command = words after the wake phrase until next wake / 0.8 s silence) ===")
        var by: [String: TextScore] = [:]
        for r in rows {
            let fin = r.1.partials.last(where: { $0.isFinal })?.segments ?? r.1.partials.last?.segments ?? []
            let t = textScore(r.0, finalSegs: fin)
            var a = by[snrLabel(r.0)] ?? TextScore()
            a.expected += t.expected; a.caught += t.caught; a.fa += t.fa; a.firstWord += t.firstWord; a.leaks += t.leaks; a.exact += t.exact; a.wers += t.wers
            by[snrLabel(r.0)] = a
        }
        print("SNR    wakes caught/exp  miss  FA   command WER (mean)  exact  first-word kept  pre-wake leaks")
        for sn in snrs {
            guard let a = by[sn] else { continue }
            let w = a.wers.isEmpty ? nil : a.wers.reduce(0, +) / Double(a.wers.count)
            print("\(sn.padding(toLength: 6, withPad: " ", startingAt: 0)) \(a.caught)/\(a.expected)".padding(toLength: 26, withPad: " ", startingAt: 0) + "\(a.expected - a.caught)     \(a.fa)    \(fmt(w.map { $0 * 100 }, "%.0f"))%                \(a.exact)/\(a.caught)    \(a.firstWord)/\(a.caught)            \(a.leaks)")
        }
    }
    let wall = rows.map { $0.1.wallSeconds }.reduce(0,+)
    print("(total wall seconds across runs: \(String(format: "%.0f", wall)); concurrency \(jobs))")

    // machine-readable summary
    var js: [[String: Any]] = []
    for r in rows {
        js.append(["key": r.0.key, "expected": r.2.expected, "detected": r.2.detected, "falseAccepts": r.2.falseAccepts, "misses": r.2.misses,
                   "latencies": r.2.latencies, "startErr": r.2.startErr, "endErr": r.2.endErr, "finalText": r.1.partials.last?.text ?? "",
                   "error": r.1.error as Any])
    }
    try? JSONSerialization.data(withJSONObject: js, options: [.prettyPrinted, .sortedKeys]).write(to: URL(fileURLWithPath: outDir + "/summary.json"))
}

let truths = loadTruth()
if synthetic && !reportOnly {
    print("SYNTHETIC mode: timelines are modelled from ground truth (assumed latency/WER/flicker), NOT recognizer output; no speech authorization used.")
    for key in truths.keys.sorted() where filter.isEmpty || key.contains(filter) {
        try! JSONEncoder().encode(synthTimeline(truths[key]!)).write(to: URL(fileURLWithPath: "\(tlDir)/\(key).json"))
    }
} else if !reportOnly {
    // Authorization
    let authSem = DispatchSemaphore(value: 0)
    var status = SFSpeechRecognizer.authorizationStatus()
    if status == .notDetermined {
        log("Requesting speech recognition authorization (a TCC dialog may appear)...")
        SFSpeechRecognizer.requestAuthorization { st in status = st; authSem.signal() }
        // pump main runloop so the callback/dialog can run; give up after 60 s
        let deadline = Date().addingTimeInterval(60)
        while status == .notDetermined && Date() < deadline { RunLoop.main.run(until: Date().addingTimeInterval(0.2)) }
    }
    guard status == .authorized else { die("speech authorization status = \(status.rawValue) (0 notDetermined, 1 denied, 2 restricted, 3 authorized). Needs a human to grant it in System Settings > Privacy & Security > Speech Recognition, or to click the pending dialog.") }
    guard let r = SFSpeechRecognizer(locale: Locale(identifier: "en-US")), r.isAvailable else { die("en-US recognizer unavailable") }
    guard r.supportsOnDeviceRecognition else { die("en-US supportsOnDeviceRecognition == false; refusing to use server recognition") }
    log("authorized; on-device supported; speed \(speed)x, jobs \(jobs)")

    let keys = truths.keys.sorted().filter { filter.isEmpty || $0.contains(filter) }
    let q = DispatchQueue(label: "work", attributes: .concurrent)
    let group = DispatchGroup(), gate = DispatchSemaphore(value: jobs)
    let cl = NSLock(); var doneCount = 0
    for key in keys {
        gate.wait(); group.enter()
        q.async {
            let tl = recognize(key: key, path: "\(clipsDir)/\(key).wav")
            try! JSONEncoder().encode(tl).write(to: URL(fileURLWithPath: "\(tlDir)/\(key).json"))
            cl.lock(); doneCount += 1; log("[\(doneCount)/\(keys.count)] \(key) final: \"\(tl.partials.last?.text ?? "")\"" + (tl.error.map { " ERROR \($0)" } ?? "")); cl.unlock()
            gate.signal(); group.leave()
        }
    }
    // keep main runloop alive while work runs
    while group.wait(timeout: .now()) == .timedOut { RunLoop.main.run(until: Date().addingTimeInterval(0.2)) }
}
analysisAndReport(truths)
