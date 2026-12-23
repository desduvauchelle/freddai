import Foundation
import UIKit

/// Low-rate heat/memory/CPU diagnostics into NavLog (release included), so a hot phone can be confirmed from hardware logs.
/// Reports the app process only, NOT the WebKit WebContent process (where most web-layer work runs), so cpuPct/footprintMB understate total load.
enum ResourceLog {
  private static let queue = DispatchQueue(label: "com.freddai.resource-log", qos: .utility)
  private static var started = false
  private static var timer: DispatchSourceTimer?
  private static var timerRunning = false
  private static var lastCPU: Double?
  private static var lastWall: Date?
  /// Set by the plugin from `set_mode`'s call state; nil until the web layer has sent one.
  static var callActive: Bool?

  /// Idempotent. Call from the main thread.
  static func start() {
    guard Thread.isMainThread else { DispatchQueue.main.async { start() }; return }
    guard !started else { return }
    started = true
    let nc = NotificationCenter.default
    nc.addObserver(forName: ProcessInfo.thermalStateDidChangeNotification, object: nil, queue: nil) { _ in logThermal() }
    nc.addObserver(forName: UIApplication.didReceiveMemoryWarningNotification, object: nil, queue: nil) { _ in
      NavLog.note("memory.warning footprintMB=\(footprintMB())")
    }
    nc.addObserver(forName: .NSProcessInfoPowerStateDidChange, object: nil, queue: nil) { _ in
      NavLog.note("power.lowPowerMode on=\(ProcessInfo.processInfo.isLowPowerModeEnabled)")
    }
    nc.addObserver(forName: UIApplication.didBecomeActiveNotification, object: nil, queue: nil) { _ in queue.async { resumeTimer() } }
    nc.addObserver(forName: UIApplication.willResignActiveNotification, object: nil, queue: nil) { _ in queue.async { pauseTimer() } }
    logThermal()
    if UIApplication.shared.applicationState == .active { queue.async { resumeTimer() } }
  }

  private static func thermalName(_ s: ProcessInfo.ThermalState) -> String {
    switch s {
    case .nominal: return "nominal"
    case .fair: return "fair"
    case .serious: return "serious"
    case .critical: return "critical"
    @unknown default: return "unknown"
    }
  }

  private static func logThermal() {
    let p = ProcessInfo.processInfo
    NavLog.note("thermal.state state=\(thermalName(p.thermalState)) lowPower=\(p.isLowPowerModeEnabled)")
  }

  // Timer state is only touched on `queue`.
  private static func resumeTimer() {
    guard !timerRunning else { return }
    lastCPU = cpuSeconds(); lastWall = Date()  // baseline: first sample covers only the active interval
    let t = timer ?? DispatchSource.makeTimerSource(queue: queue)
    if timer == nil {
      t.setEventHandler { sample() }
      timer = t
    }
    t.schedule(deadline: .now() + 30, repeating: 30, leeway: .seconds(5))
    t.resume()
    timerRunning = true
  }

  private static func pauseTimer() {
    guard timerRunning, let timer else { return }
    timer.suspend()
    timerRunning = false
  }

  private static func sample() {
    let now = Date()
    let cpu = cpuSeconds()
    var pct = 0.0
    if let lastCPU, let lastWall, let cpu {
      let wall = now.timeIntervalSince(lastWall)
      if wall > 0 { pct = max(0, (cpu - lastCPU) / wall * 100) }
    }
    lastCPU = cpu; lastWall = now
    var line = "resource.sample cpuPct=\(String(format: "%.1f", pct)) footprintMB=\(footprintMB()) thermal=\(thermalName(ProcessInfo.processInfo.thermalState))"
    if let call = callActive { line += " call=\(call)" }
    NavLog.note(line)
  }

  /// Total user+system CPU seconds of the process, including exited threads.
  private static func cpuSeconds() -> Double? {
    var info = task_absolutetime_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_absolutetime_info_data_t>.size / MemoryLayout<integer_t>.size)
    let kr = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_ABSOLUTETIME_INFO), $0, &count) }
    }
    guard kr == KERN_SUCCESS else { return nil }
    var tb = mach_timebase_info_data_t()
    mach_timebase_info(&tb)
    let ticks = Double(info.total_user &+ info.total_system)
    return ticks * Double(tb.numer) / Double(tb.denom) / 1_000_000_000
  }

  private static func footprintMB() -> Int {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<integer_t>.size)
    let kr = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) { task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count) }
    }
    return kr == KERN_SUCCESS ? Int(info.phys_footprint / 1_048_576) : -1
  }
}
