import AppKit
import CoreGraphics
import Foundation

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var statusSummaryItem: NSMenuItem!
    private var handsFreeMenuItem: NSMenuItem!
    private var stopMenuItem: NSMenuItem!

    private enum PrefKey {
        static let voiceMuted = "softdive.voiceMuted"
        static let keepAwake = "softdive.keepAwake"
        static let warnUsd = "softdive.warnUsd"
        static let limitUsd = "softdive.limitUsd"
    }

    private let coreLauncher = CoreLauncher()
    private let overlay = OverlayHUD()
    private let presencePanel = PresencePanel()
    private let settingsWindow = SettingsWindow()
    private let audioEngine = AudioEngine()
    private let axSensor = AXSensor()
    private lazy var screenSensor = ScreenSensor(axSensor: axSensor)
    private lazy var killSwitch = KillSwitch { [weak self] reason in
        self?.handleKillSwitch(reason: reason)
    }
    private lazy var inputDriver = InputDriver(killSwitch: killSwitch)
    private let bridge = CoreBridge(urlString: "ws://127.0.0.1:4789")
    private let voiceBridge = VoiceBridge(urlString: "ws://127.0.0.1:4789/live")

    private var eventTap: CFMachPort?
    private var eventTapSource: CFRunLoopSource?
    private var globalKeyMonitor: Any?
    private var localKeyMonitor: Any?
    private var globalFlagsMonitor: Any?
    private var localFlagsMonitor: Any?

    private var currentState: String = "disconnected"
    private var currentStatusMessage: String = "코어 연결 대기"
    private var voiceState: String = "disconnected"

    private var isPttActive: Bool = false
    private var isHandsFreeActive: Bool = false
    private var isVoiceEntering: Bool = false
    private var isVoiceOutputMuted: Bool = false
    private var currentInputLevel: Float = 0.0
    private var speechReleaseWorkItem: DispatchWorkItem?

    private var preRollChunks: [String] = []
    private let maxPreRollChunks = 5
    private let maxPttPreRollChunks = 50
    private var pendingVoiceConnectForPtt = false
    private var pendingPttReleaseFlush = false
    private var pendingVoiceConnectForHandsFree = false

    private var pendingApprovalRequestId: String?
    private var pendingApprovalTitle: String = ""
    private var pendingApprovalReason: String = ""

    private var hybridDomEnabled: Bool = true
    private var keepAwakeEnabled: Bool = true
    private var videoEnabled: Bool = false
    private var hasApiKey: Bool = false
    private var hasSeparateLiveKey: Bool = false
    private var cachedApiKeyMask: String = ""
    private var cachedLiveKeyMask: String = ""
    private var didAutoPromptSettings: Bool = false
    private var currentMonthlyUsd: Double = 0.0
    private var currentWarnUsd: Double = 30.0
    private var currentLimitUsd: Double = 35.0

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        loadPersistedPreferences()

        overlay.setup()
        setupStatusBar()
        setupPresencePanel()
        setupSettingsWindow()
        setupAudioEngine()
        killSwitch.start()
        startHotkeyMonitors()

        // Smart Launch: attach to existing dev Core if present, otherwise auto-spawn Core
        coreLauncher.ensureCoreRunningIfNeeded { [weak self] _ in
            DispatchQueue.main.async {
                self?.setupBridge()
                self?.setupVoiceBridge()
                self?.syncAllUI()
            }
        }

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(screensChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )
    }

    func applicationDidBecomeActive(_ notification: Notification) {
        upgradeHotkeyTapIfPossible()
        if settingsWindow.isVisible {
            pushSettingsState()
        }
    }

    func applicationShouldHandleReopen(_ sender: NSApplication, hasVisibleWindows flag: Bool) -> Bool {
        settingsWindow.show()
        return true
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopHotkeyMonitors()
        speechReleaseWorkItem?.cancel()
        audioEngine.stopAll()
        killSwitch.stop()
        voiceBridge.disconnect()
        bridge.disconnect()
        coreLauncher.stopOwnedCoreIfNeeded()
    }

    @objc private func screensChanged() {
        overlay.updateScreenFrame()
        presencePanel.updateScreenPosition()
    }

    // MARK: - Menu Bar Icon & Minimal 5-Section Menu

    private func makeMenuBarIcon(active: Bool) -> NSImage {
        let size = NSSize(width: 18, height: 18)
        let image = NSImage(size: size, flipped: false) { _ in
            NSColor.black.setStroke()
            NSColor.black.setFill()

            // Crisp optical glass ring
            let ringRect = NSRect(x: 2.2, y: 2.2, width: 13.6, height: 13.6)
            let ring = NSBezierPath(ovalIn: ringRect)
            ring.lineWidth = 1.6
            ring.stroke()

            // Top-left specular highlight arc
            let arc = NSBezierPath()
            arc.appendArc(
                withCenter: NSPoint(x: 9, y: 9),
                radius: 4.4,
                startAngle: 95,
                endAngle: 175,
                clockwise: false
            )
            arc.lineWidth = 1.3
            arc.lineCapStyle = .round
            arc.stroke()

            // Center dot when Hands-Free or PTT is active
            if active {
                let dotRect = NSRect(x: 7.1, y: 7.1, width: 3.8, height: 3.8)
                NSBezierPath(ovalIn: dotRect).fill()
            }
            return true
        }
        image.isTemplate = true
        return image
    }

    private func loadPersistedPreferences() {
        let ud = UserDefaults.standard
        if ud.object(forKey: PrefKey.voiceMuted) != nil {
            isVoiceOutputMuted = ud.bool(forKey: PrefKey.voiceMuted)
        }
        if ud.object(forKey: PrefKey.keepAwake) != nil {
            keepAwakeEnabled = ud.bool(forKey: PrefKey.keepAwake)
        }
        if ud.object(forKey: PrefKey.warnUsd) != nil {
            currentWarnUsd = ud.double(forKey: PrefKey.warnUsd)
        }
        if ud.object(forKey: PrefKey.limitUsd) != nil {
            let savedLimit = ud.double(forKey: PrefKey.limitUsd)
            if savedLimit >= 1.0 {
                currentLimitUsd = savedLimit
            }
        }
    }

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        updateMenuBarIcon()

        let menu = NSMenu()

        // 1. Status & budget readout
        statusSummaryItem = NSMenuItem(title: "상태: 코어 연결 대기 · $0.00 / $35.00", action: nil, keyEquivalent: "")
        statusSummaryItem.isEnabled = false
        menu.addItem(statusSummaryItem)

        menu.addItem(NSMenuItem.separator())

        // 2. Always-listening toggle & emergency stop
        handsFreeMenuItem = NSMenuItem(title: "항상 듣기 (⌥⇧Space)", action: #selector(toggleHandsFreeFromMenu), keyEquivalent: "")
        handsFreeMenuItem.target = self
        menu.addItem(handsFreeMenuItem)

        stopMenuItem = NSMenuItem(title: "작업 즉시 중단 (Esc×2)", action: #selector(stopFromMenu), keyEquivalent: "")
        stopMenuItem.target = self
        stopMenuItem.isEnabled = false
        menu.addItem(stopMenuItem)

        menu.addItem(NSMenuItem.separator())

        // 3. Settings & Quit
        let settingsItem = NSMenuItem(title: "설정...", action: #selector(openSettingsWindow), keyEquivalent: ",")
        settingsItem.target = self
        menu.addItem(settingsItem)

        let quitItem = NSMenuItem(title: "종료", action: #selector(quitApp), keyEquivalent: "q")
        quitItem.target = self
        menu.addItem(quitItem)

        statusItem.menu = menu
    }

    private func updateMenuBarIcon() {
        guard let button = statusItem?.button else { return }
        let active = isPttActive || isHandsFreeActive || currentState == "running" || pendingApprovalRequestId != nil
        button.image = makeMenuBarIcon(active: active)
        button.title = ""
        button.toolTip = isHandsFreeActive
            ? "Softdive (항상 듣기 켜짐 · ⌥⇧Space)"
            : "Softdive (⌥Space 눌러 말하기 · ⌥⇧Space 항상 듣기)"
    }

    private func setupPresencePanel() {
        presencePanel.onApprovalResponse = { [weak self] approved in
            self?.resolvePendingApproval(approved: approved)
        }
    }

    private func setupSettingsWindow() {
        settingsWindow.onWindowShown = { [weak self] in
            self?.fetchHealthSnapshot()
            self?.pushSettingsState()
        }
        settingsWindow.onPermissionsRefresh = { [weak self] in
            self?.pushSettingsState()
        }
        settingsWindow.onRelaunchApp = { [weak self] in
            self?.relaunchApp()
        }
        settingsWindow.onSaveApiKey = { [weak self] key in
            guard let self = self else { return }
            KeychainStore.save(account: KeychainStore.apiKeyAccount, value: key)
            self.cachedApiKeyMask = KeychainStore.mask(key)
            self.hasApiKey = true
            self.postSettingsUpdate(apiKey: key, liveApiKey: nil, warnUsd: nil, limitUsd: nil, hybridDom: nil, keepAwake: nil)
            self.syncAllUI()
        }
        settingsWindow.onClearApiKey = { [weak self] in
            guard let self = self else { return }
            KeychainStore.delete(account: KeychainStore.apiKeyAccount)
            self.cachedApiKeyMask = ""
            self.hasApiKey = false
            self.postSettingsUpdate(apiKey: "", liveApiKey: nil, warnUsd: nil, limitUsd: nil, hybridDom: nil, keepAwake: nil)
            self.syncAllUI()
        }
        settingsWindow.onSaveLiveKey = { [weak self] key in
            guard let self = self else { return }
            KeychainStore.save(account: KeychainStore.liveApiKeyAccount, value: key)
            self.cachedLiveKeyMask = KeychainStore.mask(key)
            self.hasSeparateLiveKey = true
            self.postSettingsUpdate(apiKey: nil, liveApiKey: key, warnUsd: nil, limitUsd: nil, hybridDom: nil, keepAwake: nil)
            self.syncAllUI()
        }
        settingsWindow.onClearLiveKey = { [weak self] in
            guard let self = self else { return }
            KeychainStore.delete(account: KeychainStore.liveApiKeyAccount)
            self.cachedLiveKeyMask = ""
            self.hasSeparateLiveKey = false
            self.postSettingsUpdate(apiKey: nil, liveApiKey: "", warnUsd: nil, limitUsd: nil, hybridDom: nil, keepAwake: nil)
            self.syncAllUI()
        }
        settingsWindow.onSaveBudget = { [weak self] warn, limit in
            guard let self = self else { return }
            self.currentWarnUsd = warn
            self.currentLimitUsd = limit
            let ud = UserDefaults.standard
            ud.set(warn, forKey: PrefKey.warnUsd)
            ud.set(limit, forKey: PrefKey.limitUsd)
            self.postSettingsUpdate(apiKey: nil, liveApiKey: nil, warnUsd: warn, limitUsd: limit, hybridDom: nil, keepAwake: nil)
            self.syncAllUI()
        }
        settingsWindow.onToggleSetting = { [weak self] key, val in
            guard let self = self else { return }
            let ud = UserDefaults.standard
            switch key {
            case "voiceMuted":
                self.isVoiceOutputMuted = val
                ud.set(val, forKey: PrefKey.voiceMuted)
                if val { self.audioEngine.interruptPlayback() }
            case "keepAwake":
                self.keepAwakeEnabled = val
                ud.set(val, forKey: PrefKey.keepAwake)
                self.postSettingsUpdate(apiKey: nil, liveApiKey: nil, warnUsd: nil, limitUsd: nil, hybridDom: nil, keepAwake: val)
                self.voiceBridge.setKeepAwakeEnabled(val)
            default:
                break
            }
            self.syncAllUI()
        }
        settingsWindow.onOpenPermission = { [weak self] target in
            self?.handlePermissionAction(target)
        }
    }

    private func handlePermissionAction(_ target: String) {
        switch target {
        case "accessibility":
            // Register Softdive in TCC Accessibility before opening System Settings
            _ = axSensor.isAccessibilityTrusted(prompt: true)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility") {
                    NSWorkspace.shared.open(url)
                }
            }
        case "screen":
            // Register Softdive in TCC Screen Recording first so macOS lists it cleanly
            _ = CGRequestScreenCaptureAccess()
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
                if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture") {
                    NSWorkspace.shared.open(url)
                }
            }
        case "microphone":
            let st = AudioEngine.microphoneAuthorizationStatus()
            if st == .notDetermined {
                NSApp.activate(ignoringOtherApps: true)
                AudioEngine.requestMicrophoneAccess { [weak self] _ in
                    self?.pushSettingsState()
                }
            } else if let url = URL(string: "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone") {
                NSWorkspace.shared.open(url)
            }
        default:
            break
        }
        pushSettingsState()
    }

    private func relaunchApp() {
        let appPath = Bundle.main.bundleURL.path
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: "/bin/sh")
        proc.arguments = ["-c", "sleep 0.4 && /usr/bin/open \"$1\"", "_", appPath]
        try? proc.run()
        NSApp.terminate(nil)
    }

    private func syncLocalConfigToCore() {
        let ud = UserDefaults.standard
        let savedWarn = ud.object(forKey: PrefKey.warnUsd) != nil ? currentWarnUsd : nil
        let savedLimit = ud.object(forKey: PrefKey.limitUsd) != nil ? currentLimitUsd : nil
        let savedKeepAwake = ud.object(forKey: PrefKey.keepAwake) != nil ? keepAwakeEnabled : nil

        // Read Keychain off the main thread so a SecurityAgent prompt never freezes the UI
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let mainKey = KeychainStore.load(account: KeychainStore.apiKeyAccount)
            let liveKey = KeychainStore.load(account: KeychainStore.liveApiKeyAccount)
            let mainMask = KeychainStore.mask(mainKey)
            let liveMask = KeychainStore.mask(liveKey)

            DispatchQueue.main.async {
                guard let self = self else { return }
                self.cachedApiKeyMask = mainMask
                self.cachedLiveKeyMask = liveMask
                if mainKey != nil || liveKey != nil || savedWarn != nil || savedLimit != nil || savedKeepAwake != nil {
                    self.postSettingsUpdate(
                        apiKey: mainKey,
                        liveApiKey: liveKey,
                        warnUsd: savedWarn,
                        limitUsd: savedLimit,
                        hybridDom: nil,
                        keepAwake: savedKeepAwake
                    )
                }
                if self.settingsWindow.isVisible {
                    self.pushSettingsState()
                }
            }
        }
    }

    private func pushSettingsState() {
        upgradeHotkeyTapIfPossible()
        let mainMask = cachedApiKeyMask
        let liveMask = cachedLiveKeyMask
        let micStatus = AudioEngine.microphoneAuthorizationStatus()
        let micStr: String
        switch micStatus {
        case .authorized: micStr = "authorized"
        case .notDetermined: micStr = "notDetermined"
        default: micStr = "denied"
        }
        let state: [String: Any] = [
            "connected": currentState != "disconnected",
            "hasApiKey": hasApiKey || !mainMask.isEmpty,
            "apiKeyMask": mainMask,
            "hasSeparateLiveKey": hasSeparateLiveKey || !liveMask.isEmpty,
            "liveKeyMask": liveMask,
            "monthlyUsd": currentMonthlyUsd,
            "warnUsd": currentWarnUsd,
            "limitUsd": currentLimitUsd,
            "voiceMuted": isVoiceOutputMuted,
            "keepAwake": keepAwakeEnabled,
            "permAx": axSensor.isAccessibilityTrusted(prompt: false),
            "permScreen": CGPreflightScreenCaptureAccess(),
            "permMic": micStr
        ]
        settingsWindow.render(state: state)
    }

    private func setupAudioEngine() {
        audioEngine.onInputLevel = { [weak self] level in
            guard let self = self else { return }
            self.currentInputLevel = level
            if self.isPttActive || self.isHandsFreeActive {
                self.pushPresenceState()
            }
        }
    }

    // MARK: - WebSocket Bridges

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
            self.currentStatusMessage = "준비 완료"
            self.syncLocalConfigToCore()
            self.syncAllUI()
            self.fetchHealthSnapshot()
        }

        bridge.onDisconnected = { [weak self] in
            guard let self = self else { return }
            self.killSwitch.setTaskActive(false)
            self.overlay.clearTarget()
            self.pendingApprovalRequestId = nil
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
            if !connected {
                self.voiceState = "disconnected"
                self.pendingPttReleaseFlush = false
                self.pendingVoiceConnectForPtt = false
                self.preRollChunks.removeAll()
                if self.isPttActive {
                    self.endPtt(sendAudioEnd: false)
                }
            }
            self.syncAllUI()
        }

        voiceBridge.onStatus = { [weak self] msg in
            guard let self = self else { return }
            if let st = msg.state { self.voiceState = st }
            if let ve = msg.videoEnabled { self.videoEnabled = ve }
            if let ka = msg.keepAwakeEnabled { self.keepAwakeEnabled = ka }
            if let hd = msg.hybridDomEnabled { self.hybridDomEnabled = hd }
            if let mu = msg.monthlyUsd { self.currentMonthlyUsd = mu }
            if let lu = msg.limitUsd { self.currentLimitUsd = lu }

            if self.voiceState == "active" {
                if self.pendingPttReleaseFlush {
                    self.pendingPttReleaseFlush = false
                    self.pendingVoiceConnectForPtt = false
                    self.flushPreRollChunks()
                    self.voiceBridge.sendAudioEnd()
                } else if self.pendingVoiceConnectForPtt && self.isPttActive {
                    self.pendingVoiceConnectForPtt = false
                    self.flushPreRollChunks()
                } else if self.pendingVoiceConnectForHandsFree && self.isHandsFreeActive {
                    self.pendingVoiceConnectForHandsFree = false
                    self.flushPreRollChunks()
                }
            } else if self.voiceState == "error" || self.voiceState == "blocked_budget" {
                self.pendingPttReleaseFlush = false
                self.pendingVoiceConnectForPtt = false
                self.pendingVoiceConnectForHandsFree = false
                self.preRollChunks.removeAll()
                if self.isPttActive {
                    self.endPtt(sendAudioEnd: false)
                }
            }

            self.syncAllUI()
        }

        voiceBridge.onAudioOut = { [weak self] base64Pcm24k in
            guard let self = self, !self.isVoiceOutputMuted else { return }
            self.audioEngine.enqueuePcm24k(base64: base64Pcm24k)
        }

        voiceBridge.onInterrupted = { [weak self] in
            self?.audioEngine.interruptPlayback()
        }

        voiceBridge.connect()
    }

    // MARK: - Core Messages

    private func handleCoreMessage(_ msg: CoreMessage) {
        switch msg.type {
        case "status":
            let st = msg.state ?? "idle"
            let monthly = msg.monthlyUsd ?? currentMonthlyUsd
            let limit = msg.limitUsd ?? currentLimitUsd
            currentMonthlyUsd = monthly
            currentLimitUsd = limit
            currentState = st
            currentStatusMessage = msg.message ?? st

            let isActive = (st == "running" || st == "waiting_approval")
            killSwitch.setTaskActive(isActive)
            if isActive {
                inputDriver.resetAbort()
            }
            if st != "waiting_approval" && pendingApprovalRequestId != nil && st == "idle" {
                pendingApprovalRequestId = nil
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
            let res = axSensor.inspectElement(atX: msg.x ?? 0, y: msg.y ?? 0)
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
                width: msg.width ?? 48,
                height: msg.height ?? 48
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
            pendingApprovalRequestId = reqId
            let rawIntent = (msg.intent ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawReason = (msg.reason ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let rawSummary = (msg.actionSummary ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !rawIntent.isEmpty {
                pendingApprovalTitle = rawIntent
                pendingApprovalReason = (!rawReason.isEmpty && rawReason != rawIntent) ? rawReason : ""
            } else if !rawReason.isEmpty {
                pendingApprovalTitle = rawReason
                pendingApprovalReason = rawSummary
            } else {
                pendingApprovalTitle = "실행을 승인할까요?"
                pendingApprovalReason = rawSummary
            }
            syncAllUI()

        case "task_finished":
            killSwitch.setTaskActive(false)
            overlay.clearTarget()
            pendingApprovalRequestId = nil
            currentState = "idle"
            currentStatusMessage = msg.summary ?? "준비 완료"
            syncAllUI()

        case "preview_ui":
            if msg.openSettings == true {
                settingsWindow.show()
            }
            if let previewMode = msg.mode {
                let previewLevel = Float(msg.level ?? (previewMode == "voice_active" ? 0.65 : 0.0))
                presencePanel.update(
                    mode: previewMode,
                    level: previewLevel,
                    handsFree: previewMode == "hands_free_standby",
                    approvalTitle: previewMode == "approval" ? "최종 결제 확정" : "",
                    approvalReason: previewMode == "approval" ? "되돌릴 수 없는 작업 확인" : ""
                )
            }

        default:
            break
        }
    }

    // MARK: - Dual Voice Hotkeys (⌥Space PTT & ⌥⇧Space Hands-Free)

    private func startHotkeyMonitors() {
        if installEventTap() {
            return
        }
        installFallbackMonitors()
    }

    private func installEventTap() -> Bool {
        if eventTap != nil {
            return true
        }
        let mask =
            (1 << CGEventType.keyDown.rawValue) |
            (1 << CGEventType.keyUp.rawValue) |
            (1 << CGEventType.flagsChanged.rawValue)

        let callback: CGEventTapCallBack = { _, type, event, userInfo in
            guard let refcon = userInfo else {
                return Unmanaged.passUnretained(event)
            }
            let delegate = Unmanaged<AppDelegate>.fromOpaque(refcon).takeUnretainedValue()
            if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
                if let tap = delegate.eventTap {
                    CGEvent.tapEnable(tap: tap, enable: true)
                }
                return Unmanaged.passUnretained(event)
            }
            if delegate.handleCGKeyEvent(type: type, event: event) {
                return nil
            }
            return Unmanaged.passUnretained(event)
        }

        let userInfo = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: CGEventMask(mask),
            callback: callback,
            userInfo: userInfo
        ) else {
            return false
        }

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        eventTap = tap
        eventTapSource = source
        return true
    }

    private func installFallbackMonitors() {
        if globalKeyMonitor != nil { return }
        globalKeyMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self] event in
            self?.handleKeyEvent(event)
        }
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self] event in
            let handled = self?.handleKeyEvent(event) ?? false
            return handled ? nil : event
        }
        globalFlagsMonitor = NSEvent.addGlobalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            self?.handleFlagsChanged(event)
        }
        localFlagsMonitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            self?.handleFlagsChanged(event)
            return event
        }
    }

    private func removeFallbackMonitors() {
        if let m = globalKeyMonitor { NSEvent.removeMonitor(m) }
        if let m = localKeyMonitor { NSEvent.removeMonitor(m) }
        if let m = globalFlagsMonitor { NSEvent.removeMonitor(m) }
        if let m = localFlagsMonitor { NSEvent.removeMonitor(m) }
        globalKeyMonitor = nil
        localKeyMonitor = nil
        globalFlagsMonitor = nil
        localFlagsMonitor = nil
    }

    private func upgradeHotkeyTapIfPossible() {
        guard eventTap == nil else { return }
        if installEventTap() {
            removeFallbackMonitors()
        }
    }

    private func stopHotkeyMonitors() {
        if let source = eventTapSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
            eventTapSource = nil
        }
        if let tap = eventTap {
            CFMachPortInvalidate(tap)
            eventTap = nil
        }
        removeFallbackMonitors()
    }

    private func handleCGKeyEvent(type: CGEventType, event: CGEvent) -> Bool {
        if type == .flagsChanged {
            if isPttActive && !event.flags.contains(.maskAlternate) {
                DispatchQueue.main.async { [weak self] in
                    self?.endPtt()
                }
            }
            return false
        }

        let keyCode = UInt16(event.getIntegerValueField(.keyboardEventKeycode))
        let isRepeat = event.getIntegerValueField(.keyboardEventAutorepeat) != 0

        if pendingApprovalRequestId != nil && type == .keyDown && !isRepeat {
            if keyCode == 36 { // Return
                DispatchQueue.main.async { [weak self] in
                    self?.resolvePendingApproval(approved: true)
                }
                return true
            }
            if keyCode == 53 { // Escape
                DispatchQueue.main.async { [weak self] in
                    self?.resolvePendingApproval(approved: false)
                }
                return true
            }
        }

        guard keyCode == 49 else { return false } // Space

        if type == .keyDown {
            let flags = event.flags
            let hasOption = flags.contains(.maskAlternate)
            let hasShift = flags.contains(.maskShift)
            let hasCmdOrCtrl = flags.contains(.maskCommand) || flags.contains(.maskControl)

            if isPttActive && isRepeat {
                return true
            }
            guard hasOption && !hasCmdOrCtrl else { return false }

            if hasShift {
                if !isRepeat {
                    DispatchQueue.main.async { [weak self] in
                        self?.toggleHandsFreeMode()
                    }
                }
                return true
            }

            if !isHandsFreeActive {
                if !isRepeat && !isPttActive {
                    DispatchQueue.main.async { [weak self] in
                        self?.beginPtt()
                    }
                }
                return true
            }
        }

        if type == .keyUp && isPttActive {
            DispatchQueue.main.async { [weak self] in
                self?.endPtt()
            }
            return true
        }

        return false
    }

    @discardableResult
    private func handleKeyEvent(_ event: NSEvent) -> Bool {
        // Inline approval keyboard shortcuts (Enter = approve, Esc = cancel)
        if pendingApprovalRequestId != nil && event.type == .keyDown && !event.isARepeat {
            if event.keyCode == 36 { // Return
                DispatchQueue.main.async { [weak self] in
                    self?.resolvePendingApproval(approved: true)
                }
                return true
            }
            if event.keyCode == 53 { // Escape
                DispatchQueue.main.async { [weak self] in
                    self?.resolvePendingApproval(approved: false)
                }
                return true
            }
        }

        // Space keyCode = 49
        guard event.keyCode == 49 else { return false }

        if event.type == .keyDown {
            let flags = event.modifierFlags
            let hasOption = flags.contains(.option)
            let hasShift = flags.contains(.shift)
            let hasCmdOrCtrl = flags.contains(.command) || flags.contains(.control)
            guard hasOption && !hasCmdOrCtrl else { return false }

            // ⌥⇧Space: toggle Hands-Free always-listening mode
            if hasShift {
                if !event.isARepeat {
                    DispatchQueue.main.async { [weak self] in
                        self?.toggleHandsFreeMode()
                    }
                }
                return true
            }

            // ⌥Space (without Shift): hold-to-talk PTT (ignored while Hands-Free is already ON)
            if !isHandsFreeActive {
                if !event.isARepeat && !isPttActive {
                    DispatchQueue.main.async { [weak self] in
                        self?.beginPtt()
                    }
                }
                return true
            }
        }

        if event.type == .keyUp && isPttActive {
            DispatchQueue.main.async { [weak self] in
                self?.endPtt()
            }
            return true
        }

        return false
    }

    private func handleFlagsChanged(_ event: NSEvent) {
        if isPttActive && !event.modifierFlags.contains(.option) {
            DispatchQueue.main.async { [weak self] in
                self?.endPtt()
            }
        }
    }

    // MARK: - Voice Capture Modes (PTT & Zero-Cost Hands-Free)

    private func ensureMicrophonePermission(onAuthorized: @escaping () -> Void) {
        let status = AudioEngine.microphoneAuthorizationStatus()
        switch status {
        case .authorized:
            onAuthorized()
        case .notDetermined:
            AudioEngine.requestMicrophoneAccess { granted in
                if granted {
                    onAuthorized()
                }
            }
        case .denied, .restricted:
            currentStatusMessage = "마이크 권한 허용 필요"
            syncAllUI()
        @unknown default:
            break
        }
    }

    private func beginPtt() {
        guard !isPttActive, !isHandsFreeActive else { return }
        ensureMicrophonePermission { [weak self] in
            guard let self = self, !self.isPttActive, !self.isHandsFreeActive else { return }
            self.isPttActive = true
            self.isVoiceEntering = true
            self.pendingPttReleaseFlush = false
            self.preRollChunks.removeAll()

            if self.voiceState != "active" {
                self.pendingVoiceConnectForPtt = true
                self.voiceBridge.startLive(videoEnabled: self.videoEnabled)
            } else {
                self.pendingVoiceConnectForPtt = false
            }

            let started = self.audioEngine.startCapture { [weak self] chunk, level in
                self?.handleCapturedAudioChunk(chunk: chunk, level: level)
            }
            if !started {
                self.isPttActive = false
                self.isVoiceEntering = false
                self.pendingVoiceConnectForPtt = false
                self.pendingPttReleaseFlush = false
                self.currentStatusMessage = "마이크 장치 열기 실패"
            }
            self.syncAllUI()
        }
    }

    private func endPtt(sendAudioEnd: Bool = true) {
        guard isPttActive else { return }
        isPttActive = false
        isVoiceEntering = false
        currentInputLevel = 0.0
        speechReleaseWorkItem?.cancel()
        speechReleaseWorkItem = nil

        if sendAudioEnd && pendingVoiceConnectForPtt && voiceState != "active" {
            // Live socket is still connecting — preserve captured audio and flush once active
            pendingPttReleaseFlush = true
            audioEngine.stopCapture(flushRemaining: true)
            syncAllUI()
            return
        }

        pendingPttReleaseFlush = false
        pendingVoiceConnectForPtt = false
        audioEngine.stopCapture(flushRemaining: sendAudioEnd)
        preRollChunks.removeAll()
        if sendAudioEnd {
            voiceBridge.sendAudioEnd()
        }
        syncAllUI()
    }

    private func toggleHandsFreeMode() {
        if isHandsFreeActive {
            disableHandsFreeMode()
        } else {
            enableHandsFreeMode()
        }
    }

    private func enableHandsFreeMode() {
        if isPttActive {
            endPtt(sendAudioEnd: false)
        }
        ensureMicrophonePermission { [weak self] in
            guard let self = self else { return }
            self.isHandsFreeActive = true
            self.isVoiceEntering = false
            self.currentInputLevel = 0.0
            self.preRollChunks.removeAll()

            let started = self.audioEngine.startCapture { [weak self] chunk, level in
                self?.handleCapturedAudioChunk(chunk: chunk, level: level)
            }
            if !started {
                self.isHandsFreeActive = false
                self.currentStatusMessage = "마이크 장치 열기 실패"
            }
            self.syncAllUI()
        }
    }

    private func disableHandsFreeMode() {
        guard isHandsFreeActive else { return }
        isHandsFreeActive = false
        pendingVoiceConnectForHandsFree = false
        isVoiceEntering = false
        currentInputLevel = 0.0
        speechReleaseWorkItem?.cancel()
        speechReleaseWorkItem = nil
        preRollChunks.removeAll()
        audioEngine.stopCapture(flushRemaining: false)
        voiceBridge.sendAudioEnd()
        if voiceState == "active" || voiceState == "connecting" {
            voiceBridge.stopLive(reason: "hands_free_off")
        }
        syncAllUI()
    }

    private func handleCapturedAudioChunk(chunk: String, level: Float) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }

            if level >= 0.05 {
                self.isVoiceEntering = true
                self.speechReleaseWorkItem?.cancel()
                let releaseItem = DispatchWorkItem { [weak self] in
                    guard let self = self else { return }
                    if !self.isPttActive {
                        self.isVoiceEntering = false
                        self.pushPresenceState()
                    }
                }
                self.speechReleaseWorkItem = releaseItem
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.75, execute: releaseItem)
            }

            if self.isPttActive {
                if self.voiceState == "active" {
                    self.voiceBridge.sendAudio(base64Pcm16k: chunk)
                } else {
                    self.appendPreRoll(chunk, limit: self.maxPttPreRollChunks)
                }
                self.pushPresenceState()
                return
            }

            if self.pendingPttReleaseFlush && self.voiceState != "active" {
                self.appendPreRoll(chunk, limit: self.maxPttPreRollChunks)
                return
            }

            if self.isHandsFreeActive {
                if self.voiceState == "active" {
                    self.voiceBridge.sendAudio(base64Pcm16k: chunk)
                } else {
                    // Keep 500ms pre-roll while paused_idle so zero API cost during silence!
                    self.appendPreRoll(chunk, limit: self.maxPreRollChunks)
                    if level >= 0.055 && !self.pendingVoiceConnectForHandsFree && self.voiceState != "connecting" {
                        self.pendingVoiceConnectForHandsFree = true
                        self.voiceBridge.startLive(videoEnabled: self.videoEnabled)
                    }
                }
                self.pushPresenceState()
            }
        }
    }

    private func appendPreRoll(_ chunk: String, limit: Int) {
        preRollChunks.append(chunk)
        if preRollChunks.count > limit {
            preRollChunks.removeFirst(preRollChunks.count - limit)
        }
    }

    private func flushPreRollChunks() {
        let chunks = preRollChunks
        preRollChunks.removeAll()
        for c in chunks {
            voiceBridge.sendAudio(base64Pcm16k: c)
        }
    }

    // MARK: - Inline Approval Resolution

    private func resolvePendingApproval(approved: Bool) {
        guard let reqId = pendingApprovalRequestId else { return }
        pendingApprovalRequestId = nil
        pendingApprovalTitle = ""
        pendingApprovalReason = ""
        bridge.send(ApprovalResponsePayload(requestId: reqId, approved: approved))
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
                if let hk = snap.hasApiKey { self.hasApiKey = hk }
                if let hsl = snap.hasSeparateLiveKey { self.hasSeparateLiveKey = hsl }
                if let mu = snap.monthlyUsd { self.currentMonthlyUsd = mu }
                if let wu = snap.warnUsd { self.currentWarnUsd = wu }
                if let lu = snap.limitUsd { self.currentLimitUsd = lu }
                self.syncAllUI()
                if !self.hasApiKey && self.cachedApiKeyMask.isEmpty && !self.didAutoPromptSettings {
                    self.didAutoPromptSettings = true
                    self.settingsWindow.show()
                }
            }
        }.resume()
    }

    private func postSettingsUpdate(
        apiKey: String? = nil,
        liveApiKey: String? = nil,
        warnUsd: Double? = nil,
        limitUsd: Double? = nil,
        hybridDom: Bool? = nil,
        keepAwake: Bool? = nil
    ) {
        guard let url = URL(string: "http://127.0.0.1:4789/settings"),
              let body = try? JSONEncoder().encode(CoreSettingsUpdatePayload(
                  keepAwakeEnabled: keepAwake,
                  hybridDomEnabled: hybridDom,
                  apiKey: apiKey,
                  liveApiKey: liveApiKey,
                  warnUsd: warnUsd,
                  limitUsd: limitUsd
              )) else {
            return
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = body
        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            self?.fetchHealthSnapshot()
        }.resume()
    }

    private func handleKillSwitch(reason: String) {
        inputDriver.cancelPending()
        audioEngine.interruptPlayback()
        overlay.clearTarget()
        pendingApprovalRequestId = nil
        currentState = "idle"
        currentStatusMessage = "중단됨 (\(reason))"
        bridge.send(KillSwitchPayload(reason: reason))
        syncAllUI()
    }

    // MARK: - UI Sync

    private func pushPresenceState() {
        let mode: String
        let level: Float
        if pendingApprovalRequestId != nil {
            mode = "approval"
            level = 0.0
        } else if isPttActive || (isHandsFreeActive && isVoiceEntering) {
            mode = "voice_active"
            level = isPttActive ? max(0.18, currentInputLevel) : currentInputLevel
        } else if isHandsFreeActive {
            mode = "hands_free_standby"
            level = 0.0
        } else if currentState == "running" {
            mode = "acting"
            level = 0.0
        } else {
            mode = "idle"
            level = 0.0
        }

        presencePanel.update(
            mode: mode,
            level: level,
            handsFree: isHandsFreeActive,
            approvalTitle: pendingApprovalTitle,
            approvalReason: pendingApprovalReason
        )
    }

    private func syncAllUI() {
        DispatchQueue.main.async {
            let costText = String(format: "$%.2f / $%.2f", self.currentMonthlyUsd, self.currentLimitUsd)
            let truncated = self.currentStatusMessage.count > 28
                ? String(self.currentStatusMessage.prefix(28)) + "..."
                : self.currentStatusMessage
            self.statusSummaryItem.title = "상태: \(truncated) · \(costText)"
            self.handsFreeMenuItem.state = self.isHandsFreeActive ? .on : .off
            self.stopMenuItem.isEnabled = (self.currentState == "running" || self.pendingApprovalRequestId != nil)

            self.updateMenuBarIcon()
            self.pushPresenceState()
            if self.settingsWindow.isVisible {
                self.pushSettingsState()
            }
        }
    }

    // MARK: - Menu Selectors

    @objc private func openSettingsWindow() {
        settingsWindow.show()
    }

    @objc private func toggleHandsFreeFromMenu() {
        toggleHandsFreeMode()
    }

    @objc private func stopFromMenu() {
        handleKillSwitch(reason: "menu_stop")
    }

    @objc private func quitApp() {
        NSApp.terminate(nil)
    }
}

let app = NSApplication.shared
let delegate = AppDelegate()
app.delegate = delegate
app.run()
