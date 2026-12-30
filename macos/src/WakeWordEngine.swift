import CommonCrypto
import Darwin
import Foundation

private final class SherpaKwsRuntime {
    typealias CreateSpotterFn = @convention(c) (UnsafePointer<SherpaOnnxKeywordSpotterConfig>?) -> OpaquePointer?
    typealias DestroySpotterFn = @convention(c) (OpaquePointer?) -> Void
    typealias CreateStreamFn = @convention(c) (OpaquePointer?) -> OpaquePointer?
    typealias DestroyStreamFn = @convention(c) (OpaquePointer?) -> Void
    typealias AcceptWaveformFn = @convention(c) (OpaquePointer?, Int32, UnsafePointer<Float>?, Int32) -> Void
    typealias IsReadyFn = @convention(c) (OpaquePointer?, OpaquePointer?) -> Int32
    typealias DecodeStreamFn = @convention(c) (OpaquePointer?, OpaquePointer?) -> Void
    typealias ResetStreamFn = @convention(c) (OpaquePointer?, OpaquePointer?) -> Void
    typealias GetResultFn = @convention(c) (OpaquePointer?, OpaquePointer?) -> UnsafePointer<SherpaOnnxKeywordResult>?
    typealias DestroyResultFn = @convention(c) (UnsafePointer<SherpaOnnxKeywordResult>?) -> Void
    typealias CreateRecognizerFn = @convention(c) (UnsafePointer<SherpaOnnxOnlineRecognizerConfig>?) -> OpaquePointer?
    typealias DestroyRecognizerFn = @convention(c) (OpaquePointer?) -> Void
    typealias CreateOnlineStreamFn = @convention(c) (OpaquePointer?) -> OpaquePointer?
    typealias InputFinishedFn = @convention(c) (OpaquePointer?) -> Void
    typealias IsOnlineStreamReadyFn = @convention(c) (OpaquePointer?, OpaquePointer?) -> Int32
    typealias DecodeOnlineStreamFn = @convention(c) (OpaquePointer?, OpaquePointer?) -> Void
    typealias GetOnlineResultFn = @convention(c) (OpaquePointer?, OpaquePointer?) -> UnsafePointer<SherpaOnnxOnlineRecognizerResult>?
    typealias DestroyOnlineResultFn = @convention(c) (UnsafePointer<SherpaOnnxOnlineRecognizerResult>?) -> Void

    let createSpotter: CreateSpotterFn
    let destroySpotter: DestroySpotterFn
    let createStream: CreateStreamFn
    let destroyStream: DestroyStreamFn
    let acceptWaveform: AcceptWaveformFn
    let isReady: IsReadyFn
    let decodeStream: DecodeStreamFn
    let resetStream: ResetStreamFn
    let getResult: GetResultFn
    let destroyResult: DestroyResultFn
    let createRecognizer: CreateRecognizerFn
    let destroyRecognizer: DestroyRecognizerFn
    let createOnlineStream: CreateOnlineStreamFn
    let inputFinished: InputFinishedFn
    let isOnlineStreamReady: IsOnlineStreamReadyFn
    let decodeOnlineStream: DecodeOnlineStreamFn
    let getOnlineResult: GetOnlineResultFn
    let destroyOnlineResult: DestroyOnlineResultFn

    private let ortHandle: UnsafeMutableRawPointer?
    private let apiHandle: UnsafeMutableRawPointer

    private static func bindSymbol<T>(_ handle: UnsafeMutableRawPointer, _ name: String) -> T? {
        guard let sym = dlsym(handle, name) else {
            return nil
        }
        return unsafeBitCast(sym, to: T.self)
    }

    init?(onnxRuntimePath: String?, cApiPath: String) {
        if let ortPath = onnxRuntimePath {
            self.ortHandle = dlopen(ortPath, RTLD_NOW | RTLD_GLOBAL)
        } else {
            self.ortHandle = nil
        }
        guard let api = dlopen(cApiPath, RTLD_NOW | RTLD_LOCAL) else {
            if let ort = self.ortHandle {
                dlclose(ort)
            }
            return nil
        }
        self.apiHandle = api

        guard let fCreateSpotter: CreateSpotterFn = Self.bindSymbol(api, "SherpaOnnxCreateKeywordSpotter"),
              let fDestroySpotter: DestroySpotterFn = Self.bindSymbol(api, "SherpaOnnxDestroyKeywordSpotter"),
              let fCreateStream: CreateStreamFn = Self.bindSymbol(api, "SherpaOnnxCreateKeywordStream"),
              let fDestroyStream: DestroyStreamFn = Self.bindSymbol(api, "SherpaOnnxDestroyOnlineStream"),
              let fAccept: AcceptWaveformFn = Self.bindSymbol(api, "SherpaOnnxOnlineStreamAcceptWaveform"),
              let fReady: IsReadyFn = Self.bindSymbol(api, "SherpaOnnxIsKeywordStreamReady"),
              let fDecode: DecodeStreamFn = Self.bindSymbol(api, "SherpaOnnxDecodeKeywordStream"),
              let fReset: ResetStreamFn = Self.bindSymbol(api, "SherpaOnnxResetKeywordStream"),
              let fGetResult: GetResultFn = Self.bindSymbol(api, "SherpaOnnxGetKeywordResult"),
              let fDestroyResult: DestroyResultFn = Self.bindSymbol(api, "SherpaOnnxDestroyKeywordResult"),
              let fCreateRec: CreateRecognizerFn = Self.bindSymbol(api, "SherpaOnnxCreateOnlineRecognizer"),
              let fDestroyRec: DestroyRecognizerFn = Self.bindSymbol(api, "SherpaOnnxDestroyOnlineRecognizer"),
              let fCreateOnlineStream: CreateOnlineStreamFn = Self.bindSymbol(api, "SherpaOnnxCreateOnlineStream"),
              let fInputFinished: InputFinishedFn = Self.bindSymbol(api, "SherpaOnnxOnlineStreamInputFinished"),
              let fOnlineReady: IsOnlineStreamReadyFn = Self.bindSymbol(api, "SherpaOnnxIsOnlineStreamReady"),
              let fDecodeOnline: DecodeOnlineStreamFn = Self.bindSymbol(api, "SherpaOnnxDecodeOnlineStream"),
              let fGetOnlineResult: GetOnlineResultFn = Self.bindSymbol(api, "SherpaOnnxGetOnlineStreamResult"),
              let fDestroyOnlineResult: DestroyOnlineResultFn = Self.bindSymbol(api, "SherpaOnnxDestroyOnlineRecognizerResult") else {
            dlclose(api)
            if let ort = self.ortHandle {
                dlclose(ort)
            }
            return nil
        }

        self.createSpotter = fCreateSpotter
        self.destroySpotter = fDestroySpotter
        self.createStream = fCreateStream
        self.destroyStream = fDestroyStream
        self.acceptWaveform = fAccept
        self.isReady = fReady
        self.decodeStream = fDecode
        self.resetStream = fReset
        self.getResult = fGetResult
        self.destroyResult = fDestroyResult
        self.createRecognizer = fCreateRec
        self.destroyRecognizer = fDestroyRec
        self.createOnlineStream = fCreateOnlineStream
        self.inputFinished = fInputFinished
        self.isOnlineStreamReady = fOnlineReady
        self.decodeOnlineStream = fDecodeOnline
        self.getOnlineResult = fGetOnlineResult
        self.destroyOnlineResult = fDestroyOnlineResult
    }

