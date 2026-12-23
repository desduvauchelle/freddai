import UIKit

/// Hosts the thread / project / call-review content inside the page sheet.
///
/// In conversation and commander mode the navigation bar is a passthrough bar that forwards
/// every touch (except its buttons) to the web header, and the web view is pinned to the top of
/// the sheet. That leaves UIKit's 5pt grabber as the only native area that starts a pull-down
/// dismissal. The content fills the whole sheet (so it paints its own background up to the top
/// edge and nothing is visible as a band), is pushed down by `handleHeight` through
/// `additionalSafeAreaInsets`, and a clear, touch-swallowing strip is overlaid on the top
/// `handleHeight` points so the sheet's pan gesture, not the web view, receives drags there.
/// Only UIKit's grabber pill is visible.
final class SheetHostViewController: UIViewController {
  static let handleHeight: CGFloat = 32

  let content: UIViewController
  private let handle = UIView()
  /// iPad: called when the user drags the top strip upward (expand to full page).
  var onExpandSwipe: (() -> Void)?
  /// iPad: size the form sheet from the presenting screen (and refit on rotation).
  var fitsPresentingScreen = false
  /// iPad: draw the grabber pill ourselves (the system one is switched off so the strip receives the touches).
  var drawsOwnGrabber = false
  private var fittedScreen: CGSize = .zero
  private var previousAdditionalInsets: UIEdgeInsets = .zero

  init(content: UIViewController) {
    self.content = content
    super.init(nibName: nil, bundle: nil)
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = ComposerView.threadBackground

    handle.translatesAutoresizingMaskIntoConstraints = false
    handle.backgroundColor = .clear
    handle.isUserInteractionEnabled = true
    handle.isAccessibilityElement = false
    handle.accessibilityIdentifier = "sheet-drag-handle"
    view.addSubview(handle)
    if onExpandSwipe != nil {  // iPad only; the iPhone sheet gets no extra recognizer
      let swipe = UIPanGestureRecognizer(target: self, action: #selector(handlePan(_:)))
      swipe.delegate = self
      handle.addGestureRecognizer(swipe)
    }
    if drawsOwnGrabber {
      // UIKit's own grabber view sits above this strip and takes its touches, so the strip would never see the upward drag.
      let pill = UIView()
      pill.translatesAutoresizingMaskIntoConstraints = false
      pill.backgroundColor = .tertiaryLabel
      pill.layer.cornerRadius = 2.5
      pill.isUserInteractionEnabled = false
      handle.addSubview(pill)
      NSLayoutConstraint.activate([
        pill.centerXAnchor.constraint(equalTo: handle.centerXAnchor),
        pill.topAnchor.constraint(equalTo: handle.topAnchor, constant: 6),
        pill.widthAnchor.constraint(equalToConstant: 36),
        pill.heightAnchor.constraint(equalToConstant: 5),
      ])
    }

    NSLayoutConstraint.activate([
      handle.topAnchor.constraint(equalTo: view.topAnchor),
      handle.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      handle.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      handle.heightAnchor.constraint(equalToConstant: Self.handleHeight),
    ])
    HitchProbe.span("host.attachContent") { attachContent() }
  }

  private var contentConstraints: [NSLayoutConstraint] = []

  func attachContent() {
    guard content.parent == nil else { return }
    addChild(content)
    previousAdditionalInsets = content.additionalSafeAreaInsets
    content.additionalSafeAreaInsets.top = previousAdditionalInsets.top + Self.handleHeight
    content.view.translatesAutoresizingMaskIntoConstraints = false
    view.insertSubview(content.view, belowSubview: handle)
    contentConstraints = [
      content.view.topAnchor.constraint(equalTo: view.topAnchor),
      content.view.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      content.view.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      content.view.bottomAnchor.constraint(equalTo: view.bottomAnchor),
    ]
    NSLayoutConstraint.activate(contentConstraints)
    content.didMove(toParent: self)
  }

  func fitToPresentingScreen(_ screen: CGSize) {
    guard fitsPresentingScreen, screen.width > 0, screen.height > 0, screen != fittedScreen else { return }
    fittedScreen = screen
    let landscape = screen.width > screen.height
    let size = CGSize(width: landscape ? min(screen.width - 80, 1100) : screen.width - 16, height: screen.height - 32)
    NavLog.note("sheet.size screen=\(Int(screen.width))x\(Int(screen.height)) preferred=\(Int(size.width))x\(Int(size.height))")
    preferredContentSize = size
  }

  override func viewDidLayoutSubviews() {
    HitchProbe.span("host.didLayout.super") { super.viewDidLayoutSubviews() }
    if let screen = view.window?.bounds.size ?? presentingViewController?.view.bounds.size { fitToPresentingScreen(screen) }
  }

  @objc private func handlePan(_ pan: UIPanGestureRecognizer) {
    let t = pan.translation(in: nil)  // window space: the sheet itself moves with the finger, so a view-relative translation shrinks
    guard pan.state == .ended || pan.state == .changed else { return }
    // The sheet rubber-bands under an upward drag, so the measured travel is far smaller than the finger's (about 20pt for a 300pt drag in the simulator).
    if t.y < -18 && abs(t.y) > abs(t.x) {
      pan.isEnabled = false; pan.isEnabled = true  // fire once per drag
      onExpandSwipe?()
    }
  }

  override var childForStatusBarStyle: UIViewController? { content }
  override var childForStatusBarHidden: UIViewController? { content }

  /// Releases the content so the plugin can re-attach it to the root view controller.
  func detachContent() {
    guard content.parent === self else { return }
    NSLayoutConstraint.deactivate(contentConstraints)
    contentConstraints.removeAll()
    content.willMove(toParent: nil)
    content.view.removeFromSuperview()
    content.removeFromParent()
    content.additionalSafeAreaInsets = previousAdditionalInsets
  }
}

extension SheetHostViewController: UIGestureRecognizerDelegate {
  func gestureRecognizerShouldBegin(_ g: UIGestureRecognizer) -> Bool {
    // The decision (upward and mostly vertical) is made in handlePan from the translation: the velocity is still ~0 when a pan begins.
    onExpandSwipe != nil
  }
  func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
}
