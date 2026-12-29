import AppKit
import Foundation

final class UpdateManager {
    static let defaultRepo = "rnjsrntkd95/softdive"

    enum Status: String {
        case idle
        case checking
        case upToDate = "up_to_date"
        case available
        case downloading
        case installing
        case error
    }

    private let repo: String
    let currentVersion: String

    private(set) var status: Status = .idle
    private(set) var latestVersion: String = ""
    private(set) var releaseUrl: String = ""
    private(set) var errorMessage: String = ""
    private var downloadUrl: URL?
    private var checksumUrl: URL?

    var onStateChanged: (() -> Void)?

    init() {
        let envRepo = ProcessInfo.processInfo.environment["SOFTDIVE_UPDATE_REPO"] ?? ""
        self.repo = envRepo.isEmpty ? UpdateManager.defaultRepo : envRepo
        let infoVersion = Bundle.main.infoDictionary?["CFBundleShortVersionString"] as? String
        self.currentVersion = (infoVersion != nil && !infoVersion!.isEmpty) ? infoVersion! : "0.4.0"
    }

    var hasAsset: Bool {
        return downloadUrl != nil
    }

    func stateDict() -> [String: Any] {
        return [
            "status": status.rawValue,
            "currentVersion": currentVersion,
            "latestVersion": latestVersion,
            "releaseUrl": releaseUrl,
            "hasAsset": downloadUrl != nil,
            "errorMessage": errorMessage
        ]
    }

    private func updateState(
        status: Status,
        latestVersion: String? = nil,
        releaseUrl: String? = nil,
        downloadUrl: URL?? = nil,
        checksumUrl: URL?? = nil,
        errorMessage: String? = nil
    ) {
        DispatchQueue.main.async {
            self.status = status
            if let lv = latestVersion {
                self.latestVersion = lv
            }
            if let ru = releaseUrl {
                self.releaseUrl = ru
            }
            if let du = downloadUrl {
                self.downloadUrl = du
            }
            if let cu = checksumUrl {
                self.checksumUrl = cu
            }
            if let em = errorMessage {
                self.errorMessage = em
            }
            self.onStateChanged?()
        }
    }

    // MARK: - Semver Comparison

