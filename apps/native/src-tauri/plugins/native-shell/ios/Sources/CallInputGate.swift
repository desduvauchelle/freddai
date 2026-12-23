import Foundation

/// Synchronizes the audio tap with mute on main and buffered writes on the writer queue.
final class CallInputGate {
  private let lock = NSLock()
  private var blocked = false
  private var epoch: UInt64 = 0

  func setBlocked(_ value: Bool) {
    lock.lock(); defer { lock.unlock() }
    guard value != blocked else { return }
    blocked = value
    epoch &+= 1
  }

  func inputEpoch() -> UInt64? {
    lock.lock(); defer { lock.unlock() }
    return blocked ? nil : epoch
  }
}

/// Latest requested state for one control. A stale reply must never release a later mute.
struct CallTap {
  let id: Int
  let target: Bool
  var failed = false
  var confirmed = false
  var pending: Bool { !confirmed && !failed }

  func accepts(_ reply: Int?, target value: Bool) -> Bool {
    pending && reply == id && value == target
  }
}
