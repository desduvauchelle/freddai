// Regenerates the avatar embedded in the computer-use helper's agent cursor ("Freddy pin") from the SAME svg that the app's
// Master Chief mascot imports (`staticUrl` in packages/app/src/desktop/Dormouse.tsx). Rewrites two constants in
// apps/native/computer-use/main.swift: the svg's sha256 and the cropped 176 px PNG (base64).
// Run from the repo root:  swift scripts/generate-pointer-avatar.swift
// The cargo test `pointer_avatar_matches_the_apps_dormouse_asset` (crates/core/src/computer_use.rs) fails when the svg changes
// without rerunning this script.
import AppKit
import CryptoKit

let root = FileManager.default.currentDirectoryPath
let tsx = "\(root)/packages/app/src/desktop/Dormouse.tsx"
let mainSwift = "\(root)/apps/native/computer-use/main.swift"
func fail(_ message: String) -> Never { FileHandle.standardError.write(Data("generate-pointer-avatar: \(message)\n".utf8)); exit(1) }

guard let source = try? String(contentsOfFile: tsx, encoding: .utf8) else { fail("cannot read \(tsx); run from the repo root") }
guard let match = source.range(of: #"import staticUrl from "([^"]+)\?url""#, options: .regularExpression),
      let rel = String(source[match]).split(separator: "\"").dropFirst().first.map({ String($0).replacingOccurrences(of: "?url", with: "") }) else { fail("no `import staticUrl from \"...?url\"` in Dormouse.tsx") }
let svgPath = URL(fileURLWithPath: tsx).deletingLastPathComponent().appendingPathComponent(rel).standardizedFileURL.path
guard let svgData = FileManager.default.contents(atPath: svgPath) else { fail("cannot read \(svgPath)") }
let sha = SHA256.hash(data: svgData).map { String(format: "%02x", $0) }.joined()
guard let image = NSImage(data: svgData) else { fail("\(svgPath) could not be rendered") }

// The svg viewBox is 65 90 1130 1130. Crop a square around the face (ears, eyes, cheeks); the tail may be cut.
let viewBox = CGRect(x: 65, y: 90, width: 1130, height: 1130)
let crop = CGRect(x: 626 - 425, y: 467 - 425, width: 850, height: 850)   // viewBox units
let big = 2048, out = 176
func bitmap(_ px: Int) -> NSBitmapImageRep { NSBitmapImageRep(bitmapDataPlanes: nil, pixelsWide: px, pixelsHigh: px, bitsPerSample: 8, samplesPerPixel: 4, hasAlpha: true, isPlanar: false, colorSpaceName: .deviceRGB, bytesPerRow: 0, bitsPerPixel: 0)! }
let full = bitmap(big)
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: full)
NSGraphicsContext.current?.cgContext.clear(CGRect(x: 0, y: 0, width: big, height: big))
image.draw(in: NSRect(x: 0, y: 0, width: big, height: big))
NSGraphicsContext.restoreGraphicsState()
let k = CGFloat(big) / viewBox.width
let target = bitmap(out)
NSGraphicsContext.saveGraphicsState()
NSGraphicsContext.current = NSGraphicsContext(bitmapImageRep: target)
NSGraphicsContext.current?.cgContext.clear(CGRect(x: 0, y: 0, width: out, height: out))
NSGraphicsContext.current?.imageInterpolation = .high
// Source rect in bitmap pixels (origin bottom-left): viewBox y grows downward.
let src = NSRect(x: (crop.minX - viewBox.minX) * k, y: (viewBox.maxY - crop.maxY) * k, width: crop.width * k, height: crop.height * k)
let fullImage = NSImage(size: NSSize(width: big, height: big)); fullImage.addRepresentation(full)
fullImage.draw(in: NSRect(x: 0, y: 0, width: out, height: out), from: src, operation: .sourceOver, fraction: 1)
NSGraphicsContext.restoreGraphicsState()
guard let png = target.representation(using: .png, properties: [:]) else { fail("png encode failed") }
if CommandLine.arguments.count > 1 { try? png.write(to: URL(fileURLWithPath: CommandLine.arguments[1])) }

guard var swift = try? String(contentsOfFile: mainSwift, encoding: .utf8) else { fail("cannot read \(mainSwift)") }
func replace(_ name: String, _ value: String) {
    guard let r = swift.range(of: "private let \(name) = \"[^\"]*\"", options: .regularExpression) else { fail("constant \(name) not found in main.swift") }
    swift.replaceSubrange(r, with: "private let \(name) = \"\(value)\"")
}
replace("agentCursorAvatarSourceSHA256", sha)
replace("agentCursorAvatarPNG", png.base64EncodedString())
try! swift.write(toFile: mainSwift, atomically: true, encoding: .utf8)
print("avatar regenerated from \(svgPath) sha256 \(sha) (\(png.count) byte PNG)")
