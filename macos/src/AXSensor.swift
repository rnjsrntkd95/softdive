import AppKit
import ApplicationServices
import CoreGraphics

struct ActiveWindowInfo {
    let appName: String
    let windowId: String
}

struct AXInspectResult {
    let role: String
    let title: String
    let label: String
    let windowId: String
    let available: Bool
}

struct AXTreeSnapshotResult {
    let appName: String
    let windowTitle: String
    let windowId: String
    let elements: [AXTreeElementPayload]
    let truncated: Bool
    let available: Bool
}

final class AXSensor {
    private let axQueue = DispatchQueue(label: "com.smallstudio.softdive.ax", qos: .userInitiated)

    func isAccessibilityTrusted(prompt: Bool = false) -> Bool {
        if prompt {
            let options = [kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: true] as CFDictionary
            return AXIsProcessTrustedWithOptions(options)
        }
        return AXIsProcessTrusted()
    }

    func activeWindowInfo() -> ActiveWindowInfo {
        guard let app = NSWorkspace.shared.frontmostApplication else {
            return ActiveWindowInfo(appName: "Unknown", windowId: "")
        }
        let appName = app.localizedName ?? app.bundleIdentifier ?? "Unknown"
        let pid = app.processIdentifier
        let winId = focusedWindowIdentifier(for: pid) ?? "\(pid)"
        return ActiveWindowInfo(appName: appName, windowId: winId)
    }

    func inspectElement(atX x: Double, y: Double) -> AXInspectResult {
        guard isAccessibilityTrusted(prompt: false) else {
            return AXInspectResult(role: "", title: "", label: "", windowId: "", available: false)
        }

        let systemWide = AXUIElementCreateSystemWide()
        var element: AXUIElement?
        let err = AXUIElementCopyElementAtPosition(systemWide, Float(x), Float(y), &element)
        guard err == .success, let el = element else {
            return AXInspectResult(role: "", title: "", label: "", windowId: "", available: false)
        }

        let role = copyStringAttribute(el, attribute: kAXRoleAttribute as CFString) ?? ""
        let title = copyStringAttribute(el, attribute: kAXTitleAttribute as CFString) ?? ""
        let desc = copyStringAttribute(el, attribute: kAXDescriptionAttribute as CFString) ?? ""

        var pid: pid_t = 0
        AXUIElementGetPid(el, &pid)
        let winId = pid > 0 ? (focusedWindowIdentifier(for: pid) ?? "\(pid)") : ""

        return AXInspectResult(
            role: role,
            title: title,
            label: desc,
            windowId: winId,
            available: true
        )
    }

