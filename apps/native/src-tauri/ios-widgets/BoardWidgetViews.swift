import SwiftUI
import WidgetKit

struct BoardWidgetView: View {
    let entry: BoardEntry
    @Environment(\.widgetFamily) private var family

    var body: some View {
        switch entry.state {
        case .board(let board, let syncedAt):
            BoardContentView(board: board, syncedAt: syncedAt, now: entry.date,
                             hideDetails: entry.configuration.hideDetails, family: family)
        case .noData:
            MessageView(title: "Freddai", message: "Open Freddai to sync your boards", symbol: "arrow.triangle.2.circlepath")
        case .unavailable(let title, _):
            MessageView(title: title ?? entry.configuration.board?.title ?? "Board",
                        message: "This board is no longer available. Edit the widget to pick another.",
                        symbol: "exclamationmark.triangle")
        case .expired:
            MessageView(title: entry.configuration.board?.title ?? "Freddai",
                        message: "Open Freddai to refresh", symbol: "lock.rotation")
        }
    }
}

// MARK: - Message states

private struct MessageView: View {
    let title: String
    let message: String
    let symbol: String

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            Label(title, systemImage: symbol)
                .font(.headline)
                .lineLimit(2)
                .minimumScaleFactor(0.8)
            Text(message)
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .minimumScaleFactor(0.8)
            Spacer(minLength: 0)
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }
}

// MARK: - Board content

private struct BoardContentView: View {
    let board: WidgetBoard
    let syncedAt: Date
    let now: Date
    let hideDetails: Bool
    let family: WidgetFamily

    private var isOffline: Bool { now.timeIntervalSince(syncedAt) > WidgetShared.offlineAfter }
    private var isSmall: Bool { family == .systemSmall }
    private var isLarge: Bool { family == .systemLarge }

    private var metricLimit: Int { isSmall ? 2 : (isLarge ? 4 : 3) }

    /// Candidate item counts, largest first; `ViewThatFits` picks the first that fits the height.
    private var lineCandidates: [Int] {
        switch family {
        case .systemSmall: return [4, 3, 2]
        case .systemMedium: return board.metrics.isEmpty ? [6, 5, 4, 3, 2] : [5, 4, 3, 2]
        default: return board.metrics.isEmpty ? [13, 12, 11, 10, 9, 8, 7, 5] : [11, 10, 9, 8, 7, 5]
        }
    }

    var body: some View {
        VStack(alignment: .leading, spacing: 6) {
            header
            if hideDetails {
                hiddenDetails
            } else {
                content
            }
            Spacer(minLength: 0)
            if isOffline {
                OfflineFooter(syncedAt: syncedAt, now: now)
            }
        }
        .frame(maxWidth: .infinity, maxHeight: .infinity, alignment: .topLeading)
    }

    // Header: title, scope caption, status.
    private var header: some View {
        VStack(alignment: .leading, spacing: 2) {
            HStack(alignment: .firstTextBaseline, spacing: 6) {
                Text(board.title)
                    .font(.headline.weight(.bold))
                    .lineLimit(isSmall ? 2 : 1)
                    .minimumScaleFactor(0.8)
                    .layoutPriority(1)
                if !isSmall, let scope = board.scopeLabel {
                    ViewThatFits(in: .horizontal) {
                        Text(scope)
                            .font(.caption2)
                            .foregroundStyle(.secondary)
                            .lineLimit(1)
                            .fixedSize(horizontal: true, vertical: false)
                        Color.clear.frame(width: 0, height: 0)
                    }
                }
            }
            if board.status != .ok {
                StatusLabel(status: board.status)
            }
            if !isSmall, board.status != .ok, let detail = board.statusDetail, !hideDetails {
                Text(detail)
                    .font(.caption2)
                    .foregroundStyle(.secondary)
                    .lineLimit(1)
                    .privacySensitive()
            }
            if isLarge, !hideDetails, let description = board.description, board.hasContent {
                Text(description)
                    .font(.caption)
                    .foregroundStyle(.secondary)
                    .lineLimit(2)
                    .privacySensitive()
            }
        }
    }