    deinit {
        dlclose(apiHandle)
        if let ort = ortHandle {
            dlclose(ort)
        }
    }
}

final class WakeWordEngine {
    static let runtimeVersion = "v2.0.4"
    static let defaultKoreanKeyword = "헤이 다이브"
    static let defaultEnglishKeyword = "Hey Dive"

    private static let runtimeArm64URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-osx-arm64-shared-no-tts-lib.tar.bz2"
    private static let runtimeX64URL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/v2.0.4/sherpa-onnx-v2.0.4-osx-x64-shared-no-tts-lib.tar.bz2"
    private static let koBaseURL = "https://huggingface.co/kairess/ko-kws-zipformer-tiny/resolve/main"
    private static let koFiles = ["encoder.int8.onnx", "decoder.int8.onnx", "joiner.int8.onnx", "tokens.txt"]
    private static let enArchiveURL = "https://github.com/k2-fsa/sherpa-onnx/releases/download/kws-models/sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01.tar.bz2"
    private static let enExpectedDirName = "sherpa-onnx-kws-zipformer-gigaspeech-3.3M-2024-01-01"
    private static let enArchiveSha256 = "f170013b4716e41b62b9bfd809687c207cef798ef9bc6534d524e17af9b6561a"

    #if arch(arm64)
    private static let runtimeExpectedDirName = "sherpa-onnx-v2.0.4-osx-arm64-shared-no-tts-lib"
    private static let runtimeArchiveSha256 = "2862e2cbd00c5a94e1a939b48f56b9d15f3a7361535e63deb92937d1928539b5"
    private static let runtimeOrtSha256 = "3567d114f7299d559993e536d605a6f46d7bc9d2542004accc80ee9bf5457f0b"
    private static let runtimeCApiSha256 = "5c25bff7285fecacdbbb0a6b7be4e9eb3240b9e234adf9f00c34823992f88505"
    #else
    private static let runtimeExpectedDirName = "sherpa-onnx-v2.0.4-osx-x64-shared-no-tts-lib"
    private static let runtimeArchiveSha256 = "103ce1db60b4e30a4b2c52a9c852f8fb3c3376ebe808eff69f6063cd2bc377a4"
    private static let runtimeOrtSha256 = "2bf27180c09e6fd3f407c9ab25205ebf1ff95f2d53bfa35e35409b5849e0ac70"
    private static let runtimeCApiSha256 = "fec8be17be24da436cf0d0d95554f79218462fc642de9808ef7246449828017c"
    #endif

    private static let enFileSha256: [String: String] = [
        "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "1e721676515bcd42a186979733981213c66c80db680e1cc582dfedf3be76e678",
        "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "e40ff43297abe815e8898494c17e71bba2152d9d40fa3eb803f75d0f7533329a",
        "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx": "eae9da0c7e1e6c6a3f4cc42d167899c388f6c6701b94cb96320e4f55df79624c",
        "tokens.txt": "fd2ded4050a55d2b1578870ba8697d02371980217806b7558bd0a5cc60f3ba53"
    ]

    private static let koFileSha256: [String: String] = [
        "encoder.int8.onnx": "af27dc0c6513d84a310b300cd8757d95b24911e2374f8dc83af5162b4f28b331",
        "decoder.int8.onnx": "2869dbec007411fbc19f0106e2995033d7de068fffdee8880ba479a12130c4ed",
        "joiner.int8.onnx": "3c8d9607af03973f0ecf78ab7f152d8a8b6e9764cd2014f4273e8f14fa53e196",
        "tokens.txt": "5ba64ac2c01404eb94393c844f8b009dff396dc286c79390cd9557b927f4e2ba"
    ]

    private static let maxKeywordLength = 64
    private static let maxKeywordLines = 3

    private struct ModelPaths {
        let encoder: String
        let decoder: String
        let joiner: String
        let tokens: String
    }

    private struct RuntimePaths {
        let onnxRuntime: String?
        let cApi: String
    }

    private let kwsQueue = DispatchQueue(label: "com.smallstudio.softdive.kws", qos: .utility)
    private let rootDir: URL
    private let fm = FileManager.default

    private var runtime: SherpaKwsRuntime?
    private var spotter: OpaquePointer?
    private var stream: OpaquePointer?
    private var lastTriggerAt: TimeInterval = 0
    private let cooldownSeconds: TimeInterval = 1.8
    private var setupGeneration: Int = 0
    private var activeProcess: Process?

    private let stateLock = NSLock()
    private var _status: String = "disabled"
    private var _progress: Int = 0
    private var _statusMessage: String = ""
    private var _activeLanguage: String = "en"
    private var _activeKeyword: String = WakeWordEngine.defaultEnglishKeyword
    private var _activeSensitivity: String = "normal"
    private var _enrolledCount: Int = 0
    private var _isEnabled: Bool = false

    var onWakeWordDetected: ((String) -> Void)?
    var onStateChange: (() -> Void)?

