import UIKit

/// Plain container that hosts the navigation controller (and through it the shell) full size. The thread-sheet machinery in
/// `NativeShellPlugin` reparents this one view controller between the app root and a sheet host.
final class ShellContainerViewController: UIViewController {
  let content: UIViewController

  init(content: UIViewController) {
    self.content = content
    super.init(nibName: nil, bundle: nil)
  }

  /// The shell decides whether the system's vertical bar is used (it turns it off while split view is on).
  @available(iOS 27.1, *)
  override var childForPreferredVerticalBarBehavior: UIViewController? { content }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = .systemBackground
    addChild(content)
    content.view.frame = view.bounds
    content.view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.addSubview(content.view)
    content.didMove(toParent: self)
  }

  /// Diagnostic snapshot for the "[commander-diag]" touch-blocker probe.
  var diagState: String { "content=\(type(of: content)) frame=\(content.view.frame)" }
}
