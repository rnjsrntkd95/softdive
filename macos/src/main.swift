import AppKit
import Foundation

final class AppDelegate: NSObject, NSApplicationDelegate, NSTextFieldDelegate {
    private var statusItem: NSStatusItem!
    private var statusSummaryItem: NSMenuItem!
    private var promptPanel: NSPanel?
    private var promptField: NSTextField?

    private let overlay = OverlayHUD()
    private let axSensor = AXSensor()
    private lazy var screenSensor = ScreenSensor(axSensor: axSensor)
    private lazy var killSwitch = KillSwitch { [weak self] reason in
        self?.handleKillSwitch(reason: reason)
    }
    private lazy var inputDriver = InputDriver(killSwitch: killSwitch)
    private let bridge = CoreBridge(urlString: "ws://127.0.0.1:4789")

    private var currentState: String = "disconnected"
    private var currentMonthlyUsd: Double = 0.0
    private var currentLimitUsd: Double = 35.0
    private var lastModel: String = "gemini-helium"

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        overlay.setup()
        setupStatusBar()
        killSwitch.start()
        setupBridge()

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(screensChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )
    }

    func applicationWillTerminate(_ notification: Notification) {
        killSwitch.stop()
        bridge.disconnect()
    }

    @objc private func screensChanged() {
        overlay.updateScreenFrame()
    }

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        if let button = statusItem.button {
            button.title = "Softdive"
        }

        let menu = NSMenu()

        statusSummaryItem = NSMenuItem(title: "상태: 코어 연결 대기 · $0.00 / $35.00", action: nil, keyEquivalent: "")
        statusSummaryItem.isEnabled = false
        menu.addItem(statusSummaryItem)
        menu.addItem(NSMenuItem.separator())

        let runItem = NSMenuItem(title: "새 작업 실행...", action: #selector(openPromptPanel), keyEquivalent: "n")
        runItem.target = self
        menu.addItem(runItem)

        let stopItem = NSMenuItem(title: "즉시 중단 (Esc×2)", action: #selector(stopFromMenu), keyEquivalent: ".")
        stopItem.target = self
        menu.addItem(stopItem)

        menu.addItem(NSMenuItem.separator())

        let permItem = NSMenuItem(title: "권한 확인 (손쉬운 사용 / 화면 녹화)", action: #selector(checkPermissions), keyEquivalent: "")
        permItem.target = self
        menu.addItem(permItem)

        menu.addItem(NSMenuItem.separator())

        let quitItem = NSMenuItem(title: "종료", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
    }

    private func setupBridge() {
        bridge.onConnected = { [weak self] in
            guard let self = self else { return }
            let dims = self.screenSensor.screenDimensions()
            self.bridge.send(HelloPayload(
                screenWidth: dims.width,
                screenHeight: dims.height,
                scaleFactor: dims.scale
            ))
            self.updateMenuStatus(state: "idle", message: "코어 연결됨")
        }

        bridge.onDisconnected = { [weak self] in
            guard let self = self else { return }
            self.killSwitch.setTaskActive(false)
            self.overlay.clearTarget()
            self.overlay.updateStatusPill(state: "idle", model: self.lastModel, monthlyUsd: self.currentMonthlyUsd, limitUsd: self.currentLimitUsd)
            self.updateMenuStatus(state: "disconnected", message: "코어 연결 대기")
        }

        bridge.onMessage = { [weak self] msg in
            self?.handleCoreMessage(msg)
        }

        bridge.connect()
    }

    private func handleCoreMessage(_ msg: CoreMessage) {
        switch msg.type {
        case "status":
            let st = msg.state ?? "idle"
            let model = msg.model ?? lastModel
            let monthly = msg.monthlyUsd ?? currentMonthlyUsd
            let limit = msg.limitUsd ?? currentLimitUsd
            lastModel = model
            currentMonthlyUsd = monthly
            currentLimitUsd = limit

            let isActive = (st == "running" || st == "waiting_approval")
            killSwitch.setTaskActive(isActive)
            if isActive {
                inputDriver.resetAbort()
            }
            overlay.updateStatusPill(state: st, model: model, monthlyUsd: monthly, limitUsd: limit)
            updateMenuStatus(state: st, message: msg.message ?? st)

        case "capture_screenshot":
            guard let reqId = msg.requestId else { return }
            screenSensor.capture { [weak self] frame in
                guard let self = self else { return }
                if let f = frame {
                    self.bridge.send(ScreenshotResultPayload(
                        requestId: reqId,
                        base64Jpeg: f.base64Jpeg,
                        frameHash: f.frameHash,
                        activeApp: f.activeApp,
                        windowId: f.windowId,
                        screenWidth: f.screenWidth,
                        screenHeight: f.screenHeight
                    ))
                } else {
                    let dims = self.screenSensor.screenDimensions()
                    self.bridge.send(ScreenshotResultPayload(
                        requestId: reqId,
                        base64Jpeg: "",
                        frameHash: "capture_failed",
                        activeApp: "Unknown",
                        windowId: "",
                        screenWidth: dims.width,
                        screenHeight: dims.height
                    ))
                }
            }

        case "ax_inspect":
            guard let reqId = msg.requestId else { return }
            let x = msg.x ?? 0
            let y = msg.y ?? 0
            let res = axSensor.inspectElement(atX: x, y: y)
            bridge.send(AXInspectResultPayload(
                requestId: reqId,
                role: res.role,
                title: res.title,
                label: res.label,
                windowId: res.windowId,
                available: res.available
            ))

        case "overlay_show":
            overlay.showTarget(
                x: msg.x ?? 0,
                y: msg.y ?? 0,
                width: msg.width ?? 52,
                height: msg.height ?? 52,
                intent: msg.intent ?? "",
                model: msg.model ?? "Helium",
                step: msg.step ?? 1
            )

        case "overlay_draw":
            overlay.showAnnotations(msg.shapes ?? [])

        case "overlay_clear":
            overlay.clearTarget()

        case "execute_action":
            guard let reqId = msg.requestId, let action = msg.action else { return }
            inputDriver.execute(action: action, params: msg.params) { [weak self] ok, err in
                self?.bridge.send(ActionResultPayload(
                    requestId: reqId,
                    ok: ok,
                    error: err
                ))
            }

        case "request_approval":
            guard let reqId = msg.requestId else { return }
            showApprovalDialog(
                requestId: reqId,
                intent: msg.intent ?? "",
                reason: msg.reason ?? "민감 작업 확인",
                actionSummary: msg.actionSummary ?? ""
            )

        case "task_finished":
            killSwitch.setTaskActive(false)
            overlay.clearTarget()
            overlay.updateStatusPill(state: "idle", model: lastModel, monthlyUsd: currentMonthlyUsd, limitUsd: currentLimitUsd)
            let summary = msg.summary ?? "작업이 종료되었습니다."
            updateMenuStatus(state: "idle", message: summary)

        default:
            break
        }
    }

    private func handleKillSwitch(reason: String) {
        inputDriver.cancelPending()
        overlay.clearTarget()
        overlay.updateStatusPill(state: "stopped", model: lastModel, monthlyUsd: currentMonthlyUsd, limitUsd: currentLimitUsd)
        updateMenuStatus(state: "stopped", message: "즉시 중단 (\(reason))")
        bridge.send(KillSwitchPayload(reason: reason))
    }

    private func updateMenuStatus(state: String, message: String) {
        currentState = state
        DispatchQueue.main.async {
            let costText = String(format: "$%.2f / $%.2f", self.currentMonthlyUsd, self.currentLimitUsd)
            let truncated = message.count > 36 ? String(message.prefix(36)) + "..." : message
            self.statusSummaryItem.title = "상태: \(truncated) · \(costText)"
            if let button = self.statusItem.button {
                if state == "running" {
                    button.title = "Softdive ●"
                } else if state == "waiting_approval" {
                    button.title = "Softdive !"
                } else {
                    button.title = "Softdive"
                }
            }
        }
    }

    private func showApprovalDialog(requestId: String, intent: String, reason: String, actionSummary: String) {
        DispatchQueue.main.async {
            NSApp.activate(ignoringOtherApps: true)
            let alert = NSAlert()
            alert.alertStyle = .warning
            alert.messageText = "Softdive 안전 확인 필요"
            alert.informativeText = "사유: \(reason)\n의도: \(intent)\n동작: \(actionSummary)\n\n실행하시겠습니까?"
            alert.addButton(withTitle: "실행 승인")
            alert.addButton(withTitle: "중단")
            let response = alert.runModal()
            let approved = (response == .alertFirstButtonReturn)
            self.bridge.send(ApprovalResponsePayload(requestId: requestId, approved: approved))
        }
    }

    @objc private func openPromptPanel() {
        if promptPanel == nil {
            let panel = NSPanel(
                contentRect: NSRect(x: 0, y: 0, width: 460, height: 112),
                styleMask: [.titled, .closable, .utilityWindow],
                backing: .buffered,
                defer: false
            )
            panel.title = "Softdive — 새 작업 실행"
            panel.level = NSWindow.Level.floating
            panel.isReleasedWhenClosed = false
            panel.center()

            let content = NSView(frame: panel.contentRect(forFrameRect: panel.frame))

            let field = NSTextField(frame: NSRect(x: 16, y: 52, width: 428, height: 32))
            field.placeholderString = "예: 메모장에 오늘 할 일 적어줘 (Enter 실행, Esc×2 즉시 중단)"
            field.font = NSFont.systemFont(ofSize: 13.5)
            field.delegate = self
            content.addSubview(field)

            let runBtn = NSButton(title: "실행", target: self, action: #selector(submitPrompt))
            runBtn.frame = NSRect(x: 364, y: 14, width: 80, height: 28)
            runBtn.bezelStyle = .rounded
            runBtn.keyEquivalent = "\r"
            content.addSubview(runBtn)

            let cancelBtn = NSButton(title: "닫기", target: self, action: #selector(closePromptPanel))
            cancelBtn.frame = NSRect(x: 276, y: 14, width: 80, height: 28)
            cancelBtn.bezelStyle = .rounded
            content.addSubview(cancelBtn)

            panel.contentView = content
            self.promptPanel = panel
            self.promptField = field
        }

        NSApp.activate(ignoringOtherApps: true)
        promptPanel?.center()
        promptPanel?.makeKeyAndOrderFront(nil)
        promptField?.stringValue = ""
        promptPanel?.makeFirstResponder(promptField)
    }

    @objc private func closePromptPanel() {
        promptPanel?.orderOut(nil)
    }

    @objc private func submitPrompt() {
        let text = promptField?.stringValue.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        guard !text.isEmpty else { return }
        promptPanel?.orderOut(nil)

        let taskId = "task-\(Int(Date().timeIntervalSince1970 * 1000))"
        inputDriver.resetAbort()
        killSwitch.setTaskActive(true)
        bridge.send(StartTaskPayload(taskId: taskId, prompt: text))
    }

    @objc private func stopFromMenu() {
        handleKillSwitch(reason: "menu_stop")
    }

    @objc private func checkPermissions() {
        let trusted = axSensor.isAccessibilityTrusted(prompt: true)
        let alert = NSAlert()
        alert.messageText = "Softdive 권한 상태"
        alert.informativeText = """
        손쉬운 사용(Accessibility): \(trusted ? "허용됨" : "설정 필요 (시스템 설정 열림)")
        화면 기록(Screen Recording): 첫 화면 캡처 시 macOS 권한 팝업이 표시됩니다.
        
        현재 코어 상태: \(currentState)
        """
        alert.addButton(withTitle: "확인")
        NSApp.activate(ignoringOtherApps: true)
        alert.runModal()
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