    init() {
        let home = FileManager.default.homeDirectoryForCurrentUser
        self.rootDir = home.appendingPathComponent(".softdive/models/kws", isDirectory: true)
    }

    deinit {
        let s = stream
        let sp = spotter
        let rt = runtime
        stream = nil
        spotter = nil
        if let rt = rt {
            if let s = s { rt.destroyStream(s) }
            if let sp = sp { rt.destroySpotter(sp) }
        }
    }

    var isReady: Bool {
        stateLock.lock()
        let ready = (_status == "ready" && _isEnabled)
        stateLock.unlock()
        return ready
    }

    static func defaultKeyword(for language: String) -> String {
        return language == "en" ? defaultEnglishKeyword : defaultKoreanKeyword
    }

    static func normalizedSensitivity(_ value: String) -> String {
        if value == "low" || value == "high" {
            return value
        }
        return "normal"
    }

    static func tuning(language: String, sensitivity: String) -> (threshold: Float, score: Float) {
        let sens = normalizedSensitivity(sensitivity)
        if language == "en" {
            switch sens {
            case "low": return (0.30, 1.2)
            case "high": return (0.12, 1.8)
            default: return (0.20, 1.5)
            }
        }
        switch sens {
        case "low": return (0.35, 1.2)
        case "high": return (0.15, 1.8)
        default: return (0.25, 1.5)
        }
    }

    func stateDict(
        languagePref: String,
        configuredKeyword: String,
        sensitivityPref: String = "normal",
        enrolledCount: Int = 0,
        enrollmentState: [String: Any] = ["active": false, "step": 0, "total": 3, "phase": "idle", "message": ""]
    ) -> [String: Any] {
        stateLock.lock()
        let st = _status
        let prog = _progress
        let msg = _statusMessage
        let lang = _activeLanguage
        let kw = _activeKeyword
        let enabled = _isEnabled
        stateLock.unlock()

        var installed: [String] = []
        if findModelPaths(language: "ko") != nil { installed.append("ko") }
        if findModelPaths(language: "en") != nil { installed.append("en") }

        return [
            "enabled": enabled,
            "status": st,
            "progress": prog,
            "statusMessage": msg,
            "activeLanguage": lang,
            "languagePreference": languagePref,
            "keyword": configuredKeyword,
            "effectiveKeyword": kw,
            "sensitivity": Self.normalizedSensitivity(sensitivityPref),
            "enrolledCount": max(0, enrolledCount),
            "enrollment": enrollmentState,
            "defaultKoKeyword": Self.defaultKoreanKeyword,
            "defaultEnKeyword": Self.defaultEnglishKeyword,
            "installedLanguages": installed
        ]
    }

    private func setState(status: String, progress: Int? = nil, message: String? = nil, language: String? = nil, keyword: String? = nil, enabled: Bool? = nil) {
        stateLock.lock()
        _status = status
        if let p = progress { _progress = max(0, min(100, p)) }
        if let m = message { _statusMessage = m }
        if let l = language { _activeLanguage = l }
        if let k = keyword { _activeKeyword = k }
        if let e = enabled { _isEnabled = e }
        stateLock.unlock()

        DispatchQueue.main.async { [weak self] in
            self?.onStateChange?()
        }
    }

    func enable(
        language: String,
        keyword: String,
        sensitivity: String = "normal",
        enrolledTokenLines: [String] = []
    ) {
        let lang = (language == "en") ? "en" : "ko"
        let sens = Self.normalizedSensitivity(sensitivity)
        let trimmed = keyword.trimmingCharacters(in: .whitespacesAndNewlines)
        let effectiveKw = trimmed.isEmpty ? Self.defaultKeyword(for: lang) : trimmed

        let gen: Int
        let procToStop: Process?
        stateLock.lock()
        setupGeneration += 1
        gen = setupGeneration
        procToStop = activeProcess
        activeProcess = nil
        _activeSensitivity = sens
        _enrolledCount = enrolledTokenLines.count
        stateLock.unlock()
        procToStop?.terminate()
        setState(status: "downloading", progress: 0, message: "", language: lang, keyword: effectiveKw, enabled: true)

        kwsQueue.async { [weak self] in
            guard let self = self else { return }
            self.teardownSpotterLocked()

            guard self.isCurrentGeneration(gen) else { return }

            do {
                let runtimePaths = try self.ensureRuntimeDownloaded(generation: gen)
                guard self.isCurrentGeneration(gen) else { return }

                let modelPaths = try self.ensureModelDownloaded(language: lang, generation: gen)
                guard self.isCurrentGeneration(gen) else { return }

                let tuned = Self.tuning(language: lang, sensitivity: sens)
                let keywordsContent = try Self.encodeKeywordsToFileContent(
                    rawInput: effectiveKw,
                    tokensPath: modelPaths.tokens,
                    threshold: tuned.threshold,
                    score: tuned.score,
                    extraTokenLines: enrolledTokenLines
                )

                try self.loadSpotterLocked(
                    runtimePaths: runtimePaths,
                    modelPaths: modelPaths,
                    language: lang,
                    keywordsContent: keywordsContent,
                    threshold: tuned.threshold,
                    score: tuned.score
                )

                guard self.isCurrentGeneration(gen) else {
                    self.teardownSpotterLocked()
                    return
                }
                self.setState(status: "ready", progress: 100, message: "", language: lang, keyword: effectiveKw, enabled: true)
            } catch {
                guard self.isCurrentGeneration(gen) else { return }
                self.teardownSpotterLocked()
                self.setState(status: "error", progress: 0, message: error.localizedDescription, language: lang, keyword: effectiveKw, enabled: true)
            }
        }
    }

    func disable() {
        let procToStop: Process?
        stateLock.lock()
        setupGeneration += 1
        procToStop = activeProcess
        activeProcess = nil
        stateLock.unlock()
        procToStop?.terminate()
        setState(status: "disabled", progress: 0, message: "", enabled: false)
        kwsQueue.async { [weak self] in
            self?.teardownSpotterLocked()
        }
    }

    func resetStream() {
        kwsQueue.async { [weak self] in
            guard let self = self, let rt = self.runtime, let sp = self.spotter, let st = self.stream else {
                return
            }
            rt.resetStream(sp, st)
        }
    }

