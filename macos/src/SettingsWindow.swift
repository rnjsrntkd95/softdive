import AppKit
import Foundation
import WebKit

private final class WindowDragStripView: NSView {
    override var mouseDownCanMoveWindow: Bool { return true }

    override func hitTest(_ point: NSPoint) -> NSView? {
        let local = convert(point, from: superview)
        guard bounds.contains(local) else { return nil }
        // Keep top-left window traffic lights clickable.
        if local.x < 76 && local.y > bounds.height - 24 {
            return nil
        }
        return self
    }

    override func mouseDown(with event: NSEvent) {
        window?.performDrag(with: event)
    }
}

final class SettingsWindow: NSObject, WKScriptMessageHandler, WKNavigationDelegate, NSWindowDelegate {
    private var window: NSWindow!
    private var webView: WKWebView!
    private var isLoaded = false
    private var pendingJson: String?
    private var pendingTab: String?
    private var refreshTimer: Timer?

    var onSaveApiKey: ((String) -> Void)?
    var onClearApiKey: (() -> Void)?
    var onSaveLiveKey: ((String) -> Void)?
    var onClearLiveKey: (() -> Void)?
    var onSaveBudget: ((Double, Double) -> Void)?
    var onToggleSetting: ((String, Bool) -> Void)?
    var onSetLanguage: ((String) -> Void)?
    var onUpdateWakeWord: ((Bool?, String?, String?, String?) -> Void)?
    var onStartWakeEnrollment: (() -> Void)?
    var onCancelWakeEnrollment: (() -> Void)?
    var onClearWakeEnrollment: (() -> Void)?
    var onStartShortcutRecord: ((String) -> Void)?
    var onCancelShortcutRecord: (() -> Void)?
    var onResetShortcut: ((String) -> Void)?
    var onWindowClosed: (() -> Void)?
    var onWindowResignedKey: (() -> Void)?
    var onDismissOnboarding: (() -> Void)?
    var onOpenPermission: ((String) -> Void)?
    var onWindowShown: (() -> Void)?
    var onPermissionsRefresh: (() -> Void)?
    var onRelaunchApp: (() -> Void)?
    var onOpenExternalURL: ((String) -> Void)?
    var onCheckUpdates: (() -> Void)?
    var onInstallUpdate: (() -> Void)?
    var authTokenProvider: (() -> String)?

    private static let allowedCorePaths: Set<String> = [
        "/health",
        "/settings",
        "/memory",
        "/providers",
        "/providers?refresh=1",
        "/providers/select",
        "/providers/add",
        "/providers/remove",
        "/providers/login",
        "/providers/logout"
    ]

    override init() {
        super.init()
        buildWindow()
    }

