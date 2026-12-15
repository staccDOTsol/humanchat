import Combine
import Foundation

/// Drives `/interview`: three live questions over `/ws?mode=interview`, streamed edits with a
/// 45-second ring timer, prover dots and retry handling. The flow mirrors `connectInterview`,
/// `startInterview` and the editor wiring in `public/app.js`.
@MainActor
final class InterviewViewModel: ObservableObject {
    enum DotState: String, Equatable {
        case idle
        case pending
        case green
        case red
    }

    static let questionMs: Double = 45_000

    @Published private(set) var question = "Get ready."
    @Published private(set) var step = 1
    @Published private(set) var remainingMs: Double = InterviewViewModel.questionMs
    @Published private(set) var ringProgress: Double = 1
    @Published private(set) var timerSeconds = 45
    @Published var answer = ""
    @Published private(set) var inputEnabled = false
    @Published private(set) var sendVisible = true
    @Published private(set) var sendEnabled = false
    @Published private(set) var sendTitle = "Send answer"
    @Published private(set) var dots: [DotState] = [.idle, .idle, .idle]
    @Published private(set) var retryVisible = false
    @Published private(set) var status = ""
    @Published private(set) var statusBad = false
    @Published private(set) var focusToken = 0

    let model: AppModel
    private let api: any HumanChatAPI
    private let socketFactory: SocketFactory
    private let usesTimer: Bool
    private let clock: () -> Date

    private var questionIndex = 0
    private var retryBusy = false
    private var socket: SocketConnection?
    private var deadline: Date?
    private var timer: Timer?

    init(
        model: AppModel,
        socketFactory: @escaping SocketFactory = { RealtimeSocket(request: $0) },
        usesTimer: Bool = true,
        clock: @escaping () -> Date = Date.init
    ) {
        self.model = model
        self.api = model.api
        self.socketFactory = socketFactory
        self.usesTimer = usesTimer
        self.clock = clock
    }

    // MARK: - Lifecycle

    func start() async {
        question = "Get ready."
        step = 1
        questionIndex = 0
        inputEnabled = false
        sendVisible = true
        sendEnabled = false
        sendTitle = "Send answer"
        retryVisible = false
        dots = [.pending, .pending, .pending]
        setStatus("Starting...", bad: false)
        answer = ""

        guard let human = await model.loadMe() else {
            model.show(.login)
            return
        }
        if human.status == .removed {
            model.show(.gone)
            return
        }
        if human.status == .disputed && !human.fresh {
            model.show(.dispute)
            return
        }
        if human.status == .probation || human.status == .proven {
            model.show(.chat)
            return
        }
        if human.activeInterviewId == nil {
            do {
                _ = try await api.interviewRetry()
            } catch {
                if let apiError = error as? APIError, apiError.code == "rate_code" {
                    setStatus("Too many tries. Wait a little.", bad: true)
                } else {
                    setStatus("Could not start. Try again.", bad: true)
                }
                retryVisible = true
                return
            }
        }
        connect()
    }

    func leave() {
        stopTimer()
        socket?.cancel()
        socket = nil
    }

    func connect() {
        socket?.cancel()
        socket = nil
        stopTimer()
        dots = [.pending, .pending, .pending]

        let request: URLRequest
        do {
            request = try api.webSocketRequest(mode: "interview", interviewId: nil)
        } catch {
            setStatus("Could not start. Try again.", bad: true)
            retryVisible = true
            return
        }
        let newSocket = socketFactory(request)
        socket = newSocket
        newSocket.onText = { [weak self, weak newSocket] text in
            guard let self, let newSocket, self.socket === newSocket else { return }
            self.handle(text: text)
        }
        newSocket.onClose = { [weak self, weak newSocket] _ in
            guard let self, let newSocket, self.socket === newSocket else { return }
            self.socket = nil
            self.stopTimer()
        }
        newSocket.resume()
    }

    // MARK: - Incoming frames

