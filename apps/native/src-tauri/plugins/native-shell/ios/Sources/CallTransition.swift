import UIKit

/// Purely visual start / hang-up transition: a temporary overlay in the window grows from the start control into the active-call controls
/// (and shrinks back on hang-up). It never takes part in layout or hit-testing, and audio start/stop never waits on it.
///
/// Usage from the shell, on an `active` flip only:
///   1. `willChange(toActive:)` BEFORE the new call state is applied (captures what the "from" side looks like);
///   2. apply the state / layout;
///   3. `didChange()` once the layout for the new state is final (captures the "to" side and flies).
/// One transition is in flight at a time: a new flip reverses the overlay from its current presentation frame.
///
/// The flying view is a capsule with the pill's own material and border whose frame and corner radius change shape; the two content snapshots
/// (start control, call controls) keep their natural size, centred, and only crossfade, so nothing is ever stretched.
final class CallTransitionAnimator {
  /// Estimated start control frame in window coordinates (used only when no tap frame was stored).
  var sourceFrame: () -> CGRect? = { nil }
  /// The visible active-call container the overlay lands on / departs from.
  var destinationView: () -> UIView?  = { nil }
  /// The part of the destination that holds the live content (waveform, timer, hang-up); the destination's own material is not snapshotted. Defaults to the destination.
  var destinationContent: () -> UIView? = { nil }
  /// The inline call-controls view (hidden or shown by layout in a thread) and the card inside it; nil / hidden on Overview. When it is visible after the new
  /// state is laid out the morph grows into / shrinks out of the card instead of the small bottom pill.
  var cardHost: () -> UIView? = { nil }
  var cardView: () -> UIView? = { nil }
  /// The composer that layout reveals on hang-up in a thread (alpha only is ever touched).
  var composerView: () -> UIView? = { nil }
  var cardRadius: CGFloat = 28
  /// Snapshot of the card for the flight (the shell hides the card's live blur for it); falls back to a plain snapshot.
  var cardSnapshot: () -> UIView? = { nil }
  /// Hides / shows the real start control for the whole flight (it is a bar item with no view to alpha, so the shell clears its tint).
  var setSourceHidden: (Bool) -> Void = { _ in }

  static let overlayID = "call-transition-overlay"
  static let startDuration: TimeInterval = 0.45
  static let startDamping: CGFloat = 0.86
  static let endDuration: TimeInterval = 0.34
  static let endDamping: CGFloat = 0.92
  static let reducedDuration: TimeInterval = 0.18

  /// The tapped start control's exact frame (window coordinates) and the window size it was measured in.
  private(set) var tapFrame: CGRect?
  private var tapWindowSize: CGSize = .zero

  private struct Pending {
    var toActive: Bool
    var fromSnapshot: UIView?
    var fromFrame: CGRect?
    var fromContentOffset: CGSize
    var interrupted: Bool
    var kind: Kind
  }
  private var pending: Pending?
  private var overlay: UIView?
  private var clip: UIView?
  private var material: UIVisualEffectView?
  /// What the start control looked like (glyph on its bar platter) when last tapped / started from: reused as the end-of-call landing look, because the real control is
  /// hidden while the overlay flies and a snapshot of it after layout would show an empty slot.
  private var buttonImage: UIImage?
  private var buttonSnap: UIView?
  private var controlsSnap: UIView?
  private var controlsOffset: CGSize = .zero
  private var animator: UIViewPropertyAnimator?
  private var fades: [UIViewPropertyAnimator] = []
  /// Real views whose alpha this animator changed, with the alpha to put back on every exit path.
  private var hiddenViews: [(view: UIView, alpha: CGFloat)] = []
  private enum Kind { case pill, card }
  private var flightKind: Kind = .pill
  private var sourceHidden = false
  private var flightID = 0
  private var observer: NSObjectProtocol?

  init() {
    observer = NotificationCenter.default.addObserver(forName: UIApplication.didEnterBackgroundNotification, object: nil, queue: .main) { [weak self] _ in
      self?.cancelAndFinalize()
    }
  }
  deinit {
    if let observer = observer { NotificationCenter.default.removeObserver(observer) }
  }

  /// Remember the start control's exact frame from its tap (window coordinates). Pass nil to keep nothing.
  func noteStartTap(frame: CGRect?) {
    guard let frame = frame, !frame.isEmpty else { return }
    tapFrame = frame
    tapWindowSize = window?.bounds.size ?? .zero
  }

