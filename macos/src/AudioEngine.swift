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
    private var latestChunkLevel: Float = 0.0
    private var isCapturing = false
    private var captureConfigObserver: NSObjectProtocol?
    private var playbackConfigObserver: NSObjectProtocol?
    private var pendingRestartWorkItem: DispatchWorkItem?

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

    func startCapture(onChunk: @escaping (String, Float) -> Void) -> Bool {
        guard AVCaptureDevice.authorizationStatus(for: .audio) == .authorized else {
            return false
        }

        stopCapture()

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

        self.onPcmChunkWithLevel = onChunk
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
                    let base64 = slice.base64EncodedString()
                    let levelToEmit = self.latestChunkLevel
                    self.latestChunkLevel = 0.0
                    self.onPcmChunkWithLevel?(base64, levelToEmit)
                }
            }
        }

        do {
            engine.prepare()
            try engine.start()
            captureEngine = engine
            isCapturing = true
            if let oldObs = captureConfigObserver {
                NotificationCenter.default.removeObserver(oldObs)
                captureConfigObserver = nil
            }
            captureConfigObserver = NotificationCenter.default.addObserver(
                forName: .AVAudioEngineConfigurationChange,
                object: engine,
                queue: .main
            ) { [weak self] _ in
                guard let self = self, self.isCapturing, let savedCallback = self.onPcmChunkWithLevel else {
                    return
                }
                self.pendingRestartWorkItem?.cancel()
                let work = DispatchWorkItem { [weak self] in
                    guard let self = self, self.isCapturing else { return }
                    _ = self.startCapture(onChunk: savedCallback)
                }
                self.pendingRestartWorkItem = work
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25, execute: work)
            }
            return true
        } catch {
            inputNode.removeTap(onBus: 0)
            captureConverter = nil
            self.onPcmChunkWithLevel = nil
            isCapturing = false
            return false
        }
    }

    func stopCapture(flushRemaining: Bool = true) {
        isCapturing = false
        pendingRestartWorkItem?.cancel()
        pendingRestartWorkItem = nil
        if let obs = captureConfigObserver {
            NotificationCenter.default.removeObserver(obs)
            captureConfigObserver = nil
        }
        let callback = self.onPcmChunkWithLevel
        if let engine = captureEngine {
            engine.inputNode.removeTap(onBus: 0)
            engine.stop()
            captureEngine = nil
        }
        captureConverter = nil

        audioQueue.async { [weak self] in
            guard let self = self else { return }
            if flushRemaining && !self.captureBuffer.isEmpty {
                let remaining = self.captureBuffer
                let levelToEmit = self.latestChunkLevel
                self.captureBuffer.removeAll(keepingCapacity: true)
                self.latestChunkLevel = 0.0
                callback?(remaining.base64EncodedString(), levelToEmit)
            } else {
                self.captureBuffer.removeAll(keepingCapacity: true)
                self.latestChunkLevel = 0.0
            }
        }

        self.onPcmChunkWithLevel = nil
        DispatchQueue.main.async { [weak self] in
            self?.onInputLevel?(0.0)
        }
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
