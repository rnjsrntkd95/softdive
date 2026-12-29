import AppKit
import CoreGraphics
import Foundation

final class InputDriver {
    static let agentEventTag: Int64 = 0x5344_4956_4501

    private let killSwitch: KillSwitch
    private let queue = DispatchQueue(label: "com.smallstudio.softdive.input", qos: .userInteractive)
    private let appOpener: AppOpener
    private var abortFlag = false

    // Events inherit modifiers left over from an earlier shortcut, which turns typing into shortcuts and clicks into Cmd+clicks.
    private func postAgentEvent(_ event: CGEvent, flags: CGEventFlags = []) {
        event.flags = flags
        event.setIntegerValueField(.eventSourceUserData, value: InputDriver.agentEventTag)
        event.post(tap: .cghidEventTap)
    }

    init(killSwitch: KillSwitch, appOpener: AppOpener) {
        self.killSwitch = killSwitch
        self.appOpener = appOpener
    }

    func resetAbort() {
        abortFlag = false
    }

    func cancelPending() {
        abortFlag = true
    }

    func execute(action: String, params: ActionParams?, completion: @escaping (Bool, String?) -> Void) {
        queue.async {
            if self.abortFlag {
                completion(false, "aborted_by_kill_switch")
                return
            }

            let p = params
            switch action {
            case "click":
                guard let x = p?.x, let y = p?.y else {
                    completion(false, "missing_coordinates")
                    return
                }
                self.click(at: CGPoint(x: x, y: y), button: .left, clickCount: 1)
                completion(true, nil)

            case "double_click":
                guard let x = p?.x, let y = p?.y else {
                    completion(false, "missing_coordinates")
                    return
                }
                self.click(at: CGPoint(x: x, y: y), button: .left, clickCount: 2)
                completion(true, nil)

            case "right_click":
                guard let x = p?.x, let y = p?.y else {
                    completion(false, "missing_coordinates")
                    return
                }
                self.click(at: CGPoint(x: x, y: y), button: .right, clickCount: 1)
                completion(true, nil)

            case "move":
                guard let x = p?.x, let y = p?.y else {
                    completion(false, "missing_coordinates")
                    return
                }
                self.moveCursor(to: CGPoint(x: x, y: y))
                completion(true, nil)

            case "drag":
                guard let x = p?.x, let y = p?.y, let endX = p?.endX, let endY = p?.endY else {
                    completion(false, "missing_drag_coordinates")
                    return
                }
                let ok = self.dragStroke(from: CGPoint(x: x, y: y), to: CGPoint(x: endX, y: endY))
                completion(ok, ok ? nil : "aborted_by_kill_switch")

            case "draw_path":
                guard let pts = p?.path, pts.count >= 2 else {
                    completion(false, "path_requires_at_least_2_points")
                    return
                }
                let cgPoints = pts.map { CGPoint(x: $0.x, y: $0.y) }
                let ok = self.drawPolyline(points: cgPoints)
                completion(ok, ok ? nil : "aborted_by_kill_switch")

            case "type":
                if let x = p?.x, let y = p?.y {
                    self.click(at: CGPoint(x: x, y: y), button: .left, clickCount: 1)
                    usleep(60_000)
                }
                if self.abortFlag {
                    completion(false, "aborted_by_kill_switch")
                    return
                }
                if p?.clearBeforeTyping == true {
                    self.sendKeyCombo("cmd+a")
                    usleep(30_000)
                    self.sendVirtualKey(51, flags: []) // Delete
                    usleep(30_000)
                }
                if let text = p?.text, !text.isEmpty {
                    self.typeUnicode(text)
                }
                if p?.pressEnter == true && !self.abortFlag {
                    usleep(40_000)
                    self.sendVirtualKey(36, flags: []) // Return
                }
                completion(!self.abortFlag, self.abortFlag ? "aborted_by_kill_switch" : nil)

            case "key_combo":
                let combo = p?.keys ?? ""
                let ok = self.sendKeyCombo(combo)
                completion(ok, ok ? nil : "unsupported_key_combo: \(combo)")

            case "scroll":
                if let x = p?.x, let y = p?.y {
                    self.moveCursor(to: CGPoint(x: x, y: y))
                }
                let dir = p?.direction ?? "down"
                let mag = Int32(max(10, min(1200, p?.magnitude ?? 300)))
                self.scroll(direction: dir, magnitude: mag)
                completion(true, nil)

            case "open":
                let failure = self.appOpener.open(app: p?.app, url: p?.url, isAborted: { self.abortFlag })
                completion(failure == nil, failure)

            case "wait":
                let ms = max(50, min(5000, p?.durationMs ?? 500))
                let slice = 50
                var elapsed = 0
                while elapsed < ms {
                    if self.abortFlag {
                        completion(false, "aborted_by_kill_switch")
                        return
                    }
                    usleep(useconds_t(slice * 1000))
                    elapsed += slice
                }
                completion(true, nil)

            default:
                completion(false, "unknown_action: \(action)")
            }
        }
    }

