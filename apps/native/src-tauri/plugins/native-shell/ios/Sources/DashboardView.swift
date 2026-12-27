import UIKit
import AVFoundation
import os.log

struct DashboardModel: Decodable, Equatable {
  struct RecentThread: Decodable, Equatable { let id: String; let title: String; var status: String? = nil; var unread: Bool? = nil }
  struct Project: Decodable, Equatable {
    let id: String; let name: String; let color: String; let assistant: String
    let activity: String; let model: String; let canStart: Bool
    var hidden: Bool? = nil
    var pinned: Bool? = nil
    var recent: [RecentThread]? = nil
    /// Threads this project's manager has waiting on the owner. Absent from older web bundles: treated as 0.
    var managerWaiting: Int? = nil
    /// Boards scoped to this project (card footer). Absent from older web bundles.
    var boards: [BoardLink]? = nil
  }
  struct NeedsYouThread: Decodable, Equatable { let id: String; let title: String; let project: String; var projectName: String? = nil; var projectColor: String? = nil; var status: String? = nil; var unread: Bool? = nil }
  var needsYou: [NeedsYouThread]?
  var recentThreads: [NeedsYouThread]?
  var pinnedThreads: [NeedsYouThread]?
  /// `boards` are the workspace's boards (shown under its heading); absent for the Pinned/Other groups and from older web bundles.
  struct ProjectGroup: Decodable, Equatable { let id: String; let name: String?; let projects: [String]; var boards: [BoardLink]? = nil }
  struct Workspace: Decodable, Equatable { let id: String; let name: String }
  var workspaces: [Workspace]?
  var projectGroups: [ProjectGroup]?
  struct Summary: Decodable, Equatable {
    let date: String; let label: String; let text: String; let action: String?; let busy: Bool
  }
  /// Master Chief cluster shown above the project cards.
  struct Commander: Decodable, Equatable {
    let id: String; let name: String
    let needsYou: Int; let running: Int; let doneToday: Int

    private enum CodingKeys: String, CodingKey { case id, name, needsYou, running, doneToday }
    init(from decoder: Decoder) throws {
      let values = try decoder.container(keyedBy: CodingKeys.self)
      id = try values.decode(String.self, forKey: .id)
      name = try values.decode(String.self, forKey: .name)
      // Counts can be absent/null while an older paired host refreshes its state.
      needsYou = try values.decodeIfPresent(Int.self, forKey: .needsYou) ?? 0
      running = try values.decodeIfPresent(Int.self, forKey: .running) ?? 0
      doneToday = try values.decodeIfPresent(Int.self, forKey: .doneToday) ?? 0
    }
  }
  var commander: Commander?
  struct Stats: Decodable, Equatable {
    struct Tile: Decodable, Equatable { var label: String?; var value: String?; var delta: String?; var trend: String?; var series: [Double]? }
    struct Grid: Decodable, Equatable { var title: String?; var total: String?; var weeks: [[Int]]? }
    struct Hours: Decodable, Equatable { var title: String?; var total: String?; var values: [Double]?; var peak: Double?; var firstLabel: String?; var lastLabel: String? }
    struct Extra: Decodable, Equatable { var label: String?; var value: String? }
    var comparison: String?
    var tiles: [Tile]?
    var grid: Grid?
    var hours: Hours?
    var extras: [Extra]?
    var note: String?
  }
  var stats: Stats?
  var model: String?
  var difficulty: String?
  var hasControls: Bool?
  var showHiddenProjects: Bool?
  /// Per-device view options owned by the web layer. Absent from older web bundles: treated as 3 / false.
  struct ViewOptions: Decodable, Equatable { var threadsPerProject: Int? = nil; var showHidden: Bool? = nil }
  var viewOptions: ViewOptions?
  /// The page's workspace/project filter. `selected` is an option id (`all`, `ws:<id>`, `project:<id>`); absent from older web bundles (no menu is drawn).
  /// `group` (project options): the workspace name the project is listed under in the picker, "" for none; absent from older web bundles.
  struct ScopeOption: Decodable, Equatable { let id: String; let label: String; let kind: String; var group: String? = nil }
  struct Scope: Decodable, Equatable { let selected: String; let options: [ScopeOption] }
  var scope: Scope?
  var workspaceName: String?
  private enum CodingKeys: String, CodingKey { case workspaces, stats, showHiddenProjects, viewOptions, scope, model, difficulty, hasControls, projectGroups, commander, needsYou, recentThreads, pinnedThreads, summaries, schedules, scout, boards, boardLinks, globalBoards, boardsError, showAndTell, message, expanded, workspaceHeight, connected, busy, agent, projects; case workspaceName = "workspace" }
  /// A global board opened from the home screen in a sheet. `updated` is preformatted ("Updated 20 minutes ago"); `status` is ok, refreshing or failed.
  struct BoardLink: Decodable, Equatable { let id: String; let title: String; var updated: String? = nil; var status: String? = nil }
  var boardLinks: [BoardLink]?
  /// Global boards (same list as `boardLinks`; older web bundles only send `boardLinks`).
  var globalBoards: [BoardLink]?
  /// Why the board list could not be loaded; shown as a visible row, never hidden.
  var boardsError: String?
  var summaries: [Summary]?
  var schedules: Bool?
  var scout: Bool?
  var boards: Bool?
  var showAndTell: Bool?
  var message: String?
  var workspaceHeight: Double?
  var expanded: Bool?
  let connected: Bool; let busy: Bool; let agent: String; let projects: [Project]
}
/// 7-row contribution grid; `weeks[w][d]` is a level 0-4, -1 = blank (future) cell.
final class StatsGridView: UIView {
  private let weeks: [[Int]]
  init(weeks: [[Int]]) {
    self.weeks = weeks
    super.init(frame: .zero)
    backgroundColor = .clear; contentMode = .redraw
    heightAnchor.constraint(equalTo: widthAnchor, multiplier: 7.0 / CGFloat(max(weeks.count, 1))).isActive = true
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) unsupported") }
  override func draw(_ rect: CGRect) {
    guard !weeks.isEmpty else { return }
    let gap: CGFloat = 2, count = CGFloat(weeks.count)
    let cell = max(1, min((bounds.width - (count - 1) * gap) / count, (bounds.height - 6 * gap) / 7))
    let accent = tintColor.resolvedColor(with: traitCollection)
    let alphas: [CGFloat] = [0, 0.3, 0.5, 0.75, 1]
    for (w, days) in weeks.enumerated() {
      for (d, level) in days.prefix(7).enumerated() where level >= 0 {
        let color = level == 0 ? UIColor.secondarySystemFill.resolvedColor(with: traitCollection) : accent.withAlphaComponent(alphas[min(level, 4)])
        color.setFill()
        UIBezierPath(roundedRect: CGRect(x: CGFloat(w) * (cell + gap), y: CGFloat(d) * (cell + gap), width: cell, height: cell), cornerRadius: min(2, cell / 4)).fill()
      }
    }
  }
}

/// Bottom-aligned bars scaled by `peak`.
final class StatsBarsView: UIView {
  private let values: [Double]; private let peak: Double; private let spacing: CGFloat; private let minHeight: CGFloat
  init(values: [Double], peak: Double, spacing: CGFloat, minHeight: CGFloat) {
    self.values = values; self.peak = peak > 0 ? peak : 1; self.spacing = spacing; self.minHeight = minHeight
    super.init(frame: .zero)
    backgroundColor = .clear; contentMode = .redraw
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) unsupported") }
  override func draw(_ rect: CGRect) {
    guard !values.isEmpty else { return }
    let count = CGFloat(values.count)
    let width = max(1, (bounds.width - (count - 1) * spacing) / count)
    let accent = tintColor.resolvedColor(with: traitCollection)
    for (i, value) in values.enumerated() {
      let height = max(minHeight, CGFloat(min(max(value / peak, 0), 1)) * bounds.height)
      (value > 0 ? accent : UIColor.secondarySystemFill.resolvedColor(with: traitCollection)).setFill()
      UIBezierPath(roundedRect: CGRect(x: CGFloat(i) * (width + spacing), y: bounds.height - height, width: width, height: height), cornerRadius: min(1.5, width / 2)).fill()
    }
  }
}

/// A plain tappable control (not a UIButton) that tints its background while pressed. Board rows use it instead of a UIButton.Configuration update handler, which re-creates button subviews during layout-margin propagation.
final class BoardTapButton: UIControl {
  var restingColor: UIColor = .clear { didSet { backgroundColor = isHighlighted ? DashboardView.rowHighlight : restingColor } }
  override var isHighlighted: Bool { didSet { backgroundColor = isHighlighted ? DashboardView.rowHighlight : restingColor } }
}

struct DashboardActionPayload: Encodable {
  let action: String
  var project: String = ""
  var assistant: String = ""
  var thread: String? = nil
  var path: String? = nil
  /// `true` = transcribe and send as a new task, staying on the dashboard.
  var send: Bool? = nil
  var workspace: String? = nil
  /// `set-threads-per-project`: the chosen count (0 to 10).
  var value: Int? = nil
  /// `scope`: the chosen option id (`all`, `ws:<id>`, `project:<id>`).
  var scopeId: String? = nil
}

/// Microphone-anchored recording surface for the dashboard. Mirrors the composer: waveform capsule with
/// an X at its leading edge and a send cue that grows as the finger slides up.
final class DashboardRecordingBar: UIView {
  let destination = UILabel()
  let pill = RecordingStatusLabel()
  let cancelButton = UIButton(type: .system)
  let sendCue = UIButton(type: .system)
  private(set) var presented = false