  private var window: UIWindow? {
    if let w = destinationView()?.window { return w }
    return UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap { $0.windows }.first { $0.isKeyWindow }
  }

  /// The stored tap frame while the window has not been resized/rotated since, else the estimate.
  private func resolveSource() -> (frame: CGRect, kind: String)? {
    if let t = tapFrame, !t.isEmpty, let w = window, w.bounds.size == tapWindowSize { return (t, "tap") }
    if let e = sourceFrame(), !e.isEmpty { return (e, "estimate") }
    return nil
  }

  private func hideSource(_ hidden: Bool) {
    guard sourceHidden != hidden else { return }
    sourceHidden = hidden
    setSourceHidden(hidden)
  }

  // MARK: Phase 1 (before the state is applied)

  private func visibleCard() -> UIView? {
    // A host this animator hid itself (alpha 0 from the start of a start flight) still counts as visible.
    guard let host = cardHost(), host.window != nil, !host.isHidden, host.alpha > 0.01 || hiddenViews.contains(where: { $0.view === host }), let card = cardView(), card.window != nil, card.bounds.width > 1 else { return nil }
    return card
  }

  func willChange(toActive: Bool) {
    let interrupted = overlay != nil
    var from: UIView?
    var fromFrame: CGRect?
    var offset = CGSize.zero
    var kind = Kind.pill
    if !interrupted, let window = window {
      if toActive {
        if let src = resolveSource() {
          fromFrame = src.frame
          if let image = Self.image(of: window, region: src.frame) { buttonImage = image; from = UIImageView(image: image) }
        }
      } else if let card = visibleCard() {
        // Thread: the big inline card is the active-call UI, so it is what shrinks into the phone button.
        fromFrame = card.convert(card.bounds, to: window)
        from = cardSnapshot() ?? card.snapshotView(afterScreenUpdates: false)
        kind = .card
      } else if let dest = destinationView(), dest.window != nil, !dest.isHidden, dest.alpha > 0.01 {
        let content = destinationContent() ?? dest
        fromFrame = dest.convert(dest.bounds, to: window)
        from = content.snapshotView(afterScreenUpdates: false)
        offset = Self.offset(of: content, in: dest)
      }
    }
    pending = Pending(toActive: toActive, fromSnapshot: from, fromFrame: fromFrame, fromContentOffset: offset, interrupted: interrupted, kind: kind)
    if !Motion.reduced {
      // Start: the inline call card (if layout is about to reveal it) must be invisible from the first frame it is laid out until the flight lands,
      // so hide its host now, before the new state is applied. Every exit path restores it (`restoreDest`).
      if toActive, !interrupted, let host = cardHost() { hideView(host) }
      // The real header control must not be visible (or animate in/out on its own) next to the flying overlay, in either direction, and it must be hidden
      // BEFORE the new state is applied (the bar item is re-added during apply). On hang-up the real bottom pill likewise stays out of sight from the first frame.
      hideSource(true)
      if !toActive, from != nil {
        if kind == .card {
          // The pill is never shown with the card; the composer layout is about to reveal fades in during the second half of the flight.
          if let composer = composerView() { hideView(composer) }
        } else if let dest = destinationView() { hideView(dest) }
      }
    }
  }

  // MARK: Phase 2 (layout for the new state is final)

