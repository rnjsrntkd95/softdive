import AppKit

final class AppOpener {
    private static let allowedSchemes: Set<String> = ["http", "https", "x-apple.systempreferences"]
    private static let searchRoots = [
        "/Applications", "/Applications/Utilities",
        "/System/Applications", "/System/Applications/Utilities",
        NSHomeDirectory() + "/Applications",
        "/System/Library/CoreServices",
    ]

    private let axSensor: AXSensor

    init(axSensor: AXSensor) {
        self.axSensor = axSensor
    }

    func open(app name: String?, url rawURL: String?, isAborted: @escaping () -> Bool) -> String? {
        let appName = (name ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        let urlText = (rawURL ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
        guard !appName.isEmpty || !urlText.isEmpty else { return "open_requires_app_or_url" }

        var url: URL?
        if !urlText.isEmpty {
            guard let parsed = URL(string: urlText),
                  let scheme = parsed.scheme?.lowercased(),
                  AppOpener.allowedSchemes.contains(scheme) else {
                return "unsupported_url: \(urlText)"
            }
            url = parsed
        }

        var appURL: URL?
        if !appName.isEmpty {
            guard let found = AppOpener.findApplication(named: appName) else {
                return "app_not_found: \(appName)"
            }
            appURL = found
        }

        let config = NSWorkspace.OpenConfiguration()
        config.activates = true
        let done = DispatchSemaphore(value: 0)
        var opened: NSRunningApplication?
        var failure: Error?
        let handler: (NSRunningApplication?, Error?) -> Void = { app, error in
            opened = app
            failure = error
            done.signal()
        }
        if let url = url, let appURL = appURL {
            NSWorkspace.shared.open([url], withApplicationAt: appURL, configuration: config, completionHandler: handler)
        } else if let url = url {
            NSWorkspace.shared.open(url, configuration: config, completionHandler: handler)
        } else if let appURL = appURL {
            NSWorkspace.shared.openApplication(at: appURL, configuration: config, completionHandler: handler)
        }

        let deadline = Date().addingTimeInterval(10)
        while done.wait(timeout: .now() + 0.1) == .timedOut {
            if isAborted() { return "aborted_by_kill_switch" }
            if Date() >= deadline { return "open_timed_out" }
        }
        if let failure = failure { return "open_failed: \(failure.localizedDescription)" }
        if let app = opened { waitUntilReady(app, isAborted: isAborted) }
        return isAborted() ? "aborted_by_kill_switch" : nil
    }

    private func waitUntilReady(_ app: NSRunningApplication, isAborted: () -> Bool) {
        let deadline = Date().addingTimeInterval(3)
        while Date() < deadline && !isAborted() {
            let isFront = NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier
            if isFront && axSensor.focusedWindowFrame(of: app) != nil { return }
            usleep(40_000)
        }
    }

    static func findApplication(named name: String) -> URL? {
        if let byBundleId = NSWorkspace.shared.urlForApplication(withBundleIdentifier: name) {
            return byBundleId
        }
        let wanted = normalized(name)
        let running = NSWorkspace.shared.runningApplications.first {
            $0.activationPolicy == .regular && $0.localizedName.map(normalized) == wanted
        }
        if let url = running?.bundleURL { return url }

        let fm = FileManager.default
        for root in searchRoots {
            for entry in (try? fm.contentsOfDirectory(atPath: root)) ?? [] where entry.hasSuffix(".app") {
                let path = root + "/" + entry
                if normalized(entry) == wanted || normalized(localizedName(atPath: path)) == wanted {
                    return URL(fileURLWithPath: path)
                }
            }
        }
        return nil
    }

    private static func localizedName(atPath path: String) -> String {
        let item = MDItemCreate(nil, path as CFString)
        let displayName = item.flatMap { MDItemCopyAttribute($0, kMDItemDisplayName) as? String }
        return displayName ?? FileManager.default.displayName(atPath: path)
    }

    private static func normalized(_ name: String) -> String {
        let trimmed = name.precomposedStringWithCanonicalMapping.lowercased().trimmingCharacters(in: .whitespaces)
        return trimmed.hasSuffix(".app") ? String(trimmed.dropLast(4)) : trimmed
    }
}
