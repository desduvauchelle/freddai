import UIKit

/// Voice ribbon: four translucent gradient strands that twist through the full width and swell with the voice (the "Ribbon" call design).
/// Amplitude comes from the mic level while the user is heard, a synthetic voice-like swell while Freddy speaks, a slow breath while listening silently;
/// muted is a flat thin grey line, error a flat red one. Colours crossfade between phases; the ends fade out under the status chips.
/// Drawn with Core Graphics from a CADisplayLink that sleeps whenever the view is off screen or fully settled; Reduce Motion draws one static frame.
/// The size is the caller's (the view has a fixed intrinsic height), so no state ever changes layout.
final class CallRibbonView: UIView {
  enum Style: Equatable { case listening, hearing, justListening, standby, working, speaking, muted, error }

  var style: Style = .listening { didSet { if style != oldValue { retarget(animated: window != nil) } } }
  /// Horizontal fade distance at each end (the strands are invisible beyond it).
  var edgeInset: CGFloat = 0 { didSet { setNeedsDisplay() } }
  /// A label drawn over the ribbon: strands (and the flat line) fade smoothly to a faint trace behind it, in a soft ellipse with no edge.
  weak var clearLabel: UILabel? { didSet { setNeedsDisplay() } }
  /// Phase colour (primary strand colour), for chips that want to match the ribbon.
  var accent: UIColor { UIColor(red: t1[0] / 255, green: t1[1] / 255, blue: t1[2] / 255, alpha: 1) }

  /// Fixed intrinsic height; the iPad landscape compact call bar shrinks it (see `setHeight`).
  private(set) var height: CGFloat
  private var c1: [CGFloat] = [78, 194, 122], c2: [CGFloat] = [63, 184, 176]
  private var t1: [CGFloat] = [78, 194, 122], t2: [CGFloat] = [63, 184, 176]
  /// 0...1 shown amplitude (smoothed), `flat` 1 = muted/error line.
  private var level: CGFloat = 0.1
  private var flat: CGFloat = 0
  private var peak: CGFloat = 0
  private var clock: CFTimeInterval = 0
  private var lastStamp: CFTimeInterval = 0
  private var link: CADisplayLink?
  /// True while the display link is created and unpaused (only transitions are logged).
  private var linkRunning = false
  /// The link paused itself because muted/error fully settled; `visibilityChanged()` must not undo that (only a real change of state does, via `wake()`).
  private var settledPause = false
  /// False while the app is inactive / backgrounded: the link sleeps.
  private var appActive = true
  private var reduceMotion: Bool { UIAccessibility.isReduceMotionEnabled }

  private struct Strand { let k, sp, off, th, tw: CGFloat; let kind: Int }   // kind 0 = c1, 1 = c2, 2 = mix, 3 = soft white
  private static let strands = [
    Strand(k: 1.2, sp: 0.9, off: 0, th: 1, tw: 1.2, kind: 0),
    Strand(k: 1.7, sp: -0.7, off: 1.3, th: 0.85, tw: 1.6, kind: 1),
    Strand(k: 2.2, sp: 1.2, off: 2.6, th: 0.7, tw: 1, kind: 2),
    Strand(k: 0.8, sp: -0.45, off: 4.1, th: 0.55, tw: 1.9, kind: 3),
  ]

