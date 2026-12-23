import Foundation

/// Shared contract with the Freddai app: App Group file `widget-boards.json`.
enum WidgetShared {
    static let appGroup = "group.com.freddai.companion"
    static let fileName = "widget-boards.json"
    static let widgetKind = "FreddaiBoardWidget"
    /// Snapshots older than this are withheld (limits how long cached content outlives revoked access).
    static let expiry: TimeInterval = 7 * 24 * 3600
    /// Past this age the footer switches to the offline indicator.
    static let offlineAfter: TimeInterval = 30 * 60
}

enum BoardStatus {
    case ok, refreshing, failed
}

struct BoardMetric: Hashable {
    var label: String
    var value: String
}

struct WidgetBoard: Identifiable, Hashable {
    var id: String
    var title: String
    var description: String?
    var scopeLabel: String?
    var status: BoardStatus
    var statusDetail: String?
    var updatedAt: Date?
    var checkedAt: Date?
    var pinned: Bool
    var metrics: [BoardMetric]
    var lines: [String]

    var freshness: Date? { checkedAt ?? updatedAt }
    var hasContent: Bool { !metrics.isEmpty || !lines.isEmpty }
}

struct WidgetSnapshot {
    var scope: String
    var syncedAt: Date
    var boards: [WidgetBoard]
}

// MARK: - Lenient decoding

private struct RawMetric: Decodable {
    var label: String?
    var value: String?
}

private struct RawBoard: Decodable {
    var id: String?
    var title: String?
    var description: String?
    var scopeLabel: String?
    var status: String?
    var statusDetail: String?
    var updatedAt: Double?
    var checkedAt: Double?
    var pinned: Bool?
    var metrics: [RawMetric]?
    var lines: [String]?
}

private struct RawSnapshot: Decodable {
    var version: Int?
    var scope: String?
    var syncedAt: Double?
    var boards: [RawBoard]?
}

/// Decodes one array element without failing the whole array when a single board is malformed.
private struct Lossy<T: Decodable>: Decodable {
    var value: T?
    init(from decoder: Decoder) throws {
        value = try? T(from: decoder)
    }
}

private struct RawSnapshotLossy: Decodable {
    var version: Int?
    var scope: String?
    var syncedAt: Double?
    var boards: [Lossy<RawBoard>]?
}

private func date(fromMillis ms: Double?) -> Date? {
    guard let ms, ms.isFinite, ms > 0 else { return nil }
    return Date(timeIntervalSince1970: ms / 1000)
}

enum WidgetBoardsStore {
    static func fileURL() -> URL? {
        FileManager.default
            .containerURL(forSecurityApplicationGroupIdentifier: WidgetShared.appGroup)?
            .appendingPathComponent(WidgetShared.fileName)
    }

    /// Returns nil when the file is missing, unreadable, or not version 1.
    static func load() -> WidgetSnapshot? {
        guard let url = fileURL(), let data = try? Data(contentsOf: url) else { return nil }
        return decode(data)
    }

    static func decode(_ data: Data) -> WidgetSnapshot? {
        guard let raw = try? JSONDecoder().decode(RawSnapshotLossy.self, from: data),
              raw.version == 1,
              let synced = date(fromMillis: raw.syncedAt) else { return nil }
        let boards: [WidgetBoard] = (raw.boards ?? []).compactMap { $0.value }.compactMap { b in
            guard let id = b.id, !id.isEmpty else { return nil }
            let status: BoardStatus
            switch b.status {
            case "refreshing": status = .refreshing
            case "failed": status = .failed
            default: status = .ok
            }
            let title = (b.title?.isEmpty == false) ? b.title! : "Board"
            return WidgetBoard(
                id: id,
                title: title,
                description: b.description?.nilIfBlank,
                scopeLabel: b.scopeLabel?.nilIfBlank,
                status: status,
                statusDetail: b.statusDetail?.nilIfBlank,
                updatedAt: date(fromMillis: b.updatedAt),
                checkedAt: date(fromMillis: b.checkedAt),
                pinned: b.pinned ?? false,
                metrics: (b.metrics ?? []).compactMap { m in
                    guard let label = m.label, let value = m.value else { return nil }
                    return BoardMetric(label: label, value: value)
                },
                lines: (b.lines ?? []).filter { !$0.isEmpty }
            )
        }
        return WidgetSnapshot(scope: raw.scope ?? "", syncedAt: synced, boards: boards)
    }
}

extension String {
    var nilIfBlank: String? {
        trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? nil : self
    }
}
