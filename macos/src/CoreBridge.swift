import Foundation

final class CoreBridge {
    private let url: URL
    private let session: URLSession
    private var task: URLSessionWebSocketTask?
    private var isStopped = false
    private var reconnectDelay: TimeInterval = 1.0
    private let encoder = JSONEncoder()
    private let decoder = JSONDecoder()

    var onConnected: (() -> Void)?
    var onDisconnected: (() -> Void)?
    var onMessage: ((CoreMessage) -> Void)?

    init(urlString: String = "ws://127.0.0.1:4789") {
        self.url = URL(string: urlString)!
        self.session = URLSession(configuration: .default)
    }

    func connect() {
        guard !isStopped else { return }
        let wsTask = session.webSocketTask(with: url)
        self.task = wsTask
        wsTask.resume()
        self.reconnectDelay = 1.0
        onConnected?()
        receiveNext()
    }

    func disconnect() {
        isStopped = true
        task?.cancel(with: .normalClosure, reason: nil)
        task = nil
    }

    func send<T: Encodable>(_ payload: T) {
        guard let ws = task, let data = try? encoder.encode(payload),
              let text = String(data: data, encoding: .utf8) else {
            return
        }
        ws.send(.string(text)) { error in
            if error != nil {
                self.scheduleReconnect()
            }
        }
    }

    private func receiveNext() {
        guard let ws = task, !isStopped else { return }
        ws.receive { [weak self] result in
            guard let self = self else { return }
            switch result {
            case .success(let message):
                switch message {
                case .string(let text):
                    if let data = text.data(using: .utf8),
                       let decoded = try? self.decoder.decode(CoreMessage.self, from: data) {
                        self.onMessage?(decoded)
                    }
                case .data(let data):
                    if let decoded = try? self.decoder.decode(CoreMessage.self, from: data) {
                        self.onMessage?(decoded)
                    }
                @unknown default:
                    break
                }
                self.receiveNext()
            case .failure:
                self.scheduleReconnect()
            }
        }
    }

    private func scheduleReconnect() {
        guard !isStopped else { return }
        task = nil
        DispatchQueue.main.async {
            self.onDisconnected?()
        }
        let delay = reconnectDelay
        reconnectDelay = min(5.0, reconnectDelay * 1.5)
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            self?.connect()
        }
    }
}