    func handle(text: String) {
        guard let frame = Wire.decode(WSFrame.self, from: text) else { return }
        switch frame.type {
        case "question":
            guard let index = frame.index, let prompt = frame.question else { return }
            questionIndex = index
            step = index + 1
            question = prompt
            setStatus("Type your answer.", bad: false)
            retryVisible = false
            resetEditor()
            startTimer()
            focusToken += 1
        case "scoring":
            stopTimer()
            inputEnabled = false
            sendEnabled = false
            setStatus("Checking your answers.", bad: false)
            dots = [.pending, .pending, .pending]
        case "prover":
            guard let index = frame.index, index >= 0, index < 3, let state = frame.state else { return }
            dots[index] = DotState(rawValue: state) ?? .pending
        case "done":
            stopTimer()
            if frame.admitted == true {
                setStatus("You are in.", bad: false)
                if frame.cleared == true {
                    model.show(.chat)
                } else if frame.status == "disputed" {
                    model.show(.dispute)
                } else {
                    model.show(.chat)
                }
                return
            }
            inputEnabled = false
            sendEnabled = false
            sendVisible = false
            let text: String
            switch frame.reason {
            case "busy": text = "Provers are busy, try again"
            case "typing": text = "Type your answer in your own words."
            case "timeout": text = "Time ran out."
            default: text = "We could not confirm this time."
            }
            setStatus(text, bad: true)
            retryVisible = true
        case "error":
            handleError(frame.code)
        default:
            break
        }
    }

    private func handleError(_ code: String?) {
        switch code {
        case "paste":
            setStatus("Paste is off. Type it.", bad: true)
        case "fresh_required":
            setStatus(ErrorCopy.message(forCode: "fresh_required"), bad: true)
        case "typing":
            setStatus(ErrorCopy.message(forCode: "typing"), bad: true)
        case "length":
            setStatus("That answer is too long.", bad: true)
        case "edit":
            setStatus("One moment, try typing again.", bad: true)
        default:
            break
        }
    }

    // MARK: - Editor

    private func resetEditor() {
        answer = ""
        inputEnabled = true
        sendVisible = true
        sendEnabled = true
        sendTitle = questionIndex == 2 ? "Finish" : "Send answer"
    }

    func userEdited(_ newValue: String) {
        if newValue == answer { return }
        let diff = TextDiff.diff(old: answer, new: newValue)
        answer = newValue
        sendEdit(diff)
    }

    func pasteBlocked() {
        setStatus("Paste is off. Type it.", bad: true)
    }

    private func sendEdit(_ diff: EditDiff) {
        guard let socket, let encoded = Wire.encode(EditFrame(at: diff.at, del: diff.del, ins: diff.ins)) else { return }
        socket.send(encoded)
    }

    func submit() {
        guard let socket else { return }
        let text = answer
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
            setStatus("Type an answer first.", bad: true)
            return
        }
        sendEnabled = false
        inputEnabled = false
        stopTimer()
        setStatus("Sending...", bad: false)
        if let encoded = Wire.encode(FinalFrame(text: text)) {
            socket.send(encoded)
        }
    }

    // MARK: - Timer

    func startTimer() {
        stopTimer()
        deadline = clock().addingTimeInterval(Self.questionMs / 1000)
        applyRemaining(Self.questionMs)
        guard usesTimer else { return }
        let timer = Timer(timeInterval: 0.05, repeats: true) { [weak self] _ in
            Task { @MainActor in self?.tick() }
        }
        RunLoop.main.add(timer, forMode: .common)
        self.timer = timer
    }

    private func stopTimer() {
        timer?.invalidate()
        timer = nil
        deadline = nil
    }

    func tick() {
        guard let deadline else { return }
        let remaining = max(0, min(Self.questionMs, deadline.timeIntervalSince(clock()) * 1000))
        applyRemaining(remaining)
        if remaining <= 0 {
            stopTimer()
            inputEnabled = false
            sendEnabled = false
            setStatus("Time ran out.", bad: false)
        }
    }

    private func applyRemaining(_ remaining: Double) {
        let clamped = max(0, min(Self.questionMs, remaining))
        remainingMs = clamped
        ringProgress = clamped / Self.questionMs
        timerSeconds = Int(ceil(clamped / 1000))
    }

    // MARK: - Retry

    func retry() {
        guard !retryBusy else { return }
        retryBusy = true
        retryVisible = false
        Task { await runRetry() }
    }

    private func runRetry() async {
        let human = await model.loadMe()
        retryBusy = false
        guard let human else {
            model.show(.gone)
            return
        }
        if human.status == .removed {
            model.show(.gone)
            return
        }
        if human.status == .disputed {
            model.show(.dispute)
            return
        }
        if human.status == .probation || human.status == .proven {
            model.show(.chat)
            return
        }
        if human.activeInterviewId == nil {
            do {
                _ = try await api.interviewRetry()
            } catch {
                if let apiError = error as? APIError, apiError.code == "rate_code" {
                    setStatus("Too many tries. Wait a little.", bad: true)
                } else {
                    setStatus("Could not start. Try again.", bad: true)
                }
                retryVisible = true
                return
            }
        }
        connect()
    }

    private func setStatus(_ text: String, bad: Bool) {
        status = text
        statusBad = bad
    }
}
