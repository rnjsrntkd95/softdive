import AppKit
import CoreGraphics

final class KillSwitch {
    private var globalKeyMonitor: Any?
    private var localKeyMonitor: Any?

    private var lastEscTime: TimeInterval = 0
    private var lastAgentMoveTime: TimeInterval = 0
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
    }

    func stop() {
        if let m = globalKeyMonitor { NSEvent.removeMonitor(m) }
        if let m = localKeyMonitor { NSEvent.removeMonitor(m) }
        globalKeyMonitor = nil
        localKeyMonitor = nil
    }

    func setTaskActive(_ active: Bool) {
        isTaskActive = active
        if !active {
            isPausedForApproval = false
        }
    }

    func setPausedForApproval(_ paused: Bool) {
        isPausedForApproval = paused
    }

    func setInputLocked(_ locked: Bool) {
        isInputLocked = locked
    }

    func markAgentMotion(targetPoint: CGPoint) {
        lastAgentMoveTime = Date().timeIntervalSince1970
    }

    func isRecentAgentMotion(windowSec: TimeInterval = 0.22) -> Bool {
        return (Date().timeIntervalSince1970 - lastAgentMoveTime) < windowSec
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

    private func triggerKill(_ reason: String) {
        DispatchQueue.main.async {
            self.isTaskActive = false
            self.onKill(reason)
        }
    }
}
