import CoreGraphics
import Foundation

// Pure, accessibility-free logic for the computer-use helper. Kept separate from main.swift so
// scripts/tests/computer-use-logic.swift can compile and test it without a window server.

/// Browsers that are retired on this Mac and must never be launched by an agent-supplied bundle id.
let retiredBrowserBundleIDs: Set<String> = ["company.thebrowser.Browser"]

/// Returns the refusal message (named code `retired_browser_blocked`) when `bundleID` is a retired browser, else nil.
func retiredBrowserRefusal(bundleID: String) -> String? {
    let wanted = bundleID.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    guard retiredBrowserBundleIDs.contains(where: { $0.lowercased() == wanted }) else { return nil }
    return "retired_browser_blocked: Arc (company.thebrowser.Browser) is retired on this Mac and is never launched. Use the `ardia` CLI (Ardia, com.ardia.browser) instead and tell the user if that fails. No other browser was opened."
}

enum ComputerPolicy {
    /// Observation lifetime. The element-identity check in the action path is the real staleness guard,
    /// so this only bounds how long an agent can sit on a token.
    static let observationTTLSeconds: TimeInterval = 120
    static let defaultMaxNodes = 80
    static let maxMaxNodes = 500

    /// Longest edge (pixels) of the image handed to the model; larger captures are downscaled, smaller ones are never upscaled.
    static let imageMaxLongEdge = 1280
    /// JPEG quality (0...1) of the image handed to the model.
    static let imageJPEGQuality = 0.7

    /// Post-action settle wait: wait at least `settleMinMs`, then compare consecutive window captures every `settlePollMs`
    /// and return once two are identical; give up (settled=false) at `settleCapMs`. Never an error.
    static let settleMinMs = 80
    static let settlePollMs = 60
    static let settleCapMs = 800
    /// Old fixed post-action sleeps, used (and reported via settle_note) only when polling the capture throws.
    static let settleFallbackMs = 200
    static let settleFallbackForegroundMs = 300

    /// Most steps one computer_action call may carry in `actions`.
    static let maxBatchActions = 6
    /// Largest magnitude any accessibility-derived geometry value is clamped to before becoming an Int.
    static let maxGeometryMagnitude = 1_000_000.0
    /// Smallest zoom region edge (image pixels).
    static let minRegionEdge = 16
    /// Accessibility text insert (AXSelectedText): how long, and how often, to poll the value for the insert to land.
    static let axInsertPollMs = 40
    static let axInsertCapMs = 600

    /// Returns a refusal message when an element-targeted accessibility action (press/click/set_value/hover) must not
    /// run against the frontmost app's focused window. Background mode refuses; authorised foreground mode does not.
    static func frontmostFocusedWindowRefusal(mode: String, targetFrontmost: Bool, windowIsFocused: Bool) -> String? {
        guard mode != "foreground", targetFrontmost, windowIsFocused else { return nil }
        return "Rule: background mode never acts on the focused window of the app the person is using (frontmost_focused_window_in_background). The accessibility action was not sent. To get past it: ask the user to authorise foreground control and retry with mode=foreground, choose another window of this app, or wait until they switch apps."
    }
}

/// Total Double -> Int conversion for accessibility-derived geometry (NaN, infinities and huge frames must never trap).
func safeInt(_ v: Double) -> Int {
    guard v.isFinite else { return 0 }
    let m = ComputerPolicy.maxGeometryMagnitude
    return Int(min(m, max(-m, v)).rounded())
}
func safeInt(_ v: CGFloat) -> Int { safeInt(Double(v)) }

