import UIKit

/// The one place that decides where a native presentation goes: the top-most presented view controller above the root.
/// Everything that presents (pickers, alerts, previews, the image viewer, the web overlay) goes through this so a presentation
/// started from inside a sheet stacks over it at screen level instead of being constrained to (or dropped by) that sheet's context.
enum TopPresenter {
  static func topMost(from root: UIViewController?) -> UIViewController? {
    guard var top = root else { return nil }
    while let next = top.presentedViewController, !next.isBeingDismissed { top = next }
    return top
  }
}

/// Full-screen host for the WKWebView while a web sheet/dialog is open. Presented `.overFullScreen` above the top-most native
/// presentation. A snapshot of the screen as it was sits at the back so the (transparent) web page reads as the same screen
/// with only the portaled web sheets/dialogs drawn on top.
final class WebOverlayViewController: UIViewController {
  private let snapshot: UIView?
  /// Called when UIKit dismissed the overlay behind the plugin's back, so the web view can be put back.
  var onDismissedExternally: (() -> Void)?

  init(snapshot: UIView?) {
    self.snapshot = snapshot
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = .overFullScreen
    modalPresentationCapturesStatusBarAppearance = false
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .clear
    if let snapshot {
      snapshot.frame = view.bounds
      snapshot.autoresizingMask = [.flexibleWidth, .flexibleHeight]
      snapshot.isUserInteractionEnabled = false
      view.addSubview(snapshot)
    }
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    if isBeingDismissed { onDismissedExternally?() }
  }
}
