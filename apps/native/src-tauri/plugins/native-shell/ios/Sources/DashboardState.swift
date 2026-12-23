import Foundation

/// What the Mac link is doing, as pushed by the web layer through `set_connection`.
enum DashboardConnection: Equatable {
  case connecting, ok, down
  init(raw: String) {
    switch raw { case "ok": self = .ok; case "down": self = .down; default: self = .connecting }
  }
}

/// The one thing the native dashboard shows. Loading, offline and genuinely empty never look alike.
enum DashboardScreenState: Equatable {
  /// No model yet and the Mac is not known to be unreachable: skeleton cards.
  case loading
  /// Nothing to show and the Mac is unreachable: explain it and offer "Try again".
  case offline
  /// A model arrived over a working link and has no projects, threads or boards.
  case empty
  /// A model to show. `offlineBanner` is true while the link is down (the last loaded content stays on screen).
  case content(offlineBanner: Bool)
}

extension DashboardModel {
  /// No projects, no waiting/recent/pinned threads, no Master Chief and no boards: nothing the user could open.
  var hasNothingToShow: Bool {
    projects.isEmpty && (needsYou ?? []).isEmpty && (recentThreads ?? []).isEmpty && (pinnedThreads ?? []).isEmpty
      && commander == nil && (boardLinks ?? []).isEmpty && (globalBoards ?? []).isEmpty
      && (projectGroups ?? []).allSatisfy { ($0.boards ?? []).isEmpty }
  }
}

enum DashboardStateSelector {
  /// (model?, connection) -> state. An empty model received while the link is down is not proof the account is empty
  /// (it can be a cached or half-loaded snapshot), so it reads as offline rather than "nothing here".
  static func select(model: DashboardModel?, connection: DashboardConnection) -> DashboardScreenState {
    guard let model else { return connection == .down ? .offline : .loading }
    if model.hasNothingToShow { return connection == .down ? .offline : .empty }
    return .content(offlineBanner: connection == .down)
  }
}
