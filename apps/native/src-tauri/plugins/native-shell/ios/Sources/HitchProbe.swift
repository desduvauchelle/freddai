import UIKit
import os.signpost

/// Main-thread hitch probe for interaction passes (thread sheet open / drag / dismiss, Dashboard <-> Master Chief).
/// A CADisplayLink runs only while a probe is active; any frame that arrives later than 1.5x the expected interval is logged
/// with the last NavLog note, so a stall can be tied to the work that caused it. `HitchProbe.mark` also emits an os_signpost
/// event (subsystem com.freddai.companion, category interaction) for Instruments. Cheap enough to leave on: no display link
/// exists outside the few seconds around a sheet transition.
final class HitchProbe: NSObject {
  static let shared = HitchProbe()
  private static let signpostLog = OSLog(subsystem: "com.freddai.companion", category: "interaction")

  private var link: CADisplayLink?
  private var label = ""
  private var last: CFTimeInterval = 0
  private var frames = 0
  private var hitches = 0
  private var worst: Double = 0
  private var stopWork: DispatchWorkItem?

  /// Runs `body` and logs its main-thread duration when it takes 6 ms or more (`span name=... ms=...`), so a hitch can be pinned to the call that caused it.
  @discardableResult
  static func span<T>(_ name: String, _ body: () -> T) -> T {
    let start = CACurrentMediaTime()
    let result = body()
    let ms = (CACurrentMediaTime() - start) * 1000
    if ms >= 6 { NavLog.note("span name=\(name) ms=\(String(format: "%.1f", ms))") }
    return result
  }

  static func mark(_ name: StaticString, _ detail: String = "") {
    os_signpost(.event, log: signpostLog, name: name, "%{public}@", detail)
  }

  /// Starts (or extends) a probe. `label` names the interaction in the summary line.
  func start(_ label: String) {
    stopWork?.cancel(); stopWork = nil
    if link == nil {
      self.label = label; last = 0; frames = 0; hitches = 0; worst = 0
      let l = CADisplayLink(target: self, selector: #selector(tick(_:)))
      l.add(to: .main, forMode: .common)
      link = l
      NavLog.note("hitch.start \(label)")
    }
  }

  /// Stops after `delay` seconds (a new `start` in between cancels it) and logs one summary line.
  func stop(after delay: TimeInterval = 0.8) {
    stopWork?.cancel()
    let work = DispatchWorkItem { [weak self] in self?.finish() }
    stopWork = work
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
  }

  private func finish() {
    guard let l = link else { return }
    l.invalidate(); link = nil
    NavLog.note("hitch.summary \(label) frames=\(frames) hitches>25ms=\(hitches) worstMs=\(Int(worst * 1000))")
  }

  @objc private func tick(_ l: CADisplayLink) {
    let now = l.timestamp
    defer { last = now }
    guard last > 0 else { return }
    frames += 1
    let dt = now - last
    let expected = max(l.targetTimestamp - l.timestamp, 1.0 / 120.0)
    if dt > 0.025 && dt > expected * 1.5 {
      hitches += 1
      worst = max(worst, dt)
      NavLog.note("hitch dtMs=\(Int(dt * 1000)) during=\(label) lastNote=\(String(NavLog.lastNote.prefix(90)))")
    }
  }
}
