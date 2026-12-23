// Builds synthetic test clips (say voices + noise at several SNRs) and ground truth.
// usage: build-clips <manifest.json> <outDir>
import Foundation
import AVFoundation

let sr = 16000.0
let args = CommandLine.arguments
guard args.count >= 3 else { print("usage: build-clips manifest.json outDir"); exit(2) }
let manifestURL = URL(fileURLWithPath: args[1])
let outDir = args[2]
let fm = FileManager.default
let segDir = outDir + "/seg", clipDir = outDir + "/clips"
try? fm.createDirectory(atPath: segDir, withIntermediateDirectories: true)
try? fm.createDirectory(atPath: clipDir, withIntermediateDirectories: true)

func fail(_ s: String) -> Never { FileHandle.standardError.write(Data(("FATAL: " + s + "\n").utf8)); exit(1) }

func readWav(_ path: String) -> [Float] {
    guard let f = try? AVAudioFile(forReading: URL(fileURLWithPath: path)) else { fail("cannot open \(path)") }
    let fmt = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sr, channels: 1, interleaved: false)!
    let conv = AVAudioConverter(from: f.processingFormat, to: fmt)!
    let inBuf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: AVAudioFrameCount(f.length))!
    try! f.read(into: inBuf)
    let ratio = sr / f.processingFormat.sampleRate
    let out = AVAudioPCMBuffer(pcmFormat: fmt, frameCapacity: AVAudioFrameCount(Double(f.length) * ratio) + 1024)!
    var done = false
    var err: NSError?
    conv.convert(to: out, error: &err) { _, st in
        if done { st.pointee = .endOfStream; return nil }
        done = true; st.pointee = .haveData; return inBuf
    }
    if let e = err { fail("convert \(e)") }
    return Array(UnsafeBufferPointer(start: out.floatChannelData![0], count: Int(out.frameLength)))
}

func writeWav(_ path: String, _ x: [Float]) {
    let fmt = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: sr, channels: 1, interleaved: true)!
    try? fm.removeItem(atPath: path)
    let f = try! AVAudioFile(forWriting: URL(fileURLWithPath: path), settings: fmt.settings, commonFormat: .pcmFormatFloat32, interleaved: false)
    let fmt32 = AVAudioFormat(commonFormat: .pcmFormatFloat32, sampleRate: sr, channels: 1, interleaved: false)!
    let b = AVAudioPCMBuffer(pcmFormat: fmt32, frameCapacity: AVAudioFrameCount(x.count))!
    b.frameLength = AVAudioFrameCount(x.count)
    for i in 0..<x.count { b.floatChannelData![0][i] = max(-1, min(1, x[i])) }
    try! f.write(from: b)
}

func sayClip(_ text: String, voice: String, rate: Int?) -> [Float] {
    var h = 5381
    for c in "\(voice)|\(rate ?? 0)|\(text)".unicodeScalars { h = (h &* 33 &+ Int(c.value)) & 0x7fffffff }
    let path = "\(segDir)/\(voice)_\(h).wav"
    if !fm.fileExists(atPath: path) {
        let p = Process()
        p.executableURL = URL(fileURLWithPath: "/usr/bin/say")
        var a = ["-v", voice]
        if let r = rate { a += ["-r", "\(r)"] }
        a += ["--file-format=WAVE", "--data-format=LEI16@16000", "-o", path, text]
        p.arguments = a
        do { try p.run() } catch { fail("say failed to launch: \(error)") }
        p.waitUntilExit()
        if p.terminationStatus != 0 || !fm.fileExists(atPath: path) { fail("say failed for voice \(voice): \(text)") }
    }
    return readWav(path)
}

func trim(_ x: [Float]) -> [Float] {
    let hop = 160
    var first = -1, last = -1
    var i = 0
    while i + hop <= x.count {
        var e: Float = 0
        for j in i..<i+hop { e += x[j]*x[j] }
        if sqrt(e / Float(hop)) > 0.004 { if first < 0 { first = i }; last = i + hop }
        i += hop
    }
    if first < 0 { fail("segment is silent") }
    let s = max(0, first - 320), e = min(x.count, last + 320)
    return Array(x[s..<e])
}

