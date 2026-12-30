import AVFoundation
import Foundation

final class AudioEngine {
    static func microphoneAuthorizationStatus() -> AVAuthorizationStatus {
        return AVCaptureDevice.authorizationStatus(for: .audio)
    }

    static func requestMicrophoneAccess(completion: @escaping (Bool) -> Void) {
        AVCaptureDevice.requestAccess(for: .audio) { granted in
            DispatchQueue.main.async {
                completion(granted)
            }
        }
    }

    private let audioQueue = DispatchQueue(label: "com.smallstudio.softdive.audio")
    private var captureEngine: AVAudioEngine?
    private var captureConverter: AVAudioConverter?
    private var captureBuffer = Data()
    private let chunkByteSize = 3200 // 100ms of 16kHz Int16 mono PCM
    private var onPcmChunkWithLevel: ((String, Float) -> Void)?
    private var onRawPcmChunkWithLevel: ((Data, Float) -> Void)?
    private var latestChunkLevel: Float = 0.0
    private var isCapturing = false
    private var wantsCaptureRestart = false
    private var captureConfigObserver: NSObjectProtocol?
    private var playbackConfigObserver: NSObjectProtocol?
    private var pendingRestartWorkItem: DispatchWorkItem?

    var isCaptureActive: Bool {
        return isCapturing
    }

    deinit {
        pendingRestartWorkItem?.cancel()
        if let obs = captureConfigObserver {
            NotificationCenter.default.removeObserver(obs)
        }
        if let obs = playbackConfigObserver {
            NotificationCenter.default.removeObserver(obs)
        }
    }

