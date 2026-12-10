import UIKit

/// One-shot particle and highlight effects shared by the drawer, composer and dashboard.
/// Every builder is a no-op under Reduce Motion and removes its own layers when finished.
enum Effects {
  static let doneGreen = UIColor(red: 0x82 / 255, green: 0xba / 255, blue: 0x91 / 255, alpha: 1)
  private static let confettiColors: [UIColor] = [
    UIColor(red: 0x86 / 255, green: 0xa8 / 255, blue: 0xd4 / 255, alpha: 1),
    UIColor(red: 0x82 / 255, green: 0xba / 255, blue: 0x91 / 255, alpha: 1),
    UIColor(red: 0xe6 / 255, green: 0xbf / 255, blue: 0x5a / 255, alpha: 1),
    UIColor(red: 0xe1 / 255, green: 0xe1 / 255, blue: 0xe7 / 255, alpha: 1),
    UIColor(red: 0xc2 / 255, green: 0x3b / 255, blue: 0x4a / 255, alpha: 1),
  ]

  private static func image(size: CGSize, _ draw: @escaping (CGRect) -> UIBezierPath) -> CGImage? {
    UIGraphicsImageRenderer(size: size).image { _ in
      UIColor.white.setFill()
      draw(CGRect(origin: .zero, size: size)).fill()
    }.cgImage
  }
  private static let confettiImage = image(size: CGSize(width: 8, height: 5)) { UIBezierPath(roundedRect: $0, cornerRadius: 1) }
  private static let sparkleImage = image(size: CGSize(width: 6, height: 6)) { UIBezierPath(ovalIn: $0) }

  private static func remove(_ layers: [CALayer], after delay: TimeInterval) {
    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { layers.forEach { $0.removeFromSuperlayer() } }
  }

  private static func emitter(in view: UIView, at point: CGPoint, burst: TimeInterval) -> CAEmitterLayer {
    let layer = CAEmitterLayer()
    layer.emitterPosition = point
    layer.emitterShape = .point
    layer.emitterSize = .zero
    layer.renderMode = .oldestLast
    layer.zPosition = 1000
    layer.birthRate = 1
    view.layer.addSublayer(layer)
    // Pulse the birth rate so the burst is one-shot rather than a stream.
    DispatchQueue.main.asyncAfter(deadline: .now() + burst) { layer.birthRate = 0 }
    return layer
  }

  /// A small up-right cone of about 28 confetti pieces that fall under gravity and fade by 0.9s.
  static func confetti(in view: UIView, from point: CGPoint) {
    guard !Motion.reduced, view.window != nil else { return }
    let burst: TimeInterval = 0.12
    let layer = emitter(in: view, at: point, burst: burst)
    let perCell = Float(28.0 / Double(confettiColors.count) / burst)
    layer.emitterCells = confettiColors.map { color in
      let cell = CAEmitterCell()
      cell.contents = confettiImage
      cell.color = color.cgColor
      cell.birthRate = perCell
      cell.lifetime = 0.9
      cell.velocity = 190
      cell.velocityRange = 50
      cell.emissionLongitude = -.pi / 4
      cell.emissionRange = .pi / 6
      cell.yAcceleration = 500
      cell.spin = 6
      cell.spinRange = 8
      cell.scale = 0.9
      cell.scaleRange = 0.3
      cell.alphaSpeed = -1.1
      return cell
    }
    remove([layer], after: 1.2)
  }

  /// Six tiny white and green sparks drifting out of a point and fading in about 0.7s.
  static func sparkles(in view: UIView, at point: CGPoint) {
    guard !Motion.reduced, view.window != nil else { return }
    let burst: TimeInterval = 0.1
    let layer = emitter(in: view, at: point, burst: burst)
    layer.emitterCells = (0..<6).map { i in
      let cell = CAEmitterCell()
      cell.contents = sparkleImage
      cell.color = (i % 2 == 0 ? doneGreen : UIColor.white).cgColor
      cell.birthRate = Float(1.0 / burst)
      cell.lifetime = 0.7
      cell.velocity = 26
      cell.velocityRange = 10
      cell.emissionLongitude = CGFloat(i) * (.pi / 3)
      cell.emissionRange = .pi / 12
      cell.scale = 0.45
      cell.scaleSpeed = -0.3
      cell.alphaSpeed = -1.4
      return cell
    }
    remove([layer], after: 0.9)
  }

  /// A thin ring expanding from radius 7 to 22 while fading out over 0.5s.
  static func ring(in view: UIView, at point: CGPoint, color: UIColor) {
    guard !Motion.reduced, view.window != nil else { return }
    func circle(_ r: CGFloat) -> CGPath { UIBezierPath(arcCenter: .zero, radius: r, startAngle: 0, endAngle: .pi * 2, clockwise: true).cgPath }
    let layer = CAShapeLayer()
    layer.position = point
    layer.path = circle(22)
    layer.fillColor = nil
    layer.strokeColor = color.cgColor
    layer.lineWidth = 1.5
    layer.opacity = 0
    layer.zPosition = 999
    view.layer.addSublayer(layer)
    let grow = CABasicAnimation(keyPath: "path")
    grow.fromValue = circle(7)
    grow.toValue = circle(22)
    let fade = CABasicAnimation(keyPath: "opacity")
    fade.fromValue = 0.9
    fade.toValue = 0
    let group = CAAnimationGroup()
    group.animations = [grow, fade]
    group.duration = 0.5
    group.timingFunction = CAMediaTimingFunction(name: .easeOut)
    layer.add(group, forKey: "freddai.ring")
    remove([layer], after: 0.55)
  }

  /// A one-shot soft left-to-right colour sweep across a view's bounds (0.7s).
  static func sweep(on view: UIView, color: UIColor) {
    guard !Motion.reduced, view.window != nil, view.bounds.width > 0 else { return }
    let clip = CALayer()
    clip.frame = view.bounds
    clip.masksToBounds = true
    clip.zPosition = 998
    let width = view.bounds.width * 0.5
    let gradient = CAGradientLayer()
    gradient.frame = CGRect(x: -width, y: 0, width: width, height: view.bounds.height)
    gradient.colors = [color.withAlphaComponent(0).cgColor, color.withAlphaComponent(0.22).cgColor, color.withAlphaComponent(0).cgColor]
    gradient.startPoint = CGPoint(x: 0, y: 0.5)
    gradient.endPoint = CGPoint(x: 1, y: 0.5)
    clip.addSublayer(gradient)
    view.layer.addSublayer(clip)
    let move = CABasicAnimation(keyPath: "position.x")
    move.fromValue = -width / 2
    move.toValue = view.bounds.width + width / 2
    move.duration = 0.7
    move.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    CATransaction.begin()
    CATransaction.setCompletionBlock { clip.removeFromSuperlayer() }
    gradient.add(move, forKey: "freddai.sweep")
    CATransaction.commit()
    remove([clip], after: 0.8)
  }

  /// Squash-and-stretch settle used when an attachment chip arrives.
  static func squashSettle(_ view: UIView) {
    guard !Motion.reduced else { return }
    let anim = CAKeyframeAnimation(keyPath: "transform")
    anim.values = [CATransform3DMakeScale(1.08, 0.92, 1), CATransform3DMakeScale(0.97, 1.03, 1), CATransform3DIdentity].map { NSValue(caTransform3D: $0) }
    anim.keyTimes = [0, 0.5, 1]
    anim.duration = 0.3
    anim.timingFunctions = [CAMediaTimingFunction(name: .easeOut), CAMediaTimingFunction(name: .easeInEaseOut)]
    view.layer.add(anim, forKey: "freddai.squash")
  }
}