func rmsActive(_ x: [Float]) -> Float {
    let hop = 320
    var peak: Float = 0
    var energies: [Float] = []
    var i = 0
    while i + hop <= x.count {
        var e: Float = 0
        for j in i..<i+hop { e += x[j]*x[j] }
        energies.append(e / Float(hop)); i += hop
    }
    peak = energies.max() ?? 0
    let thr = peak * 1e-4 // within 40 dB of loudest frame
    let act = energies.filter { $0 > thr }
    guard !act.isEmpty else { return 1e-6 }
    return sqrt(act.reduce(0, +) / Float(act.count))
}

func scale(_ x: [Float], to rms: Float) -> [Float] {
    let r = rmsActive(x); let g = rms / max(r, 1e-9)
    return x.map { $0 * g }
}

struct RNG { var s: UInt64
    mutating func next() -> Float {
        s = s &* 6364136223846793005 &+ 1442695040888963407
        return Float((s >> 33) & 0xFFFFFF) / Float(0xFFFFFF) * 2 - 1
    } }

func pinkNoise(_ n: Int, seed: UInt64) -> [Float] {
    var r = RNG(s: seed); var b0: Float = 0, b1: Float = 0, b2: Float = 0, b3: Float = 0, b4: Float = 0, b5: Float = 0, b6: Float = 0
    var o = [Float](repeating: 0, count: n)
    for i in 0..<n {
        let w = r.next()
        b0 = 0.99886*b0 + w*0.0555179; b1 = 0.99332*b1 + w*0.0750759; b2 = 0.96900*b2 + w*0.1538520
        b3 = 0.86650*b3 + w*0.3104856; b4 = 0.55000*b4 + w*0.5329522; b5 = -0.7616*b5 - w*0.0168980
        o[i] = b0+b1+b2+b3+b4+b5+b6 + w*0.5362; b6 = w*0.115926
    }
    return o
}
func brownNoise(_ n: Int, seed: UInt64) -> [Float] {
    var r = RNG(s: seed); var last: Float = 0
    var o = [Float](repeating: 0, count: n)
    for i in 0..<n { last = (last + 0.02 * r.next()) / 1.02; o[i] = last }
    return o
}

// ---- manifest
guard let data = try? Data(contentsOf: manifestURL),
      let m = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { fail("bad manifest") }
let lead = (m["leadSeconds"] as? Double) ?? 1.0
let tail = (m["tailSeconds"] as? Double) ?? 2.0
let variants = m["variants"] as! [[String: Any]]
let clips = m["clips"] as! [[String: Any]]
let babbleSpec = m["babble"] as! [[String: Any]]

let targetSpeechRMS: Float = 0.1
// babble: sum of 4 voices, each looped to long length
var babbleBase: [Float] = []
do {
    let voices = babbleSpec.map { trimBabble(sayClip($0["text"] as! String, voice: $0["voice"] as! String, rate: nil)) }
    let len = Int(sr * 60)
    var sum = [Float](repeating: 0, count: len)
    for (k, v) in voices.enumerated() {
        var pos = k * 7000
        var j = 0
        while pos < len { sum[pos] += v[j % v.count]; pos += 1; j += 1 }
    }
    babbleBase = sum
}
func trimBabble(_ x: [Float]) -> [Float] { x } // keep natural pauses

let tonesBase: (Double) -> [Float] = { secs in
    let n = Int(secs * sr); var o = [Float](repeating: 0, count: n)
    let chords: [[Double]] = [[261.63, 329.63, 392.0], [293.66, 349.23, 440.0], [246.94, 311.13, 392.0], [261.63, 329.63, 392.0]]
    let noteLen = Int(1.5 * sr)
    for i in 0..<n {
        let t = Double(i) / sr; let c = chords[(i / noteLen) % chords.count]
        let env = Float(min(1.0, Double(i % noteLen) / 800.0) * exp(-Double(i % noteLen) / (sr * 1.6)))
        var s: Float = 0
        for f in c { s += Float(sin(2 * .pi * f * t + 0.8 * sin(2 * .pi * 5.0 * t))) + 0.4 * Float(sin(2 * .pi * 2 * f * t)) }
        o[i] = s * env * 0.2
    }
    return o
}