    private func moveCursor(to point: CGPoint) {
        killSwitch.markAgentMotion(targetPoint: point)
        if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: .left) {
            postAgentEvent(move)
        }
    }

    private func dragStroke(from start: CGPoint, to end: CGPoint) -> Bool {
        return drawPolyline(points: [start, end])
    }

    private func drawPolyline(points: [CGPoint]) -> Bool {
        guard let first = points.first, points.count >= 2 else { return false }

        killSwitch.markAgentMotion(targetPoint: first)
        if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: first, mouseButton: .left) {
            postAgentEvent(move)
        }
        usleep(20_000)

        if abortFlag { return false }

        var lastPoint = first
        if let down = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDown, mouseCursorPosition: first, mouseButton: .left) {
            postAgentEvent(down)
        }
        usleep(18_000)

        var aborted = false
        for idx in 0..<(points.count - 1) {
            let a = points[idx]
            let b = points[idx + 1]
            let dist = hypot(b.x - a.x, b.y - a.y)
            let steps = max(8, min(40, Int(ceil(dist / 8.0))))

            for s in 1...steps {
                if abortFlag {
                    aborted = true
                    break
                }
                let t = CGFloat(s) / CGFloat(steps)
                let pt = CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t)
                killSwitch.markAgentMotion(targetPoint: pt)
                if let drag = CGEvent(mouseEventSource: nil, mouseType: .leftMouseDragged, mouseCursorPosition: pt, mouseButton: .left) {
                    postAgentEvent(drag)
                }
                lastPoint = pt
                usleep(8_000)
            }
            if aborted { break }
        }

        // Always release mouse button even if aborted mid-stroke
        killSwitch.markAgentMotion(targetPoint: lastPoint)
        if let up = CGEvent(mouseEventSource: nil, mouseType: .leftMouseUp, mouseCursorPosition: lastPoint, mouseButton: .left) {
            postAgentEvent(up)
        }
        usleep(16_000)
        return !aborted
    }

    private func click(at point: CGPoint, button: CGMouseButton, clickCount: Int64) {
        killSwitch.markAgentMotion(targetPoint: point)
        let downType: CGEventType = button == .right ? .rightMouseDown : .leftMouseDown
        let upType: CGEventType = button == .right ? .rightMouseUp : .leftMouseUp

        if let move = CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: point, mouseButton: button) {
            postAgentEvent(move)
        }
        usleep(20_000)

        for count in 1...clickCount {
            if abortFlag { return }
            if let down = CGEvent(mouseEventSource: nil, mouseType: downType, mouseCursorPosition: point, mouseButton: button) {
                down.setIntegerValueField(.mouseEventClickState, value: count)
                postAgentEvent(down)
            }
            usleep(25_000)
            if let up = CGEvent(mouseEventSource: nil, mouseType: upType, mouseCursorPosition: point, mouseButton: button) {
                up.setIntegerValueField(.mouseEventClickState, value: count)
                postAgentEvent(up)
            }
            if count < clickCount {
                usleep(35_000)
            }
        }
    }

    private func scroll(direction: String, magnitude: Int32) {
        let deltaY: Int32
        let deltaX: Int32
        switch direction {
        case "up":
            deltaY = magnitude / 10
            deltaX = 0
        case "down":
            deltaY = -(magnitude / 10)
            deltaX = 0
        case "left":
            deltaY = 0
            deltaX = magnitude / 10
        case "right":
            deltaY = 0
            deltaX = -(magnitude / 10)
        default:
            deltaY = -(magnitude / 10)
            deltaX = 0
        }

        if let ev = CGEvent(
            scrollWheelEvent2Source: nil,
            units: .line,
            wheelCount: 2,
            wheel1: deltaY,
            wheel2: deltaX,
            wheel3: 0
        ) {
            postAgentEvent(ev)
        }
    }

    static func typingChunks(of text: String, maxUnits: Int = 16) -> [String] {
        text.reduce(into: [String]()) { chunks, character in
            if let last = chunks.last, last.utf16.count + character.utf16.count <= maxUnits {
                chunks[chunks.count - 1].append(character)
            } else {
                chunks.append(String(character))
            }
        }
    }

    private func typeUnicode(_ text: String) {
        for chunk in InputDriver.typingChunks(of: text) {
            if abortFlag { return }
            var units = Array(chunk.utf16)
            for keyDown in [true, false] {
                guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: keyDown) else { continue }
                units.withUnsafeMutableBufferPointer { buf in
                    event.keyboardSetUnicodeString(stringLength: buf.count, unicodeString: buf.baseAddress)
                }
                postAgentEvent(event)
            }
            usleep(12_000)
        }
    }

    @discardableResult
    private func sendKeyCombo(_ rawCombo: String) -> Bool {
        let tokens = rawCombo
            .split(separator: "+")
            .map { $0.trimmingCharacters(in: .whitespaces).lowercased() }
        guard !tokens.isEmpty else { return false }

        var flags: CGEventFlags = []
        var keyToken: String?

        for tok in tokens {
            switch tok {
            case "cmd", "command", "meta", "super":
                flags.insert(.maskCommand)
            case "ctrl", "control":
                flags.insert(.maskControl)
            case "alt", "opt", "option":
                flags.insert(.maskAlternate)
            case "shift":
                flags.insert(.maskShift)
            default:
                keyToken = tok
            }
        }

        guard let targetKey = keyToken, let keyCode = keyCodeMap[targetKey] else {
            return false
        }
        sendVirtualKey(keyCode, flags: flags)
        return true
    }

    private func sendVirtualKey(_ keyCode: CGKeyCode, flags: CGEventFlags) {
        if let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true) {
            postAgentEvent(down, flags: flags)
        }
        usleep(15_000)
        if let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false) {
            postAgentEvent(up, flags: flags)
        }
        if !flags.isEmpty { release(flags) }
    }

    private func release(_ modifiers: CGEventFlags) {
        let keyCodes: [(flag: CGEventFlags, keyCode: CGKeyCode)] = [
            (.maskCommand, 55), (.maskShift, 56), (.maskAlternate, 58), (.maskControl, 59),
        ]
        var held = modifiers
        for (flag, keyCode) in keyCodes where held.contains(flag) {
            held.remove(flag)
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false) else { continue }
            event.type = .flagsChanged
            postAgentEvent(event, flags: held)
        }
    }

    private let keyCodeMap: [String: CGKeyCode] = [
        "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7, "c": 8, "v": 9,
        "b": 11, "q": 12, "w": 13, "e": 14, "r": 15, "y": 16, "t": 17, "1": 18, "2": 19,
        "3": 20, "4": 21, "6": 22, "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28,
        "0": 29, "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "enter": 36,
        "return": 36, "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
        "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49, "`": 50,
        "backspace": 51, "delete": 51, "esc": 53, "escape": 53,
        "left": 123, "right": 124, "down": 125, "up": 126,
        "arrowleft": 123, "arrowright": 124, "arrowdown": 125, "arrowup": 126
    ]
}
