import Foundation
// Writes the generated sent-chime to a WAV (arg 1), padded with 0.5 s of silence on each side so loudness meters have a window to work with. Never plays anything.
let out = CommandLine.arguments.count > 1 ? CommandLine.arguments[1] : "/tmp/freddai-chime.wav"
let rate = ChimeSynth.sampleRate
let pad = [Float](repeating: 0, count: Int(rate / 2))
let all = pad + ChimeSynth.samples() + pad
var data = Data()
func u32(_ v: UInt32) { var x = v.littleEndian; withUnsafeBytes(of: &x) { data.append(contentsOf: $0) } }
func u16(_ v: UInt16) { var x = v.littleEndian; withUnsafeBytes(of: &x) { data.append(contentsOf: $0) } }
let pcm = all.map { Int16(max(-1, min(1, $0)) * 32767) }
data.append(contentsOf: Array("RIFF".utf8)); u32(UInt32(36 + pcm.count * 2)); data.append(contentsOf: Array("WAVE".utf8))
data.append(contentsOf: Array("fmt ".utf8)); u32(16); u16(1); u16(1); u32(UInt32(rate)); u32(UInt32(rate) * 2); u16(2); u16(16)
data.append(contentsOf: Array("data".utf8)); u32(UInt32(pcm.count * 2))
for s in pcm { u16(UInt16(bitPattern: s)) }
try! data.write(to: URL(fileURLWithPath: out))
print("wrote \(out)")