    func feedPcm16(data: Data) {
        guard !data.isEmpty, data.count >= 2 else { return }
        kwsQueue.async { [weak self] in
            self?.processPcm16Locked(data: data)
        }
    }

    func feedPcm16Sync(data: Data) {
        guard !data.isEmpty, data.count >= 2 else { return }
        kwsQueue.sync {
            self.processPcm16Locked(data: data)
        }
    }

    private func processPcm16Locked(data: Data) {
        guard let rt = runtime, let sp = spotter, let st = stream else { return }
        let sampleCount = data.count / 2
        var samples = [Float](repeating: 0, count: sampleCount)
        data.withUnsafeBytes { rawBuf in
            guard let basePtr = rawBuf.baseAddress else { return }
            for i in 0..<sampleCount {
                let low = UInt16(basePtr.load(fromByteOffset: i * 2, as: UInt8.self))
                let high = UInt16(basePtr.load(fromByteOffset: i * 2 + 1, as: UInt8.self))
                let val = Int16(bitPattern: low | (high << 8))
                samples[i] = Float(val) / 32768.0
            }
        }

        samples.withUnsafeBufferPointer { ptr in
            if let base = ptr.baseAddress {
                rt.acceptWaveform(st, 16000, base, Int32(ptr.count))
            }
        }

        while rt.isReady(sp, st) != 0 {
            rt.decodeStream(sp, st)
            if let resPtr = rt.getResult(sp, st) {
                let kwStr: String
                if let cStr = resPtr.pointee.keyword {
                    kwStr = String(cString: cStr).trimmingCharacters(in: .whitespacesAndNewlines)
                } else {
                    kwStr = ""
                }
                rt.destroyResult(resPtr)

                if !kwStr.isEmpty {
                    let displayKw = kwStr.replacingOccurrences(of: "_", with: " ")
                    rt.resetStream(sp, st)
                    let now = Date().timeIntervalSince1970
                    if now - lastTriggerAt >= cooldownSeconds {
                        lastTriggerAt = now
                        DispatchQueue.main.async { [weak self] in
                            self?.onWakeWordDetected?(displayKw)
                        }
                    }
                    break
                }
            }
        }
    }

    private func isCurrentGeneration(_ gen: Int) -> Bool {
        stateLock.lock()
        let ok = _isEnabled && gen == setupGeneration
        stateLock.unlock()
        return ok
    }

    private func teardownSpotterLocked() {
        if let rt = runtime {
            if let st = stream {
                rt.destroyStream(st)
            }
            if let sp = spotter {
                rt.destroySpotter(sp)
            }
        }
        stream = nil
        spotter = nil
    }

    private func loadSpotterLocked(
        runtimePaths: RuntimePaths,
        modelPaths: ModelPaths,
        language: String,
        keywordsContent: String,
        threshold: Float,
        score: Float
    ) throws {
        if runtime == nil {
            try verifyRuntimeIntegrity(runtimePaths, confinedTo: runtimeDir())
            guard let loaded = SherpaKwsRuntime(onnxRuntimePath: runtimePaths.onnxRuntime, cApiPath: runtimePaths.cApi) else {
                let err = dlerror().map { String(cString: $0) } ?? "unknown dlopen error"
                throw makeError("Sherpa-ONNX 라이브러리 로드 실패: \(err)")
            }
            runtime = loaded
        }
        guard let rt = runtime else {
            throw makeError("Sherpa-ONNX 런타임을 사용할 수 없습니다.")
        }

        try verifyModelIntegrity(modelPaths, language: language, confinedTo: modelDir(language: language))

        let created: OpaquePointer? = modelPaths.encoder.withCString { encPtr in
            modelPaths.decoder.withCString { decPtr in
                modelPaths.joiner.withCString { joinPtr in
                    modelPaths.tokens.withCString { tokPtr in
                        "cpu".withCString { provPtr in
                            keywordsContent.withCString { kwBufPtr in
                                var cfg = SherpaOnnxKeywordSpotterConfig()
                                cfg.feat_config.sample_rate = 16000
                                cfg.feat_config.feature_dim = 80
                                cfg.model_config.transducer.encoder = encPtr
                                cfg.model_config.transducer.decoder = decPtr
                                cfg.model_config.transducer.joiner = joinPtr
                                cfg.model_config.tokens = tokPtr
                                cfg.model_config.num_threads = 1
                                cfg.model_config.provider = provPtr
                                cfg.model_config.debug = 0
                                cfg.max_active_paths = 4
                                cfg.num_trailing_blanks = 1
                                cfg.keywords_score = score
                                cfg.keywords_threshold = threshold
                                cfg.keywords_buf = kwBufPtr
                                cfg.keywords_buf_size = Int32(keywordsContent.utf8.count)
                                return rt.createSpotter(&cfg)
                            }
                        }
                    }
                }
            }
        }

        guard let sp = created else {
            throw makeError("호출어 모델 초기화 실패")
        }
        guard let st = rt.createStream(sp) else {
            rt.destroySpotter(sp)
            throw makeError("호출어 스트림 생성 실패")
        }

        self.spotter = sp
        self.stream = st
    }

    // MARK: - Integrity & Permissions

