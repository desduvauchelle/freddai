import AppIntents
import WidgetKit

struct BoardEntity: AppEntity {
    static var typeDisplayRepresentation: TypeDisplayRepresentation = "Board"
    static var defaultQuery = BoardEntityQuery()

    var id: String
    var title: String
    var scopeLabel: String?

    var displayRepresentation: DisplayRepresentation {
        if let scopeLabel, !scopeLabel.isEmpty {
            return DisplayRepresentation(title: "\(title)", subtitle: "\(scopeLabel)")
        }
        return DisplayRepresentation(title: "\(title)")
    }

    init(id: String, title: String, scopeLabel: String?) {
        self.id = id
        self.title = title
        self.scopeLabel = scopeLabel
    }

    init(_ board: WidgetBoard) {
        self.init(id: board.id, title: board.title, scopeLabel: board.scopeLabel)
    }
}

struct BoardEntityQuery: EntityQuery, EntityStringQuery {
    private func all() -> [BoardEntity] {
        (WidgetBoardsStore.load()?.boards ?? []).map(BoardEntity.init)
    }

    func entities(for identifiers: [String]) async throws -> [BoardEntity] {
        let boards = all()
        // An id missing from the snapshot (board removed) still resolves, to a placeholder, so the widget keeps
        // the selection and shows "no longer available" instead of falling back to the first board.
        return identifiers.map { id in
            boards.first { $0.id == id } ?? BoardEntity(id: id, title: "Board", scopeLabel: nil)
        }
    }

    func entities(matching string: String) async throws -> [BoardEntity] {
        let needle = string.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !needle.isEmpty else { return all() }
        return all().filter { $0.title.localizedCaseInsensitiveContains(needle) }
    }

    func suggestedEntities() async throws -> [BoardEntity] {
        all()
    }

    func defaultResult() async -> BoardEntity? {
        all().first
    }
}

struct SelectBoardIntent: WidgetConfigurationIntent {
    static var title: LocalizedStringResource = "Select Board"
    static var description = IntentDescription("Choose which Freddai board this widget shows.")

    @Parameter(title: "Board")
    var board: BoardEntity?

    @Parameter(
        title: "Hide details",
        description: "Shows only the board name and status, for boards with sensitive content.",
        default: false
    )
    var hideDetails: Bool

    init() {}

    init(board: BoardEntity?, hideDetails: Bool = false) {
        self.board = board
        self.hideDetails = hideDetails
    }
}