    static func parseVersion(_ raw: String) -> (core: [Int], prerelease: String?) {
        var trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
            trimmed = String(trimmed.dropFirst())
        }
        if let plusIdx = trimmed.firstIndex(of: "+") {
            trimmed = String(trimmed[..<plusIdx])
        }
        var corePart = trimmed
        var prePart: String? = nil
        if let dashIdx = trimmed.firstIndex(of: "-") {
            corePart = String(trimmed[..<dashIdx])
            let afterDash = String(trimmed[trimmed.index(after: dashIdx)...])
            if !afterDash.isEmpty {
                prePart = afterDash
            }
        }
        let segments = corePart.split(separator: ".").map { Int($0) ?? 0 }
        return (segments.isEmpty ? [0] : segments, prePart)
    }

    static func isNewerVersion(_ latest: String, than current: String) -> Bool {
        let lhs = parseVersion(latest)
        let rhs = parseVersion(current)
        let maxCount = max(lhs.core.count, rhs.core.count)
        for i in 0..<maxCount {
            let l = i < lhs.core.count ? lhs.core[i] : 0
            let r = i < rhs.core.count ? rhs.core[i] : 0
            if l != r {
                return l > r
            }
        }
        if lhs.prerelease == nil && rhs.prerelease != nil {
            return true
        }
        if lhs.prerelease != nil && rhs.prerelease == nil {
            return false
        }
        if let lp = lhs.prerelease, let rp = rhs.prerelease {
            return lp.compare(rp, options: .numeric) == .orderedDescending
        }
        return false
    }

    private static func normalizeVersionTag(_ tag: String) -> String {
        let trimmed = tag.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.hasPrefix("v") || trimmed.hasPrefix("V") {
            return String(trimmed.dropFirst())
        }
        return trimmed
    }

    static let defaultAssetName = "Softdive-macos-universal.zip"

    // MARK: - Check Latest Release

    func checkForUpdates(userInitiated: Bool) {
        if status == .checking || status == .downloading || status == .installing {
            return
        }
        updateState(status: .checking, errorMessage: "")

        guard let url = URL(string: "https://github.com/\(repo)/releases/latest") else {
            if userInitiated {
                updateState(status: .error, errorMessage: "Invalid release URL")
            } else {
                updateState(status: .idle, errorMessage: "")
            }
            return
        }

        // Use github.com web redirect instead of api.github.com to avoid the 60/hr IP rate limit (HTTP 403)
        var req = URLRequest(url: url)
        req.timeoutInterval = 12
        req.setValue("application/json", forHTTPHeaderField: "Accept")
        req.setValue("Softdive/\(currentVersion)", forHTTPHeaderField: "User-Agent")

        URLSession.shared.dataTask(with: req) { [weak self] data, response, error in
            guard let self = self else { return }

            if let error = error {
                if userInitiated {
                    self.updateState(status: .error, errorMessage: error.localizedDescription)
                } else {
                    self.updateState(status: .idle, errorMessage: "")
                }
                return
            }

            guard let http = response as? HTTPURLResponse else {
                if userInitiated {
                    self.updateState(status: .error, errorMessage: "Invalid server response")
                } else {
                    self.updateState(status: .idle, errorMessage: "")
                }
                return
            }

            // No release published yet — treat quietly as up to date
            if http.statusCode == 404 {
                self.updateState(
                    status: .upToDate,
                    latestVersion: "",
                    releaseUrl: "",
                    downloadUrl: .some(nil),
                    checksumUrl: .some(nil),
                    errorMessage: ""
                )
                return
            }

            guard http.statusCode == 200 else {
                if userInitiated {
                    self.updateState(status: .error, errorMessage: "GitHub HTTP \(http.statusCode)")
                } else {
                    self.updateState(status: .idle, errorMessage: "")
                }
                return
            }

            var tagName = ""
            if let data = data,
               let obj = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any],
               let jsonTag = obj["tag_name"] as? String {
                tagName = jsonTag.trimmingCharacters(in: .whitespacesAndNewlines)
            }
            if tagName.isEmpty, let path = http.url?.path {
                tagName = UpdateManager.extractTag(fromReleasePath: path)
            }

            if tagName.isEmpty {
                self.updateState(
                    status: .upToDate,
                    latestVersion: "",
                    releaseUrl: "",
                    downloadUrl: .some(nil),
                    checksumUrl: .some(nil),
                    errorMessage: ""
                )
                return
            }

            let htmlUrl = "https://github.com/\(self.repo)/releases/tag/\(tagName)"
            let normalizedLatest = UpdateManager.normalizeVersionTag(tagName)

            if !UpdateManager.isNewerVersion(tagName, than: self.currentVersion) {
                self.updateState(
                    status: .upToDate,
                    latestVersion: normalizedLatest,
                    releaseUrl: htmlUrl,
                    downloadUrl: .some(nil),
                    checksumUrl: .some(nil),
                    errorMessage: ""
                )
                return
            }

            let assetName = UpdateManager.defaultAssetName
            let zipUrl = URL(string: "https://github.com/\(self.repo)/releases/download/\(tagName)/\(assetName)")
            let shaUrl = URL(string: "https://github.com/\(self.repo)/releases/download/\(tagName)/\(assetName).sha256")

            guard let checkZipUrl = zipUrl else {
                self.updateState(
                    status: .available,
                    latestVersion: normalizedLatest,
                    releaseUrl: htmlUrl,
                    downloadUrl: .some(nil),
                    checksumUrl: .some(nil),
                    errorMessage: ""
                )
                return
            }

            var headReq = URLRequest(url: checkZipUrl)
            headReq.httpMethod = "HEAD"
            headReq.timeoutInterval = 8
            headReq.setValue("Softdive/\(self.currentVersion)", forHTTPHeaderField: "User-Agent")

            URLSession.shared.dataTask(with: headReq) { [weak self] _, headResp, headErr in
                guard let self = self else { return }
                let assetExists = (headErr == nil) && ((headResp as? HTTPURLResponse)?.statusCode == 200)
                self.updateState(
                    status: .available,
                    latestVersion: normalizedLatest,
                    releaseUrl: htmlUrl,
                    downloadUrl: .some(assetExists ? checkZipUrl : nil),
                    checksumUrl: .some(assetExists ? shaUrl : nil),
                    errorMessage: ""
                )
            }.resume()
        }.resume()
    }

    private static func extractTag(fromReleasePath path: String) -> String {
        let marker = "/releases/tag/"
        guard let range = path.range(of: marker) else {
            return ""
        }
        var tail = String(path[range.upperBound...])
        if let qIdx = tail.firstIndex(of: "?") {
            tail = String(tail[..<qIdx])
        }
        if let hIdx = tail.firstIndex(of: "#") {
            tail = String(tail[..<hIdx])
        }
        while tail.hasSuffix("/") {
            tail.removeLast()
        }
        return tail.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    // MARK: - Download, Verify, Re-sign & Swap

    func installUpdate(onBeforeTerminate: @escaping () -> Void) {
        if status == .downloading || status == .installing {
            return
        }
        guard let zipUrl = downloadUrl else {
            if !releaseUrl.isEmpty, let url = URL(string: releaseUrl) {
                NSWorkspace.shared.open(url)
            }
            return
        }
        let shaUrl = checksumUrl
        updateState(status: .downloading, errorMessage: "")

        let fm = FileManager.default
        let tempDir = URL(fileURLWithPath: NSTemporaryDirectory(), isDirectory: true)
            .appendingPathComponent("softdive-update-\(UUID().uuidString)", isDirectory: true)
        do {
            try fm.createDirectory(at: tempDir, withIntermediateDirectories: true, attributes: nil)
        } catch {
            updateState(status: .error, errorMessage: "Failed to create temp directory")
            return
        }
        let localZip = tempDir.appendingPathComponent("Softdive-update.zip")

        var req = URLRequest(url: zipUrl)
        req.timeoutInterval = 120
        req.setValue("Softdive/\(currentVersion)", forHTTPHeaderField: "User-Agent")

        URLSession.shared.downloadTask(with: req) { [weak self] tempFileUrl, response, error in
            guard let self = self else { return }

            if let error = error {
                try? fm.removeItem(at: tempDir)
                self.updateState(status: .error, errorMessage: error.localizedDescription)
                return
            }
            if let http = response as? HTTPURLResponse, http.statusCode != 200 {
                try? fm.removeItem(at: tempDir)
                self.updateState(status: .error, errorMessage: "Download HTTP \(http.statusCode)")
                return
            }
            guard let tempFileUrl = tempFileUrl else {
                try? fm.removeItem(at: tempDir)
                self.updateState(status: .error, errorMessage: "Empty download")
                return
            }

            // Copy synchronously before URLSession cleans up tempFileUrl
            do {
                if fm.fileExists(atPath: localZip.path) {
                    try fm.removeItem(at: localZip)
                }
                try fm.copyItem(at: tempFileUrl, to: localZip)
            } catch {
                try? fm.removeItem(at: tempDir)
                self.updateState(status: .error, errorMessage: "Failed to save downloaded update")
                return
            }

            if let shaUrl = shaUrl {
                self.verifyChecksum(zipPath: localZip.path, checksumUrl: shaUrl) { [weak self] ok, errMsg in
                    guard let self = self else { return }
                    if !ok {
                        try? fm.removeItem(at: tempDir)
                        self.updateState(status: .error, errorMessage: errMsg ?? "Checksum verification failed")
                        return
                    }
                    self.performInstall(tempDir: tempDir, localZip: localZip, onBeforeTerminate: onBeforeTerminate)
                }
            } else {
                self.performInstall(tempDir: tempDir, localZip: localZip, onBeforeTerminate: onBeforeTerminate)
            }
        }.resume()
    }

    private func verifyChecksum(zipPath: String, checksumUrl: URL, completion: @escaping (Bool, String?) -> Void) {
        var req = URLRequest(url: checksumUrl)
        req.timeoutInterval = 20
        req.setValue("Softdive/\(currentVersion)", forHTTPHeaderField: "User-Agent")

        URLSession.shared.dataTask(with: req) { data, response, error in
            if let error = error {
                completion(false, "Checksum fetch failed: \(error.localizedDescription)")
                return
            }
            if let http = response as? HTTPURLResponse, http.statusCode != 200 {
                completion(false, "Checksum HTTP \(http.statusCode)")
                return
            }
            guard let data = data,
                  let text = String(data: data, encoding: .utf8) else {
                completion(false, "Invalid checksum file")
                return
            }
            let expected = text
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .split(whereSeparator: { $0.isWhitespace })
                .first
                .map { String($0).lowercased() } ?? ""
            guard expected.count == 64 else {
                completion(false, "Malformed SHA-256 checksum")
                return
            }

            let actualRes = UpdateManager.runCommand("/usr/bin/shasum", ["-a", "256", zipPath])
            guard actualRes.exitCode == 0 else {
                completion(false, "Failed to compute SHA-256")
                return
            }
            let actual = actualRes.stdout
                .trimmingCharacters(in: .whitespacesAndNewlines)
                .split(whereSeparator: { $0.isWhitespace })
                .first
                .map { String($0).lowercased() } ?? ""
            if actual == expected {
                completion(true, nil)
            } else {
                completion(false, "SHA-256 checksum mismatch")
            }
        }.resume()
    }

    private func performInstall(tempDir: URL, localZip: URL, onBeforeTerminate: @escaping () -> Void) {
        updateState(status: .installing, errorMessage: "")

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            guard let self = self else { return }
            let fm = FileManager.default
            let extractDir = tempDir.appendingPathComponent("extracted", isDirectory: true)
            do {
                try fm.createDirectory(at: extractDir, withIntermediateDirectories: true, attributes: nil)
            } catch {
                try? fm.removeItem(at: tempDir)
                self.updateState(status: .error, errorMessage: "Failed to prepare extraction folder")
                return
            }

            let unzipRes = UpdateManager.runCommand("/usr/bin/ditto", ["-x", "-k", localZip.path, extractDir.path])
            guard unzipRes.exitCode == 0 else {
                try? fm.removeItem(at: tempDir)
                self.updateState(status: .error, errorMessage: "Failed to extract update archive")
                return
            }

            guard let newAppURL = UpdateManager.findAppBundle(in: extractDir) else {
                try? fm.removeItem(at: tempDir)
                self.updateState(status: .error, errorMessage: "Softdive.app not found in archive")
                return
            }

            _ = UpdateManager.runCommand("/usr/bin/xattr", ["-cr", newAppURL.path])

            // Re-sign with matching local identity so macOS TCC permissions stay intact
            let currentAppPath = Bundle.main.bundleURL.path
            if let signIdentity = UpdateManager.resolveLocalSigningIdentity(currentAppPath: currentAppPath) {
                let signRes = UpdateManager.runCommand("/usr/bin/codesign", ["--force", "--deep", "--sign", signIdentity, newAppURL.path])
                guard signRes.exitCode == 0 else {
                    try? fm.removeItem(at: tempDir)
                    let msg = signRes.stderr.trimmingCharacters(in: .whitespacesAndNewlines)
                    self.updateState(status: .error, errorMessage: msg.isEmpty ? "Local code-signing failed" : msg)
                    return
                }
                let verifyRes = UpdateManager.runCommand("/usr/bin/codesign", ["--verify", "--deep", "--strict", newAppURL.path])
                guard verifyRes.exitCode == 0 else {
                    try? fm.removeItem(at: tempDir)
                    self.updateState(status: .error, errorMessage: "Signed bundle verification failed")
                    return
                }
            }

            let targetAppPath: String
            let currentParent = Bundle.main.bundleURL.deletingLastPathComponent().path
            let userApps = NSHomeDirectory() + "/Applications"
            if fm.isWritableFile(atPath: currentParent) {
                targetAppPath = currentAppPath
            } else if fm.isWritableFile(atPath: "/Applications") {
                targetAppPath = "/Applications/Softdive.app"
            } else {
                if !fm.fileExists(atPath: userApps) {
                    try? fm.createDirectory(atPath: userApps, withIntermediateDirectories: true, attributes: nil)
                }
                if fm.isWritableFile(atPath: userApps) {
                    targetAppPath = userApps + "/Softdive.app"
                } else {
                    try? fm.removeItem(at: tempDir)
                    self.updateState(status: .error, errorMessage: "Destination folder is not writable")
                    return
                }
            }

            let script = [
                "PID=\"$1\"; SRC=\"$2\"; DST=\"$3\"; TMP=\"$4\"",
                "i=0",
                "while kill -0 \"$PID\" 2>/dev/null && [ \"$i\" -lt 40 ]; do",
                "  sleep 0.25",
                "  i=$((i + 1))",
                "done",
                "BACKUP=\"${DST}.backup-$$\"",
                "if [ -e \"$DST\" ] || [ -L \"$DST\" ]; then",
                "  rm -rf \"$BACKUP\"",
                "  mv \"$DST\" \"$BACKUP\" || exit 1",
                "fi",
                "if /usr/bin/ditto \"$SRC\" \"$DST\"; then",
                "  rm -rf \"$BACKUP\" \"$TMP\"",
                "  touch \"$DST\"",
                "  /usr/bin/open \"$DST\"",
                "else",
                "  if [ -e \"$BACKUP\" ] || [ -L \"$BACKUP\" ]; then",
                "    rm -rf \"$DST\"",
                "    mv \"$BACKUP\" \"$DST\"",
                "  fi",
                "  rm -rf \"$TMP\"",
                "  exit 1",
                "fi"
            ].joined(separator: "\n")

            let swapProc = Process()
            swapProc.executableURL = URL(fileURLWithPath: "/bin/sh")
            swapProc.arguments = [
                "-c",
                script,
                "_",
                String(ProcessInfo.processInfo.processIdentifier),
                newAppURL.path,
                targetAppPath,
                tempDir.path
            ]

            do {
                try swapProc.run()
            } catch {
                try? fm.removeItem(at: tempDir)
                self.updateState(status: .error, errorMessage: "Failed to start updater helper")
                return
            }

            DispatchQueue.main.async {
                onBeforeTerminate()
                NSApp.terminate(nil)
            }
        }
    }

    private static func findAppBundle(in dir: URL) -> URL? {
        let fm = FileManager.default
        let direct = dir.appendingPathComponent("Softdive.app")
        if fm.fileExists(atPath: direct.path) {
            return direct
        }
        guard let children = try? fm.contentsOfDirectory(at: dir, includingPropertiesForKeys: nil, options: [.skipsHiddenFiles]) else {
            return nil
        }
        for child in children {
            if child.pathExtension == "app" {
                return child
            }
        }
        return nil
    }

    private static func resolveLocalSigningIdentity(currentAppPath: String) -> String? {
        let identitiesRes = runCommand("/usr/bin/security", ["find-identity", "-v", "-p", "codesigning"])
        guard identitiesRes.exitCode == 0 else { return nil }
        let available = parseSigningIdentities(identitiesRes.stdout)
        guard !available.isEmpty else { return nil }

        // 1. Prefer the exact Authority currently signing this running app
        let infoRes = runCommand("/usr/bin/codesign", ["-dvv", currentAppPath])
        let combined = infoRes.stderr + "\n" + infoRes.stdout
        for line in combined.split(separator: "\n") {
            let s = line.trimmingCharacters(in: .whitespaces)
            if s.hasPrefix("Authority=") {
                let auth = String(s.dropFirst("Authority=".count)).trimmingCharacters(in: .whitespaces)
                if available.contains(auth) {
                    return auth
                }
            }
        }

        // 2. Fallback to Softdive Local Dev
        if available.contains("Softdive Local Dev") {
            return "Softdive Local Dev"
        }

        // 3. Fallback to Developer ID Application / Apple Development
        for id in available {
            if id.hasPrefix("Developer ID Application:") || id.hasPrefix("Apple Development:") {
                return id
            }
        }
        return nil
    }

    private static func parseSigningIdentities(_ output: String) -> [String] {
        var names: [String] = []
        for line in output.split(separator: "\n") {
            guard let firstQuote = line.firstIndex(of: "\""),
                  let lastQuote = line.lastIndex(of: "\""),
                  firstQuote < lastQuote else {
                continue
            }
            let start = line.index(after: firstQuote)
            let name = String(line[start..<lastQuote])
            if !name.isEmpty && !names.contains(name) {
                names.append(name)
            }
        }
        return names
    }

    private static func runCommand(_ executable: String, _ arguments: [String]) -> (exitCode: Int32, stdout: String, stderr: String) {
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: executable)
        proc.arguments = arguments

        let outPipe = Pipe()
        let errPipe = Pipe()
        proc.standardOutput = outPipe
        proc.standardError = errPipe

        do {
            try proc.run()
        } catch {
            return (-1, "", error.localizedDescription)
        }

        let outData = outPipe.fileHandleForReading.readDataToEndOfFile()
        let errData = errPipe.fileHandleForReading.readDataToEndOfFile()
        proc.waitUntilExit()

        let outStr = String(data: outData, encoding: .utf8) ?? ""
        let errStr = String(data: errData, encoding: .utf8) ?? ""
        return (proc.terminationStatus, outStr, errStr)
    }
}