  func didChange() {
    guard let p = pending else { return }
    pending = nil
    let dest = destinationView()
    dest?.superview?.layoutIfNeeded()
    cardHost()?.superview?.layoutIfNeeded()
    let reduced = Motion.reduced
    let dir = p.toActive ? "start" : "end"
    let src = resolveSource()
    // Destination kind: after the new state is laid out, a visible inline card (thread) wins over the small pill; the end direction uses what was captured earlier.
    let nowCard = p.toActive ? visibleCard() : nil
    let kind: Kind = p.toActive ? (nowCard != nil ? .card : .pill) : p.kind
    let log: (Bool) -> Void = { destFound in
      NavLog.note("call.transition dir=\(dir) source=\(src?.kind ?? "missing") dest=\(destFound ? "found" : "missing") target=\(kind == .card ? "card" : "pill") reduced=\(reduced) interrupted=\(p.interrupted)")
    }
    guard let window = window, UIApplication.shared.applicationState != .background, UIView.areAnimationsEnabled else {
      log(dest != nil)
      cancelAndFinalize()
      return
    }
    let destFrame: CGRect? = kind == .card && p.toActive
      ? nowCard.map { $0.convert($0.bounds, to: window) }
      : dest.flatMap { $0.window != nil && !$0.isHidden ? $0.convert($0.bounds, to: window) : nil }

    // Reverse an in-flight overlay from where it is now.
    if p.interrupted, overlay != nil {
      log(destFrame != nil)
      if !reduced, let src = src, kind == flightKind, p.toActive ? destFrame != nil : true {
        reverseInFlight(toActive: p.toActive, sourceFrame: src.frame, destFrame: destFrame, dest: dest, kind: kind, card: nowCard)
      } else {
        cancelAndFinalize()
        if reduced { Self.crossfadeInPlace(p.toActive ? (kind == .card ? cardHost() : dest) : nil, appearing: true) }
      }
      return
    }

    log(destFrame != nil)

    let canMorph: Bool = {
      guard !reduced, let s = src, !s.frame.isEmpty else { return false }
      if p.toActive { return (kind == .card || dest != nil) && !(destFrame?.isEmpty ?? true) && p.fromSnapshot != nil }
      return p.fromSnapshot != nil && !(p.fromFrame?.isEmpty ?? true)
    }()
    guard canMorph, let src = src else {
      NavLog.note("call.transition.crossfade reduced=\(reduced) src=\(src != nil) fromSnapshot=\(p.fromSnapshot != nil) fromFrame=\(String(describing: p.fromFrame)) destFrame=\(String(describing: destFrame)) dest=\(dest != nil)")
      // Missing source or destination, or Reduce Motion: crossfade the real views in place.
      hideSource(false)
      restoreDest()
      if p.toActive {
        // Reduce Motion: no movement, a short crossfade of the real views in place (card in a thread, plus the pill).
        if kind == .card { Self.crossfadeInPlace(cardHost(), appearing: true) } else { Self.crossfadeInPlace(dest, appearing: true) }
      } else {
        if let from = p.fromSnapshot, let frame = p.fromFrame { fadeOutGhost(from, at: frame, in: window) }
        if kind == .card { Self.crossfadeInPlace(composerView(), appearing: true) }
      }
      return
    }
    if p.toActive, let destFrame = destFrame, let from = p.fromSnapshot {
      flyStart(button: from, srcFrame: src.frame, dest: dest, card: nowCard, destFrame: destFrame, window: window)
    } else if let from = p.fromSnapshot, let fromFrame = p.fromFrame {
      flyEnd(controls: from, controlsOffset: p.fromContentOffset, fromFrame: fromFrame, srcFrame: src.frame, radiusSource: dest, kind: kind, window: window)
    }
  }

  // MARK: Flights

  private func flyStart(button: UIView, srcFrame: CGRect, dest: UIView?, card: UIView?, destFrame: CGRect, window: UIWindow) {
    let kind: Kind = card != nil ? .card : .pill
    let controls: UIView
    var offset = CGSize.zero
    let radius: CGFloat
    if let card = card, let host = cardHost() {
      // Thread: grow into the inline card. The card (and its host) stay invisible until landing. The bottom pill is never shown in a thread.
      Self.settle(host)
      guard let snap = cardSnapshot() ?? card.snapshotView(afterScreenUpdates: true) else { skipFlight("card snapshot failed", host: host); return }
      controls = snap
      radius = cardRadius
      hideView(host)
    } else if let dest = dest {
      // Settle the destination's own in-progress animations so the snapshot shows its final state.
      Self.settle(dest)
      let content = destinationContent() ?? dest
      guard let snap = content.snapshotView(afterScreenUpdates: true) else { skipFlight("pill snapshot failed", host: dest); return }
      controls = snap
      offset = Self.offset(of: content, in: dest)
      radius = Self.radius(of: dest, frame: destFrame)
      hideView(dest)
    } else { skipFlight("no destination", host: nil); return }
    flightKind = kind
    NavLog.note("call.transition.fly dir=start kind=\(kind == .card ? "card" : "pill") from=\(srcFrame) to=\(destFrame)")
    let container = makeOverlay(frame: srcFrame, cornerRadius: min(srcFrame.width, srcFrame.height) / 2, borderVisible: false, in: window)
    if kind == .card { simplifyForCard(container) }
    install(button: button, controls: controls, controlsOffset: offset, in: container)
    button.alpha = 1
    controls.alpha = 0
    fly(toFrame: destFrame, toRadius: radius, toActive: true, kind: kind, duration: Self.startDuration, damping: Self.startDamping)
  }

