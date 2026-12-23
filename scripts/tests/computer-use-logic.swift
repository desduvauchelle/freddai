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

        // 5. Image scale: one coordinate space for the model.
        let retina = ImageScale(nativeWidth: 3000, nativeHeight: 1800)
        check(retina.modelWidth == 1280 && retina.modelHeight == 768, "3000x1800 Retina capture -> 1280x768 model image")
        check(abs(retina.scale - 0.4267) < 0.0001, "image_scale is about 0.4267")
        let small = ImageScale(nativeWidth: 880, nativeHeight: 536)
        check(small.isIdentity && small.modelWidth == 880 && small.modelHeight == 536 && small.scale == 1, "small capture is never upscaled")
        check(ImageScale(nativeWidth: 1280, nativeHeight: 700).isIdentity, "exactly 1280 long edge is kept")
        let tall = ImageScale(nativeWidth: 1000, nativeHeight: 2560)
        check(tall.modelHeight == 1280 && tall.modelWidth == 500, "long edge can be the height")
        let nativePoint = CGPoint(x: 1500, y: 900)
        let modelPoint = retina.toModel(nativePoint)
        check(abs(modelPoint.x - 640) < 0.01 && abs(modelPoint.y - 384) < 0.01, "native point maps to model point")
        let back = retina.toNative(CGPoint(x: 640, y: 384))
        check(abs(back.x - 1500) < 0.01 && abs(back.y - 900) < 0.01, "model point maps back to native")
        var roundTripOK = true
        for x in stride(from: 0, to: 1280, by: 37) { for y in stride(from: 0, to: 768, by: 41) {
            let n = retina.toNative(CGPoint(x: x, y: y)); let m = retina.toModel(CGPoint(x: n.x.rounded(), y: n.y.rounded()))
            if abs(m.x - CGFloat(x)) > 0.5 || abs(m.y - CGFloat(y)) > 0.5 { roundTripOK = false }
        } }
        check(roundTripOK, "model -> native (rounded) -> model round trip stays within half a pixel")
        let r = retina.toModel(CGRect(x: 300, y: 600, width: 150, height: 90))
        check(abs(r.minX - 128) < 0.01 && abs(r.minY - 256) < 0.01 && abs(r.width - 64) < 0.01 && abs(r.height - 38.4) < 0.01, "rect maps to model space")
        check(small.toNative(CGPoint(x: 10, y: 20)) == CGPoint(x: 10, y: 20), "identity scale leaves points alone")
        check(ComputerPolicy.imageMaxLongEdge == 1280 && ComputerPolicy.imageJPEGQuality == 0.7, "image policy is 1280 px / JPEG 0.7")
        check(ComputerPolicy.settleMinMs == 80 && ComputerPolicy.settlePollMs == 60 && ComputerPolicy.settleCapMs == 800, "settle policy is 80 / 60 / 800 ms")

        // 6. Useful rows first when more match than max_nodes.
        func node(_ id: Int, _ role: String, actions: [String] = [], settable: Bool = false, enabled: Bool = true, at x: CGFloat, _ y: CGFloat) -> ObservedNode {
            ObservedNode(id: id, role: role, title: "n\(id)", description: nil, value: nil, actions: actions, valueSettable: settable, enabled: enabled, bounds: CGRect(x: x, y: y, width: 40, height: 20))
        }
        let mixed: [ObservedNode] = [
            node(0, "AXStaticText", at: 0, 0),                                  // class 2, top
            node(1, "AXGroup", actions: ["AXPress"], enabled: false, at: 0, 10), // disabled pressable: class 1
            node(2, "AXTextField", settable: true, at: 200, 300),               // class 0, low
            node(3, "AXButton", actions: ["AXPress"], at: 100, 304),            // class 0, same row as 2 (within 8px), left of it
            node(4, "AXCheckBox", at: 0, 100),                                  // interactive, no press action: class 1
            node(5, "AXButton", actions: ["AXPress"], at: 50, 100),             // class 0, higher than 2 and 3
            node(6, "AXButton", actions: ["AXPress"], at: 0, 400),              // class 0, bottom
        ]
        check(ObserveFilter.priority(mixed[1]) == 1 && ObserveFilter.priority(mixed[0]) == 2 && ObserveFilter.priority(mixed[2]) == 0, "priority classes: enabled actionable / other interactive / rest")
        check(ObserveFilter.prioritized(mixed).map(\.id) == [5, 3, 2, 6, 1, 4, 0], "priority class first, then reading order (row tolerance 8px, left to right)")
        let cut = ObserveFilter.select(mixed, ObserveOptions(query: nil, roles: [], interactiveOnly: false, maxNodes: 3, includeImage: true))
        check(cut.nodes.map(\.id) == [5, 3, 2] && cut.moreMatched, "cut-off keeps actionable controls and drops static text")
        let fits = ObserveFilter.select(mixed, ObserveOptions(query: nil, roles: [], interactiveOnly: false, maxNodes: 10, includeImage: true))
        check(fits.nodes.map(\.id) == [0, 1, 2, 3, 4, 5, 6] && !fits.moreMatched, "when everything fits, tree order is unchanged")
        let noBounds = [ObservedNode(id: 9, role: "AXButton", title: nil, description: nil, value: nil, actions: ["AXPress"], valueSettable: false), node(10, "AXButton", actions: ["AXPress"], at: 0, 0)]
        check(ObserveFilter.readingOrder(noBounds).map(\.id) == [10, 9], "nodes without bounds sort last")
        // A long page of controls: the late-in-tree primary button survives the cut because earlier junk is deprioritised.
        var page: [ObservedNode] = (0..<200).map { node($0, "AXStaticText", at: 0, CGFloat($0) * 20) }
        page.append(node(200, "AXButton", actions: ["AXPress"], at: 10, 5000))
        let top = ObserveFilter.select(page, ObserveOptions(query: nil, roles: [], interactiveOnly: false, maxNodes: 80, includeImage: true))
        check(top.nodes.count == 80 && top.nodes.first?.id == 200, "late actionable control is returned first when static text overflows the cap")

        // 7. Batching: pure request parsing/validation.
        func isBatch(_ r: ActionBatch.Request) -> Int? { if case .batch(let s) = r { return s.count } else { return nil } }
        func parseError(_ a: [String: Any]) -> String? { do { _ = try ActionBatch.parse(a); return nil } catch { return String(describing: error) } }
        let s1: [String: Any] = ["action": "press", "element": 3]
        let s2: [String: Any] = ["action": "type", "element": 4, "text": "hello"]
        let s3: [String: Any] = ["action": "key", "key": "return", "modifiers": [String]()]
        let ok3 = try? ActionBatch.parse(["observation": "t", "actions": [s1, s2, s3]])
        check(ok3.flatMap(isBatch) == 3, "valid 3-step batch parses")
        check(ComputerPolicy.maxBatchActions == 6, "batch limit is 6")
        check((try? ActionBatch.parse(["observation": "t", "actions": Array(repeating: s1, count: 6)])).flatMap(isBatch) == 6, "6 steps allowed")
        check(parseError(["actions": Array(repeating: s1, count: 7)])?.contains("at most 6") == true, "7 steps rejected")
        check(parseError(["actions": [] as [Any]])?.contains("empty") == true, "empty actions rejected")
        check(parseError(["action": "press", "element": 1, "actions": [s1]])?.contains("not both") == true, "action and actions together rejected")
        check(parseError(["actions": [s1], "x": 5]).map { $0.contains("cannot be combined") } == true, "top-level step fields with actions rejected")
        check(parseError(["actions": [["action": "teleport"]]])?.contains("unknown action") == true, "unknown action kind rejected")
        check(parseError(["actions": [s1, ["action": "click", "x": 3]]])?.contains("Step 2") == true, "missing field names the step number")
        check(parseError(["actions": [["action": "key", "key": "nonsense"]]])?.contains("unsupported key") == true, "unknown key rejected up front")
        check(parseError(["actions": [["action": "scroll", "x": 1, "y": 1, "delta": 5000]]])?.contains("delta") == true, "scroll delta range checked")
        check(parseError(["actions": [["action": "press", "element": 1, "mode": "foreground"]]])?.contains("unknown field") == true, "per-step mode rejected")
        check(parseError(["actions": [s1], "mode": "foreground"])?.contains("background mode only") == true, "foreground batch refused")
        check(parseError(["actions": ["nope"]])?.contains("Step 1 must be an object") == true, "non-object step rejected")
        check(parseError([:])?.contains("either action") == true, "neither action nor actions rejected")
        check((try? ActionBatch.parse(["observation": "t", "action": "click", "x": 1, "y": 2])).map { if case .single = $0 { return true } else { return false } } == true, "single form unchanged")
        check((try? ActionBatch.validateTargets([s1, s2], imageWidth: 100, imageHeight: 100, knownElements: [3, 4])) != nil, "known elements pass target validation")
        check((try? ActionBatch.validateTargets([s1, s2], imageWidth: 100, imageHeight: 100, knownElements: [3])) == nil, "unknown element rejected before dispatch")
        check((try? ActionBatch.validateTargets([["action": "click", "x": 100, "y": 5]], imageWidth: 100, imageHeight: 100, knownElements: [])) == nil, "x outside image rejected")
        check((try? ActionBatch.validateTargets([["action": "click", "x": 99, "y": 99]], imageWidth: 100, imageHeight: 100, knownElements: [])) != nil, "x,y on last pixel accepted")

        // 8. Accessibility text insert and AXConfirm/AXCancel.
        check(TextInsert.supportsInsert(role: "AXTextField", subrole: nil) && TextInsert.supportsInsert(role: "AXTextArea", subrole: nil) && TextInsert.supportsInsert(role: "AXComboBox", subrole: nil), "text field/area/combo box support insert")
        check(TextInsert.supportsInsert(role: "AXTextField", subrole: "AXSearchField"), "search field supports insert")
        check(!TextInsert.supportsInsert(role: "AXTextField", subrole: "AXSecureTextField"), "secure field never supports insert")
        check(!TextInsert.supportsInsert(role: "AXButton", subrole: nil) && !TextInsert.supportsInsert(role: nil, subrole: nil), "other roles do not")
        check(TextInsert.evaluate(before: "", after: "hello", typed: "hello") == .landed, "insert into empty field lands")
        check(TextInsert.evaluate(before: "abc", after: "abhelloc", typed: "hello") == .landed, "insert at caret lands")
        check(TextInsert.evaluate(before: "abc", after: "abc", typed: "hello") == .unchanged, "unchanged value is unchanged")
        check(TextInsert.evaluate(before: "abc", after: "abx", typed: "hello") == .partial, "changed without the text is partial")
        check(TextInsert.evaluate(before: "\n", after: "hello", typed: "hello") == .landed, "Chromium newline-as-empty before-value lands")
        check(TextInsert.evaluate(before: "\n", after: "", typed: "hello") == .unchanged, "newline vs empty counts as unchanged")
        check(ComputerKeys.accessibilityAction(for: "Return", modifiers: []) == "AXConfirm" && ComputerKeys.accessibilityAction(for: "enter", modifiers: []) == "AXConfirm", "Return/Enter -> AXConfirm")
        check(ComputerKeys.accessibilityAction(for: "escape", modifiers: []) == "AXCancel" && ComputerKeys.accessibilityAction(for: "esc", modifiers: []) == "AXCancel", "Escape -> AXCancel")
        check(ComputerKeys.accessibilityAction(for: "return", modifiers: ["command"]) == nil && ComputerKeys.accessibilityAction(for: "tab", modifiers: []) == nil, "modifiers or other keys keep key events")
        // AX insert verdicts (set call succeeded).
        typealias Snap = TextInsert.Snapshot
        check(TextInsert.judge(before: Snap(value: "abc", characterCount: 3, selectionLocation: 3), after: Snap(value: "abchello", characterCount: 8, selectionLocation: 8), typed: "hello") == .landed, "judge: value changed with text lands")
        check(TextInsert.judge(before: Snap(value: "\n", characterCount: nil, selectionLocation: nil), after: Snap(value: "hello", characterCount: nil, selectionLocation: nil), typed: "hello") == .landed, "judge: newline-as-empty before-value lands")
        check(TextInsert.judge(before: Snap(value: "abc", characterCount: 3, selectionLocation: 3), after: Snap(value: "abx", characterCount: 3, selectionLocation: 3), typed: "hello") == .partial, "judge: value changed without the text is partial")
        check(TextInsert.judge(before: Snap(value: "abc", characterCount: 3, selectionLocation: 3), after: Snap(value: "abc", characterCount: 8, selectionLocation: 3), typed: "hello") == .partial, "judge: only count changed is partial")
        check(TextInsert.judge(before: Snap(value: "abc", characterCount: 3, selectionLocation: 3), after: Snap(value: "abc", characterCount: 3, selectionLocation: 8), typed: "hello") == .partial, "judge: only selection changed is partial")
        check(TextInsert.judge(before: Snap(value: "abc", characterCount: 3, selectionLocation: 3), after: Snap(value: nil, characterCount: 3, selectionLocation: 3), typed: "hello") == .unverifiable, "judge: value unreadable afterwards is unverifiable")
        check(TextInsert.judge(before: Snap(value: "abc", characterCount: 3, selectionLocation: 3), after: Snap(value: "abc", characterCount: nil, selectionLocation: 3), typed: "hello") == .unverifiable, "judge: count readability flip is unverifiable")
        check(TextInsert.judge(before: Snap(value: "abc", characterCount: 3, selectionLocation: 3), after: Snap(value: "abc", characterCount: 3, selectionLocation: 3), typed: "hello") == .noEffect, "judge: everything unchanged is no effect")
        check(TextInsert.judge(before: Snap(value: "abc", characterCount: nil, selectionLocation: nil), after: Snap(value: "abc", characterCount: nil, selectionLocation: nil), typed: "hello") == .noEffect, "judge: consistently absent count/selection and unchanged value is no effect")
        check(TextInsert.judge(before: Snap(value: "\n", characterCount: 1, selectionLocation: 0), after: Snap(value: "", characterCount: 1, selectionLocation: 0), typed: "hello") == .noEffect, "judge: newline vs empty is no effect")
        // Total geometry conversion.
        check(safeInt(Double.nan) == 0 && safeInt(Double.infinity) == 0 && safeInt(-Double.infinity) == 0, "safeInt: NaN and infinities are 0")
        check(safeInt(1e300) == 1_000_000 && safeInt(-1e300) == -1_000_000, "safeInt: huge values clamp")
        check(safeInt(12.6) == 13 && safeInt(CGFloat(-3.4)) == -3, "safeInt: normal values round")
        check(ComputerPolicy.axInsertPollMs == 40 && ComputerPolicy.axInsertCapMs == 600, "AX insert polls every 40 ms up to 600 ms")

        // 9. Zoom region geometry.
        func regionError(_ v: Any?) -> Bool { do { _ = try ZoomGeometry.parse(v); return false } catch { return true } }
        check((try? ZoomGeometry.parse(["x": 10, "y": 20, "width": 100, "height": 50])) == CGRect(x: 10, y: 20, width: 100, height: 50), "region parses")
        check((try? ZoomGeometry.parse(nil)) == .some(nil), "absent region is nil")
        check(regionError(["x": 1, "y": 1, "width": 15, "height": 40]) && regionError(["x": 1, "y": 1, "width": 40, "height": 15]), "region under 16x16 rejected")
        check(regionError(["x": 1, "y": 1, "width": 40]) && regionError("nope") && regionError(["x": 1.5, "y": 1, "width": 40, "height": 40]), "malformed region rejected")
        let clamped = try? ZoomGeometry.clamp(CGRect(x: -10, y: 700, width: 100, height: 200), modelWidth: 1280, modelHeight: 768)
        check(clamped == CGRect(x: 0, y: 700, width: 90, height: 68), "region is clamped to image edges")
        check((try? ZoomGeometry.clamp(CGRect(x: 1270, y: 10, width: 100, height: 100), modelWidth: 1280, modelHeight: 768)) == nil, "region leaving less than 16 px inside is rejected")
        check((try? ZoomGeometry.clamp(CGRect(x: 2000, y: 10, width: 100, height: 100), modelWidth: 1280, modelHeight: 768)) == nil, "region fully outside is rejected")
        // Retina capture 3000x1800 -> model 1280x768. A 200x100 model region is about 469x234 native (470x235 after rounding out): shown at native resolution (no upscale beyond native).
        let plan = ZoomGeometry.plan(region: CGRect(x: 100, y: 100, width: 200, height: 100), scale: retina)
        check(plan.outWidth == 470 && plan.outHeight == 235 && plan.nativeRect.size == CGSize(width: 470, height: 235), "small region is shown at native resolution")
        check(abs(plan.zoom - 470.0 / 200.0) < 0.01, "zoom is output px per model px (about 2.3x here)")
        let big = ZoomGeometry.plan(region: CGRect(x: 0, y: 0, width: 1280, height: 768), scale: retina)
        check(big.outWidth == 1280 && big.outHeight == 768 && big.nativeRect == CGRect(x: 0, y: 0, width: 3000, height: 1800), "whole-image region downscales to the 1280 cap")
        let noRetina = ZoomGeometry.plan(region: CGRect(x: 10, y: 10, width: 100, height: 50), scale: small)
        check(noRetina.outWidth == 100 && noRetina.outHeight == 50 && noRetina.zoom == 1, "non-downscaled capture is never upscaled")
        check(plan.nativeRect.maxX <= 3000 && plan.nativeRect.maxY <= 1800 && plan.nativeRect.minX >= 0, "crop stays inside the native capture")
        check(ZoomGeometry.intersects(CGRect(x: 90, y: 90, width: 20, height: 20), CGRect(x: 100, y: 100, width: 50, height: 50)), "overlapping row is in the region")
        check(!ZoomGeometry.intersects(CGRect(x: 0, y: 0, width: 100, height: 100), CGRect(x: 100, y: 100, width: 50, height: 50)), "edge-touching row is not in the region")
        check(!ZoomGeometry.intersects(CGRect(x: 400, y: 400, width: 10, height: 10), CGRect(x: 100, y: 100, width: 50, height: 50)), "distant row is not in the region")

        // 10. Foreground overlap check ignores only the display-sized Notification Center host window.
        let display = CGRect(x: 0, y: 0, width: 5120, height: 2160)
        check(ForegroundHitTest.isPassThroughHost(owner: "Notification Center", layer: 23, bounds: display, displays: [display]), "full-display Notification Center host window is pass-through")
        check(!ForegroundHitTest.isPassThroughHost(owner: "Notification Center", layer: -2147483601, bounds: CGRect(x: 52, y: 38, width: 360, height: 180), displays: [display]), "a Notification Center banner still covers")
        check(!ForegroundHitTest.isPassThroughHost(owner: "Notification Center", layer: 0, bounds: display, displays: [display]), "a normal-layer Notification Center window still covers")
        check(!ForegroundHitTest.isPassThroughHost(owner: "SomeApp", layer: 23, bounds: display, displays: [display]), "a full-display window of any other app still covers")
        check(!ForegroundHitTest.isPassThroughHost(owner: "Notification Center", layer: 23, bounds: CGRect(x: 0, y: 0, width: 2000, height: 1000), displays: [display]), "a smaller Notification Center window still covers")

        // 11. Agent cursor wording: plain language, never typed text or plain keys.
        func w(_ a: String, _ n: String? = nil, key: String? = nil, mods: [String] = [], delta: Int? = nil) -> String { PointerWording.label(action: a, name: n, key: key, modifiers: mods, delta: delta) }
        check(w("click", "Send") == "Clicking Send", "wording: click with name")
        check(w("click") == "Clicking" && w("click", "   ") == "Clicking" && w("click", "") == "Clicking", "wording: click without or with blank name")
        check(w("press", "Save") == "Pressing Save" && w("press") == "Pressing", "wording: press")
        check(w("hover", "Settings") == "Pointing at Settings" && w("hover") == "Pointing", "wording: hover")
        check(w("type", "Search") == "Typing in Search" && w("type") == "Typing", "wording: type")
        check(w("set text", "Name") == "Typing in Name" && w("set text") == "Typing", "wording: set text")
        check(w("scroll", delta: 300) == "Scrolling up" && w("scroll", delta: -300) == "Scrolling down", "wording: positive delta scrolls up (toward the top), negative down")
        check(w("scroll", "Inbox", delta: -5) == "Scrolling down" && w("scroll") == "Scrolling" && w("scroll", delta: 0) == "Scrolling", "wording: scroll ignores name; no delta is bare")
        check(w("key", key: "return") == "Pressing Return" && w("key", key: "Escape") == "Pressing Escape" && w("key", key: "backspace") == "Pressing Delete", "wording: named keys")
        check(w("key", key: "s", mods: ["command"]) == "Pressing ⌘S" && w("key", key: "z", mods: ["cmd", "shift"]) == "Pressing ⇧⌘Z", "wording: modifiers use symbols in macOS order")
        check(w("key", key: "left", mods: ["option"]) == "Pressing ⌥←" && w("key", key: "uparrow") == "Pressing ↑", "wording: arrows")
        check(w("key", key: "p") == "Pressing a key" && w("key", key: "7", mods: ["shift"]) == "Pressing a key", "wording: plain character keys are not named (may be private text)")
        let longName = String(repeating: "Quarterly revenue ", count: 8)
        check(w("click", longName).count <= 9 + PointerWording.maxNameLength && w("click", longName).hasSuffix("…"), "wording: long names are cut with an ellipsis")
        check(w("click", "Save\n  as   copy") == "Clicking Save as copy", "wording: whitespace collapsed")

        // 12. Agent cursor placement on a 1000x800 screen with an 80x22 pill.
        let screen = CGRect(x: 0, y: 0, width: 1000, height: 800), pillSize = CGSize(width: 80, height: 22)
        func place(_ x: CGFloat, _ y: CGFloat, _ s: CGRect = screen) -> PointerLayout { PointerPlacement.layout(target: CGPoint(x: x, y: y), screen: s, pill: pillSize) }
        func within(_ l: PointerLayout, _ s: CGRect = screen) -> Bool { s.contains(l.pill) && s.contains(l.bubble) }
        func hidesTarget(_ l: PointerLayout) -> Bool { l.bubble.contains(l.tip) || l.pill.contains(l.tip) }
        let centre = place(500, 400)
        check(!centre.mirrored && !centre.flipped && !centre.pillOnLeft && centre.tip == CGPoint(x: 500, y: 400), "placement centre: beak top-left, bubble below-right, pill right")
        check(centre.bubble.minX > 500 && centre.bubble.minY > 400 - 15 && abs(centre.bubble.midY - 419.09) < 0.1 && abs(centre.pill.midY - centre.bubble.midY) < 0.001, "placement centre: pill centred on bubble")
        check(abs(centre.pill.minX - centre.bubble.maxX - PointerPlacement.pillGap) < 0.001, "placement centre: 6pt gap between bubble and pill")
        check(!hidesTarget(centre) && within(centre), "placement centre: target pixel uncovered, all on screen")
        let nearRight = place(900, 400)
        check(!nearRight.mirrored && nearRight.pillOnLeft && within(nearRight) && !hidesTarget(nearRight), "placement right edge (pill would cross): pill moves left of the bubble")
        let atRight = place(990, 400)
        check(atRight.mirrored && atRight.pillOnLeft && atRight.bubble.maxX < 990 && within(atRight) && !hidesTarget(atRight), "placement right edge (bubble would cross): pin mirrored, pill left")
        let atBottom = place(500, 790)
        check(atBottom.flipped && !atBottom.mirrored && atBottom.bubble.maxY < 790 && within(atBottom) && !hidesTarget(atBottom), "placement bottom edge: flipped, bubble above the target")
        let corner = place(995, 795)
        check(corner.flipped && corner.mirrored && corner.pillOnLeft && within(corner) && !hidesTarget(corner), "placement bottom-right corner: mirrored and flipped")
        let topLeft = place(0, 0), topRight = place(999, 0), bottomLeft = place(0, 799)
        check(!topLeft.mirrored && !topLeft.flipped && within(topLeft), "placement top-left corner: default")
        check(topRight.mirrored && !topRight.flipped && within(topRight), "placement top-right corner: mirrored")
        check(!bottomLeft.mirrored && bottomLeft.flipped && within(bottomLeft), "placement bottom-left corner: flipped")
        for l in [centre, nearRight, atRight, atBottom, corner, topLeft, topRight, bottomLeft] { check(!l.pill.intersects(l.bubble), "placement: pill never overlaps the bubble") }
        let second = CGRect(x: 1000, y: -300, width: 1000, height: 800)
        let onSecond = place(1990, 100, second)
        check(onSecond.mirrored && second.contains(onSecond.pill) && second.contains(onSecond.bubble) && onSecond.tip == CGPoint(x: 1990, y: 100), "placement on a second display (offset frame): mirrored at its own right edge, tip unchanged")
        check(place(1500, 100, second) == PointerPlacement.layout(target: CGPoint(x: 1500, y: 100), screen: second, pill: pillSize) && !place(1500, 100, second).mirrored, "placement on a second display: centre is default")
        let tiny = CGRect(x: 0, y: 0, width: 120, height: 100)
        check(tiny.contains(place(60, 50, tiny).pill), "placement on a tiny screen: pill still fully on screen")

        // Retired browser hard block.
        for id in ["company.thebrowser.Browser", "COMPANY.THEBROWSER.BROWSER"] {
            let r = retiredBrowserRefusal(bundleID: id)
            check(r != nil && r!.contains("retired_browser_blocked") && r!.contains("ardia"), "retired browser refused: \(id)")
        }
        check(retiredBrowserRefusal(bundleID: "com.ardia.browser") == nil, "Ardia not refused")
        check(retiredBrowserRefusal(bundleID: "com.apple.Safari") == nil, "Safari not refused")

        print(failures == 0 ? "ALL PASSED" : "\(failures) FAILED")
        exit(failures == 0 ? 0 : 1)
    }
}