    static func computeSha256Hex(filePath: String) throws -> String {
        guard let handle = FileHandle(forReadingAtPath: filePath) else {
            throw NSError(domain: "SoftdiveWakeWord", code: 10, userInfo: [NSLocalizedDescriptionKey: "무결성 검증용 파일을 열 수 없습니다."])
        }
        defer {
            handle.closeFile()
        }

        var ctx = CC_SHA256_CTX()
        CC_SHA256_Init(&ctx)
        while true {
            let chunk = autoreleasepool { () -> Data in
                return handle.readData(ofLength: 65536)
            }
            if chunk.isEmpty { break }
            chunk.withUnsafeBytes { rawBuf in
                if let base = rawBuf.baseAddress {
                    _ = CC_SHA256_Update(&ctx, base, CC_LONG(chunk.count))
                }
            }
        }
        var digest = [UInt8](repeating: 0, count: Int(CC_SHA256_DIGEST_LENGTH))
        CC_SHA256_Final(&digest, &ctx)
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    static func verifyRegularFile(
        path: String,
        expectedSha256: String,
        confinedTo baseDir: URL,
        requireStrictOwnership: Bool
    ) throws {
        var st = stat()
        guard Darwin.lstat(path, &st) == 0 else {
            throw NSError(domain: "SoftdiveWakeWord", code: 11, userInfo: [NSLocalizedDescriptionKey: "호출어 파일 무결성 검증에 실패했습니다."])
        }
        guard (st.st_mode & S_IFMT) == S_IFREG else {
            throw NSError(domain: "SoftdiveWakeWord", code: 12, userInfo: [NSLocalizedDescriptionKey: "호출어 파일 무결성 검증에 실패했습니다."])
        }

        let resolvedBase = baseDir.resolvingSymlinksInPath().standardizedFileURL.path
        let basePrefix = resolvedBase.hasSuffix("/") ? resolvedBase : resolvedBase + "/"
        let resolvedFile = URL(fileURLWithPath: path).resolvingSymlinksInPath().standardizedFileURL.path
        guard resolvedFile.hasPrefix(basePrefix) else {
            throw NSError(domain: "SoftdiveWakeWord", code: 13, userInfo: [NSLocalizedDescriptionKey: "호출어 파일 무결성 검증에 실패했습니다."])
        }

        if requireStrictOwnership {
            guard st.st_uid == getuid(), (st.st_mode & 0o022) == 0 else {
                throw NSError(domain: "SoftdiveWakeWord", code: 14, userInfo: [NSLocalizedDescriptionKey: "호출어 파일 권한 검증에 실패했습니다."])
            }
        }

        let actual = try computeSha256Hex(filePath: path)
        guard actual == expectedSha256 else {
            throw NSError(domain: "SoftdiveWakeWord", code: 15, userInfo: [NSLocalizedDescriptionKey: "호출어 파일 무결성 검증에 실패했습니다."])
        }
    }

    private func isRegularFile(path: String) -> Bool {
        var st = stat()
        guard Darwin.lstat(path, &st) == 0 else { return false }
        return (st.st_mode & S_IFMT) == S_IFREG
    }

    private func hardenDirectoryPermissions(_ dir: URL) {
        try? fm.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dir.path)
    }

    private func verifyRuntimeIntegrity(_ paths: RuntimePaths, confinedTo baseDir: URL) throws {
        guard let ortPath = paths.onnxRuntime else {
            throw makeError("호출어 런타임 파일을 찾을 수 없습니다.")
        }
        try Self.verifyRegularFile(
            path: ortPath,
            expectedSha256: Self.runtimeOrtSha256,
            confinedTo: baseDir,
            requireStrictOwnership: true
        )
        try Self.verifyRegularFile(
            path: paths.cApi,
            expectedSha256: Self.runtimeCApiSha256,
            confinedTo: baseDir,
            requireStrictOwnership: true
        )
    }

    private func verifyModelIntegrity(_ paths: ModelPaths, language: String, confinedTo baseDir: URL) throws {
        let map = (language == "en") ? Self.enFileSha256 : Self.koFileSha256
        let targets = [paths.encoder, paths.decoder, paths.joiner, paths.tokens]
        for filePath in targets {
            let name = URL(fileURLWithPath: filePath).lastPathComponent
            guard let expected = map[name] else {
                throw makeError("호출어 파일 무결성 검증에 실패했습니다.")
            }
            try Self.verifyRegularFile(
                path: filePath,
                expectedSha256: expected,
                confinedTo: baseDir,
                requireStrictOwnership: false
            )
        }
    }

    // MARK: - On-Demand Downloads

    private func runtimeDir() -> URL {
        return rootDir.appendingPathComponent("runtime/\(Self.runtimeVersion)", isDirectory: true)
    }

    private func modelDir(language: String) -> URL {
        return rootDir.appendingPathComponent(language == "en" ? "en" : "ko", isDirectory: true)
    }

    private func runtimePaths(under dir: URL) -> RuntimePaths? {
        let libDir = dir.appendingPathComponent("\(Self.runtimeExpectedDirName)/lib", isDirectory: true)
        let ortUrl = libDir.appendingPathComponent("libonnxruntime.dylib")
        let apiUrl = libDir.appendingPathComponent("libsherpa-onnx-c-api.dylib")
        guard isRegularFile(path: ortUrl.path), isRegularFile(path: apiUrl.path) else {
            return nil
        }
        return RuntimePaths(onnxRuntime: ortUrl.path, cApi: apiUrl.path)
    }

    private func findRuntimePaths() -> RuntimePaths? {
        return runtimePaths(under: runtimeDir())
    }

    private func modelPaths(under dir: URL, language: String) -> ModelPaths? {
        let targetDir: URL
        let encName: String
        let decName: String
        let joinName: String
        if language == "en" {
            targetDir = dir.appendingPathComponent(Self.enExpectedDirName, isDirectory: true)
            encName = "encoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
            decName = "decoder-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
            joinName = "joiner-epoch-12-avg-2-chunk-16-left-64.int8.onnx"
        } else {
            targetDir = dir
            encName = "encoder.int8.onnx"
            decName = "decoder.int8.onnx"
            joinName = "joiner.int8.onnx"
        }
        let enc = targetDir.appendingPathComponent(encName)
        let dec = targetDir.appendingPathComponent(decName)
        let joi = targetDir.appendingPathComponent(joinName)
        let tok = targetDir.appendingPathComponent("tokens.txt")
        guard isRegularFile(path: enc.path),
              isRegularFile(path: dec.path),
              isRegularFile(path: joi.path),
              isRegularFile(path: tok.path) else {
            return nil
        }
        return ModelPaths(encoder: enc.path, decoder: dec.path, joiner: joi.path, tokens: tok.path)
    }

    private func findModelPaths(language: String) -> ModelPaths? {
        return modelPaths(under: modelDir(language: language), language: language)
    }

