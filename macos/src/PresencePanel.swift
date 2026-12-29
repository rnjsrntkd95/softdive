import AppKit
import Foundation
import WebKit

private final class FloatingGlassPanel: NSPanel {
    var allowKeyFocus = false
    override var canBecomeKey: Bool { return allowKeyFocus }
    override var canBecomeMain: Bool { return false }
}

private final class FirstMouseWebView: WKWebView {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool {
        return true
    }
}

final class PresencePanel: NSObject, WKScriptMessageHandler, WKNavigationDelegate {
    private let panelWidth: CGFloat = 500
    private let panelHeight: CGFloat = 340

    private var panel: FloatingGlassPanel!
    private var webView: WKWebView!
    private var isLoaded = false
    private var pendingPayloadJson: String?
    private var hideWorkItem: DispatchWorkItem?
    private var currentMode: String = "idle"
    private var currentOutcome: String = "none"
    private var interactiveRect: NSRect = .zero
    private var isPointerInsideInteractive: Bool = false
    private var globalMouseMonitor: Any?
    private var localMouseMonitor: Any?

    var onApprovalResponse: ((Bool) -> Void)?
    var onOpenSettings: (() -> Void)?
    var onDismissResult: (() -> Void)?

    override init() {
        super.init()
        setupPanel()
    }

    deinit {
        stopHoverMonitor()
    }

    private func isInteractiveMode(_ mode: String, outcome: String) -> Bool {
        if mode == "approval" || mode == "notice" {
            return true
        }
        return mode == "result" && outcome != "aborted"
    }