enum ComputerKeys {
    static let table: [String: CGKeyCode] = [
        "return": 36, "enter": 36, "tab": 48, "escape": 53, "esc": 53, "backspace": 51, "delete": 51, "left": 123, "right": 124, "down": 125, "up": 126, "space": 49,
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17,
        "1": 18, "2": 19, "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29, "]": 30, "o": 31, "u": 32, "[": 33,
        "i": 34, "p": 35, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43, "/": 44, "n": 45, "m": 46, ".": 47, "`": 50,
        // Spelled-out aliases for punctuation, in case an agent passes a name instead of the character.
        "comma": 43, "period": 47, "slash": 44, "semicolon": 41, "quote": 39, "apostrophe": 39, "leftbracket": 33, "rightbracket": 30,
        "minus": 27, "hyphen": 27, "equals": 24, "equal": 24, "backtick": 50, "grave": 50, "backslash": 42,
    ]
    static func code(for name: String) -> CGKeyCode? { table[name.lowercased()] }
    /// Accessibility action that replaces a bare Return/Enter (AXConfirm) or Escape (AXCancel); nil for everything else, and always nil with modifiers.
    static func accessibilityAction(for name: String, modifiers: [String]) -> String? {
        guard modifiers.isEmpty else { return nil }
        switch name.lowercased() {
        case "return", "enter": return "AXConfirm"
        case "escape", "esc": return "AXCancel"
        default: return nil
        }
    }
    static func flags(for modifiers: [String]) -> CGEventFlags? {
        var flags: CGEventFlags = []
        for m in modifiers {
            switch m.lowercased() {
            case "command", "cmd": flags.insert(.maskCommand)
            case "shift": flags.insert(.maskShift)
            case "option", "alt": flags.insert(.maskAlternate)
            case "control", "ctrl": flags.insert(.maskControl)
            default: return nil
            }
        }
        return flags
    }
}

/// Conversion between the three coordinate spaces: model-image pixels (what the model sees and sends), native capture
/// pixels (what stale guards and digests use) and screen points (derived from native pixels by the caller).
struct ImageScale: Equatable {
    let nativeWidth: Int
    let nativeHeight: Int
    let modelWidth: Int
    let modelHeight: Int

    init(nativeWidth: Int, nativeHeight: Int, maxLongEdge: Int = ComputerPolicy.imageMaxLongEdge) {
        self.nativeWidth = nativeWidth; self.nativeHeight = nativeHeight
        let longEdge = max(nativeWidth, nativeHeight)
        let factor = longEdge > maxLongEdge && longEdge > 0 ? Double(maxLongEdge) / Double(longEdge) : 1
        modelWidth = max(1, safeInt(Double(nativeWidth) * factor))
        modelHeight = max(1, safeInt(Double(nativeHeight) * factor))
    }
    /// Model pixels per native pixel (1 when not downscaled).
    var scale: Double { nativeWidth > 0 ? Double(modelWidth) / Double(nativeWidth) : 1 }
    var isIdentity: Bool { modelWidth == nativeWidth && modelHeight == nativeHeight }
    private var sx: CGFloat { nativeWidth > 0 ? CGFloat(modelWidth) / CGFloat(nativeWidth) : 1 }
    private var sy: CGFloat { nativeHeight > 0 ? CGFloat(modelHeight) / CGFloat(nativeHeight) : 1 }
    func toModel(_ native: CGPoint) -> CGPoint { CGPoint(x: native.x * sx, y: native.y * sy) }
    func toModel(_ native: CGRect) -> CGRect { CGRect(x: native.minX * sx, y: native.minY * sy, width: native.width * sx, height: native.height * sy) }
    func toNative(_ model: CGPoint) -> CGPoint { CGPoint(x: model.x / sx, y: model.y / sy) }
    func toNative(_ model: CGRect) -> CGRect { CGRect(x: model.minX / sx, y: model.minY / sy, width: model.width / sx, height: model.height / sy) }
}

/// One accessibility node as the observe output sees it.
struct ObservedNode {
    var id: Int
    var role: String?
    var title: String?
    var description: String?
    var value: String?
    var actions: [String]
    var valueSettable: Bool
    /// AXEnabled; elements without the attribute count as enabled.
    var enabled: Bool = true
    /// Bounds in model-image pixels (the same space as the returned rows); nil when the element exposes no frame.
    var bounds: CGRect? = nil
}

struct ObserveOptions {
    var query: String?
    var roles: [String]
    var interactiveOnly: Bool
    var maxNodes: Int
    var includeImage: Bool