  /// The card snapshot already carries the card's own glass, so the capsule needs no blur of its own (a second live blur plus a big soft shadow made the
  /// flight drop frames); only the page-coloured backing remains for solidity while small.
  private func simplifyForCard(_ container: UIView) {
    material?.removeFromSuperview()
    material = nil
    container.layer.shadowOpacity = 0
  }

  /// A flight that cannot start must say so, and the real views must not be left hidden or invisible.
  private func skipFlight(_ reason: String, host: UIView?) {
    NavLog.note("call.transition.skipped reason=\(reason)")
    hideSource(false)
    restoreDest()
    Self.crossfadeInPlace(host, appearing: true)
  }

  private func flyEnd(controls: UIView, controlsOffset: CGSize, fromFrame: CGRect, srcFrame: CGRect, radiusSource: UIView?, kind: Kind, window: UIWindow) {
    let button: UIView = buttonImage.map { UIImageView(image: $0) } ?? window.resizableSnapshotView(from: srcFrame, afterScreenUpdates: true, withCapInsets: .zero) ?? UIView()
    flightKind = kind
    let radius = kind == .card ? cardRadius : Self.radius(of: radiusSource, frame: fromFrame)
    let container = makeOverlay(frame: fromFrame, cornerRadius: radius, borderVisible: kind == .pill, in: window)
    if kind == .card { simplifyForCard(container) }
    install(button: button, controls: controls, controlsOffset: controlsOffset, in: container)
    controls.alpha = 1
    button.alpha = 0
    fly(toFrame: srcFrame, toRadius: min(srcFrame.width, srcFrame.height) / 2, toActive: false, kind: kind, duration: Self.endDuration, damping: Self.endDamping)
  }

  private func reverseInFlight(toActive: Bool, sourceFrame: CGRect, destFrame: CGRect?, dest: UIView?, kind: Kind, card: UIView?) {
    guard let container = overlay else { return }
    // Freeze at the current presentation values, then head the other way.
    let presented = container.layer.presentation()
    if let a = animator, a.state == .active { a.stopAnimation(false); a.finishAnimation(at: .current) }
    animator = nil
    stopFades()
    if let presented = presented {
      container.frame = presented.frame
      container.layer.cornerRadius = presented.cornerRadius
    }
    hideSource(true)
    if toActive {
      if kind == .card { if let host = cardHost() { hideView(host) } }
      else if let dest = dest { hideView(dest) }
    }
    let target = destFrame ?? sourceFrame
    let radius = toActive ? (kind == .card ? cardRadius : Self.radius(of: dest, frame: target)) : min(sourceFrame.width, sourceFrame.height) / 2
    fly(toFrame: toActive ? target : sourceFrame, toRadius: radius, toActive: toActive, kind: kind,
        duration: toActive ? Self.startDuration : Self.endDuration, damping: toActive ? Self.startDamping : Self.endDamping)
  }

  /// Positions the capsule's material and the two centred, never-stretched content snapshots for a capsule of `size`.
  private func layoutContents(for size: CGSize) {
    clip?.frame = CGRect(origin: .zero, size: size)
    material?.frame = CGRect(origin: .zero, size: size)
    if let b = buttonSnap { b.center = CGPoint(x: size.width / 2, y: size.height / 2) }
    if let c = controlsSnap { c.center = CGPoint(x: size.width / 2 + controlsOffset.width, y: size.height / 2 + controlsOffset.height) }
  }

