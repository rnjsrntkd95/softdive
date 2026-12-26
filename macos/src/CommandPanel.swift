import AppKit
import Foundation

private final class FloatingDockPanel: NSPanel {
    override var canBecomeKey: Bool { return true }
    override var canBecomeMain: Bool { return false }
    var onCancel: (() -> Void)?

    override func cancelOperation(_ sender: Any?) {
        onCancel?()
    }
}

final class CommandPanel: NSObject, NSTextFieldDelegate {
    private var panel: FloatingDockPanel!
    private var statusDot: NSView!
    private var statusLabel: NSTextField!
    private var budgetLabel: NSTextField!
    private var promptField: NSTextField!
    private var runButton: NSButton!
    private var stopButton: NSButton!
    private var pttButton: NSButton!
    private var levelTrack: NSView!
    private var levelFill: NSView!
    private var transcriptLabel: NSTextField!
    private var hybridDomCheckbox: NSButton!
    private var keepAwakeCheckbox: NSButton!
    private var videoCheckbox: NSButton!
    private var hintLabel: NSTextField!

    var onSubmitPrompt: ((String) -> Void)?
    var onStopTask: (() -> Void)?
    var onTogglePtt: (() -> Void)?
    var onToggleHybridDom: ((Bool) -> Void)?
    var onToggleKeepAwake: ((Bool) -> Void)?
    var onToggleVideo: ((Bool) -> Void)?

    private let panelWidth: CGFloat = 540
    private let panelHeight: CGFloat = 172

    override init() {
        super.init()
        buildPanel()
    }

    private func buildPanel() {
        let p = FloatingDockPanel(
            contentRect: NSRect(x: 0, y: 0, width: panelWidth, height: panelHeight),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false
        )
        p.onCancel = { [weak self] in
            self?.hide()
        }
        p.isMovableByWindowBackground = true
        p.isReleasedWhenClosed = false
        p.isOpaque = false
        p.backgroundColor = .clear
        p.level = .floating
        p.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary]
        p.hasShadow = true

        let visual = NSVisualEffectView(frame: NSRect(x: 0, y: 0, width: panelWidth, height: panelHeight))
        visual.material = .hudWindow
        visual.blendingMode = .behindWindow
        visual.state = .active
        visual.wantsLayer = true
        visual.layer?.cornerRadius = 14
        visual.layer?.masksToBounds = true
        visual.layer?.borderWidth = 1
        visual.layer?.borderColor = NSColor.white.withAlphaComponent(0.14).cgColor

        // Row 1: Header (status dot + title + monospaced budget readout + close button)
        let dot = NSView(frame: NSRect(x: 16, y: panelHeight - 28, width: 8, height: 8))
        dot.wantsLayer = true
        dot.layer?.cornerRadius = 4
        dot.layer?.backgroundColor = NSColor(calibratedRed: 0.56, green: 0.60, blue: 0.66, alpha: 1.0).cgColor
        visual.addSubview(dot)

        let titleLbl = NSTextField(labelWithString: "Softdive · 연결 대기")
        titleLbl.frame = NSRect(x: 31, y: panelHeight - 33, width: 300, height: 18)
        titleLbl.font = NSFont.systemFont(ofSize: 13.0, weight: .semibold)
        titleLbl.textColor = .labelColor
        titleLbl.lineBreakMode = .byTruncatingTail
        visual.addSubview(titleLbl)

        let budgetLbl = NSTextField(labelWithString: "$0.00 / $35.00")
        budgetLbl.frame = NSRect(x: panelWidth - 188, y: panelHeight - 33, width: 144, height: 18)
        budgetLbl.font = NSFont.monospacedDigitSystemFont(ofSize: 12.0, weight: .medium)
        budgetLbl.textColor = .secondaryLabelColor
        budgetLbl.alignment = .right
        visual.addSubview(budgetLbl)

        let closeBtn = NSButton(frame: NSRect(x: panelWidth - 36, y: panelHeight - 34, width: 20, height: 20))
        closeBtn.isBordered = false
        closeBtn.bezelStyle = .inline
        closeBtn.target = self
        closeBtn.action = #selector(handleCloseClicked)
        closeBtn.title = ""
        closeBtn.contentTintColor = .secondaryLabelColor
        if let closeSym = NSImage(systemSymbolName: "xmark.circle.fill", accessibilityDescription: "닫기") {
            closeSym.isTemplate = true
            closeBtn.image = closeSym
        } else {
            closeBtn.title = "×"
        }
        visual.addSubview(closeBtn)

        // Row 2: Input field + Run + Stop + PTT Voice
        let row2Y = panelHeight - 78
        let field = NSTextField(frame: NSRect(x: 16, y: row2Y, width: 288, height: 32))
        field.placeholderString = "명령을 입력하세요 (Enter 실행 · ⌥Space 말하기)"
        field.font = NSFont.systemFont(ofSize: 13.0)
        field.bezelStyle = .roundedBezel
        field.focusRingType = .default
        field.delegate = self
        visual.addSubview(field)

