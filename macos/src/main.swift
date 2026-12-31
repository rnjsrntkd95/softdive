import AppKit
import CoreGraphics
import Foundation

private struct ShortcutBinding: Equatable {
    static let modCtrl: UInt32 = 1 << 0
    static let modOpt: UInt32 = 1 << 1
    static let modShift: UInt32 = 1 << 2
    static let modCmd: UInt32 = 1 << 3

    static let defaultPtt = ShortcutBinding(keyCode: 49, modifiers: modOpt)
    static let defaultApprove = ShortcutBinding(keyCode: 36, modifiers: modCmd)
    static let defaultSettings = ShortcutBinding(keyCode: 43, modifiers: modOpt)

    let keyCode: UInt16
    let modifiers: UInt32

    static func modifiers(from cgFlags: CGEventFlags) -> UInt32 {
        var mask: UInt32 = 0
        if cgFlags.contains(.maskControl) { mask |= modCtrl }
        if cgFlags.contains(.maskAlternate) { mask |= modOpt }
        if cgFlags.contains(.maskShift) { mask |= modShift }
        if cgFlags.contains(.maskCommand) { mask |= modCmd }
        return mask
    }

    static func modifiers(from nsFlags: NSEvent.ModifierFlags) -> UInt32 {
        var mask: UInt32 = 0
        if nsFlags.contains(.control) { mask |= modCtrl }
        if nsFlags.contains(.option) { mask |= modOpt }
        if nsFlags.contains(.shift) { mask |= modShift }
        if nsFlags.contains(.command) { mask |= modCmd }
        return mask
    }

    static func normalizedKeyCode(_ keyCode: UInt16) -> UInt16 {
        return keyCode == 76 ? 36 : keyCode
    }

    static func isModifierKey(_ keyCode: UInt16) -> Bool {
        return [54, 55, 56, 57, 58, 59, 60, 61, 62, 63].contains(keyCode)
    }

    static func isStandalonePttModifierKey(_ keyCode: UInt16) -> Bool {
        // Right/Left Cmd (54,55), Shift (60,56), Opt (61,58), Ctrl (62,59), Fn/Globe (63). Excludes CapsLock (57).
        return [54, 55, 56, 58, 59, 60, 61, 62, 63].contains(keyCode)
    }

    var isStandaloneModifier: Bool {
        return modifiers == 0 && Self.isStandalonePttModifierKey(keyCode)
    }

    static func isModifierPressed(keyCode: UInt16, cgFlags: CGEventFlags) -> Bool {
        switch keyCode {
        case 54, 55: return cgFlags.contains(.maskCommand)
        case 56, 60: return cgFlags.contains(.maskShift)
        case 58, 61: return cgFlags.contains(.maskAlternate)
        case 59, 62: return cgFlags.contains(.maskControl)
        case 63: return cgFlags.contains(.maskSecondaryFn)
        default: return false
        }
    }

    static func isModifierPressed(keyCode: UInt16, nsFlags: NSEvent.ModifierFlags) -> Bool {
        switch keyCode {
        case 54, 55: return nsFlags.contains(.command)
        case 56, 60: return nsFlags.contains(.shift)
        case 58, 61: return nsFlags.contains(.option)
        case 59, 62: return nsFlags.contains(.control)
        case 63: return nsFlags.contains(.function)
        default: return false
        }
    }

    static func hasAnyOtherModifier(keyCode: UInt16, cgFlags: CGEventFlags) -> Bool {
        let mods = modifiers(from: cgFlags)
        let ownMod: UInt32
        switch keyCode {
        case 54, 55: ownMod = modCmd
        case 56, 60: ownMod = modShift
        case 58, 61: ownMod = modOpt
        case 59, 62: ownMod = modCtrl
        case 63: ownMod = 0
        default: ownMod = 0
        }
        if (mods & ~ownMod) != 0 { return true }
        if keyCode != 63 && cgFlags.contains(.maskSecondaryFn) { return true }
        return false
    }

    static func hasAnyOtherModifier(keyCode: UInt16, nsFlags: NSEvent.ModifierFlags) -> Bool {
        let mods = modifiers(from: nsFlags)
        let ownMod: UInt32
        switch keyCode {
        case 54, 55: ownMod = modCmd
        case 56, 60: ownMod = modShift
        case 58, 61: ownMod = modOpt
        case 59, 62: ownMod = modCtrl
        case 63: ownMod = 0
        default: ownMod = 0
        }
        if (mods & ~ownMod) != 0 { return true }
        if keyCode != 63 && nsFlags.contains(.function) { return true }
        return false
    }

    static func isFunctionKey(_ keyCode: UInt16) -> Bool {
        return [122, 120, 99, 118, 96, 97, 98, 100, 101, 109, 103, 111, 105, 107, 113, 106, 64, 79, 80].contains(keyCode)
    }

    static func keyLabel(for keyCode: UInt16) -> String? {
        switch keyCode {
        case 49: return "Space"
        case 36, 76: return "↩"
        case 48: return "Tab"
        case 51: return "⌫"
        case 117: return "⌦"
        case 123: return "←"
        case 124: return "→"
        case 125: return "↓"
        case 126: return "↑"
        case 115: return "Home"
        case 119: return "End"
        case 116: return "PgUp"
        case 121: return "PgDn"
        case 54: return "R⌘"
        case 55: return "L⌘"
        case 56: return "L⇧"
        case 60: return "R⇧"
        case 58: return "L⌥"
        case 61: return "R⌥"
        case 59: return "L⌃"
        case 62: return "R⌃"
        case 63: return "Fn"
        case 82: return "Num 0"
        case 83: return "Num 1"
        case 84: return "Num 2"
        case 85: return "Num 3"
        case 86: return "Num 4"
        case 87: return "Num 5"
        case 88: return "Num 6"
        case 89: return "Num 7"
        case 91: return "Num 8"
        case 92: return "Num 9"
        case 65: return "Num ."
        case 67: return "Num *"
        case 69: return "Num +"
        case 75: return "Num /"
        case 78: return "Num -"
        case 81: return "Num ="
        case 122: return "F1"
        case 120: return "F2"
        case 99: return "F3"
        case 118: return "F4"
        case 96: return "F5"
        case 97: return "F6"
        case 98: return "F7"
        case 100: return "F8"
        case 101: return "F9"
        case 109: return "F10"
        case 103: return "F11"
        case 111: return "F12"
        case 105: return "F13"
        case 107: return "F14"
        case 113: return "F15"
        case 106: return "F16"
        case 64: return "F17"
        case 79: return "F18"
        case 80: return "F19"
        case 0: return "A"
        case 1: return "S"
        case 2: return "D"
        case 3: return "F"
        case 4: return "H"
        case 5: return "G"
        case 6: return "Z"
        case 7: return "X"
        case 8: return "C"
        case 9: return "V"
        case 11: return "B"
        case 12: return "Q"
        case 13: return "W"
        case 14: return "E"
        case 15: return "R"
        case 16: return "Y"
        case 17: return "T"
        case 18: return "1"
        case 19: return "2"
        case 20: return "3"
        case 21: return "4"
        case 22: return "6"
        case 23: return "5"
        case 24: return "="
        case 25: return "9"
        case 26: return "7"
        case 27: return "-"
        case 28: return "8"
        case 29: return "0"
        case 30: return "]"
        case 31: return "O"
        case 32: return "U"
        case 33: return "["
        case 34: return "I"
        case 35: return "P"
        case 37: return "L"
        case 38: return "J"
        case 39: return "'"
        case 40: return "K"
        case 41: return ";"
        case 42: return "\\"
        case 43: return ","
        case 44: return "/"
        case 45: return "N"
        case 46: return "M"
        case 47: return "."
        case 50: return "`"
        default: return nil
        }
    }

    var displayString: String {
        var out = ""
        if (modifiers & Self.modCtrl) != 0 { out += "⌃" }
        if (modifiers & Self.modOpt) != 0 { out += "⌥" }
        if (modifiers & Self.modShift) != 0 { out += "⇧" }
        if (modifiers & Self.modCmd) != 0 { out += "⌘" }
        out += Self.keyLabel(for: keyCode) ?? "Key\(keyCode)"
        return out
    }

    func menuKeyEquivalent() -> (key: String, modifiers: NSEvent.ModifierFlags) {
        var flags: NSEvent.ModifierFlags = []
        if (modifiers & Self.modCtrl) != 0 { flags.insert(.control) }
        if (modifiers & Self.modOpt) != 0 { flags.insert(.option) }
        if (modifiers & Self.modShift) != 0 { flags.insert(.shift) }
        if (modifiers & Self.modCmd) != 0 { flags.insert(.command) }

        let key: String
        switch keyCode {
        case 49: key = " "
        case 36, 76: key = "\r"
        case 48: key = "\t"
        case 51: key = "\u{0008}"
        case 117: key = "\u{007f}"
        case 123: key = String(Character(UnicodeScalar(NSLeftArrowFunctionKey)!))
        case 124: key = String(Character(UnicodeScalar(NSRightArrowFunctionKey)!))
        case 125: key = String(Character(UnicodeScalar(NSDownArrowFunctionKey)!))
        case 126: key = String(Character(UnicodeScalar(NSUpArrowFunctionKey)!))
        case 115: key = String(Character(UnicodeScalar(NSHomeFunctionKey)!))
        case 119: key = String(Character(UnicodeScalar(NSEndFunctionKey)!))
        case 116: key = String(Character(UnicodeScalar(NSPageUpFunctionKey)!))
        case 121: key = String(Character(UnicodeScalar(NSPageDownFunctionKey)!))
        case 122: key = String(Character(UnicodeScalar(NSF1FunctionKey)!))
        case 120: key = String(Character(UnicodeScalar(NSF2FunctionKey)!))
        case 99: key = String(Character(UnicodeScalar(NSF3FunctionKey)!))
        case 118: key = String(Character(UnicodeScalar(NSF4FunctionKey)!))
        case 96: key = String(Character(UnicodeScalar(NSF5FunctionKey)!))
        case 97: key = String(Character(UnicodeScalar(NSF6FunctionKey)!))
        case 98: key = String(Character(UnicodeScalar(NSF7FunctionKey)!))
        case 100: key = String(Character(UnicodeScalar(NSF8FunctionKey)!))
        case 101: key = String(Character(UnicodeScalar(NSF9FunctionKey)!))
        case 109: key = String(Character(UnicodeScalar(NSF10FunctionKey)!))
        case 103: key = String(Character(UnicodeScalar(NSF11FunctionKey)!))
        case 111: key = String(Character(UnicodeScalar(NSF12FunctionKey)!))
        case 105: key = String(Character(UnicodeScalar(NSF13FunctionKey)!))
        case 107: key = String(Character(UnicodeScalar(NSF14FunctionKey)!))
        case 113: key = String(Character(UnicodeScalar(NSF15FunctionKey)!))
        case 106: key = String(Character(UnicodeScalar(NSF16FunctionKey)!))
        case 64: key = String(Character(UnicodeScalar(NSF17FunctionKey)!))
        case 79: key = String(Character(UnicodeScalar(NSF18FunctionKey)!))
        case 80: key = String(Character(UnicodeScalar(NSF19FunctionKey)!))
        default:
            if let lbl = Self.keyLabel(for: keyCode), lbl.count == 1 {
                key = lbl.lowercased()
            } else {
                key = ""
            }
        }
        return (key, flags)
    }

    func isReservedSystemCombo() -> Bool {
        if keyCode == 53 { return true }
        if modifiers == Self.modCmd {
            if [12, 13, 4, 46, 48, 49, 43, 0, 6, 7, 8, 9].contains(keyCode) { // ⌘Q, ⌘W, ⌘H, ⌘M, ⌘Tab, ⌘Space, ⌘,, ⌘A, ⌘Z, ⌘X, ⌘C, ⌘V
                return true
            }
        }
        return false
    }

    func isValidCustomBinding(allowStandaloneModifier: Bool = false) -> Bool {
        if allowStandaloneModifier && isStandaloneModifier {
            return true
        }
        if Self.isModifierKey(keyCode) { return false }
        if Self.keyLabel(for: keyCode) == nil { return false }
        if isReservedSystemCombo() { return false }
        return modifiers != 0 || Self.isFunctionKey(keyCode)
    }
}

private enum LaunchAtLogin {
    private static let label = "com.smallstudio.softdive.launcher"

    private static var plistURL: URL {
        return FileManager.default.homeDirectoryForCurrentUser
            .appendingPathComponent("Library/LaunchAgents/\(label).plist")
    }

    static func isEnabled() -> Bool {
        return FileManager.default.fileExists(atPath: plistURL.path)
    }

    private static func isTransientBundlePath(_ path: String) -> Bool {
        if !path.hasSuffix(".app") { return true }
        let prefixes = ["/Volumes/", "/tmp/", "/private/tmp/", "/var/folders/", "/private/var/folders/"]
        for p in prefixes {
            if path.hasPrefix(p) { return true }
        }
        return path.contains("/AppTranslocation/")
    }

    private static func parseLeadingInt(_ raw: Substring) -> Int {
        var digits = ""
        for ch in raw {
            if ch.isNumber {
                digits.append(ch)
            } else {
                break
            }
        }
        return Int(digits) ?? 0
    }

