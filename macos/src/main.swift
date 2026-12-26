import AppKit
import CoreGraphics
import Foundation

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var statusSummaryItem: NSMenuItem!
    private var voiceSummaryItem: NSMenuItem!
    private var voiceSessionMenuItem: NSMenuItem!
    private var hybridDomMenuItem: NSMenuItem!
    private var keepAwakeMenuItem: NSMenuItem!
    private var videoShareMenuItem: NSMenuItem!

    private let overlay = OverlayHUD()
    private let commandPanel = CommandPanel()
    private let audioEngine = AudioEngine()
    private let axSensor = AXSensor()
    private lazy var screenSensor = ScreenSensor(axSensor: axSensor)
    private lazy var killSwitch = KillSwitch { [weak self] reason in
        self?.handleKillSwitch(reason: reason)
    }
    private lazy var inputDriver = InputDriver(killSwitch: killSwitch)
    private let bridge = CoreBridge(urlString: "ws://127.0.0.1:4789")
    private let voiceBridge = VoiceBridge(urlString: "ws://127.0.0.1:4789/live")

    private var globalPttKeyMonitor: Any?
    private var localPttKeyMonitor: Any?
    private var globalPttFlagsMonitor: Any?
    private var localPttFlagsMonitor: Any?

    private var currentState: String = "disconnected"
    private var currentStatusMessage: String = "코어 연결 대기"
    private var voiceState: String = "disconnected"
    private var voiceSocketConnected: Bool = false
    private var isPttActive: Bool = false
    private var pendingPttStartAfterVoiceConnect: Bool = false

    private var hybridDomEnabled: Bool = true
    private var keepAwakeEnabled: Bool = true
    private var videoEnabled: Bool = false
    private var liveFreeTier: Bool = false

    private var currentMonthlyUsd: Double = 0.0
    private var currentLimitUsd: Double = 35.0
    private var lastModel: String = "gemini-helium"

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)

        overlay.setup()
        setupStatusBar()
        setupCommandPanel()
        setupAudioEngine()
        killSwitch.start()
        startPttHotkeyMonitors()
        setupBridge()
        setupVoiceBridge()
        syncAllUI()

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(screensChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopPttHotkeyMonitors()
        audioEngine.stopAll()
        killSwitch.stop()
        voiceBridge.disconnect()
        bridge.disconnect()
    }

    @objc private func screensChanged() {
        overlay.updateScreenFrame()
    }

    // MARK: - Menu Bar Setup

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
        updateMenuBarIconAndTitle()

        let menu = NSMenu()

        statusSummaryItem = NSMenuItem(title: "상태: 코어 연결 대기 · $0.00 / $35.00", action: nil, keyEquivalent: "")
        statusSummaryItem.isEnabled = false
        menu.addItem(statusSummaryItem)

        voiceSummaryItem = NSMenuItem(title: "음성: 대기 (⌥Space 말하기)", action: nil, keyEquivalent: "")
        voiceSummaryItem.isEnabled = false
        menu.addItem(voiceSummaryItem)

        menu.addItem(NSMenuItem.separator())

        let runItem = NSMenuItem(title: "빠른 명령 / 음성 바 열기...", action: #selector(openPromptPanel), keyEquivalent: "n")
        runItem.target = self
        menu.addItem(runItem)

        voiceSessionMenuItem = NSMenuItem(title: "음성 세션 시작", action: #selector(toggleVoiceSession), keyEquivalent: "v")
        voiceSessionMenuItem.target = self
        menu.addItem(voiceSessionMenuItem)

        let stopItem = NSMenuItem(title: "즉시 중단 (Esc×2)", action: #selector(stopFromMenu), keyEquivalent: ".")
        stopItem.target = self
        menu.addItem(stopItem)

        menu.addItem(NSMenuItem.separator())

        hybridDomMenuItem = NSMenuItem(title: "DOM 고속 모드 (Stage 3)", action: #selector(toggleHybridDomFromMenu), keyEquivalent: "")
        hybridDomMenuItem.target = self
        hybridDomMenuItem.state = hybridDomEnabled ? .on : .off
        menu.addItem(hybridDomMenuItem)

        keepAwakeMenuItem = NSMenuItem(title: "작업 중 화면 잠금 방지", action: #selector(toggleKeepAwakeFromMenu), keyEquivalent: "")
        keepAwakeMenuItem.target = self
        keepAwakeMenuItem.state = keepAwakeEnabled ? .on : .off
        menu.addItem(keepAwakeMenuItem)

        videoShareMenuItem = NSMenuItem(title: "1 FPS 화면 공유 (음성)", action: #selector(toggleVideoFromMenu), keyEquivalent: "")
        videoShareMenuItem.target = self
        videoShareMenuItem.state = videoEnabled ? .on : .off
        menu.addItem(videoShareMenuItem)

        menu.addItem(NSMenuItem.separator())

        let voiceConsoleItem = NSMenuItem(title: "음성 웹 콘솔 열기 (/voice)", action: #selector(openVoiceConsole), keyEquivalent: "")
        voiceConsoleItem.target = self
        menu.addItem(voiceConsoleItem)

        let benchItem = NSMenuItem(title: "정밀도 벤치마크 열기 (/bench)", action: #selector(openBenchConsole), keyEquivalent: "")
        benchItem.target = self
        menu.addItem(benchItem)

        let permItem = NSMenuItem(title: "권한 확인 (손쉬운 사용 / 화면 녹화 / 마이크)", action: #selector(checkPermissions), keyEquivalent: "")
        permItem.target = self
        menu.addItem(permItem)

        menu.addItem(NSMenuItem.separator())

        let quitItem = NSMenuItem(title: "종료", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
    }

    private func setupCommandPanel() {
        commandPanel.onSubmitPrompt = { [weak self] text in
            self?.startDesktopTask(prompt: text)
        }
        commandPanel.onStopTask = { [weak self] in
            self?.handleKillSwitch(reason: "menu_stop")
        }
        commandPanel.onTogglePtt = { [weak self] in
            guard let self = self else { return }
            if self.isPttActive {
                self.endPtt()
            } else {
                self.beginPtt()
            }
        }
        commandPanel.onToggleHybridDom = { [weak self] enabled in
            self?.setHybridDomEnabled(enabled)
        }
        commandPanel.onToggleKeepAwake = { [weak self] enabled in
            self?.setKeepAwakeEnabled(enabled)
        }
        commandPanel.onToggleVideo = { [weak self] enabled in
            self?.setVideoEnabled(enabled)
        }
    }

    private func setupAudioEngine() {
        audioEngine.onInputLevel = { [weak self] level in
            self?.commandPanel.updateAudioLevel(level)
        }
    }

    // MARK: - Bridges

    private func setupBridge() {
        bridge.onConnected = { [weak self] in
            guard let self = self else { return }
            let dims = self.screenSensor.screenDimensions()
            self.bridge.send(HelloPayload(
                screenWidth: dims.width,
                screenHeight: dims.height,
                scaleFactor: dims.scale
            ))
            self.currentState = "idle"
            self.currentStatusMessage = "코어 연결됨"
            self.syncAllUI()
            self.fetchHealthSnapshot()
        }

        bridge.onDisconnected = { [weak self] in
            guard let self = self else { return }
            self.killSwitch.setTaskActive(false)
            self.overlay.clearTarget()
            self.currentState = "disconnected"
            self.currentStatusMessage = "코어 연결 대기"
            self.syncAllUI()
        }

        bridge.onMessage = { [weak self] msg in
            self?.handleCoreMessage(msg)
        }

        bridge.connect()
    }

    private func setupVoiceBridge() {
        voiceBridge.onSocketStateChanged = { [weak self] connected in
            guard let self = self else { return }
            self.voiceSocketConnected = connected
            if !connected {
                self.voiceState = "disconnected"
                if self.isPttActive {
                    self.endPtt(sendAudioEnd: false)
                }
            }
            self.syncAllUI()
        }

        voiceBridge.onStatus = { [weak self] msg in
            guard let self = self else { return }
            if let st = msg.state { self.voiceState = st }
            if let ft = msg.liveFreeTier { self.liveFreeTier = ft }
            if let ve = msg.videoEnabled { self.videoEnabled = ve }
            if let ka = msg.keepAwakeEnabled { self.keepAwakeEnabled = ka }
            if let hd = msg.hybridDomEnabled { self.hybridDomEnabled = hd }
            if let mu = msg.monthlyUsd { self.currentMonthlyUsd = mu }
            if let lu = msg.limitUsd { self.currentLimitUsd = lu }

            if let text = msg.message, !text.isEmpty {
                self.commandPanel.updateTranscript(text)
            }

            if self.voiceState == "active" && self.pendingPttStartAfterVoiceConnect && self.isPttActive {
                self.pendingPttStartAfterVoiceConnect = false
                self.startMicStreaming()
            } else if self.voiceState == "error" || self.voiceState == "blocked_budget" || self.voiceState == "disconnected" {
                if self.isPttActive {
                    self.endPtt(sendAudioEnd: false)
                }
            }

            self.syncAllUI()
        }

        voiceBridge.onAudioOut = { [weak self] base64Pcm24k in
            self?.audioEngine.enqueuePcm24k(base64: base64Pcm24k)
        }

        voiceBridge.onInterrupted = { [weak self] in
            self?.audioEngine.interruptPlayback()
        }

        voiceBridge.onTranscript = { [weak self] role, text, _ in
            guard let self = self else { return }
            let label = role == "user" ? "나: \(text)" : (role == "assistant" ? "Softdive: \(text)" : text)
            self.commandPanel.updateTranscript(label)
            self.overlay.showCaption(text, role: role, autoClearSec: 5.0)
        }

        voiceBridge.onToolEvent = { [weak self] name, status, detail in
            guard let self = self else { return }
            let summary = detail.isEmpty ? "\(name) (\(status))" : "\(name): \(detail)"
            self.commandPanel.updateTranscript(summary)
        }

        voiceBridge.connect()
    }

    // MARK: - Core Messages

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
            currentState = st
            currentStatusMessage = msg.message ?? st

            let isActive = (st == "running" || st == "waiting_approval")
            killSwitch.setTaskActive(isActive)
            if isActive {
                inputDriver.resetAbort()
            }
            syncAllUI()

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
            currentState = "idle"
            currentStatusMessage = msg.summary ?? "작업이 종료되었습니다."
            commandPanel.updateTranscript(currentStatusMessage)
            syncAllUI()

        default:
            break
        }
    }

    // MARK: - Push-to-Talk (⌥Space)

    private func startPttHotkeyMonitors() {
        globalPttKeyMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self] event in
            self?.handlePttKeyEvent(event)
        }
        localPttKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self] event in
            let handled = self?.handlePttKeyEvent(event) ?? false
            return handled ? nil : event
        }
        globalPttFlagsMonitor = NSEvent.addGlobalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            self?.handlePttFlagsChanged(event)
        }
        localPttFlagsMonitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            self?.handlePttFlagsChanged(event)
            return event
        }
    }

    private func stopPttHotkeyMonitors() {
        if let m = globalPttKeyMonitor { NSEvent.removeMonitor(m) }
        if let m = localPttKeyMonitor { NSEvent.removeMonitor(m) }
        if let m = globalPttFlagsMonitor { NSEvent.removeMonitor(m) }
        if let m = localPttFlagsMonitor { NSEvent.removeMonitor(m) }
        globalPttKeyMonitor = nil
        localPttKeyMonitor = nil
        globalPttFlagsMonitor = nil
        localPttFlagsMonitor = nil
    }

    @discardableResult
    private func handlePttKeyEvent(_ event: NSEvent) -> Bool {
        // Space keyCode = 49
        guard event.keyCode == 49 else { return false }

        if event.type == .keyDown {
            let flags = event.modifierFlags
            let optionOnly = flags.contains(.option) && !flags.contains(.command) && !flags.contains(.control)
            guard optionOnly else { return false }
            if !event.isARepeat && !isPttActive {
                DispatchQueue.main.async { [weak self] in
                    self?.beginPtt()
                }
            }
            return true
        }

        if event.type == .keyUp && isPttActive {
            DispatchQueue.main.async { [weak self] in
                self?.endPtt()
            }
            return true
        }

        return false
    }

    private func handlePttFlagsChanged(_ event: NSEvent) {
        guard isPttActive else { return }
        if !event.modifierFlags.contains(.option) {
            DispatchQueue.main.async { [weak self] in
                self?.endPtt()
            }
        }
    }

    private func beginPtt() {
        guard !isPttActive else { return }

        let status = AudioEngine.microphoneAuthorizationStatus()
        switch status {
        case .notDetermined:
            let msg = "마이크 권한을 허용한 뒤 다시 ⌥Space를 눌러주세요."
            commandPanel.updateTranscript(msg)
            overlay.showCaption(msg, role: "system", autoClearSec: 5.0)
            AudioEngine.requestMicrophoneAccess { [weak self] granted in
                let after = granted
                    ? "마이크 권한이 허용되었습니다. ⌥Space를 길게 눌러 말하세요."
                    : "마이크 권한이 거부되었습니다. 시스템 설정에서 허용해 주세요."
                self?.commandPanel.updateTranscript(after)
                self?.overlay.showCaption(after, role: "system", autoClearSec: 5.0)
            }
            return

        case .denied, .restricted:
            let msg = "시스템 설정 → 개인정보 보호 → 마이크에서 Softdive를 허용해 주세요."
            commandPanel.updateTranscript(msg)
            overlay.showCaption(msg, role: "system", autoClearSec: 6.0)
            return

        case .authorized:
            break

        @unknown default:
            break
        }

        isPttActive = true
        if voiceState != "active" {
            pendingPttStartAfterVoiceConnect = true
            voiceBridge.startLive(videoEnabled: videoEnabled)
            commandPanel.updateTranscript("음성 세션 연결 중...")
        } else {
            pendingPttStartAfterVoiceConnect = false
            startMicStreaming()
        }
        syncAllUI()
    }

    private func startMicStreaming() {
        let started = audioEngine.startCapture { [weak self] base64Pcm16k in
            self?.voiceBridge.sendAudio(base64Pcm16k: base64Pcm16k)
        }
        if !started {
            isPttActive = false
            pendingPttStartAfterVoiceConnect = false
            let msg = "마이크 입력 장치를 열 수 없습니다."
            commandPanel.updateTranscript(msg)
            overlay.showCaption(msg, role: "system", autoClearSec: 5.0)
            syncAllUI()
        } else {
            commandPanel.updateTranscript("듣는 중... (⌥Space를 놓으면 전송)")
        }
    }

    private func endPtt(sendAudioEnd: Bool = true) {
        guard isPttActive else { return }
        isPttActive = false
        pendingPttStartAfterVoiceConnect = false
        audioEngine.stopCapture()
        if sendAudioEnd {
            voiceBridge.sendAudioEnd()
        }
        syncAllUI()
    }

    // MARK: - Settings & REST Sync

    private func fetchHealthSnapshot() {
        guard let url = URL(string: "http://127.0.0.1:4789/health") else { return }
        URLSession.shared.dataTask(with: url) { [weak self] data, _, error in
            guard let self = self, error == nil, let data = data,
                  let snap = try? JSONDecoder().decode(CoreHealthSnapshot.self, from: data) else {
                return
            }
            DispatchQueue.main.async {
                if let hd = snap.hybridDomEnabled { self.hybridDomEnabled = hd }
                if let ka = snap.keepAwakeEnabled { self.keepAwakeEnabled = ka }
                if let ft = snap.liveFreeTier { self.liveFreeTier = ft }
                if let dm = snap.defaultModel { self.lastModel = dm }
                if let mu = snap.monthlyUsd { self.currentMonthlyUsd = mu }
                if let lu = snap.limitUsd { self.currentLimitUsd = lu }
                self.syncAllUI()
            }
        }.resume()
    }

    private func postSettingsUpdate(hybridDom: Bool?, keepAwake: Bool?) {
        guard let url = URL(string: "http://127.0.0.1:4789/settings"),
              let body = try? JSONEncoder().encode(CoreSettingsUpdatePayload(
                  keepAwakeEnabled: keepAwake,
                  hybridDomEnabled: hybridDom
              )) else {
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = body
        URLSession.shared.dataTask(with: req) { _, _, _ in }.resume()
    }

    private func setHybridDomEnabled(_ enabled: Bool) {
        hybridDomEnabled = enabled
        postSettingsUpdate(hybridDom: enabled, keepAwake: nil)
        voiceBridge.setHybridDomEnabled(enabled)
        syncAllUI()
    }

    private func setKeepAwakeEnabled(_ enabled: Bool) {
        keepAwakeEnabled = enabled
        postSettingsUpdate(hybridDom: nil, keepAwake: enabled)
        voiceBridge.setKeepAwakeEnabled(enabled)
        syncAllUI()
    }

    private func setVideoEnabled(_ enabled: Bool) {
        videoEnabled = enabled
        voiceBridge.setVideoEnabled(enabled)
        syncAllUI()
    }

    // MARK: - Actions

    private func startDesktopTask(prompt: String) {
        let trimmed = prompt.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return }
        commandPanel.hide()
        let taskId = "task-\(Int(Date().timeIntervalSince1970 * 1000))"
        inputDriver.resetAbort()
        killSwitch.setTaskActive(true)
        bridge.send(StartTaskPayload(taskId: taskId, prompt: trimmed))
    }

    private func handleKillSwitch(reason: String) {
        inputDriver.cancelPending()
        audioEngine.interruptPlayback()
        overlay.clearTarget()
        currentState = "stopped"
        currentStatusMessage = "즉시 중단 (\(reason))"
        commandPanel.updateTranscript(currentStatusMessage)
        bridge.send(KillSwitchPayload(reason: reason))
        syncAllUI()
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

    // MARK: - UI Sync

    private func syncAllUI() {
        DispatchQueue.main.async {
            let costText = String(format: "$%.2f / $%.2f", self.currentMonthlyUsd, self.currentLimitUsd)
            let truncated = self.currentStatusMessage.count > 36
                ? String(self.currentStatusMessage.prefix(36)) + "..."
                : self.currentStatusMessage
            self.statusSummaryItem.title = "상태: \(truncated) · \(costText)"

            let voiceLabel: String
            if self.isPttActive {
                voiceLabel = "듣는 중 (⌥Space 놓으면 전송)"
            } else if self.voiceState == "active" {
                voiceLabel = self.liveFreeTier ? "활성 · 무료 티어 (⌥Space 말하기)" : "활성 (⌥Space 말하기)"
            } else if self.voiceState == "connecting" {
                voiceLabel = "연결 중..."
            } else if self.voiceState == "blocked_budget" {
                voiceLabel = "예산 상한 도달로 차단됨"
            } else if self.voiceState == "error" {
                voiceLabel = "오류 (재연결 대기)"
            } else if self.voiceSocketConnected {
                voiceLabel = "대기 (⌥Space 말하기)"
            } else {
                voiceLabel = "연결 대기"
            }
            self.voiceSummaryItem.title = "음성: \(voiceLabel)"
            self.voiceSessionMenuItem.title = (self.voiceState == "active" || self.voiceState == "connecting")
                ? "음성 세션 종료"
                : "음성 세션 시작"

            self.hybridDomMenuItem.state = self.hybridDomEnabled ? .on : .off
            self.keepAwakeMenuItem.state = self.keepAwakeEnabled ? .on : .off
            self.videoShareMenuItem.state = self.videoEnabled ? .on : .off

            self.updateMenuBarIconAndTitle()

            self.overlay.refreshStatusPill(
                taskState: self.currentState,
                voiceState: self.voiceState,
                isPttListening: self.isPttActive,
                model: self.lastModel,
                monthlyUsd: self.currentMonthlyUsd,
                limitUsd: self.currentLimitUsd
            )

            self.commandPanel.updateState(
                taskState: self.currentState,
                voiceState: self.voiceState,
                isPttListening: self.isPttActive,
                statusMessage: self.currentStatusMessage,
                monthlyUsd: self.currentMonthlyUsd,
                limitUsd: self.currentLimitUsd
            )
            self.commandPanel.updateSettings(
                hybridDom: self.hybridDomEnabled,
                keepAwake: self.keepAwakeEnabled,
                video: self.videoEnabled
            )
        }
    }

    private func updateMenuBarIconAndTitle() {
        guard let button = statusItem?.button else { return }
        let symbolName: String
        let titleText: String

        if isPttActive {
            symbolName = "mic.fill"
            titleText = " Softdive · 듣는 중"
        } else if currentState == "waiting_approval" {
            symbolName = "exclamationmark.triangle.fill"
            titleText = " Softdive !"
        } else if currentState == "running" {
            symbolName = "bolt.fill"
            titleText = " Softdive ●"
        } else if voiceState == "active" {
            symbolName = "waveform"
            titleText = " Softdive · 음성"
        } else if currentState == "disconnected" {
            symbolName = "circle.dashed"
            titleText = " Softdive"
        } else {
            symbolName = "sparkles"
            titleText = " Softdive"
        }

        if let img = NSImage(systemSymbolName: symbolName, accessibilityDescription: "Softdive") {
            img.isTemplate = true
            button.image = img
            button.imagePosition = .imageLeading
        }
        button.title = titleText
    }

    // MARK: - Menu Selectors

    @objc private func openPromptPanel() {
        commandPanel.showAndFocus()
    }

    @objc private func toggleVoiceSession() {
        if voiceState == "active" || voiceState == "connecting" {
            if isPttActive {
                endPtt(sendAudioEnd: false)
            }
            voiceBridge.stopLive(reason: "menu_toggle")
        } else {
            voiceBridge.startLive(videoEnabled: videoEnabled)
        }
    }

    @objc private func toggleHybridDomFromMenu() {
        setHybridDomEnabled(!hybridDomEnabled)
    }

    @objc private func toggleKeepAwakeFromMenu() {
        setKeepAwakeEnabled(!keepAwakeEnabled)
    }

    @objc private func toggleVideoFromMenu() {
        setVideoEnabled(!videoEnabled)
    }

    @objc private func openVoiceConsole() {
        if let url = URL(string: "http://127.0.0.1:4789/voice") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func openBenchConsole() {
        if let url = URL(string: "http://127.0.0.1:4789/bench") {
            NSWorkspace.shared.open(url)
        }
    }

    @objc private func stopFromMenu() {
        handleKillSwitch(reason: "menu_stop")
    }

    @objc private func checkPermissions() {
        let trusted = axSensor.isAccessibilityTrusted(prompt: true)
        let screenOk = CGPreflightScreenCaptureAccess()
        let micStatus = AudioEngine.microphoneAuthorizationStatus()
        let micLabel: String
        switch micStatus {
        case .authorized:
            micLabel = "허용됨"
        case .notDetermined:
            micLabel = "미결정 (요청 필요)"
        case .denied:
            micLabel = "거부됨 (시스템 설정에서 허용 필요)"
        case .restricted:
            micLabel = "제한됨"
        @unknown default:
            micLabel = "알 수 없음"
        }

        let alert = NSAlert()
        alert.messageText = "Softdive 권한 상태"
        alert.informativeText = """
        손쉬운 사용(Accessibility): \(trusted ? "허용됨" : "설정 필요 (시스템 설정 열림)")
        화면 기록(Screen Recording): \(screenOk ? "허용됨" : "설정 필요 (첫 캡처 또는 시스템 설정에서 허용)")
        마이크(Microphone): \(micLabel)

        코어 상태: \(currentState)
        음성 상태: \(voiceState)
        """
        alert.addButton(withTitle: "확인")
        if micStatus == .notDetermined {
            alert.addButton(withTitle: "마이크 권한 요청")
        }

        NSApp.activate(ignoringOtherApps: true)
        let resp = alert.runModal()
        if micStatus == .notDetermined && resp == .alertSecondButtonReturn {
            AudioEngine.requestMicrophoneAccess { _ in }
        }
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
