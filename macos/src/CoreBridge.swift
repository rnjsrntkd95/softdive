import Foundation

final class CoreBridge: NSObject, URLSessionWebSocketDelegate {
    private let url: URL
    private var authToken: String = ""
    private let queue = DispatchQueue(label: "com.smallstudio.softdive.corebridge")
    private let delegateQueue: OperationQueue = {
        let q = OperationQueue()
        q.name = "com.smallstudio.softdive.corebridge.delegate"
        q.maxConcurrentOperationCount = 1
        return q
    }()
    private var session: URLSession!
    private var task: URLSessionWebSocketTask?
    private var connectionId: UInt64 = 0
    private var isConnected = false
    private var isStopped = false
    private var reconnectDelay: TimeInterval = 1.0
    private var reconnectWorkItem: DispatchWorkItem?
    private var pingTimer: DispatchSourceTimer?

    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    var onConnected: (() -> Void)?
    var onDisconnected: (() -> Void)?
    var onMessage: ((CoreMessage) -> Void)?

    init(urlString: String = "ws://127.0.0.1:4789") {
        self.url = URL(string: urlString)!
        super.init()
        let config = URLSessionConfiguration.default
        config.waitsForConnectivity = false
        self.session = URLSession(configuration: config, delegate: self, delegateQueue: delegateQueue)
    }

    func setAuthToken(_ token: String) {
        queue.async { [weak self] in
            self?.authToken = token
        }
    }

    func connect() {
        queue.async { [weak self] in
            self?.connectOnQueue()
        }
    }

    func disconnect() {
        queue.async { [weak self] in
            guard let self = self else { return }
            self.isStopped = true
            self.connectionId &+= 1
            self.reconnectWorkItem?.cancel()
            self.reconnectWorkItem = nil
            self.stopPingTimerOnQueue()
            self.isConnected = false
            self.task?.cancel(with: .normalClosure, reason: nil)
            self.task = nil
            self.session.invalidateAndCancel()
        }
    }

    func send<T: Encodable>(_ payload: T) {
        guard let data = try? encoder.encode(payload),
              let text = String(data: data, encoding: .utf8) else {
            return
        }
        queue.async { [weak self] in
            guard let self = self,
                  !self.isStopped,
                  self.isConnected,
                  let ws = self.task else {
                return
            }
            let currentId = self.connectionId
            ws.send(.string(text)) { [weak self] error in
                if error != nil {
                    self?.queue.async {
                        self?.handleDisconnectOnQueue(forId: currentId)
                    }
                }
            }
        }
    }

    // MARK: - Private Connection Lifecycle (always called on `queue`)

    private func connectOnQueue() {
        guard !isStopped else { return }

        reconnectWorkItem?.cancel()
        reconnectWorkItem = nil
        stopPingTimerOnQueue()

        if let oldTask = task {
            task = nil
            oldTask.cancel(with: .goingAway, reason: nil)
        }

        isConnected = false
        connectionId &+= 1

        var req = URLRequest(url: url)
        if !authToken.isEmpty {
            req.setValue("Bearer \(authToken)", forHTTPHeaderField: "Authorization")
        }
        let wsTask = session.webSocketTask(with: req)
        self.task = wsTask
        wsTask.resume()
    }

    private func startPingTimerOnQueue(forId id: UInt64, ws: URLSessionWebSocketTask) {
        stopPingTimerOnQueue()
        let timer = DispatchSource.makeTimerSource(queue: queue)
        timer.schedule(deadline: .now() + 15.0, repeating: 15.0)
        timer.setEventHandler { [weak self, weak ws] in
            guard let self = self, let ws = ws else { return }
            guard !self.isStopped, self.isConnected, self.connectionId == id, self.task === ws else {
                self.stopPingTimerOnQueue()
                return
            }
            ws.sendPing { [weak self] error in
                if error != nil {
                    self?.queue.async {
                        self?.handleDisconnectOnQueue(forId: id)
                    }
                }
            }
        }
        timer.resume()
        pingTimer = timer
    }

    private func stopPingTimerOnQueue() {
        if let timer = pingTimer {
            timer.cancel()
            pingTimer = nil
        }
    }

    private func receiveNext(forId id: UInt64, ws: URLSessionWebSocketTask) {
        ws.receive { [weak self, weak ws] result in
            guard let self = self else { return }
            switch result {
            case .success(let message):
                switch message {
                case .string(let text):
                    if let data = text.data(using: .utf8),
                       let decoded = try? self.decoder.decode(CoreMessage.self, from: data) {
                        DispatchQueue.main.async { [weak self] in
                            self?.onMessage?(decoded)
                        }
                    }
                case .data(let data):
                    if let decoded = try? self.decoder.decode(CoreMessage.self, from: data) {
                        DispatchQueue.main.async { [weak self] in
                            self?.onMessage?(decoded)
                        }
                    }
                @unknown default:
                    break
                }
                self.queue.async {
                    guard !self.isStopped,
                          self.isConnected,
                          self.connectionId == id,
                          let ws = ws,
                          self.task === ws else {
                        return
                    }
                    self.receiveNext(forId: id, ws: ws)
                }

            case .failure:
                self.queue.async {
                    self.handleDisconnectOnQueue(forId: id)
                }
            }
        }
    }

    private func handleDisconnectOnQueue(forId id: UInt64) {
        guard !isStopped, id == connectionId else { return }

        // Invalidate current generation immediately so trailing delegate/receive callbacks are ignored.
        connectionId &+= 1
        stopPingTimerOnQueue()

        let oldTask = task
        task = nil
        oldTask?.cancel(with: .goingAway, reason: nil)

        let wasConnected = isConnected
        isConnected = false

        if wasConnected {
            DispatchQueue.main.async { [weak self] in
                self?.onDisconnected?()
            }
        }

        reconnectWorkItem?.cancel()
        let delay = reconnectDelay
        reconnectDelay = min(5.0, reconnectDelay * 1.5)
        let work = DispatchWorkItem { [weak self] in
            self?.connectOnQueue()
        }
        reconnectWorkItem = work
        queue.asyncAfter(deadline: .now() + delay, execute: work)
    }

    // MARK: - URLSessionWebSocketDelegate

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didOpenWithProtocol protocol: String?
    ) {
        queue.async { [weak self] in
            guard let self = self, !self.isStopped, self.task === webSocketTask else { return }
            let currentId = self.connectionId
            self.isConnected = true
            self.reconnectDelay = 1.0
            self.startPingTimerOnQueue(forId: currentId, ws: webSocketTask)
            self.receiveNext(forId: currentId, ws: webSocketTask)
            DispatchQueue.main.async { [weak self] in
                self?.onConnected?()
            }
        }
    }

    func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        queue.async { [weak self] in
            guard let self = self, self.task === webSocketTask else { return }
            self.handleDisconnectOnQueue(forId: self.connectionId)
        }
    }

    func urlSession(
        _ session: URLSession,
        task: URLSessionTask,
        didCompleteWithError error: Error?
    ) {
        queue.async { [weak self] in
            guard let self = self, self.task === task else { return }
            self.handleDisconnectOnQueue(forId: self.connectionId)
        }
    }
}
