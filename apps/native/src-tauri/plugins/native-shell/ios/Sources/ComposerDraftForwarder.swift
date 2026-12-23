import UIKit

/// Forwards native composer text to the web layer so it lands in the persistent per-thread draft map.
/// Debounced (~400 ms) and flushed immediately when the thread changes, a sheet is dismissed, the composer resigns,
/// or the app resigns active / enters the background. The thread key is captured per keystroke by `ComposerDraftTracker`.
final class ComposerDraftForwarder {
  static let debounce: TimeInterval = 0.4
  private let tracker = ComposerDraftTracker()
  private var timer: DispatchWorkItem?
  private var observers: [NSObjectProtocol] = []
  /// Delivers updates to the web layer (the plugin turns each into a `composerDraft` event).
  var emit: (([ComposerDraftUpdate]) -> Void)?

  init() {
    for name in [UIApplication.willResignActiveNotification, UIApplication.didEnterBackgroundNotification] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.flush() })
    }
  }
  deinit { observers.forEach(NotificationCenter.default.removeObserver) }

  var activeKey: String? { tracker.activeKey }

  /// Text changed in the composer (typing, dictation append, or text the web layer put there).
  func textChanged(_ text: String) {
    guard tracker.record(text: text) else { return }
    timer?.cancel()
    let item = DispatchWorkItem { [weak self] in self?.flush() }
    timer = item
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.debounce, execute: item)
  }

  /// The composer now belongs to `key`. Anything typed under the previous key is sent first, attributed to it.
  func switchKey(_ key: String?) {
    let flushed = tracker.switchKey(key)
    if !flushed.isEmpty { timer?.cancel(); timer = nil; emit?(flushed) }
  }

  /// The text was sent: nothing pending for the active thread is a draft any more; clear it on the web side right away.
  func sent() {
    guard let key = tracker.activeKey else { return }
    tracker.discardPending(for: key)
    emit?([ComposerDraftUpdate(thread: key, text: "")])
  }

  func flush() {
    timer?.cancel(); timer = nil
    let updates = tracker.drain()
    if !updates.isEmpty { emit?(updates) }
  }
}