  init(height: CGFloat = 60) {
    self.height = height
    super.init(frame: .zero)
    isOpaque = false
    backgroundColor = .clear
    isAccessibilityElement = false
    accessibilityIdentifier = "call-ribbon"
    contentMode = .redraw
    NotificationCenter.default.addObserver(self, selector: #selector(motionChanged), name: UIAccessibility.reduceMotionStatusDidChangeNotification, object: nil)
    appActive = UIApplication.shared.applicationState == .active
    NotificationCenter.default.addObserver(self, selector: #selector(appResigned), name: UIApplication.willResignActiveNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(appResigned), name: UIApplication.didEnterBackgroundNotification, object: nil)
    NotificationCenter.default.addObserver(self, selector: #selector(appBecameActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    retarget(animated: false)
  }
  required init?(coder: NSCoder) { fatalError("init(coder:) is not supported") }
  deinit { link?.invalidate(); NotificationCenter.default.removeObserver(self) }

  override var intrinsicContentSize: CGSize { CGSize(width: UIView.noIntrinsicMetric, height: height) }
  func setHeight(_ h: CGFloat) {
    guard h != height else { return }
    height = h
    invalidateIntrinsicContentSize()
    setNeedsDisplay()
  }

  /// Native mic level 0...1 (main thread). Only reacts while the user is heard (or just-listening / listening).
  func push(_ l: CGFloat) {
    guard !reduceMotion else { return }
    switch style {
    case .listening, .hearing, .justListening: break
    default: return
    }
    peak = max(peak, Self.displayMicLevel(l))
    wake()
  }

  static func displayMicLevel(_ level: CGFloat) -> CGFloat {
    // Keep room noise near the idle breath and give quieter speech more room to move.
    min(1, max(0, (level - 0.035) * 10))
  }

  override var isHidden: Bool { didSet { visibilityChanged() } }
  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window == nil { link?.invalidate(); link = nil; setLinkRunning(false, reason: "window") } else { retarget(animated: false); wake() }
  }
  override func traitCollectionDidChange(_ previous: UITraitCollection?) {
    super.traitCollectionDidChange(previous)
    retarget(animated: false)
  }
  @objc private func motionChanged() { retarget(animated: false); wake() }
  @objc private func appResigned() { appActive = false; wake() }
  @objc private func appBecameActive() { appActive = true; wake() }

  /// Owners call this after they (or an ancestor) change `isHidden` / `alpha` or apply call state: a paused link cannot notice that a parent became visible.
  /// Starts the link when the ribbon is now effectively visible, pauses it when not. Does not undo a muted/error settle pause.
  func visibilityChanged() {
    guard !settledPause else { return }
    wake()
  }

  /// Has a window and neither it nor any ancestor is hidden or (nearly) transparent. A handful of views to walk.
  private var isEffectivelyVisible: Bool {
    guard window != nil else { return false }
    var v: UIView? = self
    while let cur = v {
      if cur.isHidden || cur.alpha <= 0.01 { return false }
      v = cur.superview
    }
    return true
  }

  private func setLinkRunning(_ running: Bool, reason: String) {
    guard running != linkRunning else { return }
    linkRunning = running
    NavLog.note("ribbon.link running=\(running) height=\(Int(height)) reason=\(reason)")
  }

  private var dark: Bool { traitCollection.userInterfaceStyle == .dark }

  private func palette() -> ([CGFloat], [CGFloat]) {
    if dark {
      switch style {
      case .listening: return ([78, 194, 122], [63, 184, 176])
      case .hearing: return ([240, 176, 74], [240, 122, 90])
      case .justListening: return ([181, 154, 233], [150, 120, 230])
      case .standby: return ([96, 112, 150], [74, 84, 112])
      case .working, .speaking: return ([111, 168, 255], [181, 154, 233])
      case .muted: return ([118, 117, 127], [84, 83, 93])
      case .error: return ([229, 72, 77], [194, 59, 74])
      }
    }
    switch style {
    case .listening: return ([40, 178, 100], [30, 166, 160])
    case .hearing: return ([236, 150, 24], [234, 96, 66])
    case .justListening: return ([150, 100, 226], [120, 90, 222])
    case .standby: return ([120, 134, 172], [140, 152, 186])
    case .working, .speaking: return ([52, 120, 246], [150, 96, 220])
    case .muted: return ([142, 142, 150], [160, 160, 168])
    case .error: return ([229, 72, 77], [194, 59, 74])
    }
  }

  private func retarget(animated: Bool) {
    (t1, t2) = palette()
    if !animated || reduceMotion { c1 = t1; c2 = t2 }
    if reduceMotion { level = 0.3; flat = (style == .muted || style == .error) ? 1 : 0; setNeedsDisplay() }
    wake()
  }

  private func wake() {
    guard window != nil else { return }
    settledPause = false
    guard appActive, isEffectivelyVisible else {
      link?.isPaused = true; lastStamp = 0
      setLinkRunning(false, reason: appActive ? "hidden" : "inactive")
      return
    }
    if reduceMotion { link?.invalidate(); link = nil; setLinkRunning(false, reason: "settled"); setNeedsDisplay(); return }
    if link == nil {
      let l = CADisplayLink(target: LinkTarget(self), selector: #selector(LinkTarget.tick(_:)))
      l.add(to: .main, forMode: .common)
      link = l
      lastStamp = 0
    }
    link?.isPaused = false
    setLinkRunning(true, reason: "visible")
  }

  fileprivate func step(_ stamp: CFTimeInterval) {
    // An owner may hide a parent without telling us: stop within one frame.
    guard appActive, isEffectivelyVisible else {
      link?.isPaused = true; lastStamp = 0
      setLinkRunning(false, reason: appActive ? "hidden" : "inactive")
      return
    }
    let dt = lastStamp == 0 ? 1.0 / 60 : min(0.05, stamp - lastStamp)
    lastStamp = stamp
    clock += dt
    let t = CGFloat(clock)
    let target: CGFloat
    switch style {
    case .listening, .working:
      target = 0.1 + 0.05 * sin(t * 1.6)
    case .hearing, .justListening:
      let breath = 0.12 + 0.04 * sin(t * 1.9)
      target = max(peak, breath)
    case .speaking:
      let s = (sin(t * 3.1) + 0.7 * sin(t * 5.3 + 1.1) + 0.5 * sin(t * 1.7 + 2.3)) / 2.2
      target = 0.5 + 0.3 * s
    case .standby:
      target = 0.05 + 0.02 * sin(t * 0.9)
    case .muted, .error:
      target = 0
    }
    peak *= pow(0.85, CGFloat(dt) * 60)
    if peak < 0.01 { peak = 0 }
    let tau: CGFloat = target > level ? 0.06 : 0.22
    level += (target - level) * (1 - exp(-CGFloat(dt) / tau))
    let flatTarget: CGFloat = (style == .muted || style == .error) ? 1 : 0
    flat += (flatTarget - flat) * (1 - exp(-CGFloat(dt) / 0.25))
    let k = 1 - exp(-CGFloat(dt) / 0.18)
    var settled = abs(target - level) < 0.002 && abs(flatTarget - flat) < 0.003
    for i in 0..<3 {
      c1[i] += (t1[i] - c1[i]) * k; c2[i] += (t2[i] - c2[i]) * k
      if abs(t1[i] - c1[i]) > 0.5 || abs(t2[i] - c2[i]) > 0.5 { settled = false }
    }
    setNeedsDisplay()
    if settled && (style == .muted || style == .error) && peak == 0 {
      link?.isPaused = true; lastStamp = 0; settledPause = true
      setLinkRunning(false, reason: "settled")
    }
  }

  override func draw(_ rect: CGRect) {
    guard let g = UIGraphicsGetCurrentContext(), bounds.width > 4 else { return }
    let w = bounds.width, h = bounds.height, cy = h / 2
    let inset = min(edgeInset, w / 2 - 4)
    let span = max(1, w - 2 * inset)
    let t = reduceMotion ? 0.8 : CGFloat(clock)
    let cs = CGColorSpaceCreateDeviceRGB()
    // Strand offsets reach up to 1.4x amp; keep the peaks inside the view so nothing is cut off.
    let amp = (1 - flat) * (3 + level * max(0, (h / 2 - 2) / 1.4 - 3))
    let mixC = zip(c1, c2).map { ($0 + $1) / 2 }
    let alphaScale: CGFloat = dark ? 1 : 1.9
    g.saveGState()
    if dark { g.setBlendMode(.plusLighter) }
    for s in Self.strands {
      let c: [CGFloat]
      switch s.kind {
      case 0: c = c1
      case 1: c = c2
      case 2: c = mixC
      default: c = dark ? [235, 235, 245] : mixC
      }
      var top: [CGPoint] = [], bot: [CGPoint] = []
      var x = inset
      while x <= w - inset + 0.01 {
        let u = (x - inset) / span
        let win = pow(max(0, sin(.pi * u)), 1.3)
        let local = 0.6 + 0.8 * (0.5 + 0.5 * sin(u * 6 + t * 1.3 + s.off))
        let a = amp * (0.3 + 0.7 * win) * local * (s.th * 0.5 + 0.5)
        let ph = s.k * u * .pi * 2 + t * s.sp + s.off
        let tw = (0.35 + 0.55 * min(1, 0.4 + level * 1.2)) * (1 + 0.5 * sin(u * s.tw * 3 + t * 0.6))
        top.append(CGPoint(x: x, y: cy + a * sin(ph)))
        bot.append(CGPoint(x: x, y: cy + a * sin(ph + tw * 2.2)))
        x += 3
      }
      guard top.count > 1 else { continue }
      let soft: CGFloat = s.kind == 3 ? 0.5 : 1
      let fillA = (0.38 - 0.22 * flat) * soft * alphaScale
      let lineA = (0.9 - 0.5 * flat) * (s.kind == 3 ? 0.6 : 1) * 1
      func gradient(_ a: CGFloat, _ stops: [(CGFloat, CGFloat)]) -> CGGradient {
        let comps = stops.flatMap { [c[0] / 255, c[1] / 255, c[2] / 255, min(1, a * $0.1)] }
        return CGGradient(colorSpace: cs, colorComponents: comps, locations: stops.map { $0.0 }, count: stops.count)!
      }
      let p0 = CGPoint(x: inset, y: 0), p1 = CGPoint(x: w - inset, y: 0)
      // Filled body between the two edges.
      g.saveGState()
      let body = CGMutablePath()
      body.addLines(between: top)
      body.addLines(between: bot.reversed())
      body.closeSubpath()
      g.addPath(body); g.clip()
      g.drawLinearGradient(gradient(fillA, [(0, 0), (0.22, 0.8), (0.5, 1.15), (0.78, 0.8), (1, 0)]), start: p0, end: p1, options: [])
      g.restoreGState()
      // Crisp edges.
      let lineGrad = gradient(lineA, [(0, 0), (0.3, 0.8), (0.5, 1), (0.7, 0.8), (1, 0)])
      for arr in [top, bot] {
        g.saveGState()
        let p = CGMutablePath(); p.addLines(between: arr)
        g.addPath(p.copy(strokingWithWidth: (s.kind == 3 ? 0.8 : 1.2), lineCap: .round, lineJoin: .round, miterLimit: 1))
        g.clip()
        g.drawLinearGradient(lineGrad, start: p0, end: p1, options: [])
        g.restoreGState()
      }
    }
    g.restoreGState()
    // Soft elliptical attenuation centred on the label (~1.35x its width, ~2x its height); strands keep drawing but fall off smoothly to a faint trace.
    if let label = clearLabel, label.window != nil, let text = label.text, !text.isEmpty {
      let size = label.intrinsicContentSize
      let box = label.convert(label.bounds, to: self)
      let isFlat = flat > 0.5
      let tw = min(size.width, box.width)
      let rx = max(24, tw * (isFlat ? 0.95 : 0.7) + (isFlat ? 16 : 10)), ry = max(14, size.height * (isFlat ? 0.9 : 1.05))
      let stops: [(CGFloat, CGFloat)] = isFlat
        ? [(0, 1), (0.45, 1), (0.7, 0.55), (0.88, 0.15), (1, 0)]
        : [(0, 0.9), (0.2, 0.86), (0.4, 0.68), (0.6, 0.4), (0.8, 0.14), (1, 0)]
      let grad = CGGradient(colorSpace: cs, colorComponents: stops.flatMap { [0, 0, 0, $0.1] }, locations: stops.map { $0.0 }, count: stops.count)!
      g.saveGState()
      g.setBlendMode(.destinationOut)
      g.translateBy(x: box.midX, y: box.midY)
      g.scaleBy(x: rx, y: ry)
      g.drawRadialGradient(grad, startCenter: .zero, startRadius: 0, endCenter: .zero, endRadius: 1, options: [])
      g.restoreGState()
    }
  }

  private final class LinkTarget: NSObject {
    weak var owner: CallRibbonView?
    init(_ owner: CallRibbonView) { self.owner = owner; super.init() }
    @objc func tick(_ l: CADisplayLink) {
      guard let owner = owner else { l.invalidate(); return }
      owner.step(l.timestamp)
    }
  }
}
