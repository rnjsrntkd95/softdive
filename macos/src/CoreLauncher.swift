import Foundation

final class CoreLauncher {
    private var ownedProcess: Process?
    private var logHandle: FileHandle?

    func ensureCoreRunningIfNeeded(completion: @escaping (Bool) -> Void) {
        if ProcessInfo.processInfo.environment["SOFTDIVE_NO_AUTO_CORE"] == "1" {
            completion(false)
            return
        }

        probeHealth { [weak self] alive in
            if alive {
                completion(true)
                return
            }
            let started = self?.spawnCoreProcess() ?? false
            completion(started)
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

    private func probeHealth(completion: @escaping (Bool) -> Void) {
        guard let url = URL(string: "http://127.0.0.1:4789/health") else {
            completion(false)
            return
        }
        var req = URLRequest(url: url)
        req.timeoutInterval = 0.8
        URLSession.shared.dataTask(with: req) { _, response, error in
            if let http = response as? HTTPURLResponse, error == nil, http.statusCode == 200 {
                completion(true)
            } else {
                completion(false)
            }
        }.resume()
    }

    private func findBunExecutable() -> String? {
        let candidates = [
            "/Users/kusangkwon/.bun/bin/bun",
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

    private func findCoreDirectory() -> URL? {
        let fm = FileManager.default
        let relativeCore = Bundle.main.bundleURL
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .deletingLastPathComponent()
            .appendingPathComponent("core")
        let fallbackCore = URL(fileURLWithPath: "/Users/kusangkwon/IdeaProjects/smallstudio/softdive/core")

        for dir in [relativeCore, fallbackCore] {
            let entry = dir.appendingPathComponent("src/index.ts").path
            if fm.fileExists(atPath: entry) {
                return dir
            }
        }
        return nil
    }

    private func spawnCoreProcess() -> Bool {
        guard let bunPath = findBunExecutable(), let coreDir = findCoreDirectory() else {
            return false
        }

        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: bunPath)
        if bunPath == "/usr/bin/env" {
            proc.arguments = ["bun", "run", "src/index.ts"]
        } else {
            proc.arguments = ["run", "src/index.ts"]
        }
        proc.currentDirectoryURL = coreDir

        var env = ProcessInfo.processInfo.environment
        let extraPath = "/Users/kusangkwon/.bun/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin"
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
