import Combine
import Foundation

/// Drives `/chat`: the lounge socket, streamed message drafts, standing, invite link, presale
/// spot, pseudonym edit, flagging, re-verification and reconnect behavior from `public/app.js`.
@MainActor
final class ChatViewModel: ObservableObject {
    @Published private(set) var room = "lounge"
    @Published private(set) var name = "..."
    @Published private(set) var standing = 0
    @Published private(set) var me: Human?
    @Published private(set) var messages: [ChatMessage] = []
    @Published var input = ""
    @Published private(set) var inputEnabled = false
    @Published private(set) var sendEnabled = false
    @Published private(set) var status = ""
    @Published private(set) var statusBad = false
    @Published private(set) var awaiting = false
    @Published private(set) var reauthVisible = false
    @Published private(set) var reauthBusy = false
    @Published private(set) var presaleBusy = false
    @Published private(set) var vouchBusy = false
    @Published private(set) var inviteLink: String?
    @Published var nameRowVisible = false
    @Published var newName = ""
    @Published private(set) var flaggedIds: Set<Int> = []
    @Published private(set) var flagBusyIds: Set<Int> = []

    let model: AppModel
    private let api: any HumanChatAPI
    private let socketFactory: SocketFactory
    private let reconnectDelayNs: UInt64

    private var socket: SocketConnection?
    private var leaving = false
    private var reconnectTask: Task<Void, Never>?

    init(
        model: AppModel,
        socketFactory: @escaping SocketFactory = { RealtimeSocket(request: $0) },
        reconnectDelayNs: UInt64 = 1_500_000_000
    ) {
        self.model = model
        self.api = model.api
        self.socketFactory = socketFactory
        self.reconnectDelayNs = reconnectDelayNs
    }

    // MARK: - Derived button state (applyProfile in the web app)

    var presaleHeld: Bool { me?.presaleHeld ?? false }
    var presaleStateText: String { presaleHeld ? "1 spot held" : "No spot held" }
    var presaleButtonTitle: String { presaleHeld ? "Release spot" : "Hold my spot" }
    var presaleDisabled: Bool { presaleBusy || me?.status != .proven }

    var vouchDisabled: Bool { vouchBusy || me?.status != .proven || (me?.frozen ?? false) }
    var vouchHint: String? {
        guard let me else { return nil }
        if me.status != .proven { return "Unlocks when proven" }
        if me.frozen { return "Invites are paused" }
        return nil
    }

    var nameEditDisabled: Bool { me?.nameEdited ?? false }
    var nameEditTitle: String { (me?.nameEdited ?? false) ? "Name set" : "Edit name" }
    var canFlag: Bool { me?.status == .proven }
    var doorsVisible: Bool { me?.status == .proven }

    // MARK: - Lifecycle

    func start() async {
        inputEnabled = false
        sendEnabled = false
        setStatus("", bad: false)
        guard let human = await model.loadMe() else {
            model.show(.login)
            return
        }
        if human.status == .removed {
            model.show(.gone)
            return
        }
        if human.status != .probation && human.status != .proven {
            model.routeByStatus(human.status)
            return
        }
        applyProfile(human)
        connect()
    }

    func leave() {
        leaving = true
        reconnectTask?.cancel()
        reconnectTask = nil
        socket?.cancel()
        socket = nil
    }

    func applyProfile(_ human: Human) {
        me = human
        name = human.name
        standing = human.standing
    }

    @discardableResult
    func refreshMe() async -> Human? {
        do {
            let human = try await api.me()
            applyProfile(human)
            return human
        } catch {
            return nil
        }
    }

    // MARK: - Socket

    func connect() {
        socket?.cancel()
        socket = nil
        leaving = false

        let request: URLRequest
        do {
            request = try api.webSocketRequest(mode: "chat", interviewId: nil)
        } catch {
            handleClose(code: 1006)
            return
        }
        let newSocket = socketFactory(request)
        socket = newSocket
        newSocket.onText = { [weak self, weak newSocket] text in
            guard let self, let newSocket, self.socket === newSocket else { return }
            self.handle(text: text)
        }
        newSocket.onClose = { [weak self, weak newSocket] code in
            guard let self, let newSocket, self.socket === newSocket else { return }
            self.socket = nil
            self.handleClose(code: code)
        }
        newSocket.resume()
    }

    func handle(text: String) {
        guard let frame = Wire.decode(WSFrame.self, from: text) else { return }
        switch frame.type {
        case "ready":
            room = frame.room ?? "lounge"
            if let you = frame.you {
                name = you.name
                standing = you.standing
            }
            inputEnabled = true
            sendEnabled = true
            reauthVisible = !(frame.you?.fresh ?? true)
            messages = frame.messages ?? []
            awaiting = false
            input = ""
            setStatus("", bad: false)
            Task { await refreshMe() }
        case "joined":
            room = frame.room ?? room
            messages = frame.messages ?? []
            awaiting = false
            input = ""
        case "message":
            guard let message = frame.message else { return }
            appendMessage(message)
            if let me, message.author == me.id, awaiting {
                awaiting = false
                input = ""
                sendEnabled = true
            }
            Task { await refreshMe() }
        case "error":
            handleError(frame.code)
        case "pong":
            break
        default:
            break
        }
    }

    private func appendMessage(_ message: ChatMessage) {
        messages.append(message)
        if messages.count > 200 {
            messages.removeFirst(messages.count - 200)
        }
    }

