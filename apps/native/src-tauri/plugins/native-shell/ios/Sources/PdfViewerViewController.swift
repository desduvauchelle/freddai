import UIKit
import PDFKit

/// Full-screen native PDF viewer (PDFKit) presented over the whole app.
/// Continuous vertical paging, opens fit-to-width, native pinch zoom, double-tap zoom, a fading page pill, share, and a loud error state.
final class PdfViewerViewController: UIViewController, UIGestureRecognizerDelegate {
  /// Called once when the viewer goes away (close button or system dismissal).
  var onDismissed: (() -> Void)?

  private enum Outcome {
    case document(PDFDocument, Data)
    case failure(reason: String, data: Data?)
  }
  /// PDFDocument is built on a background task and only touched on the main actor afterwards.
  private struct Box: @unchecked Sendable { let outcome: Outcome }

  private let fileName: String
  private let dataBase64: String
  private var pdfData: Data?
  private var notified = false

  private let bar = UIView()
  private let titleLabel = UILabel()
  private let closeButton = UIButton(type: .system)
  private let shareButton = UIButton(type: .system)
  private let pdfView = PDFView()
  private let spinner = UIActivityIndicatorView(style: .large)
  private let pill = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterial))
  private let pillLabel = UILabel()
  private var pillHide: DispatchWorkItem?
  private var errorView: UIView?
  private var offsetObservation: NSKeyValueObservation?
  private var lastSize = CGSize.zero
  private var wasFit = true
  private var shareFile: URL?
  private var userScrolled = false

  init(name: String, dataBase64: String) {
    self.fileName = name.isEmpty ? "document.pdf" : name
    self.dataBase64 = dataBase64
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = .fullScreen
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  // MARK: Lifecycle

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    view.accessibilityViewIsModal = true

    bar.backgroundColor = .systemBackground
    bar.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(bar)

    titleLabel.text = fileName
    titleLabel.font = .preferredFont(forTextStyle: .headline)
    titleLabel.adjustsFontForContentSizeCategory = true
    titleLabel.textColor = .label
    titleLabel.textAlignment = .center
    titleLabel.lineBreakMode = .byTruncatingMiddle
    titleLabel.accessibilityTraits = .header
    titleLabel.translatesAutoresizingMaskIntoConstraints = false

    closeButton.setTitle("Close", for: .normal)
    closeButton.titleLabel?.font = .preferredFont(forTextStyle: .body)
    closeButton.accessibilityLabel = "Close PDF"
    closeButton.accessibilityIdentifier = "pdf-close"
    closeButton.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
    closeButton.translatesAutoresizingMaskIntoConstraints = false

    shareButton.setImage(UIImage(systemName: "square.and.arrow.up"), for: .normal)
    shareButton.accessibilityLabel = "Share PDF"
    shareButton.accessibilityIdentifier = "pdf-share"
    shareButton.addTarget(self, action: #selector(shareTapped), for: .touchUpInside)
    shareButton.translatesAutoresizingMaskIntoConstraints = false
    shareButton.isHidden = true

    let separator = UIView()
    separator.backgroundColor = .separator
    separator.translatesAutoresizingMaskIntoConstraints = false
    [titleLabel, closeButton, shareButton, separator].forEach { bar.addSubview($0) }

    pdfView.displayMode = .singlePageContinuous
    pdfView.displayDirection = .vertical
    pdfView.autoScales = true
    pdfView.displaysPageBreaks = true
    pdfView.pageShadowsEnabled = true
    pdfView.backgroundColor = .systemGroupedBackground
    pdfView.isHidden = true
    pdfView.accessibilityLabel = "PDF document"
    pdfView.translatesAutoresizingMaskIntoConstraints = false
    view.insertSubview(pdfView, belowSubview: bar)

    let doubleTap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
    doubleTap.numberOfTapsRequired = 2
    doubleTap.delegate = self
    // On the root view (not PDFView) so PDFKit's own double-tap handling cannot swallow it; cancelsTouchesInView stays false.
    doubleTap.cancelsTouchesInView = false
    view.addGestureRecognizer(doubleTap)

    spinner.translatesAutoresizingMaskIntoConstraints = false
    spinner.hidesWhenStopped = true
    spinner.accessibilityLabel = "Loading PDF"
    view.addSubview(spinner)
    spinner.startAnimating()

    pill.layer.cornerRadius = 15
    pill.clipsToBounds = true
    pill.alpha = 0
    pill.isUserInteractionEnabled = false
    pill.translatesAutoresizingMaskIntoConstraints = false
    pillLabel.font = .monospacedDigitSystemFont(ofSize: 15, weight: .semibold)
    pillLabel.textColor = .label
    pillLabel.translatesAutoresizingMaskIntoConstraints = false
    pill.contentView.addSubview(pillLabel)
    view.addSubview(pill)

    let guide = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      bar.topAnchor.constraint(equalTo: view.topAnchor),
      bar.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      bar.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      bar.bottomAnchor.constraint(equalTo: guide.topAnchor, constant: 48),
      closeButton.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 16),
      closeButton.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
      closeButton.heightAnchor.constraint(equalToConstant: 48),
      closeButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 44),
      shareButton.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -16),
      shareButton.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
      shareButton.heightAnchor.constraint(equalToConstant: 48),
      shareButton.widthAnchor.constraint(equalToConstant: 44),
      titleLabel.centerYAnchor.constraint(equalTo: closeButton.centerYAnchor),
      titleLabel.centerXAnchor.constraint(equalTo: bar.centerXAnchor),
      titleLabel.leadingAnchor.constraint(greaterThanOrEqualTo: closeButton.trailingAnchor, constant: 12),
      titleLabel.trailingAnchor.constraint(lessThanOrEqualTo: shareButton.leadingAnchor, constant: -12),
      separator.leadingAnchor.constraint(equalTo: bar.leadingAnchor),
      separator.trailingAnchor.constraint(equalTo: bar.trailingAnchor),
      separator.bottomAnchor.constraint(equalTo: bar.bottomAnchor),
      separator.heightAnchor.constraint(equalToConstant: 1 / UIScreen.main.scale),
      pdfView.topAnchor.constraint(equalTo: bar.bottomAnchor),
      pdfView.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      pdfView.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      pdfView.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      pill.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      pill.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -16),
      pillLabel.topAnchor.constraint(equalTo: pill.contentView.topAnchor, constant: 6),
      pillLabel.bottomAnchor.constraint(equalTo: pill.contentView.bottomAnchor, constant: -6),
      pillLabel.leadingAnchor.constraint(equalTo: pill.contentView.leadingAnchor, constant: 14),
      pillLabel.trailingAnchor.constraint(equalTo: pill.contentView.trailingAnchor, constant: -14),
    ])

    NotificationCenter.default.addObserver(self, selector: #selector(scaleChanged), name: .PDFViewScaleChanged, object: pdfView)
    NotificationCenter.default.addObserver(self, selector: #selector(pageChanged), name: .PDFViewPageChanged, object: pdfView)
    load()
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    guard pdfView.document != nil, pdfView.bounds.size != lastSize else { return }
    // Rotation / split-view resize: stay fit-to-width unless the reader zoomed in.
    if wasFit { pdfView.autoScales = true }
    lastSize = pdfView.bounds.size
    updateScaleLimits()
  }

  override func viewWillTransition(to size: CGSize, with coordinator: UIViewControllerTransitionCoordinator) {
    wasFit = isAtFit
    super.viewWillTransition(to: size, with: coordinator)
    coordinator.animate(alongsideTransition: nil) { [weak self] _ in
      guard let self else { return }
      if self.wasFit { self.pdfView.autoScales = true }
      self.updateScaleLimits()
    }
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    if isBeingDismissed { finish() }
  }

  deinit { cleanUpShareFile() }

  // MARK: Loading

  private func load() {
    let base64 = dataBase64
    let name = fileName
    Task { [weak self] in
      let box = await Task.detached(priority: .userInitiated) { () -> Box in
        guard let data = Data(base64Encoded: base64, options: .ignoreUnknownCharacters) else {
          return Box(outcome: .failure(reason: "The file is damaged or isn't a valid PDF (\(Self.size(base64.utf8.count * 3 / 4)))", data: nil))
        }
        guard let doc = PDFDocument(data: data) else {
          return Box(outcome: .failure(reason: "The file is damaged or isn't a valid PDF (\(Self.size(data.count)))", data: data))
        }
        if doc.isLocked && !doc.unlock(withPassword: "") {
          return Box(outcome: .failure(reason: "This PDF is password-protected", data: data))
        }
        if doc.pageCount == 0 {
          return Box(outcome: .failure(reason: "The PDF has no pages", data: data))
        }
        return Box(outcome: .document(doc, data))
      }.value
      await MainActor.run { [weak self] in
        guard let self else { return }
        switch box.outcome {
        case let .document(doc, data): self.show(doc, data: data, name: name)
        case let .failure(reason, data): self.showError(reason: reason, data: data)
        }
      }
    }
  }

  private static func size(_ bytes: Int) -> String { ByteCountFormatter.string(fromByteCount: Int64(bytes), countStyle: .file) }

  private func show(_ doc: PDFDocument, data: Data, name: String) {
    NavLog.note("[pdf-viewer] opened name=\(name) bytes=\(data.count) pages=\(doc.pageCount)")
    pdfData = data
    spinner.stopAnimating()
    pdfView.document = doc
    pdfView.isHidden = false
    shareButton.isHidden = false
    view.layoutIfNeeded()
    pdfView.autoScales = true
    lastSize = pdfView.bounds.size
    updateScaleLimits()
    scrollToTop()
    // PDFKit finishes its first layout asynchronously and can leave the first page partly scrolled off.
    for delay in [0.25, 0.6, 1.0] {
      DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in if self?.userScrolled == false { self?.scrollToTop() } }
    }
    observeScrolling()
    disablePdfKitDoubleTaps(pdfView)
    updatePill()
  }

  /// PDFKit ships its own double-tap handling (smart zoom / word selection) that fights ours: turn it off so the gesture on the root view owns double taps.
  private func disablePdfKitDoubleTaps(_ root: UIView) {
    for g in root.gestureRecognizers ?? [] {
      if let tap = g as? UITapGestureRecognizer, tap.numberOfTapsRequired == 2 { tap.isEnabled = false }
    }
    root.subviews.forEach(disablePdfKitDoubleTaps)
  }

  private func scrollToTop() {
    guard let page = pdfView.document?.page(at: 0) else { return }
    let box = page.bounds(for: pdfView.displayBox)
    pdfView.go(to: PDFDestination(page: page, at: CGPoint(x: box.minX, y: box.maxY)))
    if let scroll = pdfScrollView, scroll.contentOffset.y > -scroll.adjustedContentInset.top {
      scroll.setContentOffset(CGPoint(x: scroll.contentOffset.x, y: -scroll.adjustedContentInset.top), animated: false)
    }
  }

  private func showError(reason: String, data: Data?) {
    NavLog.diag("pdfViewer.failed reason=\(reason) bytes=\(data?.count ?? dataBase64.utf8.count * 3 / 4) name=\(fileName)")
    pdfData = data
    spinner.stopAnimating()
    pdfView.isHidden = true

    let icon = UIImageView(image: UIImage(systemName: "doc.badge.ellipsis"))
    icon.tintColor = .secondaryLabel
    icon.preferredSymbolConfiguration = UIImage.SymbolConfiguration(pointSize: 44, weight: .light)
    let title = UILabel()
    title.text = "Couldn't open this PDF"
    title.font = .preferredFont(forTextStyle: .title3)
    title.adjustsFontForContentSizeCategory = true
    title.textAlignment = .center
    title.numberOfLines = 0
    title.accessibilityTraits = .header
    let detail = UILabel()
    detail.text = reason
    detail.font = .preferredFont(forTextStyle: .subheadline)
    detail.adjustsFontForContentSizeCategory = true
    detail.textColor = .secondaryLabel
    detail.textAlignment = .center
    detail.numberOfLines = 0
    let stack = UIStackView(arrangedSubviews: [icon, title, detail])
    if data != nil {
      var config = UIButton.Configuration.filled()
      config.title = "Share / Open in…"
      config.image = UIImage(systemName: "square.and.arrow.up")
      config.imagePadding = 8
      config.cornerStyle = .capsule
      config.contentInsets = NSDirectionalEdgeInsets(top: 14, leading: 24, bottom: 14, trailing: 24)
      let share = UIButton(configuration: config)
      share.accessibilityIdentifier = "pdf-error-share"
      share.addTarget(self, action: #selector(shareTapped), for: .touchUpInside)
      stack.addArrangedSubview(share)
      stack.setCustomSpacing(24, after: detail)
    }
    var closeConfig = UIButton.Configuration.plain()
    closeConfig.title = "Close"
    let close = UIButton(configuration: closeConfig)
    close.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
    stack.addArrangedSubview(close)
    stack.axis = .vertical
    stack.alignment = .center
    stack.spacing = 12
    stack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(stack)
    NSLayoutConstraint.activate([
      stack.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      stack.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      stack.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 32),
      stack.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -32),
    ])
    errorView = stack
    UIAccessibility.post(notification: .screenChanged, argument: title)
  }

  // MARK: Zoom

  private var fitScale: CGFloat { pdfView.scaleFactorForSizeToFit }
  private var isAtFit: Bool {
    pdfView.document == nil || pdfView.autoScales || abs(pdfView.scaleFactor - fitScale) < 0.01
  }

  private func updateScaleLimits() {
    let fit = fitScale
    guard fit > 0 else { return }
    pdfView.minScaleFactor = fit
    pdfView.maxScaleFactor = fit * 6
  }

  @objc private func doubleTapped(_ gesture: UITapGestureRecognizer) {
    guard pdfView.document != nil else { return }
    let point = gesture.location(in: pdfView)
    if isAtFit {
      let page = pdfView.page(for: point, nearest: true)
      let target = fitScale * 2.5
      let pagePoint = page.map { pdfView.convert(point, to: $0) }
      pdfView.autoScales = false
      pdfView.scaleFactor = target
      if let page, let pagePoint {
        // Re-centre the tapped point in the viewport now that the scale changed.
        let w = pdfView.bounds.width / target, h = pdfView.bounds.height / target
        pdfView.go(to: CGRect(x: pagePoint.x - w / 2, y: pagePoint.y - h / 2, width: w, height: h), on: page)
      }
    } else {
      pdfView.autoScales = true
    }
    pdfView.clearSelection()
  }

  func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool {
    pdfView.document != nil && !pdfView.isHidden && pdfView.bounds.contains(touch.location(in: pdfView))
  }

  func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }

  // MARK: Page indicator

  @objc private func userPanned() { userScrolled = true }

  @objc private func scaleChanged() { wasFit = isAtFit }

  @objc private func pageChanged() { updatePill() }

  private func updatePill() {
    guard let doc = pdfView.document, let page = pdfView.currentPage else { return }
    let text = "\(doc.index(for: page) + 1) / \(doc.pageCount)"
    pillLabel.text = text
    pill.isAccessibilityElement = true
    pill.accessibilityLabel = "Page \(doc.index(for: page) + 1) of \(doc.pageCount)"
    showPill()
  }

  private func showPill() {
    pillHide?.cancel()
    UIView.animate(withDuration: 0.15) { self.pill.alpha = 1 }
    let item = DispatchWorkItem { [weak self] in
      UIView.animate(withDuration: 0.35) { self?.pill.alpha = 0 }
    }
    pillHide = item
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: item)
  }

  private var pdfScrollView: UIScrollView? {
    func find(_ v: UIView) -> UIScrollView? {
      if let s = v as? UIScrollView { return s }
      for sub in v.subviews { if let s = find(sub) { return s } }
      return nil
    }
    return find(pdfView)
  }

  private func observeScrolling() {
    guard let scroll = pdfScrollView else { return }
    scroll.panGestureRecognizer.addTarget(self, action: #selector(userPanned))
    offsetObservation = scroll.observe(\.contentOffset, options: [.new]) { [weak self] _, _ in
      guard let self, self.pdfView.document != nil else { return }
      self.showPill()
    }
  }

  // MARK: Actions

  @objc private func closeTapped() {
    dismiss(animated: true) { [weak self] in self?.finish() }
  }

  @objc private func shareTapped(_ sender: UIView) {
    guard let data = pdfData else { return }
    cleanUpShareFile()
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent("pdf-share-\(UUID().uuidString)", isDirectory: true)
    var name = (fileName as NSString).lastPathComponent.replacingOccurrences(of: "/", with: "-")
    if !name.lowercased().hasSuffix(".pdf") { name += ".pdf" }
    let url = dir.appendingPathComponent(name)
    do {
      try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
      try data.write(to: url, options: .atomic)
    } catch {
      NavLog.diag("pdfViewer.shareFailed reason=\(error.localizedDescription) bytes=\(data.count)")
      let alert = UIAlertController(title: "Couldn't share this PDF", message: error.localizedDescription, preferredStyle: .alert)
      alert.addAction(UIAlertAction(title: "OK", style: .default))
      present(alert, animated: true)
      return
    }
    shareFile = dir
    let sheet = UIActivityViewController(activityItems: [url], applicationActivities: nil)
    sheet.completionWithItemsHandler = { [weak self] _, _, _, _ in self?.cleanUpShareFile() }
    if let popover = sheet.popoverPresentationController {
      let source: UIView = (sender is UIButton) ? sender : shareButton
      popover.sourceView = source
      popover.sourceRect = source.bounds
    }
    present(sheet, animated: true)
  }

  private func cleanUpShareFile() {
    if let dir = shareFile { try? FileManager.default.removeItem(at: dir) }
    shareFile = nil
  }

  private func finish() {
    guard !notified else { return }
    notified = true
    pillHide?.cancel()
    cleanUpShareFile()
    onDismissed?()
  }
}
