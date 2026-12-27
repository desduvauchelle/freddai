import UIKit
import WebKit

/// A real iOS sheet around the WKWebView, for the web layer's own bottom sheets (Settings, Add project, the Scout sheets).
/// UIKit owns the sheet: corners, dimming, motion and the swipe down, including the hand-off from a web scroller that is at its top.
/// The page fills it and only decides what "closed" means. Presented and torn down by `WebSheetHost`.
final class WebSheetViewController: UIViewController {
  private let pad = UIDevice.current.userInterfaceIdiom == .pad
  private var fittedScreen: CGSize = .zero
  /// VoiceOver's two-finger "Z", the way out for people who cannot swipe the sheet away.
  var onEscape: (() -> Void)?

  init(screen: CGSize) {
    super.init(nibName: nil, bundle: nil)
    modalPresentationStyle = pad ? .formSheet : .pageSheet
    fit(screen)
    guard let sheet = sheetPresentationController else { return }
    if #available(iOS 16.0, *), !pad {
      sheet.detents = [.custom(identifier: .init("web")) { $0.maximumDetentValue }]
    } else {
      sheet.detents = [.large()]
    }
    sheet.prefersEdgeAttachedInCompactHeight = true
    sheet.prefersGrabberVisible = true
    sheet.prefersScrollingExpandsWhenScrolledToEdge = false
    sheet.preferredCornerRadius = 24
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func viewDidLoad() {
    super.viewDidLoad()
    view.backgroundColor = ComposerView.threadBackground
    view.accessibilityIdentifier = "web-sheet"
  }

  /// iPad: a card as wide as the settings column and nearly as tall as the screen.
  private func fit(_ screen: CGSize) {
    guard pad, screen.width > 0, screen.height > 0, screen != fittedScreen else { return }
    fittedScreen = screen
    preferredContentSize = CGSize(width: min(screen.width - 80, 800), height: screen.height - 64)
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    if let screen = view.window?.bounds.size { fit(screen) }
  }

  override func accessibilityPerformEscape() -> Bool {
    guard let onEscape else { return false }
    onEscape()
    return true
  }
}

/// Moves the web view into a `WebSheetViewController` and back.
///
/// The screen behind keeps showing a picture of itself (`cover`) while the web view is away, and for a moment after it is back:
/// the page still shows the sheet at that point, so the picture goes only once the page says it has drawn itself (`close` again).
final class WebSheetHost: NSObject, UIAdaptivePresentationControllerDelegate {
  private let shell: ShellViewController
  /// "swipe": UIKit dismissed the sheet. "swipe-attempt": the user tried while it was locked.
  private let onEvent: (String) -> Void
  private var sheet: WebSheetViewController?
  private var web: UIView?
  private var cover: UIView?
  private var presenting = false
  private var closing: [() -> Void] = []

  init(shell: ShellViewController, onEvent: @escaping (String) -> Void) {
    self.shell = shell
    self.onEvent = onEvent
  }

  var isOpen: Bool { sheet != nil }

  /// The first call presents the sheet with the page hidden (it has not switched to the sheet yet); later calls show it and update `locked`.
  /// Returns why it could not, or nil.
  func open(from root: UIViewController, locked: Bool) -> String? {
    if let sheet {
      guard closing.isEmpty else { return "closing" }
      sheet.isModalInPresentation = locked
      reveal()
      return nil
    }
    dropCover()
    guard !shell.isWebLifted else { return "webview-already-lifted" }
    guard let top = TopPresenter.topMost(from: root), let window = top.view.window else { return "no-presenter" }
    top.view.endEditing(true)
    guard let cover = top.view.snapshotView(afterScreenUpdates: false) else { return "snapshot-unavailable" }
    let sheet = WebSheetViewController(screen: window.bounds.size)
    sheet.loadViewIfNeeded()
    guard shell.liftWebView(into: sheet.view) else { return "lift-refused" }
    web = sheet.view.subviews.first { $0 is WKWebView }
    web?.alpha = 0
    cover.frame = top.view.bounds
    cover.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    cover.accessibilityElementsHidden = true
    top.view.addSubview(cover)
    self.cover = cover
    self.sheet = sheet
    sheet.isModalInPresentation = locked
    sheet.presentationController?.delegate = self
    sheet.onEscape = { [weak self, weak sheet] in
      guard let self, let sheet else { return }
      if sheet.isModalInPresentation { self.onEvent("swipe-attempt"); return }
      self.close { [weak self] in self?.onEvent("swipe") }
    }
    presenting = true
    NavLog.note("webSheet.open top=\(type(of: top)) locked=\(locked)")
    top.present(sheet, animated: true) { [weak self, weak sheet] in
      guard let self, let sheet, self.sheet === sheet else { return }
      self.presenting = false
      if !self.closing.isEmpty { self.slideAway() }
    }
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.8) { [weak self, weak sheet] in
      guard let self, let sheet, self.sheet === sheet else { return }
      self.reveal()  // the page never answered
    }
    return nil
  }

  private func reveal() {
    guard let web, web.alpha < 1 else { return }
    UIView.animate(withDuration: 0.12) { web.alpha = 1 }
  }

  /// Slides the sheet away and puts the web view back under the cover, then calls `done`. With no sheet up it removes the cover.
  func close(_ done: @escaping () -> Void) {
    guard sheet != nil else { dropCover(); done(); return }
    closing.append(done)
    if closing.count == 1 && !presenting { slideAway() }  // UIKit ignores a dismissal while the presentation is still running
  }

  private func slideAway() {
    guard let sheet else { return }
    NavLog.note("webSheet.close")
    shell.cancelPickerIfAny()
    let finish: () -> Void = { [weak self, weak sheet] in
      guard let self, let sheet, self.sheet === sheet else { return }
      self.finish()
    }
    guard let presenter = sheet.presentingViewController else { finish(); return }
    presenter.dismiss(animated: true, completion: finish)
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: finish)
  }

  /// Native is about to show something else: everything goes back at once. Returns whether the page has to be told.
  func abandon() -> Bool {
    guard let sheet else { dropCover(); return false }
    let asked = !closing.isEmpty
    shell.cancelPickerIfAny()
    sheet.presentingViewController?.dismiss(animated: false)
    finish()
    dropCover()
    return !asked
  }

  private func finish() {
    sheet = nil
    presenting = false
    web?.alpha = 1
    web = nil
    shell.restoreLiftedWebView()
    if let cover { cover.superview?.bringSubviewToFront(cover) }
    DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self, weak cover] in
      guard let self, let cover, self.cover === cover, self.sheet == nil else { return }
      NavLog.diag("webSheet.cover removed after timeout")
      self.dropCover()
    }
    let waiting = closing
    closing = []
    for done in waiting { done() }
  }

  private func dropCover() {
    cover?.removeFromSuperview()
    cover = nil
  }

  // MARK: UIAdaptivePresentationControllerDelegate

  func presentationControllerWillDismiss(_ presentationController: UIPresentationController) {
    NavLog.note("webSheet.willDismiss")
    Haptics.lightImpact()
  }

  func presentationControllerDidAttemptToDismiss(_ presentationController: UIPresentationController) {
    NavLog.note("webSheet.swipeAttempt")
    onEvent("swipe-attempt")
  }

  func presentationControllerDidDismiss(_ presentationController: UIPresentationController) {
    guard let sheet, presentationController.presentedViewController === sheet else { return }
    NavLog.note("webSheet.swiped")
    let asked = !closing.isEmpty
    finish()
    if !asked { onEvent("swipe") }
  }
}