    private let playbackEngine = AVAudioEngine()
    private let playerNode = AVAudioPlayerNode()
    private let playbackFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: 24000,
        channels: 1,
        interleaved: false
    )!
    private var isPlaybackConfigured = false

    var onInputLevel: ((Float) -> Void)?
    var onCaptureRestartFailed: (() -> Void)?

    func startCapture(onChunk: @escaping (String, Float) -> Void) -> Bool {
        return startCaptureInternal(onBase64Chunk: onChunk, onRawChunk: nil, resetRestart: true)
    }

    func startCaptureRaw(onChunk: @escaping (Data, Float) -> Void) -> Bool {
        return startCaptureInternal(onBase64Chunk: nil, onRawChunk: onChunk, resetRestart: true)
    }

    private func startCaptureInternal(
        onBase64Chunk: ((String, Float) -> Void)?,
        onRawChunk: ((Data, Float) -> Void)?,
        resetRestart: Bool
    ) -> Bool {
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            return false
        }

        _ = stopCaptureInternal(flushRemaining: false, cancelRestart: resetRestart)

        let engine = AVAudioEngine()
        let inputNode = engine.inputNode
        let inputFormat = inputNode.outputFormat(forBus: 0)
        guard inputFormat.channelCount > 0, inputFormat.sampleRate > 0 else {
            return false
        }

        guard let targetFormat = AVAudioFormat(
            commonFormat: .pcmFormatInt16,
            sampleRate: 16000,
            channels: 1,
            interleaved: true
        ), let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
            return false
        }

        self.onPcmChunkWithLevel = onBase64Chunk
        self.onRawPcmChunkWithLevel = onRawChunk
        self.captureConverter = converter
        audioQueue.sync {
            self.captureBuffer.removeAll(keepingCapacity: true)
            self.latestChunkLevel = 0.0
        }

        let ratio = 16000.0 / inputFormat.sampleRate
        inputNode.installTap(onBus: 0, bufferSize: 2048, format: inputFormat) { [weak self] buffer, _ in
            guard let self = self, let conv = self.captureConverter else { return }
            let estimatedFrames = AVAudioFrameCount(max(64, ceil(Double(buffer.frameLength) * ratio) + 32))
            guard let outBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: estimatedFrames) else {
                return
            }

            var didProvideInput = false
            var convError: NSError?
            let status = conv.convert(to: outBuffer, error: &convError) { _, outStatus in
                if didProvideInput {
                    outStatus.pointee = .noDataNow
                    return nil
                }
                didProvideInput = true
                outStatus.pointee = .haveData
                return buffer
            }

            guard status != .error, convError == nil, outBuffer.frameLength > 0,
                  let channelData = outBuffer.int16ChannelData?[0] else {
                return
            }

            let sampleCount = Int(outBuffer.frameLength)
            var sumSq: Double = 0
            for i in 0..<sampleCount {
                let s = Double(channelData[i])
                sumSq += s * s
            }
            let rms = sqrt(sumSq / Double(max(1, sampleCount)))
            let normalized = Float(min(1.0, rms / 6000.0))
            DispatchQueue.main.async { [weak self] in
                self?.onInputLevel?(normalized)
            }

            let byteCount = sampleCount * 2
            let chunkData = Data(bytes: channelData, count: byteCount)
            self.audioQueue.async { [weak self] in
                guard let self = self else { return }
                self.latestChunkLevel = max(self.latestChunkLevel, normalized)
                self.captureBuffer.append(chunkData)
                while self.captureBuffer.count >= self.chunkByteSize {
                    let slice = self.captureBuffer.subdata(in: 0..<self.chunkByteSize)
                    self.captureBuffer.removeSubrange(0..<self.chunkByteSize)
                    let levelToEmit = self.latestChunkLevel
                    self.latestChunkLevel = 0.0
                    if let rawCb = self.onRawPcmChunkWithLevel {
                        rawCb(slice, levelToEmit)
                    }
                    if let b64Cb = self.onPcmChunkWithLevel {
                        b64Cb(slice.base64EncodedString(), levelToEmit)
                    }
                }
            }
        }

        do {
            engine.prepare()
            try engine.start()
            captureEngine = engine
            isCapturing = true
            wantsCaptureRestart = false
            if let oldObs = captureConfigObserver {
                NotificationCenter.default.removeObserver(oldObs)
                captureConfigObserver = nil
            }
            captureConfigObserver = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange,
                object: engine,
                queue: .main
            ) { [weak self] _ in
                guard let self = self, self.isCapturing else {
                    return
                }
                let savedB64 = self.onPcmChunkWithLevel
                let savedRaw = self.onRawPcmChunkWithLevel
                guard savedB64 != nil || savedRaw != nil else { return }
                self.wantsCaptureRestart = true
                self.scheduleCaptureRestart(b64: savedB64, raw: savedRaw, attempt: 0)
            }
            return true
        } catch {
            inputNode.removeTap(onBus: 0)
            captureConverter = nil
            self.onPcmChunkWithLevel = nil
            self.onRawPcmChunkWithLevel = nil
            isCapturing = false
            return false
        }
    }

    private func scheduleCaptureRestart(
        b64: ((String, Float) -> Void)?,
        raw: ((Data, Float) -> Void)?,
        attempt: Int
    ) {
        let delays: [TimeInterval] = [0.25, 0.75, 1.5]
        pendingRestartWorkItem?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, self.wantsCaptureRestart else { return }
            let ok = self.startCaptureInternal(onBase64Chunk: b64, onRawChunk: raw, resetRestart: false)
            if ok {
                return
            }
            guard self.wantsCaptureRestart else { return }
            if attempt + 1 < delays.count {
                self.scheduleCaptureRestart(b64: b64, raw: raw, attempt: attempt + 1)
            } else {
                self.wantsCaptureRestart = false
                self.isCapturing = false
                self.pendingRestartWorkItem = nil
                DispatchQueue.main.async { [weak self] in
                    self?.onCaptureRestartFailed?()
                }
            }
        }
        pendingRestartWorkItem = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delays[attempt], execute: work)
    }

    @discardableResult
    func stopCapture(flushRemaining: Bool = true) -> String? {
        return stopCaptureInternal(flushRemaining: flushRemaining, cancelRestart: true)
    }

    @discardableResult
    private func stopCaptureInternal(flushRemaining: Bool, cancelRestart: Bool) -> String? {
        isCapturing = false
        if cancelRestart {
            wantsCaptureRestart = false
            pendingRestartWorkItem?.cancel()
            pendingRestartWorkItem = nil
        }
        if let obs = captureConfigObserver {
            NotificationCenter.default.removeObserver(obs)
            captureConfigObserver = nil
        }
        if let engine = captureEngine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            captureEngine = nil
        }
        captureConverter = nil
        self.onPcmChunkWithLevel = nil
        self.onRawPcmChunkWithLevel = nil

        var trailingBase64: String? = nil
        audioQueue.sync {
            if flushRemaining && !self.captureBuffer.isEmpty {
                trailingBase64 = self.captureBuffer.base64EncodedString()
            }
            self.captureBuffer.removeAll(keepingCapacity: true)
            self.latestChunkLevel = 0.0
        }

        DispatchQueue.main.async { [weak self] in
            self?.onInputLevel?(0.0)
        }
        return trailingBase64
    }

    func enqueuePcm24k(base64: String) {
        guard let data = Data(base64Encoded: base64), data.count >= 2 else { return }
        let sampleCount = data.count / 2
        guard let pcmBuffer = AVAudioPCMBuffer(
            pcmFormat: playbackFormat,
            frameCapacity: AVAudioFrameCount(sampleCount)
        ), let floatData = pcmBuffer.floatChannelData?[0] else {
            return
        }
        pcmBuffer.frameLength = AVAudioFrameCount(sampleCount)

        data.withUnsafeBytes { rawBuf in
            guard let basePtr = rawBuf.baseAddress else { return }
            for i in 0..<sampleCount {
                let low = UInt16(basePtr.load(fromByteOffset: i * 2, as: UInt8.self))
                let high = UInt16(basePtr.load(fromByteOffset: i * 2 + 1, as: UInt8.self))
                let int16Val = Int16(bitPattern: low | (high << 8))
                floatData[i] = Float(int16Val) / 32768.0
            }
        }

        audioQueue.async { [weak self] in
            guard let self = self else { return }
            self.ensurePlaybackRunningOnQueue()
            self.playerNode.scheduleBuffer(pcmBuffer, completionHandler: nil)
        }
    }

    func interruptPlayback() {
        audioQueue.async { [weak self] in
            guard let self = self else { return }
            if self.isPlaybackConfigured {
                self.playerNode.stop()
                self.playerNode.reset()
            }
        }
    }

    func stopAll() {
        stopCapture()
        audioQueue.async { [weak self] in
            guard let self = self else { return }
            if self.isPlaybackConfigured {
                self.playerNode.stop()
                self.playerNode.reset()
            }
            if self.playbackEngine.isRunning {
                self.playbackEngine.stop()
            }
        }
    }

    private func ensurePlaybackRunningOnQueue() {
        if playbackConfigObserver == nil {
            playbackConfigObserver = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange,
                object: playbackEngine,
                queue: nil
            ) { [weak self] _ in
                guard let self = self else { return }
                self.audioQueue.async {
                    self.isPlaybackConfigured = false
                    if self.playbackEngine.isRunning {
                        self.playbackEngine.stop()
                    }
                }
            }
        }
        if !isPlaybackConfigured {
            if playerNode.engine != nil {
                playbackEngine.detach(playerNode)
            }
            playbackEngine.attach(playerNode)
            playbackEngine.connect(playerNode, to: playbackEngine.mainMixerNode, format: playbackFormat)
            isPlaybackConfigured = true
        }
        if !playbackEngine.isRunning {
            do {
                playbackEngine.prepare()
                try playbackEngine.start()
            } catch {
                return
            }
        }
        if !playerNode.isPlaying {
            playerNode.play()
        }
    }
}
