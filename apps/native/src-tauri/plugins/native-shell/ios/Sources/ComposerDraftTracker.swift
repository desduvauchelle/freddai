import Foundation

/// A composer text change attributed to the thread it was typed in.
struct ComposerDraftUpdate: Equatable, Encodable {
  let thread: String
  let text: String
}

/// Pure bookkeeping for forwarding native composer text to the web layer.
/// The thread key is captured when the text changes (not when the debounce fires), so text typed in thread A is never
/// filed under thread B even if the user switches threads inside the debounce window.
final class ComposerDraftTracker {
  /// The thread the composer currently belongs to; nil while the composer is not tied to a thread (nothing is forwarded).
  private(set) var activeKey: String?
  private var pending: [(thread: String, text: String)] = []

  init(activeKey: String? = nil) { self.activeKey = activeKey }

  var hasPending: Bool { !pending.isEmpty }

  /// Records a change for the active thread. Returns false (and records nothing) when the composer has no thread.
  @discardableResult
  func record(text: String) -> Bool {
    guard let key = activeKey else { return false }
    pending.removeAll { $0.thread == key }
    pending.append((key, text))
    return true
  }

  /// Everything recorded since the last drain, oldest first, one entry per thread (the latest text).
  func drain() -> [ComposerDraftUpdate] {
    let out = pending.map { ComposerDraftUpdate(thread: $0.thread, text: $0.text) }
    pending.removeAll()
    return out
  }

  /// Moves to another thread. The caller emits the returned updates first: they belong to the thread being left.
  func switchKey(_ key: String?) -> [ComposerDraftUpdate] {
    guard key != activeKey else { return [] }
    let flushed = drain()
    activeKey = key
    return flushed
  }

  /// The composer was sent: whatever was waiting for the active thread is obsolete.
  func discardPending(for thread: String) { pending.removeAll { $0.thread == thread } }
}