    private func ensureRuntimeDownloaded(generation: Int) throws -> RuntimePaths {
        let dir = runtimeDir()
        if let existing = findRuntimePaths() {
            hardenDirectoryPermissions(rootDir)
            hardenDirectoryPermissions(dir)
            try verifyRuntimeIntegrity(existing, confinedTo: dir)
            return existing
        }
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        hardenDirectoryPermissions(rootDir)
        hardenDirectoryPermissions(dir)

        #if arch(arm64)
        let urlStr = Self.runtimeArm64URL
        #else
        let urlStr = Self.runtimeX64URL
        #endif

        let archiveURL = dir.appendingPathComponent("runtime.tar.bz2.tmp")
        let stagingDir = dir.appendingPathComponent(".extract-\(generation)", isDirectory: true)
        defer {
            try? fm.removeItem(at: archiveURL)
            try? fm.removeItem(at: stagingDir)
        }
        setState(status: "downloading", progress: 12, message: "runtime")
        try runProcess("/usr/bin/curl", ["-fL", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "15", "--max-time", "180", "--retry", "2", "--silent", "--show-error", "-o", archiveURL.path, urlStr], generation: generation)
        guard isCurrentGeneration(generation) else {
            throw makeError("다운로드가 취소되었습니다.")
        }
        try Self.verifyRegularFile(
            path: archiveURL.path,
            expectedSha256: Self.runtimeArchiveSha256,
            confinedTo: dir,
            requireStrictOwnership: false
        )
        setState(status: "downloading", progress: 42, message: "runtime")
        try? fm.removeItem(at: stagingDir)
        try fm.createDirectory(at: stagingDir, withIntermediateDirectories: true)
        hardenDirectoryPermissions(stagingDir)
        try runProcess("/usr/bin/tar", ["-xjf", archiveURL.path, "-C", stagingDir.path], generation: generation)

        guard let stagedPaths = runtimePaths(under: stagingDir) else {
            throw makeError("Sherpa-ONNX 런타임 파일을 찾을 수 없습니다.")
        }
        try verifyRuntimeIntegrity(stagedPaths, confinedTo: stagingDir)

        let extractedDir = stagingDir.appendingPathComponent(Self.runtimeExpectedDirName, isDirectory: true)
        let targetDir = dir.appendingPathComponent(Self.runtimeExpectedDirName, isDirectory: true)
        if fm.fileExists(atPath: targetDir.path) {
            try? fm.removeItem(at: targetDir)
        }
        try fm.moveItem(at: extractedDir, to: targetDir)

        guard let paths = findRuntimePaths() else {
            throw makeError("Sherpa-ONNX 런타임 파일을 찾을 수 없습니다.")
        }
        return paths
    }

    private func ensureModelDownloaded(language: String, generation: Int) throws -> ModelPaths {
        let dir = modelDir(language: language)
        if let existing = findModelPaths(language: language) {
            hardenDirectoryPermissions(rootDir)
            hardenDirectoryPermissions(dir)
            try verifyModelIntegrity(existing, language: language, confinedTo: dir)
            return existing
        }
        try fm.createDirectory(at: dir, withIntermediateDirectories: true)
        hardenDirectoryPermissions(rootDir)
        hardenDirectoryPermissions(dir)

        if language == "en" {
            let archiveURL = dir.appendingPathComponent("en-model.tar.bz2.tmp")
            let stagingDir = dir.appendingPathComponent(".extract-\(generation)", isDirectory: true)
            defer {
                try? fm.removeItem(at: archiveURL)
                try? fm.removeItem(at: stagingDir)
            }
            setState(status: "downloading", progress: 60, message: "model")
            try runProcess("/usr/bin/curl", ["-fL", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "15", "--max-time", "180", "--retry", "2", "--silent", "--show-error", "-o", archiveURL.path, Self.enArchiveURL], generation: generation)
            guard isCurrentGeneration(generation) else {
                throw makeError("다운로드가 취소되었습니다.")
            }
            try Self.verifyRegularFile(
                path: archiveURL.path,
                expectedSha256: Self.enArchiveSha256,
                confinedTo: dir,
                requireStrictOwnership: false
            )
            setState(status: "downloading", progress: 85, message: "model")
            try? fm.removeItem(at: stagingDir)
            try fm.createDirectory(at: stagingDir, withIntermediateDirectories: true)
            hardenDirectoryPermissions(stagingDir)
            try runProcess("/usr/bin/tar", ["-xjf", archiveURL.path, "-C", stagingDir.path], generation: generation)
            guard let stagedPaths = modelPaths(under: stagingDir, language: "en") else {
                throw makeError("영어 호출어 모델 디렉터리를 찾을 수 없습니다.")
            }
            try verifyModelIntegrity(stagedPaths, language: "en", confinedTo: stagingDir)

            let extractedDir = stagingDir.appendingPathComponent(Self.enExpectedDirName, isDirectory: true)
            let targetDir = dir.appendingPathComponent(Self.enExpectedDirName, isDirectory: true)
            if fm.fileExists(atPath: targetDir.path) {
                try? fm.removeItem(at: targetDir)
            }
            try fm.moveItem(at: extractedDir, to: targetDir)
        } else {
            let total = Self.koFiles.count
            for (idx, fileName) in Self.koFiles.enumerated() {
                let pct = 50 + Int(Double(idx) / Double(max(1, total)) * 45.0)
                setState(status: "downloading", progress: pct, message: "model")
                let dst = dir.appendingPathComponent(fileName)
                let tmp = dir.appendingPathComponent("\(fileName).tmp")
                let url = "\(Self.koBaseURL)/\(fileName)"
                defer { try? fm.removeItem(at: tmp) }
                try runProcess("/usr/bin/curl", ["-fL", "--proto", "=https", "--proto-redir", "=https", "--connect-timeout", "15", "--max-time", "180", "--retry", "2", "--silent", "--show-error", "-o", tmp.path, url], generation: generation)
                guard isCurrentGeneration(generation) else {
                    throw makeError("다운로드가 취소되었습니다.")
                }
                guard let expectedSha = Self.koFileSha256[fileName] else {
                    throw makeError("호출어 파일 무결성 검증에 실패했습니다.")
                }
                try Self.verifyRegularFile(
                    path: tmp.path,
                    expectedSha256: expectedSha,
                    confinedTo: dir,
                    requireStrictOwnership: false
                )
                if fm.fileExists(atPath: dst.path) {
                    try? fm.removeItem(at: dst)
                }
                try fm.moveItem(at: tmp, to: dst)
            }
        }

        guard let paths = findModelPaths(language: language) else {
            throw makeError("호출어 모델 파일을 찾을 수 없습니다.")
        }
        return paths
    }