  /// Runs the morph on the current overlay. The capsule changes frame and corner radius on a spring; the content being left fades out over the first
  /// ~35%, the content being reached fades in from ~25% to ~70%.
  private func fly(toFrame: CGRect, toRadius: CGFloat, toActive: Bool, kind: Kind, duration: TimeInterval, damping: CGFloat) {
    guard let container = overlay else { return }
    flightID += 1
    let id = flightID
    let timing = UISpringTimingParameters(dampingRatio: damping, initialVelocity: .zero)
    let a = UIViewPropertyAnimator(duration: duration, timingParameters: timing)
    a.isInterruptible = true
    a.isUserInteractionEnabled = true  // never block the real UI
    a.addAnimations {
      container.frame = toFrame
      container.layer.cornerRadius = toRadius
      self.clip?.layer.cornerRadius = toRadius
      self.layoutContents(for: toFrame.size)
    }
    a.addCompletion { [weak self] position in
      guard let self = self, self.flightID == id, position == .end else { return }
      self.land()
    }
    animator = a
    // Border: pill flights draw it in with the start and out into the header control on the way back; card flights show it for the middle of the flight only.
    let clipLayer = clip?.layer ?? container.layer
    let shown = UIColor.separator.resolvedColor(with: container.traitCollection).cgColor
    let clear = UIColor.separator.resolvedColor(with: container.traitCollection).withAlphaComponent(0).cgColor
    if kind == .card {
      let k = CAKeyframeAnimation(keyPath: "borderColor")
      k.values = [clipLayer.presentation()?.borderColor ?? clear, shown, shown, clear]
      k.keyTimes = [0, 0.2, 0.7, 1]
      k.duration = duration
      clipLayer.borderColor = clear
      clipLayer.add(k, forKey: "callTransitionBorder")
    } else {
      let border = CABasicAnimation(keyPath: "borderColor")
      border.fromValue = clipLayer.presentation()?.borderColor ?? (toActive ? clear : shown)
      border.toValue = toActive ? shown : clear
      border.duration = duration * 0.5
      border.beginTime = CACurrentMediaTime() + (toActive ? 0 : duration * 0.5)
      border.fillMode = .backwards
      clipLayer.borderColor = toActive ? shown : clear
      clipLayer.add(border, forKey: "callTransitionBorder")
    }

    let leaving = toActive ? buttonSnap : controlsSnap
    let arriving = toActive ? controlsSnap : buttonSnap
    let out = UIViewPropertyAnimator(duration: duration * 0.35, curve: .easeOut) { leaving?.alpha = 0 }
    let inn = UIViewPropertyAnimator(duration: duration * 0.45, curve: .easeInOut) { arriving?.alpha = 1 }
    // The solid backing (and with it the shadow) fades in over the first ~30% and out between ~50% and ~80%, so the capsule reads as a solid object in flight
    // yet melts into the real control it lands on.
    let backing = Self.backingColor(for: container.traitCollection)
    var extra: [UIViewPropertyAnimator] = []
    var starts: [() -> Void] = []
    if kind == .card {
      // The card is translucent glass of its own: the capsule is solid while small, then the backing melts away before landing so the swap to the real card is invisible.
      material?.alpha = 0
      let up = UIViewPropertyAnimator(duration: duration * 0.3, curve: .easeOut) { container.backgroundColor = backing }
      let down = UIViewPropertyAnimator(duration: duration * 0.3, curve: .easeInOut) { container.backgroundColor = backing.withAlphaComponent(0) }
      extra = [up, down]
      starts.append { up.startAnimation(); down.startAnimation(afterDelay: duration * 0.6) }
      if !toActive, let composer = composerView(), let rec = hiddenViews.first(where: { $0.view === composer }) {
        // The composer layout revealed fades in (alpha only) over the second half of the flight.
        let target = rec.alpha
        let f = UIViewPropertyAnimator(duration: duration * 0.5, curve: .easeOut) { composer.alpha = target }
        extra.append(f)
        starts.append { f.startAnimation(afterDelay: duration * 0.5) }
      }
    } else {
      let backingFade = UIViewPropertyAnimator(duration: duration * 0.3, curve: .easeInOut) { container.backgroundColor = toActive ? backing : backing.withAlphaComponent(0) }
      extra = [backingFade]
      starts.append { backingFade.startAnimation(afterDelay: toActive ? 0 : duration * 0.5) }
    }
    fades = [out, inn] + extra
    starts.append { a.startAnimation(); out.startAnimation(); inn.startAnimation(afterDelay: duration * 0.25) }
    // The overlay is already on screen at its start frame. The animators start on the next runloop turn, after the rest of this state change (web view relayout,
    // footer inset, bridge calls) has finished, so the spring's clock does not begin before the first frame can actually be drawn.
    DispatchQueue.main.async { [weak self] in
      guard let self = self, self.flightID == id else { return }
      starts.forEach { $0() }
    }
  }

  private func stopFades() {
    for f in fades where f.state == .active { f.stopAnimation(false); f.finishAnimation(at: .current) }
    fades = []
  }