    private func startHoverMonitor() {
        if globalMouseMonitor == nil {
            globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged, .rightMouseDragged]) { [weak self] _ in
                self?.updatePointerInteractivity()
            }
        }
        if localMouseMonitor == nil {
            localMouseMonitor = NSEvent.addLocalMonitorForEvents(matching: [.mouseMoved, .leftMouseDragged, .rightMouseDragged]) { [weak self] event in
                self?.updatePointerInteractivity()
                return event
            }
        }
    }

    private func stopHoverMonitor() {
        if let monitor = globalMouseMonitor {
            NSEvent.removeMonitor(monitor)
            globalMouseMonitor = nil
        }
        if let monitor = localMouseMonitor {
            NSEvent.removeMonitor(monitor)
            localMouseMonitor = nil
        }
    }

    private func notifyPointerInside(_ inside: Bool) {
        guard isLoaded else { return }
        let flag = inside ? "true" : "false"
        webView.evaluateJavaScript("window.SoftdivePresence && window.SoftdivePresence.setPointerInside(\(flag));", completionHandler: nil)
    }

    private func updatePointerInteractivity() {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in
                self?.updatePointerInteractivity()
            }
            return
        }
        guard isInteractiveMode(currentMode, outcome: currentOutcome) else {
            panel.ignoresMouseEvents = true
            interactiveRect = .zero
            if isPointerInsideInteractive {
                isPointerInsideInteractive = false
                notifyPointerInside(false)
            }
            return
        }
        let mouse = NSEvent.mouseLocation
        let localPt = NSPoint(x: mouse.x - panel.frame.minX, y: mouse.y - panel.frame.minY)
        let hitInside: Bool
        let exactInside: Bool
        if !interactiveRect.isEmpty {
            hitInside = interactiveRect.insetBy(dx: -6, dy: -6).contains(localPt)
            exactInside = interactiveRect.contains(localPt)
        } else if currentMode == "result" {
            hitInside = false
            exactInside = false
        } else {
            let fallbackRect = NSRect(x: 20, y: 100, width: panelWidth - 40, height: panelHeight - 100)
            hitInside = fallbackRect.contains(localPt)
            exactInside = false
        }
        panel.ignoresMouseEvents = !hitInside
        if exactInside != isPointerInsideInteractive {
            isPointerInsideInteractive = exactInside
            notifyPointerInside(exactInside)
        }
    }

    private func setupPanel() {
        let initialRect = computePanelFrame()
        let p = FloatingGlassPanel(
            contentRect: initialRect,
            styleMask: [.borderless, .nonactivatingPanel],
            backing: .buffered,
            defer: false
        )
        p.isOpaque = false
        p.backgroundColor = .clear
        p.hasShadow = false
        p.hidesOnDeactivate = false
        p.ignoresMouseEvents = true
        p.level = .statusBar
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary, .ignoresCycle]
        p.isReleasedWhenClosed = false

        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "softdiveUI")

        let wv = FirstMouseWebView(frame: NSRect(x: 0, y: 0, width: panelWidth, height: panelHeight), configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.navigationDelegate = self
        wv.setValue(false, forKey: "drawsBackground")

        p.contentView = wv

        self.panel = p
        self.webView = wv

        loadPresenceHTML()
    }

    private func computePanelFrame() -> NSRect {
        let mouse = NSEvent.mouseLocation
        let screen = NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) })
            ?? NSScreen.main
            ?? NSScreen.screens.first
        guard let targetScreen = screen else {
            return NSRect(x: 510, y: 740, width: panelWidth, height: panelHeight)
        }
        let x = targetScreen.frame.midX - panelWidth / 2
        let y = targetScreen.visibleFrame.maxY - panelHeight
        return NSRect(x: x, y: y, width: panelWidth, height: panelHeight)
    }

    private func resolvePresenceURL() -> URL? {
        let fm = FileManager.default
        // Dev repo path first so HTML/CSS/JS tweaks need ZERO Swift rebuilds / TCC resets
        let devURL = Bundle.main.bundleURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("ui/presence.html")
        if fm.fileExists(atPath: devURL.path) {
            return devURL
        }
        if let resURL = Bundle.main.resourceURL?.appendingPathComponent("ui/presence.html"),
           fm.fileExists(atPath: resURL.path) {
            return resURL
        }
        return nil
    }

    private func loadPresenceHTML() {
        guard let url = resolvePresenceURL() else { return }
        webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
    }

    func updateScreenPosition() {
        DispatchQueue.main.async {
            self.panel.setFrame(self.computePanelFrame(), display: true)
        }
    }

    func update(
        mode: String,
        level: Float,
        isListening: Bool = false,
        approvalTitle: String = "",
        approvalReason: String = "",
        outcome: String = "none",
        noticeText: String = "",
        noticeActionLabel: String = "",
        isRunning: Bool = false,
        captionText: String = "",
        captionTone: String = "default",
        language: String = "en"
    ) {
        let payload: [String: Any] = [
            "mode": mode,
            "level": Double(max(0.0, min(1.0, level))),
            "isListening": isListening,
            "approvalTitle": approvalTitle,
            "approvalReason": approvalReason,
            "outcome": outcome,
            "noticeText": noticeText,
            "noticeActionLabel": noticeActionLabel,
            "isRunning": isRunning,
            "captionText": captionText,
            "captionTone": captionTone,
            "language": language
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
              let json = String(data: data, encoding: .utf8) else {
            return
        }

        DispatchQueue.main.async {
            self.hideWorkItem?.cancel()
            self.hideWorkItem = nil
            let wasIdle = (self.currentMode == "idle")
            self.currentMode = mode
            self.currentOutcome = outcome

            if mode != "idle" && wasIdle {
                self.panel.setFrame(self.computePanelFrame(), display: false)
            }

            if self.isInteractiveMode(mode, outcome: outcome) {
                self.panel.allowKeyFocus = false
                self.panel.orderFrontRegardless()
                self.startHoverMonitor()
                self.updatePointerInteractivity()
            } else if mode == "idle" {
                self.stopHoverMonitor()
                self.interactiveRect = .zero
                if self.isPointerInsideInteractive {
                    self.isPointerInsideInteractive = false
                    self.notifyPointerInside(false)
                }
                self.panel.ignoresMouseEvents = true
                self.panel.allowKeyFocus = false
                let hideDelay = (outcome == "completed") ? 0.28 : 0.12
                let work = DispatchWorkItem { [weak self] in
                    guard let self = self, self.currentMode == "idle" else { return }
                    self.panel.orderOut(nil)
                }
                self.hideWorkItem = work
                DispatchQueue.main.asyncAfter(deadline: .now() + hideDelay, execute: work)
            } else {
                self.stopHoverMonitor()
                self.interactiveRect = .zero
                if self.isPointerInsideInteractive {
                    self.isPointerInsideInteractive = false
                    self.notifyPointerInside(false)
                }
                self.panel.ignoresMouseEvents = true
                self.panel.allowKeyFocus = false
                self.panel.orderFrontRegardless()
            }

            if self.isLoaded {
                self.pushJson(json)
            } else {
                self.pendingPayloadJson = json
            }
        }
    }

    private func pushJson(_ json: String) {
        let js = "window.SoftdivePresence && window.SoftdivePresence.update(\(json));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoaded = true
        if let json = pendingPayloadJson {
            pendingPayloadJson = nil
            pushJson(json)
        }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "softdiveUI",
              let body = message.body as? [String: Any],
              let type = body["type"] as? String else {
            return
        }
        if type == "approval", let approved = body["approved"] as? Bool {
            DispatchQueue.main.async { [weak self] in
                self?.onApprovalResponse?(approved)
            }
        } else if type == "open_settings" {
            DispatchQueue.main.async { [weak self] in
                self?.onOpenSettings?()
            }
        } else if type == "dismiss_result" {
            DispatchQueue.main.async { [weak self] in
                self?.onDismissResult?()
            }
        } else if type == "interactive_rect" {
            let x = (body["x"] as? NSNumber)?.doubleValue ?? 0
            let y = (body["y"] as? NSNumber)?.doubleValue ?? 0
            let width = (body["width"] as? NSNumber)?.doubleValue ?? 0
            let height = (body["height"] as? NSNumber)?.doubleValue ?? 0
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                if width <= 0 || height <= 0 {
                    self.interactiveRect = .zero
                } else {
                    let flippedY = self.panelHeight - CGFloat(y + height)
                    self.interactiveRect = NSRect(
                        x: CGFloat(x),
                        y: flippedY,
                        width: CGFloat(width),
                        height: CGFloat(height)
                    )
                }
                self.updatePointerInteractivity()
            }
        }
    }
}
