import CoreGraphics
import Foundation

// Pure, accessibility-free logic for the computer-use helper. Kept separate from main.swift so
// scripts/tests/computer-use-logic.swift can compile and test it without a window server.

enum ComputerPolicy {
    /// Observation lifetime. The element-identity check in the action path is the real staleness guard,
    /// so this only bounds how long an agent can sit on a token.
    static let observationTTLSeconds: TimeInterval = 120
    static let defaultMaxNodes = 80
    static let maxMaxNodes = 500

    /// Returns a refusal message when an element-targeted accessibility action (press/click/set_value/hover) must not
    /// run against the frontmost app's focused window. Background mode refuses; authorised foreground mode does not.
    static func frontmostFocusedWindowRefusal(mode: String, targetFrontmost: Bool, windowIsFocused: Bool) -> String? {
        guard mode != "foreground", targetFrontmost, windowIsFocused else { return nil }
        return "Rule: background mode never acts on the focused window of the app the person is using (frontmost_focused_window_in_background). The accessibility action was not sent. To get past it: ask the user to authorise foreground control and retry with mode=foreground, choose another window of this app, or wait until they switch apps."
    }
}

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

/// One accessibility node as the observe output sees it.
struct ObservedNode {
    var id: Int
    var role: String?
    var title: String?
    var description: String?
    var value: String?
    var actions: [String]
    var valueSettable: Bool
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
    /// Returns the nodes to emit (in tree order, capped) and whether more matched than were returned.
    static func select(_ nodes: [ObservedNode], _ o: ObserveOptions) -> (nodes: [ObservedNode], moreMatched: Bool) {
        var out: [ObservedNode] = []
        for n in nodes where matches(n, o) {
            if out.count >= o.maxNodes { return (out, true) }
            out.append(n)
        }
        return (out, false)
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