  /// Overlay reached its destination: reveal the real view exactly now, then drop the overlay.
  private func land() {
    stopFades()
    restoreDest()
    hideSource(false)
    removeOverlay()
  }

  // MARK: Finalize

  /// Stops any flight, drops the overlay and puts every real view back at its correct final alpha. Safe to call anytime.
  func cancelAndFinalize() {
    pending = nil
    flightID += 1
    if let a = animator, a.state == .active { a.stopAnimation(false); a.finishAnimation(at: .current) }
    animator = nil
    stopFades()
    restoreDest()
    hideSource(false)
    removeOverlay()
  }

  private func removeOverlay() {
    overlay?.layer.removeAllAnimations()
    overlay?.removeFromSuperview()
    overlay = nil
    clip = nil
    material = nil
    buttonSnap = nil
    controlsSnap = nil
  }

  /// Records `view`'s alpha (once) so every exit path can put it back.
  private func trackView(_ view: UIView) {
    if !hiddenViews.contains(where: { $0.view === view }) { hiddenViews.append((view, view.alpha > 0.01 ? view.alpha : 1)) }
  }

  private func hideView(_ view: UIView) {
    trackView(view)
    view.alpha = 0
  }

  /// Puts every real view this animator touched back at its recorded alpha (never leaves anything below its original alpha).
  private func restoreDest() {
    for v in hiddenViews { v.view.layer.removeAnimation(forKey: "opacity"); v.view.alpha = v.alpha }
    hiddenViews = []
  }

  // MARK: Helpers

  static func backingColor(for traits: UITraitCollection) -> UIColor { ComposerView.threadBackground.resolvedColor(with: traits) }

  /// Same material, border and shape as `CallPillView`, on a page-coloured backing with a soft shadow (outer, unclipped) around the clipped capsule.
  private func makeOverlay(frame: CGRect, cornerRadius: CGFloat, borderVisible: Bool, in window: UIWindow) -> UIView {
    let v = UIView(frame: frame)
    v.accessibilityIdentifier = Self.overlayID
    v.isAccessibilityElement = false
    v.isUserInteractionEnabled = false
    v.layer.cornerCurve = .continuous
    v.layer.cornerRadius = cornerRadius
    v.backgroundColor = Self.backingColor(for: window.traitCollection).withAlphaComponent(borderVisible ? 1 : 0)
    v.layer.shadowColor = UIColor.black.cgColor
    v.layer.shadowOpacity = 0.16
    v.layer.shadowRadius = 9
    v.layer.shadowOffset = CGSize(width: 0, height: 3)
    let c = UIView(frame: v.bounds)
    c.isUserInteractionEnabled = false
    c.clipsToBounds = true
    c.layer.cornerCurve = .continuous
    c.layer.cornerRadius = cornerRadius
    c.layer.borderWidth = 0.5
    c.layer.borderColor = (borderVisible ? UIColor.separator : UIColor.separator.withAlphaComponent(0)).resolvedColor(with: window.traitCollection).cgColor
    v.addSubview(c)
    let m = UIVisualEffectView(effect: UIBlurEffect(style: .systemThinMaterial))
    m.frame = c.bounds
    m.isUserInteractionEnabled = false
    c.addSubview(m)
    window.addSubview(v)
    overlay = v
    clip = c
    material = m
    return v
  }

  /// A bitmap of `region` of the window as currently drawn (the start control on its bar platter).
  private static func image(of window: UIWindow, region: CGRect) -> UIImage? {
    guard region.width > 1, region.height > 1 else { return nil }
    let renderer = UIGraphicsImageRenderer(size: region.size)
    return renderer.image { ctx in
      ctx.cgContext.translateBy(x: -region.minX, y: -region.minY)
      window.drawHierarchy(in: window.bounds, afterScreenUpdates: false)
    }
  }

  private func install(button: UIView, controls: UIView, controlsOffset: CGSize, in container: UIView) {
    for s in [button, controls] {
      s.removeFromSuperview()
      s.isUserInteractionEnabled = false
      s.autoresizingMask = []
      (clip ?? container).addSubview(s)   // natural size kept: never resized to the capsule
    }
    buttonSnap = button
    controlsSnap = controls
    self.controlsOffset = controlsOffset
    layoutContents(for: container.bounds.size)
  }

