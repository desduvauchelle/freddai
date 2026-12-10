// Pure-logic tests for the computer-use helper (no window server, no accessibility).
// Run: swiftc -parse-as-library -o /tmp/cu-logic apps/native/computer-use/Logic.swift scripts/tests/computer-use-logic.swift && /tmp/cu-logic
import CoreGraphics
import Foundation

var failures = 0
func check(_ ok: Bool, _ name: String) { if ok { print("PASS: \(name)") } else { print("FAIL: \(name)"); failures += 1 } }

@main struct Tests {
    static func main() {
        // 1. Frontmost-focused-window refusal: background refuses (and names the way out), foreground allows.
        let refusal = ComputerPolicy.frontmostFocusedWindowRefusal(mode: "background", targetFrontmost: true, windowIsFocused: true)
        check(refusal != nil && refusal!.contains("mode=foreground"), "background refused on frontmost focused window, message names mode=foreground")
        check(ComputerPolicy.frontmostFocusedWindowRefusal(mode: "foreground", targetFrontmost: true, windowIsFocused: true) == nil, "foreground allowed on frontmost focused window")
        check(ComputerPolicy.frontmostFocusedWindowRefusal(mode: "background", targetFrontmost: true, windowIsFocused: false) == nil, "background allowed on frontmost app's other window")
        check(ComputerPolicy.frontmostFocusedWindowRefusal(mode: "background", targetFrontmost: false, windowIsFocused: true) == nil, "background allowed when app not frontmost")

        // 2. Keys.
        for (name, code) in [(",", 43), (".", 47), ("/", 44), (";", 41), ("'", 39), ("[", 33), ("]", 30), ("-", 27), ("=", 24), ("`", 50), ("\\", 42), ("comma", 43), ("A", 0), ("return", 36)] as [(String, Int)] {
            check(ComputerKeys.code(for: name) == CGKeyCode(code), "key \(name) -> \(code)")
        }
        check(ComputerKeys.code(for: "nonsense") == nil, "unknown key rejected")
        check(ComputerKeys.flags(for: ["command"]) == .maskCommand, "command modifier")
        check(ComputerKeys.flags(for: ["cmd", "shift"]) == [.maskCommand, .maskShift], "cmd+shift modifiers")
        check(ComputerKeys.flags(for: ["hyper"]) == nil, "unknown modifier rejected")

        // 3. Observe filter / limit.
        var nodes: [ObservedNode] = []
        for i in 0..<300 {
            nodes.append(ObservedNode(id: i, role: i % 3 == 0 ? "AXButton" : "AXStaticText", title: i % 3 == 0 ? "Button \(i)" : nil, description: nil, value: i % 3 == 0 ? nil : "text \(i)", actions: i % 3 == 0 ? ["AXPress"] : [], valueSettable: false))
        }
        nodes.append(ObservedNode(id: 300, role: "AXButton", title: nil, description: "More actions", value: nil, actions: ["AXPress", "AXShowMenu"], valueSettable: false))
        let def = ObserveFilter.select(nodes, .defaults)
        check(def.nodes.count == 80 && def.moreMatched, "default is compact: 80 interactive nodes, reports more")
        check(def.nodes.allSatisfy { $0.role == "AXButton" }, "default is interactive only")
        let q = ObserveOptions(arguments: ["query": "more actions"])
        let found = ObserveFilter.select(nodes, q)
        check(found.nodes.map(\.id) == [300] && !found.moreMatched, "query finds the node beyond the default cap, case-insensitive")
        check(q.interactiveOnly == false, "query implies searching all nodes")
        check(ObserveFilter.select(nodes, ObserveOptions(arguments: ["interactive_only": false, "max_nodes": 5])).nodes.count == 5, "max_nodes limits output")
        check(ObserveOptions(arguments: ["max_nodes": 99999]).maxNodes == ComputerPolicy.maxMaxNodes, "max_nodes capped")
        check(ObserveFilter.select(nodes, ObserveOptions(arguments: ["roles": ["StaticText"], "max_nodes": 500])).nodes.count == 200, "roles filter (AX prefix optional)")
        check(ComputerPolicy.observationTTLSeconds == 120, "observation TTL is 120s")

        // 4. Staleness scoped to the target element.
        let button = ElementIdentity(role: "AXButton", subrole: "", title: "", description: "More actions", identifier: "", actions: ["AXPress"], bounds: CGRect(x: 100, y: 50, width: 30, height: 30))
        check(button.matches(button), "same element matches")
        var drift = button; drift.bounds = CGRect(x: 101, y: 51, width: 30, height: 30)
        check(button.matches(drift), "1pt frame drift tolerated")
        var moved = button; moved.bounds = CGRect(x: 160, y: 50, width: 30, height: 30)
        check(!button.matches(moved), "moved target rejected")
        var renamed = button; renamed.description = "Settings"
        check(!button.matches(renamed), "different element at same place rejected")
        // The window title / live text is not part of the identity at all: nothing to compare, so it cannot invalidate the target.
        check(Mirror(reflecting: button).children.contains { $0.label == "value" } == false, "identity excludes value (live content)")

        print(failures == 0 ? "ALL PASSED" : "\(failures) FAILED")
        exit(failures == 0 ? 0 : 1)
    }
}
