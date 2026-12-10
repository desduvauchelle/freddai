import UIKit
import UIKit.UIGestureRecognizerSubclass

/// Shows a marker under every finger while a show-and-tell recording runs, so taps are burned into the ReplayKit video
/// (iOS has no cursor). Main-window only: in-app ReplayKit captures just the app's main UIWindow.
/// Strictly passive: a never-recognising observer gesture on the window plus a non-interactive overlay view.
/// Main thread only.
final class TouchIndicatorOverlay {
  static let shared = TouchIndicatorOverlay()

  private var overlay: TouchMarkerView?
  private var observer: TouchObserverRecognizer?
  private weak var window: UIWindow?

  var isActive: Bool { overlay != nil }

  /// Installs the overlay in `window`. Idempotent. Logs loudly (and returns false) when there is no window.
  @discardableResult
  func start(in window: UIWindow?) -> Bool {
    guard let window else {
      NSLog("[showandtell-touch] ERROR touch indicators not installed: no main UIWindow found; recording continues without tap dots")
      return false
    }
    if overlay != nil { stop() }
    let view = TouchMarkerView(frame: window.bounds)
    view.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    view.isUserInteractionEnabled = false
    window.addSubview(view)
    let recognizer = TouchObserverRecognizer()
    recognizer.marker = view
    recognizer.keepOnTop = { [weak window, weak view] in
      guard let window, let view, window.subviews.last !== view else { return }
      window.bringSubviewToFront(view)
    }
    window.addGestureRecognizer(recognizer)
    self.window = window
    overlay = view
    observer = recognizer
    NSLog("[showandtell-touch] started")
    return true
  }

  func stop() {
    guard overlay != nil || observer != nil else { return }
    if let observer { window?.removeGestureRecognizer(observer) }
    overlay?.removeFromSuperview()
    overlay = nil
    observer = nil
    window = nil
    NSLog("[showandtell-touch] stopped")
  }
}

/// Pass-through view that draws one marker per active touch.
private final class TouchMarkerView: UIView {
  static let diameter: CGFloat = 44
  // Matches the Mac helper's click colour (red 1.0, green 0.3, blue 0.1).
  static let accent = UIColor(red: 1, green: 0.3, blue: 0.1, alpha: 1)

  private var dots: [ObjectIdentifier: CALayer] = [:]

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    backgroundColor = .clear
    isOpaque = false
  }

  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? { nil }

  private func makeDot() -> CALayer {
    let d = Self.diameter
    let layer = CALayer()
    layer.bounds = CGRect(x: 0, y: 0, width: d, height: d)
    layer.cornerRadius = d / 2
    layer.backgroundColor = Self.accent.withAlphaComponent(0.45).cgColor
    layer.borderColor = UIColor.white.withAlphaComponent(0.9).cgColor
    layer.borderWidth = 1.5
    return layer
  }

  func began(_ touches: Set<UITouch>) {
    for touch in touches {
      let id = ObjectIdentifier(touch)
      dots[id]?.removeFromSuperlayer()
      let p = touch.location(in: self)
      let dot = makeDot()
      CATransaction.begin()
      CATransaction.setDisableActions(true)
      dot.position = p
      layer.addSublayer(dot)
      CATransaction.commit()
      dots[id] = dot
      addRing(at: p)
    }
  }

  func moved(_ touches: Set<UITouch>) {
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    for touch in touches { dots[ObjectIdentifier(touch)]?.position = touch.location(in: self) }
    CATransaction.commit()
  }

  func ended(_ touches: Set<UITouch>) {
    for touch in touches {
      guard let dot = dots.removeValue(forKey: ObjectIdentifier(touch)) else { continue }
      let fade = CABasicAnimation(keyPath: "opacity")
      fade.fromValue = dot.presentation()?.opacity ?? 1
      fade.toValue = 0
      fade.duration = 0.2
      CATransaction.begin()
      CATransaction.setCompletionBlock { dot.removeFromSuperlayer() }
      dot.opacity = 0
      dot.add(fade, forKey: "fade")
      CATransaction.commit()
    }
  }

  /// Expanding, fading ring (the Mac version's click ring).
  private func addRing(at p: CGPoint) {
    let d = Self.diameter
    let ring = CAShapeLayer()
    ring.bounds = CGRect(x: 0, y: 0, width: d, height: d)
    ring.position = p
    ring.path = UIBezierPath(ovalIn: ring.bounds).cgPath
    ring.fillColor = nil
    ring.strokeColor = Self.accent.cgColor
    ring.lineWidth = 3
    ring.opacity = 0
    layer.addSublayer(ring)

    let scale = CABasicAnimation(keyPath: "transform.scale")
    scale.fromValue = 1
    scale.toValue = 2.4
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = 0.9
    fade.toValue = 0
    let group = CAAnimationGroup()
    group.animations = [scale, fade]
    group.duration = 0.5
    group.timingFunction = CAMediaTimingFunction(name: .easeOut)
    CATransaction.begin()
    CATransaction.setCompletionBlock { ring.removeFromSuperlayer() }
    ring.add(group, forKey: "ring")
    CATransaction.commit()
  }
}

/// Observes touches without ever recognising, delaying, cancelling or blocking anything.
private final class TouchObserverRecognizer: UIGestureRecognizer, UIGestureRecognizerDelegate {
  weak var marker: TouchMarkerView?
  var keepOnTop: (() -> Void)?

  init() {
    super.init(target: nil, action: nil)
    cancelsTouchesInView = false
    delaysTouchesBegan = false
    delaysTouchesEnded = false
    delegate = self
  }

  override func touchesBegan(_ touches: Set<UITouch>, with event: UIEvent) {
    keepOnTop?()
    marker?.began(touches)
  }

  override func touchesMoved(_ touches: Set<UITouch>, with event: UIEvent) { marker?.moved(touches) }
  override func touchesEnded(_ touches: Set<UITouch>, with event: UIEvent) { marker?.ended(touches) }
  override func touchesCancelled(_ touches: Set<UITouch>, with event: UIEvent) { marker?.ended(touches) }

  override func canPrevent(_ preventedGestureRecognizer: UIGestureRecognizer) -> Bool { false }
  override func canBePrevented(by preventingGestureRecognizer: UIGestureRecognizer) -> Bool { false }

  func gestureRecognizer(_ g: UIGestureRecognizer, shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer) -> Bool { true }
  func gestureRecognizer(_ g: UIGestureRecognizer, shouldRequireFailureOf other: UIGestureRecognizer) -> Bool { false }
  func gestureRecognizer(_ g: UIGestureRecognizer, shouldBeRequiredToFailBy other: UIGestureRecognizer) -> Bool { false }
  func gestureRecognizer(_ g: UIGestureRecognizer, shouldReceive touch: UITouch) -> Bool { true }
}