  /// Offset of `content`'s centre from `container`'s centre.
  private static func offset(of content: UIView, in container: UIView) -> CGSize {
    if content === container { return .zero }
    let c = content.convert(CGPoint(x: content.bounds.midX, y: content.bounds.midY), to: container)
    return CGSize(width: c.x - container.bounds.midX, height: c.y - container.bounds.midY)
  }

  private static func radius(of view: UIView?, frame: CGRect) -> CGFloat {
    let r = view?.layer.cornerRadius ?? 0
    return r > 0 ? min(r, min(frame.width, frame.height) / 2) : min(frame.width, frame.height) / 2
  }

  /// Snaps in-progress animations in a subtree to their model (final) values.
  private static func settle(_ view: UIView) {
    view.layer.removeAllAnimations()
    view.subviews.forEach(settle)
  }

  /// Reduce Motion / missing views: no movement, only a short fade of the real view.
  private static func crossfadeInPlace(_ view: UIView?, appearing: Bool) {
    guard appearing, let view = view else { return }
    view.alpha = 0
    UIView.animate(withDuration: reducedDuration, delay: 0, options: [.allowUserInteraction, .curveEaseInOut], animations: { view.alpha = 1 }) { _ in view.alpha = 1 }
  }

  /// End without a morph: the old controls fade out where they were.
  private func fadeOutGhost(_ ghost: UIView, at frame: CGRect, in window: UIWindow) {
    let container = makeOverlay(frame: frame, cornerRadius: 0, borderVisible: false, in: window)
    container.backgroundColor = .clear
    container.layer.shadowOpacity = 0
    material?.removeFromSuperview()
    clip?.layer.borderWidth = 0
    ghost.frame = container.bounds
    container.addSubview(ghost)
    flightID += 1
    let id = flightID
    UIView.animate(withDuration: Self.reducedDuration, delay: 0, options: [.allowUserInteraction, .curveEaseInOut], animations: { container.alpha = 0 }) { [weak self] _ in
      guard let self = self, self.flightID == id else { return }
      self.removeOverlay()
    }
  }
}

extension CallTransitionAnimator {
  /// First visible view in `root`'s tree with this accessibility identifier.
  static func findView(id: String, in root: UIView) -> UIView? {
    if root.accessibilityIdentifier == id, !root.isHidden, root.alpha > 0.01 { return root }
    for sub in root.subviews { if let hit = findView(id: id, in: sub) { return hit } }
    return nil
  }

  /// Start-control frame in window coordinates. 1) a view tagged "call-start" / "call-phone" (older UIKit exposes bar items as views);
  /// 2) iOS 26+ renders bar items inside one private glass platter with no per-item views, so locate the trailing platter in the navigation bar and take the
  /// phone's slot: `phoneSlotFromLeft` of the `rightItemCount` trailing items (0 = leftmost, as in threads; on the home screens the phone is the trailing one).
  static func startControlFrame(in window: UIWindow?, navigationBar: UINavigationBar? = nil, rightItemCount: Int = 1, phoneSlotFromLeft: Int = 0) -> CGRect? {
    guard let window = window else { return nil }
    for id in ["call-start", "call-phone"] {
      if let top = findView(id: id, in: window), top.window != nil { return top.convert(top.bounds, to: window) }
    }
    guard let bar = navigationBar, bar.window != nil, !bar.isHidden, bar.alpha > 0.01, rightItemCount > 0 else { return nil }
    let barFrame = bar.convert(bar.bounds, to: window)
    var best: CGRect?
    func visit(_ v: UIView) {
      guard !v.isHidden, v.alpha > 0.01 else { return }
      let f = v.convert(v.bounds, to: window)
      if f.height >= 30, f.height <= 56, f.width >= 30, f.width <= barFrame.width * 0.6, f.midX > barFrame.midX, barFrame.contains(CGPoint(x: f.midX, y: f.midY)) {
        if best == nil || f.maxX > best!.maxX + 0.5 || (abs(f.maxX - best!.maxX) <= 0.5 && f.width > best!.width) { best = f }
      }
      v.subviews.forEach(visit)
    }
    visit(bar)
    guard let platter = best else { return nil }
    let slot = platter.width / CGFloat(rightItemCount)
    return CGRect(x: platter.minX + slot * CGFloat(min(max(phoneSlotFromLeft, 0), rightItemCount - 1)), y: platter.minY, width: slot, height: platter.height)
  }
}