    private func handleError(_ code: String?) {
        switch code {
        case "fresh_required":
            reauthVisible = true
            setStatus(ErrorCopy.message(forCode: "fresh_required"), bad: true)
        case "replaced":
            leaving = true
        case "closed", "auth":
            leaving = true
            reconnectTask?.cancel()
            reconnectTask = Task { [weak self] in
                guard let self else { return }
                if let human = await self.model.loadMe() {
                    self.model.route(for: human)
                } else {
                    self.model.show(.landing)
                }
            }
        default:
            awaiting = false
            sendEnabled = true
            setStatus(ErrorCopy.message(forCode: code), bad: true)
        }
    }

    private func handleClose(code: Int) {
        if leaving { return }
        if code == 4000 { return }
        reconnectTask?.cancel()
        reconnectTask = Task { [weak self] in
            guard let self else { return }
            guard let human = await self.model.loadMe() else {
                self.model.show(.landing)
                return
            }
            if human.status != .probation && human.status != .proven {
                self.model.routeByStatus(human.status)
                return
            }
            self.applyProfile(human)
            self.inputEnabled = false
            self.sendEnabled = false
            self.setStatus("Reconnecting...", bad: true)
            if self.reconnectDelayNs > 0 {
                try? await Task.sleep(nanoseconds: self.reconnectDelayNs)
            }
            guard !Task.isCancelled, !self.leaving else { return }
            await self.refreshMe()
            guard !Task.isCancelled, !self.leaving else { return }
            if let current = self.me, current.status != .probation && current.status != .proven {
                self.model.routeByStatus(current.status)
                return
            }
            guard self.me != nil else {
                self.model.show(.landing)
                return
            }
            self.connect()
        }
    }

    // MARK: - Draft streaming

    func userEdited(_ newValue: String) {
        if newValue == input { return }
        let diff = TextDiff.diff(old: input, new: newValue)
        input = newValue
        sendEdit(diff)
    }

    private func sendEdit(_ diff: EditDiff) {
        guard let socket, let encoded = Wire.encode(EditFrame(at: diff.at, del: diff.del, ins: diff.ins)) else { return }
        socket.send(encoded)
    }

    func pasteBlocked() {
        setStatus("Paste is off. Type it.", bad: true)
    }

    func sendMessage() {
        if awaiting { return }
        guard let socket else {
            setStatus("Not connected yet.", bad: true)
            return
        }
        let text = input
        if text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return }
        awaiting = true
        sendEnabled = false
        setStatus("", bad: false)
        if let encoded = Wire.encode(SendFrame(text: text)) {
            socket.send(encoded)
        }
    }

    // MARK: - Actions

    func flag(_ message: ChatMessage) {
        guard canFlag, let me, message.author != me.id else { return }
        if flaggedIds.contains(message.id) || flagBusyIds.contains(message.id) { return }
        flagBusyIds.insert(message.id)
        Task {
            do {
                try await api.flag(targetId: message.author)
                flagBusyIds.remove(message.id)
                flaggedIds.insert(message.id)
            } catch {
                flagBusyIds.remove(message.id)
                setStatus(ErrorCopy.message(for: error), bad: true)
            }
        }
    }

    func reauth() {
        guard !reauthBusy else { return }
        reauthBusy = true
        setStatus("Confirm your passkey...", bad: false)
        Task {
            do {
                let options = try await api.reauthOptions()
                let assertion = try await model.passkeys.assert(
                    challenge: options.challenge,
                    allowedCredentials: options.allowCredentials ?? []
                )
                _ = try await api.reauthVerify(response: assertion)
                reauthBusy = false
                reauthVisible = false
                me?.fresh = true
                setStatus("Verified.", bad: false)
                await refreshMe()
            } catch {
                reauthBusy = false
                setStatus(ErrorCopy.message(for: error), bad: true)
            }
        }
    }

    func togglePresale() {
        guard !presaleBusy else { return }
        presaleBusy = true
        let held = me?.presaleHeld ?? false
        Task {
            do {
                let nowHeld = try await (held ? api.presaleCancel() : api.presaleReserve())
                presaleBusy = false
                me?.presaleHeld = nowHeld
                setStatus(nowHeld ? "1 spot held" : "Spot released", bad: false)
                await refreshMe()
            } catch {
                presaleBusy = false
                setStatus(ErrorCopy.message(for: error), bad: true)
            }
        }
    }

    func makeInvite() {
        guard !vouchBusy else { return }
        vouchBusy = true
        Task {
            do {
                let result = try await api.vouch()
                vouchBusy = false
                inviteLink = api.origin + result.path
                setStatus("Invite ready.", bad: false)
                await refreshMe()
            } catch {
                vouchBusy = false
                setStatus(ErrorCopy.message(for: error), bad: true)
                if let apiError = error as? APIError, apiError.code == "frozen" || apiError.code == "standing" {
                    await refreshMe()
                }
            }
        }
    }

    func toggleNameRow() {
        nameRowVisible.toggle()
    }

    func saveName() {
        let trimmed = newName.trimmingCharacters(in: .whitespacesAndNewlines)
        Task {
            do {
                let saved = try await api.updateName(trimmed)
                me?.name = saved
                me?.nameEdited = true
                name = saved
                nameRowVisible = false
                newName = ""
                setStatus("Name saved.", bad: false)
                await refreshMe()
            } catch {
                setStatus(ErrorCopy.message(for: error), bad: true)
            }
        }
    }

    func logout() {
        leave()
        Task {
            _ = try? await api.logout()
            api.clearSession()
            model.me = nil
            model.show(.landing)
        }
    }

    private func setStatus(_ text: String, bad: Bool) {
        status = text
        statusBad = bad
    }
}
