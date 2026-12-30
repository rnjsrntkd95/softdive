import Foundation
import Security

final class CoreLauncher {
    private var ownedProcess: Process?
    private var logHandle: FileHandle?
    private let tokenLock = NSLock()
    private var _authToken: String = ""

    var authToken: String {
        tokenLock.lock()
        defer { tokenLock.unlock() }
        return _authToken
    }

    private func setAuthToken(_ token: String) {
        tokenLock.lock()
        _authToken = token
        tokenLock.unlock()
    }

    private static func generateAuthToken() -> String {
        var bytes = [UInt8](repeating: 0, count: 32)
        let status = SecRandomCopyBytes(kSecRandomDefault, bytes.count, &bytes)
        if status == errSecSuccess {
            return bytes.map { String(format: "%02x", $0) }.joined()
        }
        return UUID().uuidString.replacingOccurrences(of: "-", with: "")
            + UUID().uuidString.replacingOccurrences(of: "-", with: "")
    }

    private func loadExternalToken() -> String? {
        if let fromEnv = ProcessInfo.processInfo.environment["SOFTDIVE_AUTH_TOKEN"]?.trimmingCharacters(in: .whitespacesAndNewlines),
           !fromEnv.isEmpty {
            return fromEnv
        }
        let path = "\(NSHomeDirectory())/.softdive/core.token"
        guard let content = try? String(contentsOfFile: path, encoding: .utf8) else {
            return nil
        }
        let trimmed = content.trimmingCharacters(in: .whitespacesAndNewlines)
        return trimmed.isEmpty ? nil : trimmed
    }

    func ensureCoreRunningIfNeeded(completion: @escaping (Bool) -> Void) {
        if ProcessInfo.processInfo.environment["SOFTDIVE_NO_AUTO_CORE"] == "1" {
            if let existing = loadExternalToken() {
                setAuthToken(existing)
            }
            completion(false)
            return
        }

        if let existing = loadExternalToken() {
            probeHealth(token: existing) { [weak self] alive in
                if alive {
                    self?.setAuthToken(existing)
                    completion(true)
                    return
                }
                self?.startFreshCore(completion: completion)
            }
            return
        }

        startFreshCore(completion: completion)
    }

    private func startFreshCore(completion: @escaping (Bool) -> Void) {
        let token = Self.generateAuthToken()
        setAuthToken(token)
        let started = spawnCoreProcess(authToken: token)
        guard started else {
            completion(false)
            return
        }
        waitForCoreReady(token: token, attemptsLeft: 12, completion: completion)
    }

    private func waitForCoreReady(token: String, attemptsLeft: Int, completion: @escaping (Bool) -> Void) {
        probeHealth(token: token) { [weak self] alive in
            if alive || attemptsLeft <= 1 {
                completion(true)
                return
            }
            DispatchQueue.global(qos: .utility).asyncAfter(deadline: .now() + 0.15) {
                self?.waitForCoreReady(token: token, attemptsLeft: attemptsLeft - 1, completion: completion)
            }
        }
    }

    func stopOwnedCoreIfNeeded() {
        if let proc = ownedProcess, proc.isRunning {
            proc.terminate()
        }
        ownedProcess = nil
        if let handle = logHandle {
            handle.closeFile()
            logHandle = nil
        }
    }

    private func probeHealth(token: String, completion: @escaping (Bool) -> Void) {
        guard let url = URL(string: "http://127.0.0.1:4789/health") else {
            completion(false)
            return
        }
        var req = URLRequest(url: url)
        req.timeoutInterval = 0.8
        if !token.isEmpty {
            req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
        }
        URLSession.shared.dataTask(with: req) { _, response, error in
            if let http = response as? HTTPURLResponse, error == nil, http.statusCode == 200 {
                completion(true)
            } else {
                completion(false)
            }
        }.resume()
    }

    private func findBunExecutable() -> String? {
        let home = NSHomeDirectory()
        let candidates = [
            "\(home)/.bun/bin/bun",
            "/opt/homebrew/bin/bun",
            "/usr/local/bin/bun"
        ]
        for path in candidates {
            if FileManager.default.isExecutableFile(atPath: path) {
                return path
            }
        }
        let envPath = "/usr/bin/env"
        if FileManager.default.isExecutableFile(atPath: envPath) {
            return envPath
        }
        return nil
    }

    private func findCoreTarget() -> (dir: URL, entry: String)? {
        let fm = FileManager.default

        if let envDir = ProcessInfo.processInfo.environment["SOFTDIVE_CORE_DIR"], !envDir.isEmpty {
            let dir = URL(fileURLWithPath: envDir)
            if fm.fileExists(atPath: dir.appendingPathComponent("src/index.ts").path) {
                return (dir, "src/index.ts")
            }
            if fm.fileExists(atPath: dir.appendingPathComponent("index.js").path) {
                return (dir, "index.js")
            }
        }

        let relativeCore = Bundle.main.bundleURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("core")
        if fm.fileExists(atPath: relativeCore.appendingPathComponent("src/index.ts").path) {
            return (relativeCore, "src/index.ts")
        }

        if let bundledCore = Bundle.main.resourceURL?.appendingPathComponent("core") {
            if fm.fileExists(atPath: bundledCore.appendingPathComponent("index.js").path) {
                return (bundledCore, "index.js")
            }
            if fm.fileExists(atPath: bundledCore.appendingPathComponent("src/index.ts").path) {
                return (bundledCore, "src/index.ts")
            }
        }

        return nil
    }

    private func spawnCoreProcess(authToken: String) -> Bool {
        guard let bunPath = findBunExecutable(), let target = findCoreTarget() else {
            return false
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: bunPath)
        if bunPath == "/usr/bin/env" {
            proc.arguments = ["bun", "run", target.entry]
        } else {
            proc.arguments = ["run", target.entry]
        }
        proc.currentDirectoryURL = target.dir

        var env = ProcessInfo.processInfo.environment
        env["SOFTDIVE_AUTH_TOKEN"] = authToken
        let extraPath = "\(NSHomeDirectory())/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
        if let existing = env["PATH"], !existing.isEmpty {
            env["PATH"] = "\(extraPath):\(existing)"
        } else {
            env["PATH"] = extraPath
        }
        if let storedKey = KeychainStore.load(account: KeychainStore.apiKeyAccount) {
            env["GEMINI_API_KEY"] = storedKey
        }
        if let storedLiveKey = KeychainStore.load(account: KeychainStore.liveApiKeyAccount) {
            env["GEMINI_LIVE_API_KEY"] = storedLiveKey
        }
        proc.environment = env

        let logPath = "/tmp/softdive-core-app.log"
        FileManager.default.createFile(atPath: logPath, contents: nil, attributes: nil)
        if let handle = FileHandle(forWritingAtPath: logPath) {
            handle.truncateFile(atOffset: 0)
            proc.standardOutput = handle
            proc.standardError = handle
            self.logHandle = handle
        }

        do {
            try proc.run()
            self.ownedProcess = proc
            return true
        } catch {
            self.logHandle?.closeFile()
            self.logHandle = nil
            return false
        }
    }
}