    static let defaults = ObserveOptions(query: nil, roles: [], interactiveOnly: true, maxNodes: ComputerPolicy.defaultMaxNodes, includeImage: true)

    init(query: String?, roles: [String], interactiveOnly: Bool, maxNodes: Int, includeImage: Bool) {
        self.query = query; self.roles = roles; self.interactiveOnly = interactiveOnly; self.maxNodes = maxNodes; self.includeImage = includeImage
    }

    init(arguments a: [String: Any]) {
        let q = (a["query"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
        query = (q?.isEmpty ?? true) ? nil : q
        roles = (a["roles"] as? [String] ?? []).map { $0.hasPrefix("AX") ? $0 : "AX" + $0 }
        // Asking for a query or specific roles implies "search everything", not "interactive only".
        interactiveOnly = a["interactive_only"] as? Bool ?? (query == nil && roles.isEmpty)
        maxNodes = min(ComputerPolicy.maxMaxNodes, max(1, a["max_nodes"] as? Int ?? ComputerPolicy.defaultMaxNodes))
        includeImage = a["include_image"] as? Bool ?? true
    }
}

enum ObserveFilter {
    static let interactiveRoles: Set<String> = [
        "AXButton", "AXLink", "AXTextField", "AXTextArea", "AXCheckBox", "AXRadioButton", "AXPopUpButton", "AXMenuButton", "AXMenuItem",
        "AXMenuBarItem", "AXComboBox", "AXSlider", "AXTab", "AXTabGroup", "AXSwitch", "AXDisclosureTriangle", "AXIncrementor", "AXColorWell",
        "AXSearchField", "AXSegmentedControl", "AXToolbar",
    ]
    static func isInteractive(_ n: ObservedNode) -> Bool {
        if let r = n.role, interactiveRoles.contains(r) { return true }
        return n.valueSettable || n.actions.contains("AXPress") || n.actions.contains("AXShowMenu")
    }
    static func matches(_ n: ObservedNode, _ o: ObserveOptions) -> Bool {
        if o.interactiveOnly && !isInteractive(n) { return false }
        if !o.roles.isEmpty && !(n.role.map(o.roles.contains) ?? false) { return false }
        if let q = o.query?.lowercased() {
            let haystack = [n.role, n.title, n.description, n.value].compactMap { $0 }.joined(separator: "\n").lowercased()
            if !haystack.contains(q) { return false }
        }
        return true
    }
    /// 0 = enabled and actionable (pressable or value-settable), 1 = other interactive, 2 = the rest.
    static func priority(_ n: ObservedNode) -> Int {
        let actionable = n.valueSettable || n.actions.contains("AXPress")
        if n.enabled && actionable { return 0 }
        return isInteractive(n) ? 1 : 2
    }
    /// Top to bottom, then left to right. Nodes whose top edges are within `rowTolerance` of the first node of a row share that row.
    /// Nodes without bounds come last, in id order.
    static func readingOrder(_ nodes: [ObservedNode], rowTolerance: CGFloat = 8) -> [ObservedNode] {
        let framed = nodes.filter { $0.bounds != nil }.sorted { ($0.bounds!.minY, $0.id) < ($1.bounds!.minY, $1.id) }
        var out: [ObservedNode] = []
        var row: [ObservedNode] = []
        var anchor: CGFloat = 0
        func flush() { out += row.sorted { ($0.bounds!.minX, $0.id) < ($1.bounds!.minX, $1.id) }; row = [] }
        for n in framed {
            let y = n.bounds!.minY
            if !row.isEmpty && y - anchor > rowTolerance { flush() }
            if row.isEmpty { anchor = y }
            row.append(n)
        }
        flush()
        return out + nodes.filter { $0.bounds == nil }.sorted { $0.id < $1.id }
    }
    /// Orders nodes by priority class, then reading order inside each class.
    static func prioritized(_ nodes: [ObservedNode]) -> [ObservedNode] {
        (0...2).flatMap { cls in readingOrder(nodes.filter { priority($0) == cls }) }
    }
    /// Returns the nodes to emit and whether more matched than were returned. When everything fits it is tree order;
    /// when more matched than `maxNodes`, the most useful rows are kept (see `prioritized`) and returned in that order.
    static func select(_ nodes: [ObservedNode], _ o: ObserveOptions) -> (nodes: [ObservedNode], moreMatched: Bool) {
        let matched = nodes.filter { matches($0, o) }
        guard matched.count > o.maxNodes else { return (matched, false) }
        return (Array(prioritized(matched).prefix(o.maxNodes)), true)
    }
}

/// Identity of one element: what must still be true for an element-targeted action to hit the same thing.
/// Deliberately excludes the value, and anything about the rest of the window, so live content elsewhere
/// (streaming text, an updating thread) does not invalidate the target.
struct ElementIdentity: Equatable {
    var role: String
    var subrole: String
    var title: String
    var description: String
    var identifier: String
    var actions: [String]
    var bounds: CGRect?

    /// `tolerance` points of frame drift are allowed (sub-pixel layout, a scrollbar appearing).
    func matches(_ other: ElementIdentity, tolerance: CGFloat = 3) -> Bool {
        guard role == other.role, subrole == other.subrole, title == other.title, description == other.description,
              identifier == other.identifier, Set(actions) == Set(other.actions) else { return false }
        switch (bounds, other.bounds) {
        case (nil, nil): return true
        case let (a?, b?):
            return abs(a.minX - b.minX) <= tolerance && abs(a.minY - b.minY) <= tolerance
                && abs(a.width - b.width) <= tolerance && abs(a.height - b.height) <= tolerance
        default: return false
        }
    }
}

/// Accessibility text insertion (AXSelectedText) for background `type`.
enum TextInsert {
    /// Text field, text area, combo box or search field; never a secure field.
    static func supportsInsert(role: String?, subrole: String?) -> Bool {
        if subrole == "AXSecureTextField" { return false }
        return ["AXTextField", "AXTextArea", "AXComboBox"].contains(role ?? "") || subrole == "AXSearchField"
    }
    enum Outcome: Equatable { case landed, unchanged, partial }
    /// Chromium/Electron contenteditable fields report an empty value as "\n"; treat it as empty.
    static func normalized(_ value: String) -> String { value == "\n" ? "" : value }
    /// landed: value changed and contains the typed text. unchanged: value did not change. partial: changed but the typed text is not in it.
    static func evaluate(before: String, after: String, typed: String) -> Outcome {
        let b = normalized(before), a = normalized(after)
        if a == b { return .unchanged }
        return a.contains(typed) ? .landed : .partial
    }

    /// What the field exposed at one moment. nil = the attribute could not be read.
    struct Snapshot: Equatable {
        var value: String?
        var characterCount: Int?
        var selectionLocation: Int?
    }
    /// pending: no evidence of the insert yet (keep polling). landed: value changed and has the text.
    /// partial: something changed (value without the text, or only the count/selection) so the text may be in the field.
    /// unverifiable: the value was readable before but not after, or count/selection readability flipped.
    /// noEffect: value, count and selection are all unchanged (or consistently absent): nothing was inserted.
    enum Verdict: Equatable { case landed, partial, unverifiable, noEffect }
    /// Judges an AXSelectedText insert that the set call reported as successful. `before.value` is expected to be readable.
    static func judge(before: Snapshot, after: Snapshot, typed: String) -> Verdict {
        guard let bv = before.value else { return .unverifiable }
        guard let av = after.value else { return .unverifiable }
        if evaluate(before: bv, after: av, typed: typed) == .landed { return .landed }
        if normalized(bv) != normalized(av) { return .partial }
        if (before.characterCount == nil) != (after.characterCount == nil) || (before.selectionLocation == nil) != (after.selectionLocation == nil) { return .unverifiable }
        if before.characterCount != after.characterCount || before.selectionLocation != after.selectionLocation { return .partial }
        return .noEffect
    }
}

/// `computer_action` request shape: one action (top-level fields) or `actions` (a short batch). Pure validation, no screen access.
enum ActionBatch {
    struct ValidationError: Error, CustomStringConvertible {
        let description: String
        init(_ message: String) { description = message }
    }
    enum Request { case single, batch([[String: Any]]) }
    static let actionKinds = ["click", "type", "key", "scroll", "press", "hover", "set_value"]
    static let stepFields: Set<String> = ["action", "element", "x", "y", "text", "key", "modifiers", "delta"]

    static func parse(_ args: [String: Any]) throws -> Request {
        let mode = args["mode"] as? String ?? "background"
        if args["mode"] != nil, !["background", "foreground"].contains(mode) { throw ValidationError("Unknown interaction mode \"\(mode)\"; use background or foreground.") }
        if args["actions"] == nil {
            guard args["action"] != nil else { throw ValidationError("Provide either action (one step) or actions (1 to \(ComputerPolicy.maxBatchActions) steps).") }
            return .single
        }
        if args["action"] != nil { throw ValidationError("Pass either action or actions, not both. Put per-step fields inside each item of actions.") }
        let stray = stepFields.subtracting(["action"]).filter { args[$0] != nil }.sorted()
        if !stray.isEmpty { throw ValidationError("Top-level \(stray.joined(separator: ", ")) cannot be combined with actions; put them inside each item. Only observation and mode are top-level for a batch.") }
        guard let list = args["actions"] as? [Any] else { throw ValidationError("actions must be an array of step objects.") }
        guard !list.isEmpty else { throw ValidationError("actions is empty; pass 1 to \(ComputerPolicy.maxBatchActions) steps.") }
        guard list.count <= ComputerPolicy.maxBatchActions else { throw ValidationError("actions has \(list.count) steps; at most \(ComputerPolicy.maxBatchActions) per call. Split it and observe between the parts.") }
        var steps: [[String: Any]] = []
        for (i, item) in list.enumerated() {
            guard let step = item as? [String: Any] else { throw ValidationError("Step \(i + 1) must be an object.") }
            try validateStep(step, number: i + 1)
            steps.append(step)
        }
        guard mode == "background" else { throw ValidationError("Batches run in background mode only; send single actions with mode=foreground.") }
        return .batch(steps)
    }

    static func validateStep(_ s: [String: Any], number n: Int) throws {
        let unknown = s.keys.filter { !stepFields.contains($0) }.sorted()
        if !unknown.isEmpty { throw ValidationError("Step \(n) has unknown field(s): \(unknown.joined(separator: ", ")). Allowed: \(stepFields.sorted().joined(separator: ", ")). observation and mode are top-level only.") }
        guard let kind = s["action"] as? String else { throw ValidationError("Step \(n) needs an action.") }
        guard actionKinds.contains(kind) else { throw ValidationError("Step \(n) has unknown action \"\(kind)\". Known: \(actionKinds.joined(separator: ", ")).") }
        for f in ["element", "x", "y", "delta"] where s[f] != nil && !(s[f] is Int) { throw ValidationError("Step \(n) (\(kind)): \(f) must be an integer.") }
        for f in ["text", "key"] where s[f] != nil && !(s[f] is String) { throw ValidationError("Step \(n) (\(kind)): \(f) must be a string.") }
        if s["modifiers"] != nil, !(s["modifiers"] is [String]) { throw ValidationError("Step \(n) (\(kind)): modifiers must be an array of strings.") }
        func need(_ f: String) throws { if s[f] == nil { throw ValidationError("Step \(n) (\(kind)) needs \(f).") } }
        switch kind {
        case "click", "hover": try need("x"); try need("y")
        case "scroll":
            try need("x"); try need("y"); try need("delta")
            guard (-2000...2000).contains(s["delta"] as! Int) else { throw ValidationError("Step \(n) (scroll): delta must be between -2000 and 2000.") }
        case "press": try need("element")
        case "set_value":
            try need("element"); try need("text")
            guard (s["text"] as! String).utf16.count <= 1000 else { throw ValidationError("Step \(n) (set_value): text must be at most 1000 UTF-16 units.") }
        case "type":
            try need("text")
            let len = (s["text"] as! String).utf16.count
            guard (1...1000).contains(len) else { throw ValidationError("Step \(n) (type): text must contain 1-1000 UTF-16 units.") }
        default: // key
            try need("key")
            guard ComputerKeys.code(for: s["key"] as! String) != nil else { throw ValidationError("Step \(n) (key): unsupported key \"\(s["key"] as! String)\".") }
            guard ComputerKeys.flags(for: s["modifiers"] as? [String] ?? []) != nil else { throw ValidationError("Step \(n) (key): unsupported modifier; use command, shift, option or control.") }
        }
    }

    /// Checks that need the observation: coordinates inside the returned image (model pixels) and element ids that were part of its output.
    static func validateTargets(_ steps: [[String: Any]], imageWidth: Int, imageHeight: Int, knownElements: Set<Int>) throws {
        for (i, s) in steps.enumerated() {
            let n = i + 1, kind = s["action"] as? String ?? ""
            if let x = s["x"] as? Int, let y = s["y"] as? Int, !(x >= 0 && y >= 0 && x < imageWidth && y < imageHeight) {
                throw ValidationError("Step \(n) (\(kind)): coordinates must be inside the screenshot (0..<\(imageWidth) x 0..<\(imageHeight) in the returned image's pixels).")
            }
            if let id = s["element"] as? Int, !knownElements.contains(id) {
                throw ValidationError("Step \(n) (\(kind)): element \(id) was not part of the observation output (it was filtered out or does not exist). Observe again, using query/roles/interactive_only:false to include it.")
            }
        }
    }
}

/// Zoom region of computer_observe: parsing, clamping and the crop/scale plan. All inputs/outputs of `clamp` are full-window MODEL-image pixels.
enum ZoomGeometry {
    struct RegionError: Error, CustomStringConvertible {
        let description: String
        init(_ message: String) { description = message }
    }
    static func parse(_ value: Any?) throws -> CGRect? {
        guard let value else { return nil }
        guard let d = value as? [String: Any], let x = d["x"] as? Int, let y = d["y"] as? Int, let w = d["width"] as? Int, let h = d["height"] as? Int, d.count == 4 else {
            throw RegionError("region must be {x, y, width, height}, all integers, in the full-window image's pixels (the same space as bounds).")
        }
        guard w >= ComputerPolicy.minRegionEdge, h >= ComputerPolicy.minRegionEdge else { throw RegionError("region must be at least \(ComputerPolicy.minRegionEdge)x\(ComputerPolicy.minRegionEdge) pixels.") }
        return CGRect(x: x, y: y, width: w, height: h)
    }
    /// Intersects with the image; fails when nothing (or less than the minimum edge) remains.
    static func clamp(_ r: CGRect, modelWidth: Int, modelHeight: Int) throws -> CGRect {
        let c = r.intersection(CGRect(x: 0, y: 0, width: modelWidth, height: modelHeight))
        guard !c.isNull, c.width >= CGFloat(ComputerPolicy.minRegionEdge), c.height >= CGFloat(ComputerPolicy.minRegionEdge) else {
            throw RegionError("region must lie inside the image (\(modelWidth)x\(modelHeight)) and be at least \(ComputerPolicy.minRegionEdge)x\(ComputerPolicy.minRegionEdge) after clamping to its edges.")
        }
        return c
    }
    struct Plan: Equatable {
        /// Crop rectangle in NATIVE capture pixels (integral, inside the capture).
        let nativeRect: CGRect
        let outWidth: Int
        let outHeight: Int
        /// Output pixels per full-model-image pixel (> 1 when the region is enlarged).
        let zoom: Double
    }
    /// Crops the region from the native capture and scales its long edge to at most `maxLongEdge`; never above native pixels.
    static func plan(region: CGRect, scale: ImageScale, maxLongEdge: Int = ComputerPolicy.imageMaxLongEdge) -> Plan {
        let n = scale.toNative(region)
        let x0 = max(0, safeInt(n.minX.rounded(.down))), y0 = max(0, safeInt(n.minY.rounded(.down)))
        let x1 = min(scale.nativeWidth, safeInt(n.maxX.rounded(.up))), y1 = min(scale.nativeHeight, safeInt(n.maxY.rounded(.up)))
        let cw = max(1, x1 - x0), ch = max(1, y1 - y0)
        let long = max(cw, ch)
        let factor = long > maxLongEdge ? Double(maxLongEdge) / Double(long) : 1
        let ow = max(1, safeInt(Double(cw) * factor)), oh = max(1, safeInt(Double(ch) * factor))
        return Plan(nativeRect: CGRect(x: x0, y: y0, width: cw, height: ch), outWidth: ow, outHeight: oh, zoom: Double(ow) / Double(region.width))
    }
    /// Whether a row's bounds touch the region. Zero-area bounds count by their origin.
    static func intersects(_ b: CGRect, _ region: CGRect) -> Bool {
        if b.width > 0 && b.height > 0 { return b.intersects(region) }
        return region.contains(b.origin)
    }
}

/// Foreground coordinate actions refuse a target point that another window covers. macOS keeps a full-display, click-through
/// "Notification Center" host window above normal windows at all times (layer 23, display-sized, alpha 1 in the window list),
/// which would otherwise count as covering every point on screen.
enum ForegroundHitTest {
    /// True only for that host window: owned by Notification Center, above the normal layer, and spanning an entire display.
    /// Notification banners and widgets are separate, small windows and still count as covering.
    static func isPassThroughHost(owner: String?, layer: Int, bounds: CGRect, displays: [CGRect]) -> Bool {
        owner == "Notification Center" && layer > 0 && displays.contains { bounds.contains($0) }
    }
}

// MARK: - Agent cursor ("Freddy pin"): action wording and screen-edge placement (pure, no AppKit)

/// Plain-language label for the action bubble next to the agent cursor. Never includes typed text or field values.
enum PointerWording {
    static let maxNameLength = 22
    /// `name` is the target element's title/label/description when the call site has one. `key`/`modifiers` are used by "key";
    /// `delta` by "scroll" (positive = toward the top of the content, so "Scrolling up"; negative = "Scrolling down").
    static func label(action: String, name: String?, key: String? = nil, modifiers: [String] = [], delta: Int? = nil) -> String {
        let target = cleanName(name)
        func with(_ verb: String, _ preposition: String = "") -> String {
            guard let target else { return verb }
            return preposition.isEmpty ? "\(verb) \(target)" : "\(verb) \(preposition) \(target)"
        }
        switch action {
        case "click": return with("Clicking")
        case "press": return with("Pressing")
        case "hover": return target == nil ? "Pointing" : with("Pointing at")
        case "type", "set text", "set_value": return with("Typing", "in")
        case "scroll":
            guard let delta, delta != 0 else { return "Scrolling" }
            return delta > 0 ? "Scrolling up" : "Scrolling down"
        case "key": return "Pressing \(keyLabel(key: key, modifiers: modifiers))"
        default: return with("Working with")
        }
    }
    /// Collapses whitespace and shortens long names with an end ellipsis. Empty names count as absent.
    static func cleanName(_ name: String?) -> String? {
        guard let name else { return nil }
        let collapsed = name.split(whereSeparator: { $0.isWhitespace || $0.isNewline }).joined(separator: " ")
        guard !collapsed.isEmpty else { return nil }
        guard collapsed.count > maxNameLength else { return collapsed }
        return String(collapsed.prefix(maxNameLength - 1)).trimmingCharacters(in: .whitespaces) + "…"
    }
    private static let named: [String: String] = ["return": "Return", "enter": "Return", "tab": "Tab", "escape": "Escape", "esc": "Escape", "backspace": "Delete", "delete": "Delete", "space": "Space", "left": "←", "right": "→", "up": "↑", "down": "↓"]
    /// A plain letter, digit or punctuation key (no command/control/option) may be part of private text, so it is not named.
    static func keyLabel(key: String?, modifiers: [String]) -> String {
        let mods = Set(modifiers.map { $0.lowercased() })
        func has(_ names: [String]) -> Bool { !mods.isDisjoint(with: names) }
        var symbols = ""
        if has(["control", "ctrl"]) { symbols += "⌃" }
        if has(["option", "alt"]) { symbols += "⌥" }
        if has(["shift"]) { symbols += "⇧" }
        if has(["command", "cmd", "meta"]) { symbols += "⌘" }
        let raw = (key ?? "").lowercased()
        if let special = named[raw.hasSuffix("arrow") ? String(raw.dropLast(5)) : raw] { return symbols + special }
        let chord = has(["control", "ctrl", "option", "alt", "command", "cmd", "meta"])
        guard chord, !raw.isEmpty else { return "a key" }
        return symbols + raw.uppercased()
    }
}

/// Where the Freddy pin, its bubble and the action pill go for a target point. All coordinates share one space (y grows downward,
/// e.g. Quartz global); `screen` is the full frame of the screen containing the target.
struct PointerLayout: Equatable {
    var tip: CGPoint
    /// Beak at the top-right, bubble below-left, pill to its left.
    var mirrored: Bool
    /// Beak at the bottom, bubble above the target.
    var flipped: Bool
    var pillOnLeft: Bool
    var bubble: CGRect
    var pill: CGRect
    /// Direction from the tip toward the bubble centre, (±1, ±1).
    var direction: CGPoint { CGPoint(x: mirrored ? -1 : 1, y: flipped ? -1 : 1) }
}
enum PointerPlacement {
    static let bubbleDiameter: CGFloat = 29
    /// Distance from the tip to the bubble centre, measured along the 45 degree diagonal.
    static let beakLength: CGFloat = 27
    static let pillGap: CGFloat = 6
    static let pillHeight: CGFloat = 22
    static let edgeInset: CGFloat = 4
    static var centreOffset: CGFloat { beakLength / 2.0.squareRoot() }

    static func layout(target: CGPoint, screen: CGRect, pill: CGSize) -> PointerLayout {
        let r = bubbleDiameter / 2
        let flipped = target.y + centreOffset + r + edgeInset > screen.maxY
        // Candidates in order of preference: default, pill on the left, then the mirrored pin (pill always left of its bubble).
        func make(mirrored: Bool, pillOnLeft: Bool) -> PointerLayout {
            let cx = target.x + (mirrored ? -centreOffset : centreOffset)
            let cy = target.y + (flipped ? -centreOffset : centreOffset)
            let bubble = CGRect(x: cx - r, y: cy - r, width: bubbleDiameter, height: bubbleDiameter)
            let px = pillOnLeft ? bubble.minX - pillGap - pill.width : bubble.maxX + pillGap
            let rect = CGRect(x: px, y: cy - pill.height / 2, width: pill.width, height: pill.height)
            return PointerLayout(tip: target, mirrored: mirrored, flipped: flipped, pillOnLeft: pillOnLeft, bubble: bubble, pill: rect)
        }
        func fits(_ l: PointerLayout) -> Bool {
            l.bubble.minX >= screen.minX + edgeInset && l.bubble.maxX <= screen.maxX - edgeInset
                && l.pill.minX >= screen.minX + edgeInset && l.pill.maxX <= screen.maxX - edgeInset
        }
        let bubbleOnlyFits: (PointerLayout) -> Bool = { $0.bubble.maxX <= screen.maxX - edgeInset && $0.bubble.minX >= screen.minX + edgeInset }
        var chosen = make(mirrored: false, pillOnLeft: false)
        if !fits(chosen) {
            let left = make(mirrored: false, pillOnLeft: true)
            let mirrored = make(mirrored: true, pillOnLeft: true)
            if fits(left) { chosen = left }
            else if fits(mirrored) { chosen = mirrored }
            else if !bubbleOnlyFits(chosen) { chosen = mirrored } // bubble itself crosses the right edge
            else { chosen = left }
        }
        // Last resort (tiny screens): keep the pill fully on screen even if it touches the bubble.
        let maxPillX = max(screen.minX, screen.maxX - edgeInset - chosen.pill.width)
        chosen.pill.origin.x = min(max(chosen.pill.origin.x, screen.minX + edgeInset), maxPillX)
        return chosen
    }
}
