import AppKit
import CoreGraphics

final class KillSwitch {
    private var globalKeyMonitor: Any?
    private var localKeyMonitor: Any?
    private var globalMouseMonitor: Any?

    private var lastEscTime: TimeInterval = 0
    private var lastAgentMoveTime: TimeInterval = 0
    private var lastAgentTarget: CGPoint?
    private var isTaskActive: Bool = false
    private var isPausedForApproval: Bool = false
    private var isInputLocked: Bool = false

    private let onKill: (String) -> Void

    init(onKill: @escaping (String) -> Void) {
        self.onKill = onKill
    }

    func start() {
        globalKeyMonitor = NSEvent.addGlobalMonitorForEvents(matching: .keyDown) { [weak self] event in
            self?.handleKeyDown(event)
        }
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: .keyDown) { [weak self] event in
            self?.handleKeyDown(event)
            return event
        }
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: .mouseMoved) { [weak self] _ in
            self?.handleMouseMoved()
        }
    }

    func stop() {
        if let m = globalKeyMonitor { NSEvent.removeMonitor(m) }
        if let m = localKeyMonitor { NSEvent.removeMonitor(m) }
        if let m = globalMouseMonitor { NSEvent.removeMonitor(m) }
        globalKeyMonitor = nil
        localKeyMonitor = nil
        globalMouseMonitor = nil
    }

    func setTaskActive(_ active: Bool) {
        isTaskActive = active
        if !active {
            lastAgentTarget = nil
            isPausedForApproval = false
        }
    }

    func setPausedForApproval(_ paused: Bool) {
        isPausedForApproval = paused
        lastAgentTarget = nil
    }

    func setInputLocked(_ locked: Bool) {
        isInputLocked = locked
    }

    func markAgentMotion(targetPoint: CGPoint) {
        lastAgentMoveTime = Date().timeIntervalSince1970
        lastAgentTarget = targetPoint
    }

    private func handleKeyDown(_ event: NSEvent) {
        // Esc keyCode is 53
        guard event.keyCode == 53 else { return }
        guard isTaskActive, !isPausedForApproval else {
            lastEscTime = 0
            return
        }
        let now = Date().timeIntervalSince1970
        if now - lastEscTime <= 0.6 {
            lastEscTime = 0
            triggerKill("esc_double_tap")
        } else {
            lastEscTime = now
        }
    }

    private func handleMouseMoved() {
        guard isTaskActive, !isPausedForApproval, !isInputLocked else { return }
        let now = Date().timeIntervalSince1970
        // Grace period so synthetic CGEvent mouse moves do not self-trigger
        if now - lastAgentMoveTime < 0.18 {
            return
        }
        guard let target = lastAgentTarget else { return }
        let currentCG = CGEvent(source: nil)?.location ?? .zero
        let dx = currentCG.x - target.x
        let dy = currentCG.y - target.y
        let distance = sqrt(dx * dx + dy * dy)
        if distance > 45.0 {
            lastAgentTarget = nil
            triggerKill("mouse_moved")
        }
    }

    private func triggerKill(_ reason: String) {
        DispatchQueue.main.async {
            self.isTaskActive = false
            self.onKill(reason)
        }
    }
}