    private var hiddenDetails: some View {
        Label("Details hidden", systemImage: "lock.fill")
            .font(.caption)
            .foregroundStyle(.secondary)
            .padding(.top, 2)
    }

    @ViewBuilder
    private var content: some View {
        if !board.hasContent {
            Text(board.description ?? "Open to view this board")
                .font(.subheadline)
                .foregroundStyle(.secondary)
                .lineLimit(isSmall ? 4 : 6)
                .minimumScaleFactor(0.85)
                .privacySensitive(board.description != nil)
        } else {
            VStack(alignment: .leading, spacing: 6) {
                if !board.metrics.isEmpty {
                    MetricsRow(metrics: Array(board.metrics.prefix(metricLimit)), prominent: isSmall)
                }
                if !board.lines.isEmpty {
                    ViewThatFits(in: .vertical) {
                        ForEach(lineCandidates, id: \.self) { count in
                            linesList(Array(board.lines.prefix(count)))
                        }
                        linesList(Array(board.lines.prefix(1)))
                    }
                }
            }
            .privacySensitive()
        }
    }
    private func linesList(_ lines: [String]) -> some View {
        VStack(alignment: .leading, spacing: 4) {
            ForEach(Array(lines.enumerated()), id: \.offset) { _, line in
                HStack(alignment: .firstTextBaseline, spacing: 5) {
                    if !isSmall {
                        Text("\u{2022}").font(.caption).foregroundStyle(.secondary)
                    }
                    Text(line)
                        .font(.caption)
                        .foregroundStyle(.primary)
                        .lineLimit(2)
                        .multilineTextAlignment(.leading)
                }
            }
        }
        .frame(maxWidth: .infinity, alignment: .topLeading)
    }
}

private struct StatusLabel: View {
    let status: BoardStatus

    var body: some View {
        switch status {
        case .ok:
            EmptyView()
        case .refreshing:
            Label("Refreshing", systemImage: "arrow.triangle.2.circlepath")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(Color.accentColor)
                .lineLimit(1)
        case .failed:
            Label("Refresh failed", systemImage: "exclamationmark.triangle.fill")
                .font(.caption2.weight(.semibold))
                .foregroundStyle(.orange)
                .lineLimit(1)
        }
    }
}

private struct MetricsRow: View {
    let metrics: [BoardMetric]
    let prominent: Bool

    var body: some View {
        HStack(alignment: .top, spacing: prominent ? 12 : 16) {
            ForEach(Array(metrics.enumerated()), id: \.offset) { _, metric in
                VStack(alignment: .leading, spacing: 0) {
                    Text(metric.value)
                        .font(.title3.weight(.semibold))
                        .lineLimit(1)
                        .minimumScaleFactor(0.5)
                    Text(metric.label)
                        .font(.caption2)
                        .foregroundStyle(.secondary)
                        .lineLimit(1)
                        .minimumScaleFactor(0.8)
                }
                .frame(minWidth: 0, alignment: .leading)
            }
        }
    }
}

// MARK: - Offline footer (only shown when stale; fresh boards have no footer)

private struct OfflineFooter: View {
    let syncedAt: Date
    let now: Date

    /// Time of day for today, short date for older.
    private var syncedText: String {
        if Calendar.current.isDate(syncedAt, inSameDayAs: now) {
            return syncedAt.formatted(date: .omitted, time: .shortened)
        }
        return syncedAt.formatted(.dateTime.month(.abbreviated).day())
    }

    var body: some View {
        HStack(spacing: 4) {
            Image(systemName: "icloud.slash")
            Text("Synced \(syncedText)")
                .lineLimit(1)
                .minimumScaleFactor(0.8)
        }
        .font(.caption2)
        .foregroundStyle(Color.orange)
    }
}