    func captureTreeSnapshot(maxElements: Int = 90, completion: @escaping (AXTreeSnapshotResult) -> Void) {
        axQueue.async {
            guard self.isAccessibilityTrusted(prompt: false),
                  let app = NSWorkspace.shared.frontmostApplication else {
                completion(AXTreeSnapshotResult(appName: "", windowTitle: "", windowId: "", elements: [], truncated: false, available: false))
                return
            }

            let appName = app.localizedName ?? app.bundleIdentifier ?? "Unknown"
            guard maxElements > 0 else {
                completion(AXTreeSnapshotResult(appName: appName, windowTitle: "", windowId: "", elements: [], truncated: false, available: true))
                return
            }
            let pid = app.processIdentifier
            let appEl = AXUIElementCreateApplication(pid)

            self.enableWebContentAccessibility(appEl, bundleId: app.bundleIdentifier ?? "")

            var rootEl: AXUIElement = appEl
            if let focused = self.copyElementAttribute(appEl, attribute: kAXFocusedWindowAttribute as CFString) {
                rootEl = focused
            } else if let mainWin = self.copyElementAttribute(appEl, attribute: kAXMainWindowAttribute as CFString) {
                rootEl = mainWin
            }

            let windowTitle = self.copyStringAttribute(rootEl, attribute: kAXTitleAttribute as CFString) ?? ""
            let windowId = "\(pid):\(windowTitle)"
            let winRect = self.copyFrame(rootEl)

            let cap = min(300, maxElements)
            let maxVisited = 4_000
            let maxDepth = 60
            let deadline = CFAbsoluteTimeGetCurrent() + 0.4

            var queue: [(el: AXUIElement, depth: Int)] = [(rootEl, 0)]
            var qHead = 0
            var visited = 0
            var seenKeys = Set<String>()
            var results: [AXTreeElementPayload] = []

            while qHead < queue.count && visited < maxVisited && results.count < cap {
                if CFAbsoluteTimeGetCurrent() >= deadline {
                    break
                }
                let node = queue[qHead]
                qHead += 1
                visited += 1

                let rawRole = self.copyStringAttribute(node.el, attribute: kAXRoleAttribute as CFString) ?? ""
                let subrole = self.copyStringAttribute(node.el, attribute: kAXSubroleAttribute as CFString) ?? ""
                if let mappedRole = AXSensor.mapInteractiveRole(rawRole: rawRole, subrole: subrole) {
                    if let frame = self.copyFrame(node.el), frame.width >= 4.0, frame.height >= 4.0 {
                        let cx = frame.origin.x + frame.width / 2.0
                        let cy = frame.origin.y + frame.height / 2.0
                        let insideWindow: Bool
                        if let wr = winRect, wr.width > 0.0, wr.height > 0.0 {
                            insideWindow = wr.contains(CGPoint(x: cx, y: cy))
                        } else {
                            insideWindow = true
                        }
                        if insideWindow {
                            let isSecure = (mappedRole == "secure_textfield")
                            let label = self.extractLabel(node.el, mappedRole: mappedRole, isSecure: isSecure)
                            let isInputRole = (mappedRole == "textfield" || mappedRole == "secure_textfield" || mappedRole == "textarea" || mappedRole == "select")
                            if !label.isEmpty || isInputRole {
                                let dedupKey = "\(mappedRole)|\(label)|\(Int(round(cx / 6.0)))|\(Int(round(cy / 6.0)))"
                                if !seenKeys.contains(dedupKey) {
                                    seenKeys.insert(dedupKey)
                                    var valStr: String? = nil
                                    if mappedRole == "checkbox" || mappedRole == "radio" {
                                        valStr = self.copyBoolAttribute(node.el, attribute: kAXValueAttribute as CFString).map { $0 ? "on" : "off" }
                                    } else if !isSecure && isInputRole {
                                        if let rawVal = self.copyStringAttribute(node.el, attribute: kAXValueAttribute as CFString), !rawVal.isEmpty {
                                            valStr = AXSensor.truncate(rawVal, maxLen: 60)
                                        }
                                    }
                                    let enabled = self.copyBoolAttribute(node.el, attribute: kAXEnabledAttribute as CFString)
                                    let point = mappedRole == "link" ? self.linkClickPoint(node.el, frame: frame) : CGPoint(x: cx, y: cy)
                                    let ref = "@a\(results.count + 1)"
                                    results.append(AXTreeElementPayload(
                                        ref: ref,
                                        role: mappedRole,
                                        title: label,
                                        value: valStr,
                                        x: Double(round(point.x)),
                                        y: Double(round(point.y)),
                                        left: Double(round(frame.minX)),
                                        top: Double(round(frame.minY)),
                                        width: Double(round(frame.width)),
                                        height: Double(round(frame.height)),
                                        enabled: enabled
                                    ))
                                }
                            }
                        }
                    }
                }

                if node.depth < maxDepth {
                    if let children = self.copyChildren(node.el) {
                        for child in children {
                            if queue.count >= maxVisited * 2 {
                                break
                            }
                            queue.append((child, node.depth + 1))
                        }
                    }
                }
            }

            completion(AXTreeSnapshotResult(
                appName: appName,
                windowTitle: windowTitle,
                windowId: windowId,
                elements: results,
                truncated: qHead < queue.count,
                available: true
            ))
        }
    }