        let runBtn = NSButton(title: "실행", target: self, action: #selector(handleRunClicked))
        runBtn.frame = NSRect(x: 312, y: row2Y + 1, width: 60, height: 30)
        runBtn.bezelStyle = .rounded
        runBtn.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        runBtn.keyEquivalent = "\r"
        visual.addSubview(runBtn)

        let stopBtn = NSButton(title: "중단", target: self, action: #selector(handleStopClicked))
        stopBtn.frame = NSRect(x: 378, y: row2Y + 1, width: 60, height: 30)
        stopBtn.bezelStyle = .rounded
        stopBtn.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        stopBtn.isEnabled = false
        visual.addSubview(stopBtn)

        let pttBtn = NSButton(title: "음성", target: self, action: #selector(handlePttClicked))
        pttBtn.frame = NSRect(x: 444, y: row2Y + 1, width: 80, height: 30)
        pttBtn.bezelStyle = .rounded
        pttBtn.font = NSFont.systemFont(ofSize: 12.5, weight: .medium)
        pttBtn.imagePosition = .imageLeading
        if let sym = NSImage(systemSymbolName: "mic.fill", accessibilityDescription: "음성") {
            sym.isTemplate = true
            pttBtn.image = sym
        }
        visual.addSubview(pttBtn)

        // Row 3: Live mic level bar + transcript line
        let track = NSView(frame: NSRect(x: 16, y: panelHeight - 94, width: panelWidth - 32, height: 3))
        track.wantsLayer = true
        track.layer?.cornerRadius = 1.5
        track.layer?.backgroundColor = NSColor.labelColor.withAlphaComponent(0.10).cgColor
        visual.addSubview(track)

        let fill = NSView(frame: NSRect(x: 0, y: 0, width: 0, height: 3))
        fill.wantsLayer = true
        fill.layer?.cornerRadius = 1.5
        fill.layer?.backgroundColor = NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0).cgColor
        track.addSubview(fill)

        let transcriptLbl = NSTextField(labelWithString: "옵션+스페이스(⌥Space)를 길게 눌러 음성으로 지시할 수 있습니다.")
        transcriptLbl.frame = NSRect(x: 16, y: panelHeight - 122, width: panelWidth - 32, height: 20)
        transcriptLbl.font = NSFont.systemFont(ofSize: 12.0)
        transcriptLbl.textColor = .secondaryLabelColor
        transcriptLbl.lineBreakMode = .byTruncatingTail
        visual.addSubview(transcriptLbl)

        // Subtle divider above toggles
        let divider = NSBox(frame: NSRect(x: 16, y: 42, width: panelWidth - 32, height: 1))
        divider.boxType = .separator
        visual.addSubview(divider)

        // Row 4: Quick settings toggles + hint
        let domChk = NSButton(checkboxWithTitle: "DOM 고속 모드", target: self, action: #selector(handleHybridDomToggled))
        domChk.frame = NSRect(x: 14, y: 12, width: 118, height: 22)
        domChk.font = NSFont.systemFont(ofSize: 12.0)
        visual.addSubview(domChk)

        let awakeChk = NSButton(checkboxWithTitle: "잠금 방지", target: self, action: #selector(handleKeepAwakeToggled))
        awakeChk.frame = NSRect(x: 138, y: 12, width: 86, height: 22)
        awakeChk.font = NSFont.systemFont(ofSize: 12.0)
        visual.addSubview(awakeChk)

        let videoChk = NSButton(checkboxWithTitle: "1 FPS 화면 공유", target: self, action: #selector(handleVideoToggled))
        videoChk.frame = NSRect(x: 230, y: 12, width: 128, height: 22)
        videoChk.font = NSFont.systemFont(ofSize: 12.0)
        visual.addSubview(videoChk)

        let hint = NSTextField(labelWithString: "⌥Space 말하기 · Esc×2 중단")
        hint.frame = NSRect(x: panelWidth - 178, y: 14, width: 162, height: 18)
        hint.font = NSFont.systemFont(ofSize: 11.5)
        hint.textColor = .secondaryLabelColor
        hint.alignment = .right
        visual.addSubview(hint)

        p.contentView = visual

        self.panel = p
        self.statusDot = dot
        self.statusLabel = titleLbl
        self.budgetLabel = budgetLbl
        self.promptField = field
        self.runButton = runBtn
        self.stopButton = stopBtn
        self.pttButton = pttBtn
        self.levelTrack = track
        self.levelFill = fill
        self.transcriptLabel = transcriptLbl
        self.hybridDomCheckbox = domChk
        self.keepAwakeCheckbox = awakeChk
        self.videoCheckbox = videoChk
        self.hintLabel = hint
    }

    func showAndFocus() {
        NSApp.activate(ignoringOtherApps: true)
        panel.center()
        panel.makeKeyAndOrderFront(nil)
        panel.makeFirstResponder(promptField)
    }

    func hide() {
        panel.orderOut(nil)
    }

    func updateState(
        taskState: String,
        voiceState: String,
        isPttListening: Bool,
        statusMessage: String,
        monthlyUsd: Double,
        limitUsd: Double
    ) {
        DispatchQueue.main.async {
            let costStr = String(format: "$%.2f / $%.2f", monthlyUsd, limitUsd)
            self.budgetLabel.stringValue = costStr

            let dotColor: NSColor
            let titlePrefix: String
            if isPttListening {
                dotColor = NSColor(calibratedRed: 0.96, green: 0.25, blue: 0.37, alpha: 1.0)
                titlePrefix = "듣는 중"
                self.pttButton.title = "종료"
                if let sym = NSImage(systemSymbolName: "waveform", accessibilityDescription: "듣는 중") {
                    sym.isTemplate = true
                    self.pttButton.image = sym
                }
                self.levelFill.layer?.backgroundColor = dotColor.cgColor
            } else if taskState == "waiting_approval" {
                dotColor = NSColor(calibratedRed: 0.96, green: 0.65, blue: 0.14, alpha: 1.0)
                titlePrefix = "승인 대기"
                self.resetPttButtonAppearance()
            } else if taskState == "running" {
                dotColor = NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0)
                titlePrefix = "실행 중"
                self.resetPttButtonAppearance()
            } else if voiceState == "active" {
                dotColor = NSColor(calibratedRed: 0.06, green: 0.73, blue: 0.51, alpha: 1.0)
                titlePrefix = "음성 활성"
                self.resetPttButtonAppearance()
            } else if voiceState == "connecting" {
                dotColor = NSColor(calibratedRed: 0.38, green: 0.65, blue: 0.98, alpha: 1.0)
                titlePrefix = "음성 연결 중"
                self.resetPttButtonAppearance()
            } else if taskState == "disconnected" {
                dotColor = NSColor(calibratedRed: 0.56, green: 0.60, blue: 0.66, alpha: 1.0)
                titlePrefix = "코어 연결 대기"
                self.resetPttButtonAppearance()
            } else if taskState == "stopped" || taskState == "error" {
                dotColor = NSColor(calibratedRed: 0.90, green: 0.34, blue: 0.34, alpha: 1.0)
                titlePrefix = "중단됨"
                self.resetPttButtonAppearance()
            } else {
                dotColor = NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0)
                titlePrefix = "준비 완료"
                self.resetPttButtonAppearance()
            }

            self.statusDot.layer?.backgroundColor = dotColor.cgColor
            let trimmedMsg = statusMessage.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmedMsg.isEmpty || trimmedMsg == taskState {
                self.statusLabel.stringValue = "Softdive · \(titlePrefix)"
            } else {
                self.statusLabel.stringValue = "Softdive · \(titlePrefix) · \(trimmedMsg)"
            }

            let isActive = (taskState == "running" || taskState == "waiting_approval")
            self.stopButton.isEnabled = isActive
            self.runButton.isEnabled = (taskState != "disconnected")
        }
    }

    func updateSettings(hybridDom: Bool, keepAwake: Bool, video: Bool) {
        DispatchQueue.main.async {
            self.hybridDomCheckbox.state = hybridDom ? .on : .off
            self.keepAwakeCheckbox.state = keepAwake ? .on : .off
            self.videoCheckbox.state = video ? .on : .off
        }
    }

    func updateTranscript(_ text: String) {
        DispatchQueue.main.async {
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            if !trimmed.isEmpty {
                self.transcriptLabel.stringValue = trimmed
            }
        }
    }

    func updateAudioLevel(_ level: Float) {
        DispatchQueue.main.async {
            let clamped = CGFloat(max(0.0, min(1.0, level)))
            let maxW = self.levelTrack.bounds.width
            let w = clamped > 0.01 ? max(4, maxW * clamped) : 0
            self.levelFill.frame = NSRect(x: 0, y: 0, width: w, height: 3)
            self.levelFill.alphaValue = clamped > 0.01 ? 1.0 : 0.0
        }
    }

    private func resetPttButtonAppearance() {
        pttButton.title = "음성"
        if let sym = NSImage(systemSymbolName: "mic.fill", accessibilityDescription: "음성") {
            sym.isTemplate = true
            pttButton.image = sym
        }
        levelFill.layer?.backgroundColor = NSColor(calibratedRed: 0.08, green: 0.72, blue: 0.65, alpha: 1.0).cgColor
    }

    @objc private func handleCloseClicked() {
        hide()
    }

    @objc private func handleRunClicked() {
        let text = promptField.stringValue.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return }
        promptField.stringValue = ""
        onSubmitPrompt?(text)
    }

    @objc private func handleStopClicked() {
        onStopTask?()
    }

    @objc private func handlePttClicked() {
        onTogglePtt?()
    }

    @objc private func handleHybridDomToggled() {
        onToggleHybridDom?(hybridDomCheckbox.state == .on)
    }

    @objc private func handleKeepAwakeToggled() {
        onToggleKeepAwake?(keepAwakeCheckbox.state == .on)
    }

    @objc private func handleVideoToggled() {
        onToggleVideo?(videoCheckbox.state == .on)
    }
}