var truth: [String: Any] = [:]
var seed: UInt64 = 1234
for clip in clips {
    let id = clip["id"] as! String
    let kind = clip["kind"] as! String
    var sig = [Float](repeating: 0, count: Int(lead * sr))
    var wakes: [[String: Any]] = []
    var speechParts: [[Float]] = []
    var parts: [[String: Any]] = []
    for p in clip["parts"] as! [[String: Any]] {
        if let s = p["silence"] as? Double { sig += [Float](repeating: 0, count: Int(s * sr)); continue }
        if let t = p["tones"] as? Double { sig += tonesBase(t); continue }
        let text = p["say"] as! String
        let seg = trim(sayClip(text, voice: p["voice"] as! String, rate: p["rate"] as? Int))
        let role = p["role"] as! String
        // default gap between speech parts
        let prevIsSpeech = !speechParts.isEmpty && !(parts.last?["silence"] != nil)
        let gap = (p["gap"] as? Double) ?? (prevIsSpeech ? 0.3 : 0)
        if sig.count > Int(lead * sr) || !speechParts.isEmpty { sig += [Float](repeating: 0, count: Int(gap * sr)) }
        let start = Double(sig.count) / sr
        sig += seg; speechParts.append(seg)
        let end = Double(sig.count) / sr
        parts.append(["text": text, "role": role, "start": start, "end": end])
        if role == "wake" { wakes.append(["start": start, "end": end, "text": text, "command": ""]) }
        if role == "command", !wakes.isEmpty, (wakes[wakes.count-1]["command"] as! String).isEmpty {
            wakes[wakes.count-1]["command"] = text
            wakes[wakes.count-1]["commandStart"] = start
            wakes[wakes.count-1]["commandEnd"] = end
        }
    }
    sig += [Float](repeating: 0, count: Int(tail * sr))
    let clean = sig.contains { abs($0) > 0 } && speechParts.isEmpty == false ? scale(sig, to: targetSpeechRMS) : sig.map { $0 * 0.5 }
    let dur = Double(clean.count) / sr
    for v in variants {
        let vname = v["name"] as! String
        var out = clean
        if let noise = v["noise"] as? String, let snr = v["snr"] as? Double {
            seed += 1
            var nz: [Float]
            switch noise {
            case "pink": nz = pinkNoise(clean.count, seed: seed)
            case "brown": nz = brownNoise(clean.count, seed: seed)
            case "babble":
                let off = Int(seed % 1000) * 400
                nz = Array(babbleBase[off..<(off + clean.count)])
            default: fail("noise \(noise)")
            }
            // SNR relative to active speech RMS (tones clips use the clip's own active RMS)
            let sRMS = rmsActive(clean)
            var e: Float = 0; for x in nz { e += x*x }
            let nRMS = sqrt(e / Float(nz.count))
            let g = sRMS / Float(pow(10.0, snr / 20.0)) / max(nRMS, 1e-9)
            for i in 0..<out.count { out[i] += nz[i] * g }
        }
        let peak = out.map { abs($0) }.max() ?? 1
        if peak > 0.95 { out = out.map { $0 * 0.95 / peak } }
        let key = "\(id)__\(vname)"
        writeWav("\(clipDir)/\(key).wav", out)
        truth[key] = ["clip": id, "variant": vname, "kind": kind, "duration": dur,
                      "snr": (v["snr"] as? Double) as Any, "noise": (v["noise"] as? String) as Any,
                      "wakes": wakes, "parts": parts]
    }
    print("built \(id): \(String(format: "%.1f", dur))s, \(wakes.count) wake(s)")
}
let td = try! JSONSerialization.data(withJSONObject: ["clips": truth], options: [.prettyPrinted, .sortedKeys])
try! td.write(to: URL(fileURLWithPath: outDir + "/truth.json"))
print("wrote \(truth.count) clip variants -> \(clipDir), truth.json")