    private func runProcess(_ launchPath: String, _ arguments: [String], generation: Int) throws {
        guard isCurrentGeneration(generation) else {
            throw makeError("다운로드가 취소되었습니다.")
        }
        let proc = Process()
        proc.executableURL = URL(fileURLWithPath: launchPath)
        proc.arguments = arguments
        let stderrPipe = Pipe()
        proc.standardError = stderrPipe
        proc.standardOutput = Pipe()

        stateLock.lock()
        guard _isEnabled && generation == setupGeneration else {
            stateLock.unlock()
            throw makeError("다운로드가 취소되었습니다.")
        }
        activeProcess = proc
        stateLock.unlock()

        defer {
            stateLock.lock()
            if activeProcess === proc {
                activeProcess = nil
            }
            stateLock.unlock()
        }

        try proc.run()
        proc.waitUntilExit()
        guard isCurrentGeneration(generation) else {
            throw makeError("다운로드가 취소되었습니다.")
        }
        if proc.terminationStatus != 0 {
            let errData = stderrPipe.fileHandleForReading.readDataToEndOfFile()
            let errStr = String(data: errData, encoding: .utf8)?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
            throw makeError(errStr.isEmpty ? "명령 실패 (\(proc.terminationStatus))" : errStr)
        }
    }

    private func makeError(_ message: String) -> NSError {
        return NSError(domain: "SoftdiveWakeWord", code: 1, userInfo: [NSLocalizedDescriptionKey: message])
    }

    // MARK: - On-Device Voice Enrollment (Token Variant Extraction)

    func extractEnrollmentTokenLine(
        pcm16Data: Data,
        language: String,
        completion: @escaping (String?) -> Void
    ) {
        let lang = (language == "en") ? "en" : "ko"
        let respond: (String?) -> Void = { value in
            DispatchQueue.main.async {
                completion(value)
            }
        }
        guard pcm16Data.count >= 1600 && pcm16Data.count <= 320_000 else {
            respond(nil)
            return
        }

        kwsQueue.async { [weak self] in
            guard let self = self else {
                respond(nil)
                return
            }
            guard let runtimePaths = self.findRuntimePaths(),
                  let modelPaths = self.findModelPaths(language: lang) else {
                respond(nil)
                return
            }
            do {
                if self.runtime == nil {
                    try self.verifyRuntimeIntegrity(runtimePaths, confinedTo: self.runtimeDir())
                    guard let loaded = SherpaKwsRuntime(onnxRuntimePath: runtimePaths.onnxRuntime, cApiPath: runtimePaths.cApi) else {
                        respond(nil)
                        return
                    }
                    self.runtime = loaded
                }
                try self.verifyModelIntegrity(modelPaths, language: lang, confinedTo: self.modelDir(language: lang))
            } catch {
                respond(nil)
                return
            }
            guard let rt = self.runtime else {
                respond(nil)
                return
            }

            let vocab: Set<String>
            do {
                vocab = try Self.loadVocab(tokensPath: modelPaths.tokens)
            } catch {
                respond(nil)
                return
            }

            let recPtr: OpaquePointer? = modelPaths.encoder.withCString { encPtr in
                modelPaths.decoder.withCString { decPtr in
                    modelPaths.joiner.withCString { joinPtr in
                        modelPaths.tokens.withCString { tokPtr in
                            "cpu".withCString { provPtr in
                                "greedy_search".withCString { dmPtr in
                                    var cfg = SherpaOnnxOnlineRecognizerConfig()
                                    cfg.feat_config.sample_rate = 16000
                                    cfg.feat_config.feature_dim = 80
                                    cfg.model_config.transducer.encoder = encPtr
                                    cfg.model_config.transducer.decoder = decPtr
                                    cfg.model_config.transducer.joiner = joinPtr
                                    cfg.model_config.tokens = tokPtr
                                    cfg.model_config.num_threads = 1
                                    cfg.model_config.provider = provPtr
                                    cfg.model_config.debug = 0
                                    cfg.decoding_method = dmPtr
                                    cfg.max_active_paths = 4
                                    return rt.createRecognizer(&cfg)
                                }
                            }
                        }
                    }
                }
            }
            guard let rec = recPtr else {
                respond(nil)
                return
            }
            defer { rt.destroyRecognizer(rec) }

            guard let st = rt.createOnlineStream(rec) else {
                respond(nil)
                return
            }
            defer { rt.destroyStream(st) }

            let sampleCount = pcm16Data.count / 2
            var samples = [Float](repeating: 0, count: 4000 + sampleCount + 8000)
            pcm16Data.withUnsafeBytes { rawBuf in
                guard let basePtr = rawBuf.baseAddress else { return }
                for i in 0..<sampleCount {
                    let low = UInt16(basePtr.load(fromByteOffset: i * 2, as: UInt8.self))
                    let high = UInt16(basePtr.load(fromByteOffset: i * 2 + 1, as: UInt8.self))
                    let val = Int16(bitPattern: low | (high << 8))
                    samples[4000 + i] = Float(val) / 32768.0
                }
            }

            samples.withUnsafeBufferPointer { ptr in
                if let base = ptr.baseAddress {
                    rt.acceptWaveform(st, 16000, base, Int32(ptr.count))
                }
            }
            rt.inputFinished(st)
            while rt.isOnlineStreamReady(rec, st) != 0 {
                rt.decodeOnlineStream(rec, st)
            }

            guard let resPtr = rt.getOnlineResult(rec, st) else {
                respond(nil)
                return
            }
            defer { rt.destroyOnlineResult(resPtr) }

            var rawTokens: [String] = []
            if let arr = resPtr.pointee.tokens_arr {
                let count = Int(resPtr.pointee.count)
                for i in 0..<count {
                    if let cTok = arr[i] {
                        rawTokens.append(String(cString: cTok))
                    }
                }
            }

            var normalized: [String] = []
            for rawTok in rawTokens {
                let stripped = rawTok.trimmingCharacters(in: .whitespacesAndNewlines)
                if stripped.isEmpty { continue }
                let hadLeadingSpace = rawTok.hasPrefix(" ")
                let candidateWithMarker = hadLeadingSpace ? ("\u{2581}" + stripped) : stripped
                if vocab.contains(candidateWithMarker) {
                    normalized.append(candidateWithMarker)
                } else if vocab.contains(stripped) {
                    normalized.append(stripped)
                } else {
                    respond(nil)
                    return
                }
            }

            let joinedChars = normalized.joined().replacingOccurrences(of: "\u{2581}", with: "")
            guard normalized.count >= 3 && normalized.count <= 12 && joinedChars.count >= 3 else {
                respond(nil)
                return
            }
            respond(normalized.joined(separator: " "))
        }
    }