    private func buildWindow() {
        let width: CGFloat = 460
        let height: CGFloat = 580
        let win = NSWindow(
            contentRect: NSRect(x: 0, y: 0, width: width, height: height),
            styleMask: [.titled, .closable, .resizable, .fullSizeContentView],
            backing: .buffered,
            defer: false
        )
        win.minSize = NSSize(width: 460, height: 480)
        win.maxSize = NSSize(width: 460, height: 860)
        win.title = "Softdive 설정"
        win.titleVisibility = .hidden
        win.titlebarAppearsTransparent = true
        win.isMovableByWindowBackground = true
        win.isReleasedWhenClosed = false
        win.hidesOnDeactivate = false
        win.level = .normal
        win.collectionBehavior = [.moveToActiveSpace, .fullScreenAuxiliary]
        win.delegate = self
        win.center()

        let fx = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: width, height: height))
        fx.material = .underWindowBackground
        fx.blendingMode = .behindWindow
        fx.state = .active
        fx.autoresizingMask = [.width, .height]

        let config = WKWebViewConfiguration()
        config.userContentController.add(self, name: "softdiveSettings")

        let wv = WKWebView(frame: NSRect(x: 0, y: 0, width: width, height: height), configuration: config)
        wv.autoresizingMask = [.width, .height]
        wv.navigationDelegate = self
        wv.setValue(false, forKey: "drawsBackground")

        fx.addSubview(wv)
        let dragStrip = WindowDragStripView(frame: NSRect(x: 0, y: height - 54, width: width, height: 54))
        dragStrip.autoresizingMask = [.width, .minYMargin]
        fx.addSubview(dragStrip)
        win.contentView = fx

        self.window = win
        self.webView = wv

        loadHTML()
    }

    private func resolveSettingsURL() -> URL? {
        let fm = FileManager.default
        let devURL = Bundle.main.bundleURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("ui/settings.html")
        if fm.fileExists(atPath: devURL.path) {
            return devURL
        }
        if let resURL = Bundle.main.resourceURL?.appendingPathComponent("ui/settings.html"),
           fm.fileExists(atPath: resURL.path) {
            return resURL
        }
        return nil
    }

    private func loadHTML() {
        guard let url = resolveSettingsURL() else { return }
        webView.loadFileURL(url, allowingReadAccessTo: url.deletingLastPathComponent())
    }

    private func activeScreen() -> NSScreen? {
        let mouse = NSEvent.mouseLocation
        return NSScreen.screens.first(where: { NSMouseInRect(mouse, $0.frame, false) })
            ?? NSScreen.main
            ?? NSScreen.screens.first
    }

    func show() {
        DispatchQueue.main.async {
            if let screen = self.activeScreen() {
                let vf = screen.visibleFrame
                let size = self.window.frame.size
                let origin = NSPoint(
                    x: vf.midX - size.width / 2,
                    y: vf.midY - size.height / 2
                )
                self.window.setFrameOrigin(origin)
            } else {
                self.window.center()
            }
            NSRunningApplication.current.activate(options: [.activateIgnoringOtherApps])
            NSApp.activate(ignoringOtherApps: true)
            self.window.orderFrontRegardless()
            self.window.makeKeyAndOrderFront(nil)
            self.onWindowShown?()
            self.startRefreshTimer()
        }
    }

    private func startRefreshTimer() {
        stopRefreshTimer()
        let timer = Timer.scheduledTimer(withTimeInterval: 1.0, repeats: true) { [weak self] _ in
            guard let self = self, self.window.isVisible else { return }
            self.onPermissionsRefresh?()
        }
        refreshTimer = timer
    }

    private func stopRefreshTimer() {
        refreshTimer?.invalidate()
        refreshTimer = nil
    }

    // MARK: - NSWindowDelegate

    func windowDidBecomeKey(_ notification: Notification) {
        onPermissionsRefresh?()
    }

    func windowWillClose(_ notification: Notification) {
        stopRefreshTimer()
        onWindowClosed?()
    }

    func windowDidResignKey(_ notification: Notification) {
        onWindowResignedKey?()
    }

    var isVisible: Bool {
        return window.isVisible
    }

    func render(state: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: state, options: []),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        DispatchQueue.main.async {
            if self.isLoaded {
                self.pushJson(json)
            } else {
                self.pendingJson = json
            }
        }
    }

    func renderPermissions(state: [String: Any]) {
        guard let data = try? JSONSerialization.data(withJSONObject: state, options: []),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        DispatchQueue.main.async {
            guard self.isLoaded else { return }
            let js = "window.SoftdiveSettings && window.SoftdiveSettings.renderPermissions && window.SoftdiveSettings.renderPermissions(\(json));"
            self.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    private func pushJson(_ json: String) {
        let js = "window.SoftdiveSettings && window.SoftdiveSettings.render(\(json));"
        webView.evaluateJavaScript(js, completionHandler: nil)
    }

    func setWindowTitle(_ title: String) {
        DispatchQueue.main.async {
            self.window.title = title
        }
    }

    func selectTab(_ tab: String) {
        DispatchQueue.main.async {
            let safeTab: String
            if tab == "models" {
                safeTab = "models"
            } else if tab == "input" || tab == "shortcuts" {
                safeTab = "input"
            } else {
                safeTab = "general"
            }
            guard self.isLoaded else {
                self.pendingTab = safeTab
                return
            }
            let js = "window.SoftdiveSettings && window.SoftdiveSettings.switchTab && window.SoftdiveSettings.switchTab('\(safeTab)');"
            self.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }

    // MARK: - WKNavigationDelegate

    func webView(_ webView: WKWebView, didFinish navigation: WKNavigation!) {
        isLoaded = true
        if let json = pendingJson {
            pendingJson = nil
            pushJson(json)
        }
        if let tab = pendingTab {
            pendingTab = nil
            selectTab(tab)
        }
    }

    // MARK: - WKScriptMessageHandler

    func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
        guard message.name == "softdiveSettings",
              let body = message.body as? [String: Any],
              let type = body["type"] as? String else {
            return
        }

        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            switch type {
            case "save_api_key":
                if let val = body["value"] as? String {
                    self.onSaveApiKey?(val)
                }
            case "clear_api_key":
                self.onClearApiKey?()
            case "save_live_key":
                if let val = body["value"] as? String {
                    self.onSaveLiveKey?(val)
                }
            case "clear_live_key":
                self.onClearLiveKey?()
            case "save_budget":
                let warn = body["warnUsd"] as? Double ?? 30
                let limit = body["limitUsd"] as? Double ?? 35
                self.onSaveBudget?(warn, limit)
            case "toggle":
                if let key = body["key"] as? String, let val = body["value"] as? Bool {
                    self.onToggleSetting?(key, val)
                }
            case "set_language":
                if let val = body["value"] as? String {
                    self.onSetLanguage?(val)
                }
            case "wake_word_update":
                let enabled = body["enabled"] as? Bool
                let keyword = body["keyword"] as? String
                let language = body["language"] as? String
                let sensitivity = body["sensitivity"] as? String
                self.onUpdateWakeWord?(enabled, keyword, language, sensitivity)
            case "wake_word_enroll_start":
                self.onStartWakeEnrollment?()
            case "wake_word_enroll_cancel":
                self.onCancelWakeEnrollment?()
            case "wake_word_enroll_clear":
                self.onClearWakeEnrollment?()
            case "shortcut_record_start":
                if let target = body["target"] as? String {
                    self.onStartShortcutRecord?(target)
                }
            case "shortcut_record_cancel":
                self.onCancelShortcutRecord?()
            case "shortcut_reset":
                if let target = body["target"] as? String {
                    self.onResetShortcut?(target)
                }
            case "permission":
                if let target = body["target"] as? String {
                    self.onOpenPermission?(target)
                }
            case "dismiss_onboarding":
                self.onDismissOnboarding?()
            case "relaunch":
                self.onRelaunchApp?()
            case "open_url":
                if let urlStr = body["url"] as? String {
                    self.onOpenExternalURL?(urlStr)
                }
            case "check_updates":
                self.onCheckUpdates?()
            case "install_update":
                self.onInstallUpdate?()
            case "core_fetch":
                if let reqId = body["id"] as? String,
                   let path = body["path"] as? String,
                   let method = body["method"] as? String {
                    let bodyStr = body["body"] as? String
                    self.performCoreFetch(reqId: reqId, path: path, method: method, bodyString: bodyStr)
                }
            default:
                break
            }
        }
    }

    private func performCoreFetch(reqId: String, path: String, method: String, bodyString: String?) {
        let upperMethod = method.uppercased()
        guard (upperMethod == "GET" || upperMethod == "POST"),
              Self.allowedCorePaths.contains(path),
              let url = URL(string: "http://127.0.0.1:4789\(path)") else {
            resolveCoreFetch(reqId: reqId, payload: [
                "ok": false,
                "status": 403,
                "error": "forbidden_path"
            ])
            return
        }

        var req = URLRequest(url: url)
        req.httpMethod = upperMethod
        req.timeoutInterval = 10.0
        if let token = authTokenProvider?(), !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        if upperMethod == "POST", let bodyString = bodyString {
            req.setValue("application/json", forHTTPHeaderField: "Content-Type")
            req.httpBody = bodyString.data(using: .utf8)
        }

        URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
            let status = (response as? HTTPURLResponse)?.statusCode ?? 0
            if let error = error {
                self?.resolveCoreFetch(reqId: reqId, payload: [
                    "ok": false,
                    "status": status,
                    "error": error.localizedDescription
                ])
                return
            }
            var parsed: Any = NSNull()
            if let data = data, !data.isEmpty,
               let jsonObj = try? JSONSerialization.jsonObject(with: data, options: []) {
                parsed = jsonObj
            }
            self?.resolveCoreFetch(reqId: reqId, payload: [
                "ok": (200..<300).contains(status),
                "status": status,
                "data": parsed
            ])
        }.resume()
    }

    private func resolveCoreFetch(reqId: String, payload: [String: Any]) {
        let wrapper: [String: Any] = ["id": reqId, "res": payload]
        guard let data = try? JSONSerialization.data(withJSONObject: wrapper, options: []),
              let json = String(data: data, encoding: .utf8) else {
            return
        }
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.isLoaded else { return }
            let js = "window.SoftdiveSettings && window.SoftdiveSettings._resolveCoreFetch && window.SoftdiveSettings._resolveCoreFetch(\(json));"
            self.webView.evaluateJavaScript(js, completionHandler: nil)
        }
    }
}
