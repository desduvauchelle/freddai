import SwiftUI
import WidgetKit

enum BoardWidgetState {
    case board(WidgetBoard, syncedAt: Date)
    case noData
    case unavailable(title: String?, id: String?)
    case expired(id: String?)
}

struct BoardEntry: TimelineEntry {
    let date: Date
    let configuration: SelectBoardIntent
    let state: BoardWidgetState

    /// Deep link for the whole widget; nil means tapping just opens the app.
    var url: URL? {
        let id: String?
        switch state {
        case .board(let board, _): id = board.id
        case .unavailable(_, let selected): id = selected
        case .expired(let selected): id = selected
        case .noData: id = nil
        }
        guard let id else { return nil }
        var allowed = CharacterSet.urlPathAllowed
        allowed.remove(charactersIn: "/")
        guard let encoded = id.addingPercentEncoding(withAllowedCharacters: allowed) else { return nil }
        return URL(string: "freddai://board/\(encoded)")
    }
}

extension BoardWidgetState {
    static let sampleBoard = WidgetBoard(
        id: "sample", title: "Weekly overview", description: "A summary of your week.",
        scopeLabel: "Sample", status: .ok, statusDetail: nil, updatedAt: Date(), checkedAt: Date(),
        pinned: false,
        metrics: [BoardMetric(label: "Open", value: "12"), BoardMetric(label: "Done", value: "34"),
                  BoardMetric(label: "Due", value: "3")],
        lines: ["Review the latest updates", "Follow up on open items", "Plan next week"]
    )
}

struct BoardProvider: AppIntentTimelineProvider {
    typealias Entry = BoardEntry
    typealias Intent = SelectBoardIntent

    func placeholder(in context: Context) -> BoardEntry {
        BoardEntry(date: Date(), configuration: SelectBoardIntent(),
                   state: .board(BoardWidgetState.sampleBoard, syncedAt: Date()))
    }

    func snapshot(for configuration: SelectBoardIntent, in context: Context) async -> BoardEntry {
        let entry = Self.makeEntry(at: Date(), configuration: configuration, snapshot: WidgetBoardsStore.load())
        if context.isPreview, case .noData = entry.state {
            return placeholder(in: context)
        }
        return entry
    }

    func timeline(for configuration: SelectBoardIntent, in context: Context) async -> Timeline<BoardEntry> {
        let snapshot = WidgetBoardsStore.load()
        let now = Date()
        // Now and every 15 minutes for 2 hours, so stale/offline/expired states flip without the app.
        let entries = (0...8).map { step in
            Self.makeEntry(at: now.addingTimeInterval(Double(step) * 15 * 60),
                           configuration: configuration, snapshot: snapshot)
        }
        return Timeline(entries: entries, policy: .after(now.addingTimeInterval(2 * 3600)))
    }

    static func makeEntry(at date: Date, configuration: SelectBoardIntent, snapshot: WidgetSnapshot?) -> BoardEntry {
        guard let snapshot else {
            return BoardEntry(date: date, configuration: configuration, state: .noData)
        }
        let selectedId = configuration.board?.id
        if date.timeIntervalSince(snapshot.syncedAt) > WidgetShared.expiry {
            return BoardEntry(date: date, configuration: configuration, state: .expired(id: selectedId))
        }
        // No explicit selection yet: fall back to the first board so a new widget is useful at once.
        let board: WidgetBoard?
        if let selectedId {
            board = snapshot.boards.first { $0.id == selectedId }
        } else {
            board = snapshot.boards.first
        }
        guard let board else {
            if selectedId == nil {
                return BoardEntry(date: date, configuration: configuration, state: .noData)
            }
            return BoardEntry(date: date, configuration: configuration,
                              state: .unavailable(title: configuration.board?.title, id: selectedId))
        }
        return BoardEntry(date: date, configuration: configuration,
                          state: .board(board, syncedAt: snapshot.syncedAt))
    }
}

struct FreddaiBoardWidget: Widget {
    let kind: String = WidgetShared.widgetKind

    var body: some WidgetConfiguration {
        AppIntentConfiguration(kind: kind, intent: SelectBoardIntent.self, provider: BoardProvider()) { entry in
            BoardWidgetView(entry: entry)
                .widgetURL(entry.url)
                .containerBackground(.background, for: .widget)
        }
        .configurationDisplayName("Board")
        .description("Keep one of your Freddai boards on your Home Screen.")
        .supportedFamilies([.systemSmall, .systemMedium, .systemLarge])
    }
}