  override init(frame: CGRect) {
    super.init(frame: frame)
    accessibilityIdentifier = "dashboard-recording-bar"
    backgroundColor = .clear
    layer.shadowColor = UIColor.black.cgColor; layer.shadowOpacity = 0.12; layer.shadowRadius = 10; layer.shadowOffset = CGSize(width: 0, height: -2)
    isHidden = true; alpha = 0
    destination.font = .preferredFont(forTextStyle: .caption1); destination.adjustsFontForContentSizeCategory = true
    destination.textColor = .secondaryLabel; destination.textAlignment = .center
    destination.accessibilityIdentifier = "dashboard-recording-destination"
    pill.textAlignment = .center; pill.numberOfLines = 1
    pill.font = UIFontMetrics(forTextStyle: .subheadline).scaledFont(for: .monospacedDigitSystemFont(ofSize: 13, weight: .regular))
    pill.adjustsFontForContentSizeCategory = true; pill.textColor = .label
    pill.isUserInteractionEnabled = false; pill.showWaveform = true; pill.text = "0:00"
    cancelButton.setImage(UIImage(systemName: "xmark"), for: .normal)
    cancelButton.accessibilityLabel = "Cancel recording"; cancelButton.accessibilityIdentifier = "recording-cancel"
    cancelButton.layer.cornerRadius = 22
    sendCue.setImage(UIImage(systemName: "arrow.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 19, weight: .semibold)), for: .normal)
    sendCue.accessibilityLabel = "Send recording"; sendCue.accessibilityIdentifier = "recording-send-cue"
    sendCue.layer.cornerRadius = 22
    sendCue.layer.shadowColor = UIColor.black.cgColor; sendCue.layer.shadowOpacity = 0.12; sendCue.layer.shadowRadius = 8; sendCue.layer.shadowOffset = CGSize(width: 0, height: 3)
    for view in [destination, pill, cancelButton, sendCue] as [UIView] { view.translatesAutoresizingMaskIntoConstraints = false; addSubview(view) }
    NSLayoutConstraint.activate([
      destination.bottomAnchor.constraint(equalTo: pill.topAnchor, constant: -8),
      destination.leadingAnchor.constraint(equalTo: pill.leadingAnchor), destination.trailingAnchor.constraint(equalTo: pill.trailingAnchor),
      pill.bottomAnchor.constraint(equalTo: safeAreaLayoutGuide.bottomAnchor, constant: -12),
      pill.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16),
      pill.widthAnchor.constraint(equalToConstant: 224),
      pill.heightAnchor.constraint(equalToConstant: 44),
      cancelButton.leadingAnchor.constraint(equalTo: pill.leadingAnchor), cancelButton.centerYAnchor.constraint(equalTo: pill.centerYAnchor),
      cancelButton.widthAnchor.constraint(equalToConstant: 44), cancelButton.heightAnchor.constraint(equalToConstant: 44),
      sendCue.trailingAnchor.constraint(equalTo: trailingAnchor, constant: -16), sendCue.bottomAnchor.constraint(equalTo: pill.topAnchor, constant: -20),
      sendCue.widthAnchor.constraint(equalToConstant: 44), sendCue.heightAnchor.constraint(equalToConstant: 44),
    ])
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) unsupported") }

  /// Height without the bottom safe area.
  static let contentHeight: CGFloat = 132

  private var followLifted: [UIView] = []
  private var cancelLifted: [UIView] = []
  func update(active: Bool, destination name: String, sendProgress: CGFloat = 0, cancelProgress: CGFloat = 0, fingerInWindow finger: CGPoint? = nil) {
    destination.text = "To " + name
    pill.showWaveform = active; pill.setNeedsDisplay()
    let accent = tintColor.resolvedColor(with: traitCollection)
    sendCue.backgroundColor = UIColor.secondarySystemGroupedBackground.mixed(with: accent, amount: max(0, min(1, sendProgress)))
    sendCue.tintColor = UIColor.label.mixed(with: .white, amount: max(0, min(1, sendProgress)))
    let send = max(0, min(1, sendProgress)), scale = 1 + send
    let cancel = active ? max(0, min(1, cancelProgress)) : 0
    if active && !Motion.reduced && finger != nil && send > 0 && cancel == 0, let finger = finger {
      followLifted = RecordingSwipe.liftForFollow(sendCue, already: followLifted)
      let t = RecordingSwipe.followTranslation(for: sendCue, fingerInWindow: finger, sendProgress: send)
      let railScale = RecordingSwipe.followScale(for: sendCue, progress: send)
      sendCue.transform = CGAffineTransform(translationX: t.x, y: t.y).scaledBy(x: railScale, y: railScale)
    } else {
      if !followLifted.isEmpty { RecordingSwipe.restoreAfterFollow(sendCue, lifted: followLifted); followLifted = [] }
      sendCue.transform = CGAffineTransform(translationX: 0, y: Motion.reduced ? 0 : -8 * send).scaledBy(x: scale, y: scale)
    }
    cancelButton.tintColor = UIColor.label.resolvedColor(with: traitCollection).mixed(with: UIColor.systemRed.resolvedColor(with: traitCollection), amount: cancel)
    cancelButton.backgroundColor = UIColor.systemRed.withAlphaComponent(0.15 * cancel)
    if active && !Motion.reduced && cancel > 0, let finger = finger {
      cancelLifted = RecordingSwipe.liftForFollow(cancelButton, already: cancelLifted)
      let t = RecordingSwipe.followTranslation(for: cancelButton, fingerInWindow: finger, sendProgress: cancel, axis: .horizontal)
      cancelButton.transform = CGAffineTransform(translationX: t.x, y: t.y).scaledBy(x: 1 + 0.5 * cancel, y: 1 + 0.5 * cancel)
    } else {
      RecordingSwipe.restoreAfterFollow(cancelButton, lifted: cancelLifted); cancelLifted = []
      cancelButton.transform = CGAffineTransform(scaleX: 1 + 0.5 * cancel, y: 1 + 0.5 * cancel)
    }
    guard presented != active else { return }
    presented = active
    if active {
      isHidden = false
      if !Motion.reduced { transform = CGAffineTransform(translationX: 0, y: 40) }
      Motion.animate { self.alpha = 1; self.transform = .identity }
    } else {
      // Exits are faster than enters: 0.16s ease-in.
      let finish: (Bool) -> Void = { [weak self] _ in
        guard let self = self, !self.presented else { return }
        self.isHidden = true
      }
      if Motion.reduced {
        Motion.animate({ self.alpha = 0; self.transform = .identity }, completion: finish)
      } else {
        UIView.animate(withDuration: 0.16, delay: 0, options: [.curveEaseIn, .allowUserInteraction, .beginFromCurrentState],
                       animations: { self.alpha = 0; self.transform = .identity }, completion: finish)
      }
    }
  }
  func tick(elapsed: TimeInterval, level: CGFloat) {
    let total = Int(elapsed)
    pill.text = String(format: "%d:%02d", total / 60, total % 60)
    pill.elapsed = elapsed; pill.level = level; pill.setNeedsDisplay()
  }
}

/// Rounded translucent card with a hairline border; content is pinned to the top by its owner.
final class DashboardCardView: UIView, UIContextMenuInteractionDelegate {
  var workspaceActions: [UIMenuElement] = []
  var visibilityAction: (() -> Void)?
  var hiddenProject = false
  var pinnedProject = false
  var pinAction: (() -> Void)?
  /// Buttons whose long-press must never open the card menu (mic, create), and the live recording check.
  var menuExcludedViews: [UIView] = []
  /// First item of the long-press menu; nil hides it.
  var managerAction: (() -> Void)?
  var isRecordingActive: () -> Bool = { false }
  static let menuExclusionOutset: CGFloat = 12
  /// Pure decision: the card menu opens only when no recording is active and the point is outside every excluded frame (grown by the outset).
  static func menuAllowed(at point: CGPoint, excluded: [CGRect], recording: Bool) -> Bool {
    if recording { return false }
    return !excluded.contains { $0.insetBy(dx: -menuExclusionOutset, dy: -menuExclusionOutset).contains(point) }
  }
  func contextMenuInteraction(_ interaction: UIContextMenuInteraction, configurationForMenuAtLocation location: CGPoint) -> UIContextMenuConfiguration? {
    guard visibilityAction != nil else { return nil }
    let frames = menuExcludedViews.filter { $0.window != nil }.map { convert($0.bounds, from: $0) }
    guard Self.menuAllowed(at: location, excluded: frames, recording: isRecordingActive()) else {
      NSLog("[dashboard-mic] card menu suppressed at (%.0f,%.0f) recording=%d", location.x, location.y, isRecordingActive() ? 1 : 0)
      return nil
    }
    return UIContextMenuConfiguration(identifier: nil, previewProvider: nil) { [weak self] _ in self?.buildMenu() }
  }
  /// The long-press menu: pin, hide, then workspace actions. Internal so layout tests can inspect it.
  func buildMenu() -> UIMenu {
    let pin = UIAction(title: pinnedProject ? "Unpin project" : "Pin project", image: UIImage(systemName: pinnedProject ? "pin.slash" : "pin")) { [weak self] _ in self?.pinAction?() }
    let manager = managerAction.map { open in UIAction(title: "Manager", image: UIImage(systemName: "briefcase")) { _ in open() } }
    return UIMenu(children: (manager.map { [$0] } ?? []) + [pin, UIAction(title: hiddenProject ? "Unhide project" : "Hide project", image: UIImage(systemName: hiddenProject ? "eye" : "eye.slash")) { [weak self] _ in self?.visibilityAction?() }] + workspaceActions)
  }
  override init(frame: CGRect) {
    super.init(frame: frame)
    backgroundColor = UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.045) : UIColor(white: 0, alpha: 0.035) }
    layer.cornerRadius = 12; layer.cornerCurve = .continuous
    addInteraction(UIContextMenuInteraction(delegate: self))
    accessibilityIdentifier = "dashboard-card"
    updateBorder()
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) unsupported") }
  private func updateBorder() {
    let border = UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.08) : UIColor(white: 0, alpha: 0.08) }
    layer.borderColor = border.resolvedColor(with: traitCollection).cgColor
    layer.borderWidth = 1 / max(traitCollection.displayScale, 1)
  }
  override func traitCollectionDidChange(_ previous: UITraitCollection?) { super.traitCollectionDidChange(previous); updateBorder() }
}

/// Floating "N need you" capsule pinned above the bottom safe area; tapping grows it upward, in place, into a scrollable list of waiting threads.
final class NeedsYouTrayView: UIView {
  /// Height 44 capsule + 12 gap above the safe area + 12 breathing room, as a constant scroll inset.
  static let reservedBottomInset: CGFloat = 68
  private static let capsuleHeight: CGFloat = 44
  private static let bottomGap: CGFloat = 12
  var makeRow: ((DashboardModel.NeedsYouThread, @escaping () -> Void) -> UIButton)?
  var onSelect: ((DashboardModel.NeedsYouThread) -> Void)?
  var onExpandedChange: ((Bool) -> Void)?
  private(set) var expanded = false
  /// Extra distance above the bottom safe area while the full-width recording bar occupies the bottom edge.
  private(set) var bottomLift: CGFloat = 0
  func setBottomLift(_ value: CGFloat, animated: Bool) {
    guard value != bottomLift else { return }
    bottomLift = value
    setNeedsLayout()
    if animated { Motion.animate { self.layoutIfNeeded() } }
  }
  private var threads: [DashboardModel.NeedsYouThread] = []
  private var shown = false
  private let catcher = UIControl()
  private let panel = UIVisualEffectView(effect: UIBlurEffect(style: .systemThickMaterial))
  private let shadow = UIView()
  private let header = UIControl()
  private let dot = UIView()
  private let label = UILabel()
  private let chevron = UIImageView(image: UIImage(systemName: "chevron.up", withConfiguration: UIImage.SymbolConfiguration(pointSize: 12, weight: .bold)))
  private let scroll = UIScrollView()
  private let list = UIStackView()

  override init(frame: CGRect) {
    super.init(frame: frame)
    alpha = 0; isHidden = true
    catcher.isHidden = true
    catcher.addTarget(self, action: #selector(toggle), for: .touchUpInside)
    catcher.accessibilityElementsHidden = true
    addSubview(catcher)
    shadow.layer.shadowColor = UIColor.black.cgColor
    shadow.layer.shadowOpacity = 0.18; shadow.layer.shadowRadius = 12; shadow.layer.shadowOffset = CGSize(width: 0, height: 4)
    shadow.isUserInteractionEnabled = false
    addSubview(shadow)
    panel.clipsToBounds = true
    addSubview(panel)
    dot.backgroundColor = .systemOrange; dot.layer.cornerRadius = 4
    label.font = DashboardView.scaled(15, .semibold, .subheadline); label.textColor = .label
    label.adjustsFontForContentSizeCategory = true
    chevron.tintColor = .secondaryLabel; chevron.contentMode = .center
    for v in [dot, label, chevron] { v.isUserInteractionEnabled = false; header.addSubview(v) }
    header.accessibilityIdentifier = "dashboard-needs-you-tray"
    header.accessibilityTraits = .button
    header.addTarget(self, action: #selector(toggle), for: .touchUpInside)
    panel.contentView.addSubview(scroll)
    panel.contentView.addSubview(header)
    scroll.alwaysBounceVertical = false; scroll.showsVerticalScrollIndicator = true
    list.axis = .vertical; list.spacing = 0
    list.accessibilityIdentifier = "dashboard-needs-you"
    list.translatesAutoresizingMaskIntoConstraints = false
    scroll.addSubview(list)
    NSLayoutConstraint.activate([
      list.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor, constant: 8),
      list.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor, constant: -8),
      list.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor, constant: 4),
      list.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
      list.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor, constant: -16),
    ])
    scroll.alpha = 0
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) unsupported") }

  func update(_ new: [DashboardModel.NeedsYouThread]) {
    let changed = new.map { $0.id + ($0.title) + ($0.projectName ?? "") } != threads.map { $0.id + ($0.title) + ($0.projectName ?? "") }
    threads = new
    let count = new.count
    label.text = count == 1 ? "1 needs you" : "\(count) need you"
    header.accessibilityLabel = "\(count) need you"
    header.accessibilityHint = expanded ? "Hides waiting threads" : "Shows waiting threads"
    if changed {
      list.arrangedSubviews.forEach { $0.removeFromSuperview() }
      for thread in new {
        guard let row = makeRow?(thread, { [weak self] in self?.setExpanded(false); self?.onSelect?(thread) }) else { continue }
        list.addArrangedSubview(row)
      }
    }
    if count == 0 && expanded { setExpanded(false, animated: false) }
    setShown(count > 0)
    setNeedsLayout()
  }

  private func setShown(_ show: Bool) {
    guard show != shown else { return }
    shown = show
    if Motion.reduced {  // Reduce Motion: appear and disappear instantly, no fade or scale
      layer.removeAllAnimations()
      isHidden = !show; alpha = show ? 1 : 0
      panel.transform = .identity; shadow.transform = .identity
      if show { layoutIfNeeded() }
      return
    }
    if show {
      isHidden = false
      layoutIfNeeded()
      alpha = 0; panel.transform = Motion.reduced ? .identity : CGAffineTransform(scaleX: 0.9, y: 0.9)
      shadow.transform = panel.transform
      UIView.animate(withDuration: 0.2, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState]) {
        self.alpha = 1; self.panel.transform = .identity; self.shadow.transform = .identity
      }
    } else {
      UIView.animate(withDuration: 0.15, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState], animations: { self.alpha = 0 }) { _ in
        if !self.shown { self.isHidden = true }
      }
    }
  }

  #if DEBUG
  func logScroll(_ tag: String) {
    guard let s = superview as? UIScrollView else { return }
    DebugLog.shell("needs-you-tray \(tag): offsetY=\(s.contentOffset.y) contentH=\(s.contentSize.height) insetBottom=\(s.contentInset.bottom) scrollEnabled=\(s.isScrollEnabled)")
  }
  #endif
  @objc private func toggle() { setExpanded(!expanded) }
  func setExpanded(_ value: Bool, animated: Bool = true) {
    guard value != expanded else { return }
    #if DEBUG
    logScroll("before \(value ? "expand" : "collapse")")
    defer { logScroll("after \(value ? "expand" : "collapse")") }
    #endif
    expanded = value
    catcher.isHidden = !value
    header.accessibilityHint = value ? "Hides waiting threads" : "Shows waiting threads"
    onExpandedChange?(value)
    let changes = {
      self.chevron.transform = value ? CGAffineTransform(rotationAngle: .pi) : .identity
      self.scroll.alpha = value ? 1 : 0
      self.setNeedsLayout(); self.layoutIfNeeded()
    }
    if animated { Motion.animate(changes) } else { changes() }
    UIAccessibility.post(notification: .layoutChanged, argument: nil)
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard shown, !isHidden else { return nil }
    if expanded { return super.hitTest(point, with: event) }
    return panel.frame.contains(point) ? super.hitTest(point, with: event) : nil
  }
  override func accessibilityPerformEscape() -> Bool { guard expanded else { return false }; setExpanded(false); return true }

  override func layoutSubviews() {
    super.layoutSubviews()
    catcher.frame = bounds
    let capsule = Self.capsuleHeight
    let safeBottom = superview?.safeAreaInsets.bottom ?? safeAreaInsets.bottom
    let bottom = bounds.height - safeBottom - bottomLift - Self.bottomGap
    var content = CGSize.zero
    content.width = ceil(label.sizeThatFits(CGSize(width: 400, height: capsule)).width)
    let collapsedWidth = 16 + 8 + 8 + content.width + 10 + 14 + 16
    let width: CGFloat, height: CGFloat
    if expanded {
      width = min(420, max(collapsedWidth, bounds.width - 32))
      let listHeight = list.systemLayoutSizeFitting(CGSize(width: width - 16, height: 0), withHorizontalFittingPriority: .required, verticalFittingPriority: .fittingSizeLevel).height + 4
      height = min(capsule + listHeight + 4, max(capsule + 88, bounds.height * 0.5))
    } else {
      width = collapsedWidth; height = capsule
    }
    let frame = CGRect(x: (bounds.width - width) / 2, y: bottom - height, width: width, height: height)
    panel.frame = frame
    panel.layer.cornerRadius = expanded ? 22 : capsule / 2
    panel.layer.cornerCurve = .continuous
    shadow.frame = frame
    shadow.layer.cornerRadius = panel.layer.cornerRadius
    shadow.layer.shadowPath = UIBezierPath(roundedRect: shadow.bounds, cornerRadius: panel.layer.cornerRadius).cgPath
    header.frame = CGRect(x: 0, y: height - capsule, width: width, height: capsule)
    let headerContent = 8 + 8 + content.width + 10 + 14
    let startX = (width - headerContent) / 2
    dot.frame = CGRect(x: startX, y: (capsule - 8) / 2, width: 8, height: 8)
    label.frame = CGRect(x: startX + 16, y: 0, width: content.width, height: capsule)
    chevron.frame = CGRect(x: startX + 16 + content.width + 10, y: 0, width: 14, height: capsule)
    scroll.frame = CGRect(x: 0, y: 0, width: width, height: max(0, height - capsule))
  }
}