    // MARK: - Pure-Swift BPE Keyword Encoder

    static func loadVocab(tokensPath: String) throws -> Set<String> {
        let content = try String(contentsOfFile: tokensPath, encoding: .utf8)
        var vocab = Set<String>()
        for line in content.split(whereSeparator: { $0.isNewline }) {
            let parts = line.split(separator: " ", maxSplits: 1, omittingEmptySubsequences: true)
            guard let first = parts.first else { continue }
            let tok = String(first)
            if tok == "<blk>" || tok == "<sos/eos>" || tok == "<unk>" { continue }
            vocab.insert(tok)
        }
        return vocab
    }

    static func encodeKeywordsToFileContent(
        rawInput: String,
        tokensPath: String,
        threshold: Float,
        score: Float,
        extraTokenLines: [String] = []
    ) throws -> String {
        let vocab = try loadVocab(tokensPath: tokensPath)

        let trimmedInput = rawInput.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmedInput.isEmpty else {
            throw NSError(domain: "SoftdiveWakeWord", code: 2, userInfo: [NSLocalizedDescriptionKey: "호출어를 입력해 주세요."])
        }
        guard trimmedInput.count <= Self.maxKeywordLength else {
            throw NSError(domain: "SoftdiveWakeWord", code: 5, userInfo: [NSLocalizedDescriptionKey: "호출어는 64자 이하로 입력해 주세요."])
        }

        let isUppercaseVocab = vocab.contains("\u{2581}THE") || vocab.contains("\u{2581}AND") || vocab.contains("\u{2581}A")
        let strippedPunctuation = CharacterSet(charactersIn: ",.!?;:#@")
        let phrases = trimmedInput
            .components(separatedBy: CharacterSet.newlines)
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }

        guard !phrases.isEmpty else {
            throw NSError(domain: "SoftdiveWakeWord", code: 2, userInfo: [NSLocalizedDescriptionKey: "호출어를 입력해 주세요."])
        }
        guard phrases.count <= Self.maxKeywordLines else {
            throw NSError(domain: "SoftdiveWakeWord", code: 6, userInfo: [NSLocalizedDescriptionKey: "호출어는 최대 3줄까지 입력할 수 있습니다."])
        }

        var lines: [String] = []
        var seenLines = Set<String>()
        let scoreStr = String(format: "%.2f", score)
        let threshStr = String(format: "%.2f", threshold)
        var primaryLabel = "wake"

        for phrase in phrases {
            let cleanedPhrase = phrase.unicodeScalars
                .map { strippedPunctuation.contains($0) ? " " : String($0) }
                .joined()
            let rawWords = cleanedPhrase.split(whereSeparator: { $0.isWhitespace }).map(String.init)
            guard !rawWords.isEmpty else { continue }
            // For Korean multi-word phrases, emit both collapsed and spaced forms so matching works with or without a pause.
            let candidateWordLists: [[String]] = (!isUppercaseVocab && rawWords.count > 1)
                ? [[rawWords.joined()], rawWords]
                : [rawWords]
            let safeLabel = rawWords.joined(separator: "_")
            if primaryLabel == "wake" {
                primaryLabel = safeLabel
            }

            for words in candidateWordLists {
                var encodedTokens: [String] = []

                for word in words {
                    let normalized = isUppercaseVocab ? word.uppercased() : word
                    let chars = Array("\u{2581}" + normalized)
                    var pos = 0
                    while pos < chars.count {
                        var matchedLen = 0
                        let maxEnd = min(chars.count, pos + 16)
                        if maxEnd > pos {
                            for len in stride(from: maxEnd - pos, through: 1, by: -1) {
                                let candidate = String(chars[pos..<(pos + len)])
                                if vocab.contains(candidate) {
                                    encodedTokens.append(candidate)
                                    matchedLen = len
                                    break
                                }
                            }
                        }
                        if matchedLen == 0 {
                            let ch = String(chars[pos])
                            if ch == "\u{2581}" {
                                // Skip standalone word marker only if vocab omits it
                                pos += 1
                                continue
                            }
                            throw NSError(
                                domain: "SoftdiveWakeWord",
                                code: 3,
                                userInfo: [NSLocalizedDescriptionKey: "모델에서 지원하지 않는 글자가 포함되어 있습니다: \(ch)"]
                            )
                        }
                        pos += matchedLen
                    }
                }

                if !encodedTokens.isEmpty {
                    let joined = encodedTokens.joined(separator: " ")
                    let line = "\(joined) :\(scoreStr) #\(threshStr) @\(safeLabel)"
                    if seenLines.insert(line).inserted {
                        lines.append(line)
                    }
                }
            }
        }

        for extraLine in extraTokenLines.prefix(5) {
            let tokens = extraLine.split(whereSeparator: { $0.isWhitespace }).map(String.init)
            guard tokens.count >= 3 && tokens.count <= 12 else { continue }
            guard tokens.allSatisfy({ vocab.contains($0) }) else { continue }
            let joinedChars = tokens.joined().replacingOccurrences(of: "\u{2581}", with: "")
            guard joinedChars.count >= 3 else { continue }
            let line = "\(tokens.joined(separator: " ")) :\(scoreStr) #\(threshStr) @\(primaryLabel)"
            if seenLines.insert(line).inserted {
                lines.append(line)
            }
        }

        guard !lines.isEmpty else {
            throw NSError(domain: "SoftdiveWakeWord", code: 4, userInfo: [NSLocalizedDescriptionKey: "유효한 호출어가 없습니다."])
        }
        return lines.joined(separator: "\n") + "\n"
    }
}