    private static func bundleVersion(atAppPath path: String) -> [Int]? {
        let infoURL = URL(fileURLWithPath: path).appendingPathComponent("Contents/Info.plist")
        guard let data = try? Data(contentsOf: infoURL),
              let obj = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any] else {
            return nil
        }
        let shortRaw = (obj["CFBundleShortVersionString"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let buildRaw = (obj["CFBundleVersion"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        if shortRaw.isEmpty && buildRaw.isEmpty {
            return nil
        }
        let cleanedShort = shortRaw.hasPrefix("v") || shortRaw.hasPrefix("V")
            ? String(shortRaw.dropFirst())
            : shortRaw
        let parts = cleanedShort.split(separator: ".")
        let major = parts.count > 0 ? parseLeadingInt(parts[0]) : 0
        let minor = parts.count > 1 ? parseLeadingInt(parts[1]) : 0
        let patch = parts.count > 2 ? parseLeadingInt(parts[2]) : 0
        let build = parseLeadingInt(buildRaw[...])
        return [major, minor, patch, build]
    }

    private static func isVersion(_ lhs: [Int], newerThan rhs: [Int]) -> Bool {
        let count = max(lhs.count, rhs.count)
        for i in 0..<count {
            let l = i < lhs.count ? lhs[i] : 0
            let r = i < rhs.count ? rhs[i] : 0
            if l != r {
                return l > r
            }
        }
        return false
    }

    private static func preferredAppPath() -> String {
        let fm = FileManager.default
        let systemInstalled = "/Applications/Softdive.app"
        let userInstalled = NSHomeDirectory() + "/Applications/Softdive.app"
        let installedCandidates = [systemInstalled, userInstalled].filter { fm.fileExists(atPath: $0) }

        var bestInstalled: String? = nil
        var bestInstalledVersion: [Int]? = nil
        for candidate in installedCandidates {
            let ver = bundleVersion(atAppPath: candidate)
            if bestInstalled == nil {
                bestInstalled = candidate
                bestInstalledVersion = ver
            } else if let v = ver {
                if bestInstalledVersion == nil || isVersion(v, newerThan: bestInstalledVersion!) {
                    bestInstalled = candidate
                    bestInstalledVersion = v
                }
            }
        }

        let currentPath = Bundle.main.bundleURL.resolvingSymlinksInPath().path
        if !isTransientBundlePath(currentPath) && fm.fileExists(atPath: currentPath) {
            if let installed = bestInstalled,
               let instVer = bestInstalledVersion,
               let curVer = bundleVersion(atAppPath: currentPath),
               isVersion(instVer, newerThan: curVer) {
                return installed
            }
            return currentPath
        }

        if let installed = bestInstalled {
            return installed
        }
        return currentPath.hasSuffix(".app") ? currentPath : systemInstalled
    }

    private static func expectedProgramArguments() -> [String] {
        return ["/usr/bin/open", "-a", preferredAppPath(), "--args", "--background"]
    }

    static func syncPathIfNeeded() {
        guard isEnabled() else { return }
        let fm = FileManager.default
        let expected = expectedProgramArguments()
        if let data = try? Data(contentsOf: plistURL),
           let obj = try? PropertyListSerialization.propertyList(from: data, options: [], format: nil) as? [String: Any],
           let existing = obj["ProgramArguments"] as? [String] {
            if existing == expected {
                return
            }
            if existing.count >= 3 && existing[0] == "/usr/bin/open" && existing[1] == "-a" {
                let existingPath = existing[2]
                if !isTransientBundlePath(existingPath) && fm.fileExists(atPath: existingPath),
                   let existingVer = bundleVersion(atAppPath: existingPath) {
                    let candidatePath = expected[2]
                    if let candidateVer = bundleVersion(atAppPath: candidatePath) {
                        if isVersion(existingVer, newerThan: candidateVer) {
                            return
                        }
                    } else {
                        return
                    }
                }
            }
        }
        _ = setEnabled(true)
    }

    static func setEnabled(_ enabled: Bool) -> Bool {
        let fm = FileManager.default
        let url = plistURL
        if !enabled {
            if !fm.fileExists(atPath: url.path) {
                return true
            }
            do {
                try fm.removeItem(at: url)
                return true
            } catch {
                return false
            }
        }

        let dir = url.deletingLastPathComponent()
        let plist: [String: Any] = [
            "Label": label,
            "ProgramArguments": expectedProgramArguments(),
            "RunAtLoad": true,
            "KeepAlive": false,
            "LimitLoadToSessionType": "Aqua"
        ]
        do {
            try fm.createDirectory(at: dir, withIntermediateDirectories: true)
            let data = try PropertyListSerialization.data(fromPropertyList: plist, format: .xml, options: 0)
            try data.write(to: url, options: .atomic)
            try? fm.setAttributes([.posixPermissions: 0o644], ofItemAtPath: url.path)
            return true
        } catch {
            return false
        }
    }
}

final class AppDelegate: NSObject, NSApplicationDelegate {
    private var statusItem: NSStatusItem!
    private var statusSummaryItem: NSMenuItem!
    private var stopMenuItem: NSMenuItem!
    private var settingsMenuItem: NSMenuItem!
    private var updateMenuItem: NSMenuItem!
    private var quitMenuItem: NSMenuItem!

    private enum PrefKey {
        static let keepAwake = "softdive.keepAwake"
        static let inputLock = "softdive.inputLock"
        static let uiLanguage = "softdive.uiLanguage"
        static let warnUsd = "softdive.warnUsd"
        static let limitUsd = "softdive.limitUsd"
        static let wakeWordEnabled = "softdive.wakeWordEnabled"
        static let wakeWordKeyword = "softdive.wakeWordKeyword"
        static let wakeWordLanguage = "softdive.wakeWordLanguage"
        static let wakeWordSensitivity = "softdive.wakeWordSensitivity"
        static let wakeWordEnrolledMap = "softdive.wakeWordEnrolledMap"
        static let pttShortcutKeyCode = "softdive.pttShortcutKeyCode"
        static let pttShortcutModifiers = "softdive.pttShortcutModifiers"
        static let approveShortcutKeyCode = "softdive.approveShortcutKeyCode"
        static let approveShortcutModifiers = "softdive.approveShortcutModifiers"
        static let settingsShortcutKeyCode = "softdive.settingsShortcutKeyCode"
        static let settingsShortcutModifiers = "softdive.settingsShortcutModifiers"
        static let onboardingDismissed = "softdive.onboardingDismissed"
    }

    private let coreLauncher = CoreLauncher()
    private let updateManager = UpdateManager()
    private var updateCheckTimer: Timer?
    private let overlay = OverlayHUD()
    private let presencePanel = PresencePanel()
    private let settingsWindow = SettingsWindow()
    private let audioEngine = AudioEngine()
    private let wakeWordEngine = WakeWordEngine()
    private let axSensor = AXSensor()
    private lazy var screenSensor = ScreenSensor(axSensor: axSensor)
    private lazy var killSwitch = KillSwitch { [weak self] reason in
        self?.handleKillSwitch(reason: reason)
    }
    private lazy var inputDriver = InputDriver(killSwitch: killSwitch, appOpener: AppOpener(axSensor: axSensor))
    private let bridge = CoreBridge(urlString: "ws://127.0.0.1:4789")
    private let voiceBridge = VoiceBridge(urlString: "ws://127.0.0.1:4789/live")

    private var eventTap: CFMachPort?
    private var eventTapSource: CFRunLoopSource?
    private var globalKeyMonitor: Any?
    private var localKeyMonitor: Any?
    private var globalFlagsMonitor: Any?
    private var localFlagsMonitor: Any?
    private var globalMouseMonitor: Any?

    private var currentState: String = "disconnected"
    private var currentStatusMessage: String = "Waiting for Core"
    private var voiceState: String = "disconnected"
    private var isVoiceSocketConnected: Bool = false
    private var uiLanguagePref: String = "auto"

    private func resolvedLanguage() -> String {
        if uiLanguagePref == "en" { return "en" }
        if uiLanguagePref == "ko" { return "ko" }
        let preferred = Locale.preferredLanguages.first?.lowercased() ?? "en"
        return preferred.hasPrefix("ko") ? "ko" : "en"
    }

    private func L(_ en: String, _ ko: String) -> String {
        return resolvedLanguage() == "ko" ? ko : en
    }

    private var isPttActive: Bool = false
    private var pttShortcut: ShortcutBinding = .defaultPtt
    private var approveShortcut: ShortcutBinding = .defaultApprove
    private var settingsShortcut: ShortcutBinding = .defaultSettings
    private var recordingShortcutTarget: String? = nil
    private var pendingStandaloneModifierKeyCode: UInt16? = nil
    private var shortcutErrorMessage: String = ""
    private var isScreenLocked: Bool = false
    private var onboardingDismissed: Bool = false
    private var wakeWordEnabled: Bool = false
    private var wakeWordKeyword: String = ""
    private var wakeWordLanguagePref: String = "en"
    private var wakeWordSensitivity: String = "normal"
    private var wakeWordEnrolledMap: [String: [String]] = [:]
    private var isWakeEnrolling: Bool = false
    private var wakeEnrollGeneration: Int = 0
    private var wakeEnrollStep: Int = 0
    private var wakeEnrollPhase: String = "idle"
    private var wakeEnrollMessage: String = ""
    private var wakeEnrollCollected: [String] = []
    private var wakeEnrollSpeechDetected: Bool = false
    private var wakeEnrollStartedAt: TimeInterval = 0
    private var wakeEnrollLastSpeechAt: TimeInterval = 0
    private var wakeEnrollPreRoll: [Data] = []
    private var wakeEnrollBuffer = Data()
    private var wakeEnrollNextStepWorkItem: DispatchWorkItem?
    private var isWakeCaptureArmed: Bool = false
    private var wakeCommandActive: Bool = false
    private var wakeCommandSpeechDetected: Bool = false
    private var wakeCommandStartedAt: TimeInterval = 0
    private var wakeCommandLastSpeechAt: TimeInterval = 0
    private let wakeCommandSpeechThreshold: Float = 0.035
    private let wakeCommandNoSpeechTimeout: TimeInterval = 4.5
    private let wakeCommandSilenceEndTimeout: TimeInterval = 1.3
    private let wakeCommandMaxDuration: TimeInterval = 12.0
    private var currentInputLevel: Float = 0.0

    private func isVoiceListeningActive() -> Bool {
        return isPttActive || wakeCommandActive
    }

    private func resolvedWakeWordLanguage() -> String {
        return wakeWordLanguagePref == "ko" ? "ko" : "en"
    }

    private func effectiveWakeWordKeyword() -> String {
        let trimmed = wakeWordKeyword.trimmingCharacters(in: .whitespacesAndNewlines)
        if !trimmed.isEmpty { return trimmed }
        return WakeWordEngine.defaultKeyword(for: resolvedWakeWordLanguage())
    }

    private func wakeWordEnrollmentKey(language: String, keyword: String) -> String {
        return "\(language)::\(keyword.trimmingCharacters(in: .whitespacesAndNewlines).lowercased())"
    }

    private func currentWakeWordEnrolledLines() -> [String] {
        let key = wakeWordEnrollmentKey(language: resolvedWakeWordLanguage(), keyword: effectiveWakeWordKeyword())
        return Array((wakeWordEnrolledMap[key] ?? []).prefix(3))
    }

    private func enrollmentStateDict() -> [String: Any] {
        return [
            "active": isWakeEnrolling,
            "step": wakeEnrollStep,
            "total": 3,
            "phase": wakeEnrollPhase,
            "message": wakeEnrollMessage
        ]
    }

    private func enableWakeWordEngine() {
        wakeWordEngine.enable(
            language: resolvedWakeWordLanguage(),
            keyword: effectiveWakeWordKeyword(),
            sensitivity: wakeWordSensitivity,
            enrolledTokenLines: currentWakeWordEnrolledLines()
        )
    }

    private var preRollChunks: [String] = []
    private let maxPttPreRollChunks = 150
    private var pendingVoiceConnectForPtt = false
    private var pendingPttReleaseFlush = false
    private var pendingFlushTimeoutWorkItem: DispatchWorkItem?

    private var pendingApprovalRequestId: String?
    private var pendingApprovalTitle: String = ""
    private var pendingApprovalReason: String = ""
    private var approvalReturnApp: NSRunningApplication?

    private var hybridDomEnabled: Bool = true
    private var keepAwakeEnabled: Bool = true
    private var inputLockEnabled: Bool = true
    private var lastUserYieldSentAt: TimeInterval = 0
    private var lastYieldMousePoint: CGPoint?
    private var videoEnabled: Bool = false
    private var hasApiKey: Bool = false
    private var hasSeparateLiveKey: Bool = false
    private var cachedApiKeyMask: String = ""
    private var cachedLiveKeyMask: String = ""
    private var didAutoPromptSettings: Bool = false
    private var currentMonthlyUsd: Double = 0.0
    private var currentWarnUsd: Double = 30.0
    private var currentLimitUsd: Double = 35.0
    private var activeProviderLabel: String = "Antigravity"
    private var activeModelLabel: String = "Helium"
    private var lastTaskOutcome: String = "none"
    private var liveTranscriptText: String = ""
    private var resultCaptionText: String = ""
    private var resultCaptionOutcome: String = "none"
    private var resultShownAt: TimeInterval = 0
    private var resultDismissWorkItem: DispatchWorkItem?
    private var noticeText: String = ""
    private var noticeActionLabel: String = ""
    private var noticeDismissWorkItem: DispatchWorkItem?

    func applicationDidFinishLaunching(_ notification: Notification) {
        NSApp.setActivationPolicy(.accessory)
        setupMainMenu()
        loadPersistedPreferences()

        overlay.setup()
        setupStatusBar()
        setupPresencePanel()
        setupSettingsWindow()
        setupAudioEngine()
        setupWakeWordEngine()
        killSwitch.start()
        startHotkeyMonitors()

        LaunchAtLogin.syncPathIfNeeded()

        if !CommandLine.arguments.contains("--background") {
            didAutoPromptSettings = true
            settingsWindow.show()
        }

        // Smart Launch: attach to existing dev Core if present, otherwise auto-spawn Core
        coreLauncher.ensureCoreRunningIfNeeded { [weak self] _ in
            DispatchQueue.main.async {
                guard let self = self else { return }
                let token = self.coreLauncher.authToken
                self.bridge.setAuthToken(token)
                self.voiceBridge.setAuthToken(token)
                self.setupBridge()
                self.setupVoiceBridge()
                self.syncAllUI()
            }
        }

        NotificationCenter.default.addObserver(
            self,
            selector: #selector(screensChanged),
            name: NSApplication.didChangeScreenParametersNotification,
            object: nil
        )
        let dnc = DistributedNotificationCenter.default()
        dnc.addObserver(self, selector: #selector(handleScreenLocked), name: Notification.Name("com.apple.screenIsLocked"), object: nil)
        dnc.addObserver(self, selector: #selector(handleScreenUnlocked), name: Notification.Name("com.apple.screenIsUnlocked"), object: nil)

        updateManager.onStateChanged = { [weak self] in
            self?.syncUpdateUI()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 4.0) { [weak self] in
            self?.updateManager.checkForUpdates(userInitiated: false)
        }
        updateCheckTimer = Timer.scheduledTimer(withTimeInterval: 86400, repeats: true) { [weak self] _ in
            self?.updateManager.checkForUpdates(userInitiated: false)
        }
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
        updateCheckTimer?.invalidate()
        updateCheckTimer = nil
        DistributedNotificationCenter.default().removeObserver(self)
        stopHotkeyMonitors()
        wakeWordEngine.disable()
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

    @objc private func handleScreenLocked() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.isScreenLocked = true
            if self.recordingShortcutTarget != nil {
                self.cancelShortcutRecording()
            }
            if self.isWakeEnrolling {
                self.cancelWakeEnrollment()
            }
            if self.wakeCommandActive {
                self.finishWakeCommand(sendAudioEnd: false)
            }
            if self.isPttActive {
                self.endPtt(sendAudioEnd: false)
            }
            self.clearPendingVoiceFlush()
            self.stopArmedWakeCaptureIfNeeded()
            self.syncAllUI()
        }
    }

    @objc private func handleScreenUnlocked() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.isScreenLocked = false
            if self.wakeWordEnabled && self.wakeWordEngine.isReady {
                self.startArmedWakeCaptureIfNeeded()
            }
        }
    }

    // MARK: - Minimal Hidden Main Menu (enables ⌘V/⌘C/⌘X/⌘A/⌘Z and ⌘W in WKWebView)

    private func setupMainMenu() {
        let mainMenu = NSMenu()

        // App menu
        let appMenuItem = NSMenuItem()
        let appMenu = NSMenu()
        appMenu.addItem(NSMenuItem(title: L("Quit Softdive", "Softdive 종료"), action: #selector(NSApplication.terminate(_:)), keyEquivalent: "q"))
        appMenuItem.submenu = appMenu
        mainMenu.addItem(appMenuItem)

        // File / Window menu (⌘W closes Settings window)
        let fileMenuItem = NSMenuItem()
        let fileMenu = NSMenu(title: L("File", "파일"))
        fileMenu.addItem(NSMenuItem(title: L("Close", "닫기"), action: #selector(NSWindow.performClose(_:)), keyEquivalent: "w"))
        fileMenuItem.submenu = fileMenu
        mainMenu.addItem(fileMenuItem)

        // Edit menu (standard responder chain so ⌘V paste works inside WKWebView inputs)
        let editMenuItem = NSMenuItem()
        let editMenu = NSMenu(title: L("Edit", "편집"))
        editMenu.addItem(NSMenuItem(title: L("Undo", "실행 취소"), action: Selector(("undo:")), keyEquivalent: "z"))
        let redoItem = NSMenuItem(title: L("Redo", "다시 실행"), action: Selector(("redo:")), keyEquivalent: "z")
        redoItem.keyEquivalentModifierMask = [.command, .shift]
        editMenu.addItem(redoItem)
        editMenu.addItem(NSMenuItem.separator())
        editMenu.addItem(NSMenuItem(title: L("Cut", "오려두기"), action: #selector(NSText.cut(_:)), keyEquivalent: "x"))
        editMenu.addItem(NSMenuItem(title: L("Copy", "복사"), action: #selector(NSText.copy(_:)), keyEquivalent: "c"))
        editMenu.addItem(NSMenuItem(title: L("Paste", "붙여넣기"), action: #selector(NSText.paste(_:)), keyEquivalent: "v"))
        editMenu.addItem(NSMenuItem(title: L("Select All", "모두 선택"), action: #selector(NSText.selectAll(_:)), keyEquivalent: "a"))
        editMenuItem.submenu = editMenu
        mainMenu.addItem(editMenuItem)

        NSApp.mainMenu = mainMenu
    }

    private func refreshLocalizedChrome() {
        setupMainMenu()
        if stopMenuItem != nil {
            stopMenuItem.title = L("Stop immediately (Esc×2)", "작업 즉시 중단 (Esc×2)")
        }
        if settingsMenuItem != nil {
            settingsMenuItem.title = L("Settings...", "설정...")
            updateSettingsMenuShortcut()
        }
        syncUpdateUI()
        if quitMenuItem != nil {
            quitMenuItem.title = L("Quit", "종료")
        }
        settingsWindow.setWindowTitle(L("Softdive Settings", "Softdive 설정"))
    }

    // MARK: - Menu Bar Icon & Minimal 5-Section Menu

    private func makeMenuBarIcon(mode: String) -> NSImage {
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

            switch mode {
            case "listening":
                let dotRect = NSRect(x: 7.0, y: 7.0, width: 4.0, height: 4.0)
                NSBezierPath(ovalIn: dotRect).fill()
            case "acting":
                let barRect = NSRect(x: 5.5, y: 8.1, width: 7.0, height: 1.8)
                NSBezierPath(roundedRect: barRect, xRadius: 0.9, yRadius: 0.9).fill()
            case "warning":
                let badgeRect = NSRect(x: 12.2, y: 12.2, width: 4.2, height: 4.2)
                NSBezierPath(ovalIn: badgeRect).fill()
            default:
                break
            }
            return true
        }
        image.isTemplate = true
        return image
    }

    private func loadPersistedPreferences() {
        let ud = UserDefaults.standard
        if ud.object(forKey: PrefKey.keepAwake) != nil {
            keepAwakeEnabled = ud.bool(forKey: PrefKey.keepAwake)
        }
        if ud.object(forKey: PrefKey.inputLock) != nil {
            inputLockEnabled = ud.bool(forKey: PrefKey.inputLock)
        }
        if let savedLang = ud.string(forKey: PrefKey.uiLanguage),
           savedLang == "auto" || savedLang == "en" || savedLang == "ko" {
            uiLanguagePref = savedLang
        }
        onboardingDismissed = ud.bool(forKey: PrefKey.onboardingDismissed)
        currentStatusMessage = L("Waiting for Core", "코어 연결 대기")
        settingsWindow.setWindowTitle(L("Softdive Settings", "Softdive 설정"))
        if ud.object(forKey: PrefKey.warnUsd) != nil {
            currentWarnUsd = ud.double(forKey: PrefKey.warnUsd)
        }
        if ud.object(forKey: PrefKey.limitUsd) != nil {
            let savedLimit = ud.double(forKey: PrefKey.limitUsd)
            if savedLimit >= 1.0 {
                currentLimitUsd = savedLimit
            }
        }
        if ud.object(forKey: PrefKey.wakeWordEnabled) != nil {
            wakeWordEnabled = ud.bool(forKey: PrefKey.wakeWordEnabled)
        }
        if let savedKw = ud.string(forKey: PrefKey.wakeWordKeyword) {
            wakeWordKeyword = savedKw
        }
        if let savedWakeLang = ud.string(forKey: PrefKey.wakeWordLanguage) {
            wakeWordLanguagePref = (savedWakeLang == "ko") ? "ko" : "en"
        }
        if let savedSens = ud.string(forKey: PrefKey.wakeWordSensitivity) {
            wakeWordSensitivity = WakeWordEngine.normalizedSensitivity(savedSens)
        }
        if let savedMap = ud.dictionary(forKey: PrefKey.wakeWordEnrolledMap) as? [String: [String]] {
            wakeWordEnrolledMap = savedMap
        }
        if ud.object(forKey: PrefKey.pttShortcutKeyCode) != nil && ud.object(forKey: PrefKey.pttShortcutModifiers) != nil {
            let loaded = ShortcutBinding(
                keyCode: ShortcutBinding.normalizedKeyCode(UInt16(max(0, ud.integer(forKey: PrefKey.pttShortcutKeyCode)))),
                modifiers: UInt32(max(0, ud.integer(forKey: PrefKey.pttShortcutModifiers)))
            )
            if loaded.isValidCustomBinding(allowStandaloneModifier: true) {
                pttShortcut = loaded
            }
        }
        if ud.object(forKey: PrefKey.approveShortcutKeyCode) != nil && ud.object(forKey: PrefKey.approveShortcutModifiers) != nil {
            let loaded = ShortcutBinding(
                keyCode: ShortcutBinding.normalizedKeyCode(UInt16(max(0, ud.integer(forKey: PrefKey.approveShortcutKeyCode)))),
                modifiers: UInt32(max(0, ud.integer(forKey: PrefKey.approveShortcutModifiers)))
            )
            if loaded.isValidCustomBinding() && loaded != pttShortcut {
                approveShortcut = loaded
            }
        }
        if ud.object(forKey: PrefKey.settingsShortcutKeyCode) != nil && ud.object(forKey: PrefKey.settingsShortcutModifiers) != nil {
            let loaded = ShortcutBinding(
                keyCode: ShortcutBinding.normalizedKeyCode(UInt16(max(0, ud.integer(forKey: PrefKey.settingsShortcutKeyCode)))),
                modifiers: UInt32(max(0, ud.integer(forKey: PrefKey.settingsShortcutModifiers)))
            )
            if loaded.isValidCustomBinding() && loaded != pttShortcut && loaded != approveShortcut {
                settingsShortcut = loaded
            }
        }
        if settingsShortcut == pttShortcut || settingsShortcut == approveShortcut {
            let fallbacks: [ShortcutBinding] = [
                .defaultSettings,
                ShortcutBinding(keyCode: 43, modifiers: ShortcutBinding.modCtrl | ShortcutBinding.modOpt),
                ShortcutBinding(keyCode: 1, modifiers: ShortcutBinding.modCtrl | ShortcutBinding.modOpt)
            ]
            if let alt = fallbacks.first(where: { $0 != pttShortcut && $0 != approveShortcut }) {
                settingsShortcut = alt
            }
        }
    }

    private func setupStatusBar() {
        statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
        updateMenuBarIcon()

        let menu = NSMenu()

        // 1. Status & active model readout (no legacy $ budget cap)
        statusSummaryItem = NSMenuItem(title: L("Status: Waiting for Core", "상태: 코어 연결 대기"), action: nil, keyEquivalent: "")
        statusSummaryItem.isEnabled = false
        menu.addItem(statusSummaryItem)

        menu.addItem(NSMenuItem.separator())

        // 2. Emergency stop
        stopMenuItem = NSMenuItem(title: L("Stop immediately (Esc×2)", "작업 즉시 중단 (Esc×2)"), action: #selector(stopFromMenu), keyEquivalent: "")
        stopMenuItem.target = self
        stopMenuItem.isEnabled = false
        menu.addItem(stopMenuItem)

        menu.addItem(NSMenuItem.separator())

        // 3. Settings & Quit
        settingsMenuItem = NSMenuItem(title: L("Settings...", "설정..."), action: #selector(openSettingsWindow), keyEquivalent: "")
        settingsMenuItem.target = self
        updateSettingsMenuShortcut()
        menu.addItem(settingsMenuItem)

        updateMenuItem = NSMenuItem(title: L("Check for Updates...", "업데이트 확인..."), action: #selector(checkUpdatesFromMenu), keyEquivalent: "")
        updateMenuItem.target = self
        menu.addItem(updateMenuItem)

        quitMenuItem = NSMenuItem(title: L("Quit", "종료"), action: #selector(quitApp), keyEquivalent: "q")
        quitMenuItem.target = self
        menu.addItem(quitMenuItem)

        statusItem.menu = menu
    }

    private func updateMenuBarIcon() {
        guard let button = statusItem?.button else { return }
        let iconMode: String
        let tip: String
        if currentState == "disconnected" || (!hasSeparateLiveKey && !hasApiKey && cachedLiveKeyMask.isEmpty) {
            iconMode = "warning"
            tip = currentState == "disconnected"
                ? L("Softdive (Waiting for Core)", "Softdive (코어 연결 대기)")
                : L("Softdive (Add voice key in Settings)", "Softdive (설정에서 음성 키를 등록해 주세요)")
        } else if currentState == "running" || pendingApprovalRequestId != nil {
            iconMode = "acting"
            tip = L("Softdive (Running · Esc×2 to stop)", "Softdive (작업 실행 중 · Esc×2 중단)")
        } else if isVoiceListeningActive() {
            iconMode = "listening"
            tip = L("Softdive (Listening)", "Softdive (듣는 중)")
        } else {
            iconMode = "idle"
            tip = "Softdive · \(activeProviderLabel) (\(activeModelLabel))"
        }
        button.image = makeMenuBarIcon(mode: iconMode)
        button.title = ""
        button.toolTip = tip
    }

    private func setupPresencePanel() {
        presencePanel.onApprovalResponse = { [weak self] approved in
            self?.resolvePendingApproval(approved: approved)
        }
        presencePanel.onOpenSettings = { [weak self] in
            self?.clearFloatingNotice()
            self?.settingsWindow.show()
        }
        presencePanel.onDismissResult = { [weak self] in
            self?.dismissFloatingResultIfNeeded()
        }
        presencePanel.onDismissNotice = { [weak self] in
            self?.clearFloatingNotice()
        }
    }

    private func setupSettingsWindow() {
        settingsWindow.authTokenProvider = { [weak self] in
            return self?.coreLauncher.authToken ?? ""
        }
        settingsWindow.onWindowShown = { [weak self] in
            self?.fetchHealthSnapshot()
            self?.pushSettingsState()
        }
        settingsWindow.onPermissionsRefresh = { [weak self] in
            self?.pushPermissionsOnly()
        }
        settingsWindow.onRelaunchApp = { [weak self] in
            self?.relaunchApp()
        }
        settingsWindow.onOpenExternalURL = { urlStr in
            if let url = URL(string: urlStr), url.scheme?.lowercased() == "https" {
                NSWorkspace.shared.open(url)
            }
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
            case "keepAwake":
                self.keepAwakeEnabled = val
                ud.set(val, forKey: PrefKey.keepAwake)
                self.postSettingsUpdate(apiKey: nil, liveApiKey: nil, warnUsd: nil, limitUsd: nil, hybridDom: nil, keepAwake: val)
                self.voiceBridge.setKeepAwakeEnabled(val)
            case "inputLock":
                self.inputLockEnabled = val
                ud.set(val, forKey: PrefKey.inputLock)
                self.killSwitch.setInputLocked(self.isInputLockActive())
            case "launchAtLogin":
                let ok = LaunchAtLogin.setEnabled(val)
                if !ok {
                    self.showFloatingNotice(self.L("Failed to update Launch at Login.", "로그인 시 자동 실행 설정에 실패했습니다."))
                }
            default:
                break
            }
            self.syncAllUI()
        }
        settingsWindow.onSetLanguage = { [weak self] val in
            guard let self = self else { return }
            let normalized = (val == "en" || val == "ko") ? val : "auto"
            self.uiLanguagePref = normalized
            UserDefaults.standard.set(normalized, forKey: PrefKey.uiLanguage)
            self.refreshLocalizedChrome()
            self.postSettingsUpdate(uiLanguage: self.resolvedLanguage())
            self.syncAllUI()
        }
        settingsWindow.onUpdateWakeWord = { [weak self] enabled, keyword, language, sensitivity in
            self?.applyWakeWordSettings(enabled: enabled, keyword: keyword, language: language, sensitivity: sensitivity)
        }
        settingsWindow.onStartWakeEnrollment = { [weak self] in
            self?.startWakeEnrollment()
        }
        settingsWindow.onCancelWakeEnrollment = { [weak self] in
            self?.cancelWakeEnrollment()
        }
        settingsWindow.onClearWakeEnrollment = { [weak self] in
            self?.clearWakeEnrollment()
        }
        settingsWindow.onStartShortcutRecord = { [weak self] target in
            self?.startShortcutRecording(target: target)
        }
        settingsWindow.onCancelShortcutRecord = { [weak self] in
            self?.cancelShortcutRecording()
        }
        settingsWindow.onResetShortcut = { [weak self] target in
            self?.resetShortcut(target: target)
        }
        settingsWindow.onWindowClosed = { [weak self] in
            guard let self = self else { return }
            if self.isWakeEnrolling {
                self.cancelWakeEnrollment()
            } else if self.wakeEnrollPhase == "error" {
                self.wakeEnrollPhase = "idle"
                self.wakeEnrollMessage = ""
            }
            if self.recordingShortcutTarget != nil {
                self.cancelShortcutRecording()
            }
        }
        settingsWindow.onWindowResignedKey = { [weak self] in
            if self?.recordingShortcutTarget != nil {
                self?.cancelShortcutRecording()
            }
        }
        settingsWindow.onDismissOnboarding = { [weak self] in
            guard let self = self else { return }
            self.onboardingDismissed = true
            UserDefaults.standard.set(true, forKey: PrefKey.onboardingDismissed)
            self.pushSettingsState()
        }
        settingsWindow.onOpenPermission = { [weak self] target in
            self?.handlePermissionAction(target)
        }
        settingsWindow.onCheckUpdates = { [weak self] in
            self?.updateManager.checkForUpdates(userInitiated: true)
        }
        settingsWindow.onInstallUpdate = { [weak self] in
            self?.updateManager.installUpdate(onBeforeTerminate: {
                self?.coreLauncher.stopOwnedCoreIfNeeded()
            })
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
                        keepAwake: savedKeepAwake,
                        uiLanguage: self.resolvedLanguage()
                    )
                } else {
                    self.postSettingsUpdate(uiLanguage: self.resolvedLanguage())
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
            "keepAwake": keepAwakeEnabled,
            "inputLock": inputLockEnabled,
            "launchAtLogin": LaunchAtLogin.isEnabled(),
            "onboardingDismissed": onboardingDismissed,
            "language": resolvedLanguage(),
            "languagePreference": uiLanguagePref,
            "permAx": axSensor.isAccessibilityTrusted(prompt: false),
            "permScreen": CGPreflightScreenCaptureAccess(),
            "permMic": micStr,
            "update": updateManager.stateDict(),
            "wakeWord": wakeWordEngine.stateDict(
                languagePref: wakeWordLanguagePref,
                configuredKeyword: wakeWordKeyword,
                sensitivityPref: wakeWordSensitivity,
                enrolledCount: currentWakeWordEnrolledLines().count,
                enrollmentState: enrollmentStateDict()
            ),
            "shortcuts": [
                "ptt": pttShortcut.displayString,
                "pttIsDefault": pttShortcut == .defaultPtt,
                "approve": approveShortcut.displayString,
                "approveIsDefault": approveShortcut == .defaultApprove,
                "settings": settingsShortcut.displayString,
                "settingsIsDefault": settingsShortcut == .defaultSettings,
                "recordingTarget": recordingShortcutTarget ?? "",
                "errorMessage": shortcutErrorMessage
            ]
        ]
        settingsWindow.render(state: state)
    }

    private func pushPermissionsOnly() {
        upgradeHotkeyTapIfPossible()
        let micStatus = AudioEngine.microphoneAuthorizationStatus()
        let micStr: String
        switch micStatus {
        case .authorized: micStr = "authorized"
        case .notDetermined: micStr = "notDetermined"
        default: micStr = "denied"
        }
        let state: [String: Any] = [
            "permAx": axSensor.isAccessibilityTrusted(prompt: false),
            "permScreen": CGPreflightScreenCaptureAccess(),
            "permMic": micStr
        ]
        settingsWindow.renderPermissions(state: state)
    }

    private func showFloatingNotice(_ text: String, actionLabel: String? = nil) {
        noticeDismissWorkItem?.cancel()
        noticeText = text
        noticeActionLabel = actionLabel ?? L("Open Settings", "설정 열기")
        pushPresenceState()
        let work = DispatchWorkItem { [weak self] in
            self?.clearFloatingNotice()
        }
        noticeDismissWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 4.2, execute: work)
    }

    private func clearFloatingNotice() {
        noticeDismissWorkItem?.cancel()
        noticeDismissWorkItem = nil
        if !noticeText.isEmpty {
            noticeText = ""
            noticeActionLabel = ""
            pushPresenceState()
        }
    }

    private func cleanCaptionText(_ raw: String) -> String {
        return raw
            .components(separatedBy: .whitespacesAndNewlines)
            .filter { !$0.isEmpty }
            .joined(separator: " ")
    }

    private func showFloatingResult(_ rawText: String, outcome: String) {
        resultDismissWorkItem?.cancel()
        let cleaned = cleanCaptionText(rawText)
        guard !cleaned.isEmpty else {
            resultCaptionText = ""
            resultCaptionOutcome = "none"
            resultShownAt = 0
            resultDismissWorkItem = nil
            return
        }
        resultCaptionText = cleaned
        resultCaptionOutcome = outcome
        resultShownAt = Date().timeIntervalSince1970

        // Only auto-dismiss brief abort confirmations; completed & error captions
        // stay visible until dismissed with Esc, the dismiss button, or a new voice/task start.
        guard outcome == "aborted" else {
            resultDismissWorkItem = nil
            return
        }
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            self.clearFloatingResult()
            self.pushPresenceState()
        }
        resultDismissWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5, execute: work)
    }

    private func clearFloatingResult() {
        resultDismissWorkItem?.cancel()
        resultDismissWorkItem = nil
        resultCaptionText = ""
        resultCaptionOutcome = "none"
        resultShownAt = 0
    }

    private func dismissFloatingResultIfNeeded() {
        guard !resultCaptionText.isEmpty else { return }
        overlay.clearTarget()
        clearFloatingResult()
        pushPresenceState()
    }

    private func localizedKillReason(_ reason: String) -> String {
        switch reason {
        case "menu_stop": return L("Stopped from menu", "메뉴에서 중단됨")
        case "esc_double_tap": return L("Stopped with Esc×2", "Esc×2로 중단됨")
        case "mouse_moved": return L("Stopped by mouse move", "마우스 이동으로 중단됨")
        default: return L("Task stopped", "작업 중단됨")
        }
    }

    private func setupAudioEngine() {
        audioEngine.onInputLevel = { [weak self] level in
            guard let self = self else { return }
            if self.isVoiceListeningActive() {
                self.currentInputLevel = level
                self.pushPresenceState()
            } else {
                self.currentInputLevel = 0.0
            }
        }
        audioEngine.onCaptureRestartFailed = { [weak self] in
            guard let self = self else { return }
            self.isWakeCaptureArmed = false
            guard self.wakeWordEnabled && self.wakeWordEngine.isReady else { return }
            DispatchQueue.main.asyncAfter(deadline: .now() + 2.0) { [weak self] in
                guard let self = self, self.wakeWordEnabled && self.wakeWordEngine.isReady else { return }
                self.startArmedWakeCaptureIfNeeded()
            }
        }
    }

    private func setupWakeWordEngine() {
        wakeWordEngine.onStateChange = { [weak self] in
            guard let self = self else { return }
            if self.wakeWordEnabled && self.wakeWordEngine.isReady {
                self.startArmedWakeCaptureIfNeeded()
            } else {
                self.stopArmedWakeCaptureIfNeeded()
            }
            if self.settingsWindow.isVisible {
                self.pushSettingsState()
            }
        }
        wakeWordEngine.onWakeWordDetected = { [weak self] _ in
            guard let self = self else { return }
            self.beginWakeCommand()
        }
        if wakeWordEnabled {
            if AudioEngine.microphoneAuthorizationStatus() == .authorized {
                enableWakeWordEngine()
            } else {
                wakeWordEnabled = false
                UserDefaults.standard.set(false, forKey: PrefKey.wakeWordEnabled)
            }
        }
    }

    private func applyWakeWordSettings(enabled: Bool?, keyword: String?, language: String?, sensitivity: String?) {
        let ud = UserDefaults.standard
        let shouldCancelEnroll = (enabled == false) || (keyword != nil) || (language != nil)
        if shouldCancelEnroll {
            if isWakeEnrolling {
                cancelWakeEnrollment()
            } else if wakeEnrollPhase == "error" {
                wakeEnrollPhase = "idle"
                wakeEnrollMessage = ""
            }
        }
        if let kw = keyword {
            let trimmed = kw.trimmingCharacters(in: .whitespacesAndNewlines)
            wakeWordKeyword = trimmed
            ud.set(trimmed, forKey: PrefKey.wakeWordKeyword)
        }
        if let lang = language {
            let normalized = (lang == "ko") ? "ko" : "en"
            wakeWordLanguagePref = normalized
            ud.set(normalized, forKey: PrefKey.wakeWordLanguage)
        }
        if let sens = sensitivity {
            let normalized = WakeWordEngine.normalizedSensitivity(sens)
            wakeWordSensitivity = normalized
            ud.set(normalized, forKey: PrefKey.wakeWordSensitivity)
        }
        if let nextEnabled = enabled {
            wakeWordEnabled = nextEnabled
            ud.set(nextEnabled, forKey: PrefKey.wakeWordEnabled)
        }

        if wakeWordEnabled {
            let micStatus = AudioEngine.microphoneAuthorizationStatus()
            if micStatus == .notDetermined {
                NSApp.activate(ignoringOtherApps: true)
                AudioEngine.requestMicrophoneAccess { [weak self] granted in
                    guard let self = self else { return }
                    if granted {
                        self.enableWakeWordEngine()
                    } else {
                        self.wakeWordEnabled = false
                        ud.set(false, forKey: PrefKey.wakeWordEnabled)
                        self.showFloatingNotice(self.L("Microphone permission is required for Wake Word.", "호출어 자동 듣기를 쓰려면 마이크 권한이 필요합니다."))
                    }
                    self.pushSettingsState()
                }
            } else if micStatus == .authorized {
                enableWakeWordEngine()
            } else {
                wakeWordEnabled = false
                ud.set(false, forKey: PrefKey.wakeWordEnabled)
                showFloatingNotice(L("Microphone permission is required for Wake Word.", "호출어 자동 듣기를 쓰려면 마이크 권한이 필요합니다."))
            }
        } else {
            if wakeCommandActive {
                finishWakeCommand(sendAudioEnd: false)
            }
            wakeWordEngine.disable()
            stopArmedWakeCaptureIfNeeded()
        }
        pushSettingsState()
    }

    // MARK: - Wake Word 3-Take Voice Enrollment

    private func startWakeEnrollment() {
        guard !isScreenLocked else { return }
        guard wakeWordEnabled && wakeWordEngine.isReady else { return }
        let micStatus = AudioEngine.microphoneAuthorizationStatus()
        if micStatus == .notDetermined {
            NSApp.activate(ignoringOtherApps: true)
            AudioEngine.requestMicrophoneAccess { [weak self] granted in
                guard let self = self else { return }
                if granted {
                    self.startWakeEnrollment()
                } else {
                    self.showFloatingNotice(self.L("Microphone permission is required for Wake Word.", "호출어 자동 듣기를 쓰려면 마이크 권한이 필요합니다."))
                }
            }
            return
        }
        guard micStatus == .authorized else {
            showFloatingNotice(L("Microphone permission is required for Wake Word.", "호출어 자동 듣기를 쓰려면 마이크 권한이 필요합니다."))
            return
        }

        if wakeCommandActive {
            finishWakeCommand(sendAudioEnd: false)
        }
        wakeEnrollNextStepWorkItem?.cancel()
        wakeEnrollNextStepWorkItem = nil
        wakeEnrollGeneration += 1
        isWakeEnrolling = true
        wakeEnrollStep = 1
        wakeEnrollCollected = []
        wakeEnrollMessage = ""
        beginWakeEnrollTake()
        startArmedWakeCaptureIfNeeded()
        pushSettingsState()
    }

    private func beginWakeEnrollTake() {
        guard isWakeEnrolling else { return }
        wakeEnrollPhase = "listening"
        wakeEnrollSpeechDetected = false
        wakeEnrollStartedAt = Date().timeIntervalSince1970
        wakeEnrollLastSpeechAt = wakeEnrollStartedAt
        wakeEnrollPreRoll.removeAll()
        wakeEnrollBuffer.removeAll(keepingCapacity: true)
        pushSettingsState()
    }

    private func cancelWakeEnrollment() {
        wakeEnrollNextStepWorkItem?.cancel()
        wakeEnrollNextStepWorkItem = nil
        wakeEnrollGeneration += 1
        isWakeEnrolling = false
        wakeEnrollStep = 0
        wakeEnrollPhase = "idle"
        wakeEnrollMessage = ""
        wakeEnrollCollected.removeAll()
        wakeEnrollPreRoll.removeAll()
        wakeEnrollBuffer.removeAll(keepingCapacity: true)
        wakeEnrollSpeechDetected = false
        if !wakeWordEnabled || !wakeWordEngine.isReady {
            stopArmedWakeCaptureIfNeeded()
        } else {
            wakeWordEngine.resetStream()
        }
        pushSettingsState()
    }

    private func clearWakeEnrollment() {
        let key = wakeWordEnrollmentKey(language: resolvedWakeWordLanguage(), keyword: effectiveWakeWordKeyword())
        wakeWordEnrolledMap.removeValue(forKey: key)
        UserDefaults.standard.set(wakeWordEnrolledMap, forKey: PrefKey.wakeWordEnrolledMap)
        if isWakeEnrolling {
            cancelWakeEnrollment()
        } else if wakeEnrollPhase == "error" {
            wakeEnrollPhase = "idle"
            wakeEnrollMessage = ""
        }
        if wakeWordEnabled {
            enableWakeWordEngine()
        }
        pushSettingsState()
    }

    private func processWakeEnrollmentChunk(rawData: Data, level: Float) {
        guard isWakeEnrolling, wakeEnrollPhase == "listening" else { return }
        let now = Date().timeIntervalSince1970
        if level >= wakeCommandSpeechThreshold {
            if !wakeEnrollSpeechDetected {
                wakeEnrollSpeechDetected = true
                wakeEnrollStartedAt = now
                for pre in wakeEnrollPreRoll {
                    wakeEnrollBuffer.append(pre)
                }
                wakeEnrollPreRoll.removeAll()
            }
            wakeEnrollLastSpeechAt = now
            wakeEnrollBuffer.append(rawData)
        } else if wakeEnrollSpeechDetected {
            wakeEnrollBuffer.append(rawData)
        } else {
            wakeEnrollPreRoll.append(rawData)
            if wakeEnrollPreRoll.count > 3 {
                wakeEnrollPreRoll.removeFirst(wakeEnrollPreRoll.count - 3)
            }
            if now - wakeEnrollStartedAt >= 6.0 {
                wakeEnrollNextStepWorkItem?.cancel()
                wakeEnrollNextStepWorkItem = nil
                isWakeEnrolling = false
                wakeEnrollPhase = "error"
                wakeEnrollMessage = L("No voice detected. Please try again.", "음성이 감지되지 않았습니다. 다시 시도해 주세요.")
                wakeEnrollPreRoll.removeAll()
                wakeEnrollBuffer.removeAll(keepingCapacity: true)
                wakeWordEngine.resetStream()
                pushSettingsState()
                return
            }
            return
        }

        if wakeEnrollSpeechDetected && (now - wakeEnrollLastSpeechAt >= 0.65 || now - wakeEnrollStartedAt >= 2.8) {
            let captured = wakeEnrollBuffer
            wakeEnrollBuffer.removeAll(keepingCapacity: true)
            wakeEnrollPreRoll.removeAll()
            wakeEnrollSpeechDetected = false
            wakeEnrollPhase = "processing"
            wakeEnrollMessage = ""
            pushSettingsState()

            let lang = resolvedWakeWordLanguage()
            let enrollGen = wakeEnrollGeneration
            wakeWordEngine.extractEnrollmentTokenLine(pcm16Data: captured, language: lang) { [weak self] tokenLine in
                guard let self = self, self.isWakeEnrolling, self.wakeEnrollGeneration == enrollGen else { return }
                if let line = tokenLine, !line.isEmpty {
                    if !self.wakeEnrollCollected.contains(line) {
                        self.wakeEnrollCollected.append(line)
                    }
                    if self.wakeEnrollStep < 3 {
                        self.wakeEnrollStep += 1
                        self.wakeEnrollMessage = ""
                        let work = DispatchWorkItem { [weak self] in
                            self?.beginWakeEnrollTake()
                        }
                        self.wakeEnrollNextStepWorkItem = work
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
                    } else {
                        let key = self.wakeWordEnrollmentKey(language: self.resolvedWakeWordLanguage(), keyword: self.effectiveWakeWordKeyword())
                        self.wakeWordEnrolledMap[key] = Array(self.wakeEnrollCollected.prefix(3))
                        while self.wakeWordEnrolledMap.count > 20 {
                            if let dropKey = self.wakeWordEnrolledMap.keys.first(where: { $0 != key }) {
                                self.wakeWordEnrolledMap.removeValue(forKey: dropKey)
                            } else {
                                break
                            }
                        }
                        UserDefaults.standard.set(self.wakeWordEnrolledMap, forKey: PrefKey.wakeWordEnrolledMap)
                        self.isWakeEnrolling = false
                        self.wakeEnrollStep = 0
                        self.wakeEnrollPhase = "done"
                        self.wakeEnrollMessage = ""
                        self.wakeEnrollCollected.removeAll()
                        self.enableWakeWordEngine()
                    }
                } else {
                    self.wakeEnrollMessage = self.L("Please speak a bit more clearly.", "조금 더 또렷하게 다시 말해 주세요.")
                    let work = DispatchWorkItem { [weak self] in
                        self?.beginWakeEnrollTake()
                    }
                    self.wakeEnrollNextStepWorkItem = work
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.35, execute: work)
                }
                self.pushSettingsState()
            }
        }
    }

    private func startArmedWakeCaptureIfNeeded() {
        guard !isScreenLocked else { return }
        guard wakeWordEnabled, wakeWordEngine.isReady else { return }
        if isWakeCaptureArmed && audioEngine.isCaptureActive { return }
        guard !isPttActive else {
            isWakeCaptureArmed = true
            return
        }
        let ok = audioEngine.startCaptureRaw { [weak self] rawData, level in
            self?.handleCapturedRawAudioChunk(rawData: rawData, level: level)
        }
        isWakeCaptureArmed = ok
        if !ok {
            showFloatingNotice(L("Unable to open microphone. Check your input device.", "마이크를 열 수 없습니다. 입력 장치를 확인해 주세요."))
        }
    }

    private func stopArmedWakeCaptureIfNeeded() {
        isWakeCaptureArmed = false
        if !isPttActive && !wakeCommandActive {
            _ = audioEngine.stopCapture(flushRemaining: false)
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
            self.currentStatusMessage = self.L("Ready", "준비 완료")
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
            self.currentStatusMessage = self.L("Waiting for Core", "코어 연결 대기")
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
            self.isVoiceSocketConnected = connected
            if !connected {
                self.voiceState = "disconnected"
                self.clearPendingVoiceFlush()
                if self.isPttActive {
                    self.endPtt(sendAudioEnd: false)
                }
                if self.wakeCommandActive {
                    self.finishWakeCommand(sendAudioEnd: false)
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
                self.pendingFlushTimeoutWorkItem?.cancel()
                self.pendingFlushTimeoutWorkItem = nil
                if self.pendingPttReleaseFlush {
                    self.pendingPttReleaseFlush = false
                    self.pendingVoiceConnectForPtt = false
                    self.flushPreRollChunks()
                    self.voiceBridge.sendAudioEnd()
                } else if self.pendingVoiceConnectForPtt && self.isVoiceListeningActive() {
                    self.pendingVoiceConnectForPtt = false
                    self.flushPreRollChunks()
                }
            } else if self.voiceState == "error" || self.voiceState == "blocked_budget" {
                self.clearPendingVoiceFlush()
                if self.isPttActive {
                    self.endPtt(sendAudioEnd: false)
                }
                if self.wakeCommandActive {
                    self.finishWakeCommand(sendAudioEnd: false)
                }
                let errMsg = msg.message?.trimmingCharacters(in: .whitespacesAndNewlines)
                self.showFloatingNotice(
                    (errMsg?.isEmpty == false) ? errMsg! : self.L("Voice connection failed. Please check your Gemini Live API key.", "음성 연결에 실패했습니다. Gemini Live 음성 키를 확인해 주세요.")
                )
            }

            self.syncAllUI()
        }

        voiceBridge.onAudioOut = { _ in
            // Always silent: never play spoken voice replies
        }

        voiceBridge.onInterrupted = { [weak self] in
            self?.audioEngine.interruptPlayback()
        }

        voiceBridge.onTranscript = { [weak self] role, text, _ in
            guard let self = self, role == "user" else { return }
            let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
            guard !trimmed.isEmpty else { return }
            if self.liveTranscriptText.isEmpty || trimmed.hasPrefix(self.liveTranscriptText) {
                self.liveTranscriptText = trimmed
            } else {
                let rawJoin = self.liveTranscriptText + text.trimmingCharacters(in: .newlines)
                self.liveTranscriptText = rawJoin.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if self.isVoiceListeningActive() {
                self.pushPresenceState()
            }
        }

        voiceBridge.connect()
    }

    // MARK: - Core Messages

    private func handleCoreMessage(_ msg: CoreMessage) {
        switch msg.type {
        case "status":
            let st = msg.state ?? "idle"
            let wasActive = (currentState == "running" || currentState == "waiting_approval")
            let monthly = msg.monthlyUsd ?? currentMonthlyUsd
            let limit = msg.limitUsd ?? currentLimitUsd
            currentMonthlyUsd = monthly
            currentLimitUsd = limit
            currentState = st
            currentStatusMessage = msg.message ?? st

            let isActive = (st == "running" || st == "waiting_approval")
            killSwitch.setTaskActive(isActive)
            if isActive {
                clearFloatingResult()
                if !wasActive {
                    overlay.clearTarget()
                    lastYieldMousePoint = nil
                    lastUserYieldSentAt = 0
                }
                inputDriver.resetAbort()
            }
            if st == "waiting_approval" {
                killSwitch.setPausedForApproval(true)
            } else if st == "running" && pendingApprovalRequestId == nil {
                killSwitch.setPausedForApproval(false)
            }
            if st == "idle" || st == "stopped" || st == "error" {
                approvalReturnApp = nil
            }
            if st != "waiting_approval" && pendingApprovalRequestId != nil && st == "idle" {
                pendingApprovalRequestId = nil
            }
            syncAllUI()

        case "capture_screenshot":
            guard let reqId = msg.requestId else { return }
            screenSensor.capture(displayIndex: msg.display, followFocusedWindow: msg.followFocusedWindow ?? false) { [weak self] frame in
                guard let self = self else { return }
                if let f = frame {
                    self.bridge.send(ScreenshotResultPayload(
                        requestId: reqId,
                        base64Jpeg: f.base64Jpeg,
                        frameHash: f.frameHash,
                        activeApp: f.activeApp,
                        windowId: f.windowId,
                        screenWidth: f.screenWidth,
                        screenHeight: f.screenHeight,
                        displayIndex: f.displayIndex,
                        originX: f.originX,
                        originY: f.originY,
                        displays: f.displays
                    ))
                } else {
                    let displays = self.screenSensor.listDisplays()
                    let first = displays.first
                    self.bridge.send(ScreenshotResultPayload(
                        requestId: reqId,
                        base64Jpeg: "",
                        frameHash: "capture_failed",
                        activeApp: "Unknown",
                        windowId: "",
                        screenWidth: first?.width ?? 1440,
                        screenHeight: first?.height ?? 900,
                        displayIndex: first?.index ?? 1,
                        originX: first?.originX ?? 0,
                        originY: first?.originY ?? 0,
                        displays: displays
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

        case "ax_tree":
            guard let reqId = msg.requestId else { return }
            axSensor.captureTreeSnapshot(maxElements: msg.maxElements ?? 90) { [weak self] res in
                guard let self = self else { return }
                self.bridge.send(AXTreeResultPayload(
                    requestId: reqId,
                    appName: res.appName,
                    windowTitle: res.windowTitle,
                    windowId: res.windowId,
                    elements: res.elements,
                    truncated: res.truncated,
                    available: res.available
                ))
            }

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
            if let front = NSWorkspace.shared.frontmostApplication,
               front.bundleIdentifier != Bundle.main.bundleIdentifier {
                approvalReturnApp = front
            }
            killSwitch.setPausedForApproval(true)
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
                pendingApprovalTitle = L("Approve this action?", "실행을 승인할까요?")
                pendingApprovalReason = rawSummary
            }
            syncAllUI()

        case "task_finished":
            killSwitch.setTaskActive(false)
            overlay.clearClickTarget()
            pendingApprovalRequestId = nil
            lastYieldMousePoint = nil
            lastUserYieldSentAt = 0
            currentState = "idle"
            let finishedStatus = msg.status ?? "completed"
            if finishedStatus == "completed" {
                lastTaskOutcome = "completed"
                let doneText = (msg.summary ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                showFloatingResult(doneText.isEmpty ? L("Done", "작업 완료") : doneText, outcome: "completed")
            } else if finishedStatus == "stopped" {
                lastTaskOutcome = "aborted"
                showFloatingResult(L("Stopped", "작업 중단됨"), outcome: "aborted")
            } else {
                lastTaskOutcome = "error"
                let errText = (msg.summary ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
                showFloatingResult(errText.isEmpty ? L("Stopped due to an error", "작업 오류로 중단됨") : errText, outcome: "error")
            }
            currentStatusMessage = msg.summary ?? L("Ready", "준비 완료")
            syncAllUI()

        case "preview_ui":
            if msg.openSettings == true {
                settingsWindow.show()
            }
            if let previewMode = msg.mode {
                let previewLevel = Float(msg.level ?? (previewMode == "voice_active" ? 0.65 : 0.0))
                let previewCaption: String
                let previewTone: String
                switch previewMode {
                case "voice_active":
                    previewCaption = L("Check today's weather in Safari", "사파리에서 오늘 날씨 알려줘")
                    previewTone = "default"
                case "acting":
                    previewCaption = L("Checking screen", "화면 확인 중")
                    previewTone = "default"
                case "result":
                    previewCaption = L("Finished searching in Safari.", "사파리에서 검색을 완료했습니다.")
                    previewTone = "done"
                default:
                    previewCaption = ""
                    previewTone = "default"
                }
                presencePanel.update(
                    mode: previewMode,
                    level: previewLevel,
                    isListening: previewMode == "voice_active",
                    approvalTitle: previewMode == "approval" ? L("Confirm payment", "최종 결제 확정") : "",
                    approvalReason: previewMode == "approval" ? L("Confirm irreversible action", "되돌릴 수 없는 작업 확인") : "",
                    outcome: previewMode == "result" ? "completed" : "none",
                    captionText: previewCaption,
                    captionTone: previewTone,
                    language: resolvedLanguage()
                )
            }

        default:
            break
        }
    }

    // MARK: - Push-to-Talk Hotkey (⌥Space)

    private func startHotkeyMonitors() {
        if installEventTap() {
            return
        }
        installFallbackMonitors()
    }

    private func isInputLockActive() -> Bool {
        return inputLockEnabled && currentState == "running" && pendingApprovalRequestId == nil
    }

    private func isInputYieldAllowed() -> Bool {
        return !inputLockEnabled && currentState == "running" && pendingApprovalRequestId == nil && !isPttActive
    }

    private func notifyUserInputYield(kind: String, mousePoint: CGPoint? = nil) {
        guard isInputYieldAllowed() else { return }
        if kind == "mouse", let pt = mousePoint {
            if let lastPt = lastYieldMousePoint {
                let dist = hypot(pt.x - lastPt.x, pt.y - lastPt.y)
                if dist < 10.0 {
                    return
                }
            }
            lastYieldMousePoint = pt
        }
        let now = Date().timeIntervalSince1970
        guard now - lastUserYieldSentAt >= 0.20 else { return }
        lastUserYieldSentAt = now
        DispatchQueue.main.async { [weak self] in
            self?.bridge.send(UserInputActivityPayload(kind: kind))
        }
    }

    private func installEventTap() -> Bool {
        if eventTap != nil {
            return true
        }
        let types: [CGEventType] = [
            .keyDown,
            .keyUp,
            .flagsChanged,
            .leftMouseDown,
            .leftMouseUp,
            .rightMouseDown,
            .rightMouseUp,
            .otherMouseDown,
            .otherMouseUp,
            .mouseMoved,
            .leftMouseDragged,
            .rightMouseDragged,
            .otherMouseDragged,
            .scrollWheel
        ]
        var mask: CGEventMask = 0
        for t in types {
            mask |= (UInt64(1) << UInt64(t.rawValue))
        }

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
            // Always allow Softdive's own synthetic CGEvents
            if event.getIntegerValueField(.eventSourceUserData) == InputDriver.agentEventTag {
                return Unmanaged.passUnretained(event)
            }
            if type == .keyDown || type == .keyUp || type == .flagsChanged {
                if delegate.handleCGKeyEvent(type: type, event: event) {
                    return nil
                }
                if type == .flagsChanged {
                    return Unmanaged.passUnretained(event)
                }
                // Always allow Esc so Esc×2 emergency stop works while input lock is active
                let kc = UInt16(event.getIntegerValueField(.keyboardEventKeycode))
                if kc == 53 {
                    return Unmanaged.passUnretained(event)
                }
                if delegate.isInputLockActive() {
                    return nil
                }
                if type == .keyDown && delegate.isInputYieldAllowed() {
                    delegate.notifyUserInputYield(kind: "keyboard")
                }
                return Unmanaged.passUnretained(event)
            }
            // Block physical mouse & scroll events while input lock is active
            if delegate.isInputLockActive() {
                return nil
            }
            if delegate.isInputYieldAllowed() {
                switch type {
                case .mouseMoved, .leftMouseDragged, .rightMouseDragged, .otherMouseDragged:
                    delegate.notifyUserInputYield(kind: "mouse", mousePoint: event.location)
                case .leftMouseDown, .rightMouseDown, .otherMouseDown, .scrollWheel:
                    delegate.notifyUserInputYield(kind: "mouse", mousePoint: nil)
                default:
                    break
                }
            }
            return Unmanaged.passUnretained(event)
        }

        let userInfo = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: mask,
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
            guard let self = self else { return }
            let handled = self.handleKeyEvent(event)
            if !handled && event.type == .keyDown && event.keyCode != 53 {
                self.notifyUserInputYield(kind: "keyboard")
            }
        }
        localKeyMonitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .keyUp]) { [weak self] event in
            guard let self = self else { return event }
            let handled = self.handleKeyEvent(event)
            if !handled && event.type == .keyDown && event.keyCode != 53 {
                self.notifyUserInputYield(kind: "keyboard")
            }
            return handled ? nil : event
        }
        globalFlagsMonitor = NSEvent.addGlobalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            self?.handleFlagsChanged(event)
        }
        localFlagsMonitor = NSEvent.addLocalMonitorForEvents(matching: .flagsChanged) { [weak self] event in
            self?.handleFlagsChanged(event)
            return event
        }
        globalMouseMonitor = NSEvent.addGlobalMonitorForEvents(matching: [.mouseMoved, .leftMouseDown, .rightMouseDown, .scrollWheel]) { [weak self] event in
            guard let self = self else { return }
            let cgType: CGEventType
            switch event.type {
            case .leftMouseDown: cgType = .leftMouseDown
            case .rightMouseDown: cgType = .rightMouseDown
            case .scrollWheel: cgType = .scrollWheel
            default: cgType = .mouseMoved
            }
            let loc = CGEvent(source: nil)?.location ?? .zero
            if cgType == .mouseMoved {
                if !self.killSwitch.isRecentAgentMotion() {
                    self.notifyUserInputYield(kind: "mouse", mousePoint: loc)
                }
            } else {
                self.notifyUserInputYield(kind: "mouse", mousePoint: nil)
            }
        }
    }

    private func removeFallbackMonitors() {
        if let m = globalKeyMonitor { NSEvent.removeMonitor(m) }
        if let m = localKeyMonitor { NSEvent.removeMonitor(m) }
        if let m = globalFlagsMonitor { NSEvent.removeMonitor(m) }
        if let m = localFlagsMonitor { NSEvent.removeMonitor(m) }
        if let m = globalMouseMonitor { NSEvent.removeMonitor(m) }
        globalKeyMonitor = nil
        localKeyMonitor = nil
        globalFlagsMonitor = nil
        localFlagsMonitor = nil
        globalMouseMonitor = nil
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

    private func runOnMainSyncIfNeeded(_ block: @escaping () -> Void) {
        if Thread.isMainThread {
            block()
        } else {
            DispatchQueue.main.async(execute: block)
        }
    }

    private func updateSettingsMenuShortcut() {
        guard settingsMenuItem != nil else { return }
        let equiv = settingsShortcut.menuKeyEquivalent()
        settingsMenuItem.keyEquivalent = equiv.key
        settingsMenuItem.keyEquivalentModifierMask = equiv.key.isEmpty ? [] : equiv.modifiers
    }

    private func saveShortcuts() {
        let ud = UserDefaults.standard
        ud.set(Int(pttShortcut.keyCode), forKey: PrefKey.pttShortcutKeyCode)
        ud.set(Int(pttShortcut.modifiers), forKey: PrefKey.pttShortcutModifiers)
        ud.set(Int(approveShortcut.keyCode), forKey: PrefKey.approveShortcutKeyCode)
        ud.set(Int(approveShortcut.modifiers), forKey: PrefKey.approveShortcutModifiers)
        ud.set(Int(settingsShortcut.keyCode), forKey: PrefKey.settingsShortcutKeyCode)
        ud.set(Int(settingsShortcut.modifiers), forKey: PrefKey.settingsShortcutModifiers)
    }

    private func startShortcutRecording(target: String) {
        guard target == "ptt" || target == "approve" || target == "settings" else { return }
        if isWakeEnrolling {
            cancelWakeEnrollment()
        }
        if isPttActive {
            endPtt(sendAudioEnd: false)
        }
        if wakeCommandActive {
            finishWakeCommand(sendAudioEnd: false)
        }
        recordingShortcutTarget = target
        pendingStandaloneModifierKeyCode = nil
        shortcutErrorMessage = ""
        pushSettingsState()
    }

    private func cancelShortcutRecording() {
        recordingShortcutTarget = nil
        pendingStandaloneModifierKeyCode = nil
        shortcutErrorMessage = ""
        pushSettingsState()
    }

    private func resetShortcut(target: String) {
        if target == "ptt" || target == "all" {
            pttShortcut = .defaultPtt
        }
        if target == "approve" || target == "all" {
            approveShortcut = .defaultApprove
        }
        if target == "settings" || target == "all" {
            settingsShortcut = .defaultSettings
        }
        if pttShortcut == approveShortcut || pttShortcut == settingsShortcut || approveShortcut == settingsShortcut {
            pttShortcut = .defaultPtt
            approveShortcut = .defaultApprove
            settingsShortcut = .defaultSettings
        }
        recordingShortcutTarget = nil
        pendingStandaloneModifierKeyCode = nil
        shortcutErrorMessage = ""
        saveShortcuts()
        updateSettingsMenuShortcut()
        syncAllUI()
    }

    private func handleRecordingFlagsChanged(keyCode: UInt16, isPressed: Bool, hasOtherMods: Bool) {
        guard recordingShortcutTarget == "ptt" else {
            pendingStandaloneModifierKeyCode = nil
            return
        }
        guard ShortcutBinding.isStandalonePttModifierKey(keyCode) else {
            pendingStandaloneModifierKeyCode = nil
            return
        }
        if isPressed {
            if !hasOtherMods {
                pendingStandaloneModifierKeyCode = keyCode
            } else {
                pendingStandaloneModifierKeyCode = nil
            }
        } else {
            if pendingStandaloneModifierKeyCode == keyCode && !hasOtherMods {
                pendingStandaloneModifierKeyCode = nil
                handleShortcutCapture(keyCode: keyCode, modifiers: 0)
            } else {
                pendingStandaloneModifierKeyCode = nil
            }
        }
    }

    private func handleShortcutCapture(keyCode: UInt16, modifiers: UInt32) {
        guard let target = recordingShortcutTarget else { return }
        pendingStandaloneModifierKeyCode = nil
        let normKeyCode = ShortcutBinding.normalizedKeyCode(keyCode)
        let allowStandalone = (target == "ptt")
        if ShortcutBinding.isModifierKey(normKeyCode) && !(allowStandalone && modifiers == 0 && ShortcutBinding.isStandalonePttModifierKey(normKeyCode)) {
            return
        }
        if normKeyCode == 53 && modifiers == 0 {
            cancelShortcutRecording()
            return
        }
        if (normKeyCode == 51 || normKeyCode == 117) && modifiers == 0 {
            resetShortcut(target: target)
            return
        }

        let candidate = ShortcutBinding(keyCode: normKeyCode, modifiers: modifiers)
        guard candidate.isValidCustomBinding(allowStandaloneModifier: allowStandalone) else {
            if candidate.isReservedSystemCombo() {
                shortcutErrorMessage = L("That shortcut is reserved by macOS.", "macOS 시스템 예약 단축키는 사용할 수 없습니다.")
            } else if allowStandalone {
                shortcutErrorMessage = L("Use a modifier combo (⌃ ⌥ ⇧ ⌘), F1–F19, or a standalone modifier/Fn key.", "보조키(⌃ ⌥ ⇧ ⌘) 조합, F1–F19, 또는 단독 보조키/Fn을 사용해 주세요.")
            } else {
                shortcutErrorMessage = L("Include a modifier key (⌃ ⌥ ⇧ ⌘) or use F1–F19.", "보조키(⌃ ⌥ ⇧ ⌘)를 함께 누르거나 F1–F19를 사용해 주세요.")
            }
            pushSettingsState()
            return
        }

        var others: [ShortcutBinding] = []
        if target != "ptt" { others.append(pttShortcut) }
        if target != "approve" { others.append(approveShortcut) }
        if target != "settings" { others.append(settingsShortcut) }
        if others.contains(candidate) {
            shortcutErrorMessage = L("Already used by another Softdive shortcut.", "다른 Softdive 단축키와 중복됩니다.")
            pushSettingsState()
            return
        }

        if target == "ptt" {
            pttShortcut = candidate
        } else if target == "approve" {
            approveShortcut = candidate
        } else if target == "settings" {
            settingsShortcut = candidate
        }
        recordingShortcutTarget = nil
        shortcutErrorMessage = ""
        saveShortcuts()
        updateSettingsMenuShortcut()
        syncAllUI()
    }

    private func handleCGKeyEvent(type: CGEventType, event: CGEvent) -> Bool {
        if recordingShortcutTarget != nil {
            let keyCode = UInt16(event.getIntegerValueField(.keyboardEventKeycode))
            if type == .flagsChanged {
                let isPressed = ShortcutBinding.isModifierPressed(keyCode: keyCode, cgFlags: event.flags)
                let hasOther = ShortcutBinding.hasAnyOtherModifier(keyCode: keyCode, cgFlags: event.flags)
                runOnMainSyncIfNeeded { [weak self] in
                    self?.handleRecordingFlagsChanged(keyCode: keyCode, isPressed: isPressed, hasOtherMods: hasOther)
                }
                return false
            }
            let isRepeat = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
            if type == .keyDown && !isRepeat {
                let mods = ShortcutBinding.modifiers(from: event.flags)
                runOnMainSyncIfNeeded { [weak self] in
                    self?.handleShortcutCapture(keyCode: keyCode, modifiers: mods)
                }
            }
            return true
        }

        if type == .flagsChanged {
            let keyCode = UInt16(event.getIntegerValueField(.keyboardEventKeycode))
            if pttShortcut.isStandaloneModifier {
                let isPressed = ShortcutBinding.isModifierPressed(keyCode: pttShortcut.keyCode, cgFlags: event.flags)
                let hasOther = ShortcutBinding.hasAnyOtherModifier(keyCode: pttShortcut.keyCode, cgFlags: event.flags)
                if keyCode == pttShortcut.keyCode && isPressed && !hasOther && !isPttActive {
                    runOnMainSyncIfNeeded { [weak self] in
                        self?.beginPtt()
                    }
                } else if isPttActive && (!isPressed || hasOther) {
                    runOnMainSyncIfNeeded { [weak self] in
                        self?.endPtt()
                    }
                }
                return false
            }
            let currentMods = ShortcutBinding.modifiers(from: event.flags)
            if isPttActive && pttShortcut.modifiers != 0 && (currentMods & pttShortcut.modifiers) != pttShortcut.modifiers {
                runOnMainSyncIfNeeded { [weak self] in
                    self?.endPtt()
                }
            }
            return false
        }

        let keyCode = UInt16(event.getIntegerValueField(.keyboardEventKeycode))
        let normKeyCode = ShortcutBinding.normalizedKeyCode(keyCode)
        let isRepeat = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
        let currentMods = ShortcutBinding.modifiers(from: event.flags)

        if pendingApprovalRequestId != nil && type == .keyDown && !isRepeat {
            if normKeyCode == approveShortcut.keyCode && currentMods == approveShortcut.modifiers {
                DispatchQueue.main.async { [weak self] in
                    self?.resolvePendingApproval(approved: true)
                }
                return true
            }
            if keyCode == 53 { // Escape always cancels safely
                DispatchQueue.main.async { [weak self] in
                    self?.resolvePendingApproval(approved: false)
                }
                return true
            }
        }

        if pendingApprovalRequestId == nil && type == .keyDown && !isRepeat && keyCode == 53 && isWakeEnrolling {
            DispatchQueue.main.async { [weak self] in
                self?.cancelWakeEnrollment()
            }
            return true
        }

        if pendingApprovalRequestId == nil && type == .keyDown && !isRepeat && keyCode == 53 && wakeCommandActive {
            DispatchQueue.main.async { [weak self] in
                self?.finishWakeCommand(sendAudioEnd: false)
            }
            return true
        }

        if pendingApprovalRequestId == nil && type == .keyDown && !isRepeat && keyCode == 53 && !noticeText.isEmpty {
            DispatchQueue.main.async { [weak self] in
                self?.clearFloatingNotice()
            }
            return true
        }

        if pendingApprovalRequestId == nil && type == .keyDown && !isRepeat && keyCode == 53 && !resultCaptionText.isEmpty {
            if Date().timeIntervalSince1970 - resultShownAt >= 0.20 {
                DispatchQueue.main.async { [weak self] in
                    self?.dismissFloatingResultIfNeeded()
                }
                return true
            }
            return false
        }

        if type == .keyDown,
           !isRepeat,
           normKeyCode == settingsShortcut.keyCode,
           currentMods == settingsShortcut.modifiers,
           currentState != "running",
           pendingApprovalRequestId == nil,
           !isPttActive,
           !wakeCommandActive {
            DispatchQueue.main.async { [weak self] in
                self?.settingsWindow.show()
            }
            return true
        }

        if pttShortcut.isStandaloneModifier {
            if type == .keyDown && isPttActive {
                runOnMainSyncIfNeeded { [weak self] in
                    self?.endPtt(sendAudioEnd: false)
                }
            }
            return false
        }

        guard normKeyCode == pttShortcut.keyCode else { return false }

        if type == .keyDown {
            if isPttActive && isRepeat {
                return true
            }
            guard currentMods == pttShortcut.modifiers else { return false }

            if !isRepeat && !isPttActive {
                runOnMainSyncIfNeeded { [weak self] in
                    self?.beginPtt()
                }
            }
            return true
        }

        if type == .keyUp && isPttActive {
            runOnMainSyncIfNeeded { [weak self] in
                self?.endPtt()
            }
            return true
        }

        return false
    }

    @discardableResult
    private func handleKeyEvent(_ event: NSEvent) -> Bool {
        if recordingShortcutTarget != nil {
            if event.type == .keyDown && !event.isARepeat {
                let mods = ShortcutBinding.modifiers(from: event.modifierFlags)
                runOnMainSyncIfNeeded { [weak self] in
                    self?.handleShortcutCapture(keyCode: event.keyCode, modifiers: mods)
                }
            }
            return true
        }

        let currentMods = ShortcutBinding.modifiers(from: event.modifierFlags)
        let normKeyCode = ShortcutBinding.normalizedKeyCode(event.keyCode)
        // Inline approval keyboard shortcuts (custom approve shortcut / Esc = cancel)
        if pendingApprovalRequestId != nil && event.type == .keyDown && !event.isARepeat {
            if normKeyCode == approveShortcut.keyCode && currentMods == approveShortcut.modifiers {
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

        if pendingApprovalRequestId == nil && event.type == .keyDown && !event.isARepeat && event.keyCode == 53 && isWakeEnrolling {
            DispatchQueue.main.async { [weak self] in
                self?.cancelWakeEnrollment()
            }
            return true
        }

        if pendingApprovalRequestId == nil && event.type == .keyDown && !event.isARepeat && event.keyCode == 53 && wakeCommandActive {
            DispatchQueue.main.async { [weak self] in
                self?.finishWakeCommand(sendAudioEnd: false)
            }
            return true
        }

        if pendingApprovalRequestId == nil && event.type == .keyDown && !event.isARepeat && event.keyCode == 53 && !noticeText.isEmpty {
            DispatchQueue.main.async { [weak self] in
                self?.clearFloatingNotice()
            }
            return true
        }

        if pendingApprovalRequestId == nil && event.type == .keyDown && !event.isARepeat && event.keyCode == 53 && !resultCaptionText.isEmpty {
            if Date().timeIntervalSince1970 - resultShownAt >= 0.20 {
                DispatchQueue.main.async { [weak self] in
                    self?.dismissFloatingResultIfNeeded()
                }
                return true
            }
            return false
        }

        if event.type == .keyDown,
           !event.isARepeat,
           normKeyCode == settingsShortcut.keyCode,
           currentMods == settingsShortcut.modifiers,
           currentState != "running",
           pendingApprovalRequestId == nil,
           !isPttActive,
           !wakeCommandActive {
            DispatchQueue.main.async { [weak self] in
                self?.settingsWindow.show()
            }
            return true
        }

        if pttShortcut.isStandaloneModifier {
            if event.type == .keyDown && isPttActive {
                runOnMainSyncIfNeeded { [weak self] in
                    self?.endPtt(sendAudioEnd: false)
                }
            }
            return false
        }

        guard normKeyCode == pttShortcut.keyCode else { return false }

        if event.type == .keyDown {
            guard currentMods == pttShortcut.modifiers else { return false }

            if !event.isARepeat && !isPttActive {
                runOnMainSyncIfNeeded { [weak self] in
                    self?.beginPtt()
                }
            }
            return true
        }

        if event.type == .keyUp && isPttActive {
            runOnMainSyncIfNeeded { [weak self] in
                self?.endPtt()
            }
            return true
        }

        return false
    }

    private func handleFlagsChanged(_ event: NSEvent) {
        if recordingShortcutTarget != nil {
            let isPressed = ShortcutBinding.isModifierPressed(keyCode: event.keyCode, nsFlags: event.modifierFlags)
            let hasOther = ShortcutBinding.hasAnyOtherModifier(keyCode: event.keyCode, nsFlags: event.modifierFlags)
            runOnMainSyncIfNeeded { [weak self] in
                self?.handleRecordingFlagsChanged(keyCode: event.keyCode, isPressed: isPressed, hasOtherMods: hasOther)
            }
            return
        }
        if pttShortcut.isStandaloneModifier {
            let isPressed = ShortcutBinding.isModifierPressed(keyCode: pttShortcut.keyCode, nsFlags: event.modifierFlags)
            let hasOther = ShortcutBinding.hasAnyOtherModifier(keyCode: pttShortcut.keyCode, nsFlags: event.modifierFlags)
            if event.keyCode == pttShortcut.keyCode && isPressed && !hasOther && !isPttActive {
                runOnMainSyncIfNeeded { [weak self] in
                    self?.beginPtt()
                }
            } else if isPttActive && (!isPressed || hasOther) {
                runOnMainSyncIfNeeded { [weak self] in
                    self?.endPtt()
                }
            }
            return
        }
        let currentMods = ShortcutBinding.modifiers(from: event.modifierFlags)
        if isPttActive && pttShortcut.modifiers != 0 && (currentMods & pttShortcut.modifiers) != pttShortcut.modifiers {
            runOnMainSyncIfNeeded { [weak self] in
                self?.endPtt()
            }
        }
    }

    // MARK: - Voice Capture (Push-to-Talk)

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
            currentStatusMessage = L("Microphone permission required", "마이크 권한 허용 필요")
            showFloatingNotice(L("Please allow microphone access.", "마이크 권한을 허용해 주세요."))
            syncAllUI()
        @unknown default:
            break
        }
    }

    private func beginPtt() {
        guard !isPttActive else { return }
        if isWakeEnrolling {
            cancelWakeEnrollment()
        }
        if wakeCommandActive {
            finishWakeCommand(sendAudioEnd: false)
        }
        ensureMicrophonePermission { [weak self] in
            guard let self = self, !self.isPttActive else { return }
            self.isPttActive = true
            self.pendingPttReleaseFlush = false
            self.preRollChunks.removeAll()
            self.liveTranscriptText = ""
            self.clearFloatingResult()
            self.overlay.clearTarget()

            if self.voiceState != "active" {
                self.pendingVoiceConnectForPtt = true
                self.voiceBridge.startLive(videoEnabled: self.videoEnabled)
            } else {
                self.pendingVoiceConnectForPtt = false
            }

            if self.isWakeCaptureArmed && self.audioEngine.isCaptureActive {
                self.syncAllUI()
                return
            }

            let started = self.audioEngine.startCaptureRaw { [weak self] rawData, level in
                self?.handleCapturedRawAudioChunk(rawData: rawData, level: level)
            }
            if !started {
                self.isPttActive = false
                self.pendingVoiceConnectForPtt = false
                self.pendingPttReleaseFlush = false
                self.currentStatusMessage = self.L("Failed to open microphone", "마이크 장치 열기 실패")
                self.showFloatingNotice(self.L("Unable to open microphone. Check your input device.", "마이크를 열 수 없습니다. 입력 장치를 확인해 주세요."))
            }
            self.syncAllUI()
        }
    }

    private func clearPendingVoiceFlush() {
        pendingFlushTimeoutWorkItem?.cancel()
        pendingFlushTimeoutWorkItem = nil
        pendingPttReleaseFlush = false
        pendingVoiceConnectForPtt = false
        preRollChunks.removeAll()
    }

    private func schedulePendingVoiceFlushTimeout() {
        pendingFlushTimeoutWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self else { return }
            guard self.pendingPttReleaseFlush && self.voiceState != "active" else { return }
            self.clearPendingVoiceFlush()
            self.wakeWordEngine.resetStream()
            self.showFloatingNotice(self.L("Voice connection timed out. Please check your Gemini Live key.", "음성 연결 시간이 초과되었습니다. Gemini Live 키를 확인해 주세요."))
            self.syncAllUI()
        }
        pendingFlushTimeoutWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 6.0, execute: work)
    }

    private func beginWakeCommand() {
        guard !isScreenLocked else { return }
        guard wakeWordEnabled, !isPttActive, !wakeCommandActive else { return }
        guard currentState != "disconnected" && isVoiceSocketConnected else {
            showFloatingNotice(L("Waiting for Core connection.", "코어 연결을 기다리는 중입니다."))
            return
        }
        let now = Date().timeIntervalSince1970
        wakeCommandActive = true
        wakeCommandSpeechDetected = false
        wakeCommandStartedAt = now
        wakeCommandLastSpeechAt = now
        clearPendingVoiceFlush()
        liveTranscriptText = ""
        clearFloatingResult()
        overlay.clearTarget()

        if voiceState != "active" {
            pendingVoiceConnectForPtt = true
            voiceBridge.startLive(videoEnabled: videoEnabled)
        } else {
            pendingVoiceConnectForPtt = false
        }
        syncAllUI()
    }

    private func finishWakeCommand(sendAudioEnd: Bool) {
        guard wakeCommandActive else { return }
        wakeCommandActive = false
        wakeCommandSpeechDetected = false
        currentInputLevel = 0.0

        if sendAudioEnd && currentState != "running" {
            firePreCaptureForUtterance()
        }

        if sendAudioEnd && pendingVoiceConnectForPtt && voiceState != "active" {
            pendingPttReleaseFlush = true
            schedulePendingVoiceFlushTimeout()
            wakeWordEngine.resetStream()
            syncAllUI()
            return
        }

        clearPendingVoiceFlush()
        if sendAudioEnd {
            voiceBridge.sendAudioEnd()
        }
        wakeWordEngine.resetStream()
        syncAllUI()
    }

    private func firePreCaptureForUtterance() {
        // Fire non-blocking pre-capture while Gemini Live routes the utterance (~400ms)
        screenSensor.capture(displayIndex: nil) { [weak self] frame in
            guard let self = self, let f = frame, !f.base64Jpeg.isEmpty else { return }
            self.bridge.send(PreCaptureFramePayload(
                base64Jpeg: f.base64Jpeg,
                frameHash: f.frameHash,
                activeApp: f.activeApp,
                windowId: f.windowId,
                screenWidth: f.screenWidth,
                screenHeight: f.screenHeight,
                displayIndex: f.displayIndex,
                originX: f.originX,
                originY: f.originY,
                displays: f.displays
            ))
        }
    }

    private func endPtt(sendAudioEnd: Bool = true) {
        guard isPttActive else { return }
        isPttActive = false
        currentInputLevel = 0.0

        let finalChunk: String?
        if isWakeCaptureArmed {
            finalChunk = nil
            wakeWordEngine.resetStream()
        } else {
            finalChunk = audioEngine.stopCapture(flushRemaining: sendAudioEnd)
        }

        if sendAudioEnd && currentState != "running" {
            firePreCaptureForUtterance()
        }

        if sendAudioEnd && pendingVoiceConnectForPtt && voiceState != "active" {
            if let chunk = finalChunk {
                appendPreRoll(chunk, limit: maxPttPreRollChunks)
            }
            // Live socket is still connecting — preserve captured audio and flush once active
            pendingPttReleaseFlush = true
            schedulePendingVoiceFlushTimeout()
            syncAllUI()
            return
        }

        pendingFlushTimeoutWorkItem?.cancel()
        pendingFlushTimeoutWorkItem = nil
        pendingPttReleaseFlush = false
        pendingVoiceConnectForPtt = false
        if sendAudioEnd {
            if let chunk = finalChunk, voiceState == "active" {
                voiceBridge.sendAudio(base64Pcm16k: chunk)
            }
            voiceBridge.sendAudioEnd()
        }
        preRollChunks.removeAll()
        syncAllUI()
    }

    private func handleCapturedRawAudioChunk(rawData: Data, level: Float) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }

            if self.isPttActive {
                let b64 = rawData.base64EncodedString()
                if self.voiceState == "active" {
                    self.voiceBridge.sendAudio(base64Pcm16k: b64)
                } else {
                    self.appendPreRoll(b64, limit: self.maxPttPreRollChunks)
                }
                self.pushPresenceState()
                return
            }

            if self.isWakeEnrolling {
                self.processWakeEnrollmentChunk(rawData: rawData, level: level)
                return
            }

            if self.wakeCommandActive {
                let now = Date().timeIntervalSince1970
                if level >= self.wakeCommandSpeechThreshold {
                    self.wakeCommandSpeechDetected = true
                    self.wakeCommandLastSpeechAt = now
                }
                let b64 = rawData.base64EncodedString()
                if self.voiceState == "active" {
                    self.voiceBridge.sendAudio(base64Pcm16k: b64)
                } else {
                    self.appendPreRoll(b64, limit: self.maxPttPreRollChunks)
                }
                self.pushPresenceState()

                let elapsed = now - self.wakeCommandStartedAt
                if !self.wakeCommandSpeechDetected && elapsed >= self.wakeCommandNoSpeechTimeout {
                    self.finishWakeCommand(sendAudioEnd: false)
                } else if self.wakeCommandSpeechDetected && (now - self.wakeCommandLastSpeechAt >= self.wakeCommandSilenceEndTimeout) {
                    self.finishWakeCommand(sendAudioEnd: true)
                } else if elapsed >= self.wakeCommandMaxDuration {
                    self.finishWakeCommand(sendAudioEnd: true)
                }
                return
            }

            if self.pendingPttReleaseFlush && self.voiceState != "active" {
                // Utterance already ended; do not append trailing room noise while awaiting Live connect
                return
            }

            if self.wakeWordEnabled && self.wakeWordEngine.isReady {
                self.wakeWordEngine.feedPcm16(data: rawData)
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
        let returnApp = approvalReturnApp
        approvalReturnApp = nil
        pendingApprovalRequestId = nil
        pendingApprovalTitle = ""
        pendingApprovalReason = ""
        killSwitch.setPausedForApproval(false)
        syncAllUI()

        if approved {
            if NSWorkspace.shared.frontmostApplication?.bundleIdentifier == Bundle.main.bundleIdentifier {
                returnApp?.activate(options: [])
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.09) { [weak self] in
                    self?.bridge.send(ApprovalResponsePayload(requestId: reqId, approved: true))
                }
            } else {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.03) { [weak self] in
                    self?.bridge.send(ApprovalResponsePayload(requestId: reqId, approved: true))
                }
            }
        } else {
            bridge.send(ApprovalResponsePayload(requestId: reqId, approved: false))
        }
    }

    // MARK: - Settings & REST Sync

    private func fetchHealthSnapshot() {
        guard let url = URL(string: "http://127.0.0.1:4789/health") else { return }
        var req = URLRequest(url: url)
        let token = coreLauncher.authToken
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        URLSession.shared.dataTask(with: req) { [weak self] data, _, error in
            guard let self = self, error == nil, let data = data,
                  let snap = try? JSONDecoder().decode(CoreHealthSnapshot.self, from: data) else {
                return
            }
            DispatchQueue.main.async {
                if let hd = snap.hybridDomEnabled { self.hybridDomEnabled = hd }
                if let ka = snap.keepAwakeEnabled { self.keepAwakeEnabled = ka }
                if let hk = snap.hasApiKey { self.hasApiKey = hk }
                if let hsl = snap.hasSeparateLiveKey { self.hasSeparateLiveKey = hsl }
                if let ap = snap.actionProvider {
                    self.activeProviderLabel = (ap == "claude") ? "Claude" : "Antigravity"
                }
                if let am = snap.actionModel {
                    if am.contains("helium") { self.activeModelLabel = "Helium" }
                    else if am.contains("hydrogen") { self.activeModelLabel = "Hydrogen" }
                    else if am.contains("carbon") { self.activeModelLabel = "Carbon" }
                    else if am.contains("neon") { self.activeModelLabel = "Neon" }
                    else if am.contains("sonnet") { self.activeModelLabel = "Sonnet 5.6" }
                    else if am.contains("opus") { self.activeModelLabel = "Opus 5.6" }
                    else if am.contains("haiku") { self.activeModelLabel = "Haiku 5.5" }
                    else { self.activeModelLabel = am }
                }
                if let mu = snap.monthlyUsd { self.currentMonthlyUsd = mu }
                if let wu = snap.warnUsd { self.currentWarnUsd = wu }
                if let lu = snap.limitUsd { self.currentLimitUsd = lu }
                self.syncAllUI()
                let permsGranted = self.axSensor.isAccessibilityTrusted(prompt: false)
                    && CGPreflightScreenCaptureAccess()
                    && (AudioEngine.microphoneAuthorizationStatus() == .authorized)
                let voiceReady = self.hasSeparateLiveKey || self.hasApiKey || !self.cachedLiveKeyMask.isEmpty
                if (!voiceReady || !permsGranted) && !self.didAutoPromptSettings {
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
        keepAwake: Bool? = nil,
        uiLanguage: String? = nil
    ) {
        guard let url = URL(string: "http://127.0.0.1:4789/settings"),
              let body = try? JSONEncoder().encode(CoreSettingsUpdatePayload(
                  keepAwakeEnabled: keepAwake,
                  hybridDomEnabled: hybridDom,
                  uiLanguage: uiLanguage,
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
        let token = coreLauncher.authToken
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        req.httpBody = body
        URLSession.shared.dataTask(with: req) { [weak self] _, _, _ in
            self?.fetchHealthSnapshot()
        }.resume()
    }

    private func handleKillSwitch(reason: String) {
        if isWakeEnrolling {
            cancelWakeEnrollment()
        }
        if wakeCommandActive {
            finishWakeCommand(sendAudioEnd: false)
        }
        clearPendingVoiceFlush()
        inputDriver.cancelPending()
        audioEngine.interruptPlayback()
        overlay.clearTarget()
        approvalReturnApp = nil
        pendingApprovalRequestId = nil
        killSwitch.setPausedForApproval(false)
        lastTaskOutcome = "aborted"
        currentState = "idle"
        let stopText = localizedKillReason(reason)
        currentStatusMessage = stopText
        showFloatingResult(stopText, outcome: "aborted")
        bridge.send(KillSwitchPayload(reason: reason))
        syncAllUI()
    }

    // MARK: - UI Sync

    private func pushPresenceState() {
        let isTaskRunning = (currentState == "running" || currentState == "waiting_approval")
        let mode: String
        let level: Float
        var outcome = "none"
        var captionText = ""
        var captionTone = "default"
        let listening = isVoiceListeningActive()
        if pendingApprovalRequestId != nil {
            mode = "approval"
            level = listening ? max(0.18, currentInputLevel) : 0.0
        } else if !noticeText.isEmpty && !isTaskRunning && !listening {
            mode = "notice"
            level = 0.0
        } else if listening {
            mode = "voice_active"
            level = max(0.18, currentInputLevel)
            let spoken = cleanCaptionText(liveTranscriptText)
            captionText = spoken.isEmpty ? L("Listening", "듣는 중") : spoken
            captionTone = spoken.isEmpty ? "muted" : "default"
        } else if isTaskRunning {
            mode = "acting"
            level = 0.0
            let stMsg = cleanCaptionText(currentStatusMessage)
            captionText = (stMsg.isEmpty || stMsg == "running" || stMsg == "idle" || stMsg == "준비 완료" || stMsg == "Ready") ? L("Working", "작업 중") : stMsg
            captionTone = "default"
        } else if !resultCaptionText.isEmpty {
            mode = "result"
            level = 0.0
            captionText = resultCaptionText
            outcome = resultCaptionOutcome
            if resultCaptionOutcome == "completed" {
                captionTone = "done"
            } else if resultCaptionOutcome == "error" {
                captionTone = "error"
            } else {
                captionTone = "stopped"
            }
        } else {
            mode = "idle"
            level = 0.0
            if lastTaskOutcome != "none" {
                outcome = lastTaskOutcome
                lastTaskOutcome = "none"
            }
        }

        presencePanel.update(
            mode: mode,
            level: level,
            isListening: listening,
            approvalTitle: pendingApprovalTitle,
            approvalReason: pendingApprovalReason,
            outcome: outcome,
            noticeText: mode == "notice" ? noticeText : "",
            noticeActionLabel: mode == "notice" ? noticeActionLabel : "",
            isRunning: isTaskRunning || pendingApprovalRequestId != nil,
            captionText: captionText,
            captionTone: captionTone,
            language: resolvedLanguage(),
            approveShortcutLabel: approveShortcut.displayString
        )
    }

    private func syncAllUI() {
        DispatchQueue.main.async {
            self.killSwitch.setInputLocked(self.isInputLockActive())
            let truncated = self.currentStatusMessage.count > 26
                ? String(self.currentStatusMessage.prefix(26)) + "..."
                : self.currentStatusMessage
            if self.currentState == "disconnected" {
                self.statusSummaryItem.title = self.L("Status: Waiting for Core", "상태: 코어 연결 대기")
            } else {
                self.statusSummaryItem.title = self.L("Status: ", "상태: ") + "\(truncated) · \(self.activeProviderLabel) (\(self.activeModelLabel))"
            }
            self.stopMenuItem.isEnabled = (self.currentState == "running" || self.pendingApprovalRequestId != nil)

            self.updateMenuBarIcon()
            self.updateSettingsMenuShortcut()
            self.pushPresenceState()
            if self.settingsWindow.isVisible {
                self.pushSettingsState()
            }
        }
    }

    private func syncUpdateUI() {
        DispatchQueue.main.async {
            if self.updateMenuItem != nil {
                if self.updateManager.status == .available, !self.updateManager.latestVersion.isEmpty {
                    let v = self.updateManager.latestVersion
                    self.updateMenuItem.title = self.L("Update Available (v\(v))...", "업데이트 가능 (v\(v))...")
                } else {
                    self.updateMenuItem.title = self.L("Check for Updates...", "업데이트 확인...")
                }
            }
            if self.settingsWindow.isVisible {
                self.pushSettingsState()
            }
        }
    }

    // MARK: - Menu Selectors

    @objc private func openSettingsWindow() {
        settingsWindow.show()
    }

    @objc private func checkUpdatesFromMenu() {
        settingsWindow.show()
        settingsWindow.selectTab("general")
        let st = updateManager.status
        if st != .available && st != .downloading && st != .installing {
            updateManager.checkForUpdates(userInitiated: true)
        }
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