/// One native scroll surface; only the virtual workspace is embedded web content.
final class DashboardView: UIScrollView {
  var onAction: ((DashboardActionPayload) -> Void)?
  var onError: ((String) -> Void)?
  /// "Try again" on the offline state: same retry as the web connection banner (the shell forwards it as `connectionRetry`).
  var onRetry: (() -> Void)?
  private let stack = UIStackView()
  let workspace = UIView()
  private var workspaceHeight: NSLayoutConstraint!
  private var openSummaries: Set<String> = []
  private var model: DashboardModel?
  private var connection: DashboardConnection = .connecting
  /// The state `render()` last drew; lets a connection change skip the rebuild when nothing visible would change.
  private var renderedState: DashboardScreenState?
  private var renderedColumns = 0
  /// Ordered project ids of the cards last rendered; the rise-in plays only when this changes.
  private var renderedCardIds: [String] = []
  private var voiceReady = false
  private let recorder = VoiceRecorder()
  private var active: DashboardModel.Project?
  private weak var mic: UIButton?
  private var pressing = false
  private var generation = 0
  private var awaitingTranscript = false
  private let bar = DashboardRecordingBar()
  /// Floating "Needs you" capsule/card; overlays the page, never part of the stack, so waiting threads cannot shift the layout.
  private let tray = NeedsYouTrayView()
  private var trayWaiting: [DashboardModel.NeedsYouThread] = []
  private func syncTray() { tray.update(trayWaiting) }
  private weak var recordingAnchor: UIView?
  private var recording = false
  private var downAt: TimeInterval = 0
  private var micOrigin = CGPoint.zero
  private var sendArmed = false, cancelArmed = false
  private var sendProgress: CGFloat = 0, cancelProgress: CGFloat = 0
  private let feedback = UIImpactFeedbackGenerator(style: .medium)
  private var observers: [NSObjectProtocol] = []

  override init(frame: CGRect) {
    super.init(frame: frame)
    accessibilityIdentifier = "dashboard-scroll"
    workspace.accessibilityIdentifier = "dashboard-workspace"
    workspaceHeight = workspace.heightAnchor.constraint(equalToConstant: 240)
    workspaceHeight.isActive = true
    alwaysBounceVertical = true
    delaysContentTouches = false
    stack.axis = .vertical; stack.spacing = 12
    stack.translatesAutoresizingMaskIntoConstraints = false
    addSubview(stack)
    NSLayoutConstraint.activate([
      stack.leadingAnchor.constraint(equalTo: contentLayoutGuide.leadingAnchor, constant: 20),
      stack.trailingAnchor.constraint(equalTo: contentLayoutGuide.trailingAnchor, constant: -20),
      stack.topAnchor.constraint(equalTo: contentLayoutGuide.topAnchor, constant: 16),
      stack.bottomAnchor.constraint(equalTo: contentLayoutGuide.bottomAnchor, constant: -24),
      stack.widthAnchor.constraint(equalTo: frameLayoutGuide.widthAnchor, constant: -40),
    ])
    // Constant room under the last row for the floating tray (always present, so the layout never changes when the tray appears).
    contentInset.bottom = NeedsYouTrayView.reservedBottomInset
    verticalScrollIndicatorInsets.bottom = 0
    tray.makeRow = { [weak self] thread, onTap in
      self?.threadRow(thread, identifier: "dashboard-needs-you", defaultStatus: "waiting", forceStatus: true, onTap: onTap) ?? UIButton()
    }
    tray.onSelect = { [weak self] thread in
      self?.onAction?(DashboardActionPayload(action: "thread", project: thread.project, thread: thread.id))
    }
    // Not isScrollEnabled: turning it off drops the automatic top inset adjustment and jumps the page (offset -116 -> 0).
    tray.onExpandedChange = { [weak self] expanded in self?.panGestureRecognizer.isEnabled = !expanded }
    addSubview(tray)
    addSubview(bar)
    bar.cancelButton.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
    bar.sendCue.addTarget(self, action: #selector(sendTapped), for: .touchUpInside)
    recorder.onTick = { [weak self] seconds in
      guard let self = self, self.recording else { return }
      self.mic?.accessibilityValue = "\(Int(seconds)) seconds — " + (self.pressing ? "Release to send" : "Tap Send or Cancel")
      self.bar.tick(elapsed: seconds, level: self.recorder.level)
    }
    recorder.onLimit = { [weak self] in self?.finish(cancel: false) }
    for name in [UIApplication.willResignActiveNotification, AVAudioSession.interruptionNotification] {
      observers.append(NotificationCenter.default.addObserver(forName: name, object: nil, queue: .main) { [weak self] _ in self?.cancelRecording() })
    }
  }
  @objc private func cancelTapped() { cancelRecording() }
  @objc private func sendTapped() { finish(cancel: false) }
  /// Coming back from hidden: UIKit skipped layout while hidden (see layoutSubviews), so ask for it again.
  override var isHidden: Bool { didSet { if oldValue && !isHidden { setNeedsLayout() } } }
  override func layoutSubviews() {
    // While a sheet (a Board, a thread) is presented the shell hides this view, but UIKit still lays it out from inside the presentation's
    // alongside animation, which can run nested inside UIKit's own layout-margins walk over this view's subviews (a UIButton's margin update opens a
    // UIView animation, which fires the sheet's layoutBelowIfNeeded). UIScrollView.layoutSubviews then removes its private `_UITouchPassthroughView`
    // subviews mid-walk and UIKit raises NSRangeException "index 4 beyond bounds [0 .. 3]" in layout margins. A hidden dashboard needs no layout.
    guard !isHidden else { return }
    // The web map reports its aspect-correct height, including its controls.
    let workspaceTargetHeight = CGFloat(model?.workspaceHeight ?? 240)
    if workspaceHeight.constant != workspaceTargetHeight { workspaceHeight.constant = workspaceTargetHeight }
    super.layoutSubviews()
    if !isHidden && active == nil && columns != renderedColumns { render() }
    let height = DashboardRecordingBar.contentHeight
    if let anchor = recordingAnchor {
      let rect = anchor.convert(anchor.bounds, to: self)
      let width = min(256, bounds.width)
      let x = min(max(bounds.minX, rect.midX - width + 38), bounds.maxX - width)
      let top = bounds.minY + safeAreaInsets.top + 8
      let above = rect.minY - height - 8
      let y = max(top, min(above >= top ? above : rect.maxY + 8, bounds.maxY - safeAreaInsets.bottom - height - 8))
      bar.frame = CGRect(x: x, y: y, width: width, height: height)
    } else {
      let height = height + safeAreaInsets.bottom
      bar.frame = CGRect(x: bounds.minX, y: bounds.maxY - height, width: bounds.width, height: height)
    }
    tray.frame = bounds
    bringSubviewToFront(tray)
    bringSubviewToFront(bar)
  }
  /// Split view's pane: this view sits over the web view instead of containing it, and the office is drawn by the page underneath the (empty,
  /// see-through) `workspace`. Touches there go through to the page.
  var workspacePassthrough = false
  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    let hit = super.hitTest(point, with: event)
    guard workspacePassthrough, let hit, workspace.window != nil else { return hit }
    if hit === workspace || hit === workspace.superview || hit === self || hit === stack, workspace.convert(workspace.bounds, to: self).contains(point) { return nil }
    return hit
  }
  override func touchesShouldCancel(in view: UIView) -> Bool {
    // Let vertical drags that begin on a plain button scroll the dashboard.
    // Active microphone holds explicitly disable the pan recognizer instead.
    view is UIControl || super.touchesShouldCancel(in: view)
  }
  /// The picker's Projects section, one entry per heading in the order the options arrive (mirrors `scopeProjectGroups` in home-scope.ts).
  static func scopeProjectGroups(_ projects: [DashboardModel.ScopeOption]) -> [(heading: String, options: [DashboardModel.ScopeOption])] {
    let flat = projects.allSatisfy { ($0.group ?? "").isEmpty }
    var groups: [(heading: String, options: [DashboardModel.ScopeOption])] = []
    for option in projects {
      let heading = flat ? "Projects" : (option.group ?? "").isEmpty ? "Other projects" : option.group!
      if groups.last?.heading == heading { groups[groups.count - 1].options.append(option) } else { groups.append((heading, [option])) }
    }
    return groups
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) unsupported") }
  deinit { observers.forEach(NotificationCenter.default.removeObserver); recorder.cancel() }

  /// Per-device layout choice (not part of the shared app state), so it stays in UserDefaults and never goes through `onAction`.
  private static let columnsKey = "dashboard.projectColumns"
  private static var isPhone: Bool { UIDevice.current.userInterfaceIdiom == .phone }
  private static var columnChoices: ClosedRange<Int> { isPhone ? 1...2 : 1...5 }
  /// iPad default 3 matches the previous wide layout; phone default 2 matches the previous compact layout.
  private static var storedColumns: Int {
    let saved = UserDefaults.standard.integer(forKey: columnsKey)
    return columnChoices.contains(saved) ? saved : (isPhone ? 2 : 3)
  }
  /// Narrowest a project card may get before the chosen count is clamped down (stack margins 20+20, row gap 12).
  /// 150pt keeps a tile's title and status chips readable at default text size; the clamp also covers iPad split view and slide-over.
  private static let minCardWidth: CGFloat = 150
  private var columns: Int {
    if traitCollection.preferredContentSizeCategory.isAccessibilityCategory { return 1 }
    let fit = Int(((bounds.width - 40 + 12) / (Self.minCardWidth + 12)).rounded(.down))
    return max(1, min(Self.storedColumns, fit))
  }
  private func setColumns(_ n: Int) {
    guard n != Self.storedColumns else { return }
    UserDefaults.standard.set(n, forKey: Self.columnsKey)
    if active == nil { render() } else { setNeedsLayout() }
  }

  /// Link state from the web layer ("ok" / "down" / anything else = connecting). Re-renders only when the visible state changes.
  func setConnection(state: String, detail: String? = nil) {
    let next = DashboardConnection(raw: state)
    let nextDetail = detail?.isEmpty == false ? detail : nil
    guard next != connection || nextDetail != connectionDetail else { return }
    connection = next
    connectionDetail = nextDetail
    if active == nil, DashboardStateSelector.select(model: model, connection: next) != renderedState { render() }
  }
  /// Why the Mac is unreachable (the web banner's reason line); nil falls back to the generic network wording.
  private var connectionDetail: String?

