import Foundation

/// Minimal socket surface shared by the real `URLSessionWebSocketTask` wrapper and test doubles.
@MainActor
protocol SocketConnection: AnyObject {
    var onText: ((String) -> Void)? { get set }
    var onClose: ((Int) -> Void)? { get set }
    func resume()
    func send(_ text: String)
    func cancel()
}

typealias SocketFactory = @MainActor (URLRequest) -> SocketConnection

/// `URLSessionWebSocketTask` wrapper for the Worker's `/ws` endpoint. The upgrade request carries
/// `Origin`, `Sec-Fetch-Site` and the session cookie so the server's origin gate and session check
/// accept it exactly like the browser's `new WebSocket(...)`.
@MainActor
final class RealtimeSocket: NSObject, SocketConnection {
    private let request: URLRequest
    private var session: URLSession?
    private var task: URLSessionWebSocketTask?
    private var finished = false

    var onText: ((String) -> Void)?
    var onClose: ((Int) -> Void)?

    init(request: URLRequest) {
        self.request = request
        super.init()
    }

    func resume() {
        guard task == nil else { return }
        let config = URLSessionConfiguration.ephemeral
        config.httpShouldSetCookies = false
        config.httpCookieStorage = nil
        config.httpCookieAcceptPolicy = .never
        config.requestCachePolicy = .reloadIgnoringLocalCacheData
        config.timeoutIntervalForRequest = 30
        let session = URLSession(configuration: config, delegate: self, delegateQueue: .main)
        self.session = session
        let task = session.webSocketTask(with: request)
        self.task = task
        task.resume()
        receiveNext()
    }

    func send(_ text: String) {
        task?.send(.string(text)) { _ in }
    }

    func cancel() {
        guard !finished else { return }
        finished = true
        task?.cancel(with: .goingAway, reason: nil)
        session?.invalidateAndCancel()
        task = nil
        session = nil
    }

    private func receiveNext() {
        guard let task, !finished else { return }
        task.receive { [weak self] result in
            Task { @MainActor in self?.handleReceive(result) }
        }
    }

    private func handleReceive(_ result: Result<URLSessionWebSocketTask.Message, Error>) {
        guard !finished else { return }
        switch result {
        case .success(let message):
            switch message {
            case .string(let text):
                onText?(text)
            case .data(let data):
                if let text = String(data: data, encoding: .utf8) { onText?(text) }
            @unknown default:
                break
            }
            receiveNext()
        case .failure:
            // The delegate's didClose / didComplete callbacks finish the socket with the close code.
            let code = Int(task?.closeCode.rawValue ?? 0)
            if code > 0 { finish(code: code) }
        }
    }

    private func finish(code: Int) {
        guard !finished else { return }
        finished = true
        task = nil
        session?.invalidateAndCancel()
        session = nil
        onClose?(code)
    }
}

extension RealtimeSocket: URLSessionWebSocketDelegate {
    nonisolated func urlSession(
        _ session: URLSession,
        webSocketTask: URLSessionWebSocketTask,
        didCloseWith closeCode: URLSessionWebSocketTask.CloseCode,
        reason: Data?
    ) {
        let raw = closeCode.rawValue
        let code = raw == 0 ? 1006 : raw
        Task { @MainActor [weak self] in self?.finish(code: code) }
    }

    nonisolated func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
        guard error != nil else { return }
        Task { @MainActor [weak self] in self?.finish(code: 1006) }
    }
}
