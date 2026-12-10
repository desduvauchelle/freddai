import UIKit

/// Full-screen native image viewer presented over the whole app (thread sheet and dashboard included).
/// Pinch/double-tap zoom, swipe-down or close to dismiss, optional caption, action pills and a status line.
final class ImageViewerViewController: UIViewController, UIScrollViewDelegate, UIGestureRecognizerDelegate {
  /// Called once when the viewer goes away (close button, tap, swipe down or system dismissal).
  var onDismissed: (() -> Void)?
  /// Called with the action id each time an action pill is tapped; the viewer stays open.
  var onAction: ((String) -> Void)?

  private let src: String
  private let imageTitle: String
  private let captionText: String
  private let actions: [ImageViewerAction]

  private let scrollView = UIScrollView()
  private let imageView = UIImageView()
  private let spinner = UIActivityIndicatorView(style: .large)
  private let errorLabel = UILabel()
  private let closeButton = UIButton(type: .system)
  private let chrome = UIView()
  private let gradient = CAGradientLayer()
  private let captionLabel = UILabel()
  private let pills = PillFlowView()
  private let statusLabel = UILabel()
  private var notified = false
  private var loadTask: URLSessionDataTask?
  private var pendingStatus: (String, Bool)?
  private var dragStart = CGPoint.zero