  func apply(_ model: DashboardModel) {
    #if DEBUG
    // Simulator screenshots only: `simctl launch ... -dashboard-hold-model` never accepts a model, so the loading/offline placeholders can be photographed.
    if ProcessInfo.processInfo.arguments.contains("-dashboard-hold-model") { return }
    #endif
    // An identical model (the 1 s snapshot poll re-sends unchanged data) must not tear down and rebuild every card.
    let unchanged = self.model == model && renderedState != nil && !renderDirty
    #if DEBUG
    // Which top-level fields differ from the previous model (names only), so spurious rebuilds can be traced to their source.
    if !unchanged {
      let before: [String: String] = self.model.map { old in Dictionary(Mirror(reflecting: old).children.compactMap { c in c.label.map { ($0, "\(c.value)") } }, uniquingKeysWith: { first, _ in first }) } ?? [:]
      let changed = Mirror(reflecting: model).children.compactMap { c -> String? in
        guard let label = c.label else { return nil }
        return before[label] == "\(c.value)" ? nil : label
      }
      DebugLog.shell("dashboard apply changedFields=\(changed.isEmpty ? "none(renderDirty/first)" : changed.joined(separator: ","))")
    }
    #endif
    self.model = model
    var waiting = model.needsYou ?? []
    #if DEBUG
    // Simulator screenshots only: `simctl launch ... -needs-you-tray-count N` pads the tray to N fake waiting threads.
    if let at = ProcessInfo.processInfo.arguments.firstIndex(of: "-needs-you-tray-count"), at + 1 < ProcessInfo.processInfo.arguments.count,
       let n = Int(ProcessInfo.processInfo.arguments[at + 1]) {
      waiting = (0..<n).map { i in i < waiting.count ? waiting[i] : DashboardModel.NeedsYouThread(id: "debug-\(i)", title: "Debug waiting thread \(i + 1) with a fairly long title to test truncation", project: "debug", projectName: "Debug project", status: "waiting", unread: false) }
    }
    #endif
    trayWaiting = waiting
    syncTray()
    #if DEBUG
    for delay in [1.0, 3.0, 6.0] { DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [tray] in tray.logScroll("t+\(delay)s") } }
    if ProcessInfo.processInfo.arguments.contains("-needs-you-tray-expanded") { DispatchQueue.main.asyncAfter(deadline: .now() + 3.5) { [tray] in tray.logScroll("auto-expand path"); tray.setExpanded(true, animated: false) } }
    #endif
    setNeedsLayout()
    awaitingTranscript = model.busy
    if !model.connected || (active != nil && !model.projects.contains(where: { $0.id == active?.id && $0.canStart })) { cancelRecording() }
    // Snapshot refreshes must never replace the button tracking the user's finger.
    if active != nil { renderDirty = true } else if !unchanged { render() }
  }
  /// A model arrived while a finger was on a control, so the render was skipped; the next `apply` must not treat it as unchanged.
  private var renderDirty = false
  func setVoice(_ enabled: Bool) {
    voiceReady = enabled
    if !enabled { cancelRecording() }
    if active == nil { render() }
  }
  func cancelRecording() { finish(cancel: true) }

  private func button(_ title: String?, symbol: String? = nil, action: @escaping () -> Void) -> UIButton {
    var config = UIButton.Configuration.plain(); config.title = title; config.baseForegroundColor = .label; config.titleLineBreakMode = .byWordWrapping
    config.image = symbol.flatMap { UIImage(systemName: $0) }; config.imagePadding = 8
    let button = UIButton(configuration: config)
    button.titleLabel?.adjustsFontForContentSizeCategory = true
    button.heightAnchor.constraint(greaterThanOrEqualToConstant: 48).isActive = true
    button.addAction(UIAction { _ in action() }, for: .touchUpInside)
    return button
  }
  /// A compact board row: icon, title and a status hint (red "Refresh failed" / "Refreshing…" / "Updated ..."). Opens the board through the "board" action (board id in `project`).
  private func boardRow(_ board: DashboardModel.BoardLink) -> UIView {
    let row = BoardTapButton()
    row.restingColor = .secondarySystemGroupedBackground; row.layer.cornerRadius = 10
    row.addAction(UIAction { [weak self] _ in self?.onAction?(DashboardActionPayload(action: "board", project: board.id)) }, for: .touchUpInside)
    row.accessibilityIdentifier = "dashboard-board-" + board.id
    row.isAccessibilityElement = true
    let icon = UIImageView(image: UIImage(systemName: "doc.richtext")); icon.tintColor = .secondaryLabel; icon.contentMode = .scaleAspectFit
    icon.setContentHuggingPriority(.required, for: .horizontal); icon.widthAnchor.constraint(equalToConstant: 20).isActive = true
    let title = UILabel(); title.text = board.title; title.font = Self.scaled(15, .semibold, .subheadline); title.adjustsFontForContentSizeCategory = true
    title.numberOfLines = 2; title.lineBreakMode = .byTruncatingTail
    let detail = UILabel(); detail.numberOfLines = 2
    detail.font = Self.scaled(12, .regular, .caption1); detail.adjustsFontForContentSizeCategory = true; detail.textColor = .secondaryLabel
    let failed = board.status == "failed", refreshing = board.status == "refreshing"
    let updated = board.updated ?? ""
    if failed {
      let text = NSMutableAttributedString(string: "Refresh failed", attributes: [.foregroundColor: UIColor.systemRed, .font: Self.scaled(12, .semibold, .caption1)])
      if !updated.isEmpty { text.append(NSAttributedString(string: " · " + updated, attributes: [.foregroundColor: UIColor.secondaryLabel, .font: Self.scaled(12, .regular, .caption1)])) }
      detail.attributedText = text
    } else if refreshing {
      detail.text = "Refreshing…" + (updated.isEmpty ? "" : " · " + updated)
    } else {
      detail.text = updated
    }
    let text = UIStackView(arrangedSubviews: failed || refreshing || !updated.isEmpty ? [title, detail] : [title]); text.axis = .vertical; text.spacing = 1
    text.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    var parts: [UIView] = [icon, text]
    if failed {
      let dot = UIView(); dot.backgroundColor = .systemRed; dot.layer.cornerRadius = 4
      dot.widthAnchor.constraint(equalToConstant: 8).isActive = true; dot.heightAnchor.constraint(equalToConstant: 8).isActive = true
      dot.setContentHuggingPriority(.required, for: .horizontal); parts.append(dot)
    }
    let content = UIStackView(arrangedSubviews: parts); content.alignment = .center; content.spacing = 10
    content.isUserInteractionEnabled = false; content.translatesAutoresizingMaskIntoConstraints = false
    row.addSubview(content)
    NSLayoutConstraint.activate([
      content.leadingAnchor.constraint(equalTo: row.leadingAnchor, constant: 12),
      content.trailingAnchor.constraint(lessThanOrEqualTo: row.trailingAnchor, constant: -12),
      content.topAnchor.constraint(equalTo: row.topAnchor, constant: 7),
      content.bottomAnchor.constraint(equalTo: row.bottomAnchor, constant: -7),
    ])
    row.accessibilityLabel = [board.title, failed ? "Refresh failed" : refreshing ? "Refreshing" : "", updated].filter { !$0.isEmpty }.joined(separator: ", ")
    row.accessibilityTraits = .button
    row.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
    return row
  }
  /// Board rows laid out in the same column grid as the project cards, so a wide iPad does not stretch one row across the screen.
  private func addBoardRows(_ boards: [DashboardModel.BoardLink]) {
    var gridRow: UIStackView?
    // Phones get one full-width row per board so the status hint is not truncated; wide layouts reuse the card columns.
    // Board rows are one line each, so cap them at 3 per row even when the project grid has more columns.
    let columns = bounds.width >= 620 ? min(renderedColumns, 3) : 1
    for (index, board) in boards.enumerated() {
      if index % columns == 0 {
        let row = UIStackView(); row.axis = .horizontal; row.spacing = 12; row.distribution = .fillEqually; row.alignment = .top
        stack.addArrangedSubview(row); gridRow = row
        stack.setCustomSpacing(8, after: row)
      }
      gridRow?.addArrangedSubview(boardRow(board))
      if index == boards.count - 1 {
        for _ in 0..<((columns - boards.count % columns) % columns) { gridRow?.addArrangedSubview(UIView()) }
      }
    }
  }
  /// Global boards between the virtual office and the project list, an "All boards" entry that replaces the old standalone Boards button, and a visible error row when the list failed to load.
  private func addBoardsSection(_ model: DashboardModel) {
    let links = model.globalBoards ?? model.boardLinks ?? []
    let error = model.boardsError ?? ""
    // Any board at all (global, workspace or project) means the hub has something to show.
    let anyBoards = !links.isEmpty || (model.projectGroups ?? []).contains { !($0.boards ?? []).isEmpty } || model.projects.contains { !($0.boards ?? []).isEmpty }
    let showAll = model.boards == true && anyBoards
    guard !links.isEmpty || !error.isEmpty || showAll else { return }
    if !error.isEmpty {
      let label = UILabel(); label.text = "Could not load boards: " + error; label.numberOfLines = 0
      label.font = .preferredFont(forTextStyle: .footnote); label.adjustsFontForContentSizeCategory = true; label.textColor = .systemRed
      label.accessibilityIdentifier = "dashboard-boards-error"
      stack.addArrangedSubview(label)
    }
    addBoardRows(links)
    if showAll {
      let all = button("All boards", symbol: "doc.richtext") { [weak self] in self?.onAction?(DashboardActionPayload(action: "boards")) }
      all.configuration?.baseForegroundColor = .secondaryLabel
      all.configuration?.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = Self.scaled(13, .regular, .footnote); return a }
      all.constraints.filter { $0.firstAttribute == .height }.forEach { $0.isActive = false }
      all.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
      all.contentHorizontalAlignment = .leading
      all.accessibilityIdentifier = "dashboard-boards-all"; all.accessibilityLabel = "All boards"
      stack.addArrangedSubview(all)
    }
  }
  /// Up to three board links in a project card's footer (icon, title, red dot when the refresh failed), then "+N more".
  private func projectBoardFooter(_ project: DashboardModel.Project) -> UIView? {
    let boards = project.boards ?? []
    guard !boards.isEmpty else { return nil }
    let footer = UIStackView(); footer.axis = .vertical; footer.spacing = 0
    for board in boards.prefix(3) {
      let link = BoardTapButton(); link.layer.cornerRadius = 8; link.isAccessibilityElement = true
      link.addAction(UIAction { [weak self] _ in self?.onAction?(DashboardActionPayload(action: "board", project: board.id)) }, for: .touchUpInside)
      link.accessibilityIdentifier = "dashboard-board-" + board.id
      let failed = board.status == "failed", refreshing = board.status == "refreshing"
      let icon = UIImageView(image: UIImage(systemName: "doc.richtext")); icon.tintColor = .tertiaryLabel; icon.contentMode = .scaleAspectFit
      icon.setContentHuggingPriority(.required, for: .horizontal); icon.widthAnchor.constraint(equalToConstant: 14).isActive = true
      let title = UILabel(); title.text = board.title; title.font = Self.scaled(13, .regular, .footnote); title.textColor = .secondaryLabel
      title.numberOfLines = 1; title.lineBreakMode = .byTruncatingTail
      title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
      var parts: [UIView] = [icon, title]
      if failed {
        let dot = UIView(); dot.backgroundColor = .systemRed; dot.layer.cornerRadius = 4
        dot.widthAnchor.constraint(equalToConstant: 8).isActive = true; dot.heightAnchor.constraint(equalToConstant: 8).isActive = true
        dot.setContentHuggingPriority(.required, for: .horizontal); parts.append(dot)
      } else if refreshing {
        let spinner = UIActivityIndicatorView(style: .medium); spinner.transform = CGAffineTransform(scaleX: 0.6, y: 0.6); spinner.startAnimating()
        spinner.setContentHuggingPriority(.required, for: .horizontal); parts.append(spinner)
      }
      let content = UIStackView(arrangedSubviews: parts); content.alignment = .center; content.spacing = 6
      content.isUserInteractionEnabled = false; content.translatesAutoresizingMaskIntoConstraints = false
      link.addSubview(content)
      NSLayoutConstraint.activate([
        content.leadingAnchor.constraint(equalTo: link.leadingAnchor, constant: 8),
        content.trailingAnchor.constraint(lessThanOrEqualTo: link.trailingAnchor, constant: -4),
        content.topAnchor.constraint(equalTo: link.topAnchor),
        content.bottomAnchor.constraint(equalTo: link.bottomAnchor),
      ])
      link.accessibilityLabel = [board.title, failed ? "Refresh failed" : refreshing ? "Refreshing" : ""].filter { !$0.isEmpty }.joined(separator: ", ")
      link.accessibilityTraits = .button
      link.heightAnchor.constraint(greaterThanOrEqualToConstant: 36).isActive = true
      footer.addArrangedSubview(link)
    }
    if boards.count > 3 {
      var config = UIButton.Configuration.plain(); config.baseForegroundColor = .secondaryLabel
      config.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 8)
      config.title = "+\(boards.count - 3) more"
      config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = Self.scaled(12, .regular, .caption1); return a }
      let more = UIButton(configuration: config)
      more.contentHorizontalAlignment = .leading
      more.accessibilityIdentifier = "dashboard-boards-more-" + project.id
      more.accessibilityLabel = "Show \(boards.count - 3) more boards in " + project.name
      more.addAction(UIAction { [weak self] _ in self?.onAction?(DashboardActionPayload(action: "boards", project: project.id)) }, for: .touchUpInside)
      more.heightAnchor.constraint(greaterThanOrEqualToConstant: 32).isActive = true
      footer.addArrangedSubview(more)
    }
    return footer
  }

  private func threadPanel(_ waiting: [DashboardModel.NeedsYouThread], heading: String, identifier: String) -> UIView {
    let stack = UIStackView()
    stack.axis = .vertical
    let spokenHeading = heading.capitalized
    let defaultStatus = "idle", forceStatus = false
    let label = UILabel()
    label.attributedText = NSAttributedString(string: heading, attributes: [.font: Self.scaled(13, .semibold, .footnote), .foregroundColor: UIColor.secondaryLabel, .kern: 0.5])
    label.accessibilityLabel = spokenHeading; label.accessibilityTraits = .header
    stack.addArrangedSubview(label); stack.setCustomSpacing(8, after: label)
    let list = UIStackView(); list.axis = .vertical; list.spacing = 0
    list.accessibilityIdentifier = identifier
    for thread in waiting {
      list.addArrangedSubview(threadRow(thread, identifier: identifier, defaultStatus: defaultStatus, forceStatus: forceStatus) { [weak self] in
        self?.onAction?(DashboardActionPayload(action: "thread", project: thread.project, thread: thread.id))
      })
    }
    let scroll = UIScrollView()
    list.translatesAutoresizingMaskIntoConstraints = false
    scroll.addSubview(list)
    NSLayoutConstraint.activate([
      list.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
      list.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
      list.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor),
      list.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
      list.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
      scroll.heightAnchor.constraint(equalToConstant: 156),
    ])
    stack.addArrangedSubview(scroll)
    return stack
  }
  /// One tappable thread row (title, orange project name, status indicator); shared by Recent and the floating Needs-you tray.
  func threadRow(_ thread: DashboardModel.NeedsYouThread, identifier: String, defaultStatus: String, forceStatus: Bool, onTap: @escaping () -> Void) -> UIButton {
    var config = UIButton.Configuration.plain()
    config.baseForegroundColor = .label
    let link = UIButton(configuration: config)
    link.configurationUpdateHandler = { button in
      var c = button.configuration
      c?.background.backgroundColor = button.isHighlighted ? DashboardView.rowHighlight : .clear
      c?.background.cornerRadius = 8
      button.configuration = c
    }
    link.addAction(UIAction { _ in onTap() }, for: .touchUpInside)
    link.accessibilityIdentifier = identifier + "-" + thread.id
    link.contentHorizontalAlignment = .leading
    let indicator = StatusIndicatorView()
    let spoken = indicator.configure(status: forceStatus ? defaultStatus : (thread.status ?? defaultStatus), unread: thread.unread ?? false)
    let title = UILabel(); title.text = thread.title
    title.font = Self.scaled(14, .regular, .subheadline); title.numberOfLines = 1; title.lineBreakMode = .byTruncatingTail
    let projectName = thread.projectName ?? ""
    let text = UIStackView(arrangedSubviews: [title]); text.axis = .vertical; text.spacing = 3; text.alignment = .leading
    if !projectName.isEmpty {
      let pill = ProjectPillView()
      pill.configure(name: projectName, colorHex: thread.projectColor ?? model?.projects.first { $0.id == thread.project }?.color)
      text.addArrangedSubview(pill)
    }
    text.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    let content = UIStackView(arrangedSubviews: [text, indicator])
    content.alignment = .center; content.spacing = 4
    content.isUserInteractionEnabled = false; content.translatesAutoresizingMaskIntoConstraints = false
    link.addSubview(content)
    NSLayoutConstraint.activate([
      content.leadingAnchor.constraint(equalTo: link.leadingAnchor, constant: 8),
      content.trailingAnchor.constraint(equalTo: link.trailingAnchor),
      content.topAnchor.constraint(equalTo: link.topAnchor, constant: 4),
      content.bottomAnchor.constraint(equalTo: link.bottomAnchor, constant: -4),
    ])
    link.accessibilityLabel = [thread.title, thread.projectName ?? "", spoken].filter { !$0.isEmpty }.joined(separator: ", ")
    link.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
    return link
  }
  /// Newly inserted cards rise 10pt and fade in with a 40ms stagger (spring ~340ms, damping 0.8). Reduce Motion: a plain quick fade.
  private func riseIn(_ cards: [UIView]) {
    guard !cards.isEmpty else { return }
    #if DEBUG
    DebugLog.shell("dashboard riseIn cards=\(cards.count) reduceMotion=\(Motion.reduced) window=\(window != nil)")
    #endif
    cards.forEach { $0.alpha = 0; if !Motion.reduced { $0.transform = CGAffineTransform(translationX: 0, y: 10) } }
    DispatchQueue.main.async { [weak self] in
      guard self?.window != nil else {
        #if DEBUG
        DebugLog.shell("dashboard riseIn: no window, alpha forced to 1 (animation skipped)")
        #endif
        cards.forEach { $0.alpha = 1; $0.transform = .identity }; return
      }
      #if DEBUG
      DebugLog.shell("dashboard riseIn: animate path ran")
      DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { DebugLog.shell("dashboard riseIn final alphas=\(cards.map { $0.alpha })") }
      #endif
      for (index, card) in cards.enumerated() {
        let changes = { card.alpha = 1; card.transform = .identity }
        if Motion.reduced {
          UIView.animate(withDuration: 0.15, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState], animations: changes)
        } else {
          UIView.animate(withDuration: 0.34, delay: 0.04 * Double(min(index, 12)), usingSpringWithDamping: 0.8, initialSpringVelocity: 0,
                         options: [.allowUserInteraction, .beginFromCurrentState], animations: changes)
        }
      }
    }
  }

  // MARK: Loading / offline / empty states

  private func restoreScroll(_ offset: CGPoint) {
    let top = -adjustedContentInset.top
    guard offset.y > top + 0.5 else { return }
    layoutIfNeeded()
    let maxY = max(top, contentSize.height - bounds.height + adjustedContentInset.bottom)
    let y = min(offset.y, maxY)
    if abs(contentOffset.y - y) > 0.5 { setContentOffset(CGPoint(x: contentOffset.x, y: y), animated: false) }
  }

  /// Skeleton cards in the dashboard card style. They pulse unless Reduce Motion is on (then they stay still).
  private func addLoadingPlaceholder() {
    let container = UIStackView(); container.axis = .vertical; container.spacing = 12
    container.isAccessibilityElement = true
    container.accessibilityIdentifier = "dashboard-loading"
    container.accessibilityLabel = "Loading your dashboard"
    var bars: [UIView] = []
    let rows = 3
    for _ in 0..<rows {
      let row = UIStackView(); row.axis = .horizontal; row.spacing = 12; row.distribution = .fillEqually
      for _ in 0..<max(1, renderedColumns) {
        let card = UIView(); card.backgroundColor = .secondarySystemGroupedBackground; card.layer.cornerRadius = 12
        card.heightAnchor.constraint(equalToConstant: 112).isActive = true
        let title = UIView(), line = UIView(), short = UIView()
        for (bar, width) in [(title, 0.5), (line, 0.85), (short, 0.35)] as [(UIView, CGFloat)] {
          bar.backgroundColor = .tertiarySystemFill; bar.layer.cornerRadius = 4
          bar.translatesAutoresizingMaskIntoConstraints = false
          card.addSubview(bar); bars.append(bar)
          bar.heightAnchor.constraint(equalToConstant: 10).isActive = true
          bar.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 14).isActive = true
          bar.widthAnchor.constraint(equalTo: card.widthAnchor, multiplier: width, constant: -14).isActive = true
        }
        title.topAnchor.constraint(equalTo: card.topAnchor, constant: 18).isActive = true
        line.topAnchor.constraint(equalTo: title.bottomAnchor, constant: 18).isActive = true
        short.topAnchor.constraint(equalTo: line.bottomAnchor, constant: 12).isActive = true
        row.addArrangedSubview(card)
      }
      container.addArrangedSubview(row)
    }
    stack.addArrangedSubview(container)
    if !Motion.reduced {
      for view in bars {
        view.alpha = 1
        UIView.animate(withDuration: 0.9, delay: 0, options: [.autoreverse, .repeat, .allowUserInteraction, .curveEaseInOut]) { view.alpha = 0.35 }
      }
    }
  }

  /// No model and the Mac cannot be reached. Wording matches the web connection banner.
  private func addOfflinePlaceholder() {
    let box = UIStackView(); box.axis = .vertical; box.alignment = .center; box.spacing = 10
    box.accessibilityIdentifier = "dashboard-offline"
    let icon = UIImageView(image: UIImage(systemName: "wifi.slash")); icon.tintColor = .secondaryLabel
    icon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 34, weight: .regular)
    let title = UILabel(); title.text = "Can't reach your Mac"; title.textAlignment = .center; title.numberOfLines = 0
    title.font = Self.scaled(20, .semibold, .title3); title.adjustsFontForContentSizeCategory = true
    title.accessibilityTraits = .header
    let help = UILabel(); help.numberOfLines = 0; help.textAlignment = .center; help.textColor = .secondaryLabel
    help.text = connectionDetail ?? "Make sure Freddai is open on your Mac and both devices are online."
    help.font = Self.scaled(15, .regular, .subheadline); help.adjustsFontForContentSizeCategory = true
    var config = UIButton.Configuration.filled(); config.title = "Try again"; config.cornerStyle = .capsule
    config.contentInsets = NSDirectionalEdgeInsets(top: 12, leading: 24, bottom: 12, trailing: 24)
    let retry = UIButton(configuration: config)
    retry.accessibilityIdentifier = "dashboard-offline-retry"
    retry.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
    retry.addAction(UIAction { [weak self, weak retry] _ in
      guard let retry else { return }
      // Same minimum "Checking…" beat as the web banner, so a fast failure still reads as a response.
      retry.configuration?.title = "Checking…"; retry.isEnabled = false
      self?.onRetry?()
      DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { retry.configuration?.title = "Try again"; retry.isEnabled = true }
    }, for: .touchUpInside)
    for view in [icon, title, help] as [UIView] { box.addArrangedSubview(view) }
    box.addArrangedSubview(retry)
    box.setCustomSpacing(18, after: help)
    let holder = UIView(); box.translatesAutoresizingMaskIntoConstraints = false; holder.addSubview(box)
    NSLayoutConstraint.activate([
      box.topAnchor.constraint(equalTo: holder.topAnchor, constant: 56), box.bottomAnchor.constraint(equalTo: holder.bottomAnchor, constant: -24),
      box.centerXAnchor.constraint(equalTo: holder.centerXAnchor),
      box.leadingAnchor.constraint(greaterThanOrEqualTo: holder.leadingAnchor), box.trailingAnchor.constraint(lessThanOrEqualTo: holder.trailingAnchor),
      box.widthAnchor.constraint(lessThanOrEqualToConstant: 360),
    ])
    stack.addArrangedSubview(holder)
  }

  /// Model present but the Mac is unreachable: the last loaded content stays, this row says so.
  private func offlineBannerRow() -> UIView {
    let row = UIStackView(); row.axis = .horizontal; row.alignment = .center; row.spacing = 8
    row.isLayoutMarginsRelativeArrangement = true; row.layoutMargins = UIEdgeInsets(top: 10, left: 12, bottom: 10, right: 12)
    row.backgroundColor = .secondarySystemGroupedBackground; row.layer.cornerRadius = 10
    row.isAccessibilityElement = true; row.accessibilityIdentifier = "dashboard-offline-banner"
    let icon = UIImageView(image: UIImage(systemName: "wifi.slash")); icon.tintColor = .systemOrange
    icon.setContentHuggingPriority(.required, for: .horizontal)
    let label = UILabel(); label.text = "Offline. Showing what was last loaded."; label.numberOfLines = 0
    label.font = Self.scaled(13, .medium, .footnote); label.adjustsFontForContentSizeCategory = true; label.textColor = .secondaryLabel
    row.accessibilityLabel = label.text
    row.addArrangedSubview(icon); row.addArrangedSubview(label)
    return row
  }

  /// The Mac answered and the account genuinely has nothing in it.
  private func emptyStateView() -> UIView {
    let box = UIStackView(); box.axis = .vertical; box.spacing = 4; box.alignment = .center
    box.isLayoutMarginsRelativeArrangement = true; box.layoutMargins = UIEdgeInsets(top: 24, left: 12, bottom: 24, right: 12)
    box.accessibilityIdentifier = "dashboard-empty"
    let title = UILabel(); title.text = "No projects yet"; title.font = Self.scaled(17, .semibold, .headline); title.textAlignment = .center
    title.adjustsFontForContentSizeCategory = true; title.accessibilityTraits = .header
    let detail = UILabel(); detail.text = "Your Mac has no projects yet."; detail.numberOfLines = 0; detail.textAlignment = .center
    detail.textColor = .secondaryLabel; detail.font = Self.scaled(15, .regular, .subheadline); detail.adjustsFontForContentSizeCategory = true
    box.addArrangedSubview(title); box.addArrangedSubview(detail)
    return box
  }

  private func render() {
    renderedColumns = columns
    #if DEBUG
    DebugLog.shell("dashboard-columns stored=\(Self.storedColumns) width=\(bounds.width) rendered=\(renderedColumns) idiom=\(UIDevice.current.userInterfaceIdiom.rawValue)")
    #endif
    renderDirty = false
    // Keep the reading position across the rebuild (the stack briefly empties, which would otherwise clamp the offset to the top).
    let keptOffset = contentOffset
    defer { restoreScroll(keptOffset) }
    stack.arrangedSubviews.forEach { $0.removeFromSuperview() }
    let screenState = DashboardStateSelector.select(model: model, connection: connection)
    renderedState = screenState
    switch screenState {
    case .loading: renderedCardIds = []; addLoadingPlaceholder(); return
    case .offline: renderedCardIds = []; addOfflinePlaceholder(); return
    case .empty, .content: break
    }
    guard let model = model else { return }
    if screenState == .content(offlineBanner: true) { stack.addArrangedSubview(offlineBannerRow()) }
    // The Office follows this toolbar through the workspace placeholder in the stack.
    let header = UIStackView(); header.alignment = .center; header.spacing = 8
    func chipConfiguration(_ title: String) -> UIButton.Configuration {
      var config = UIButton.Configuration.plain()
      config.title = title; config.image = UIImage(systemName: "chevron.down")
      config.imagePlacement = .trailing; config.imagePadding = 6
      config.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 9, weight: .medium)
      config.contentInsets = NSDirectionalEdgeInsets(top: 6, leading: 9, bottom: 6, trailing: 9)
      config.titleLineBreakMode = .byTruncatingTail; config.baseForegroundColor = .label
      config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = Self.scaled(12, .regular, .caption1); return a }
      config.background.backgroundColor = .secondarySystemGroupedBackground
      config.background.strokeColor = .separator; config.background.strokeWidth = 0.5
      config.background.cornerRadius = 6; config.background.backgroundInsets = NSDirectionalEdgeInsets(top: 6, leading: 0, bottom: 6, trailing: 0)
      return config
    }
    if let scope = model.scope, scope.options.count > 1 {
      let selected = scope.options.first { $0.id == scope.selected } ?? scope.options[0]
      let choose = { (option: DashboardModel.ScopeOption) -> UIAction in
        UIAction(title: option.label, image: option.kind == "project" ? nil : UIImage(systemName: option.kind == "workspace" ? "square.stack.3d.up" : "square.grid.2x2"), state: option.id == selected.id ? .on : .off) { [weak self] _ in
          self?.onAction?(DashboardActionPayload(action: "scope", scopeId: option.id))
        }
      }
      var sections: [UIMenuElement] = scope.options.filter { $0.kind == "all" }.map(choose)
      let workspaceOptions = scope.options.filter { $0.kind == "workspace" }, projectOptions = scope.options.filter { $0.kind == "project" }
      if !workspaceOptions.isEmpty { sections.append(UIMenu(title: "Workspaces", options: .displayInline, children: workspaceOptions.map(choose))) }
      // Projects come already grouped by workspace (web `scopeOptions`): one heading per workspace, projects in none under a last heading.
      for group in Self.scopeProjectGroups(projectOptions) { sections.append(UIMenu(title: group.heading, options: .displayInline, children: group.options.map(choose))) }
      let scopeButton = UIButton(configuration: chipConfiguration(selected.label))
      scopeButton.menu = UIMenu(children: sections); scopeButton.showsMenuAsPrimaryAction = true
      scopeButton.setContentHuggingPriority(.required, for: .horizontal)
      scopeButton.accessibilityIdentifier = "dashboard-scope"; scopeButton.accessibilityLabel = "Scope: " + selected.label
      scopeButton.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
      header.addArrangedSubview(scopeButton)
      scopeButton.widthAnchor.constraint(lessThanOrEqualToConstant: 200).isActive = true
      scopeButton.widthAnchor.constraint(lessThanOrEqualTo: header.widthAnchor, multiplier: 0.4).isActive = true
    }
    let viewOptions = iconButton("slider.horizontal.3")
    viewOptions.accessibilityLabel = "View options"
    viewOptions.accessibilityIdentifier = "dashboard-view-options"
    let currentThreads = model.viewOptions?.threadsPerProject ?? 3
    let showHidden = model.viewOptions?.showHidden ?? model.showHiddenProjects ?? false
    let threadChoices = (0...10).map { n in
      UIAction(title: "\(n)", state: n == currentThreads ? .on : .off) { [weak self] _ in self?.onAction?(DashboardActionPayload(action: "set-threads-per-project", value: n)) }
    }
    let threadsMenu = UIMenu(title: "Threads per project", image: UIImage(systemName: "list.bullet"), children: threadChoices)
    let hiddenToggle = UIAction(title: "Show hidden projects", image: UIImage(systemName: "eye"), state: showHidden ? .on : .off) { [weak self] _ in self?.onAction?(DashboardActionPayload(action: "toggle-hidden")) }
    let currentColumns = Self.storedColumns
    let columnChoices = Self.columnChoices.map { n in
      UIAction(title: "\(n)", state: n == currentColumns ? .on : .off) { [weak self] _ in self?.setColumns(n) }
    }
    let columnsMenu = UIMenu(title: "Columns", image: UIImage(systemName: "square.grid.2x2"), children: columnChoices)
    viewOptions.menu = UIMenu(children: [columnsMenu, threadsMenu, hiddenToggle])
    viewOptions.showsMenuAsPrimaryAction = true
    header.addArrangedSubview(viewOptions)
    let flexible = UIView(); flexible.setContentHuggingPriority(.defaultLow, for: .horizontal)
    flexible.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    header.addArrangedSubview(flexible)
    let difficulty = model.hasControls == true ? (model.difficulty ?? "Normal") : nil
    let selection = [model.agent, difficulty].compactMap { $0 }.joined(separator: " · ")
    let modelPicker = UIButton(configuration: chipConfiguration(selection))
    modelPicker.setContentHuggingPriority(.required, for: .horizontal)
    modelPicker.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    modelPicker.accessibilityIdentifier = "dashboard-agent"
    modelPicker.accessibilityLabel = "Assistant and difficulty"
    modelPicker.accessibilityValue = selection
    modelPicker.isEnabled = model.connected && !model.busy && !awaitingTranscript
    modelPicker.addAction(UIAction { [weak self] _ in
      self?.onAction?(DashboardActionPayload(action: "agent"))
    }, for: .touchUpInside)
    header.addArrangedSubview(modelPicker)
    NSLayoutConstraint.activate([
      modelPicker.heightAnchor.constraint(greaterThanOrEqualToConstant: 44),
      modelPicker.widthAnchor.constraint(greaterThanOrEqualToConstant: 44),
      modelPicker.widthAnchor.constraint(lessThanOrEqualToConstant: 240),
    ])
    stack.addArrangedSubview(header)
    let workspaceRow = UIView()
    workspaceRow.addSubview(workspace)
    workspace.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      workspace.leadingAnchor.constraint(equalTo: workspaceRow.leadingAnchor, constant: -20),
      workspace.trailingAnchor.constraint(equalTo: workspaceRow.trailingAnchor, constant: 20),
      workspace.topAnchor.constraint(equalTo: workspaceRow.topAnchor),
      workspace.bottomAnchor.constraint(equalTo: workspaceRow.bottomAnchor),
    ])
    stack.addArrangedSubview(workspaceRow)
    let recent = model.recentThreads ?? [], pins = model.pinnedThreads ?? []
    if !recent.isEmpty || !pins.isEmpty {
      let panels = UIStackView()
      panels.spacing = 12
      panels.distribution = .fillEqually
      if !recent.isEmpty { panels.addArrangedSubview(threadPanel(recent, heading: "RECENT", identifier: "dashboard-recent")) }
      if !pins.isEmpty { panels.addArrangedSubview(threadPanel(pins, heading: "PINNED", identifier: "dashboard-pinned")) }
      stack.addArrangedSubview(panels)
    }
    if let message = model.message, !message.isEmpty {
      let status = UILabel(); status.text = message; status.numberOfLines = 0
      status.font = .preferredFont(forTextStyle: .subheadline); status.textColor = .systemRed
      stack.addArrangedSubview(status)
    }
    addBoardsSection(model)
    if screenState == .empty {
      stack.addArrangedSubview(emptyStateView())
    } else if !model.connected || model.projects.isEmpty {
      let status = UILabel(); status.numberOfLines = 0; status.font = .preferredFont(forTextStyle: .body)
      // Offline wording only once the link has actually failed; the initial connect of a healthy launch says nothing (and adds no row that would move the list).
      if connection == .down || model.projects.isEmpty {
        status.text = connection == .down ? "Queued messages will send when your Mac reconnects." : "Your projects will appear here."
        stack.addArrangedSubview(status)
      }
    }
    var newCards: [UIView] = []
    var cardIds: [String] = []
    let groups = model.projectGroups ?? [DashboardModel.ProjectGroup(id: "", name: nil, projects: model.projects.map { $0.id })]
    for group in groups {
      let projects = group.projects.compactMap { id in model.projects.first { $0.id == id } }
      guard !projects.isEmpty else { continue }
      if let name = group.name {
        // Quiet section label: 13 pt semibold, secondary colour, 24 pt above and 8 pt below.
        if let last = stack.arrangedSubviews.last { stack.setCustomSpacing(24, after: last) }
        let heading = UILabel()
        heading.attributedText = NSAttributedString(string: name.uppercased(), attributes: [.font: Self.scaled(13, .semibold, .footnote), .foregroundColor: UIColor.secondaryLabel, .kern: 0.5])
        heading.accessibilityLabel = name; heading.accessibilityTraits = .header
        stack.addArrangedSubview(heading); stack.setCustomSpacing(8, after: heading)
        // Workspace boards sit directly under the heading, above that workspace's project cards.
        if group.id != "__pinned__", let boards = group.boards, !boards.isEmpty {
          addBoardRows(boards)
          if let last = stack.arrangedSubviews.last { stack.setCustomSpacing(12, after: last) }
        }
      }
      var gridRow: UIStackView?
      for (index, project) in projects.enumerated() {
        if index % renderedColumns == 0 {
          let row = UIStackView(); row.axis = .horizontal; row.spacing = 12; row.distribution = .fillEqually
          stack.addArrangedSubview(row); gridRow = row
        }
        // The synthetic Pinned group is not a workspace: never pass its id on as a workspace source.
        let isPinnedGroup = group.id == "__pinned__"
        let card = projectCard(project, model: model, workspace: isPinnedGroup ? "" : group.id, pinnedGroup: isPinnedGroup)
        newCards.append(card); cardIds.append(group.id + "/" + project.id)
        gridRow?.addArrangedSubview(card)
        if index == projects.count - 1 {
          for _ in 0..<((renderedColumns - projects.count % renderedColumns) % renderedColumns) { gridRow?.addArrangedSubview(UIView()) }
        }
      }
    }
    #if DEBUG
    DebugLog.shell("dashboard content set cards=\(newCards.count) renderedCardIds before=\(renderedCardIds.count) after=\(cardIds.count) changed=\(cardIds != renderedCardIds)")
    #endif
    if cardIds != renderedCardIds {
      // Only cards whose id was not on screen before animate, and only on an update to an already populated dashboard: first render,
      // cache -> live hydration (a bulk of new ids) and reorders/removals never replay the rise on cards that were already there.
      let previous = Set(renderedCardIds)
      let inserted = zip(cardIds, newCards).filter { !previous.contains($0.0) }.map { $0.1 }
      renderedCardIds = cardIds
      if !previous.isEmpty, inserted.count <= 3 { riseIn(inserted) }
    }

    if let stats = model.stats { addStatsSection(stats) }
    if let summaries = model.summaries, !summaries.isEmpty {
      let title = UILabel(); title.text = "Daily summaries"; title.font = .preferredFont(forTextStyle: .headline)
      stack.addArrangedSubview(title)
      for (index, summary) in summaries.enumerated() {
        let expanded = openSummaries.contains(summary.date) || (index == 0 && !openSummaries.contains("closed:" + summary.date))
        let toggle = button(summary.label, symbol: expanded ? "chevron.down" : "chevron.right") { [weak self] in
          guard let self = self else { return }
          if expanded { self.openSummaries.remove(summary.date); self.openSummaries.insert("closed:" + summary.date) }
          else { self.openSummaries.insert(summary.date); self.openSummaries.remove("closed:" + summary.date) }
          self.render()
        }
        toggle.contentHorizontalAlignment = .leading
        toggle.accessibilityIdentifier = "dashboard-summary-" + summary.date
        toggle.configuration?.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { attributes in
          var attributes = attributes; attributes.font = UIFont.preferredFont(forTextStyle: .subheadline); return attributes
        }
        toggle.configuration?.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 11, weight: .medium)
        toggle.configuration?.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 0, bottom: 0, trailing: 8)
        let row = UIStackView(arrangedSubviews: [toggle]); row.alignment = .center
        toggle.setContentHuggingPriority(.defaultLow, for: .horizontal)
        if let action = summary.action {
          let generate = button(nil, symbol: "arrow.clockwise") { [weak self] in self?.onAction?(DashboardActionPayload(action: "summary", project: summary.date)) }
          generate.accessibilityLabel = action + " " + summary.label + " summary"
          generate.accessibilityIdentifier = "dashboard-summary-action-" + summary.date
          generate.configuration?.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 15, weight: .regular)
          generate.configuration?.baseForegroundColor = .secondaryLabel
          generate.widthAnchor.constraint(equalToConstant: 44).isActive = true
          generate.isEnabled = model.connected && !summary.busy
          row.addArrangedSubview(generate)
        }
        stack.addArrangedSubview(row)
        if expanded {
          let body = UILabel(); body.numberOfLines = 0
          body.attributedText = markdownAttributedString(summary.text, baseFont: .preferredFont(forTextStyle: .subheadline), color: .secondaryLabel)
          body.font = .preferredFont(forTextStyle: .subheadline); body.adjustsFontForContentSizeCategory = true
          body.textColor = .secondaryLabel; body.accessibilityIdentifier = "dashboard-summary-body"
          stack.addArrangedSubview(body)
        }
      }
    }

    if model.schedules == true {
      stack.addArrangedSubview(button("Schedules", symbol: "calendar") { [weak self] in self?.onAction?(DashboardActionPayload(action: "schedules")) })
    }
    if model.scout == true {
      stack.addArrangedSubview(button("Scout", symbol: "tray.full") { [weak self] in self?.onAction?(DashboardActionPayload(action: "scout")) })
    }
    if model.showAndTell == true {
      stack.addArrangedSubview(button("Show and tell", symbol: "record.circle") { [weak self] in self?.onAction?(DashboardActionPayload(action: "showandtell")) })
    }
    if !voiceReady {
      let note = UILabel(); note.text = "Enable voice dictation and prepare its model on your Mac to use the microphone."; note.numberOfLines = 0; note.font = .preferredFont(forTextStyle: .caption1); note.textColor = .secondaryLabel
      stack.addArrangedSubview(note)
    }
  }
  // MARK: Stats

  private func addStatsSection(_ stats: DashboardModel.Stats) {
    if let last = stack.arrangedSubviews.last { stack.setCustomSpacing(24, after: last) }
    let heading = UILabel()
    heading.attributedText = NSAttributedString(string: "STATS", attributes: [.font: Self.scaled(13, .semibold, .footnote), .foregroundColor: UIColor.secondaryLabel, .kern: 0.5])
    heading.accessibilityLabel = "Stats"; heading.accessibilityTraits = .header
    let section = UIStackView(arrangedSubviews: [heading]); section.axis = .vertical; section.spacing = 12
    section.setCustomSpacing(8, after: heading)
    section.accessibilityIdentifier = "dashboard-stats"
    func caption(_ text: String, color: UIColor = .secondaryLabel) -> UILabel {
      let label = UILabel(); label.text = text; label.numberOfLines = 0; label.textColor = color
      label.font = .preferredFont(forTextStyle: .caption1); label.adjustsFontForContentSizeCategory = true
      return label
    }
    if let comparison = stats.comparison, !comparison.isEmpty { section.addArrangedSubview(caption(comparison)) }
    let tiles = stats.tiles ?? []
    var index = 0
    while index < tiles.count {
      let row = UIStackView(); row.axis = .horizontal; row.spacing = 12; row.distribution = .fillEqually; row.alignment = .top
      for tile in tiles[index..<min(index + 2, tiles.count)] { row.addArrangedSubview(statsTile(tile)) }
      if row.arrangedSubviews.count == 1 { row.addArrangedSubview(UIView()) }
      section.addArrangedSubview(row); index += 2
    }
    if let grid = stats.grid, let weeks = grid.weeks, !weeks.isEmpty {
      let title = [grid.title, grid.total].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ": ")
      if !title.isEmpty { section.addArrangedSubview(caption(title)) }
      let view = StatsGridView(weeks: weeks)
      view.isAccessibilityElement = true; view.accessibilityLabel = title.isEmpty ? "Activity grid" : title
      section.addArrangedSubview(view)
    }
    if let hours = stats.hours, let values = hours.values, !values.isEmpty {
      let title = [hours.title, hours.total].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ": ")
      if !title.isEmpty { section.addArrangedSubview(caption(title)) }
      let bars = StatsBarsView(values: values, peak: hours.peak ?? values.max() ?? 1, spacing: 2, minHeight: 0)
      bars.heightAnchor.constraint(equalToConstant: 48).isActive = true
      bars.isAccessibilityElement = true; bars.accessibilityLabel = title.isEmpty ? "Hours" : title
      let first = caption(hours.firstLabel ?? ""), last = caption(hours.lastLabel ?? ""); last.textAlignment = .right
      let labels = UIStackView(arrangedSubviews: [first, last]); labels.distribution = .fillEqually
      labels.isAccessibilityElement = false
      section.addArrangedSubview(bars); section.addArrangedSubview(labels); section.setCustomSpacing(2, after: bars)
    }
    for extra in stats.extras ?? [] {
      let label = UILabel(); label.text = extra.label; label.font = .preferredFont(forTextStyle: .subheadline); label.textColor = .secondaryLabel
      label.numberOfLines = 0; label.adjustsFontForContentSizeCategory = true
      let value = UILabel(); value.text = extra.value; value.font = .preferredFont(forTextStyle: .subheadline); value.textColor = .label
      value.textAlignment = .right; value.adjustsFontForContentSizeCategory = true
      value.setContentHuggingPriority(.required, for: .horizontal); value.setContentCompressionResistancePriority(.required, for: .horizontal)
      let row = UIStackView(arrangedSubviews: [label, value]); row.spacing = 8
      row.isAccessibilityElement = true; row.accessibilityLabel = [extra.label, extra.value].compactMap { $0 }.joined(separator: ", ")
      section.addArrangedSubview(row)
    }
    if let note = stats.note, !note.isEmpty {
      let failed = note.hasPrefix("Stats unavailable") || note.hasPrefix("Stats refresh failed")
      section.addArrangedSubview(caption(note, color: failed ? .systemRed : .secondaryLabel))
    }
    stack.addArrangedSubview(section)
  }

  private func statsTile(_ tile: DashboardModel.Stats.Tile) -> UIView {
    let value = UILabel(); value.text = tile.value; value.font = Self.scaled(22, .semibold, .title2); value.textColor = .label
    value.adjustsFontSizeToFitWidth = true; value.minimumScaleFactor = 0.6
    let label = UILabel(); label.text = tile.label; label.font = .preferredFont(forTextStyle: .caption1); label.textColor = .secondaryLabel
    label.adjustsFontForContentSizeCategory = true; label.numberOfLines = 0
    let delta = UILabel(); delta.text = tile.delta; delta.font = .preferredFont(forTextStyle: .caption1); delta.adjustsFontForContentSizeCategory = true
    delta.textColor = tile.trend == "up" ? .systemGreen : tile.trend == "down" ? .systemRed : .secondaryLabel
    var views: [UIView] = [value, label, delta]
    if let series = tile.series, series.count > 1 {
      let bars = StatsBarsView(values: series, peak: series.max() ?? 1, spacing: 1, minHeight: 1)
      bars.heightAnchor.constraint(equalToConstant: 18).isActive = true
      views.append(bars)
    }
    let tileStack = UIStackView(arrangedSubviews: views); tileStack.axis = .vertical; tileStack.spacing = 2
    tileStack.isLayoutMarginsRelativeArrangement = true
    tileStack.layoutMargins = UIEdgeInsets(top: 10, left: 12, bottom: 10, right: 12)
    let card = UIView(); card.backgroundColor = .secondarySystemGroupedBackground; card.layer.cornerRadius = 12
    card.addSubview(tileStack); tileStack.translatesAutoresizingMaskIntoConstraints = false
    NSLayoutConstraint.activate([
      tileStack.topAnchor.constraint(equalTo: card.topAnchor), tileStack.bottomAnchor.constraint(equalTo: card.bottomAnchor),
      tileStack.leadingAnchor.constraint(equalTo: card.leadingAnchor), tileStack.trailingAnchor.constraint(equalTo: card.trailingAnchor),
    ])
    card.isAccessibilityElement = true
    card.accessibilityLabel = [tile.label, tile.value, tile.delta].compactMap { $0 }.filter { !$0.isEmpty }.joined(separator: ", ")
    return card
  }

  // MARK: Project cards

  static func scaled(_ size: CGFloat, _ weight: UIFont.Weight, _ style: UIFont.TextStyle) -> UIFont {
    UIFontMetrics(forTextStyle: style).scaledFont(for: .systemFont(ofSize: size, weight: weight))
  }
  private static func color(hex raw: String) -> UIColor? { ProjectPillView.parseHex(raw) }
  static let rowHighlight = UIColor { $0.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.08) : UIColor(white: 0, alpha: 0.06) }

  private func iconButton(_ symbol: String, pointSize: CGFloat = 17) -> UIButton {
    var config = UIButton.Configuration.plain()
    config.image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: pointSize, weight: .regular))
    config.baseForegroundColor = .secondaryLabel
    config.contentInsets = .zero
    let button = UIButton(configuration: config)
    button.contentHorizontalAlignment = .center; button.contentVerticalAlignment = .center
    button.widthAnchor.constraint(equalToConstant: 44).isActive = true
    button.heightAnchor.constraint(equalToConstant: 44).isActive = true
    return button
  }

  /// Header row (name, + and mic) over a top-aligned list of thread rows. The name takes the project colour.
  private func projectCard(_ project: DashboardModel.Project, model: DashboardModel, workspace: String, pinnedGroup: Bool = false) -> UIView {
    let card = DashboardCardView()
    let emit: (String) -> Void = { [weak self] action in self?.onAction?(DashboardActionPayload(action: action, project: project.id, assistant: project.assistant)) }

    card.hiddenProject = project.hidden == true
    card.visibilityAction = model.connected ? { emit(project.hidden == true ? "unhide" : "hide") } : nil
    card.pinnedProject = project.pinned == true
    card.pinAction = model.connected ? { emit(project.pinned == true ? "unpin" : "pin") } : nil
    if model.connected && !pinnedGroup {
      if !workspace.isEmpty {
        card.workspaceActions.append(UIAction(title: "Remove from workspace") { [weak self] _ in
          self?.onAction?(DashboardActionPayload(action: "remove-workspace", project: project.id, workspace: workspace))
        })
      }
      if (model.workspaces ?? []).contains(where: { $0.id != workspace }) {
        card.workspaceActions.append(UIAction(title: "Move to another workspace…") { [weak self] _ in
          self?.onAction?(DashboardActionPayload(action: "move-workspace", project: project.id, workspace: workspace))
        })
      }
    }
    let title = button(project.name) { emit("open") }
    title.accessibilityLabel = project.name
    title.constraints.filter { $0.firstAttribute == .height }.forEach { $0.isActive = false }
    title.heightAnchor.constraint(greaterThanOrEqualToConstant: 44).isActive = true
    title.accessibilityIdentifier = "dashboard-project-" + project.id
    title.configuration?.baseForegroundColor = Self.color(hex: project.color) ?? .label
    title.configuration?.background.backgroundColor = .clear
    title.configuration?.titleLineBreakMode = .byTruncatingTail
    title.configuration?.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 4, bottom: 0, trailing: 4)
    title.configuration?.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = Self.scaled(15, .semibold, .subheadline); return a }
    title.titleLabel?.numberOfLines = 1
    title.contentHorizontalAlignment = .leading
    title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
    title.setContentHuggingPriority(.defaultLow, for: .horizontal)

    let manager = iconButton("briefcase", pointSize: 20)
    manager.addAction(UIAction { _ in emit("manager") }, for: .touchUpInside)
    manager.accessibilityIdentifier = "dashboard-manager-\(project.id)"
    manager.accessibilityLabel = "Manager"
    manager.isEnabled = model.connected
    let waiting = project.managerWaiting ?? 0
    if waiting > 0 {
      // Same attention colour as the "needs you" text and pill: a small dot on the icon's top-right.
      let dot = UIView(); dot.backgroundColor = .systemOrange; dot.layer.cornerRadius = 4.5
      dot.isUserInteractionEnabled = false;
      dot.translatesAutoresizingMaskIntoConstraints = false; manager.addSubview(dot)
      NSLayoutConstraint.activate([
        dot.widthAnchor.constraint(equalToConstant: 9), dot.heightAnchor.constraint(equalToConstant: 9),
        dot.centerXAnchor.constraint(equalTo: manager.centerXAnchor, constant: 11), dot.centerYAnchor.constraint(equalTo: manager.centerYAnchor, constant: -10),
      ])
      manager.accessibilityValue = waiting == 1 ? "1 needs you" : "\(waiting) need you"
    }
    card.managerAction = model.connected ? { emit("manager") } : nil
    let create = iconButton("plus", pointSize: 20)
    create.addAction(UIAction { _ in emit("new") }, for: .touchUpInside)
    create.accessibilityIdentifier = "dashboard-new-\(project.id)"; create.isEnabled = project.canStart
    create.accessibilityLabel = "New thread in " + project.name
    let mic = iconButton("mic", pointSize: 20)
    mic.accessibilityLabel = "Dictate task in \(project.name)"
    mic.accessibilityHint = "Hold and release to send. Tap to record until Send or Cancel. Slide left to cancel."
    mic.accessibilityIdentifier = "dashboard-mic-\(project.id)"
    mic.isEnabled = create.isEnabled && model.connected && !awaitingTranscript && voiceReady
    let hold = UILongPressGestureRecognizer(target: self, action: #selector(holdMic(_:)))
    hold.minimumPressDuration = 0.08; hold.allowableMovement = .greatestFiniteMagnitude
    mic.addGestureRecognizer(hold)
    mic.addAction(UIAction { [weak self, weak mic] _ in
      guard let self = self, let mic = mic else { return }
      self.micTapped(project, mic: mic)
    }, for: .touchUpInside)
    card.menuExcludedViews = [manager, mic, create]
    card.isRecordingActive = { [weak self] in self?.active != nil }
    mic.accessibilityCustomActions = voiceActions(project, mic: mic)
    mic.tag = model.projects.firstIndex(where: { $0.id == project.id }) ?? 0

    title.constraints.filter { $0.firstAttribute == .height }.forEach { $0.isActive = false }
    title.heightAnchor.constraint(greaterThanOrEqualToConstant: 32).isActive = true
    title.contentHorizontalAlignment = .center
    // Three 44pt buttons do not fit a 320pt two-column card (about 122pt of header): let them shrink evenly instead of dropping one.
    let icons = UIStackView(arrangedSubviews: [manager, create, mic])
    icons.spacing = 8; icons.distribution = .fillEqually
    for item in [manager, create, mic] {
      item.constraints.filter { $0.firstAttribute == .width }.forEach { $0.isActive = false }
      let preferred = item.widthAnchor.constraint(equalToConstant: 44); preferred.priority = .defaultHigh; preferred.isActive = true
      item.widthAnchor.constraint(greaterThanOrEqualToConstant: 34).isActive = true
    }
    let header = UIStackView(arrangedSubviews: [title, icons])
    header.axis = .vertical
    header.alignment = .center
    header.spacing = 8
    title.widthAnchor.constraint(equalTo: header.widthAnchor).isActive = true
    icons.widthAnchor.constraint(lessThanOrEqualTo: header.widthAnchor).isActive = true

    let threads = UIStackView(); threads.axis = .vertical; threads.spacing = 0
    let recent = project.recent ?? []
    for thread in recent {
      var config = UIButton.Configuration.plain()
      config.baseForegroundColor = .label
      config.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 8, bottom: 0, trailing: 0)
      config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { var a = $0; a.font = Self.scaled(14, .regular, .subheadline); return a }
      let link = UIButton(configuration: config)
      link.configurationUpdateHandler = { button in
        var c = button.configuration
        c?.background.backgroundColor = button.isHighlighted ? DashboardView.rowHighlight : .clear
        c?.background.cornerRadius = 8
        button.configuration = c
      }
      link.addAction(UIAction { [weak self] _ in
        self?.onAction?(DashboardActionPayload(action: "thread", project: project.id, thread: thread.id))
      }, for: .touchUpInside)
      link.accessibilityIdentifier = "dashboard-thread-" + thread.id
      link.contentHorizontalAlignment = .leading
      let indicator = StatusIndicatorView()
      let spoken = indicator.configure(status: thread.status ?? "", unread: thread.unread ?? false)
      let title = UILabel()
      title.text = thread.title
      title.font = Self.scaled(14, .regular, .subheadline)
      title.numberOfLines = 1; title.lineBreakMode = .byTruncatingTail
      title.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)
      var rowViews: [UIView] = [title]
      if thread.status == "sending" || thread.status == "queued" {
        let state = UILabel()
        state.text = thread.status == "sending" ? "Sending…" : "Queued"
        state.font = Self.scaled(12, .regular, .caption1)
        state.textColor = .secondaryLabel
        state.setContentHuggingPriority(.required, for: .horizontal)
        state.setContentCompressionResistancePriority(.required, for: .horizontal)
        rowViews.append(state)
      }
      rowViews.append(indicator)
      let content = UIStackView(arrangedSubviews: rowViews)
      content.alignment = .center; content.spacing = 4
      content.isUserInteractionEnabled = false; content.translatesAutoresizingMaskIntoConstraints = false
      link.addSubview(content)
      NSLayoutConstraint.activate([
        content.leadingAnchor.constraint(equalTo: link.leadingAnchor, constant: 8),
        content.trailingAnchor.constraint(equalTo: link.trailingAnchor),
        content.topAnchor.constraint(equalTo: link.topAnchor),
        content.bottomAnchor.constraint(equalTo: link.bottomAnchor),
      ])
      link.accessibilityLabel = [thread.title, spoken].filter { !$0.isEmpty }.joined(separator: ", ")
      link.heightAnchor.constraint(greaterThanOrEqualToConstant: 34).isActive = true
      threads.addArrangedSubview(link)
    }
    if recent.isEmpty {
      let empty = UILabel(); empty.text = "No threads yet"; empty.font = Self.scaled(14, .regular, .subheadline)
      empty.textColor = .tertiaryLabel; empty.accessibilityIdentifier = "dashboard-empty-" + project.id
      let holder = UIView(); empty.translatesAutoresizingMaskIntoConstraints = false; holder.addSubview(empty)
      NSLayoutConstraint.activate([
        empty.leadingAnchor.constraint(equalTo: holder.leadingAnchor, constant: 8), empty.trailingAnchor.constraint(equalTo: holder.trailingAnchor, constant: -8),
        empty.topAnchor.constraint(equalTo: holder.topAnchor), empty.bottomAnchor.constraint(equalTo: holder.bottomAnchor),
        holder.heightAnchor.constraint(greaterThanOrEqualToConstant: 28),
      ])
      threads.addArrangedSubview(holder)
    }

    if project.hidden == true {
      let unhide = button("Unhide") { emit("unhide") }; unhide.isEnabled = model.connected
      threads.addArrangedSubview(unhide)
    }
    if project.id == "ec23a8ca-eef8-45d1-b968-aea3d7d413db" || (project.boards?.count ?? 0) > 0 { DebugLog.shell("boards.card project=\(project.id) boards=\(project.boards?.count ?? -1)") }
    if let footer = projectBoardFooter(project) { threads.addArrangedSubview(footer); threads.setCustomSpacing(4, after: footer) }
    for view in [header, threads] { view.translatesAutoresizingMaskIntoConstraints = false; card.addSubview(view) }
    NSLayoutConstraint.activate([
      header.topAnchor.constraint(equalTo: card.topAnchor, constant: 12),
      header.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 8),
      header.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -8),
      threads.topAnchor.constraint(equalTo: header.bottomAnchor, constant: 8),
      threads.leadingAnchor.constraint(equalTo: card.leadingAnchor, constant: 6),
      threads.trailingAnchor.constraint(equalTo: card.trailingAnchor, constant: -6),
      threads.bottomAnchor.constraint(lessThanOrEqualTo: card.bottomAnchor, constant: -10),
    ])
    return card
  }

  private func voiceActions(_ project: DashboardModel.Project, mic: UIButton) -> [UIAccessibilityCustomAction] {
    [
      UIAccessibilityCustomAction(name: "Start recording", actionHandler: { [weak self, weak mic] _ in
        guard let self = self, let mic = mic, self.active == nil else { return false }
        self.begin(project, mic: mic, pressing: false); return true
      }),
      UIAccessibilityCustomAction(name: "Send recording", actionHandler: { [weak self] _ in
        guard let self = self, self.active != nil else { return false }
        self.finish(cancel: false); return true
      }),
      UIAccessibilityCustomAction(name: "Cancel recording", actionHandler: { [weak self] _ in self?.cancelRecording(); return true }),
    ]
  }

  /// touchUpInside route. The hold recognizer needs 0.08 s, so a quicker tap only ever reaches here: it starts
  /// a tap-mode recording (ended with the bar's Send/Cancel). A touch the recognizer began never reaches here
  /// (it cancels touches in view); `active`/`pressing` are checked anyway so one touch cannot start twice.
  private func micTapped(_ project: DashboardModel.Project, mic: UIButton) {
    if active != nil {
      if UIAccessibility.isVoiceOverRunning {
        NSLog("[dashboard-mic] voiceover tap while recording: send project=%@", project.id)
        finish(cancel: false)
      } else {
        NSLog("[dashboard-mic] tap ignored: recording already active (project=%@ pressing=%d)", project.id, pressing ? 1 : 0)
      }
      return
    }
    NSLog("[dashboard-mic] touch-up tap start project=%@ voiceover=%d", project.id, UIAccessibility.isVoiceOverRunning ? 1 : 0)
    begin(project, mic: mic, pressing: false)
  }

  /// Gesture semantics mirror ComposerView.micHold: release after 0.3 s (or sliding up 64 pt) sends,
  /// sliding left 96 pt cancels, and a quick tap keeps recording until Send or Cancel is tapped.
  @objc private func holdMic(_ gesture: UILongPressGestureRecognizer) {
    guard let button = gesture.view as? UIButton else { return }
    let point = gesture.location(in: nil)
    switch gesture.state {
    case .began:
      guard let model = model else { NSLog("[dashboard-mic] hold began but model is nil"); return }
      micOrigin = point
      NSLog("[dashboard-mic] hold began tag=%d active=%d", button.tag, active != nil ? 1 : 0)
      guard model.projects.indices.contains(button.tag) else { NSLog("[dashboard-mic] hold began with bad tag=%d", button.tag); return }
      begin(model.projects[button.tag], mic: button, pressing: true)
    case .changed:
      guard pressing, active != nil else { return }
      let cancel = RecordingSwipe.shouldCancel(origin: micOrigin, end: point)
      let armed = RecordingSwipe.shouldSend(origin: micOrigin, end: point)
      let left = max(0, micOrigin.x - point.x), up = max(0, micOrigin.y - point.y)
      cancelProgress = left > up ? min(1, left / 96) : 0
      sendProgress = left > up ? 0 : min(1, up / 64)
      if (armed && !sendArmed) || (cancel && !cancelArmed) { UIImpactFeedbackGenerator(style: .light).impactOccurred() }
      sendArmed = armed; cancelArmed = cancel
      fingerInWindow = point
      if recording { presentBar() }
    case .ended:
      guard pressing, active != nil else { NSLog("[dashboard-mic] hold ended without a hold recording (pressing=%d active=%d)", pressing ? 1 : 0, active != nil ? 1 : 0); return }
      let duration = ProcessInfo.processInfo.systemUptime - downAt
      if RecordingSwipe.shouldCancel(origin: micOrigin, end: point) { NSLog("[dashboard-mic] release: cancel duration=%.2f", duration); finish(cancel: true); return }
      sendArmed = RecordingSwipe.shouldSend(origin: micOrigin, end: point)
      pressing = false
      if RecordingSwipe.sendsOnRelease(duration: duration, armed: sendArmed) {
        NSLog("[dashboard-mic] release: send duration=%.2f armed=%d", duration, sendArmed ? 1 : 0)
        finish(cancel: false)
      } else if recording {
        NSLog("[dashboard-mic] release: tap mode duration=%.2f armed=%d", duration, sendArmed ? 1 : 0)
        // Tap mode: keep recording; scrolling is allowed again but other mics stay disabled.
        sendArmed = false; sendProgress = 0; cancelProgress = 0
        panGestureRecognizer.isEnabled = true
        presentBar()
      }
    case .cancelled, .failed:
      // Only cancel a recording this very hold started; a stray cancel must not kill a tap-mode recording.
      NSLog("[dashboard-mic] recognizer %@ pressing=%d active=%d", gesture.state == .cancelled ? "cancelled" : "failed", pressing ? 1 : 0, active != nil ? 1 : 0)
      if pressing { finish(cancel: true) }
    default: break
    }
  }
  private var fingerInWindow: CGPoint?
  /// The tray floats above the full-width recording bar (the anchored variant floats by the mic and does not cover the tray's edge).
  private func syncTrayLift(animated: Bool) {
    tray.setBottomLift(bar.presented && recordingAnchor == nil ? DashboardRecordingBar.contentHeight : 0, animated: animated)
  }
  private func presentBar() {
    bar.update(active: recording, destination: active?.name ?? "", sendProgress: sendProgress, cancelProgress: cancelProgress, fingerInWindow: pressing ? fingerInWindow : nil)
    syncTrayLift(animated: true)
  }
  /// Presentation is independent of capture so layout can be verified without a microphone.
  func presentRecordingBar(active: Bool, destination: String, sendProgress: CGFloat = 0, cancelProgress: CGFloat = 0, fingerInWindow: CGPoint? = nil, anchor: UIView? = nil) {
    recordingAnchor = anchor
    setNeedsLayout()
    bar.update(active: active, destination: destination, sendProgress: sendProgress, cancelProgress: cancelProgress, fingerInWindow: fingerInWindow)
    syncTrayLift(animated: false)
    layoutIfNeeded()
  }
  private func begin(_ project: DashboardModel.Project, mic: UIButton, pressing touching: Bool) {
    guard active == nil, voiceReady, project.canStart, !awaitingTranscript else {
      NSLog("[dashboard-mic] begin rejected project=%@ active=%d voiceReady=%d canStart=%d awaitingTranscript=%d", project.id, active != nil ? 1 : 0, voiceReady ? 1 : 0, project.canStart ? 1 : 0, awaitingTranscript ? 1 : 0)
      return
    }
    active = project; self.mic = mic; recordingAnchor = mic; setNeedsLayout(); layoutIfNeeded(); pressing = touching; generation += 1
    downAt = ProcessInfo.processInfo.systemUptime
    sendArmed = false; cancelArmed = false; sendProgress = 0; cancelProgress = 0
    let token = generation; feedback.prepare()
    func disableOthers(_ view: UIView) {
      if let button = view as? UIButton, button !== mic { button.isEnabled = false }
      view.subviews.forEach(disableOthers)
    }
    disableOthers(stack)
    VoiceRecorder.requestPermission { [weak self] allowed in
      guard let self = self, self.active != nil, self.generation == token else { return }
      guard allowed else { NSLog("[dashboard-mic] microphone permission denied"); self.finish(cancel: true); self.onError?(VoiceRecorder.deniedMessage); return }
      do {
        try self.recorder.start(); self.feedback.impactOccurred()
        self.recording = true
        mic.configuration?.image = UIImage(systemName: "mic.fill"); mic.configuration?.background.backgroundColor = .clear
        mic.configuration?.baseForegroundColor = .systemRed; mic.backgroundColor = .clear
        mic.accessibilityValue = "0 seconds"
        self.bar.tick(elapsed: 0, level: 0)
        self.presentBar()
        if self.pressing { self.panGestureRecognizer.isEnabled = false }
        UIAccessibility.post(notification: .announcement, argument: "Recording to \(project.name).")
      } catch { NSLog("[dashboard-mic] recorder start failed: %@", error.localizedDescription); self.finish(cancel: true); self.onError?(error.localizedDescription) }
    }
  }
  private func finish(cancel: Bool) {
    guard let project = active else { return }
    let releasePoint = pressing ? fingerInWindow : nil
    generation += 1; pressing = false; active = nil; recording = false; panGestureRecognizer.isEnabled = true
    sendArmed = false; cancelArmed = false; sendProgress = 0; cancelProgress = 0
    bar.update(active: false, destination: project.name)
    syncTrayLift(animated: true)
    if cancel { recorder.cancel() } else if let result = recorder.stop() {
      // No native lockout after a send: the next mic is usable immediately.
      UIImpactFeedbackGenerator(style: .light).impactOccurred()
      // Same confetti burst as the composer, from where the finger released (or the mic when tap-to-send).
      let origin = releasePoint.map { convert($0, from: nil) } ?? mic.map { convert($0.center, from: $0.superview) }
      if let origin = origin { Effects.confetti(in: self, from: origin) }
      onAction?(DashboardActionPayload(action: "voice", project: project.id, assistant: project.assistant, path: result.url.path, send: true))
    }
    render()
  }
}