    // AXEnhancedUserInterface also changes window animation in native apps, so only browsers get it.
    private func enableWebContentAccessibility(_ appEl: AXUIElement, bundleId: String) {
        if AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success {
            return
        }
        let browserPrefixes = [
            "com.google.Chrome", "com.apple.Safari", "com.brave.Browser", "company.thebrowser",
            "com.microsoft.edgemac", "org.mozilla.firefox", "com.naver.Whale", "com.vivaldi.Vivaldi",
        ]
        if browserPrefixes.contains(where: { bundleId.hasPrefix($0) }) {
            AXUIElementSetAttributeValue(appEl, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
        }
    }

    func focusedWindowFrame() -> CGRect? {
        guard isAccessibilityTrusted(prompt: false),
              let app = NSWorkspace.shared.frontmostApplication,
              app.bundleIdentifier != Bundle.main.bundleIdentifier else {
            return nil
        }
        return focusedWindowFrame(of: app)
    }

    func focusedWindowFrame(of app: NSRunningApplication) -> CGRect? {
        let appEl = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(appEl, 0.5)
        guard let window = copyElementAttribute(appEl, attribute: kAXFocusedWindowAttribute as CFString)
            ?? copyElementAttribute(appEl, attribute: kAXMainWindowAttribute as CFString) else {
            return nil
        }
        return copyFrame(window)
    }

    // A link wrapping an icon, a URL, and a title has gaps between them that ignore clicks, often right at its center.
    private func linkClickPoint(_ link: AXUIElement, frame: CGRect) -> CGPoint {
        var queue = copyChildren(link) ?? []
        var head = 0
        var largest: CGRect?
        while head < queue.count && head < 24 {
            let el = queue[head]
            head += 1
            let children = copyChildren(el) ?? []
            queue.append(contentsOf: children)
            guard children.isEmpty, let leaf = copyFrame(el), frame.intersects(leaf) else { continue }
            if leaf.width * leaf.height > (largest.map { $0.width * $0.height } ?? 0) { largest = leaf }
        }
        let target = largest ?? frame
        return CGPoint(x: target.midX, y: target.midY)
    }

    private static func mapInteractiveRole(rawRole: String, subrole: String) -> String? {
        switch rawRole {
        case "AXButton", "AXDisclosureTriangle":
            return "button"
        case "AXLink":
            return "link"
        case "AXTextField", "AXSearchField":
            return subrole == "AXSecureTextField" ? "secure_textfield" : "textfield"
        case "AXTextArea":
            return "textarea"
        case "AXComboBox", "AXPopUpButton":
            return "select"
        case "AXCheckBox", "AXSwitch":
            return "checkbox"
        case "AXRadioButton":
            return "radio"
        case "AXTabButton", "AXTab":
            return "tab"
        case "AXMenuItem", "AXMenuButton":
            return "menuitem"
        case "AXSlider", "AXIncrementor":
            return "slider"
        default:
            return nil
        }
    }

    private static func truncate(_ raw: String, maxLen: Int) -> String {
        let collapsed = raw
            .replacingOccurrences(of: "\n", with: " ")
            .replacingOccurrences(of: "\r", with: " ")
            .trimmingCharacters(in: .whitespacesAndNewlines)
        if collapsed.count <= maxLen {
            return collapsed
        }
        return String(collapsed.prefix(maxLen))
    }

    private func extractLabel(_ el: AXUIElement, mappedRole: String, isSecure: Bool) -> String {
        if let t = copyStringAttribute(el, attribute: kAXTitleAttribute as CFString) {
            let s = AXSensor.truncate(t, maxLen: 80)
            if !s.isEmpty { return s }
        }
        if let d = copyStringAttribute(el, attribute: kAXDescriptionAttribute as CFString) {
            let s = AXSensor.truncate(d, maxLen: 80)
            if !s.isEmpty { return s }
        }
        if let p = copyStringAttribute(el, attribute: "AXPlaceholderValue" as CFString) {
            let s = AXSensor.truncate(p, maxLen: 80)
            if !s.isEmpty { return s }
        }
        if let h = copyStringAttribute(el, attribute: kAXHelpAttribute as CFString) {
            let s = AXSensor.truncate(h, maxLen: 80)
            if !s.isEmpty { return s }
        }
        if !isSecure && (mappedRole == "button" || mappedRole == "link" || mappedRole == "tab" || mappedRole == "menuitem") {
            if let v = copyStringAttribute(el, attribute: kAXValueAttribute as CFString) {
                let s = AXSensor.truncate(v, maxLen: 80)
                if !s.isEmpty { return s }
            }
        }
        return ""
    }

    private func focusedWindowIdentifier(for pid: pid_t) -> String? {
        guard isAccessibilityTrusted(prompt: false) else {
            return nil
        }
        let appEl = AXUIElementCreateApplication(pid)
        guard let windowEl = copyElementAttribute(appEl, attribute: kAXFocusedWindowAttribute as CFString) else {
            return nil
        }
        let title = copyStringAttribute(windowEl, attribute: kAXTitleAttribute as CFString) ?? ""
        return "\(pid):\(title)"
    }

    private func copyElementAttribute(_ element: AXUIElement, attribute: CFString) -> AXUIElement? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute, &value)
        guard err == .success, let val = value, CFGetTypeID(val) == AXUIElementGetTypeID() else {
            return nil
        }
        return (val as! AXUIElement)
    }

    private func copyChildren(_ element: AXUIElement) -> [AXUIElement]? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, kAXChildrenAttribute as CFString, &value)
        guard err == .success, let arr = value as? [AXUIElement] else {
            return nil
        }
        return arr
    }

    private func copyFrame(_ element: AXUIElement) -> CGRect? {
        var posRef: CFTypeRef?
        var sizeRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(element, kAXPositionAttribute as CFString, &posRef) == .success,
              let pVal = posRef, CFGetTypeID(pVal) == AXValueGetTypeID(),
              AXUIElementCopyAttributeValue(element, kAXSizeAttribute as CFString, &sizeRef) == .success,
              let sVal = sizeRef, CFGetTypeID(sVal) == AXValueGetTypeID() else {
            return nil
        }
        var pt = CGPoint.zero
        var sz = CGSize.zero
        guard AXValueGetValue(pVal as! AXValue, .cgPoint, &pt),
              AXValueGetValue(sVal as! AXValue, .cgSize, &sz) else {
            return nil
        }
        return CGRect(origin: pt, size: sz)
    }

    private func copyBoolAttribute(_ element: AXUIElement, attribute: CFString) -> Bool? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute, &value)
        guard err == .success, let val = value else {
            return nil
        }
        if let num = val as? NSNumber {
            return num.boolValue
        }
        return nil
    }

    private func copyStringAttribute(_ element: AXUIElement, attribute: CFString) -> String? {
        var value: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(element, attribute, &value)
        guard err == .success, let val = value else {
            return nil
        }
        if let str = val as? String {
            return str
        }
        return nil
    }
}