  init(src: String, title: String, caption: String, actions: [ImageViewerAction]) {
    self.src = src
    self.imageTitle = title
    self.captionText = caption
    self.actions = actions
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = .overFullScreen
    modalTransitionStyle = .crossDissolve
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override var preferredStatusBarStyle: UIStatusBarStyle { .lightContent }

  // MARK: Status

  func setStatus(message: String, error: Bool) {
    guard isViewLoaded else { pendingStatus = (message, error); return }
    statusLabel.text = message
    statusLabel.textColor = error ? UIColor(red: 1, green: 0.45, blue: 0.42, alpha: 1) : UIColor.white.withAlphaComponent(0.7)
    statusLabel.isHidden = message.isEmpty
    if !message.isEmpty { UIAccessibility.post(notification: .announcement, argument: message) }
  }

  // MARK: Lifecycle

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .black

    scrollView.delegate = self
    scrollView.minimumZoomScale = 1
    scrollView.maximumZoomScale = 4
    scrollView.showsHorizontalScrollIndicator = false
    scrollView.showsVerticalScrollIndicator = false
    scrollView.contentInsetAdjustmentBehavior = .never
    scrollView.bouncesZoom = true
    scrollView.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(scrollView)

    imageView.contentMode = .scaleAspectFit
    imageView.isUserInteractionEnabled = true
    imageView.isAccessibilityElement = true
    imageView.accessibilityLabel = imageTitle
    imageView.accessibilityTraits = .image
    scrollView.addSubview(imageView)

    spinner.color = .white
    spinner.translatesAutoresizingMaskIntoConstraints = false
    spinner.hidesWhenStopped = true
    view.addSubview(spinner)

    errorLabel.numberOfLines = 0
    errorLabel.textAlignment = .center
    errorLabel.font = .systemFont(ofSize: 15, weight: .medium)
    errorLabel.textColor = UIColor(red: 1, green: 0.45, blue: 0.42, alpha: 1)
    errorLabel.isHidden = true
    errorLabel.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(errorLabel)

    // Bottom chrome over a dark gradient.
    chrome.translatesAutoresizingMaskIntoConstraints = false
    chrome.isUserInteractionEnabled = true
    gradient.colors = [UIColor.black.withAlphaComponent(0).cgColor, UIColor.black.withAlphaComponent(0.85).cgColor]
    chrome.layer.insertSublayer(gradient, at: 0)
    view.addSubview(chrome)

    captionLabel.text = captionText
    captionLabel.numberOfLines = 4
    captionLabel.lineBreakMode = .byTruncatingMiddle
    captionLabel.font = .monospacedSystemFont(ofSize: 12, weight: .regular)
    captionLabel.textColor = UIColor.white.withAlphaComponent(0.72)
    captionLabel.isHidden = captionText.isEmpty

    for action in actions {
      var cfg = UIButton.Configuration.gray()
      cfg.title = action.label
      cfg.baseForegroundColor = .white
      cfg.cornerStyle = .capsule
      cfg.contentInsets = NSDirectionalEdgeInsets(top: 8, leading: 14, bottom: 8, trailing: 14)
      let button = UIButton(configuration: cfg)
      button.accessibilityLabel = action.label
      let id = action.id
      button.addAction(UIAction { [weak self] _ in self?.onAction?(id) }, for: .touchUpInside)
      pills.addPill(button)
    }
    pills.isHidden = actions.isEmpty

    statusLabel.numberOfLines = 0
    statusLabel.font = .systemFont(ofSize: 13, weight: .medium)
    statusLabel.isHidden = true

    let stack = UIStackView(arrangedSubviews: [captionLabel, pills, statusLabel])
    stack.axis = .vertical
    stack.spacing = 10
    stack.alignment = .fill
    stack.translatesAutoresizingMaskIntoConstraints = false
    chrome.addSubview(stack)

    // Close button: white glyph on a translucent dark circle, 44pt target.
    var closeCfg = UIButton.Configuration.plain()
    closeCfg.image = UIImage(systemName: "xmark.circle.fill", withConfiguration: UIImage.SymbolConfiguration(pointSize: 28, weight: .regular))
    closeCfg.baseForegroundColor = .white
    closeButton.configuration = closeCfg
    closeButton.backgroundColor = UIColor.black.withAlphaComponent(0.45)
    closeButton.layer.cornerRadius = 22
    closeButton.accessibilityLabel = "Close"
    closeButton.addTarget(self, action: #selector(closeTapped), for: .touchUpInside)
    closeButton.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(closeButton)

    let guide = view.safeAreaLayoutGuide
    NSLayoutConstraint.activate([
      scrollView.topAnchor.constraint(equalTo: guide.topAnchor),
      scrollView.bottomAnchor.constraint(equalTo: guide.bottomAnchor),
      scrollView.leadingAnchor.constraint(equalTo: guide.leadingAnchor),
      scrollView.trailingAnchor.constraint(equalTo: guide.trailingAnchor),
      spinner.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      spinner.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      errorLabel.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      errorLabel.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 24),
      errorLabel.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -24),
      closeButton.topAnchor.constraint(equalTo: guide.topAnchor, constant: 8),
      closeButton.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -12),
      closeButton.widthAnchor.constraint(equalToConstant: 44),
      closeButton.heightAnchor.constraint(equalToConstant: 44),
      chrome.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      chrome.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      chrome.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      stack.topAnchor.constraint(equalTo: chrome.topAnchor, constant: 32),
      stack.leadingAnchor.constraint(equalTo: guide.leadingAnchor, constant: 16),
      stack.trailingAnchor.constraint(equalTo: guide.trailingAnchor, constant: -16),
      stack.bottomAnchor.constraint(equalTo: guide.bottomAnchor, constant: -12),
    ])

    let doubleTap = UITapGestureRecognizer(target: self, action: #selector(doubleTapped(_:)))
    doubleTap.numberOfTapsRequired = 2
    scrollView.addGestureRecognizer(doubleTap)
    let singleTap = UITapGestureRecognizer(target: self, action: #selector(singleTapped(_:)))
    singleTap.require(toFail: doubleTap)
    scrollView.addGestureRecognizer(singleTap)
    let pan = UIPanGestureRecognizer(target: self, action: #selector(panned(_:)))
    pan.delegate = self
    view.addGestureRecognizer(pan)

    if let pending = pendingStatus { pendingStatus = nil; setStatus(message: pending.0, error: pending.1) }
    loadImage()
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    gradient.frame = chrome.bounds
    if scrollView.zoomScale == 1 { layoutImage() }
    centerImage()
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    if isBeingDismissed || presentingViewController == nil { notifyDismissed() }
  }

  private func notifyDismissed() {
    guard !notified else { return }
    notified = true
    loadTask?.cancel()
    onDismissed?()
  }

  // MARK: Loading

  private func loadImage() {
    spinner.startAnimating()
    let raw = src.trimmingCharacters(in: .whitespacesAndNewlines)
    if raw.lowercased().hasPrefix("data:") {
      DispatchQueue.global(qos: .userInitiated).async { [weak self] in
        let result = Self.decodeDataURL(raw)
        DispatchQueue.main.async { self?.finish(result) }
      }
      return
    }
    guard let url = URL(string: raw), let scheme = url.scheme?.lowercased(), scheme == "http" || scheme == "https" else {
      finish(.failure(ViewerError("unsupported image address")))
      return
    }
    loadTask = URLSession.shared.dataTask(with: url) { [weak self] data, response, error in
      let result: Result<UIImage, ViewerError>
      if let error = error as NSError? {
        if error.code == NSURLErrorCancelled { return }
        result = .failure(ViewerError(error.localizedDescription))
      } else if let http = response as? HTTPURLResponse, !(200..<300).contains(http.statusCode) {
        result = .failure(ViewerError("HTTP \(http.statusCode)"))
      } else if let data, let image = UIImage(data: data) {
        result = .success(image)
      } else {
        result = .failure(ViewerError("the data is not a readable image"))
      }
      DispatchQueue.main.async { self?.finish(result) }
    }
    loadTask?.resume()
  }

  private struct ViewerError: Error {
    let reason: String
    init(_ reason: String) { self.reason = reason }
  }

  private static func decodeDataURL(_ raw: String) -> Result<UIImage, ViewerError> {
    guard let comma = raw.firstIndex(of: ",") else { return .failure(ViewerError("malformed data URL")) }
    let header = raw[raw.startIndex..<comma].lowercased()
    let payload = String(raw[raw.index(after: comma)...])
    let data: Data?
    if header.contains(";base64") {
      data = Data(base64Encoded: payload, options: .ignoreUnknownCharacters)
    } else {
      data = payload.removingPercentEncoding?.data(using: .utf8)
    }
    guard let data, let image = UIImage(data: data) else { return .failure(ViewerError("the data is not a readable image")) }
    return .success(image)
  }

  private func finish(_ result: Result<UIImage, ViewerError>) {
    spinner.stopAnimating()
    switch result {
    case .success(let image):
      imageView.image = image
      layoutImage()
      centerImage()
    case .failure(let error):
      errorLabel.text = "Could not load the image: \(error.reason)"
      errorLabel.isHidden = false
      UIAccessibility.post(notification: .announcement, argument: errorLabel.text)
    }
  }

  // MARK: Layout and zoom

  /// Sizes the image view to fit the scroll view at 1x.
  private func layoutImage() {
    guard let image = imageView.image, image.size.width > 0, image.size.height > 0 else { return }
    let bounds = scrollView.bounds.size
    guard bounds.width > 0, bounds.height > 0 else { return }
    let scale = min(bounds.width / image.size.width, bounds.height / image.size.height)
    let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
    imageView.transform = .identity
    imageView.frame = CGRect(origin: .zero, size: size)
    scrollView.contentSize = size
  }

  private func centerImage() {
    let bounds = scrollView.bounds.size
    let content = scrollView.contentSize
    let x = max((bounds.width - content.width) / 2, 0)
    let y = max((bounds.height - content.height) / 2, 0)
    scrollView.contentInset = UIEdgeInsets(top: y, left: x, bottom: y, right: x)
  }

  func viewForZooming(in scrollView: UIScrollView) -> UIView? { imageView.image == nil ? nil : imageView }
  func scrollViewDidZoom(_ scrollView: UIScrollView) { centerImage() }

  @objc private func doubleTapped(_ gesture: UITapGestureRecognizer) {
    guard imageView.image != nil else { return }
    if scrollView.zoomScale > 1.01 {
      scrollView.setZoomScale(1, animated: true)
    } else {
      let target: CGFloat = 2.5
      let point = gesture.location(in: imageView)
      let size = CGSize(width: scrollView.bounds.width / target, height: scrollView.bounds.height / target)
      scrollView.zoom(to: CGRect(x: point.x - size.width / 2, y: point.y - size.height / 2, width: size.width, height: size.height), animated: true)
    }
  }

  // MARK: Dismissal

  @objc private func singleTapped(_ gesture: UITapGestureRecognizer) {
    guard scrollView.zoomScale <= 1.01 else { return }
    dismissViewer()
  }

  @objc private func closeTapped() { dismissViewer() }

  private func dismissViewer() {
    dismiss(animated: true)
  }

  @objc private func panned(_ gesture: UIPanGestureRecognizer) {
    let translation = gesture.translation(in: view)
    switch gesture.state {
    case .changed:
      let dy = max(translation.y, 0)
      scrollView.transform = CGAffineTransform(translationX: translation.x * 0.3, y: dy)
      view.backgroundColor = UIColor.black.withAlphaComponent(max(1 - dy / 500, 0.3))
      chrome.alpha = max(1 - dy / 200, 0)
      closeButton.alpha = chrome.alpha
    case .ended, .cancelled:
      let velocity = gesture.velocity(in: view).y
      if gesture.state == .ended, translation.y > 120 || velocity > 900 {
        dismiss(animated: true)
      } else {
        UIView.animate(withDuration: 0.2) {
          self.scrollView.transform = .identity
          self.view.backgroundColor = .black
          self.chrome.alpha = 1
          self.closeButton.alpha = 1
        }
      }
    default: break
    }
  }

  func gestureRecognizerShouldBegin(_ gestureRecognizer: UIGestureRecognizer) -> Bool {
    guard let pan = gestureRecognizer as? UIPanGestureRecognizer else { return true }
    guard scrollView.zoomScale <= 1.01 else { return false }
    let v = pan.velocity(in: view)
    return v.y > 0 && abs(v.y) > abs(v.x)
  }

  func gestureRecognizer(_ gestureRecognizer: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}

/// Wraps its pill buttons onto as many lines as the available width needs.
private final class PillFlowView: UIView {
  private var pills: [UIView] = []
  private let spacing: CGFloat = 8

  func addPill(_ view: UIView) {
    pills.append(view)
    addSubview(view)
    invalidateIntrinsicContentSize()
  }

  private func arrange(width: CGFloat, apply: Bool) -> CGSize {
    var x: CGFloat = 0, y: CGFloat = 0, rowHeight: CGFloat = 0
    for pill in pills {
      let size = pill.sizeThatFits(CGSize(width: width, height: .greatestFiniteMagnitude))
      let w = min(size.width, width)
      if x > 0, x + w > width { x = 0; y += rowHeight + spacing; rowHeight = 0 }
      if apply { pill.frame = CGRect(x: x, y: y, width: w, height: size.height) }
      x += w + spacing
      rowHeight = max(rowHeight, size.height)
    }
    return CGSize(width: width, height: pills.isEmpty ? 0 : y + rowHeight)
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    _ = arrange(width: bounds.width, apply: true)
    invalidateIntrinsicContentSize()
  }

  override var intrinsicContentSize: CGSize {
    let width = bounds.width > 0 ? bounds.width : UIScreen.main.bounds.width - 32
    return CGSize(width: UIView.noIntrinsicMetric, height: arrange(width: width, apply: false).height)
  }
}
