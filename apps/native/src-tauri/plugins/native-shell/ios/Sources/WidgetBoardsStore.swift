import Foundation
#if canImport(WidgetKit)
import WidgetKit
#endif

/// Writes the Boards snapshot the home-screen widget reads from the App Group container.
/// The snapshot is produced by the web layer (`widget-boards.ts`); this type only validates, persists and reloads.
enum WidgetBoardsStore {
  static let appGroup = "group.com.freddai.companion"
  static let fileName = "widget-boards.json"
  static let widgetKind = "FreddaiBoardWidget"
  /// A write that only moved `syncedAt` reloads the widget at most this often.
  static let syncedAtReloadInterval: TimeInterval = 15 * 60

  struct StoreError: LocalizedError {
    let message: String
    var errorDescription: String? { message }
  }

  private static let lock = NSLock()
  private static var lastReload: Date?

  private static func fileURL() throws -> URL {
    guard let dir = FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroup) else {
      throw StoreError(message: "App Group container unavailable (\(appGroup))")
    }
    return dir.appendingPathComponent(fileName)
  }

  /// The decoded top-level object without `syncedAt`, so a pure sync-time bump does not count as a content change.
  private static func contentOnly(_ data: Data) -> NSDictionary? {
    guard let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return nil }
    var copy = object
    copy.removeValue(forKey: "syncedAt")
    return copy as NSDictionary
  }

  /// Writes the snapshot atomically. Returns whether the board content changed (ignoring `syncedAt`).
  static func write(json: String) throws -> Bool {
    lock.lock(); defer { lock.unlock() }
    guard let data = json.data(using: .utf8),
          let parsed = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else {
      throw StoreError(message: "The snapshot is not a JSON object")
    }
    _ = parsed
    let url = try fileURL()
    let previous = try? Data(contentsOf: url)
    let changed: Bool
    if let previous, let old = contentOnly(previous), let new = contentOnly(data) { changed = !old.isEqual(new) } else { changed = true }
    try data.write(to: url, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    var mutable = url
    try mutable.setResourceValues(values)
    let now = Date()
    if changed || lastReload.map({ now.timeIntervalSince($0) >= syncedAtReloadInterval }) ?? true {
      reloadTimelines()
      lastReload = now
    }
    return changed
  }

  /// Removes the snapshot so no board content of an old pairing stays in the widget.
  static func clear() throws {
    lock.lock(); defer { lock.unlock() }
    let url = try fileURL()
    if FileManager.default.fileExists(atPath: url.path) { try FileManager.default.removeItem(at: url) }
    reloadTimelines()
    lastReload = Date()
  }

  private static func reloadTimelines() {
    #if canImport(WidgetKit)
    if #available(iOS 14.0, *) { WidgetCenter.shared.reloadTimelines(ofKind: widgetKind) }
    #endif
  }
}
