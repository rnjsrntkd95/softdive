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

final class AXSensor {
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

    private func focusedWindowIdentifier(for pid: pid_t) -> String? {
        guard isAccessibilityTrusted(prompt: false) else {
            return nil
        }
        let appEl = AXUIElementCreateApplication(pid)
        var focusedWindowRef: CFTypeRef?
        let err = AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focusedWindowRef)
        guard err == .success, let windowObj = focusedWindowRef else {
            return nil
        }
        let windowEl = windowObj as! AXUIElement
        let title = copyStringAttribute(windowEl, attribute: kAXTitleAttribute as CFString) ?? ""
        return "\(pid):\(title)"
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
